import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import {
  createUserSchema,
  setUserPasswordSchema,
  updateUserSchema,
  type Page,
  type Role,
  type UserDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability } from '../auth/middleware';
import { hashPassword } from '../auth/password';
import { HttpError } from '../errors';
import { parseId, parseListQuery } from '../http';
import { toUserDto } from './auth';

export function usersRouter(db: PrismaClient): Router {
  const router = Router();

  router.get('/users', requireCapability('user.read'), async (req, res) => {
    const { q, page, pageSize } = parseListQuery(req.query);
    const where = q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' as const } },
            { email: { contains: q, mode: 'insensitive' as const } },
          ],
        }
      : {};
    const [items, total] = await Promise.all([
      db.user.findMany({
        where,
        orderBy: { name: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      db.user.count({ where }),
    ]);
    const data: Page<UserDto> = { items: items.map(toUserDto), total, page, pageSize };
    res.json({ data });
  });

  router.post('/users', requireCapability('user.manage'), async (req, res) => {
    const { password, ...rest } = createUserSchema.parse(req.body);
    assertCanTouch(currentUser(req).role, rest.role);
    const passwordHash = await hashPassword(password);
    const user = await db.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { ...rest, passwordHash } });
      await writeAudit(tx, req, {
        action: 'user.create',
        entity: 'user',
        entityId: created.id,
        after: created,
      });
      return created;
    });
    res.status(201).json({ data: toUserDto(user) });
  });

  /** Hanya Owner yang boleh membuat, mengubah, atau menurunkan akun Owner. */
  const assertCanTouch = (actorRole: Role, ...roles: Role[]) => {
    if (actorRole !== 'OWNER' && roles.includes('OWNER')) {
      throw new HttpError(403, 'FORBIDDEN', 'Hanya Owner yang boleh mengelola akun Owner');
    }
  };

  /** Cabut semua refresh token dan passkey (login sidik jari) user: dipakai saat akun berisiko. */
  const revokeSessions = async (
    tx: Pick<PrismaClient, 'refreshToken' | 'passkey'>,
    userId: string,
  ) => {
    await tx.passkey.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return revokeTokens(tx, userId);
  };
  const revokeTokens = (tx: Pick<PrismaClient, 'refreshToken'>, userId: string) =>
    tx.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

  router.patch('/users/:id', requireCapability('user.manage'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = updateUserSchema.parse(req.body);
    const actor = currentUser(req);
    const before = await db.user.findUnique({ where: { id } });
    if (!before) throw new HttpError(404, 'NOT_FOUND', 'Pengguna tidak ditemukan');
    assertCanTouch(actor.role, before.role, input.role ?? before.role);
    // Mengunci diri sendiri (nonaktif/turun peran) membuat sistem tanpa pengelola.
    if (id === actor.id && (input.active === false || (input.role && input.role !== before.role))) {
      throw new HttpError(
        409,
        'CANNOT_MODIFY_SELF',
        'Tidak bisa mengubah peran/status akun sendiri',
      );
    }
    const user = await db.$transaction(async (tx) => {
      const updated = await tx.user.update({ where: { id }, data: input });
      if (input.active === false || (input.role && input.role !== before.role)) {
        await revokeTokens(tx, id);
      }
      await writeAudit(tx, req, {
        action: 'user.update',
        entity: 'user',
        entityId: id,
        before,
        after: updated,
      });
      return updated;
    });
    res.json({ data: toUserDto(user) });
  });

  router.post('/users/:id/password', requireCapability('user.manage'), async (req, res) => {
    const id = parseId(req.params.id);
    const { password } = setUserPasswordSchema.parse(req.body);
    const target = await db.user.findUnique({ where: { id } });
    if (!target) throw new HttpError(404, 'NOT_FOUND', 'Pengguna tidak ditemukan');
    assertCanTouch(currentUser(req).role, target.role);
    const passwordHash = await hashPassword(password);
    await db.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { passwordHash } });
      await revokeSessions(tx, id);
      await writeAudit(tx, req, { action: 'user.password_set', entity: 'user', entityId: id });
    });
    res.json({ data: { ok: true } });
  });

  /** Cabut semua perangkat sidik jari/PIN staf (mis. HP hilang); login password tetap berlaku. */
  router.delete('/users/:id/passkeys', requireCapability('user.manage'), async (req, res) => {
    const id = parseId(req.params.id);
    const target = await db.user.findUnique({ where: { id } });
    if (!target) throw new HttpError(404, 'NOT_FOUND', 'Pengguna tidak ditemukan');
    assertCanTouch(currentUser(req).role, target.role);
    await db.$transaction(async (tx) => {
      await tx.passkey.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await revokeTokens(tx, id);
      await writeAudit(tx, req, { action: 'user.passkeys_revoked', entity: 'user', entityId: id });
    });
    res.json({ data: { ok: true } });
  });

  return router;
}
