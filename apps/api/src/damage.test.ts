import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { DamageFindingDto, Page } from '@eventra/shared';
import { db, loginAs, resetDb } from '../test/helpers';
import {
  V1,
  auth,
  data,
  dispatchOrder,
  errorCode,
  order,
  returnComplete,
  seedProduct,
  setup,
  type Ctx,
} from '../test/fixtures';

const returnWith = (c: Ctx, pickId: string, qrToken: string, condition: string, note?: string) =>
  request(c.app)
    .post(`${V1}/pick-lists/${pickId}/return/scan`)
    .set(auth(c.warehouse))
    .send({ qrToken, condition, ...(note ? { note } : {}) });

const decide = (c: Ctx, id: string, body: object, token = c.admin) =>
  request(c.app).post(`${V1}/damage-findings/${id}/decision`).set(auth(token)).send(body);

/** Pesanan 3 unit sudah keluar; satu rusak dan satu hilang saat retur → dua temuan menunggu keputusan. */
async function returned() {
  const c = await setup();
  const { product, assets } = await seedProduct('Speaker', 5);
  const o = await order(c, [{ productId: product.id, quantity: 3 }], '2027-03-01', '2027-03-02');
  const mine = assets.slice(0, 3);
  const pick = await dispatchOrder(c, o, mine);
  expect((await returnWith(c, pick.id, mine[0]!.qrToken, 'DAMAGED', 'Cone sobek')).status).toBe(
    200,
  );
  expect((await returnWith(c, pick.id, mine[1]!.qrToken, 'GOOD')).status).toBe(200);
  expect((await returnComplete(c, pick.id, { acceptMissing: true })).status).toBe(200);
  const list = await request(c.app).get(`${V1}/damage-findings`).set(auth(c.admin));
  const findings = data<Page<DamageFindingDto>>(list).items;
  return { c, o, mine, pick, findings };
}

describe('Fase 10 — temuan kerusakan dan tagihan kerusakan', () => {
  beforeEach(resetDb);
  afterAll(() => db.$disconnect());

  it('retur mencatat temuan rusak dan hilang tanpa tagihan otomatis', async () => {
    const { o, mine, findings } = await returned();
    expect(findings).toHaveLength(2);
    const damaged = findings.find((f) => f.kind === 'DAMAGED');
    const missing = findings.find((f) => f.kind === 'MISSING');
    expect(damaged).toMatchObject({
      orderId: o.id,
      orderNumber: o.number,
      assetCode: mine[0]!.code,
      condition: 'DAMAGED',
      note: 'Cone sobek',
      status: 'PENDING',
      amount: null,
      invoiceId: null,
    });
    expect(missing).toMatchObject({ assetCode: mine[2]!.code, status: 'PENDING', condition: null });
    // Tidak ada invoice kerusakan; hanya invoice utama pesanan.
    expect(await db.invoice.count({ where: { kind: 'DAMAGE' } })).toBe(0);
  });

  it('admin menagih dengan nominal kesepakatan → invoice DAMAGE terpisah; tidak bisa diubah setelahnya', async () => {
    const { c, o, findings } = await returned();
    const f = findings.find((x) => x.kind === 'DAMAGED')!;
    const baseBefore = await db.invoice.findMany({ where: { orderId: o.id, kind: 'BASE' } });

    const res = await decide(c, f.id, {
      decision: 'BILL',
      amount: 450000,
      dueDate: '2027-03-10',
      note: 'Hasil negosiasi',
    });
    expect(res.status).toBe(200);
    const dto = data<DamageFindingDto>(res);
    expect(dto).toMatchObject({
      status: 'BILLED',
      amount: 450000,
      decisionReason: 'Hasil negosiasi',
    });
    expect(dto.invoiceNumber).toMatch(/^INV-/);

    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: dto.invoiceId! } });
    expect(invoice).toMatchObject({ kind: 'DAMAGE', orderId: o.id, status: 'ISSUED' });
    expect(invoice.rentAmount).toBe(450000n);
    expect(invoice.depositAmount).toBe(0n);
    expect(invoice.dueDate.toISOString().slice(0, 10)).toBe('2027-03-10');
    // Invoice awal tidak berubah.
    const baseAfter = await db.invoice.findMany({ where: { orderId: o.id, kind: 'BASE' } });
    expect(baseAfter.map((i) => [i.id, i.rentAmount])).toEqual(
      baseBefore.map((i) => [i.id, i.rentAmount]),
    );

    const again = await decide(c, f.id, { decision: 'BILL', amount: 1000 });
    expect(again.status).toBe(409);
    expect(errorCode(again)).toBe('DAMAGE_ALREADY_BILLED');
    const waive = await decide(c, f.id, { decision: 'WAIVE', reason: 'Dibebaskan' });
    expect(errorCode(waive)).toBe('DAMAGE_ALREADY_BILLED');
    const audit = await db.auditLog.findFirst({
      where: { action: 'damage.decide', entityId: f.id },
    });
    expect(audit).not.toBeNull();
  });

  it('tidak ditagihkan wajib beralasan; keputusan boleh diubah ke tagih selama belum terbit', async () => {
    const { c, findings } = await returned();
    const f = findings.find((x) => x.kind === 'MISSING')!;
    const noReason = await decide(c, f.id, { decision: 'WAIVE', reason: '' });
    expect(noReason.status).toBe(400);
    const badAmount = await decide(c, f.id, { decision: 'BILL', amount: 0 });
    expect(badAmount.status).toBe(400);

    const waived = await decide(c, f.id, {
      decision: 'WAIVE',
      reason: 'Kesepakatan dengan pelanggan',
    });
    expect(waived.status).toBe(200);
    expect(data<DamageFindingDto>(waived)).toMatchObject({
      status: 'WAIVED',
      decisionReason: 'Kesepakatan dengan pelanggan',
      invoiceId: null,
    });
    expect(await db.invoice.count({ where: { kind: 'DAMAGE' } })).toBe(0);

    const billed = await decide(c, f.id, { decision: 'BILL', amount: 200000 });
    expect(billed.status).toBe(200);
    expect(data<DamageFindingDto>(billed).status).toBe('BILLED');
    expect(await db.invoice.count({ where: { kind: 'DAMAGE' } })).toBe(1);
  });

  it('tagihan yang di-void dapat diputuskan ulang', async () => {
    const { c, findings } = await returned();
    const f = findings.find((x) => x.kind === 'DAMAGED')!;
    const billed = data<DamageFindingDto>(
      await decide(c, f.id, { decision: 'BILL', amount: 300000 }),
    );
    const voided = await request(c.app)
      .post(`${V1}/invoices/${billed.invoiceId}/void`)
      .set(auth(c.admin))
      .send({ reason: 'Salah nominal' });
    expect(voided.status).toBe(200);

    const redo = await decide(c, f.id, { decision: 'BILL', amount: 250000 });
    expect(redo.status).toBe(200);
    const dto = data<DamageFindingDto>(redo);
    expect(dto.amount).toBe(250000);
    expect(dto.invoiceId).not.toBe(billed.invoiceId);
    expect(await db.invoice.count({ where: { kind: 'DAMAGE', status: 'ISSUED' } })).toBe(1);
  });

  it('filter daftar dan RBAC: gudang/koordinator hanya baca, hanya admin/owner memutuskan', async () => {
    const { c, o, findings } = await returned();
    const f = findings[0]!;
    const coordinator = await loginAs(c.app, 'OPS_COORDINATOR');
    const field = await loginAs(c.app, 'FIELD_PIC');
    expect((await request(c.app).get(`${V1}/damage-findings`).set(auth(c.warehouse))).status).toBe(
      200,
    );
    expect((await request(c.app).get(`${V1}/damage-findings`).set(auth(coordinator))).status).toBe(
      200,
    );
    expect((await request(c.app).get(`${V1}/damage-findings`).set(auth(field))).status).toBe(403);
    expect((await decide(c, f.id, { decision: 'WAIVE', reason: 'Coba' }, c.warehouse)).status).toBe(
      403,
    );
    expect((await decide(c, f.id, { decision: 'WAIVE', reason: 'Coba' }, coordinator)).status).toBe(
      403,
    );

    await decide(c, f.id, { decision: 'WAIVE', reason: 'Tidak ditagihkan' });
    const pending = await request(c.app)
      .get(`${V1}/damage-findings?status=PENDING&orderId=${o.id}`)
      .set(auth(c.admin));
    expect(data<Page<DamageFindingDto>>(pending).items).toHaveLength(1);
    const waived = await request(c.app)
      .get(`${V1}/damage-findings?status=WAIVED`)
      .set(auth(c.admin));
    expect(data<Page<DamageFindingDto>>(waived).items.map((i) => i.id)).toEqual([f.id]);
  });

  it('foto bukti retur ikut tampil pada temuan', async () => {
    const c = await setup();
    const { product, assets } = await seedProduct('Speaker', 2);
    const o = await order(c, [{ productId: product.id, quantity: 1 }], '2027-03-01', '2027-03-02');
    const pick = await dispatchOrder(c, o, assets.slice(0, 1));
    expect((await returnWith(c, pick.id, assets[0]!.qrToken, 'DAMAGED')).status).toBe(200);
    const item = await db.pickListItem.findFirstOrThrow({ where: { pickListId: pick.id } });
    await db.scanPhoto.create({
      data: { itemId: item.id, mimeType: 'image/png', data: new Uint8Array([137, 80, 78, 71]) },
    });

    const list = await request(c.app).get(`${V1}/damage-findings`).set(auth(c.admin));
    const f = data<Page<DamageFindingDto>>(list).items[0]!;
    expect(f.photoIds).toHaveLength(1);
    const photo = await request(c.app)
      .get(`${V1}/damage-findings/${f.id}/photos/${f.photoIds[0]}`)
      .set(auth(c.admin));
    expect(photo.status).toBe(200);
    expect(photo.headers['content-type']).toContain('image/png');
  });
});
