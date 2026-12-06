import express, { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import {
  CM2_PER_M2,
  MAX_PHOTO_BYTES,
  MAX_RETURN_PHOTOS,
  PHOTO_MIME_TYPES,
  RETURNABLE_ASSET_STATUSES,
  TRANSFER_ORDER_STATUSES,
  hasCapability,
  transferHandoverCompleteSchema,
  transferHandoverCountSchema,
  transferHandoverScanSchema,
  transferReceiveCompleteSchema,
  transferReceiveCountSchema,
  transferReceiveScanSchema,
  unitAreaCm2,
  type ScanMethod,
  type TransferDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability, type AuthUser } from '../auth/middleware';
import { HttpError } from '../errors';
import { parseId } from '../http';
import { guardedScan, resolveAsset } from '../incidents/scan';
import { loadTransfer, toTransferDtos, type Tx } from '../transfers/service';
import { autoCompleteOriginReturn } from '../warehouse/returnComplete';
import {
  ScanRejected,
  createHandoverDocument,
  detectImageMime,
  lockPickList,
  moveAsset,
  recordAssetEvent,
} from '../warehouse/service';

const TRANSFER_PICK_ITEM_SELECT = {
  id: true,
  assetId: true,
  status: true,
} as const;

/** PIC lapangan (akun) hanya boleh bertindak pada pesanan tempat ia ditugaskan sebagai PIC lapangan. */
async function assertFieldScope(tx: Tx, user: AuthUser, orderId: string): Promise<void> {
  if (user.role !== 'FIELD_PIC') return;
  const n = await tx.orderPic.count({ where: { orderId, role: 'FIELD', userId: user.id } });
  if (n === 0) throw new HttpError(403, 'FORBIDDEN', 'Anda bukan PIC lapangan pesanan ini');
}

export function transferHandoverRouter(db: PrismaClient): Router {
  const router = Router();

  const respond = async (id: string): Promise<TransferDto> => {
    const [dto] = await toTransferDtos(db, [await loadTransfer(db, id)]);
    if (!dto) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
    return dto;
  };

  /**
   * Buka sesi cek di asal: kunci pick list asal, baca ulang transfer di dalam kunci, dan pastikan barang
   * asal memang sedang di luar gudang. Cek hanya sah selama transfer masih `PLANNED`.
   */
  async function openCheck(tx: Tx, id: string, user: AuthUser) {
    const head = await tx.eventTransfer.findUnique({
      where: { id },
      select: { fromOrderId: true },
    });
    if (!head) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
    await assertFieldScope(tx, user, head.fromOrderId);
    const pick = await tx.pickList.findFirst({
      where: { orderId: head.fromOrderId, status: { in: ['DISPATCHED', 'RETURN_ISSUE'] } },
      include: { lines: true },
    });
    if (!pick) {
      throw new HttpError(
        409,
        'TRANSFER_ORIGIN_NOT_OUT',
        'Barang pesanan asal belum keluar atau sudah dikembalikan',
      );
    }
    await lockPickList(tx, pick.id);
    const transfer = await tx.eventTransfer.findUniqueOrThrow({
      where: { id },
      include: {
        fromOrder: { select: { id: true, number: true } },
        toOrder: { select: { id: true, number: true } },
        lines: { include: { product: { select: { stockMode: true, name: true } } } },
        items: {
          include: { product: { select: { areaPoolId: true, widthCm: true, heightCm: true } } },
        },
      },
    });
    if (transfer.status !== 'PLANNED') {
      throw new HttpError(
        409,
        'TRANSFER_CHECK_CLOSED',
        'Cek di lokasi asal sudah selesai atau transfer dibatalkan',
      );
    }
    return { transfer, pick };
  }

  type Open = Awaited<ReturnType<typeof openCheck>>;

  /** Jumlah terserahkan per baris rencana dalam satuan baris (unit, m², atau hitung). */
  function handedOfLine(transfer: Open['transfer'], line: Open['transfer']['lines'][number]) {
    if (line.product.stockMode === 'UNLIMITED') {
      return transfer.items
        .filter((i) => i.productId === line.productId)
        .reduce((n, i) => n + i.quantity, 0);
    }
    if (line.product.stockMode === 'AREA_POOL') {
      return transfer.items
        .filter((i) => i.product.areaPoolId === line.productId)
        .reduce((n, i) => n + (unitAreaCm2(i.product) ?? 0), 0);
    }
    return transfer.items.filter((i) => i.productId === line.productId).length;
  }

  router.post(
    '/transfers/:id/handover/scan',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferHandoverScanSchema.parse(req.body);
      const user = currentUser(req);
      const method: ScanMethod = input.qrToken ? 'QR' : 'MANUAL';
      // Checklist (assetId) boleh bagi semua peran transfer.handover; ketik kode tetap butuh scan.manual.
      if (input.assetCode && !hasCapability(user.role, 'scan.manual')) {
        throw new HttpError(
          403,
          'MANUAL_SCAN_FORBIDDEN',
          'Ketik kode aset tidak diizinkan; scan QR atau pakai checklist',
        );
      }
      const head = await db.eventTransfer.findUnique({
        where: { id },
        select: { fromOrderId: true },
      });
      if (!head) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
      await guardedScan(
        db,
        req,
        {
          action: 'TRANSFER_OUT',
          method,
          entity: 'event_transfer',
          entityId: id,
          orderId: head.fromOrderId,
        },
        async (tx) => {
          const { transfer, pick } = await openCheck(tx, id, user);
          const asset = await resolveAsset(tx, input);
          const product = await tx.product.findUniqueOrThrow({
            where: { id: asset.productId },
            select: { id: true, areaPoolId: true, widthCm: true, heightCm: true },
          });
          const item = await tx.pickListItem.findFirst({
            where: { pickListId: pick.id, assetId: asset.id },
            select: TRANSFER_PICK_ITEM_SELECT,
            orderBy: { pickedAt: 'desc' },
          });
          if (!item || item.status === 'REMOVED') {
            throw new ScanRejected(
              'SCAN_NOT_IN_PICK_LIST',
              'Aset ini tidak termasuk dalam pengeluaran pesanan asal',
              asset.id,
            );
          }
          if (item.status !== 'DISPATCHED') {
            throw new ScanRejected(
              'SCAN_ALREADY_HANDED',
              'Aset ini sudah diserahkan atau dikembalikan',
              asset.id,
            );
          }
          if (!RETURNABLE_ASSET_STATUSES.includes(asset.status)) {
            throw new ScanRejected(
              'SCAN_WRONG_STATE',
              `Aset berstatus ${asset.status}, tidak sedang di lokasi event`,
              asset.id,
            );
          }
          const line = transfer.lines.find(
            (l) =>
              (l.product.stockMode === 'AREA_POOL' && product.areaPoolId === l.productId) ||
              (l.product.stockMode === 'TRACKED' && l.productId === product.id),
          );
          if (!line) {
            throw new ScanRejected(
              'TRANSFER_PRODUCT_NOT_PLANNED',
              'Produk aset ini tidak ada dalam rencana transfer',
              asset.id,
            );
          }
          const handed = handedOfLine(transfer, line);
          const next =
            line.product.stockMode === 'AREA_POOL'
              ? handed + (unitAreaCm2(product) ?? 0)
              : handed + 1;
          const cap =
            line.product.stockMode === 'AREA_POOL' ? line.quantity * CM2_PER_M2 : line.quantity;
          if (next > cap) {
            throw new ScanRejected(
              'TRANSFER_LINE_FULL',
              `Jumlah ${line.product.name} sudah sesuai rencana transfer`,
              asset.id,
            );
          }

          const note = input.note ?? null;
          await moveAsset(
            tx,
            asset,
            'IN_TRANSIT',
            user.id,
            `Transfer ${transfer.number} ke ${transfer.toOrder.number}`,
            { condition: input.condition },
          );
          if (input.condition !== asset.condition) {
            await recordAssetEvent(tx, {
              assetId: asset.id,
              type: 'CONDITION_CHANGED',
              fromCondition: asset.condition,
              toCondition: input.condition,
              note: note ?? `Kondisi saat cek di asal (${transfer.number})`,
              actorId: user.id,
            });
          }
          await tx.pickListItem.update({
            where: { id: item.id },
            data: {
              status: 'TRANSFERRED',
              returnedAt: new Date(),
              returnCondition: input.condition,
              returnNote: note,
            },
          });
          const damaged = input.condition === 'DAMAGED';
          const created = await tx.eventTransferItem.create({
            data: {
              transferId: id,
              productId: asset.productId,
              assetId: asset.id,
              quantity: 1,
              conditionOut: input.condition,
              damagedFromOrigin: damaged,
              sourcePickItemId: item.id,
            },
          });
          if (damaged) {
            // Fakta kerusakan dicatat pada pesanan asal; admin yang memutuskan ditagih atau tidak.
            await tx.damageFinding.create({
              data: {
                orderId: transfer.fromOrderId,
                pickListId: pick.id,
                assetId: asset.id,
                productId: asset.productId,
                transferItemId: created.id,
                kind: 'DAMAGED',
                condition: input.condition,
                note,
                createdBy: user.id,
              },
            });
          }
          await tx.scanEvent.create({
            data: {
              action: 'TRANSFER_OUT',
              result: 'OK',
              method,
              pickListId: pick.id,
              orderId: transfer.fromOrderId,
              assetId: asset.id,
              condition: input.condition,
              note,
              actorId: user.id,
            },
          });
          await writeAudit(tx, req, {
            action: 'transfer.handover_scan',
            entity: 'event_transfer',
            entityId: id,
            after: {
              assetId: asset.id,
              assetCode: asset.code,
              condition: input.condition,
              damaged,
              via: input.assetId ? 'CHECKLIST' : (method as string),
              to: transfer.toOrder.number,
            },
          });
          return created.id;
        },
      );
      res.json({ data: await respond(id) });
    },
  );

  /**
   * Daftar checklist cek di asal: aset pesanan asal yang masih di lokasi dan produknya ada dalam
   * rencana. Pengesahan tiap aset tetap lewat endpoint scan (aturan jumlah dan status sama).
   */
  router.get(
    '/transfers/:id/handover/candidates',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const user = currentUser(req);
      const transfer = await db.eventTransfer.findUnique({
        where: { id },
        include: { lines: { include: { product: { select: { stockMode: true } } } } },
      });
      if (!transfer) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
      await assertFieldScope(db, user, transfer.fromOrderId);
      if (transfer.status !== 'PLANNED') {
        res.json({ data: [] });
        return;
      }
      const items = await db.pickListItem.findMany({
        where: {
          status: 'DISPATCHED',
          pickList: {
            orderId: transfer.fromOrderId,
            status: { in: ['DISPATCHED', 'RETURN_ISSUE'] },
          },
        },
        include: {
          asset: {
            select: {
              id: true,
              code: true,
              condition: true,
              status: true,
              productId: true,
              product: { select: { name: true, areaPoolId: true } },
            },
          },
        },
      });
      const data = items
        .filter((i) => RETURNABLE_ASSET_STATUSES.includes(i.asset.status))
        .filter((i) =>
          transfer.lines.some(
            (l) =>
              (l.product.stockMode === 'AREA_POOL' && i.asset.product.areaPoolId === l.productId) ||
              (l.product.stockMode === 'TRACKED' && l.productId === i.asset.productId),
          ),
        )
        .map((i) => ({
          assetId: i.asset.id,
          code: i.asset.code,
          productId: i.asset.productId,
          productName: i.asset.product.name,
          condition: i.asset.condition,
        }))
        .sort((a, b) => a.code.localeCompare(b.code));
      res.json({ data });
    },
  );

  /** Barang tanpa QR (stok tidak terbatas): jumlah total yang diserahkan untuk produk itu. */
  router.post(
    '/transfers/:id/handover/count',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferHandoverCountSchema.parse(req.body);
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const { transfer, pick } = await openCheck(tx, id, user);
        const line = transfer.lines.find((l) => l.productId === input.productId);
        if (!line) {
          throw new HttpError(404, 'NOT_FOUND', 'Produk ini tidak ada dalam rencana transfer');
        }
        if (line.product.stockMode !== 'UNLIMITED') {
          throw new HttpError(
            409,
            'COUNT_NOT_APPLICABLE',
            'Barang ini dibuktikan dengan scan QR, bukan hitung jumlah',
          );
        }
        if (input.quantity > line.quantity) {
          throw new HttpError(
            409,
            'TRANSFER_LINE_FULL',
            `Jumlah melebihi rencana transfer (${line.quantity})`,
          );
        }
        const pickLine = pick.lines.find((l) => l.productId === input.productId && l.unlimited);
        if (input.quantity > (pickLine?.packedQty ?? 0)) {
          throw new HttpError(
            409,
            'COUNT_EXCEEDS_PACKED',
            `Jumlah melebihi yang dikeluarkan ke pesanan asal (${pickLine?.packedQty ?? 0})`,
          );
        }
        const existing = transfer.items.find(
          (i) => i.productId === input.productId && i.assetId === null,
        );
        if (input.quantity === 0) {
          if (existing) await tx.eventTransferItem.delete({ where: { id: existing.id } });
        } else if (existing) {
          await tx.eventTransferItem.update({
            where: { id: existing.id },
            data: { quantity: input.quantity },
          });
        } else {
          await tx.eventTransferItem.create({
            data: {
              transferId: id,
              productId: input.productId,
              quantity: input.quantity,
            },
          });
        }
        await tx.scanEvent.create({
          data: {
            action: 'TRANSFER_OUT',
            result: 'OK',
            method: 'MANUAL',
            pickListId: pick.id,
            orderId: transfer.fromOrderId,
            productId: input.productId,
            quantity: input.quantity,
            note: input.note ?? null,
            actorId: user.id,
          },
        });
        await writeAudit(tx, req, {
          action: 'transfer.handover_count',
          entity: 'event_transfer',
          entityId: id,
          after: { productId: input.productId, quantity: input.quantity },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  /** Kunci hasil cek di asal: transfer menjadi "dalam perjalanan" dan jumlah tidak berubah lagi. */
  router.post(
    '/transfers/:id/handover/complete',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferHandoverCompleteSchema.parse(req.body ?? {});
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const { transfer } = await openCheck(tx, id, user);
        if (transfer.items.length === 0) {
          throw new HttpError(
            409,
            'TRANSFER_EMPTY',
            'Belum ada barang yang diserahkan; batalkan transfer bila tidak jadi',
          );
        }
        const short = transfer.lines
          .map((l) => {
            const area = l.product.stockMode === 'AREA_POOL';
            const handed = handedOfLine(transfer, l) / (area ? CM2_PER_M2 : 1);
            return { name: l.product.name, planned: l.quantity, handed };
          })
          .filter((l) => l.handed < l.planned);
        if (short.length > 0 && !input.acceptShortfall) {
          throw new HttpError(
            409,
            'TRANSFER_SHORTFALL',
            `Jumlah kurang dari rencana: ${short.map((s) => `${s.name} ${s.handed}/${s.planned}`).join(', ')}`,
            { items: short.map((s) => s.name) },
          );
        }
        const claimed = await tx.eventTransfer.updateMany({
          where: { id, status: 'PLANNED' },
          data: { status: 'IN_TRANSIT', checkedAt: new Date(), checkedBy: user.id },
        });
        if (claimed.count === 0) {
          throw new HttpError(409, 'TRANSFER_CHECK_CLOSED', 'Cek sudah selesai, muat ulang data');
        }
        await writeAudit(tx, req, {
          action: 'transfer.handover_complete',
          entity: 'event_transfer',
          entityId: id,
          before: { status: 'PLANNED' },
          after: { status: 'IN_TRANSIT', shortfall: short, note: input.note ?? null },
        });
        // Seluruh barang pesanan asal sudah dialihkan: tutup pick list asal agar tidak menggantung "di luar gudang".
        await autoCompleteOriginReturn(tx, req, user, transfer.fromOrderId);
      });
      res.json({ data: await respond(id) });
    },
  );

  // ---------- Terima di lokasi tujuan ----------

  /**
   * Buka sesi terima di tujuan: kunci pick list tujuan dan pastikan transfer sudah dicek di asal
   * (`IN_TRANSIT`). Tujuan harus masih berjalan agar barang dapat masuk ke pick list-nya.
   */
  async function openReceive(tx: Tx, id: string, user: AuthUser) {
    const head = await tx.eventTransfer.findUnique({
      where: { id },
      select: { toOrderId: true },
    });
    if (!head) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
    await assertFieldScope(tx, user, head.toOrderId);
    const pick = await tx.pickList.findFirst({
      where: { orderId: head.toOrderId, status: { in: ['OPEN', 'VERIFIED', 'DISPATCHED'] } },
    });
    if (!pick) {
      throw new HttpError(
        409,
        'TRANSFER_TARGET_NOT_READY',
        'Pesanan tujuan tidak punya pick list berjalan',
      );
    }
    await lockPickList(tx, pick.id);
    const transfer = await tx.eventTransfer.findUniqueOrThrow({
      where: { id },
      include: {
        fromOrder: { select: { id: true, number: true } },
        toOrder: { select: { id: true, number: true, status: true } },
        items: {
          include: { product: { select: { name: true } }, asset: { select: { code: true } } },
        },
      },
    });
    if (transfer.status !== 'IN_TRANSIT') {
      throw new HttpError(
        409,
        'TRANSFER_NOT_IN_TRANSIT',
        'Barang belum selesai dicek di lokasi asal atau sudah diterima',
      );
    }
    if (!(TRANSFER_ORDER_STATUSES as readonly string[]).includes(transfer.toOrder.status)) {
      throw new HttpError(
        409,
        'TRANSFER_ORDER_STATE',
        'Status pesanan tujuan tidak mengizinkan penerimaan',
      );
    }
    return { transfer, pick };
  }

  router.post(
    '/transfers/:id/receive/scan',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferReceiveScanSchema.parse(req.body);
      const user = currentUser(req);
      const method: ScanMethod = input.qrToken ? 'QR' : 'MANUAL';
      if (input.assetCode && !hasCapability(user.role, 'scan.manual')) {
        throw new HttpError(
          403,
          'MANUAL_SCAN_FORBIDDEN',
          'Ketik kode aset tidak diizinkan; scan QR atau pakai checklist',
        );
      }
      const head = await db.eventTransfer.findUnique({
        where: { id },
        select: { toOrderId: true },
      });
      if (!head) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
      await guardedScan(
        db,
        req,
        {
          action: 'TRANSFER_IN',
          method,
          entity: 'event_transfer',
          entityId: id,
          orderId: head.toOrderId,
        },
        async (tx) => {
          const { transfer, pick } = await openReceive(tx, id, user);
          const asset = await resolveAsset(tx, input);
          const item = transfer.items.find((i) => i.assetId === asset.id);
          if (!item) {
            throw new ScanRejected(
              'SCAN_NOT_IN_TRANSFER',
              'Aset ini bukan bagian dari transfer ini (jumlah dan barang harus cocok)',
              asset.id,
            );
          }
          if (item.receivedAt) {
            throw new ScanRejected('SCAN_ALREADY_RECEIVED', 'Aset ini sudah diterima', asset.id);
          }
          if (asset.status !== 'IN_TRANSIT') {
            throw new ScanRejected(
              'SCAN_WRONG_STATE',
              `Aset berstatus ${asset.status}, tidak sedang dalam perjalanan`,
              asset.id,
            );
          }
          const note = input.note ?? null;
          // Rusak yang baru ketahuan di tujuan (di asal dinyatakan layak) dicatat sebagai temuan pesanan
          // asal; admin yang memutuskan. Barang rusak dari asal tidak membebani pesanan tujuan.
          const newlyDamaged = input.condition === 'DAMAGED' && !item.damagedFromOrigin;
          const damaged = item.damagedFromOrigin || input.condition === 'DAMAGED';
          const now = new Date();
          await moveAsset(
            tx,
            asset,
            'ON_SITE',
            user.id,
            `Diterima di ${transfer.toOrder.number} (${transfer.number})`,
            { condition: input.condition },
          );
          if (input.condition !== asset.condition) {
            await recordAssetEvent(tx, {
              assetId: asset.id,
              type: 'CONDITION_CHANGED',
              fromCondition: asset.condition,
              toCondition: input.condition,
              note: note ?? `Kondisi saat diterima (${transfer.number})`,
              actorId: user.id,
            });
          }
          // Barang rusak ikut ke lokasi tetapi tidak memenuhi kebutuhan (extra): gudang menyusuli pengganti.
          await tx.pickListItem.create({
            data: {
              pickListId: pick.id,
              assetId: asset.id,
              productId: asset.productId,
              status: 'DISPATCHED',
              extra: damaged,
              dispatchedAt: now,
              dispatchCondition: input.condition,
              transferItemId: item.id,
              damagedFromOrigin: damaged,
            },
          });
          await tx.eventTransferItem.update({
            where: { id: item.id },
            data: { receivedAt: now, conditionIn: input.condition, damagedFromOrigin: damaged },
          });
          if (newlyDamaged) {
            await tx.damageFinding.create({
              data: {
                orderId: transfer.fromOrderId,
                pickListId: null,
                assetId: asset.id,
                productId: asset.productId,
                transferItemId: item.id,
                kind: 'DAMAGED',
                condition: input.condition,
                note: [`Ditemukan rusak saat diterima di ${transfer.toOrder.number}`, note]
                  .filter(Boolean)
                  .join('; '),
                createdBy: user.id,
              },
            });
          }
          await tx.scanEvent.create({
            data: {
              action: 'TRANSFER_IN',
              result: 'OK',
              method,
              pickListId: pick.id,
              orderId: transfer.toOrderId,
              assetId: asset.id,
              condition: input.condition,
              note,
              actorId: user.id,
            },
          });
          await writeAudit(tx, req, {
            action: 'transfer.receive_scan',
            entity: 'event_transfer',
            entityId: id,
            after: {
              assetId: asset.id,
              assetCode: asset.code,
              condition: input.condition,
              damaged,
              newlyDamaged,
              via: input.assetId ? 'CHECKLIST' : (method as string),
              from: transfer.fromOrder.number,
            },
          });
          return item.id;
        },
      );
      res.json({ data: await respond(id) });
    },
  );

  /** Barang tanpa QR: jumlah diterima wajib sama dengan yang diserahkan di asal. */
  router.post(
    '/transfers/:id/receive/count',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferReceiveCountSchema.parse(req.body);
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const { transfer, pick } = await openReceive(tx, id, user);
        const item = transfer.items.find(
          (i) => i.productId === input.productId && i.assetId === null,
        );
        if (!item) {
          throw new HttpError(404, 'NOT_FOUND', 'Barang hitungan ini tidak ada dalam transfer');
        }
        if (item.receivedAt) {
          throw new HttpError(409, 'ALREADY_RECEIVED', 'Barang ini sudah diterima');
        }
        if (input.quantity !== item.quantity) {
          throw new HttpError(
            409,
            'TRANSFER_COUNT_MISMATCH',
            `Jumlah harus sama dengan yang diserahkan di lokasi asal (${item.quantity})`,
            { items: [item.product.name] },
          );
        }
        // Jumlah yang diterima ikut jumlah dikemas tujuan (bukti keluar dan batas hitung kembali).
        const line = await tx.pickListLine.findFirst({
          where: { pickListId: pick.id, productId: input.productId, unlimited: true },
        });
        if (!line) {
          throw new HttpError(
            409,
            'TRANSFER_TARGET_LINE_MISSING',
            'Pesanan tujuan tidak memuat barang ini',
          );
        }
        await tx.pickListLine.update({
          where: { id: line.id },
          data: { packedQty: (line.packedQty ?? 0) + input.quantity },
        });
        await tx.eventTransferItem.update({
          where: { id: item.id },
          data: { receivedAt: new Date() },
        });
        await tx.scanEvent.create({
          data: {
            action: 'TRANSFER_IN',
            result: 'OK',
            method: 'MANUAL',
            pickListId: pick.id,
            orderId: transfer.toOrderId,
            productId: input.productId,
            quantity: input.quantity,
            note: input.note ?? null,
            actorId: user.id,
          },
        });
        await writeAudit(tx, req, {
          action: 'transfer.receive_count',
          entity: 'event_transfer',
          entityId: id,
          after: { productId: input.productId, quantity: input.quantity },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  /** Selesaikan penerimaan: semua barang harus sudah diterima; dokumen keluar tujuan direvisi bila sudah ada. */
  router.post(
    '/transfers/:id/receive/complete',
    requireCapability('transfer.handover'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = transferReceiveCompleteSchema.parse(req.body ?? {});
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const { transfer, pick } = await openReceive(tx, id, user);
        const pending = transfer.items.filter((i) => !i.receivedAt);
        if (pending.length > 0) {
          const names = pending.map((i) => i.asset?.code ?? i.product.name);
          throw new HttpError(
            409,
            'TRANSFER_NOT_FULLY_RECEIVED',
            `Belum diterima: ${names.join(', ')}`,
            { items: names },
          );
        }
        const claimed = await tx.eventTransfer.updateMany({
          where: { id, status: 'IN_TRANSIT' },
          data: { status: 'RECEIVED', receivedAt: new Date(), receivedBy: user.id },
        });
        if (claimed.count === 0) {
          throw new HttpError(
            409,
            'TRANSFER_NOT_IN_TRANSIT',
            'Transfer sudah diterima, muat ulang data',
          );
        }
        // Dokumen keluar tujuan yang sudah terbit tidak diubah: terbit revisi yang memuat barang transfer.
        const hasOut = await tx.handoverDocument.count({
          where: { pickListId: pick.id, type: 'OUT' },
        });
        let revision: string | null = null;
        if (hasOut > 0) {
          const doc = await createHandoverDocument(tx, {
            pickListId: pick.id,
            orderId: transfer.toOrderId,
            type: 'OUT',
            actor: user,
            note: input.note ?? null,
            revisionReason: `Penerimaan transfer ${transfer.number} dari ${transfer.fromOrder.number}`,
          });
          revision = `${doc.number} v${doc.version}`;
        }
        await writeAudit(tx, req, {
          action: 'transfer.receive_complete',
          entity: 'event_transfer',
          entityId: id,
          before: { status: 'IN_TRANSIT' },
          after: { status: 'RECEIVED', document: revision, note: input.note ?? null },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  // ---------- Foto bukti kondisi (cek di asal) ----------

  router.post(
    '/transfers/:id/items/:itemId/photos',
    requireCapability('transfer.handover'),
    express.raw({ type: [...PHOTO_MIME_TYPES], limit: MAX_PHOTO_BYTES }),
    async (req, res) => {
      const id = parseId(req.params.id);
      const itemId = parseId(req.params.itemId);
      const user = currentUser(req);
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        throw new HttpError(400, 'INVALID_IMAGE', 'Unggah foto JPEG atau PNG');
      }
      const mime = detectImageMime(body);
      if (!mime || mime !== req.headers['content-type']?.split(';')[0]?.trim()) {
        throw new HttpError(400, 'INVALID_IMAGE', 'Berkas bukan gambar JPEG/PNG yang valid');
      }
      await db.$transaction(async (tx) => {
        const item = await tx.eventTransferItem.findFirst({
          where: { id: itemId, transferId: id },
          include: { transfer: { select: { status: true, fromOrderId: true } } },
        });
        if (!item || !item.sourcePickItemId) {
          throw new HttpError(404, 'NOT_FOUND', 'Barang transfer tidak ditemukan');
        }
        await assertFieldScope(tx, user, item.transfer.fromOrderId);
        if (item.transfer.status !== 'PLANNED' && item.transfer.status !== 'IN_TRANSIT') {
          throw new HttpError(
            409,
            'PHOTO_NOT_ALLOWED',
            'Foto hanya sebelum barang diterima di tujuan',
          );
        }
        const count = await tx.scanPhoto.count({ where: { itemId: item.sourcePickItemId } });
        if (count >= MAX_RETURN_PHOTOS) {
          throw new HttpError(409, 'PHOTO_LIMIT', `Maksimal ${MAX_RETURN_PHOTOS} foto per aset`);
        }
        const photo = await tx.scanPhoto.create({
          data: {
            itemId: item.sourcePickItemId,
            mimeType: mime,
            data: new Uint8Array(body),
            createdBy: user.id,
          },
          select: { id: true },
        });
        await writeAudit(tx, req, {
          action: 'transfer.photo',
          entity: 'event_transfer',
          entityId: id,
          after: { itemId, photoId: photo.id, bytes: body.length },
        });
      });
      res.status(201).json({ data: await respond(id) });
    },
  );

  router.get(
    '/transfers/:id/items/:itemId/photos/:photoId',
    requireCapability('transfer.read'),
    async (req, res) => {
      const user = currentUser(req);
      const item = await db.eventTransferItem.findFirst({
        where: { id: parseId(req.params.itemId), transferId: parseId(req.params.id) },
        include: { transfer: { select: { fromOrderId: true, toOrderId: true } } },
      });
      if (!item?.sourcePickItemId) throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      if (user.role === 'FIELD_PIC') {
        const n = await db.orderPic.count({
          where: {
            role: 'FIELD',
            userId: user.id,
            orderId: { in: [item.transfer.fromOrderId, item.transfer.toOrderId] },
          },
        });
        if (n === 0) throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      }
      const photo = await db.scanPhoto.findFirst({
        where: { id: parseId(req.params.photoId), itemId: item.sourcePickItemId },
      });
      if (!photo) throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      res.setHeader('Content-Type', photo.mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(Buffer.from(photo.data));
    },
  );

  return router;
}
