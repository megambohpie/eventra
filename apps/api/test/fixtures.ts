import { expect } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { OrderDto } from '@eventra/shared';
import { createTestApp, db, loginAs } from './helpers';

export const V1 = '/api/v1';
export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
export const errorCode = (res: request.Response) =>
  (res.body as { error: { code: string } }).error.code;
export const data = <T>(res: request.Response) => (res.body as { data: T }).data;

let seq = 0;

export async function seedProduct(name: string, stock: number) {
  const category =
    (await db.category.findFirst({ where: { name: 'Umum' } })) ??
    (await db.category.create({ data: { name: 'Umum' } }));
  const product = await db.product.create({
    data: {
      name,
      categoryId: category.id,
      pricingUnit: 'PCS',
      unitLabel: 'pcs',
      price: 100000n,
      deposit: 0n,
    },
  });
  const assets = [];
  for (let i = 0; i < stock; i += 1) {
    seq += 1;
    assets.push(
      await db.asset.create({
        data: {
          code: `AST-T${String(seq).padStart(5, '0')}`,
          qrToken: `qr-t${String(seq).padStart(4, '0')}-xxxxxxxxxxxxxxxxxxxx`,
          productId: product.id,
        },
      }),
    );
  }
  return { product, assets };
}

export interface Ctx {
  app: Express;
  admin: string;
  warehouse: string;
  customerId: string;
  warehouseUserId: string;
}

export async function setup(): Promise<Ctx> {
  const { app } = createTestApp();
  const admin = await loginAs(app, 'ADMIN');
  const warehouse = await loginAs(app, 'WAREHOUSE');
  const wh = await db.user.findFirstOrThrow({ where: { role: 'WAREHOUSE' } });
  const customer = await db.customer.create({
    data: { type: 'COMPANY', name: 'PT Acara', phone: '021' },
  });
  return { app, admin, warehouse, customerId: customer.id, warehouseUserId: wh.id };
}

/** Pesanan hingga SCHEDULED (pick list dibuat otomatis saat konfirmasi). */
export async function order(
  c: Ctx,
  items: { productId: string; quantity: number }[],
  start: string,
  end: string,
): Promise<OrderDto> {
  const post = (path: string, body: object = {}) =>
    request(c.app).post(`${V1}${path}`).set(auth(c.admin)).send(body);
  const created = await post('/orders', {
    customerId: c.customerId,
    startDate: start,
    endDate: end,
    eventLocation: 'Balai Kartini',
    items,
  });
  expect(created.status).toBe(201);
  const id = data<OrderDto>(created).id;
  const pics = [
    { role: 'CUSTOMER_PIC', source: 'CUSTOMER', name: 'Budi', phone: '0812' },
    { role: 'WAREHOUSE_OUT', source: 'OWNER', userId: c.warehouseUserId },
    { role: 'WAREHOUSE_IN', source: 'OWNER', userId: c.warehouseUserId },
    { role: 'FIELD', source: 'CUSTOMER', name: 'Sari', phone: '0813' },
  ];
  for (const pic of pics) expect((await post(`/orders/${id}/pics`, pic)).status).toBe(201);
  expect((await post(`/orders/${id}/submit`)).status).toBe(200);
  expect((await post(`/orders/${id}/quote`)).status).toBe(200);
  expect((await post(`/orders/${id}/confirm`)).status).toBe(200);
  expect((await post(`/orders/${id}/schedule`)).status).toBe(200);
  return data<OrderDto>(await request(c.app).get(`${V1}/orders/${id}`).set(auth(c.admin)));
}

export interface AssetRef {
  id: string;
  code: string;
  qrToken: string;
}

export const pickOf = async (orderId: string) =>
  db.pickList.findFirstOrThrow({ where: { orderId, status: { not: 'CANCELLED' } } });

/** Keluarkan pesanan dari gudang: pilih, verifikasi, checkout (aset dan hitungan). */
export async function dispatchOrder(
  c: Ctx,
  o: OrderDto,
  assets: AssetRef[],
  counts: { productId: string; quantity: number }[] = [],
) {
  const pick = await pickOf(o.id);
  const post = (path: string, body: object) =>
    request(c.app).post(`${V1}/pick-lists/${pick.id}${path}`).set(auth(c.warehouse)).send(body);
  for (const a of assets) {
    expect((await post('/scan', { action: 'PICK', qrToken: a.qrToken })).status).toBe(200);
  }
  for (const a of assets) {
    expect((await post('/scan', { action: 'VERIFY', qrToken: a.qrToken })).status).toBe(200);
  }
  for (const k of counts) {
    expect((await post('/count', { action: 'OUT', ...k })).status).toBe(200);
  }
  expect((await post('/checkout', {})).status).toBe(200);
  return pick;
}

export const returnScan = (c: Ctx, pickId: string, qrToken: string) =>
  request(c.app)
    .post(`${V1}/pick-lists/${pickId}/return/scan`)
    .set(auth(c.warehouse))
    .send({ qrToken, condition: 'GOOD' });
export const returnComplete = (c: Ctx, pickId: string, body: object = {}) =>
  request(c.app)
    .post(`${V1}/pick-lists/${pickId}/return/complete`)
    .set(auth(c.warehouse))
    .send(body);
