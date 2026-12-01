import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type {
  InvoiceDto,
  OrderDto,
  ReceivablesReportDto,
  RevenueReportDto,
  Role,
} from '@eventra/shared';
import { createTestApp, db, loginAs, resetDb } from '../test/helpers';
import { sendDueReminders } from './finance/service';
import { markNoShow } from './orders/noShow';

const V1 = '/api/v1';
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const data = <T>(res: request.Response) => (res.body as { data: T }).data;
const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;

interface Ctx {
  app: Express;
  admin: string;
  coordinator: string;
  customerId: string;
}

let seq = 0;

async function setup(): Promise<Ctx> {
  const { app } = createTestApp();
  const customer = await db.customer.create({ data: { type: 'COMPANY', name: 'PT Acara' } });
  const login = (role: Role) => loginAs(app, role);
  return {
    app,
    admin: await login('ADMIN'),
    coordinator: await login('OPS_COORDINATOR'),
    customerId: customer.id,
  };
}

const post = (c: Ctx, path: string, body: object = {}, token = c.admin) =>
  request(c.app).post(`${V1}${path}`).set(auth(token)).send(body);
const get = (c: Ctx, path: string) => request(c.app).get(`${V1}${path}`).set(auth(c.admin));

/** Pesanan terkonfirmasi senilai 1.000.000 beserta invoice; `paid` = DP tunai yang diterima. */
async function seed(c: Ctx, paid = 0, start = '2027-06-10') {
  seq += 1;
  const order = await db.order.create({
    data: {
      number: `ORD-2027-C${String(seq).padStart(5, '0')}`,
      customerId: c.customerId,
      status: 'CONFIRMED',
      startDate: new Date(`${start}T00:00:00Z`),
      endDate: new Date(`${start}T00:00:00Z`),
      eventLocation: 'Balai Kartini',
      subtotal: 1_000_000n,
      depositTotal: 0n,
    },
  });
  const created = await post(c, '/invoices', { orderId: order.id });
  expect(created.status).toBe(201);
  const invoiceId = data<InvoiceDto>(created).id;
  if (paid > 0) {
    const res = await post(c, `/invoices/${invoiceId}/payments`, {
      purpose: 'RENT',
      method: 'CASH',
      amount: paid,
    });
    expect(res.status).toBe(201);
  }
  return { orderId: order.id, invoiceId };
}

const invoice = async (c: Ctx, id: string) => data<InvoiceDto>(await get(c, `/invoices/${id}`));
const orderStatus = async (id: string) =>
  (await db.order.findUniqueOrThrow({ where: { id } })).status;
const today = () => new Date().toISOString().slice(0, 10);
const revenue = async (c: Ctx) =>
  data<RevenueReportDto>(await get(c, `/reports/revenue?from=${today()}&to=${today()}`));

beforeEach(resetDb);
afterAll(() => db.$disconnect());

describe('pembatalan dengan uang yang sudah diterima', () => {
  it('wajib memutuskan hangus/dikembalikan; tanpa keputusan tidak ada yang berubah', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c, 300_000);
    const res = await post(c, `/orders/${orderId}/cancel`, { note: 'batal' });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('REFUND_DECISION_REQUIRED');
    expect(await orderStatus(orderId)).toBe('CONFIRMED');
    expect(await invoice(c, invoiceId)).toMatchObject({ outstanding: 700_000, settledAt: null });
  });

  it('DP hangus seluruhnya: invoice lunas, sisa ditutup, tidak jadi piutang atau diingatkan', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c, 300_000, '2020-01-01');
    const res = await post(c, `/orders/${orderId}/cancel`, { refund: { amount: 0 } });
    expect(res.status).toBe(200);

    const inv = await invoice(c, invoiceId);
    expect(inv).toMatchObject({
      status: 'ISSUED',
      paymentState: 'PAID',
      paid: 300_000,
      outstanding: 0,
      payableRent: 0,
      writtenOff: 700_000,
      refunded: 0,
      overdueDays: 0,
    });
    expect(inv.settledAt).not.toBeNull();
    const receivables = data<ReceivablesReportDto>(await get(c, '/reports/receivables'));
    expect(receivables.summary.totalOutstanding).toBe(0);
    expect(await sendDueReminders(db)).toBe(0);
    expect(await revenue(c)).toMatchObject({ rentReceived: 300_000, refunded: 0 });
    const more = await post(c, `/invoices/${invoiceId}/payments`, {
      purpose: 'RENT',
      method: 'CASH',
      amount: 1000,
    });
    expect(errorCode(more)).toBe('OVERPAYMENT');
  });

  it('dikembalikan sebagian: tercatat dan mengurangi pendapatan; penuh ditolak', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c, 300_000);

    const full = await post(c, `/orders/${orderId}/cancel`, {
      refund: { amount: 300_000, method: 'CASH' },
    });
    expect(errorCode(full)).toBe('REFUND_TOO_LARGE');
    expect(await orderStatus(orderId)).toBe('CONFIRMED');
    // Transfer wajib punya referensi; nominal > 0 wajib punya metode.
    for (const refund of [{ amount: 1000, method: 'BANK_TRANSFER' }, { amount: 1000 }]) {
      expect((await post(c, `/orders/${orderId}/cancel`, { refund })).status).toBe(400);
    }

    const ok = await post(c, `/orders/${orderId}/cancel`, {
      refund: { amount: 100_000, method: 'BANK_TRANSFER', reference: 'TRF-1' },
    });
    expect(ok.status).toBe(200);
    const inv = await invoice(c, invoiceId);
    expect(inv).toMatchObject({
      paymentState: 'PAID',
      outstanding: 0,
      refunded: 100_000,
      writtenOff: 700_000,
    });
    expect(inv.refunds).toMatchObject([{ amount: 100_000, reference: 'TRF-1' }]);
    expect(await revenue(c)).toMatchObject({ rentReceived: 200_000, refunded: 100_000 });

    // Pembayaran yang sudah dikembalikan sebagian tidak boleh di-void.
    const voided = await post(c, `/payments/${inv.payments[0]?.id}/void`, { reason: 'Salah' });
    expect(errorCode(voided)).toBe('PAYMENT_HAS_REFUND');
    // Baris pengembalian append-only.
    await expect(db.refund.updateMany({ data: { amount: 1n } })).rejects.toThrow();
  });

  it('pembayaran menunggu konfirmasi menahan pembatalan', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c);
    await post(c, `/invoices/${invoiceId}/payments`, {
      purpose: 'RENT',
      method: 'GATEWAY',
      amount: 300_000,
      reference: 'GW-1',
    });
    const res = await post(c, `/orders/${orderId}/cancel`, { refund: { amount: 0 } });
    expect(errorCode(res)).toBe('PAYMENT_PENDING');
    expect(await orderStatus(orderId)).toBe('CONFIRMED');
  });

  it('belum ada uang masuk: invoice di-void dan pengembalian tidak bisa dicatat', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c);
    expect((await post(c, `/orders/${orderId}/cancel`)).status).toBe(200);
    expect(await invoice(c, invoiceId)).toMatchObject({ status: 'VOID', writtenOff: 0 });
    const res = await post(c, `/orders/${orderId}/refunds`, { amount: 1000, method: 'CASH' });
    expect(errorCode(res)).toBe('REFUND_TOO_LARGE');
  });
});

describe('batal setelah barang keluar gudang', () => {
  /** Pesanan berjalan dengan satu aset yang sudah keluar gudang dan alokasi stok aktif. */
  async function dispatched(c: Ctx) {
    const { orderId, invoiceId } = await seed(c, 300_000);
    const product = await db.product.create({
      data: {
        sku: `SKU-C${seq}`,
        name: `Speaker ${seq}`,
        unitLabel: 'unit',
        pricingUnit: 'PCS',
        price: 1000n,
      },
    });
    await db.stockAllocation.create({
      data: {
        orderId,
        productId: product.id,
        date: new Date('2027-06-10'),
        quantity: 1,
        status: 'CONFIRMED',
      },
    });
    await db.order.update({ where: { id: orderId }, data: { status: 'IN_PROGRESS' } });
    return { orderId, invoiceId };
  }
  const held = (orderId: string) =>
    db.stockAllocation.count({ where: { orderId, status: 'CONFIRMED' } });

  it('status dan stok bertahan sampai barang kembali; uang diputuskan saat diminta', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await dispatched(c);
    const res = await post(c, `/orders/${orderId}/cancel`, { refund: { amount: 0 } });
    expect(res.status).toBe(200);
    expect(data<OrderDto>(res)).toMatchObject({ status: 'IN_PROGRESS' });
    expect(data<OrderDto>(res).cancelRequestedAt).not.toBeNull();
    expect(await held(orderId)).toBe(1);
    expect(await invoice(c, invoiceId)).toMatchObject({ paymentState: 'PAID', outstanding: 0 });

    const again = await post(c, `/orders/${orderId}/cancel`, { refund: { amount: 0 } });
    expect(errorCode(again)).toBe('CANCEL_ALREADY_REQUESTED');
    expect(errorCode(await post(c, '/invoices', { orderId }))).toBe('ORDER_CANCEL_PENDING');
    const refund = await post(c, `/orders/${orderId}/refunds`, { amount: 1000, method: 'CASH' });
    expect(refund.status).toBe(201);
  });
});

describe('no-show', () => {
  const after = new Date('2027-06-11T00:00:00Z');

  it('DP hangus, sisa dianggap lunas; pengembalian sebagian bisa dicatat sesudahnya', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c, 300_000);
    // Pengembalian hanya untuk pesanan batal.
    const early = await post(c, `/orders/${orderId}/refunds`, { amount: 1000, method: 'CASH' });
    expect(errorCode(early)).toBe('ORDER_NOT_CANCELLED');

    expect(await markNoShow(db, orderId, after)).toBe(true);
    expect(await invoice(c, invoiceId)).toMatchObject({
      paymentState: 'PAID',
      outstanding: 0,
      writtenOff: 700_000,
      refunded: 0,
    });

    const refund = (amount: number, token = c.admin) =>
      post(c, `/orders/${orderId}/refunds`, { amount, method: 'CASH' }, token);
    expect((await refund(1000, c.coordinator)).status).toBe(403);
    expect((await refund(200_000)).status).toBe(201);
    // Kumulatif harus tetap lebih kecil dari uang yang diterima.
    expect(errorCode(await refund(100_000))).toBe('REFUND_TOO_LARGE');
    // Dua permintaan serentak tidak melewati batas.
    const both = await Promise.all([refund(60_000), refund(60_000)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await invoice(c, invoiceId)).refunded).toBe(260_000);
  });

  it('belum bayar: invoice di-void', async () => {
    const c = await setup();
    const { orderId, invoiceId } = await seed(c);
    expect(await markNoShow(db, orderId, after)).toBe(true);
    expect(await invoice(c, invoiceId)).toMatchObject({ status: 'VOID', outstanding: 0 });
  });
});
