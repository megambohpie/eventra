import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type {
  HandoverDocumentDto,
  InvoiceSummaryDto,
  LateFeeDto,
  LateFeePolicyDto,
  LiveStockAssetDto,
  LiveStockDto,
  OrderDto,
  PickListDto,
  ScanOutcomeDto,
} from '@eventra/shared';
import { createTestApp, db, loginAs, resetDb } from '../test/helpers';
import { expireNoShows, pickupDeadline } from './orders/noShow';

const V1 = '/api/v1';
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const errorCode = (res: request.Response) => (res.body as { error: { code: string } }).error.code;
const data = <T>(res: request.Response) => (res.body as { data: T }).data;

const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let seq = 0;
const token = (n: number) => `qr-${String(n).padStart(4, '0')}-xxxxxxxxxxxxxxxxxxxx`;

async function seedProduct(name: string, stock: number) {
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
          code: `AST-W${String(seq).padStart(5, '0')}`,
          qrToken: token(seq),
          productId: product.id,
        },
      }),
    );
  }
  return { product, assets };
}

interface Ctx {
  app: Express;
  admin: string;
  warehouse: string;
  customerId: string;
  warehouseUserId: string;
}

async function setup(): Promise<Ctx> {
  const { app } = createTestApp();
  const admin = await loginAs(app, 'ADMIN');
  const warehouse = await loginAs(app, 'WAREHOUSE');
  const wh = await db.user.findFirstOrThrow({ where: { role: 'WAREHOUSE' } });
  const customer = await db.customer.create({
    data: { type: 'COMPANY', name: 'PT Acara', phone: '021' },
  });
  return { app, admin, warehouse, customerId: customer.id, warehouseUserId: wh.id };
}

/** Pesanan lengkap hingga SCHEDULED (PIC lengkap) atau CONFIRMED bila `schedule` false. */
async function order(
  c: Ctx,
  items: { productId: string; quantity: number }[],
  start = '2027-03-08',
  end = '2027-03-09',
  schedule = true,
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
  if (schedule) expect((await post(`/orders/${id}/schedule`)).status).toBe(200);
  return data<OrderDto>(await request(c.app).get(`${V1}/orders/${id}`).set(auth(c.admin)));
}

const createPick = (c: Ctx, orderId: string) =>
  request(c.app).post(`${V1}/pick-lists`).set(auth(c.warehouse)).send({ orderId });
const scan = (c: Ctx, pickId: string, body: object, tok = c.warehouse) =>
  request(c.app).post(`${V1}/pick-lists/${pickId}/scan`).set(auth(tok)).send(body);
const getPick = async (c: Ctx, id: string) =>
  data<PickListDto>(await request(c.app).get(`${V1}/pick-lists/${id}`).set(auth(c.warehouse)));

async function dispatched(
  c: Ctx,
  productId: string,
  assets: { qrToken: string; code: string }[],
  qty: number,
) {
  const o = await order(c, [{ productId, quantity: qty }]);
  const pick = data<PickListDto>(await createPick(c, o.id));
  for (const a of assets.slice(0, qty)) {
    expect((await scan(c, pick.id, { action: 'PICK', qrToken: a.qrToken })).status).toBe(200);
  }
  for (const a of assets.slice(0, qty)) {
    expect((await scan(c, pick.id, { action: 'VERIFY', qrToken: a.qrToken })).status).toBe(200);
  }
  const out = await request(c.app)
    .post(`${V1}/pick-lists/${pick.id}/checkout`)
    .set(auth(c.warehouse))
    .send({});
  expect(out.status).toBe(200);
  return { order: o, pick: data<PickListDto>(out) };
}

describe('Fase 04 — gudang, scan, dokumen serah-terima', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('konfirmasi pesanan otomatis membuat pick list (tanpa langkah manual)', async () => {
    const c = await setup();
    const { product } = await seedProduct('Speaker', 2);
    const o = await order(c, [{ productId: product.id, quantity: 1 }]);
    const lists = await db.pickList.findMany({ where: { orderId: o.id } });
    expect(lists).toHaveLength(1);
    expect(lists[0]?.status).toBe('OPEN');
    // Muncul di daftar gudang tanpa membuat manual.
    const res = await request(c.app).get(`${V1}/pick-lists`).set(auth(c.warehouse));
    expect(res.status).toBe(200);
    expect(
      data<{ items: { orderNumber: string }[] }>(res).items.map((p) => p.orderNumber),
    ).toContain(o.number);
  });

  it('RBAC: owner membaca, field PIC ditolak, gudang boleh menulis', async () => {
    const c = await setup();
    const { product } = await seedProduct('Speaker', 2);
    const o = await order(c, [{ productId: product.id, quantity: 1 }]);
    const owner = await loginAs(c.app, 'OWNER');
    const field = await loginAs(c.app, 'FIELD_PIC');

    expect((await request(c.app).get(`${V1}/pick-lists`).set(auth(owner))).status).toBe(200);
    expect((await request(c.app).get(`${V1}/pick-lists`).set(auth(field))).status).toBe(403);
    expect(
      (await request(c.app).post(`${V1}/pick-lists`).set(auth(field)).send({ orderId: o.id }))
        .status,
    ).toBe(403);
    expect((await createPick(c, o.id)).status).toBe(200);
    const again = await createPick(c, o.id);
    expect(again.status).toBe(200); // satu pick list aktif per pesanan: yang sama dikembalikan
    expect(data<PickListDto>(again).id).toBe(data<PickListDto>(await createPick(c, o.id)).id);
    expect((await request(c.app).get(`${V1}/pick-lists`)).status).toBe(401);
  });

  it('pick list hanya untuk pesanan terkonfirmasi dan memakai konversi paket', async () => {
    const c = await setup();
    const { product: panel } = await seedProduct('Panel', 8);
    const { product: led } = await seedProduct('LED 1m', 0);
    await db.productBundle.create({
      data: { productId: led.id, componentProductId: panel.id, quantity: 4 },
    });
    const draft = await request(c.app)
      .post(`${V1}/orders`)
      .set(auth(c.admin))
      .send({
        customerId: c.customerId,
        startDate: '2027-03-08',
        endDate: '2027-03-08',
        eventLocation: 'X',
        items: [{ productId: led.id, quantity: 2 }],
      });
    expect((await createPick(c, data<OrderDto>(draft).id)).status).toBe(409);

    const o = await order(
      c,
      [{ productId: led.id, quantity: 2 }],
      '2027-04-01',
      '2027-04-02',
      false,
    );
    const pick = data<PickListDto>(await createPick(c, o.id));
    expect(pick.number).toMatch(/^PKL-\d{4}-\d{6}$/);
    expect(pick.lines).toEqual([
      expect.objectContaining({ productId: panel.id, required: 8, picked: 0 }),
    ]);
  });

  it('scan salah atau kurang memblokir; hasil scan tercatat termasuk yang ditolak', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 3);
    const { assets: otherAssets } = await seedProduct('Kabel', 1);
    const [a1, a2, a3] = assets;
    if (!a1 || !a2 || !a3) throw new Error('seed');
    const damaged = await db.asset.create({
      data: {
        code: 'AST-DMG01',
        qrToken: token(900),
        productId: product.id,
        condition: 'DAMAGED',
      },
    });
    const o = await order(c, [{ productId: product.id, quantity: 2 }]);
    const pick = data<PickListDto>(await createPick(c, o.id));

    const unknown = await scan(c, pick.id, { action: 'PICK', qrToken: 'tidak-dikenal-123456789' });
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown)).toBe('SCAN_UNKNOWN_QR');
    const wrongProduct = await scan(c, pick.id, {
      action: 'PICK',
      qrToken: otherAssets[0]?.qrToken,
    });
    expect(errorCode(wrongProduct)).toBe('SCAN_PRODUCT_NOT_REQUIRED');
    const dmg = await scan(c, pick.id, { action: 'PICK', qrToken: damaged.qrToken });
    expect(errorCode(dmg)).toBe('SCAN_ASSET_DAMAGED');
    // Verifikasi akhir lewat kode aset/checklist diizinkan untuk gudang, Owner, dan Admin (scan.manual);
    // aset belum dipilih sehingga ditolak oleh aturan pick list (bukan 403).
    const typed = await scan(c, pick.id, { action: 'VERIFY', assetCode: a1.code });
    expect(errorCode(typed)).toBe('SCAN_NOT_IN_PICK_LIST');
    const adminTyped = await scan(c, pick.id, { action: 'VERIFY', assetCode: a1.code }, c.admin);
    expect(errorCode(adminTyped)).toBe('SCAN_NOT_IN_PICK_LIST');

    // Pilih lewat QR dan lewat kode aset (manual).
    const p1 = await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken });
    expect(p1.status).toBe(200);
    expect(data<ScanOutcomeDto>(p1).item.status).toBe('PICKED');
    expect((await scan(c, pick.id, { action: 'PICK', assetCode: a2.code })).status).toBe(200);
    expect(errorCode(await scan(c, pick.id, { action: 'PICK', qrToken: a3.qrToken }))).toBe(
      'SCAN_QUANTITY_FULL',
    );
    expect(errorCode(await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken }))).toBe(
      'SCAN_ALREADY_PICKED',
    );
    expect((await db.asset.findUniqueOrThrow({ where: { id: a1.id } })).status).toBe('RESERVED');

    // Checkout sebelum verifikasi diblokir; aset di luar pick list ditolak saat verifikasi.
    const early = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/checkout`)
      .set(auth(c.warehouse))
      .send({});
    expect(errorCode(early)).toBe('PICK_LIST_NOT_VERIFIED');
    expect(errorCode(await scan(c, pick.id, { action: 'VERIFY', qrToken: a3.qrToken }))).toBe(
      'SCAN_NOT_IN_PICK_LIST',
    );
    expect((await scan(c, pick.id, { action: 'VERIFY', qrToken: a1.qrToken })).status).toBe(200);
    expect(errorCode(await scan(c, pick.id, { action: 'VERIFY', qrToken: a1.qrToken }))).toBe(
      'SCAN_ALREADY_VERIFIED',
    );
    expect(
      errorCode(
        await request(c.app)
          .post(`${V1}/pick-lists/${pick.id}/checkout`)
          .set(auth(c.warehouse))
          .send({}),
      ),
    ).toBe('PICK_LIST_NOT_VERIFIED');
    const last = await scan(c, pick.id, { action: 'VERIFY', qrToken: a2.qrToken });
    expect(data<ScanOutcomeDto>(last).pickList.status).toBe('VERIFIED');

    // Setelah verifikasi, aset yang berubah rusak memblokir checkout.
    await db.asset.update({ where: { id: a2.id }, data: { condition: 'DAMAGED' } });
    const blocked = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/checkout`)
      .set(auth(c.warehouse))
      .send({});
    expect(errorCode(blocked)).toBe('CHECKOUT_BLOCKED');
    await db.asset.update({ where: { id: a2.id }, data: { condition: 'GOOD' } });

    const log = await getPick(c, pick.id);
    const rejected = log.scans.filter((s) => s.result === 'REJECTED').map((s) => s.reason);
    expect(rejected).toEqual(
      expect.arrayContaining([
        'SCAN_PRODUCT_NOT_REQUIRED',
        'SCAN_ASSET_DAMAGED',
        'SCAN_QUANTITY_FULL',
        'SCAN_NOT_IN_PICK_LIST',
        'SCAN_ALREADY_VERIFIED',
      ]),
    );
    const audits = await db.auditLog.count({ where: { action: 'scan.rejected' } });
    expect(audits).toBeGreaterThanOrEqual(5);
  });

  it('aset yang salah dipilih dapat dilepas; pesanan batal melepas aset terpilih', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const [a1, a2] = assets;
    if (!a1 || !a2) throw new Error('seed');
    const o = await order(c, [{ productId: product.id, quantity: 1 }]);
    const pick = data<PickListDto>(await createPick(c, o.id));
    const picked = data<ScanOutcomeDto>(
      await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken }),
    );

    const removed = await request(c.app)
      .delete(`${V1}/pick-lists/${pick.id}/items/${picked.item.id}`)
      .set(auth(c.warehouse));
    expect(removed.status).toBe(200);
    expect((await db.asset.findUniqueOrThrow({ where: { id: a1.id } })).status).toBe('AVAILABLE');
    expect(await db.pickListItem.count({ where: { pickListId: pick.id } })).toBe(1); // riwayat tersimpan

    await scan(c, pick.id, { action: 'PICK', qrToken: a2.qrToken });
    const cancelled = await request(c.app)
      .post(`${V1}/orders/${o.id}/cancel`)
      .set(auth(c.admin))
      .send({});
    expect(cancelled.status).toBe(200);
    expect((await db.asset.findUniqueOrThrow({ where: { id: a2.id } })).status).toBe('AVAILABLE');
    expect((await getPick(c, pick.id)).status).toBe('CANCELLED');
  });

  it('dua pick list tidak dapat memegang aset yang sama secara bersamaan', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const [a1] = assets;
    if (!a1) throw new Error('seed');
    const o1 = await order(c, [{ productId: product.id, quantity: 1 }], '2027-05-01', '2027-05-01');
    const o2 = await order(c, [{ productId: product.id, quantity: 1 }], '2027-05-01', '2027-05-01');
    const p1 = data<PickListDto>(await createPick(c, o1.id));
    const p2 = data<PickListDto>(await createPick(c, o2.id));

    const results = await Promise.all([
      scan(c, p1.id, { action: 'PICK', qrToken: a1.qrToken }),
      scan(c, p2.id, { action: 'PICK', qrToken: a1.qrToken }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const holders = await db.pickListItem.count({
      where: { assetId: a1.id, status: { in: ['PICKED', 'VERIFIED'] } },
    });
    expect(holders).toBe(1);
  });

  it('memilih aset yang masih dipakai menyebut pesanan pemakainya', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const [a1] = assets;
    if (!a1) throw new Error('seed');
    const o1 = await order(c, [{ productId: product.id, quantity: 1 }], '2027-05-01', '2027-05-01');
    const o2 = await order(c, [{ productId: product.id, quantity: 1 }], '2027-05-02', '2027-05-02');
    const p1 = data<PickListDto>(await createPick(c, o1.id));
    const p2 = data<PickListDto>(await createPick(c, o2.id));
    expect((await scan(c, p1.id, { action: 'PICK', qrToken: a1.qrToken })).status).toBe(200);

    const res = await scan(c, p2.id, { action: 'PICK', qrToken: a1.qrToken });
    expect(res.status).toBe(409);
    const err = (
      res.body as { error: { code: string; message: string; fields: Record<string, string[]> } }
    ).error;
    expect(err.code).toBe('SCAN_ASSET_IN_USE');
    expect(err.fields.order).toEqual([o1.number]);
    expect(err.fields.pickList).toEqual([p1.number]);
    expect(err.message).toContain(o1.number);
    // Penolakan tetap tercatat sebagai scan event REJECTED dengan alasan yang sama.
    const rejected = await db.scanEvent.findFirst({
      where: { pickListId: p2.id, result: 'REJECTED' },
    });
    expect(rejected?.reason).toBe('SCAN_ASSET_IN_USE');
    // Rincian tersimpan agar log scan dapat menampilkan pesanan pemakainya.
    expect(JSON.parse(rejected?.note ?? '{}')).toMatchObject({ order: [o1.number] });
  });

  it('stok langsung: ready vs sedang keluar per produk, beserta pesanan yang memegang aset', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 5);
    const before = await request(c.app).get(`${V1}/stock/live`).set(auth(c.warehouse));
    expect(before.status).toBe(200);
    expect(data<LiveStockDto>(before).totals).toMatchObject({ total: 5, ready: 5, out: 0 });

    // 2 aset keluar; 1 aset diservis (tidak tersedia).
    const { order: o, pick } = await dispatched(c, product.id, assets, 2);
    const svc = assets[4];
    if (!svc) throw new Error('seed');
    await db.asset.update({ where: { id: svc.id }, data: { status: 'IN_SERVICE' } });

    const live = data<LiveStockDto>(
      await request(c.app).get(`${V1}/stock/live`).set(auth(c.warehouse)),
    );
    expect(live.totals).toEqual({ total: 5, ready: 2, prepared: 0, out: 2, unavailable: 1 });
    expect(live.products).toEqual([
      expect.objectContaining({
        productName: 'Speaker',
        total: 5,
        ready: 2,
        out: 2,
        unavailable: 1,
      }),
    ]);
    expect(live.holding).toHaveLength(2);
    expect(live.holding[0]).toMatchObject({
      status: 'CHECKED_OUT',
      bucket: 'OUT',
      orderId: o.id,
      orderNumber: o.number,
      pickListNumber: pick.number,
    });
    expect(live.holding[0]?.customerName).toBe('PT Acara');

    // Daftar aset per produk dan kelompok (untuk panel samping di halaman stok langsung).
    const list = async (bucket: string) =>
      request(c.app)
        .get(`${V1}/stock/live/assets?productId=${product.id}&bucket=${bucket}`)
        .set(auth(c.warehouse));
    const ready = data<LiveStockAssetDto[]>(await list('READY'));
    expect(ready.map((a) => a.assetCode).sort()).toEqual(
      [assets[2], assets[3]].map((a) => a?.code).sort(),
    );
    expect(ready.every((a) => a.orderId === null && a.bucket === 'READY')).toBe(true);
    const outList = data<LiveStockAssetDto[]>(await list('OUT'));
    expect(outList).toHaveLength(2);
    expect(outList.every((a) => a.orderNumber === o.number && a.condition === 'GOOD')).toBe(true);
    // Tanggal keluar = tanggal checkout nyata (bukan rencana); tanggal kembali = akhir sewa pesanan.
    expect(outList.every((a) => !a.outPlanned && /^\d{4}-\d{2}-\d{2}$/.test(a.outDate ?? ''))).toBe(
      true,
    );
    expect(outList.every((a) => a.dueDate === o.endDate.slice(0, 10))).toBe(true);
    expect(data<LiveStockAssetDto[]>(await list('UNAVAILABLE')).map((a) => a.assetCode)).toEqual([
      svc.code,
    ]);
    expect((await list('BOGUS')).status).toBe(400);
  });

  it('alur keluar → dokumen → tanda tangan → revisi (dokumen immutable)', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const { order: o, pick } = await dispatched(c, product.id, assets, 2);

    expect(pick.status).toBe('DISPATCHED');
    expect(
      data<OrderDto>(await request(c.app).get(`${V1}/orders/${o.id}`).set(auth(c.admin))).status,
    ).toBe('IN_PROGRESS');
    for (const a of assets) {
      expect((await db.asset.findUniqueOrThrow({ where: { id: a.id } })).status).toBe(
        'CHECKED_OUT',
      );
    }
    const doc = pick.documents[0];
    if (!doc) throw new Error('dokumen keluar tidak ada');
    expect(doc.type).toBe('OUT');
    expect(doc.number).toMatch(/^SJ-\d{4}-\d{6}$/);
    expect(doc.payload.items.map((i) => i.assetCode).sort()).toEqual(
      assets.map((a) => a.code).sort(),
    );
    expect(doc.payload.items.every((i) => i.condition === 'GOOD' && i.scannedAt)).toBe(true);

    const pdf = await request(c.app)
      .get(`${V1}/handover-documents/${doc.id}/pdf`)
      .set(auth(c.warehouse))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    const customerPic = o.pics.find((p) => p.role === 'CUSTOMER_PIC');
    const whPic = o.pics.find((p) => p.role === 'WAREHOUSE_OUT');
    const whInPic = o.pics.find((p) => p.role === 'WAREHOUSE_IN');
    if (!customerPic || !whPic || !whInPic) throw new Error('pic');
    const sign = (role: string, picId: string, tok = c.warehouse) =>
      request(c.app)
        .post(`${V1}/handover-documents/${doc.id}/sign`)
        .set(auth(tok))
        .send({ role, picId, image: PNG_1X1 });

    expect(errorCode(await sign('WAREHOUSE', customerPic.id))).toBe('SIGNER_INVALID');
    // Satu PIC gudang (peran keluar maupun kembali) boleh menandatangani; penyewa tidak.
    void whInPic;
    const bad = await request(c.app)
      .post(`${V1}/handover-documents/${doc.id}/sign`)
      .set(auth(c.warehouse))
      .send({ role: 'WAREHOUSE', picId: whPic.id, image: 'data:image/png;base64,AAAA' });
    expect(errorCode(bad)).toBe('INVALID_IMAGE');
    expect((await sign('WAREHOUSE', whPic.id)).status).toBe(200);
    expect(errorCode(await sign('WAREHOUSE', whPic.id))).toBe('ALREADY_SIGNED');
    const signed = data<HandoverDocumentDto>(await sign('COUNTERPART', customerPic.id));
    expect(signed.fullySigned).toBe(true);
    expect(signed.signatures.map((s) => s.signerName).sort()).toEqual(['Budi', 'User WAREHOUSE']);

    // Dokumen bertanda tangan tidak dapat diubah/dihapus, bahkan lewat SQL langsung.
    await expect(
      db.handoverDocument.update({ where: { id: doc.id }, data: { number: 'SJ-X' } }),
    ).rejects.toThrow();
    await expect(db.handoverDocument.delete({ where: { id: doc.id } })).rejects.toThrow();
    await expect(
      db.documentSignature.deleteMany({ where: { documentId: doc.id } }),
    ).rejects.toThrow();

    // Revisi: versi baru dengan nomor sama; versi lama tetap utuh dan tidak bisa ditandatangani lagi.
    const revise = await request(c.app)
      .post(`${V1}/handover-documents/${doc.id}/revise`)
      .set(auth(c.warehouse))
      .send({ reason: 'Koreksi PIC penerima' });
    expect(revise.status).toBe(201);
    const v2 = data<HandoverDocumentDto>(revise);
    expect(v2.number).toBe(doc.number);
    expect(v2.version).toBe(2);
    expect(v2.signatures).toHaveLength(0);
    expect(v2.revisionReason).toBe('Koreksi PIC penerima');
    const v1 = data<HandoverDocumentDto>(
      await request(c.app).get(`${V1}/handover-documents/${doc.id}`).set(auth(c.warehouse)),
    );
    expect(v1.isLatest).toBe(false);
    expect(v1.signatures).toHaveLength(2);
    expect(errorCode(await sign('COUNTERPART', customerPic.id))).toBe('DOCUMENT_SUPERSEDED');
    const field = await request(c.app)
      .post(`${V1}/handover-documents/${doc.id}/revise`)
      .set(auth(c.warehouse))
      .send({ reason: 'Lagi' });
    expect(errorCode(field)).toBe('DOCUMENT_SUPERSEDED');

    // Scan event append-only.
    await expect(db.scanEvent.deleteMany({})).rejects.toThrow();
  });

  it('pengembalian: selisih, kondisi, foto, scan terlambat, dan berita acara', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 3);
    const [a1, a2] = assets;
    const spare = assets[2];
    if (!a1 || !a2 || !spare) throw new Error('seed');
    const { order: o, pick } = await dispatched(c, product.id, assets, 2);
    const ret = (body: object) =>
      request(c.app)
        .post(`${V1}/pick-lists/${pick.id}/return/scan`)
        .set(auth(c.warehouse))
        .send(body);
    const complete = (body: object = {}) =>
      request(c.app)
        .post(`${V1}/pick-lists/${pick.id}/return/complete`)
        .set(auth(c.warehouse))
        .send(body);

    expect(errorCode(await ret({ qrToken: 'tidak-dikenal-123456789', condition: 'GOOD' }))).toBe(
      'SCAN_UNKNOWN_QR',
    );
    // Aset di luar pengeluaran tidak boleh diterima kembali.
    expect(errorCode(await ret({ qrToken: spare.qrToken, condition: 'GOOD' }))).toBe(
      'SCAN_NOT_IN_PICK_LIST',
    );

    const r1 = await ret({ qrToken: a1.qrToken, condition: 'POOR', note: 'Lecet' });
    expect(r1.status).toBe(200);
    const item1 = data<ScanOutcomeDto>(r1).item;
    expect(item1).toMatchObject({
      status: 'RETURNED',
      returnCondition: 'POOR',
      returnNote: 'Lecet',
    });
    expect(errorCode(await ret({ qrToken: a1.qrToken, condition: 'GOOD' }))).toBe(
      'SCAN_ALREADY_RETURNED',
    );
    const back = await db.asset.findUniqueOrThrow({ where: { id: a1.id } });
    expect(back).toMatchObject({ status: 'AVAILABLE', condition: 'POOR' });

    // Foto: hanya JPEG/PNG valid, maksimal 5 per aset.
    const photo = (bytes: Buffer, type = 'image/jpeg') =>
      request(c.app)
        .post(`${V1}/pick-lists/${pick.id}/items/${item1.id}/photos`)
        .set(auth(c.warehouse))
        .set('Content-Type', type)
        .send(bytes);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    expect(errorCode(await photo(Buffer.from('bukan gambar'), 'image/jpeg'))).toBe('INVALID_IMAGE');
    for (let i = 0; i < 5; i += 1) expect((await photo(jpeg)).status).toBe(201);
    expect(errorCode(await photo(jpeg))).toBe('PHOTO_LIMIT');
    const dto = await getPick(c, pick.id);
    const photoIds = dto.items.find((i) => i.id === item1.id)?.photoIds ?? [];
    expect(photoIds).toHaveLength(5);
    const image = await request(c.app)
      .get(`${V1}/pick-lists/${pick.id}/items/${item1.id}/photos/${photoIds[0]}`)
      .set(auth(c.warehouse));
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toBe('image/jpeg');

    // Selesaikan dengan selisih: wajib konfirmasi eksplisit.
    expect(errorCode(await complete())).toBe('RETURN_INCOMPLETE');
    const issue = data<PickListDto>(
      await complete({ acceptMissing: true, note: 'a2 belum kembali' }),
    );
    expect(issue.status).toBe('RETURN_ISSUE');
    expect(issue.items.find((i) => i.assetCode === a2.code)?.status).toBe('MISSING');
    expect((await db.asset.findUniqueOrThrow({ where: { id: a2.id } })).status).toBe(
      'ISSUE_ON_SITE',
    );
    expect(
      data<OrderDto>(await request(c.app).get(`${V1}/orders/${o.id}`).set(auth(c.admin))).status,
    ).toBe('ISSUE');
    const returnDoc1 = issue.documents.find((d) => d.type === 'RETURN');
    expect(returnDoc1?.payload.summary).toEqual({ expected: 2, returned: 1, missing: 1 });
    expect(returnDoc1?.number).toMatch(/^BAR-\d{4}-\d{6}$/);
    // Aset hilang tidak boleh dialokasikan ke pick list lain.
    const o2 = await order(c, [{ productId: product.id, quantity: 1 }], '2027-06-01', '2027-06-01');
    const p2 = data<PickListDto>(await createPick(c, o2.id));
    expect(errorCode(await scan(c, p2.id, { action: 'PICK', qrToken: a2.qrToken }))).toBe(
      'SCAN_ASSET_MISSING',
    );

    // Aset ditemukan terlambat dan rusak → karantina, berita acara direvisi, pesanan selesai.
    expect((await ret({ qrToken: a2.qrToken, condition: 'DAMAGED' })).status).toBe(200);
    expect((await db.asset.findUniqueOrThrow({ where: { id: a2.id } })).status).toBe('QUARANTINED');
    const done = data<PickListDto>(await complete());
    expect(done.status).toBe('RETURNED');
    const returnDocs = done.documents.filter((d) => d.type === 'RETURN');
    expect(returnDocs.map((d) => d.version)).toEqual([1, 2]);
    expect(returnDocs[1]?.number).toBe(returnDoc1?.number);
    expect(returnDocs[1]?.payload.summary).toEqual({ expected: 2, returned: 2, missing: 0 });
    expect(returnDocs[0]?.payload.summary.missing).toBe(1); // versi lama tidak berubah
    expect(
      data<OrderDto>(await request(c.app).get(`${V1}/orders/${o.id}`).set(auth(c.admin))).status,
    ).toBe('COMPLETED');

    // Semua aktivitas ada di audit log.
    for (const action of [
      'pick_list.create',
      'pick_list.pick',
      'pick_list.verify',
      'pick_list.checkout',
      'pick_list.return_scan',
      'pick_list.return_complete',
      'pick_list.photo',
    ]) {
      expect(await db.auditLog.count({ where: { action } }), action).toBeGreaterThan(0);
    }
  });

  it('tab daftar gudang: perlu dikeluarkan, di luar, konfirmasi kembali, selesai', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Lampu', 2);
    const [a1, a2] = assets;
    if (!a1 || !a2) throw new Error('seed');

    const list = async (tab: string) =>
      data<{ items: { id: string }[]; total: number }>(
        await request(c.app).get(`${V1}/pick-lists?tab=${tab}`).set(auth(c.warehouse)),
      );
    const counts = async () =>
      data<Record<string, number>>(
        await request(c.app).get(`${V1}/pick-lists/tab-counts`).set(auth(c.warehouse)),
      );

    // Pick list baru: perlu dikeluarkan.
    const o = await order(c, [{ productId: product.id, quantity: 1 }]);
    const pick = data<PickListDto>(await createPick(c, o.id));
    expect((await list('TO_DISPATCH')).items.map((i) => i.id)).toContain(pick.id);
    expect(await counts()).toEqual({ TO_DISPATCH: 1, OUT: 0, RETURN_CHECK: 0, DONE: 0 });

    // Sudah keluar dan masa sewa belum lewat: di luar.
    expect((await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken })).status).toBe(200);
    expect((await scan(c, pick.id, { action: 'VERIFY', qrToken: a1.qrToken })).status).toBe(200);
    const out = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/checkout`)
      .set(auth(c.warehouse))
      .send({});
    expect(out.status).toBe(200);
    expect((await list('OUT')).items.map((i) => i.id)).toContain(pick.id);
    expect(await counts()).toEqual({ TO_DISPATCH: 0, OUT: 1, RETURN_CHECK: 0, DONE: 0 });

    // Masa sewa lewat tetapi belum dikonfirmasi kembali: pindah ke konfirmasi kembali.
    await db.order.update({
      where: { id: o.id },
      data: { endDate: new Date('2020-01-02'), startDate: new Date('2020-01-01') },
    });
    expect((await list('OUT')).total).toBe(0);
    expect((await list('RETURN_CHECK')).items.map((i) => i.id)).toContain(pick.id);

    // Dikembalikan: selesai.
    const back = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/return/scan`)
      .set(auth(c.warehouse))
      .send({ qrToken: a1.qrToken, condition: 'GOOD' });
    expect(back.status).toBe(200);
    const done = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/return/complete`)
      .set(auth(c.warehouse))
      .send({});
    expect(done.status).toBe(200);
    expect(await counts()).toEqual({ TO_DISPATCH: 0, OUT: 0, RETURN_CHECK: 0, DONE: 1 });
    expect(
      errorCode(await request(c.app).get(`${V1}/pick-lists?tab=XYZ`).set(auth(c.warehouse))),
    ).toBeTruthy();
  });

  it('batal setelah keluar: stok kembali hanya setelah semua barang diterima gudang', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const [a1, a2] = assets;
    if (!a1 || !a2) throw new Error('seed');
    const { order: o, pick } = await dispatched(c, product.id, assets, 2);
    const held = () =>
      db.stockAllocation.count({ where: { orderId: o.id, status: { in: ['HOLD', 'CONFIRMED'] } } });
    const send = (path: string, body: object, as = c.warehouse) =>
      request(c.app).post(`${V1}${path}`).set(auth(as)).send(body);
    const status = async () => (await db.order.findUniqueOrThrow({ where: { id: o.id } })).status;

    const cancel = await send(`/orders/${o.id}/cancel`, {}, c.admin);
    expect(cancel.status).toBe(200);
    expect(await status()).toBe('IN_PROGRESS');
    expect(await held()).toBeGreaterThan(0);

    // Baru satu barang kembali: pesanan bermasalah, stok tetap ditahan.
    const back = (qrToken: string) =>
      send(`/pick-lists/${pick.id}/return/scan`, { qrToken, condition: 'GOOD' });
    expect((await back(a1.qrToken)).status).toBe(200);
    const partial = await send(`/pick-lists/${pick.id}/return/complete`, { acceptMissing: true });
    expect(partial.status).toBe(200);
    expect(await status()).toBe('ISSUE');
    expect(await held()).toBeGreaterThan(0);

    // Sisanya menyusul: pesanan batal dan stok kembali.
    expect((await back(a2.qrToken)).status).toBe(200);
    expect((await send(`/pick-lists/${pick.id}/return/complete`, {})).status).toBe(200);
    expect(await status()).toBe('CANCELLED');
    expect(await held()).toBe(0);
  });

  it('checkout butuh pesanan SCHEDULED', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 1);
    const [a1] = assets;
    if (!a1) throw new Error('seed');
    const o = await order(
      c,
      [{ productId: product.id, quantity: 1 }],
      '2027-07-01',
      '2027-07-01',
      false,
    );
    const pick = data<PickListDto>(await createPick(c, o.id));
    await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken });
    await scan(c, pick.id, { action: 'VERIFY', qrToken: a1.qrToken });
    const out = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/checkout`)
      .set(auth(c.warehouse))
      .send({});
    expect(out.status).toBe(200); // pesanan terkonfirmasi langsung boleh keluar (tanpa jadwal)
  });

  it('batas keluar = akhir hari sewa pertama (24:00 WIB): lewat batas → batal otomatis, tagihan ditutup, gudang diblokir', async () => {
    // Batas untuk sewa 16 Nov = 16 Nov 24:00 WIB = 16 Nov 17:00 UTC.
    expect(pickupDeadline(new Date('2026-11-16T00:00:00Z')).toISOString()).toBe(
      '2026-11-16T17:00:00.000Z',
    );

    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const [a1] = assets;
    if (!a1) throw new Error('seed');
    const o = await order(c, [{ productId: product.id, quantity: 1 }], '2027-08-10', '2027-08-11');
    const pick = data<PickListDto>(await createPick(c, o.id));
    expect((await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken })).status).toBe(200);

    const get = async () =>
      data<OrderDto>(await request(c.app).get(`${V1}/orders/${o.id}`).set(auth(c.admin)));
    // Sebelum batas: job tidak menyentuh pesanan.
    expect(await expireNoShows(db, new Date('2027-08-10T16:59:00Z'))).toBe(0);
    expect((await get()).status).toBe('SCHEDULED');

    // Sesudah 24:00 WIB hari sewa pertama, barang belum keluar → batal otomatis.
    expect(await expireNoShows(db, new Date('2027-08-10T17:00:01Z'))).toBe(1);
    const after = await get();
    expect(after.status).toBe('CANCELLED');
    expect(after.noShowAt).not.toBeNull();
    expect(after.history.at(-1)?.note).toContain('dianggap lunas');
    // Pick list dibatalkan dan aset yang sudah dipilih kembali tersedia.
    expect((await getPick(c, pick.id)).status).toBe('CANCELLED');
    expect((await db.asset.findUniqueOrThrow({ where: { id: a1.id } })).status).toBe('AVAILABLE');
    // Aman dijalankan berulang.
    expect(await expireNoShows(db, new Date('2027-08-10T18:00:00Z'))).toBe(0);

    // Gudang tidak bisa menyiapkan lagi.
    const again = await scan(c, pick.id, { action: 'PICK', qrToken: a1.qrToken });
    expect(again.status).toBe(409);
    expect(errorCode(again)).toBe('PICKUP_DEADLINE_PASSED');
    expect(errorCode(await createPick(c, o.id))).toBe('PICKUP_DEADLINE_PASSED');
  });

  it('gerbang lazy: aksi gudang setelah batas membatalkan pesanan walau job belum jalan', async () => {
    const c = await setup();
    const { product } = await seedProduct('Mic', 1);
    const o = await order(c, [{ productId: product.id, quantity: 1 }], '2027-09-01', '2027-09-01');
    // Geser tanggal sewa ke masa lalu seolah hari sewa sudah lewat tanpa barang keluar.
    await db.order.update({ where: { id: o.id }, data: { startDate: new Date('2026-01-01') } });
    const res = await createPick(c, o.id);
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('PICKUP_DEADLINE_PASSED');
    const after = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.status).toBe('CANCELLED');
    expect(after.noShowAt).not.toBeNull();
  });
});

describe('Denda keterlambatan pengembalian', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  const wibToday = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  const daysAgo = (n: number) =>
    new Date(Date.parse(`${wibToday()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

  /** Keluarkan satu aset, atur masa sewa selesai `late` hari lalu, lalu selesaikan pengembalian. */
  async function returnLate(c: Ctx, late: number) {
    const { product, assets } = await seedProduct('Speaker', 1);
    const { order: o, pick } = await dispatched(c, product.id, assets, 1);
    await db.order.update({
      where: { id: o.id },
      data: {
        subtotal: 1_000_000n,
        startDate: new Date(`${daysAgo(late + 1)}T00:00:00Z`),
        endDate: new Date(`${daysAgo(late)}T00:00:00Z`),
      },
    });
    const a1 = assets[0];
    if (!a1) throw new Error('seed');
    const back = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/return/scan`)
      .set(auth(c.warehouse))
      .send({ qrToken: a1.qrToken, condition: 'GOOD' });
    expect(back.status).toBe(200);
    const done = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/return/complete`)
      .set(auth(c.warehouse))
      .send({});
    expect(done.status).toBe(200);
    return { orderId: o.id, pickId: pick.id };
  }

  const fees = async (c: Ctx, orderId: string) =>
    data<LateFeeDto[]>(
      await request(c.app).get(`${V1}/orders/${orderId}/late-fees`).set(auth(c.admin)),
    );

  it('default nonaktif: pengembalian terlambat tidak dikenai denda', async () => {
    const c = await setup();
    const policy = data<LateFeePolicyDto>(
      await request(c.app).get(`${V1}/settings/late-fee-policy`).set(auth(c.admin)),
    );
    expect(policy.enabled).toBe(false);
    const { orderId } = await returnLate(c, 3);
    expect(await fees(c, orderId)).toEqual([]);
  });

  it('hanya Owner yang mengubah kebijakan; Admin ditolak', async () => {
    const c = await setup();
    const owner = await loginAs(c.app, 'OWNER');
    const body = { enabled: true, percentPerDay: 10, graceDays: 1 };
    const denied = await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(c.admin))
      .send(body);
    expect(denied.status).toBe(403);
    const ok = await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(owner))
      .send(body);
    expect(ok.status).toBe(200);
    expect(data<LateFeePolicyDto>(ok)).toEqual(body);
    const bad = await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(owner))
      .send({ ...body, percentPerDay: 150 });
    expect(bad.status).toBe(400);
  });

  it('aktif: denda = persen × sewa × (hari terlambat − toleransi), sekali per pick list', async () => {
    const c = await setup();
    const owner = await loginAs(c.app, 'OWNER');
    await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(owner))
      .send({ enabled: true, percentPerDay: 10, graceDays: 1 });
    const { orderId, pickId } = await returnLate(c, 3);
    const [fee, ...rest] = await fees(c, orderId);
    expect(rest).toEqual([]);
    expect(fee).toMatchObject({
      pickListId: pickId,
      daysLate: 3,
      chargeableDays: 2,
      percentPerDay: 10,
      graceDays: 1,
      baseAmount: 1_000_000,
      amount: 200_000,
      status: 'ACTIVE',
    });
    // Ditagih lewat invoice terpisah (kind LATE_FEE) agar masuk pembayaran/piutang.
    const inv = await db.invoice.findMany({ where: { orderId, kind: 'LATE_FEE' } });
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ rentAmount: 200_000n, depositAmount: 0n, status: 'ISSUED' });
    expect(fee?.invoiceId).toBe(inv[0]?.id);
  });

  it('kembali tepat waktu atau dalam toleransi tidak didenda', async () => {
    const c = await setup();
    const owner = await loginAs(c.app, 'OWNER');
    await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(owner))
      .send({ enabled: true, percentPerDay: 10, graceDays: 2 });
    const { orderId } = await returnLate(c, 2);
    expect(await fees(c, orderId)).toEqual([]);
  });

  it('Owner menghapuskan denda dengan alasan; nominal tetap, tidak bisa dua kali', async () => {
    const c = await setup();
    const owner = await loginAs(c.app, 'OWNER');
    await request(c.app)
      .put(`${V1}/settings/late-fee-policy`)
      .set(auth(owner))
      .send({ enabled: true, percentPerDay: 5, graceDays: 0 });
    const { orderId } = await returnLate(c, 2);
    const fee = (await fees(c, orderId))[0];
    if (!fee) throw new Error('denda tidak terbentuk');
    expect(fee.amount).toBe(100_000);

    const waive = (token: string, reason = 'Keterlambatan karena cuaca') =>
      request(c.app).post(`${V1}/late-fees/${fee.id}/waive`).set(auth(token)).send({ reason });
    expect((await waive(c.admin)).status).toBe(403);
    expect((await waive(owner, 'x')).status).toBe(400);
    const done = await waive(owner);
    expect(done.status).toBe(200);
    expect(data<LateFeeDto>(done)).toMatchObject({
      status: 'WAIVED',
      amount: 100_000,
      waiveReason: 'Keterlambatan karena cuaca',
    });
    expect(errorCode(await waive(owner))).toBe('LATE_FEE_ALREADY_WAIVED');
    const feeInvoice = await db.invoice.findUniqueOrThrow({ where: { id: fee.invoiceId ?? '' } });
    expect(feeInvoice.status).toBe('VOID');
    const audit = await db.auditLog.findFirst({ where: { action: 'late_fee.waive' } });
    expect(audit).not.toBeNull();
  });
});

describe('Perpanjangan sewa', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  const extend = (c: Ctx, orderId: string, body: object, tok = c.admin) =>
    request(c.app).post(`${V1}/orders/${orderId}/extend`).set(auth(tok)).send(body);
  const allocDates = async (orderId: string) =>
    (
      await db.stockAllocation.findMany({
        where: { orderId, status: 'CONFIRMED' },
        orderBy: { date: 'asc' },
      })
    ).map((a) => a.date.toISOString().slice(0, 10));

  it('memperpanjang pesanan berjalan: stok hari tambahan, harga, riwayat, dan invoice tambahan terpisah', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const { order: o } = await dispatched(c, product.id, assets, 1);
    expect(await allocDates(o.id)).toEqual(['2027-03-08', '2027-03-09']);
    const baseInvoices = await db.invoice.findMany({ where: { orderId: o.id } });
    expect(baseInvoices).toHaveLength(1);

    const preview = await request(c.app)
      .get(`${V1}/orders/${o.id}/extension-preview?newEndDate=2027-03-11`)
      .set(auth(c.admin));
    expect(preview.status).toBe(200);
    expect(data<{ extraDays: number; amount: number; available: boolean }>(preview)).toMatchObject({
      extraDays: 2,
      amount: 200_000,
      available: true,
    });

    const res = await extend(c, o.id, { newEndDate: '2027-03-11', note: 'Acara diperpanjang' });
    expect(res.status).toBe(200);
    const after = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.endDate.toISOString().slice(0, 10)).toBe('2027-03-11');
    expect(after.subtotal).toBe(200_000n + 200_000n);
    expect(after.status).toBe('IN_PROGRESS');
    expect(await allocDates(o.id)).toEqual([
      '2027-03-08',
      '2027-03-09',
      '2027-03-10',
      '2027-03-11',
    ]);

    // Invoice awal tidak berubah; invoice tambahan hanya untuk biaya hari tambahan.
    const invoices = await db.invoice.findMany({
      where: { orderId: o.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(invoices).toHaveLength(2);
    expect(invoices[0]?.rentAmount).toBe(baseInvoices[0]?.rentAmount);
    expect(invoices[1]?.rentAmount).toBe(200_000n);
    expect(invoices[1]?.status).toBe('ISSUED');
    const list = data<{ items: InvoiceSummaryDto[] }>(
      await request(c.app).get(`${V1}/invoices?orderId=${o.id}`).set(auth(c.admin)),
    );
    expect(list.items).toHaveLength(2);

    const history = data<
      { extraDays: number; amount: number; invoiceNumber: string; note: string }[]
    >(await request(c.app).get(`${V1}/orders/${o.id}/extensions`).set(auth(c.admin)));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      extraDays: 2,
      amount: 200_000,
      invoiceNumber: invoices[1]?.number,
      note: 'Acara diperpanjang',
    });
    expect(await db.auditLog.count({ where: { action: 'order.extend' } })).toBe(1);

    // Perpanjangan kedua menambah lagi.
    expect((await extend(c, o.id, { newEndDate: '2027-03-12' })).status).toBe(200);
    expect(await allocDates(o.id)).toHaveLength(5);
    expect((await db.invoice.count({ where: { orderId: o.id } })) as number).toBe(3);
  });

  it('menolak tanggal tidak valid, hak akses salah, dan pesanan yang sudah kembali', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const { order: o, pick } = await dispatched(c, product.id, assets, 1);

    expect(errorCode(await extend(c, o.id, { newEndDate: '2027-03-09' }))).toBe(
      'INVALID_EXTENSION_DATE',
    );
    expect(errorCode(await extend(c, o.id, { newEndDate: '2027-03-12', extraAmount: 5 }))).toBe(
      'EXTRA_AMOUNT_NOT_ALLOWED',
    );
    expect((await extend(c, o.id, { newEndDate: '2027-03-12' }, c.warehouse)).status).toBe(403);
    expect(
      (await extend(c, '00000000-0000-4000-8000-000000000000', { newEndDate: '2027-03-12' }))
        .status,
    ).toBe(404);

    const a1 = assets[0];
    if (!a1) throw new Error('seed');
    await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/return/scan`)
      .set(auth(c.warehouse))
      .send({ qrToken: a1.qrToken, condition: 'GOOD' });
    expect(
      (
        await request(c.app)
          .post(`${V1}/pick-lists/${pick.id}/return/complete`)
          .set(auth(c.warehouse))
          .send({})
      ).status,
    ).toBe(200);
    expect(errorCode(await extend(c, o.id, { newEndDate: '2027-03-12' }))).toBe(
      'ORDER_NOT_EXTENDABLE',
    );
  });

  it('tidak overbooking: hari tambahan yang sudah dipakai pesanan lain menolak perpanjangan tanpa efek samping', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 1);
    const { order: o } = await dispatched(c, product.id, assets, 1);
    // Pesanan lain memakai satu-satunya unit pada 10 Maret.
    await order(c, [{ productId: product.id, quantity: 1 }], '2027-03-10', '2027-03-10');

    const res = await extend(c, o.id, { newEndDate: '2027-03-11' });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INSUFFICIENT_STOCK');
    const after = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.endDate.toISOString().slice(0, 10)).toBe('2027-03-09');
    expect(await allocDates(o.id)).toEqual(['2027-03-08', '2027-03-09']);
    expect(await db.invoice.count({ where: { orderId: o.id } })).toBe(1);
    expect(await db.orderExtension.count({ where: { orderId: o.id } })).toBe(0);
  });

  it('pesanan borongan: biaya perpanjangan wajib diisi manual dan menambah total borongan', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 1);
    const { order: o } = await dispatched(c, product.id, assets, 1);
    await db.order.update({
      where: { id: o.id },
      data: { pricingMode: 'LUMP', lumpTotal: 500_000n, subtotal: 500_000n },
    });
    expect(errorCode(await extend(c, o.id, { newEndDate: '2027-03-10' }))).toBe(
      'EXTRA_AMOUNT_REQUIRED',
    );
    expect((await extend(c, o.id, { newEndDate: '2027-03-10', extraAmount: 150_000 })).status).toBe(
      200,
    );
    const after = await db.order.findUniqueOrThrow({ where: { id: o.id } });
    expect(after.lumpTotal).toBe(650_000n);
    expect(after.subtotal).toBe(650_000n);
    const inv = await db.invoice.findFirstOrThrow({
      where: { orderId: o.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(inv.rentAmount).toBe(150_000n);
  });
});
