import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, db, loginAs, resetDb } from '../test/helpers';
import { computeTotals } from './orders/service';

const V1 = '/api/v1';
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

interface Ctx {
  app: Express;
  admin: string;
  orderId: string;
}

let seq = 0;

async function setup(subtotal = 1_000_000n): Promise<Ctx> {
  const { app } = createTestApp();
  const customer = await db.customer.create({ data: { type: 'COMPANY', name: 'PT Acara' } });
  seq += 1;
  const order = await db.order.create({
    data: {
      number: `ORD-2027-P${String(seq).padStart(5, '0')}`,
      customerId: customer.id,
      status: 'DRAFT',
      startDate: new Date('2027-06-10T00:00:00Z'),
      endDate: new Date('2027-06-10T00:00:00Z'),
      eventLocation: 'Balai Kartini',
      subtotal,
      depositTotal: 0n,
    },
  });
  return { app, admin: await loginAs(app, 'ADMIN'), orderId: order.id };
}

const confirm = (c: Ctx, body: object = {}) =>
  request(c.app).post(`${V1}/orders/${c.orderId}/confirm`).set(auth(c.admin)).send(body);

const orderStatus = async (c: Ctx) =>
  (await db.order.findUniqueOrThrow({ where: { id: c.orderId } })).status;

beforeEach(resetDb);
afterAll(() => db.$disconnect());

describe('Pembayaran saat pesanan disetujui', () => {
  it('deposit dinonaktifkan: total pesanan baru selalu berdeposit 0', () => {
    const totals = computeTotals([{ quantity: 2, unitPrice: 100_000n, unitDeposit: 50_000n }], 3, {
      mode: 'LINE',
      depositOverride: 75_000n,
    });
    expect(totals).toEqual({ subtotal: 600_000n, depositTotal: 0n });
  });

  it('tanpa pembayaran tetap bisa disetujui dan langsung masuk gudang', async () => {
    const c = await setup();
    expect((await confirm(c)).status).toBe(200);
    expect(await db.pickList.count({ where: { orderId: c.orderId } })).toBe(1);
    expect(await db.payment.count()).toBe(0);
  });

  it('pembayaran tercatat pada invoice yang terbit bersama persetujuan', async () => {
    const c = await setup();
    const res = await confirm(c, { payment: { method: 'CASH', amount: 250_000 } });
    expect(res.status).toBe(200);
    const payment = await db.payment.findFirstOrThrow({ include: { invoice: true } });
    expect(payment).toMatchObject({ purpose: 'RENT', status: 'SUCCEEDED', amount: 250_000n });
    expect(payment.invoice.orderId).toBe(c.orderId);
    expect(await db.auditLog.count({ where: { action: 'payment.create' } })).toBe(1);
  });

  it('pembayaran ditolak = persetujuan batal seluruhnya', async () => {
    const c = await setup();
    const over = await confirm(c, { payment: { method: 'CASH', amount: 1_000_001 } });
    expect(over.status).toBe(409);
    expect(errorCode(over)).toBe('OVERPAYMENT');
    const noRef = await confirm(c, { payment: { method: 'BANK_TRANSFER', amount: 100_000 } });
    expect(noRef.status).toBe(400);
    expect(await orderStatus(c)).toBe('DRAFT');
    expect(await db.invoice.count()).toBe(0);
    expect(await db.pickList.count()).toBe(0);
  });

  it('pesanan bernilai nol tidak menerima pembayaran', async () => {
    const c = await setup(0n);
    const res = await confirm(c, { payment: { method: 'CASH', amount: 1_000 } });
    expect(errorCode(res)).toBe('NOTHING_TO_INVOICE');
    expect(await orderStatus(c)).toBe('DRAFT');
  });
});
