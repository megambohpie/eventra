import express, { Router, type Request, type RequestHandler } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  ACTIVE_PICK_ITEM_STATUSES,
  CM2_PER_M2,
  unitAreaCm2,
  MAX_RETURN_PHOTOS,
  MAX_PHOTO_BYTES,
  MAX_SIGNATURE_BYTES,
  PHOTO_MIME_TYPES,
  PICKABLE_ORDER_STATUSES,
  RETURNABLE_ASSET_STATUSES,
  checkoutSchema,
  countSchema,
  documentReviseSchema,
  documentSignSchema,
  pickListCreateSchema,
  PICK_LIST_TABS,
  pickListListQuerySchema,
  pickScanSchema,
  returnCompleteSchema,
  returnScanSchema,
  hasCapability,
  type HandoverDocumentDto,
  type OrderSummaryDto,
  type Page,
  type PickListDto,
  type PickListSummaryDto,
  type PickListTab,
  type PickListTabCounts,
  type ScanAction,
  type ScanMethod,
  type ScanOutcomeDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { releaseAllocations } from '../orders/availability';
import { enforcePickupDeadline } from '../orders/noShow';
import { currentUser, requireCapability } from '../auth/middleware';
import { HttpError } from '../errors';
import { parseId } from '../http';
import { QR_TOKEN_PATTERN } from '../assets/service';
import { claimTransition, recordStatus, toSummaryDto as toOrderSummary } from '../orders/service';
import { recordLateFee } from '../finance/service';
import { recordFinding } from '../damage/service';
import { assetBlockers } from '../incidents/service';
import {
  assertNoPendingTransferOut,
  incomingFor,
  receivedInQty,
  transferredOutQty,
} from '../transfers/service';
import { buildHandoverPdf, type PdfSignature } from '../warehouse/pdf';
import {
  ScanRejected,
  cancelPickList,
  createPickListForOrder,
  createHandoverDocument,
  detectImageMime,
  loadPickList,
  lockPickList,
  moveAsset,
  pickListComplete,
  pickListInclude,
  sizeSelect,
  recordAssetEvent,
  releaseItem,
  summaryInclude,
  toDocumentDtos,
  toPickListDto,
  toSummaryDto,
  type Tx,
} from '../warehouse/service';

const ACTIVE = [...ACTIVE_PICK_ITEM_STATUSES];
const PIC_ROLE_LABEL: Record<string, string> = {
  CUSTOMER_PIC: 'PIC Penyewa',
  WAREHOUSE_OUT: 'PIC Gudang Keluar',
  WAREHOUSE_IN: 'PIC Gudang Kembali',
  FIELD: 'PIC Lapangan',
};

export function warehouseRouter(db: PrismaClient): Router {
  const router = Router();

  /** Batas barang keluar sudah lewat → pesanan dibatalkan (no-show) dan gudang tidak boleh menyiapkan lagi. */
  const gatePickup = async (pickListId: string): Promise<void> => {
    const pick = await db.pickList.findUnique({
      where: { id: pickListId },
      select: { orderId: true },
    });
    if (pick) await enforcePickupDeadline(db, pick.orderId);
  };

  const respond = async (id: string): Promise<PickListDto> =>
    toPickListDto(db, await loadPickList(db, id));

  const outcome = async (pickListId: string, itemId: string): Promise<ScanOutcomeDto> => {
    const pickList = await respond(pickListId);
    const item = pickList.items.find((i) => i.id === itemId);
    if (!item) throw new HttpError(404, 'NOT_FOUND', 'Item tidak ditemukan');
    return { item, pickList };
  };

  /**
   * Jalankan scan dalam transaksi. Penolakan bisnis (ScanRejected) membatalkan transaksi lalu dicatat
   * sebagai scan event REJECTED + audit, sehingga percobaan scan salah tetap berjejak.
   */
  async function guarded(
    req: Request,
    ctx: { action: ScanAction; method: ScanMethod; pickListId: string },
    fn: (tx: Tx) => Promise<string>,
  ): Promise<string> {
    try {
      return await db.$transaction(fn);
    } catch (error) {
      if (error instanceof ScanRejected) {
        const pick = await db.pickList.findUnique({
          where: { id: ctx.pickListId },
          select: { orderId: true },
        });
        await db.scanEvent.create({
          data: {
            action: ctx.action,
            result: 'REJECTED',
            method: ctx.method,
            reason: error.code,
            // Rincian penolakan (mis. pesanan pemakai aset) sebagai JSON agar log scan dapat menampilkannya.
            note: error.fields ? JSON.stringify(error.fields) : null,
            pickListId: pick ? ctx.pickListId : null,
            orderId: pick?.orderId ?? null,
            assetId: error.assetId,
            actorId: currentUser(req).id,
          },
        });
        await writeAudit(db, req, {
          action: 'scan.rejected',
          entity: 'pick_list',
          entityId: ctx.pickListId,
          after: { scanAction: ctx.action, reason: error.code, assetId: error.assetId },
        });
      }
      throw error;
    }
  }

  async function resolveAsset(tx: Tx, input: { qrToken?: string; assetCode?: string }) {
    const asset = input.qrToken
      ? QR_TOKEN_PATTERN.test(input.qrToken)
        ? await tx.asset.findUnique({ where: { qrToken: input.qrToken } })
        : null
      : await tx.asset.findUnique({ where: { code: input.assetCode ?? '' } });
    if (!asset) throw new ScanRejected('SCAN_UNKNOWN_QR', 'QR/kode aset tidak dikenal', null, 404);
    return asset;
  }

  // ---------- Daftar & pembuatan ----------

  /** Tanggal hari ini (WIB) sebagai tanggal murni UTC 00:00, sebanding dengan `orders.end_date`. */
  const todayWib = (): Date => {
    const wib = new Date(Date.now() + 7 * 3_600_000);
    return new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()));
  };
  const tabWhere = (tab: PickListTab): Prisma.PickListWhereInput => {
    const today = todayWib();
    switch (tab) {
      case 'TO_DISPATCH':
        return { status: { in: ['OPEN', 'VERIFIED'] } };
      case 'OUT':
        return { status: 'DISPATCHED', order: { endDate: { gte: today } } };
      case 'RETURN_CHECK':
        return {
          OR: [
            { status: 'RETURN_ISSUE' },
            { status: 'DISPATCHED', order: { endDate: { lt: today } } },
          ],
        };
      case 'DONE':
        return { status: { in: ['RETURNED', 'CANCELLED'] } };
    }
  };

  router.get('/pick-lists/tab-counts', requireCapability('warehouse.read'), async (_req, res) => {
    const entries = await Promise.all(
      PICK_LIST_TABS.map(
        async (tab) => [tab, await db.pickList.count({ where: tabWhere(tab) })] as const,
      ),
    );
    res.json({ data: Object.fromEntries(entries) as PickListTabCounts });
  });

  router.get('/pick-lists', requireCapability('warehouse.read'), async (req, res) => {
    const q = pickListListQuerySchema.parse(req.query);
    const and: Prisma.PickListWhereInput[] = [];
    if (q.status) and.push({ status: q.status });
    if (q.tab) and.push(tabWhere(q.tab));
    if (q.q) {
      and.push({
        OR: [
          { number: { contains: q.q, mode: 'insensitive' } },
          { order: { number: { contains: q.q, mode: 'insensitive' } } },
          { order: { customer: { name: { contains: q.q, mode: 'insensitive' } } } },
        ],
      });
    }
    const where: Prisma.PickListWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      db.pickList.findMany({
        where,
        include: summaryInclude,
        orderBy:
          q.tab === 'OUT' || q.tab === 'RETURN_CHECK'
            ? [{ order: { endDate: 'asc' } }, { createdAt: 'desc' }]
            : [{ createdAt: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      db.pickList.count({ where }),
    ]);
    const data: Page<PickListSummaryDto> = {
      items: rows.map(toSummaryDto),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
    res.json({ data });
  });

  /** Pesanan yang siap dibuatkan pick list (terkonfirmasi/terjadwal dan belum punya pick list aktif). */
  router.get(
    '/pick-lists/eligible-orders',
    requireCapability('warehouse.read'),
    async (_req, res) => {
      const rows = await db.order.findMany({
        where: {
          status: { in: [...PICKABLE_ORDER_STATUSES] },
          pickLists: { none: { status: { not: 'CANCELLED' } } },
        },
        include: { customer: { select: { name: true, phone: true } } },
        orderBy: [{ startDate: 'asc' }, { number: 'asc' }],
        take: 100,
      });
      const data: OrderSummaryDto[] = rows.map((r) => toOrderSummary(r, false));
      res.json({ data });
    },
  );

  router.post('/pick-lists', requireCapability('warehouse.write'), async (req, res) => {
    const { orderId } = pickListCreateSchema.parse(req.body);
    const user = currentUser(req);
    await enforcePickupDeadline(db, orderId);
    // Pick list dibuat otomatis saat pesanan dikonfirmasi; bila sudah ada, kembalikan yang aktif
    // (endpoint ini juga mengisi pesanan lama yang dikonfirmasi sebelum otomatisasi).
    const existing = await db.pickList.findFirst({
      where: { orderId, status: { not: 'CANCELLED' } },
      select: { id: true },
    });
    if (existing) {
      res.json({ data: await respond(existing.id) });
      return;
    }
    const id = await db.$transaction(async (tx) => {
      return (await createPickListForOrder(tx, req, orderId, user.id)).id;
    });
    res.status(201).json({ data: await respond(id) });
  });

  router.get('/pick-lists/:id', requireCapability('warehouse.read'), async (req, res) => {
    res.json({ data: await respond(parseId(req.params.id)) });
  });

  router.post('/pick-lists/:id/cancel', requireCapability('warehouse.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const user = currentUser(req);
    await db.$transaction(async (tx) => {
      await lockPickList(tx, id);
      const pick = await tx.pickList.findUniqueOrThrow({ where: { id } });
      if (pick.status !== 'OPEN' && pick.status !== 'VERIFIED') {
        throw new HttpError(409, 'PICK_LIST_CLOSED', 'Pick list sudah tidak dapat dibatalkan');
      }
      const released = await cancelPickList(tx, id, user.id, 'Pick list dibatalkan');
      await writeAudit(tx, req, {
        action: 'pick_list.cancel',
        entity: 'pick_list',
        entityId: id,
        before: { status: pick.status },
        after: { status: 'CANCELLED', releasedAssets: released },
      });
    });
    res.json({ data: await respond(id) });
  });

  // ---------- Scan persiapan: pilih & verifikasi akhir ----------

  router.post('/pick-lists/:id/scan', requireCapability('warehouse.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = pickScanSchema.parse(req.body);
    const user = currentUser(req);
    await gatePickup(id);
    const method: ScanMethod = input.qrToken ? 'QR' : 'MANUAL';
    // Verifikasi tanpa QR (kode aset diketik) hanya untuk Owner/Admin; dicatat sebagai MANUAL.
    if (input.action === 'VERIFY' && !input.qrToken && !hasCapability(user.role, 'scan.manual')) {
      throw new HttpError(403, 'MANUAL_SCAN_FORBIDDEN', 'Verifikasi akhir wajib memindai QR');
    }

    const itemId = await guarded(
      req,
      { action: input.action, method, pickListId: id },
      async (tx) => {
        const orderStatus = await lockPickList(tx, id);
        const pick = await tx.pickList.findUniqueOrThrow({
          where: { id },
          include: {
            lines: true,
            items: {
              where: { status: { in: ACTIVE } },
              include: { product: { select: sizeSelect } },
            },
          },
        });
        if (pick.status !== 'OPEN' && pick.status !== 'VERIFIED') {
          throw new HttpError(
            409,
            'PICK_LIST_CLOSED',
            'Pick list sudah tidak menerima scan persiapan',
          );
        }
        if (!PICKABLE_ORDER_STATUSES.includes(orderStatus)) {
          throw new HttpError(409, 'INVALID_ORDER_STATE', 'Status pesanan tidak mengizinkan scan');
        }
        const asset = await resolveAsset(tx, input);
        const existing = pick.items.find((i) => i.assetId === asset.id);

        if (input.action === 'PICK') {
          if (existing) {
            throw new ScanRejected(
              'SCAN_ALREADY_PICKED',
              'Aset sudah ada di pick list ini',
              asset.id,
            );
          }
          const extra = input.extra === true;
          const product = await tx.product.findUniqueOrThrow({
            where: { id: asset.productId },
            select: sizeSelect,
          });
          const areaLine = pick.lines.find((l) => l.areaPool && l.productId === product.areaPoolId);
          if (extra) {
            // Aksesori tambahan (include) di luar kebutuhan pesanan; kabinet kelompok meter tidak boleh.
            if (product.areaPoolId) {
              throw new ScanRejected(
                'SCAN_EXTRA_POOLED',
                'Kabinet kelompok per meter tidak dapat ditambahkan sebagai aksesori',
                asset.id,
              );
            }
          } else if (areaLine) {
            // Kelompok "per meter": ukuran kabinet bebas, tetapi total luas tidak boleh melebihi pesanan.
            const used = pick.items
              .filter((i) => i.product.areaPoolId === areaLine.productId)
              .reduce((n, i) => n + (unitAreaCm2(i.product) ?? 0), 0);
            if (used + (unitAreaCm2(product) ?? 0) > areaLine.quantity * CM2_PER_M2) {
              throw new ScanRejected(
                'SCAN_AREA_EXCEEDED',
                `Luas kabinet melebihi pesanan (${areaLine.quantity} m²)`,
                asset.id,
              );
            }
          } else {
            const line = pick.lines.find(
              (l) => l.productId === asset.productId && !l.areaPool && !l.unlimited,
            );
            if (!line) {
              throw new ScanRejected(
                'SCAN_PRODUCT_NOT_REQUIRED',
                'Produk aset ini tidak dibutuhkan pesanan',
                asset.id,
              );
            }
            if (
              pick.items.filter((i) => i.productId === asset.productId && !i.extra).length >=
              line.quantity
            ) {
              throw new ScanRejected(
                'SCAN_QUANTITY_FULL',
                'Jumlah produk ini sudah terpenuhi',
                asset.id,
              );
            }
          }
          if (asset.condition === 'DAMAGED') {
            throw new ScanRejected(
              'SCAN_ASSET_DAMAGED',
              'Aset rusak tidak dapat dipilih',
              asset.id,
            );
          }
          if (asset.status !== 'AVAILABLE') {
            // Aset masih terikat pada pick list aktif pesanan lain: sebutkan pesanan pemakainya.
            const holder = await tx.pickListItem.findFirst({
              where: {
                assetId: asset.id,
                status: { in: ACTIVE },
                pickList: { status: { notIn: ['CANCELLED', 'RETURNED'] } },
              },
              orderBy: { pickedAt: 'desc' },
              select: {
                status: true,
                pickList: {
                  select: {
                    number: true,
                    order: { select: { number: true, customer: { select: { name: true } } } },
                  },
                },
              },
            });
            if (holder) {
              const { number: pickList, order } = holder.pickList;
              const missing = holder.status === 'MISSING';
              throw new ScanRejected(
                missing ? 'SCAN_ASSET_MISSING' : 'SCAN_ASSET_IN_USE',
                `Aset ${missing ? 'tercatat hilang' : 'masih dipakai'} di pesanan ${order.number} (${order.customer.name}), pick list ${pickList}`,
                asset.id,
                409,
                {
                  order: [order.number],
                  customer: [order.customer.name],
                  pickList: [pickList],
                  status: [asset.status],
                },
              );
            }
            throw new ScanRejected(
              'SCAN_ASSET_UNAVAILABLE',
              `Aset berstatus ${asset.status}, bukan AVAILABLE`,
              asset.id,
            );
          }
          await moveAsset(tx, asset, 'RESERVED', user.id, `Dipilih untuk ${pick.number}`);
          const item = await tx.pickListItem.create({
            data: { pickListId: id, assetId: asset.id, productId: asset.productId, extra },
          });
          // Item baru belum terverifikasi: pick list yang sudah siap keluar kembali OPEN.
          if (pick.status === 'VERIFIED') {
            await tx.pickList.update({ where: { id }, data: { status: 'OPEN' } });
          }
          await tx.scanEvent.create({
            data: {
              action: 'PICK',
              result: 'OK',
              method,
              pickListId: id,
              orderId: pick.orderId,
              assetId: asset.id,
              condition: asset.condition,
              actorId: user.id,
            },
          });
          await writeAudit(tx, req, {
            action: 'pick_list.pick',
            entity: 'pick_list',
            entityId: id,
            after: { assetId: asset.id, assetCode: asset.code, method, extra },
          });
          return item.id;
        }

        // VERIFY: wajib QR; aset harus sudah dipilih pada pick list ini.
        if (!existing) {
          throw new ScanRejected(
            'SCAN_NOT_IN_PICK_LIST',
            'Aset tidak ada di pick list (tidak sesuai)',
            asset.id,
          );
        }
        if (existing.status !== 'PICKED') {
          throw new ScanRejected('SCAN_ALREADY_VERIFIED', 'Aset sudah diverifikasi', asset.id);
        }
        if (asset.condition === 'DAMAGED') {
          throw new ScanRejected('SCAN_ASSET_DAMAGED', 'Aset rusak tidak dapat keluar', asset.id);
        }
        if (asset.status !== 'RESERVED') {
          throw new ScanRejected(
            'SCAN_ASSET_UNAVAILABLE',
            `Aset berstatus ${asset.status}, bukan RESERVED`,
            asset.id,
          );
        }
        await moveAsset(tx, asset, 'PREPARED', user.id, `Terverifikasi untuk ${pick.number}`);
        await tx.pickListItem.update({
          where: { id: existing.id },
          data: { status: 'VERIFIED', verifiedAt: new Date() },
        });
        await tx.scanEvent.create({
          data: {
            action: 'VERIFY',
            result: 'OK',
            method,
            pickListId: id,
            orderId: pick.orderId,
            assetId: asset.id,
            condition: asset.condition,
            actorId: user.id,
          },
        });
        const items = await tx.pickListItem.findMany({
          where: { pickListId: id, status: { in: ACTIVE } },
          include: { product: { select: sizeSelect } },
        });
        const complete = pickListComplete(pick.lines, items, await incomingFor(tx, pick.orderId));
        if (complete && pick.status === 'OPEN') {
          await tx.pickList.update({ where: { id }, data: { status: 'VERIFIED' } });
        }
        await writeAudit(tx, req, {
          action: 'pick_list.verify',
          entity: 'pick_list',
          entityId: id,
          after: { assetId: asset.id, assetCode: asset.code, listVerified: complete },
        });
        return existing.id;
      },
    );
    res.json({ data: await outcome(id, itemId) });
  });

  /**
   * Hitung jumlah barang stok tidak terbatas (tanpa QR), sebagai bukti keluar/kembali:
   * OUT = jumlah dikemas sebelum checkout (harus ≥ kebutuhan agar pick list siap keluar);
   * RETURN = jumlah yang kembali (≤ dikemas). Selisih dicatat, tidak memblokir pengembalian.
   * Setiap hitungan menjadi scan event append-only (COUNT_OUT/COUNT_RETURN).
   */
  router.post('/pick-lists/:id/count', requireCapability('warehouse.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = countSchema.parse(req.body);
    const user = currentUser(req);
    await gatePickup(id);
    await db.$transaction(async (tx) => {
      const orderStatus = await lockPickList(tx, id);
      const pick = await tx.pickList.findUniqueOrThrow({
        where: { id },
        include: { lines: true },
      });
      let line = pick.lines.find((l) => l.productId === input.productId);
      if (!line && input.extra && input.action === 'OUT') {
        // Aksesori tambahan (include) di luar pesanan, mis. kabel: baris baru dengan kebutuhan 0.
        const product = await tx.product.findUnique({ where: { id: input.productId } });
        if (!product) throw new HttpError(404, 'NOT_FOUND', 'Produk tidak ditemukan');
        if (product.stockMode !== 'UNLIMITED') {
          throw new HttpError(
            409,
            'COUNT_NOT_APPLICABLE',
            'Hanya barang stok tidak terbatas yang dihitung jumlahnya',
          );
        }
        line = await tx.pickListLine.create({
          data: {
            pickListId: id,
            productId: input.productId,
            quantity: 0,
            unlimited: true,
            extra: true,
          },
        });
      }
      if (!line) throw new HttpError(404, 'NOT_FOUND', 'Barang tidak ada di pick list ini');
      if (!line.unlimited) {
        throw new HttpError(
          409,
          'COUNT_NOT_APPLICABLE',
          'Barang ini dibuktikan dengan scan QR, bukan hitung jumlah',
        );
      }
      if (input.action === 'OUT') {
        if (pick.status !== 'OPEN' && pick.status !== 'VERIFIED') {
          throw new HttpError(
            409,
            'PICK_LIST_CLOSED',
            'Pick list sudah tidak menerima hitungan keluar',
          );
        }
        if (!PICKABLE_ORDER_STATUSES.includes(orderStatus)) {
          throw new HttpError(
            409,
            'INVALID_ORDER_STATE',
            'Status pesanan tidak mengizinkan hitungan',
          );
        }
        // Barang hitungan yang sudah diterima dari event lain (transfer) ikut dalam jumlah dikemas.
        const receivedIn = (await receivedInQty(tx, pick.orderId)).get(line.productId) ?? 0;
        await tx.pickListLine.update({
          where: { id: line.id },
          data: { packedQty: input.quantity + receivedIn },
        });
        // Status siap-keluar mengikuti hitungan terbaru (naik bila lengkap, turun bila dikurangi).
        const [lines, items] = await Promise.all([
          tx.pickListLine.findMany({ where: { pickListId: id } }),
          tx.pickListItem.findMany({
            where: { pickListId: id, status: { in: ACTIVE } },
            include: { product: { select: sizeSelect } },
          }),
        ]);
        const complete = pickListComplete(lines, items, await incomingFor(tx, pick.orderId));
        if (complete && pick.status === 'OPEN') {
          await tx.pickList.update({ where: { id }, data: { status: 'VERIFIED' } });
        } else if (!complete && pick.status === 'VERIFIED') {
          await tx.pickList.update({ where: { id }, data: { status: 'OPEN' } });
        }
      } else {
        if (pick.status !== 'DISPATCHED' && pick.status !== 'RETURN_ISSUE') {
          throw new HttpError(
            409,
            'PICK_LIST_CLOSED',
            'Pick list tidak sedang menunggu pengembalian',
          );
        }
        await assertNoPendingTransferOut(tx, pick.orderId);
        // Barang yang diserahkan ke event lain tidak ikut pulang: batas kembali = dikemas − dialihkan.
        const transferred = (await transferredOutQty(tx, pick.orderId)).get(line.productId) ?? 0;
        const returnable = (line.packedQty ?? 0) - transferred;
        if (input.quantity > returnable) {
          throw new HttpError(
            409,
            'COUNT_EXCEEDS_PACKED',
            `Jumlah kembali melebihi yang dikeluarkan (${returnable}${transferred > 0 ? `, ${transferred} dialihkan ke event lain` : ''})`,
          );
        }
        await tx.pickListLine.update({
          where: { id: line.id },
          data: { returnedQty: input.quantity },
        });
      }
      await tx.scanEvent.create({
        data: {
          action: input.action === 'OUT' ? 'COUNT_OUT' : 'COUNT_RETURN',
          result: 'OK',
          method: 'MANUAL',
          pickListId: id,
          orderId: pick.orderId,
          productId: input.productId,
          quantity: input.quantity,
          note: input.note ?? null,
          actorId: user.id,
        },
      });
      await writeAudit(tx, req, {
        action: 'pick_list.count',
        entity: 'pick_list',
        entityId: id,
        after: { countAction: input.action, productId: input.productId, quantity: input.quantity },
      });
    });
    res.json({ data: await respond(id) });
  });

  /** Lepas aset yang salah dipilih (sebelum keluar gudang); riwayat tetap tersimpan. */
  router.delete(
    '/pick-lists/:id/items/:itemId',
    requireCapability('warehouse.write'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const itemId = parseId(req.params.itemId);
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        await lockPickList(tx, id);
        const pick = await tx.pickList.findUniqueOrThrow({ where: { id } });
        if (pick.status !== 'OPEN' && pick.status !== 'VERIFIED') {
          throw new HttpError(409, 'PICK_LIST_CLOSED', 'Item tidak dapat dilepas lagi');
        }
        const item = await tx.pickListItem.findFirst({
          where: { id: itemId, pickListId: id, status: { in: ['PICKED', 'VERIFIED'] } },
        });
        if (!item) throw new HttpError(404, 'NOT_FOUND', 'Item tidak ditemukan');
        await releaseItem(tx, item, pick, user.id, 'Dilepas dari pick list');
        if (pick.status === 'VERIFIED') {
          await tx.pickList.update({ where: { id }, data: { status: 'OPEN' } });
        }
        await writeAudit(tx, req, {
          action: 'pick_list.unpick',
          entity: 'pick_list',
          entityId: id,
          after: { assetId: item.assetId },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  // ---------- Barang keluar ----------

  router.post(
    '/pick-lists/:id/checkout',
    requireCapability('warehouse.write'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const { note } = checkoutSchema.parse(req.body ?? {});
      const user = currentUser(req);
      await gatePickup(id);
      await db.$transaction(async (tx) => {
        const orderStatus = await lockPickList(tx, id);
        const pick = await tx.pickList.findUniqueOrThrow({
          where: { id },
          include: {
            lines: { include: { product: { select: { name: true } } } },
            items: {
              where: { status: { in: ACTIVE } },
              include: { asset: true, product: { select: sizeSelect } },
            },
          },
        });
        if (pick.status !== 'VERIFIED') {
          throw new HttpError(
            409,
            'PICK_LIST_NOT_VERIFIED',
            'Semua aset harus dipilih dan diverifikasi sebelum barang keluar',
          );
        }
        if (orderStatus !== 'CONFIRMED' && orderStatus !== 'SCHEDULED') {
          throw new HttpError(
            409,
            'ORDER_NOT_SCHEDULED',
            'Pesanan harus terkonfirmasi sebelum barang keluar',
          );
        }
        // Verifikasi ulang terhadap pick list: jumlah per produk dan kondisi aset saat ini.
        // Barang transfer sudah di lokasi event (diterima PIC); yang masih di jalan dihitung sebagai "datang".
        const incoming = await incomingFor(tx, pick.orderId);
        const own = pick.items.filter((i) => !i.transferItemId);
        const problems: string[] = [];
        for (const l of pick.lines) {
          const inc = incoming.get(l.productId) ?? 0;
          if (l.unlimited) {
            if ((l.packedQty ?? 0) + inc < l.quantity) {
              problems.push(`${l.product.name}: ${l.packedQty ?? 0}/${l.quantity}`);
            }
            continue;
          }
          if (l.areaPool) {
            // Kelompok "per meter": luas kabinet terverifikasi harus pas dengan luas dipesan.
            const cm2 = pick.items
              .filter(
                (i) =>
                  i.product.areaPoolId === l.productId &&
                  !i.extra &&
                  (i.status === 'VERIFIED' || i.transferItemId),
              )
              .reduce((n, i) => n + (unitAreaCm2(i.product) ?? 0), 0);
            if (cm2 + inc !== l.quantity * CM2_PER_M2) {
              problems.push(`${l.product.name}: ${cm2 / CM2_PER_M2}/${l.quantity} m²`);
            }
            continue;
          }
          const verified = pick.items.filter(
            (i) =>
              i.productId === l.productId &&
              !i.extra &&
              (i.status === 'VERIFIED' || i.transferItemId),
          ).length;
          if (verified + inc !== l.quantity) {
            problems.push(`${l.product.name}: ${verified}/${l.quantity}`);
          }
        }
        for (const i of own) {
          if (i.asset.status !== 'PREPARED' || i.asset.condition === 'DAMAGED') {
            problems.push(`${i.asset.code}: ${i.asset.status}/${i.asset.condition}`);
          }
        }
        if (problems.length > 0) {
          throw new HttpError(
            409,
            'CHECKOUT_BLOCKED',
            `Pick list belum sesuai: ${problems.join('; ')}`,
            {
              items: problems,
            },
          );
        }

        const now = new Date();
        for (const item of own) {
          await moveAsset(tx, item.asset, 'CHECKED_OUT', user.id, `Keluar gudang (${pick.number})`);
          await tx.pickListItem.update({
            where: { id: item.id },
            data: {
              status: 'DISPATCHED',
              dispatchedAt: now,
              dispatchCondition: item.asset.condition,
            },
          });
          await tx.scanEvent.create({
            data: {
              action: 'CHECKOUT',
              result: 'OK',
              method: 'QR',
              pickListId: id,
              orderId: pick.orderId,
              assetId: item.assetId,
              condition: item.asset.condition,
              note: note ?? null,
              actorId: user.id,
            },
          });
        }
        // Bukti keluar barang stok tidak terbatas: jumlah yang dibawa tercatat per baris.
        for (const l of pick.lines.filter((x) => x.unlimited)) {
          await tx.scanEvent.create({
            data: {
              action: 'CHECKOUT',
              result: 'OK',
              method: 'MANUAL',
              pickListId: id,
              orderId: pick.orderId,
              productId: l.productId,
              quantity: l.packedQty,
              note: note ?? null,
              actorId: user.id,
            },
          });
        }
        await tx.pickList.update({
          where: { id },
          data: { status: 'DISPATCHED', dispatchedAt: now },
        });
        const from = await claimTransition(
          tx,
          pick.orderId,
          ['CONFIRMED', 'SCHEDULED'],
          'IN_PROGRESS',
        );
        await recordStatus(
          tx,
          pick.orderId,
          from,
          'IN_PROGRESS',
          user.id,
          `Barang keluar (${pick.number})`,
        );
        const doc = await createHandoverDocument(tx, {
          pickListId: id,
          orderId: pick.orderId,
          type: 'OUT',
          actor: user,
          note: note ?? null,
        });
        await writeAudit(tx, req, {
          action: 'pick_list.checkout',
          entity: 'pick_list',
          entityId: id,
          before: { status: 'VERIFIED' },
          after: {
            status: 'DISPATCHED',
            assets: pick.items.length,
            document: `${doc.number} v${doc.version}`,
          },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  // ---------- Barang kembali ----------

  router.post(
    '/pick-lists/:id/return/scan',
    requireCapability('warehouse.write'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = returnScanSchema.parse(req.body);
      const user = currentUser(req);
      const method: ScanMethod = input.qrToken ? 'QR' : 'MANUAL';
      if (!input.qrToken && !hasCapability(user.role, 'scan.manual')) {
        throw new HttpError(403, 'MANUAL_SCAN_FORBIDDEN', 'Pengembalian wajib memindai QR');
      }
      const itemId = await guarded(
        req,
        { action: 'RETURN', method, pickListId: id },
        async (tx) => {
          await lockPickList(tx, id);
          const pick = await tx.pickList.findUniqueOrThrow({
            where: { id },
            include: { items: { where: { status: { in: [...ACTIVE, 'RETURNED'] } } } },
          });
          if (pick.status !== 'DISPATCHED' && pick.status !== 'RETURN_ISSUE') {
            throw new HttpError(
              409,
              'PICK_LIST_CLOSED',
              'Pick list tidak sedang menunggu pengembalian',
            );
          }
          await assertNoPendingTransferOut(tx, pick.orderId);
          const asset = await resolveAsset(tx, input);
          const item = pick.items.find((i) => i.assetId === asset.id);
          if (!item) {
            throw new ScanRejected(
              'SCAN_NOT_IN_PICK_LIST',
              'Aset ini tidak termasuk dalam pengeluaran pesanan ini',
              asset.id,
            );
          }
          if (item.status === 'RETURNED') {
            throw new ScanRejected(
              'SCAN_ALREADY_RETURNED',
              'Aset ini sudah discan kembali',
              asset.id,
            );
          }
          if (!RETURNABLE_ASSET_STATUSES.includes(asset.status)) {
            throw new ScanRejected(
              'SCAN_WRONG_STATE',
              `Aset berstatus ${asset.status}, tidak sedang di luar gudang`,
              asset.id,
            );
          }
          let locationId: string | null | undefined;
          if (input.locationId) {
            const location = await tx.location.findUnique({ where: { id: input.locationId } });
            if (!location) throw new HttpError(400, 'INVALID_REFERENCE', 'Lokasi tidak ditemukan');
            if (!location.active) throw new HttpError(409, 'LOCATION_INACTIVE', 'Lokasi nonaktif');
            locationId = location.id;
          }

          // Aset rusak, atau yang masih punya insiden/tiket servis terbuka, masuk karantina sampai lolos
          // pemeriksaan (tidak bisa dialokasikan); selain itu kembali tersedia.
          const blockers = await assetBlockers(tx, asset.id);
          const toStatus =
            input.condition === 'DAMAGED' || blockers.incident || blockers.ticket
              ? 'QUARANTINED'
              : 'AVAILABLE';
          const data: Prisma.AssetUncheckedUpdateManyInput = { condition: input.condition };
          if (locationId && locationId !== asset.locationId) data.locationId = locationId;
          await moveAsset(tx, asset, toStatus, user.id, `Kembali (${pick.number})`, data);
          if (input.condition !== asset.condition) {
            await recordAssetEvent(tx, {
              assetId: asset.id,
              type: 'CONDITION_CHANGED',
              fromCondition: asset.condition,
              toCondition: input.condition,
              note: input.note ?? `Kondisi saat kembali (${pick.number})`,
              actorId: user.id,
            });
          }
          if (locationId && locationId !== asset.locationId) {
            await recordAssetEvent(tx, {
              assetId: asset.id,
              type: 'LOCATION_CHANGED',
              fromLocationId: asset.locationId,
              toLocationId: locationId,
              actorId: user.id,
            });
          }
          await tx.pickListItem.update({
            where: { id: item.id },
            data: {
              status: 'RETURNED',
              returnedAt: new Date(),
              returnCondition: input.condition,
              returnNote: input.note ?? null,
            },
          });
          // Barang rusak saat retur: catat temuan (fakta saja; admin memutuskan tagih atau tidak). Barang yang
          // sudah rusak dari event asal tidak membebani pesanan ini.
          if (input.condition === 'DAMAGED' && !item.damagedFromOrigin) {
            await recordFinding(tx, {
              orderId: pick.orderId,
              pickListId: id,
              assetId: asset.id,
              productId: asset.productId,
              kind: 'DAMAGED',
              condition: input.condition,
              note: input.note ?? null,
              actorId: user.id,
            });
          }
          await tx.scanEvent.create({
            data: {
              action: 'RETURN',
              result: 'OK',
              method,
              pickListId: id,
              orderId: pick.orderId,
              assetId: asset.id,
              condition: input.condition,
              note: input.note ?? null,
              actorId: user.id,
            },
          });
          await writeAudit(tx, req, {
            action: 'pick_list.return_scan',
            entity: 'pick_list',
            entityId: id,
            after: {
              assetId: asset.id,
              assetCode: asset.code,
              condition: input.condition,
              assetStatus: toStatus,
            },
          });
          return item.id;
        },
      );
      res.json({ data: await outcome(id, itemId) });
    },
  );

  router.post(
    '/pick-lists/:id/return/complete',
    requireCapability('warehouse.write'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = returnCompleteSchema.parse(req.body ?? {});
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const orderStatus = await lockPickList(tx, id);
        const pick = await tx.pickList.findUniqueOrThrow({
          where: { id },
          include: {
            lines: { include: { product: { select: { name: true } } } },
            items: { where: { status: { in: [...ACTIVE, 'RETURNED'] } }, include: { asset: true } },
          },
        });
        if (pick.status !== 'DISPATCHED' && pick.status !== 'RETURN_ISSUE') {
          throw new HttpError(
            409,
            'PICK_LIST_CLOSED',
            'Pick list tidak sedang menunggu pengembalian',
          );
        }
        // Barang stok tidak terbatas wajib dihitung saat kembali (0 = semua tidak kembali).
        // Selisih (dikemas − kembali) hanya dicatat; tidak memblokir dan tidak membuat status ISSUE.
        await assertNoPendingTransferOut(tx, pick.orderId);
        const transferredByProduct = await transferredOutQty(tx, pick.orderId);
        const uncounted = pick.lines.filter((l) => l.unlimited && l.returnedQty === null);
        if (uncounted.length > 0) {
          const names = uncounted.map((l) => l.product.name);
          throw new HttpError(
            409,
            'RETURN_COUNT_REQUIRED',
            `Hitung jumlah kembali dulu: ${names.join(', ')}`,
            { items: names },
          );
        }
        const lostCounted = pick.lines
          .map((l) => ({
            l,
            lost:
              (l.packedQty ?? 0) -
              (l.returnedQty ?? 0) -
              (transferredByProduct.get(l.productId) ?? 0),
          }))
          .filter(({ l, lost }) => l.unlimited && lost > 0)
          .map(({ l, lost }) => `${l.product.name} −${lost}`);
        const unresolved = pick.items.filter((i) => i.status === 'DISPATCHED');
        if (unresolved.length > 0 && !input.acceptMissing) {
          const codes = unresolved.map((i) => i.asset.code);
          throw new HttpError(
            409,
            'RETURN_INCOMPLETE',
            `Belum discan kembali: ${codes.join(', ')}`,
            { items: codes },
          );
        }
        // Selisih: item ditandai MISSING (bukan dihapus) dan asetnya diblokir dari alokasi.
        for (const item of unresolved) {
          await tx.pickListItem.update({ where: { id: item.id }, data: { status: 'MISSING' } });
          if (
            RETURNABLE_ASSET_STATUSES.includes(item.asset.status) &&
            item.asset.status !== 'ISSUE_ON_SITE'
          ) {
            await moveAsset(
              tx,
              item.asset,
              'ISSUE_ON_SITE',
              user.id,
              `Selisih pengembalian (${pick.number})`,
            );
          }
          await recordFinding(tx, {
            orderId: pick.orderId,
            pickListId: id,
            assetId: item.assetId,
            productId: item.productId,
            kind: 'MISSING',
            condition: null,
            note: input.note ?? null,
            actorId: user.id,
          });
          await tx.scanEvent.create({
            data: {
              action: 'RETURN_MISSING',
              result: 'OK',
              method: 'MANUAL',
              pickListId: id,
              orderId: pick.orderId,
              assetId: item.assetId,
              note: input.note ?? null,
              actorId: user.id,
            },
          });
        }
        const missing = pick.items.filter((i) => i.status === 'MISSING').length + unresolved.length;
        const now = new Date();
        // Pembatalan yang menunggu pengembalian baru berlaku setelah semua barang kembali.
        const { cancelRequestedAt } = await tx.order.findUniqueOrThrow({
          where: { id: pick.orderId },
          select: { cancelRequestedAt: true },
        });
        const target = missing > 0 ? 'ISSUE' : cancelRequestedAt ? 'CANCELLED' : 'COMPLETED';
        await tx.pickList.update({
          where: { id },
          data: { status: missing === 0 ? 'RETURNED' : 'RETURN_ISSUE', returnedAt: now },
        });
        // Denda keterlambatan (hanya bila Owner mengaktifkannya; tanggal kembali = hari ini WIB).
        const lateFee = await recordLateFee(tx, {
          orderId: pick.orderId,
          pickListId: id,
          returnedOn: todayWib(),
          actorId: user.id,
        });
        if (orderStatus !== target) {
          const from = await claimTransition(tx, pick.orderId, ['IN_PROGRESS', 'ISSUE'], target);
          if (target === 'CANCELLED') await releaseAllocations(tx, pick.orderId, now);
          await recordStatus(
            tx,
            pick.orderId,
            from,
            target,
            user.id,
            [
              missing === 0 ? 'Semua aset kembali' : `Selisih ${missing} aset`,
              target === 'CANCELLED' ? 'pesanan dibatalkan, stok kembali' : null,
              lostCounted.length > 0 ? `Barang hitung kurang: ${lostCounted.join(', ')}` : null,
            ]
              .filter(Boolean)
              .join('; '),
          );
        }
        const doc = await createHandoverDocument(tx, {
          pickListId: id,
          orderId: pick.orderId,
          type: 'RETURN',
          actor: user,
          note: input.note ?? null,
        });
        await writeAudit(tx, req, {
          action: 'pick_list.return_complete',
          entity: 'pick_list',
          entityId: id,
          before: { status: pick.status },
          after: {
            status: missing === 0 ? 'RETURNED' : 'RETURN_ISSUE',
            missing,
            lostCounted,
            lateFee: lateFee ? { amount: lateFee.amount, daysLate: lateFee.daysLate } : null,
            document: `${doc.number} v${doc.version}`,
          },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  // ---------- Foto kondisi pengembalian ----------

  router.post(
    '/pick-lists/:id/items/:itemId/photos',
    requireCapability('warehouse.write'),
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
        await lockPickList(tx, id);
        const item = await tx.pickListItem.findFirst({
          where: { id: itemId, pickListId: id, status: { in: ['RETURNED', 'MISSING'] } },
        });
        if (!item) {
          throw new HttpError(
            409,
            'PHOTO_NOT_ALLOWED',
            'Foto hanya untuk aset yang sudah discan kembali',
          );
        }
        const count = await tx.scanPhoto.count({ where: { itemId } });
        if (count >= MAX_RETURN_PHOTOS) {
          throw new HttpError(409, 'PHOTO_LIMIT', `Maksimal ${MAX_RETURN_PHOTOS} foto per aset`);
        }
        const photo = await tx.scanPhoto.create({
          data: { itemId, mimeType: mime, data: new Uint8Array(body), createdBy: user.id },
          select: { id: true },
        });
        await writeAudit(tx, req, {
          action: 'pick_list.photo',
          entity: 'pick_list',
          entityId: id,
          after: { itemId, photoId: photo.id, bytes: body.length },
        });
      });
      res.status(201).json({ data: await outcome(id, itemId) });
    },
  );

  router.get(
    '/pick-lists/:id/items/:itemId/photos/:photoId',
    requireCapability('warehouse.read'),
    async (req, res) => {
      const photo = await db.scanPhoto.findFirst({
        where: {
          id: parseId(req.params.photoId),
          itemId: parseId(req.params.itemId),
          item: { pickListId: parseId(req.params.id) },
        },
      });
      if (!photo) throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      res.setHeader('Content-Type', photo.mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(Buffer.from(photo.data));
    },
  );

  // ---------- Dokumen serah-terima ----------

  async function loadDocument(id: string): Promise<HandoverDocumentDto> {
    const doc = await db.handoverDocument.findUnique({
      where: { id },
      select: { pickListId: true },
    });
    if (!doc) throw new HttpError(404, 'NOT_FOUND', 'Dokumen tidak ditemukan');
    const siblings = await db.handoverDocument.findMany({
      where: { pickListId: doc.pickListId },
      include: pickListInclude.documents.include,
    });
    const dto = (await toDocumentDtos(db, siblings)).find((d) => d.id === id);
    if (!dto) throw new HttpError(404, 'NOT_FOUND', 'Dokumen tidak ditemukan');
    return dto;
  }

  router.get('/handover-documents/:id', requireCapability('warehouse.read'), async (req, res) => {
    res.json({ data: await loadDocument(parseId(req.params.id)) });
  });

  /** PDF dokumen: staf gudang, atau pelanggan portal untuk dokumen pada pesanannya sendiri. */
  const readOrOwnDocument: RequestHandler = async (req, res, next) => {
    const user = currentUser(req);
    if (user.role !== 'CUSTOMER') return requireCapability('warehouse.read')(req, res, next);
    const doc = await db.handoverDocument.findUnique({
      where: { id: parseId(req.params.id) },
      select: { orderId: true },
    });
    if (!doc || doc.orderId !== user.portalOrderId) {
      throw new HttpError(404, 'NOT_FOUND', 'Dokumen tidak ditemukan');
    }
    next();
  };

  router.get('/handover-documents/:id/pdf', readOrOwnDocument, async (req, res) => {
    const id = parseId(req.params.id);
    const dto = await loadDocument(id);
    const stored = await db.documentSignature.findMany({ where: { documentId: id } });
    const bySigner = new Map(stored.map((s) => [s.role, s]));
    const out = dto.type === 'OUT';
    const slot = (role: 'WAREHOUSE' | 'COUNTERPART'): PdfSignature => {
      const sig = bySigner.get(role);
      const title =
        role === 'WAREHOUSE'
          ? out
            ? 'PIC Gudang (Keluar)'
            : 'PIC Gudang (Kembali)'
          : out
            ? 'Penerima / PIC Penyewa atau Lapangan'
            : 'Pengembali / PIC Penyewa atau Lapangan';
      return {
        title,
        name:
          sig?.signerName ?? (role === 'WAREHOUSE' ? (dto.payload.warehousePic?.name ?? '-') : '-'),
        role: sig ? (PIC_ROLE_LABEL[sig.signerRole] ?? sig.signerRole) : '',
        signedAt: sig?.signedAt.toISOString() ?? null,
        image: sig ? Buffer.from(sig.image) : null,
      };
    };
    const token = await db.handoverDocument.findUniqueOrThrow({
      where: { id },
      select: { reportToken: true },
    });
    const webBase = (process.env.WEB_BASE_URL ?? 'https://localhost:5175').replace(/[/]+$/, '');
    const pdf = await buildHandoverPdf({
      reportUrl: `${webBase}/r/${token.reportToken}`,
      number: dto.number,
      version: dto.version,
      type: dto.type,
      payload: dto.payload,
      createdAt: dto.createdAt,
      revisionReason: dto.revisionReason,
      signatures: [slot('WAREHOUSE'), slot('COUNTERPART')],
    });
    await writeAudit(db, req, {
      action: 'handover.pdf',
      entity: 'handover_document',
      entityId: id,
      after: { number: dto.number, version: dto.version },
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${dto.number}-v${dto.version}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  });

  /** Tanda tangan PIC; dokumen sendiri tidak diubah (tanda tangan = baris append-only terpisah). */
  router.post(
    '/handover-documents/:id/sign',
    requireCapability('handover.sign'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = documentSignSchema.parse(req.body);
      const user = currentUser(req);
      const png = Buffer.from(input.image.slice(input.image.indexOf(',') + 1), 'base64');
      if (
        png.length === 0 ||
        png.length > MAX_SIGNATURE_BYTES ||
        detectImageMime(png) !== 'image/png'
      ) {
        throw new HttpError(
          400,
          'INVALID_IMAGE',
          'Tanda tangan harus berupa gambar PNG yang valid',
        );
      }
      await db.$transaction(async (tx) => {
        const doc = await tx.handoverDocument.findUnique({
          where: { id },
          include: { signatures: { select: { role: true } } },
        });
        if (!doc) throw new HttpError(404, 'NOT_FOUND', 'Dokumen tidak ditemukan');
        await lockPickList(tx, doc.pickListId);
        const latest = await tx.handoverDocument.aggregate({
          where: { pickListId: doc.pickListId, type: doc.type },
          _max: { version: true },
        });
        if (latest._max.version !== doc.version) {
          throw new HttpError(
            409,
            'DOCUMENT_SUPERSEDED',
            'Dokumen ini sudah digantikan revisi baru',
          );
        }
        if (doc.signatures.some((s) => s.role === input.role)) {
          throw new HttpError(409, 'ALREADY_SIGNED', 'Peran ini sudah menandatangani dokumen');
        }
        const pic = await tx.orderPic.findFirst({
          where: { id: input.picId, orderId: doc.orderId },
        });
        // Satu PIC gudang cukup untuk keluar maupun kembali.
        const allowed =
          input.role === 'WAREHOUSE'
            ? pic?.role === 'WAREHOUSE_OUT' || pic?.role === 'WAREHOUSE_IN'
            : pic?.role === 'CUSTOMER_PIC' || pic?.role === 'FIELD';
        if (!pic || !allowed) {
          throw new HttpError(
            400,
            'SIGNER_INVALID',
            'PIC tidak sesuai untuk peran penandatangan ini',
          );
        }
        await tx.documentSignature.create({
          data: {
            documentId: id,
            role: input.role,
            picId: pic.id,
            signerName: pic.name,
            signerRole: pic.role,
            image: new Uint8Array(png),
            signedBy: user.id,
          },
        });
        await writeAudit(tx, req, {
          action: 'handover.sign',
          entity: 'handover_document',
          entityId: id,
          after: {
            number: doc.number,
            version: doc.version,
            role: input.role,
            picId: pic.id,
            signer: pic.name,
          },
        });
      });
      res.json({ data: await loadDocument(id) });
    },
  );

  /** Revisi: dokumen lama tidak disentuh; dibuat versi baru (nomor sama) dari kondisi terkini. */
  router.post(
    '/handover-documents/:id/revise',
    requireCapability('warehouse.write'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const { reason } = documentReviseSchema.parse(req.body);
      const user = currentUser(req);
      const newId = await db.$transaction(async (tx) => {
        const doc = await tx.handoverDocument.findUnique({ where: { id } });
        if (!doc) throw new HttpError(404, 'NOT_FOUND', 'Dokumen tidak ditemukan');
        await lockPickList(tx, doc.pickListId);
        const latest = await tx.handoverDocument.aggregate({
          where: { pickListId: doc.pickListId, type: doc.type },
          _max: { version: true },
        });
        if (latest._max.version !== doc.version) {
          throw new HttpError(
            409,
            'DOCUMENT_SUPERSEDED',
            'Hanya versi terbaru yang dapat direvisi',
          );
        }
        const created = await createHandoverDocument(tx, {
          pickListId: doc.pickListId,
          orderId: doc.orderId,
          type: doc.type,
          actor: user,
          revisionReason: reason,
        });
        await writeAudit(tx, req, {
          action: 'handover.revise',
          entity: 'handover_document',
          entityId: created.id,
          before: { number: doc.number, version: doc.version },
          after: { number: created.number, version: created.version, reason },
        });
        return created.id;
      });
      res.status(201).json({ data: await loadDocument(newId) });
    },
  );

  return router;
}
