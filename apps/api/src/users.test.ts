import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PASSWORD, createTestApp, createUser, db, loginAs, resetDb } from '../test/helpers';

const V1 = '/api/v1';

describe('manajemen staf', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('admin mengubah peran dan menonaktifkan staf; sesinya dicabut', async () => {
    const { app } = createTestApp();
    const staff = await createUser('WAREHOUSE');
    const login = await request(app)
      .post(`${V1}/auth/login`)
      .send({ email: staff.email, password: PASSWORD });
    const auth = { Authorization: `Bearer ${await loginAs(app, 'ADMIN')}` };

    const res = await request(app)
      .patch(`${V1}/users/${staff.id}`)
      .set(auth)
      .send({ role: 'OPS_COORDINATOR', phone: '0812' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ role: 'OPS_COORDINATOR', phone: '0812' });
    const refresh = await request(app)
      .post(`${V1}/auth/refresh`)
      .send({ refreshToken: login.body.data.refreshToken });
    expect(refresh.status).toBe(401);
    expect(await db.auditLog.count({ where: { action: 'user.update' } })).toBe(1);

    const off = await request(app)
      .patch(`${V1}/users/${staff.id}`)
      .set(auth)
      .send({ active: false });
    expect(off.body.data.active).toBe(false);
  });

  it('admin tidak boleh mengelola Owner; tidak boleh mengunci akun sendiri', async () => {
    const { app } = createTestApp();
    const owner = await createUser('OWNER');
    const auth = { Authorization: `Bearer ${await loginAs(app, 'ADMIN')}` };
    const admin = await db.user.findFirstOrThrow({ where: { role: 'ADMIN' } });

    const body = { name: 'X', email: 'x@test.local', password: PASSWORD, role: 'OWNER' };
    expect((await request(app).post(`${V1}/users`).set(auth).send(body)).status).toBe(403);
    expect(
      (await request(app).patch(`${V1}/users/${owner.id}`).set(auth).send({ active: false }))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`${V1}/users/${owner.id}/password`)
          .set(auth)
          .send({ password: 'Baru12345!' })
      ).status,
    ).toBe(403);
    const self = await request(app)
      .patch(`${V1}/users/${admin.id}`)
      .set(auth)
      .send({ active: false });
    expect(self.status).toBe(409);
    expect(self.body.error.code).toBe('CANNOT_MODIFY_SELF');
  });

  it('atur password baru mencabut sesi dan password lama tidak berlaku', async () => {
    const { app } = createTestApp();
    const staff = await createUser('WAREHOUSE');
    const auth = { Authorization: `Bearer ${await loginAs(app, 'OWNER')}` };
    const res = await request(app)
      .post(`${V1}/users/${staff.id}/password`)
      .set(auth)
      .send({ password: 'Baru12345!' });
    expect(res.status).toBe(200);
    const old = await request(app)
      .post(`${V1}/auth/login`)
      .send({ email: staff.email, password: PASSWORD });
    expect(old.status).toBe(401);
    const fresh = await request(app)
      .post(`${V1}/auth/login`)
      .send({ email: staff.email, password: 'Baru12345!' });
    expect(fresh.status).toBe(200);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: 'user.password_set' } });
    expect(JSON.stringify(audit)).not.toMatch(/Baru12345/);
  });

  it('role tanpa user.manage ditolak', async () => {
    const { app } = createTestApp();
    const staff = await createUser('FIELD_PIC');
    const auth = { Authorization: `Bearer ${await loginAs(app, 'OPS_COORDINATOR')}` };
    expect(
      (await request(app).patch(`${V1}/users/${staff.id}`).set(auth).send({ active: false }))
        .status,
    ).toBe(403);
  });
});
