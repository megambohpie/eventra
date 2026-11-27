import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import {
  passkeyLoginSchema,
  passkeyRegisterSchema,
  type PasskeyDto,
  type PasskeyOptionsDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { authenticate, currentUser } from '../auth/middleware';
import {
  b64u,
  checkClientData,
  fromB64u,
  importPublicKey,
  issueChallenge,
  readChallenge,
  verifyAssertion,
  type WebauthnConfig,
} from '../auth/webauthn';
import { HttpError } from '../errors';
import { parseId } from '../http';
import { createSession } from './auth';

const toDto = (p: {
  id: string;
  label: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}): PasskeyDto => ({
  id: p.id,
  label: p.label,
  createdAt: p.createdAt.toISOString(),
  lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
});

/** Login cepat sidik jari/PIN perangkat (WebAuthn). Pendaftaran wajib login; login tidak. */
export function passkeysRouter(
  db: PrismaClient,
  jwtSecret: string,
  config: WebauthnConfig,
): Router {
  const router = Router();
  const auth = authenticate(db, jwtSecret);

  router.post('/auth/passkey/register/options', auth, async (req, res) => {
    const me = currentUser(req);
    if (me.role === 'CUSTOMER') throw new HttpError(403, 'FORBIDDEN', 'Hanya untuk staf');
    const user = await db.user.findUniqueOrThrow({ where: { id: me.id } });
    const existing = await db.passkey.findMany({
      where: { userId: me.id, revokedAt: null },
      select: { credentialId: true },
    });
    const data: PasskeyOptionsDto = {
      ...issueChallenge(jwtSecret, 'passkey-register', me.id),
      rpId: config.rpId,
      rpName: config.rpName,
      user: { id: b64u(Buffer.from(user.id)), name: user.email, displayName: user.name },
      excludeCredentialIds: existing.map((p) => p.credentialId),
    };
    res.json({ data });
  });

  router.post('/auth/passkey/register', auth, async (req, res) => {
    const me = currentUser(req);
    if (me.role === 'CUSTOMER') throw new HttpError(403, 'FORBIDDEN', 'Hanya untuk staf');
    const input = passkeyRegisterSchema.parse(req.body);
    const { challenge, userId } = readChallenge(
      jwtSecret,
      input.challengeToken,
      'passkey-register',
    );
    if (userId !== me.id)
      throw new HttpError(401, 'PASSKEY_INVALID', 'Verifikasi sidik jari gagal');
    checkClientData(fromB64u(input.clientDataJSON), 'webauthn.create', challenge, config);
    const publicKey = fromB64u(input.publicKey);
    importPublicKey(publicKey, input.alg);
    const duplicate = await db.passkey.findUnique({ where: { credentialId: input.id } });
    if (duplicate) throw new HttpError(409, 'DUPLICATE', 'Perangkat ini sudah terdaftar');
    const created = await db.$transaction(async (tx) => {
      const row = await tx.passkey.create({
        data: {
          userId: me.id,
          credentialId: input.id,
          publicKey: new Uint8Array(publicKey),
          alg: input.alg,
          label: input.label ?? 'Perangkat',
        },
      });
      await writeAudit(tx, req, {
        action: 'auth.passkey_registered',
        entity: 'user',
        entityId: me.id,
        after: { passkeyId: row.id, label: row.label },
      });
      return row;
    });
    res.status(201).json({ data: toDto(created) });
  });

  router.get('/auth/passkeys', auth, async (req, res) => {
    const rows = await db.passkey.findMany({
      where: { userId: currentUser(req).id, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ data: rows.map(toDto) });
  });

  router.delete('/auth/passkeys/:id', auth, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    const revoked = await db.passkey.updateMany({
      where: { id, userId: me.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (revoked.count !== 1) throw new HttpError(404, 'NOT_FOUND', 'Perangkat tidak ditemukan');
    await writeAudit(db, req, {
      action: 'auth.passkey_revoked',
      entity: 'user',
      entityId: me.id,
      after: { passkeyId: id },
    });
    res.json({ data: { ok: true } });
  });

  router.post('/auth/passkey/login/options', async (_req, res) => {
    const data: PasskeyOptionsDto = {
      ...issueChallenge(jwtSecret, 'passkey-login'),
      rpId: config.rpId,
    };
    res.json({ data });
  });

  router.post('/auth/passkey/login', async (req, res) => {
    const input = passkeyLoginSchema.parse(req.body);
    const fail = () => new HttpError(401, 'PASSKEY_INVALID', 'Verifikasi sidik jari gagal');
    const { challenge } = readChallenge(jwtSecret, input.challengeToken, 'passkey-login');
    const clientDataJSON = fromB64u(input.clientDataJSON);
    checkClientData(clientDataJSON, 'webauthn.get', challenge, config);
    const passkey = await db.passkey.findUnique({
      where: { credentialId: input.id },
      include: { user: true },
    });
    if (!passkey || passkey.revokedAt || !passkey.user.active || passkey.user.role === 'CUSTOMER') {
      await writeAudit(db, req, { action: 'auth.passkey_login_failed', entity: 'user' });
      throw fail();
    }
    let counter: bigint;
    try {
      counter = verifyAssertion({
        publicKey: Buffer.from(passkey.publicKey),
        alg: passkey.alg,
        storedCounter: passkey.counter,
        authenticatorData: fromB64u(input.authenticatorData),
        clientDataJSON,
        signature: fromB64u(input.signature),
        rpId: config.rpId,
      });
    } catch (e) {
      await writeAudit(db, req, {
        action: 'auth.passkey_login_failed',
        entity: 'user',
        entityId: passkey.userId,
        actorId: passkey.userId,
      });
      throw e;
    }
    await db.passkey.update({
      where: { id: passkey.id },
      data: { counter, lastUsedAt: new Date() },
    });
    const session = await createSession(db, jwtSecret, passkey.user);
    await writeAudit(db, req, {
      action: 'auth.login',
      entity: 'user',
      entityId: passkey.userId,
      actorId: passkey.userId,
      after: { method: 'passkey' },
    });
    res.json({ data: session });
  });

  return router;
}
