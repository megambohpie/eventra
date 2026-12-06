import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { OrderDto, Page, TransferDto } from '@eventra/shared';
import { db, loginAs, resetDb } from '../test/helpers';

import {
  V1,
  auth,
  data,
  dispatchOrder,
  errorCode,
  order,
  pickOf,
  returnComplete,
  returnScan,
  seedProduct,
  setup,
  type AssetRef,
  type Ctx,
} from '../test/fixtures';

const createTransfer = (c: Ctx, body: object, token = c.admin) =>
  request(c.app).post(`${V1}/transfers`).set(auth(token)).send(body);

/** Contoh PRD: A tgl 1–6 memakai 20, B tgl 7 butuh 40 → 20 langsung dari A, 20 dari gudang. */
async function scenario(c: Ctx) {
  const { product } = await seedProduct('Videotron', 40);
  const a = await order(c, [{ productId: product.id, quantity: 20 }], '2027-03-01', '2027-03-06');
  const b = await order(c, [{ productId: product.id, quantity: 40 }], '2027-03-07', '2027-03-09');
  return { product, a, b };
}

describe('Fase 10 — rencana transfer antar-event', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('admin merencanakan transfer sebagian (20 dari asal, sisa dari gudang)', async () => {
    const c = await setup();
    const { product, a, b } = await scenario(c);
    const res = await createTransfer(c, {
      fromOrderId: a.id,
      toOrderId: b.id,
      note: 'Langsung dari lokasi A',
      lines: [{ productId: product.id, quantity: 20 }],
    });
    expect(res.status).toBe(201);
    const t = data<TransferDto>(res);
    expect(t.status).toBe('PLANNED');
    expect(t.number).toMatch(/^TRF-\d{4}-\d{6}$/);
    expect(t.from.number).toBe(a.number);
    expect(t.to.number).toBe(b.number);
    expect(t.lines).toEqual([
      {
        productId: product.id,
        productName: 'Videotron',
        quantity: 20,
        unitLabel: 'pcs',
        countable: false,
        handed: 0,
      },
    ]);
    // Rencana tidak menyentuh stok/aset gudang.
    expect(await db.asset.count({ where: { status: { not: 'AVAILABLE' } } })).toBe(0);
    const audit = await db.auditLog.findFirst({ where: { action: 'transfer.create' } });
    expect(audit?.entityId).toBe(t.id);
  });

  it('menolak jumlah melebihi asal atau tujuan, termasuk gabungan transfer lain', async () => {
    const c = await setup();
    const { product, a, b } = await scenario(c);
    const body = (quantity: number) => ({
      fromOrderId: a.id,
      toOrderId: b.id,
      lines: [{ productId: product.id, quantity }],
    });
    const over = await createTransfer(c, body(25));
    expect(over.status).toBe(409);
    expect(errorCode(over)).toBe('TRANSFER_EXCEEDS_ORIGIN');

    expect((await createTransfer(c, body(15))).status).toBe(201);
    const combined = await createTransfer(c, body(10));
    expect(combined.status).toBe(409);
    expect(errorCode(combined)).toBe('TRANSFER_EXCEEDS_ORIGIN');
    expect((await createTransfer(c, body(5))).status).toBe(201);
  });

  it('menolak jumlah melebihi kebutuhan tujuan (kasus tujuan lebih kecil)', async () => {
    const c = await setup();
    const { product } = await seedProduct('Videotron', 40);
    const a = await order(c, [{ productId: product.id, quantity: 30 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 15 }], '2027-03-07', '2027-03-09');
    const res = await createTransfer(c, {
      fromOrderId: a.id,
      toOrderId: b.id,
      lines: [{ productId: product.id, quantity: 30 }],
    });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('TRANSFER_EXCEEDS_TARGET');
    expect(
      (
        await createTransfer(c, {
          fromOrderId: a.id,
          toOrderId: b.id,
          lines: [{ productId: product.id, quantity: 15 }],
        })
      ).status,
    ).toBe(201);
  });

  it('menolak jadwal tumpang tindih, pesanan sama, dan produk yang tidak dibutuhkan', async () => {
    const c = await setup();
    const { product } = await seedProduct('Videotron', 100);
    const { product: other } = await seedProduct('Kabel', 10);
    const a = await order(c, [{ productId: product.id, quantity: 5 }], '2027-03-01', '2027-03-06');
    const overlap = await order(
      c,
      [{ productId: product.id, quantity: 5 }],
      '2027-03-06',
      '2027-03-08',
    );
    const lines = [{ productId: product.id, quantity: 1 }];
    const r1 = await createTransfer(c, { fromOrderId: a.id, toOrderId: overlap.id, lines });
    expect(r1.status).toBe(409);
    expect(errorCode(r1)).toBe('TRANSFER_SCHEDULE_OVERLAP');

    const r2 = await createTransfer(c, { fromOrderId: a.id, toOrderId: a.id, lines });
    expect(r2.status).toBe(400);
    expect(errorCode(r2)).toBe('TRANSFER_SAME_ORDER');

    const later = await order(
      c,
      [{ productId: product.id, quantity: 5 }],
      '2027-03-10',
      '2027-03-11',
    );
    const r3 = await createTransfer(c, {
      fromOrderId: a.id,
      toOrderId: later.id,
      lines: [{ productId: other.id, quantity: 1 }],
    });
    expect(r3.status).toBe(409);
    expect(errorCode(r3)).toBe('TRANSFER_PRODUCT_NOT_IN_ORDERS');
  });

  it('ubah rencana lalu batalkan; setelah batal tidak bisa diubah, jumlah dilepas', async () => {
    const c = await setup();
    const { product, a, b } = await scenario(c);
    const t = data<TransferDto>(
      await createTransfer(c, {
        fromOrderId: a.id,
        toOrderId: b.id,
        lines: [{ productId: product.id, quantity: 20 }],
      }),
    );
    const put = await request(c.app)
      .put(`${V1}/transfers/${t.id}`)
      .set(auth(c.admin))
      .send({ note: 'Revisi', lines: [{ productId: product.id, quantity: 12 }] });
    expect(put.status).toBe(200);
    expect(data<TransferDto>(put).lines[0]?.quantity).toBe(12);
    expect(data<TransferDto>(put).note).toBe('Revisi');

    const cancel = await request(c.app)
      .post(`${V1}/transfers/${t.id}/cancel`)
      .set(auth(c.warehouse))
      .send({ reason: 'Jadwal berubah di sisi gudang' });
    expect(cancel.status).toBe(200);
    expect(data<TransferDto>(cancel).status).toBe('CANCELLED');

    const again = await request(c.app)
      .put(`${V1}/transfers/${t.id}`)
      .set(auth(c.admin))
      .send({ lines: [{ productId: product.id, quantity: 5 }] });
    expect(again.status).toBe(409);
    expect(errorCode(again)).toBe('TRANSFER_NOT_PLANNED');
    const cancelAgain = await request(c.app)
      .post(`${V1}/transfers/${t.id}/cancel`)
      .set(auth(c.admin))
      .send({ reason: 'Coba lagi' });
    expect(cancelAgain.status).toBe(409);

    // Jumlah yang dibatalkan tidak lagi dihitung.
    expect(
      (
        await createTransfer(c, {
          fromOrderId: a.id,
          toOrderId: b.id,
          lines: [{ productId: product.id, quantity: 20 }],
        })
      ).status,
    ).toBe(201);
  });

  it('bantuan form: pesanan layak dan sisa jumlah yang dapat dipindah', async () => {
    const c = await setup();
    const { product, a, b } = await scenario(c);
    const eligible = await request(c.app).get(`${V1}/transfers/eligible-orders`).set(auth(c.admin));
    expect(eligible.status).toBe(200);
    expect(
      data<{ id: string }[]>(eligible)
        .map((o) => o.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());

    const q = (extra = '') =>
      request(c.app)
        .get(`${V1}/transfers/plan-options?fromOrderId=${a.id}&toOrderId=${b.id}${extra}`)
        .set(auth(c.admin));
    const before = data<{ productId: string; maxQuantity: number }[]>(await q());
    expect(before).toEqual([
      expect.objectContaining({
        productId: product.id,
        maxQuantity: 20,
        fromQuantity: 20,
        toQuantity: 40,
      }),
    ]);
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 15 }]);
    expect(data<{ maxQuantity: number }[]>(await q())[0]?.maxQuantity).toBe(5);
    // Saat mengubah transfer itu sendiri, jumlahnya tidak dihitung terpakai.
    expect(
      data<{ maxQuantity: number }[]>(await q(`&excludeTransferId=${t.id}`))[0]?.maxQuantity,
    ).toBe(20);
    // Koordinator (hanya baca) tidak boleh memakai bantuan form rencana.
    const coordinator = await loginAs(c.app, 'OPS_COORDINATOR');
    expect(
      (await request(c.app).get(`${V1}/transfers/eligible-orders`).set(auth(coordinator))).status,
    ).toBe(403);
  });

  it('RBAC: koordinator hanya baca, PIC lapangan hanya melihat pesanannya, gudang menulis', async () => {
    const c = await setup();
    const { product, a, b } = await scenario(c);
    const body = {
      fromOrderId: a.id,
      toOrderId: b.id,
      lines: [{ productId: product.id, quantity: 10 }],
    };
    const coordinator = await loginAs(c.app, 'OPS_COORDINATOR');
    const field = await loginAs(c.app, 'FIELD_PIC');
    expect((await createTransfer(c, body, coordinator)).status).toBe(403);
    expect((await createTransfer(c, body, field)).status).toBe(403);
    const t = data<TransferDto>(await createTransfer(c, body, c.warehouse));

    const asCoordinator = await request(c.app).get(`${V1}/transfers`).set(auth(coordinator));
    expect(data<Page<TransferDto>>(asCoordinator).items).toHaveLength(1);
    // PIC lapangan (akun) belum ditugaskan pada pesanan mana pun.
    const asField = await request(c.app).get(`${V1}/transfers`).set(auth(field));
    expect(data<Page<TransferDto>>(asField).items).toHaveLength(0);
    expect((await request(c.app).get(`${V1}/transfers/${t.id}`).set(auth(field))).status).toBe(404);

    // Setelah ditugaskan sebagai PIC lapangan pesanan asal, transfer terlihat.
    const fieldUser = await db.user.findFirstOrThrow({ where: { role: 'FIELD_PIC' } });
    await db.orderPic.create({
      data: {
        orderId: a.id,
        role: 'FIELD',
        source: 'OWNER',
        userId: fieldUser.id,
        name: fieldUser.name,
      },
    });
    const visible = await request(c.app).get(`${V1}/transfers/${t.id}`).set(auth(field));
    expect(visible.status).toBe(200);
    const byOrder = await request(c.app)
      .get(`${V1}/transfers?orderId=${b.id}&status=PLANNED`)
      .set(auth(c.admin));
    expect(data<Page<TransferDto>>(byOrder).items.map((i) => i.id)).toEqual([t.id]);
  });
});

// ---------- 10.3 cek di lokasi asal ----------

const handoverScan = (c: Ctx, transferId: string, body: object, token = c.warehouse) =>
  request(c.app).post(`${V1}/transfers/${transferId}/handover/scan`).set(auth(token)).send(body);
const handoverComplete = (c: Ctx, transferId: string, body: object = {}, token = c.warehouse) =>
  request(c.app)
    .post(`${V1}/transfers/${transferId}/handover/complete`)
    .set(auth(token))
    .send(body);
async function plan(
  c: Ctx,
  from: OrderDto,
  to: OrderDto,
  lines: { productId: string; quantity: number }[],
) {
  const res = await createTransfer(c, { fromOrderId: from.id, toOrderId: to.id, lines });
  expect(res.status).toBe(201);
  return data<TransferDto>(res);
}

describe('Fase 10 — cek di lokasi asal', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('kasus 20 m: seluruh barang asal diserahkan ke tujuan, gudang tidak tersentuh', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 40);
    const a = await order(c, [{ productId: product.id, quantity: 20 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 40 }], '2027-03-07', '2027-03-09');
    const mine = assets.slice(0, 20);
    await dispatchOrder(c, a, mine);
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 20 }]);

    for (const asset of mine) {
      const res = await handoverScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' });
      expect(res.status).toBe(200);
    }
    const done = await handoverComplete(c, t.id);
    expect(done.status).toBe(200);
    const dto = data<TransferDto>(done);
    expect(dto.status).toBe('IN_TRANSIT');
    expect(dto.items).toHaveLength(20);
    expect(dto.lines[0]?.handed).toBe(20);
    expect(dto.checkedAt).not.toBeNull();

    // Barang dalam perjalanan, tidak kembali ke gudang; sisa stok gudang tetap tersedia.
    expect(await db.asset.count({ where: { status: 'IN_TRANSIT' } })).toBe(20);
    expect(await db.asset.count({ where: { status: 'AVAILABLE' } })).toBe(20);
    expect(await db.pickListItem.count({ where: { status: 'TRANSFERRED' } })).toBe(20);

    // Retur A: semua barang sudah dialihkan → pick list asal selesai otomatis saat cek asal dikunci, tanpa selisih.
    const pick = await pickOf(a.id);
    expect((await returnComplete(c, pick.id)).status).toBe(409);
    expect((await db.order.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('COMPLETED');
    expect((await db.pickList.findUniqueOrThrow({ where: { id: pick.id } })).status).toBe(
      'RETURNED',
    );

    // Rencana tidak dapat diubah/dibatalkan lagi.
    const cancel = await request(c.app)
      .post(`${V1}/transfers/${t.id}/cancel`)
      .set(auth(c.admin))
      .send({ reason: 'Terlambat dibatalkan' });
    expect(cancel.status).toBe(409);
  });

  it('kasus 30 m: 15 ke tujuan, 15 sisanya pulang ke gudang', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 40);
    const a = await order(c, [{ productId: product.id, quantity: 30 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 15 }], '2027-03-07', '2027-03-09');
    const mine = assets.slice(0, 30);
    const pick = await dispatchOrder(c, a, mine);
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 15 }]);

    // Sebelum cek transfer selesai, retur A ditahan.
    const early = await returnScan(c, pick.id, mine[20]!.qrToken);
    expect(early.status).toBe(409);
    expect(errorCode(early)).toBe('TRANSFER_CHECK_PENDING');

    for (const asset of mine.slice(0, 15)) {
      expect(
        (await handoverScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' })).status,
      ).toBe(200);
    }
    expect((await handoverComplete(c, t.id)).status).toBe(200);
    for (const asset of mine.slice(15))
      expect((await returnScan(c, pick.id, asset.qrToken)).status).toBe(200);
    expect((await returnComplete(c, pick.id)).status).toBe(200);

    expect((await db.order.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('COMPLETED');
    expect(await db.asset.count({ where: { status: 'IN_TRANSIT' } })).toBe(15);
    expect(await db.asset.count({ where: { status: 'AVAILABLE' } })).toBe(25);
  });

  it('kurang dari rencana wajib dikonfirmasi; sisanya jadi selisih tanggung jawab asal', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 40);
    const a = await order(c, [{ productId: product.id, quantity: 5 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 5 }], '2027-03-07', '2027-03-09');
    const mine = assets.slice(0, 5);
    const pick = await dispatchOrder(c, a, mine);
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 5 }]);

    const empty = await handoverComplete(c, t.id, { acceptShortfall: true });
    expect(errorCode(empty)).toBe('TRANSFER_EMPTY');
    for (const asset of mine.slice(0, 3)) {
      expect(
        (await handoverScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' })).status,
      ).toBe(200);
    }
    const short = await handoverComplete(c, t.id);
    expect(short.status).toBe(409);
    expect(errorCode(short)).toBe('TRANSFER_SHORTFALL');
    expect((await handoverComplete(c, t.id, { acceptShortfall: true })).status).toBe(200);

    // 2 aset tidak ada: retur A mencatat selisih dan pesanan A bermasalah.
    const blocked = await returnComplete(c, pick.id);
    expect(errorCode(blocked)).toBe('RETURN_INCOMPLETE');
    expect((await returnComplete(c, pick.id, { acceptMissing: true })).status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('ISSUE');
    expect(await db.pickListItem.count({ where: { status: 'MISSING' } })).toBe(2);
  });

  it('aset rusak tetap ikut, ditandai, dan temuan kerusakan tercatat di pesanan asal tanpa tagihan', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 10);
    const a = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-07', '2027-03-09');
    await dispatchOrder(c, a, assets.slice(0, 2));
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 2 }]);

    const bad = await handoverScan(c, t.id, {
      qrToken: assets[0]!.qrToken,
      condition: 'DAMAGED',
      note: 'Panel retak',
    });
    expect(bad.status).toBe(200);
    expect(
      (await handoverScan(c, t.id, { qrToken: assets[1]!.qrToken, condition: 'GOOD' })).status,
    ).toBe(200);

    const dto = data<TransferDto>(bad);
    expect(dto.items.find((i) => i.assetCode === assets[0]!.code)?.damagedFromOrigin).toBe(true);
    const damaged = await db.asset.findUniqueOrThrow({ where: { id: assets[0]!.id } });
    expect(damaged.condition).toBe('DAMAGED');
    expect(damaged.status).toBe('IN_TRANSIT'); // tidak masuk karantina: ikut ke tujuan apa adanya

    const findings = await db.damageFinding.findMany();
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      orderId: a.id,
      assetId: assets[0]!.id,
      kind: 'DAMAGED',
      status: 'PENDING',
      note: 'Panel retak',
      invoiceId: null,
    });
    expect(await db.invoice.count({ where: { kind: 'DAMAGE' } })).toBe(0);
  });

  it('menolak scan yang tidak sah dan mencatatnya sebagai REJECTED', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 10);
    const { assets: otherAssets } = await seedProduct('Kabel', 2);
    const a = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-07', '2027-03-09');
    await dispatchOrder(c, a, assets.slice(0, 2));
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 1 }]);
    const body = (qrToken: string) => ({ qrToken, condition: 'GOOD' });

    const notOut = await handoverScan(c, t.id, body(assets[5]!.qrToken)); // di gudang, bukan pesanan A
    expect(errorCode(notOut)).toBe('SCAN_NOT_IN_PICK_LIST');
    const wrongProduct = await handoverScan(c, t.id, body(otherAssets[0]!.qrToken));
    expect(errorCode(wrongProduct)).toBe('SCAN_NOT_IN_PICK_LIST');
    expect((await handoverScan(c, t.id, body(assets[0]!.qrToken))).status).toBe(200);
    const twice = await handoverScan(c, t.id, body(assets[0]!.qrToken));
    expect(errorCode(twice)).toBe('SCAN_ALREADY_HANDED');
    const full = await handoverScan(c, t.id, body(assets[1]!.qrToken)); // rencana hanya 1
    expect(errorCode(full)).toBe('TRANSFER_LINE_FULL');
    const unknown = await handoverScan(c, t.id, body('qr-unknown-xxxxxxxxxxxxxxxxxxxx'));
    expect(unknown.status).toBe(404);

    const rejected = await db.scanEvent.count({
      where: { action: 'TRANSFER_OUT', result: 'REJECTED' },
    });
    expect(rejected).toBe(5);

    // Ketik kode aset hanya untuk peran dengan scan.manual; PIC lapangan wajib QR.
    const field = await loginAs(c.app, 'FIELD_PIC');
    const manual = await handoverScan(
      c,
      t.id,
      { assetCode: assets[1]!.code, condition: 'GOOD' },
      field,
    );
    expect(manual.status).toBe(403);
  });

  it('PIC lapangan hanya boleh mengecek pesanan tempat ia ditugaskan', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 10);
    const a = await order(c, [{ productId: product.id, quantity: 1 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 1 }], '2027-03-07', '2027-03-09');
    await dispatchOrder(c, a, assets.slice(0, 1));
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 1 }]);
    const field = await loginAs(c.app, 'FIELD_PIC');
    const fieldUser = await db.user.findFirstOrThrow({ where: { role: 'FIELD_PIC' } });
    const body = { qrToken: assets[0]!.qrToken, condition: 'GOOD' };

    expect((await handoverScan(c, t.id, body, field)).status).toBe(403);
    await db.orderPic.create({
      data: {
        orderId: a.id,
        role: 'FIELD',
        source: 'OWNER',
        userId: fieldUser.id,
        name: fieldUser.name,
      },
    });
    expect((await handoverScan(c, t.id, body, field)).status).toBe(200);
    expect((await handoverComplete(c, t.id, {}, field)).status).toBe(200);
  });

  it('barang tanpa QR: jumlah dihitung, dibatasi rencana, dan tidak dianggap hilang saat retur', async () => {
    const c = await setup();
    const cable = await db.product.create({
      data: {
        name: 'Kabel jumper',
        pricingUnit: 'PCS',
        unitLabel: 'pcs',
        price: 1000n,
        deposit: 0n,
        stockMode: 'UNLIMITED',
      },
    });
    const a = await order(c, [{ productId: cable.id, quantity: 30 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: cable.id, quantity: 15 }], '2027-03-07', '2027-03-09');
    const pick = await dispatchOrder(c, a, [], [{ productId: cable.id, quantity: 30 }]);
    const t = await plan(c, a, b, [{ productId: cable.id, quantity: 15 }]);
    const count = (quantity: number) =>
      request(c.app)
        .post(`${V1}/transfers/${t.id}/handover/count`)
        .set(auth(c.warehouse))
        .send({ productId: cable.id, quantity });

    const over = await count(16);
    expect(errorCode(over)).toBe('TRANSFER_LINE_FULL');
    expect((await count(10)).status).toBe(200);
    const upd = await count(15);
    expect(data<TransferDto>(upd).items).toHaveLength(1);
    expect(data<TransferDto>(upd).lines[0]?.handed).toBe(15);
    expect((await handoverComplete(c, t.id)).status).toBe(200);

    // Retur A: 15 pulang ke gudang; maksimal pulang = dikemas − dialihkan.
    const tooMany = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/count`)
      .set(auth(c.warehouse))
      .send({ action: 'RETURN', productId: cable.id, quantity: 16 });
    expect(errorCode(tooMany)).toBe('COUNT_EXCEEDS_PACKED');
    const ok = await request(c.app)
      .post(`${V1}/pick-lists/${pick.id}/count`)
      .set(auth(c.warehouse))
      .send({ action: 'RETURN', productId: cable.id, quantity: 15 });
    expect(ok.status).toBe(200);
    expect((await returnComplete(c, pick.id)).status).toBe(200);
    const status = await db.order.findUniqueOrThrow({ where: { id: a.id } });
    expect(status.status).toBe('COMPLETED');
    const history = await db.orderStatusEvent.findFirstOrThrow({
      where: { orderId: a.id, toStatus: 'COMPLETED' },
    });
    expect(history.note ?? '').not.toContain('hitung kurang');
  });
});

// ---------- 10.4 terima di lokasi tujuan ----------

const receiveScan = (c: Ctx, transferId: string, body: object, token = c.warehouse) =>
  request(c.app).post(`${V1}/transfers/${transferId}/receive/scan`).set(auth(token)).send(body);
const receiveComplete = (c: Ctx, transferId: string, body: object = {}, token = c.warehouse) =>
  request(c.app).post(`${V1}/transfers/${transferId}/receive/complete`).set(auth(token)).send(body);

/** Pilih dan verifikasi aset untuk pesanan (tanpa checkout). */
async function stage(c: Ctx, o: OrderDto, assets: AssetRef[]) {
  const pick = await pickOf(o.id);
  const post = (body: object) =>
    request(c.app).post(`${V1}/pick-lists/${pick.id}/scan`).set(auth(c.warehouse)).send(body);
  for (const a of assets)
    expect((await post({ action: 'PICK', qrToken: a.qrToken })).status).toBe(200);
  for (const a of assets)
    expect((await post({ action: 'VERIFY', qrToken: a.qrToken })).status).toBe(200);
  return pick;
}
const checkout = (c: Ctx, pickId: string) =>
  request(c.app).post(`${V1}/pick-lists/${pickId}/checkout`).set(auth(c.warehouse)).send({});

/** A (3 unit) sudah keluar dan dicek; B butuh 5 → 3 dari A, 2 dari gudang. */
async function inTransit(c: Ctx, damagedFirst = false) {
  const { product, assets } = await seedProduct('Videotron', 10);
  const a = await order(c, [{ productId: product.id, quantity: 3 }], '2027-03-01', '2027-03-06');
  const b = await order(c, [{ productId: product.id, quantity: 5 }], '2027-03-07', '2027-03-09');
  const mine = assets.slice(0, 3);
  const aPick = await dispatchOrder(c, a, mine);
  const t = await plan(c, a, b, [{ productId: product.id, quantity: 3 }]);
  for (const [i, asset] of mine.entries()) {
    const condition = damagedFirst && i === 0 ? 'DAMAGED' : 'GOOD';
    expect((await handoverScan(c, t.id, { qrToken: asset.qrToken, condition })).status).toBe(200);
  }
  expect((await handoverComplete(c, t.id)).status).toBe(200);
  return { product, assets, a, b, t, mine, aPick, rest: assets.slice(3) };
}

describe('Fase 10 — terima di lokasi tujuan', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('bagian gudang tujuan boleh keluar dulu; penerimaan kemudian merevisi dokumen keluar', async () => {
    const c = await setup();
    const { b, t, mine, aPick, rest } = await inTransit(c);

    // Gudang menyiapkan 2 unit; 3 lainnya "datang" dari A, sehingga pick list sudah lengkap.
    const bPick = await stage(c, b, rest.slice(0, 2));
    expect((await db.pickList.findUniqueOrThrow({ where: { id: bPick.id } })).status).toBe(
      'VERIFIED',
    );
    expect((await checkout(c, bPick.id)).status).toBe(200);
    expect(await db.handoverDocument.count({ where: { pickListId: bPick.id, type: 'OUT' } })).toBe(
      1,
    );

    // Penerimaan di lokasi B.
    for (const asset of mine) {
      const res = await receiveScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' });
      expect(res.status).toBe(200);
    }
    const unfinished = await receiveComplete(c, t.id);
    expect(unfinished.status).toBe(200);
    expect(data<TransferDto>(unfinished).status).toBe('RECEIVED');

    const items = await db.pickListItem.findMany({ where: { pickListId: bPick.id } });
    expect(items).toHaveLength(5);
    expect(items.filter((i) => i.transferItemId)).toHaveLength(3);
    expect(items.every((i) => i.status === 'DISPATCHED')).toBe(true);
    expect(await db.asset.count({ where: { status: 'ON_SITE' } })).toBe(3);

    // Dokumen keluar tujuan direvisi (v2) dan memuat barang transfer.
    const docs = await db.handoverDocument.findMany({
      where: { pickListId: bPick.id, type: 'OUT' },
      orderBy: { version: 'asc' },
    });
    expect(docs.map((d) => d.version)).toEqual([1, 2]);
    const payload = docs[1]!.payload as unknown as {
      items: { note: string | null; transfer?: { direction: string; orderNumber: string } }[];
    };
    expect(payload.items).toHaveLength(5);
    expect(payload.items.filter((i) => i.transfer?.direction === 'IN')).toHaveLength(3);
    expect(payload.items.find((i) => i.transfer)?.note).toContain('Diterima dari');

    // Retur A: semua dialihkan → selesai otomatis saat cek asal; dokumen RETURN menyebut transfer dan tidak ada selisih.
    expect((await db.pickList.findUniqueOrThrow({ where: { id: aPick.id } })).status).toBe(
      'RETURNED',
    );
    const ret = await db.handoverDocument.findFirstOrThrow({
      where: { pickListId: aPick.id, type: 'RETURN' },
    });
    const retPayload = ret.payload as unknown as {
      summary: { returned: number; missing: number; transferred?: number };
      items: { status: string; note: string | null }[];
    };
    expect(retPayload.summary).toMatchObject({ missing: 0, transferred: 3 });
    expect(retPayload.items.every((i) => i.status === 'TRANSFERRED')).toBe(true);
    expect(retPayload.items[0]?.note).toContain('Dialihkan ke');

    // Retur B: kelima aset (termasuk dari A) discan kembali → pesanan B selesai.
    for (const a of [...rest.slice(0, 2), ...mine]) {
      expect((await returnScan(c, bPick.id, a.qrToken)).status).toBe(200);
    }
    expect((await returnComplete(c, bPick.id)).status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('COMPLETED');
    expect(await db.asset.count({ where: { status: 'AVAILABLE' } })).toBe(10);
  });

  it('terima dulu baru checkout: dokumen keluar pertama sudah memuat barang transfer', async () => {
    const c = await setup();
    const { b, t, mine, rest } = await inTransit(c);
    for (const asset of mine) {
      expect(
        (await receiveScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' })).status,
      ).toBe(200);
    }
    expect((await receiveComplete(c, t.id)).status).toBe(200);

    const bPick = await stage(c, b, rest.slice(0, 2));
    expect((await db.pickList.findUniqueOrThrow({ where: { id: bPick.id } })).status).toBe(
      'VERIFIED',
    );
    expect((await checkout(c, bPick.id)).status).toBe(200);
    const docs = await db.handoverDocument.findMany({
      where: { pickListId: bPick.id, type: 'OUT' },
    });
    expect(docs).toHaveLength(1);
    expect((docs[0]!.payload as unknown as { items: unknown[] }).items).toHaveLength(5);
    // Barang transfer tidak dikeluarkan ulang dari gudang: tidak ada scan CHECKOUT untuknya.
    const checkouts = await db.scanEvent.count({
      where: { pickListId: bPick.id, action: 'CHECKOUT', result: 'OK' },
    });
    expect(checkouts).toBe(2);
  });

  it('barang tanpa kecocokan ditolak: aset lain, dobel, sebelum cek asal, dan selesai sebelum lengkap', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 10);
    const a = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 2 }], '2027-03-07', '2027-03-09');
    await dispatchOrder(c, a, assets.slice(0, 2));
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 2 }]);
    const early = await receiveScan(c, t.id, { qrToken: assets[0]!.qrToken, condition: 'GOOD' });
    expect(early.status).toBe(409);
    expect(errorCode(early)).toBe('TRANSFER_NOT_IN_TRANSIT');

    for (const asset of assets.slice(0, 2)) {
      expect(
        (await handoverScan(c, t.id, { qrToken: asset.qrToken, condition: 'GOOD' })).status,
      ).toBe(200);
    }
    expect((await handoverComplete(c, t.id)).status).toBe(200);

    const stranger = await receiveScan(c, t.id, { qrToken: assets[5]!.qrToken, condition: 'GOOD' });
    expect(errorCode(stranger)).toBe('SCAN_NOT_IN_TRANSFER');
    expect(
      (await receiveScan(c, t.id, { qrToken: assets[0]!.qrToken, condition: 'GOOD' })).status,
    ).toBe(200);
    const twice = await receiveScan(c, t.id, { qrToken: assets[0]!.qrToken, condition: 'GOOD' });
    expect(errorCode(twice)).toBe('SCAN_ALREADY_RECEIVED');
    const partial = await receiveComplete(c, t.id);
    expect(partial.status).toBe(409);
    expect(errorCode(partial)).toBe('TRANSFER_NOT_FULLY_RECEIVED');
    expect(
      (await receiveScan(c, t.id, { qrToken: assets[1]!.qrToken, condition: 'GOOD' })).status,
    ).toBe(200);
    expect((await receiveComplete(c, t.id)).status).toBe(200);
    const again = await receiveComplete(c, t.id);
    expect(errorCode(again)).toBe('TRANSFER_NOT_IN_TRANSIT');
  });

  it('barang rusak dari asal: tidak memenuhi kebutuhan tujuan, gudang menyusuli, tujuan bebas tanggungan', async () => {
    const c = await setup();
    const { b, t, mine, rest } = await inTransit(c, true);
    const damaged = mine[0]!;

    // 2 transfer layak + 3 dari gudang (1 pengganti untuk yang rusak) = 5; hanya 2 unit gudang tak cukup.
    await stage(c, b, rest.slice(0, 2));
    let bPick = await pickOf(b.id);
    expect(bPick.status).toBe('OPEN');
    await stage(c, b, rest.slice(2, 3)).catch(() => undefined);
    bPick = await pickOf(b.id);
    expect(bPick.status).toBe('VERIFIED');
    expect((await checkout(c, bPick.id)).status).toBe(200);

    for (const asset of mine) {
      expect(
        (
          await receiveScan(c, t.id, {
            qrToken: asset.qrToken,
            condition: asset.id === damaged.id ? 'DAMAGED' : 'GOOD',
          })
        ).status,
      ).toBe(200);
    }
    expect((await receiveComplete(c, t.id)).status).toBe(200);

    const item = await db.pickListItem.findFirstOrThrow({
      where: { assetId: damaged.id, status: 'DISPATCHED' },
    });
    expect(item).toMatchObject({ extra: true, damagedFromOrigin: true });
    // Tidak ada temuan baru (rusak sudah dicatat di asal), dan tidak ada untuk pesanan tujuan.
    const findings = await db.damageFinding.findMany();
    expect(findings).toHaveLength(1);
    expect(findings[0]?.orderId).toBe(t.from.id);

    // Retur B: aset rusak discan kembali sebagai bagian pengembalian dan masuk karantina.
    for (const a of [...rest.slice(0, 3), ...mine]) {
      expect(
        (
          await request(c.app)
            .post(`${V1}/pick-lists/${bPick.id}/return/scan`)
            .set(auth(c.warehouse))
            .send({ qrToken: a.qrToken, condition: a.id === damaged.id ? 'DAMAGED' : 'GOOD' })
        ).status,
      ).toBe(200);
    }
    expect((await returnComplete(c, bPick.id)).status).toBe(200);
    expect((await db.asset.findUniqueOrThrow({ where: { id: damaged.id } })).status).toBe(
      'QUARANTINED',
    );
    // Retur B tidak menambah temuan: kerusakan berasal dari A dan tetap satu-satunya temuan.
    expect(await db.damageFinding.count()).toBe(1);
    expect(await db.damageFinding.count({ where: { orderId: b.id } })).toBe(0);
  });

  it('rusak baru ketahuan di tujuan: temuan tercatat di pesanan asal untuk diputuskan admin', async () => {
    const c = await setup();
    const { t, mine } = await inTransit(c);
    const res = await receiveScan(c, t.id, {
      qrToken: mine[0]!.qrToken,
      condition: 'DAMAGED',
      note: 'Pecah di perjalanan',
    });
    expect(res.status).toBe(200);
    const dto = data<TransferDto>(res).items.find((i) => i.assetCode === mine[0]!.code);
    expect(dto).toMatchObject({
      conditionOut: 'GOOD',
      conditionIn: 'DAMAGED',
      damagedFromOrigin: true,
    });
    const finding = await db.damageFinding.findFirstOrThrow();
    expect(finding.orderId).toBe(t.from.id);
    expect(finding.status).toBe('PENDING');
    expect(finding.note).toContain('Pecah di perjalanan');
  });

  it('barang tanpa QR: bagian tujuan lengkap lewat transfer, jumlah terima harus sama', async () => {
    const c = await setup();
    const cable = await db.product.create({
      data: {
        name: 'Kabel jumper',
        pricingUnit: 'PCS',
        unitLabel: 'pcs',
        price: 1000n,
        deposit: 0n,
        stockMode: 'UNLIMITED',
      },
    });
    const a = await order(c, [{ productId: cable.id, quantity: 30 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: cable.id, quantity: 15 }], '2027-03-07', '2027-03-09');
    await dispatchOrder(c, a, [], [{ productId: cable.id, quantity: 30 }]);
    const t = await plan(c, a, b, [{ productId: cable.id, quantity: 15 }]);
    const hand = await request(c.app)
      .post(`${V1}/transfers/${t.id}/handover/count`)
      .set(auth(c.warehouse))
      .send({ productId: cable.id, quantity: 15 });
    expect(hand.status).toBe(200);
    expect((await handoverComplete(c, t.id)).status).toBe(200);

    // Gudang tidak perlu mengemas apa pun untuk B: kebutuhan 15 dipenuhi barang yang datang.
    const bPick = await pickOf(b.id);
    const out = await request(c.app)
      .post(`${V1}/pick-lists/${bPick.id}/count`)
      .set(auth(c.warehouse))
      .send({ action: 'OUT', productId: cable.id, quantity: 0 });
    expect(out.status).toBe(200);
    expect((await db.pickList.findUniqueOrThrow({ where: { id: bPick.id } })).status).toBe(
      'VERIFIED',
    );
    expect((await checkout(c, bPick.id)).status).toBe(200);

    const receive = (quantity: number) =>
      request(c.app)
        .post(`${V1}/transfers/${t.id}/receive/count`)
        .set(auth(c.warehouse))
        .send({ productId: cable.id, quantity });
    const bad = await receive(14);
    expect(bad.status).toBe(409);
    expect(errorCode(bad)).toBe('TRANSFER_COUNT_MISMATCH');
    expect((await receive(15)).status).toBe(200);
    expect((await receiveComplete(c, t.id)).status).toBe(200);

    // Retur B: 15 kabel yang diterima dari A ikut dihitung kembali, tanpa dianggap hilang.
    const ret = await request(c.app)
      .post(`${V1}/pick-lists/${bPick.id}/count`)
      .set(auth(c.warehouse))
      .send({ action: 'RETURN', productId: cable.id, quantity: 15 });
    expect(ret.status).toBe(200);
    expect((await returnComplete(c, bPick.id)).status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('COMPLETED');
  });

  it('PIC lapangan hanya boleh menerima pada pesanan tujuan tempat ia ditugaskan', async () => {
    const c = await setup();
    const { b, t, mine } = await inTransit(c);
    const field = await loginAs(c.app, 'FIELD_PIC');
    const fieldUser = await db.user.findFirstOrThrow({ where: { role: 'FIELD_PIC' } });
    const body = { qrToken: mine[0]!.qrToken, condition: 'GOOD' };
    expect((await receiveScan(c, t.id, body, field)).status).toBe(403);
    await db.orderPic.create({
      data: {
        orderId: b.id,
        role: 'FIELD',
        source: 'OWNER',
        userId: fieldUser.id,
        name: fieldUser.name,
      },
    });
    expect((await receiveScan(c, t.id, body, field)).status).toBe(200);
  });
});

// ---------- Checklist aset sebagai pengganti scan (transfer) ----------

describe('Fase 10 — checklist aset pada cek asal dan terima tujuan', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('gudang mencentang aset (assetId) di asal dan tujuan tanpa scan QR', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Videotron', 10);
    const a = await order(c, [{ productId: product.id, quantity: 3 }], '2027-03-01', '2027-03-06');
    const b = await order(c, [{ productId: product.id, quantity: 5 }], '2027-03-07', '2027-03-09');
    const mine = assets.slice(0, 3);
    await dispatchOrder(c, a, mine);
    const t = await plan(c, a, b, [{ productId: product.id, quantity: 3 }]);

    const list = await request(c.app)
      .get(`${V1}/transfers/${t.id}/handover/candidates`)
      .set(auth(c.warehouse));
    expect(list.status).toBe(200);
    const candidates = data<{ assetId: string; code: string }[]>(list);
    expect(candidates.map((x) => x.assetId).sort()).toEqual(mine.map((x) => x.id).sort());

    // Id aset dan token QR tidak boleh dikirim bersamaan.
    const both = await handoverScan(c, t.id, {
      assetId: mine[0]?.id,
      qrToken: mine[0]?.qrToken,
      condition: 'GOOD',
    });
    expect(both.status).toBe(400);

    for (const asset of mine) {
      const res = await handoverScan(c, t.id, { assetId: asset.id, condition: 'GOOD' });
      expect(res.status).toBe(200);
    }
    // Aset yang sudah diserahkan tidak muncul lagi dan tidak bisa dicentang ulang.
    const after = await request(c.app)
      .get(`${V1}/transfers/${t.id}/handover/candidates`)
      .set(auth(c.warehouse));
    expect(data<unknown[]>(after)).toHaveLength(0);
    const again = await handoverScan(c, t.id, { assetId: mine[0]?.id, condition: 'GOOD' });
    expect(again.status).toBe(409);
    // Aset di luar pesanan asal ditolak.
    const outsider = await handoverScan(c, t.id, { assetId: assets[5]?.id, condition: 'GOOD' });
    expect(outsider.status).toBe(409);

    expect((await handoverComplete(c, t.id)).status).toBe(200);
    const events = await db.scanEvent.findMany({ where: { action: 'TRANSFER_OUT', result: 'OK' } });
    expect(events).toHaveLength(3);
    expect(events.every((e) => e.method === 'MANUAL')).toBe(true);

    // Terima di tujuan lewat checklist juga.
    for (const asset of mine) {
      const res = await receiveScan(c, t.id, { assetId: asset.id, condition: 'GOOD' });
      expect(res.status).toBe(200);
    }
    const done = await receiveComplete(c, t.id);
    expect(done.status).toBe(200);
    expect(data<TransferDto>(done).status).toBe('RECEIVED');
  });
});
