import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, createUser, db, loginAs, resetDb } from '../test/helpers';

const V1 = '/api/v1';
const RP_ID = 'eventra.test';
const ORIGIN = 'https://eventra.test';
const webauthn = { rpId: RP_ID, rpName: 'Eventra', origins: [ORIGIN] };
const b64u = (b: Buffer) => b.toString('base64url');

/** Autentikator tiruan: kunci ES256 + penghitung, menghasilkan respons seperti browser. */
function makeAuthenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = b64u(randomBytes(16));
  let counter = 0;
  const clientData = (type: string, challenge: string, origin = ORIGIN) =>
    Buffer.from(JSON.stringify({ type, challenge, origin }));
  const authData = (flags: number, count: number, rpId = RP_ID) => {
    const buf = Buffer.alloc(37);
    createHash('sha256').update(rpId).digest().copy(buf, 0);
    buf[32] = flags;
    buf.writeUInt32BE(count, 33);
    return buf;
  };
  return {
    id,
    publicKey,
    registerBody(opts: { challenge: string; challengeToken: string }) {
      return {
        challengeToken: opts.challengeToken,
        id,
        clientDataJSON: b64u(clientData('webauthn.create', opts.challenge)),
        publicKey: b64u(publicKey.export({ type: 'spki', format: 'der' })),
        alg: -7,
        label: 'HP Gudang',
      };
    },
    assertion(
      opts: { challenge: string; challengeToken: string },
      over: { flags?: number; origin?: string; key?: KeyObject; count?: number } = {},
    ) {
      counter = over.count ?? counter + 1;
      const cd = clientData('webauthn.get', opts.challenge, over.origin);
      const ad = authData(over.flags ?? 0x05, counter);
      const signature = sign(
        'sha256',
        Buffer.concat([ad, createHash('sha256').update(cd).digest()]),
        over.key ?? privateKey,
      );
      return {
        challengeToken: opts.challengeToken,
        id,
        clientDataJSON: b64u(cd),
        authenticatorData: b64u(ad),
        signature: b64u(signature),
      };
    },
  };
}

describe('passkey (login sidik jari/PIN)', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  const setup = async () => {
    const { app } = createTestApp(undefined, { webauthn });
    const token = await loginAs(app, 'WAREHOUSE');
    const auth = { Authorization: `Bearer ${token}` };
    const device = makeAuthenticator();
    const opts = await request(app).post(`${V1}/auth/passkey/register/options`).set(auth);
    expect(opts.status).toBe(200);
    expect(opts.body.data.rpId).toBe(RP_ID);
    const reg = await request(app)
      .post(`${V1}/auth/passkey/register`)
      .set(auth)
      .send(device.registerBody(opts.body.data));
    expect(reg.status).toBe(201);
    return { app, auth, device, passkeyId: reg.body.data.id as string };
  };

  const loginOptions = async (app: Express) =>
    (await request(app).post(`${V1}/auth/passkey/login/options`)).body.data as {
      challenge: string;
      challengeToken: string;
    };

  it('daftar lalu login tanpa email/password; sesi berlaku dan counter naik', async () => {
    const { app, device, passkeyId } = await setup();
    const res = await request(app)
      .post(`${V1}/auth/passkey/login`)
      .send(device.assertion(await loginOptions(app)));
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('WAREHOUSE');
    const me = await request(app)
      .get(`${V1}/me`)
      .set('Authorization', `Bearer ${res.body.data.accessToken}`);
    expect(me.status).toBe(200);
    const row = await db.passkey.findUniqueOrThrow({ where: { id: passkeyId } });
    expect(row.counter).toBe(1n);
    expect(row.lastUsedAt).not.toBeNull();
    const list = await request(app)
      .get(`${V1}/auth/passkeys`)
      .set('Authorization', `Bearer ${res.body.data.accessToken}`);
    expect(JSON.stringify(list.body)).not.toMatch(/publicKey|credentialId/);
  });

  it('menolak assertion yang tidak sah', async () => {
    const { app, device } = await setup();
    const attempt = async (over: Parameters<typeof device.assertion>[1], count?: number) => {
      const o = await loginOptions(app);
      return request(app)
        .post(`${V1}/auth/passkey/login`)
        .send(device.assertion(o, { ...over, count }));
    };
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    expect((await attempt({ key: other })).status).toBe(401); // tanda tangan salah
    expect((await attempt({ origin: 'https://evil.test' })).status).toBe(401);
    expect((await attempt({ flags: 0x01 })).status).toBe(401); // tanpa verifikasi pengguna (UV)
    expect((await attempt({}, 5)).status).toBe(200);
    expect((await attempt({}, 5)).status).toBe(401); // counter tidak naik = replay/klon
  });

  it('challenge kadaluarsa/palsu ditolak', async () => {
    const { app, device } = await setup();
    const o = await loginOptions(app);
    const body = device.assertion({ ...o, challengeToken: 'bukan-token' });
    expect((await request(app).post(`${V1}/auth/passkey/login`).send(body)).status).toBe(401);
    // Challenge asli tetapi ditandatangani untuk challenge lain.
    const o2 = await loginOptions(app);
    const mixed = device.assertion({ challenge: o.challenge, challengeToken: o2.challengeToken });
    expect((await request(app).post(`${V1}/auth/passkey/login`).send(mixed)).status).toBe(401);
  });

  it('perangkat yang dicabut atau akun nonaktif tidak bisa login', async () => {
    const { app, auth, device, passkeyId } = await setup();
    const del = await request(app).delete(`${V1}/auth/passkeys/${passkeyId}`).set(auth);
    expect(del.status).toBe(200);
    const res = await request(app)
      .post(`${V1}/auth/passkey/login`)
      .send(device.assertion(await loginOptions(app)));
    expect(res.status).toBe(401);
  });

  it('akun nonaktif ditolak', async () => {
    const { app, device } = await setup();
    await db.user.updateMany({ data: { active: false } });
    const res = await request(app)
      .post(`${V1}/auth/passkey/login`)
      .send(device.assertion(await loginOptions(app)));
    expect(res.status).toBe(401);
  });

  it('admin mencabut semua perangkat staf; atur password juga mencabutnya', async () => {
    const { app, device } = await setup();
    const staff = await db.user.findFirstOrThrow({ where: { role: 'WAREHOUSE' } });
    const admin = await createUser('ADMIN');
    const adminLogin = await request(app)
      .post(`${V1}/auth/login`)
      .send({ email: admin.email, password: 'Password123!' });
    const auth = { Authorization: `Bearer ${adminLogin.body.data.accessToken}` };
    const res = await request(app).delete(`${V1}/users/${staff.id}/passkeys`).set(auth);
    expect(res.status).toBe(200);
    const login = await request(app)
      .post(`${V1}/auth/passkey/login`)
      .send(device.assertion(await loginOptions(app)));
    expect(login.status).toBe(401);

    // Daftar lagi lalu atur password: passkey ikut dicabut.
    const again = makeAuthenticator();
    const sAuth = {
      Authorization: `Bearer ${(await request(app).post(`${V1}/auth/login`).send({ email: staff.email, password: 'Password123!' })).body.data.accessToken}`,
    };
    const o = await request(app).post(`${V1}/auth/passkey/register/options`).set(sAuth);
    await request(app)
      .post(`${V1}/auth/passkey/register`)
      .set(sAuth)
      .send(again.registerBody(o.body.data))
      .expect(201);
    await request(app)
      .post(`${V1}/users/${staff.id}/password`)
      .set(auth)
      .send({ password: 'Baru12345!' })
      .expect(200);
    const after = await request(app)
      .post(`${V1}/auth/passkey/login`)
      .send(again.assertion(await loginOptions(app)));
    expect(after.status).toBe(401);
  });

  it('pelanggan tidak bisa mendaftar passkey; pendaftaran butuh login', async () => {
    const { app } = createTestApp(undefined, { webauthn });
    expect((await request(app).post(`${V1}/auth/passkey/register/options`)).status).toBe(401);
    const token = await loginAs(app, 'CUSTOMER');
    const res = await request(app)
      .post(`${V1}/auth/passkey/register/options`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});
