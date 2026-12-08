import { Router, type Request } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  ALLOCATED_ORDER_STATUSES,
  CANCEL_AFTER_RETURN_STATUSES,
  CANCELLABLE_ORDER_STATUSES,
  DEFAULT_HOLD_MINUTES,
  INTERNAL_ONLY_PIC_ROLES,
  ORDER_LIST_TABS,
  PICKABLE_ORDER_STATUSES,
  pickPrepStage,
  type OrderListTab,
  type OrderListTabCounts,
  type PickPrepStage,
  SINGLE_PIC_ROLES,
  WAREHOUSE_PIC_USER_ROLES,
  calendarDayQuerySchema,
  eachDate,
  hasCapability,
  holdInputSchema,
  orderCalendarQuerySchema,
  orderInputSchema,
  orderListQuerySchema,
  effectiveUnitPrice,
  orderExtendSchema,
  orderExtensionPreviewQuerySchema,
  orderNoteSchema,
  orderCancelSchema,
  orderConfirmSchema,
  picInputSchema,
  quoteInputSchema,
  rentalDays,
  type CalendarDayDetailDto,
  type CalendarDayDto,
  type CalendarOrderDto,
  type CalendarTransferDto,
  type CalendarOrderLineDto,
  CALENDAR_HIDDEN_STATUSES,
  type CalendarMovementDto,
  type OrderStatus,
  type OrderSummaryDto,
  type Page,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability } from '../auth/middleware';
import { HttpError } from '../errors';
import { parseId } from '../http';
import {
  allocateOrder,
  checkAvailability,
  insufficientStock,
  planItems,
  releaseAllocations,
  type PlanComponent,
} from '../orders/availability';
import {
  cancelPickList,
  lockOrderPickLists,
  summaryInclude,
  toSummaryDto as toPickSummaryDto,
} from '../warehouse/service';
import {
  closeInvoicesForCancellation,
  issueInvoiceForOrder,
  lockOrderInvoices,
  moneyOf,
  recordOrderRefund,
  recordPayment,
} from '../finance/service';
import { transferFlagsFor } from '../transfers/service';
import { createPickListForOrder } from '../warehouse/service';
import {
  claimTransition,
  computeTotals,
  dateOnlyToDate,
  expireOrderIfDue,
  isoDate,
  loadOrder,
  nextOrderNumber,
  recordStatus,
  toOrderDto,
  toSummaryDto,
} from '../orders/service';
import { applyExtension, listExtensions, previewExtension } from '../orders/extension';
import { pickupDeadlinePassed } from '../orders/noShow';

type Tx = Prisma.TransactionClient;

/** Pesanan yang barangnya sudah/sedang pasti bergerak; dipakai kalender keluar/kembali. */
const MOVEMENT_STATUSES: OrderStatus[] = [
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'ISSUE',
  'COMPLETED',
];
const PIC_LOCKED_STATUSES: OrderStatus[] = ['COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED'];

/**
 * Isi pesanan untuk kalender: item diuraikan ke produk fisik (paket → komponen) dan dijumlahkan.
 * `assetCount` hanya aset berQR; barang tak terbatas dan kelompok per meter (m²) dicantumkan terpisah.
 */
function orderContents(
  items: { productId: string; quantity: number; spareQty: number }[],
  planById: Map<string, { components: PlanComponent[] }>,
): { assetCount: number; lines: CalendarOrderLineDto[] } {
  const merged = new Map<string, CalendarOrderLineDto>();
  for (const item of items) {
    for (const c of planById.get(item.productId)?.components ?? []) {
      const kind = c.areaPool ? 'AREA' : c.unlimited ? 'BULK' : 'ASSET';
      const cur = merged.get(c.productId) ?? { productName: c.productName, quantity: 0, kind };
      cur.quantity += (item.quantity + item.spareQty) * c.perUnit;
      merged.set(c.productId, cur);
    }
  }
  const lines = [...merged.values()].sort(
    (a, b) => b.quantity - a.quantity || a.productName.localeCompare(b.productName),
  );
  const assetCount = lines.filter((l) => l.kind === 'ASSET').reduce((n, l) => n + l.quantity, 0);
  return { assetCount, lines };
}

export function ordersRouter(db: PrismaClient): Router {
  const router = Router();

  /** Kebutuhan fisik: jumlah dipesan + cadangan (cadangan ikut mengunci stok). */
  const items = (o: { items: { productId: string; quantity: number; spareQty: number }[] }) =>
    o.items.map((i) => ({ productId: i.productId, quantity: i.quantity + i.spareQty }));

  /** Boleh melihat nominal harga pesanan; gudang tidak (DTO dikosongkan, `pricesHidden`). */
  const canSeePrices = (req: Request) => hasCapability(currentUser(req).role, 'order.price.read');

  /**
   * Snapshot harga/deposit untuk baris pesanan. `listPrice` = harga default produk (pembanding);
   * `unitPrice` = harga final: override negosiasi admin, atau harga default; 0 pada borongan.
   */
  async function priceItems(
    tx: Tx,
    input: { productId: string; quantity: number; spareQty?: number; unitPrice?: number | null }[],
    mode: 'LINE' | 'LUMP' = 'LINE',
  ) {
    await planItems(tx, input, { requireActive: true });
    const products = await tx.product.findMany({
      where: { id: { in: input.map((i) => i.productId) } },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    return input.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw new HttpError(400, 'INVALID_REFERENCE', 'Produk tidak ditemukan');
      // Harga default per unit; produk "per m²" dihitung dari tarif × luas satu unit.
      const listPrice = BigInt(
        effectiveUnitPrice({
          pricingUnit: p.pricingUnit,
          price: Number(p.price),
          widthCm: p.widthCm,
          heightCm: p.heightCm,
        }),
      );
      return {
        productId: i.productId,
        quantity: i.quantity,
        spareQty: i.spareQty ?? 0,
        listPrice,
        unitPrice: mode === 'LUMP' ? 0n : i.unitPrice != null ? BigInt(i.unitPrice) : listPrice,
        unitDeposit: p.deposit,
      };
    });
  }

  async function assertCustomerActive(tx: Tx, customerId: string) {
    const customer = await tx.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new HttpError(400, 'INVALID_REFERENCE', 'Pelanggan tidak ditemukan');
    if (!customer.active) throw new HttpError(409, 'CUSTOMER_INACTIVE', 'Pelanggan nonaktif');
  }

  async function respond(id: string, req: Request) {
    return toOrderDto(db, await loadOrder(db, id), canSeePrices(req));
  }

  // ---------- Daftar & detail ----------

  const tabWhere = (tab: OrderListTab): Prisma.OrderWhereInput => {
    const pickable: Prisma.OrderWhereInput = { status: { in: [...PICKABLE_ORDER_STATUSES] } };
    switch (tab) {
      case 'TO_PREPARE':
        return { ...pickable, pickLists: { none: { status: 'VERIFIED' } } };
      case 'READY':
        return { ...pickable, pickLists: { some: { status: 'VERIFIED' } } };
      case 'UNAPPROVED':
        return { status: { in: ['DRAFT', 'PENDING_REVIEW', 'QUOTED', 'AWAITING_PAYMENT'] } };
      case 'OUT':
        return { status: { in: ['IN_PROGRESS', 'ISSUE'] } };
      case 'DONE':
        return { status: { in: ['COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED'] } };
    }
  };

  const tabOrderBy = (tab?: OrderListTab): Prisma.OrderOrderByWithRelationInput[] => {
    if (!tab || tab === 'DONE') return [{ startDate: 'desc' }, { createdAt: 'desc' }];
    // Barang di luar: yang paling dekat harus kembali di atas.
    if (tab === 'OUT') return [{ endDate: 'asc' }, { number: 'asc' }];
    return [{ startDate: 'asc' }, { number: 'asc' }];
  };

  /** Tahap persiapan gudang per pesanan; hanya pesanan yang barangnya belum keluar. */
  async function prepStagesFor(rows: { id: string; status: OrderStatus }[]) {
    const ids = rows.filter((r) => PICKABLE_ORDER_STATUSES.includes(r.status)).map((r) => r.id);
    const picks = await db.pickList.findMany({
      where: { orderId: { in: ids }, status: { not: 'CANCELLED' } },
      include: summaryInclude,
    });
    const stages = new Map<string, PickPrepStage | null>(ids.map((id) => [id, 'NOT_STARTED']));
    for (const p of picks) stages.set(p.orderId, pickPrepStage(toPickSummaryDto(p)));
    return stages;
  }

  router.get('/orders/tab-counts', requireCapability('order.read'), async (_req, res) => {
    const entries = await Promise.all(
      ORDER_LIST_TABS.map(
        async (tab) => [tab, await db.order.count({ where: tabWhere(tab) })] as const,
      ),
    );
    res.json({ data: Object.fromEntries(entries) as OrderListTabCounts });
  });

  router.get('/orders', requireCapability('order.read'), async (req, res) => {
    const q = orderListQuerySchema.parse(req.query);
    const and: Prisma.OrderWhereInput[] = [];
    if (q.tab) and.push(tabWhere(q.tab));
    if (q.status) and.push({ status: q.status });
    if (q.customerId) and.push({ customerId: q.customerId });
    if (q.from) and.push({ endDate: { gte: dateOnlyToDate(q.from) } });
    if (q.to) and.push({ startDate: { lte: dateOnlyToDate(q.to) } });
    if (q.q) {
      and.push({
        OR: [
          { number: { contains: q.q, mode: 'insensitive' } },
          { customer: { name: { contains: q.q, mode: 'insensitive' } } },
          { eventLocation: { contains: q.q, mode: 'insensitive' } },
        ],
      });
    }
    const where: Prisma.OrderWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      db.order.findMany({
        where,
        include: { customer: { select: { name: true, phone: true } } },
        orderBy: tabOrderBy(q.tab),
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      db.order.count({ where }),
    ]);
    const flags = await transferFlagsFor(
      db,
      rows.map((r) => r.id),
    );
    const stages = await prepStagesFor(rows);
    const data: Page<OrderSummaryDto> = {
      items: rows.map((r) => ({
        ...toSummaryDto(r, canSeePrices(req)),
        transfer: flags.get(r.id) ?? null,
        prepStage: stages.get(r.id) ?? null,
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
    res.json({ data });
  });

  router.get('/orders/:id', requireCapability('order.read'), async (req, res) => {
    res.json({ data: await respond(parseId(req.params.id), req) });
  });

  // ---------- Buat / ubah draft ----------

  router.post('/orders', requireCapability('order.write'), async (req, res) => {
    const input = orderInputSchema.parse(req.body);
    const id = await db.$transaction(async (tx) => {
      await assertCustomerActive(tx, input.customerId);
      const priced = await priceItems(tx, input.items, input.pricingMode);
      const totals = computeTotals(priced, rentalDays(input.startDate, input.endDate), {
        mode: input.pricingMode,
        lumpTotal: input.lumpTotal == null ? null : BigInt(input.lumpTotal),
        depositOverride: input.depositOverride == null ? null : BigInt(input.depositOverride),
      });
      const start = dateOnlyToDate(input.startDate);
      const order = await tx.order.create({
        data: {
          number: await nextOrderNumber(tx, start),
          customerId: input.customerId,
          startDate: start,
          endDate: dateOnlyToDate(input.endDate),
          eventLocation: input.eventLocation,
          eventAddress: input.eventAddress ?? null,
          eventLat: input.eventLat ?? null,
          eventLng: input.eventLng ?? null,
          note: input.note ?? null,
          subtotal: totals.subtotal,
          depositTotal: totals.depositTotal,
          pricingMode: input.pricingMode,
          lumpTotal: input.lumpTotal == null ? null : BigInt(input.lumpTotal),
          depositOverride: input.depositOverride == null ? null : BigInt(input.depositOverride),
          createdBy: currentUser(req).id,
          items: { create: priced },
        },
      });
      await recordStatus(tx, order.id, null, 'DRAFT', currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'order.create',
        entity: 'order',
        entityId: order.id,
        after: { ...order, items: priced },
      });
      return order.id;
    });
    res.status(201).json({ data: await respond(id, req) });
  });

  router.put('/orders/:id', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = orderInputSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const before = await loadOrder(tx, id);
      if (before.status !== 'DRAFT') {
        throw new HttpError(409, 'ORDER_NOT_DRAFT', 'Hanya pesanan draft yang dapat diubah');
      }
      await assertCustomerActive(tx, input.customerId);
      const priced = await priceItems(tx, input.items, input.pricingMode);
      const totals = computeTotals(priced, rentalDays(input.startDate, input.endDate), {
        mode: input.pricingMode,
        lumpTotal: input.lumpTotal == null ? null : BigInt(input.lumpTotal),
        depositOverride: input.depositOverride == null ? null : BigInt(input.depositOverride),
      });
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      const updated = await tx.order.update({
        where: { id },
        data: {
          customerId: input.customerId,
          startDate: dateOnlyToDate(input.startDate),
          endDate: dateOnlyToDate(input.endDate),
          eventLocation: input.eventLocation,
          eventAddress: input.eventAddress ?? null,
          eventLat: input.eventLat ?? null,
          eventLng: input.eventLng ?? null,
          note: input.note ?? null,
          subtotal: totals.subtotal,
          depositTotal: totals.depositTotal,
          pricingMode: input.pricingMode,
          lumpTotal: input.lumpTotal == null ? null : BigInt(input.lumpTotal),
          depositOverride: input.depositOverride == null ? null : BigInt(input.depositOverride),
          items: { create: priced },
        },
      });
      await writeAudit(tx, req, {
        action: 'order.update',
        entity: 'order',
        entityId: id,
        before,
        after: { ...updated, items: priced },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  // ---------- Alur status ----------

  /** Ajukan: stok harus tersedia saat ini (PIC tidak lagi wajib; owner lalu langsung Konfirmasi). */
  router.post('/orders/:id/submit', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      if (order.status !== 'DRAFT') {
        throw new HttpError(409, 'INVALID_ORDER_STATE', 'Hanya pesanan draft yang dapat diajukan');
      }
      await assertCustomerActive(tx, order.customerId);
      const availability = await checkAvailability(
        tx,
        items(order),
        isoDate(order.startDate),
        isoDate(order.endDate),
        { excludeOrderId: id },
      );
      if (!availability.ok) throw insufficientStock(availability);
      const from = await claimTransition(tx, id, ['DRAFT'], 'PENDING_REVIEW');
      await recordStatus(tx, id, from, 'PENDING_REVIEW', currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'order.submit',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: { status: 'PENDING_REVIEW' },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  /** Penawaran: harga diambil ulang dari produk lalu disimpan sebagai versi baru (append-only). */
  router.post('/orders/:id/quote', requireCapability('order.approve'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = quoteInputSchema.parse(req.body ?? {});
    const user = currentUser(req);
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      if (order.status !== 'PENDING_REVIEW' && order.status !== 'QUOTED') {
        throw new HttpError(
          409,
          'INVALID_ORDER_STATE',
          'Penawaran hanya dari pesanan yang menunggu review',
        );
      }
      const start = isoDate(order.startDate);
      const end = isoDate(order.endDate);
      const availability = await checkAvailability(tx, items(order), start, end, {
        excludeOrderId: id,
      });
      if (!availability.ok) throw insufficientStock(availability);

      // Harga hasil negosiasi dipertahankan; hanya baris yang masih memakai harga default yang
      // disegarkan dari produk. Borongan: total tetap, harga baris 0.
      const negotiated = new Map(
        order.items
          .filter((i) => i.unitPrice !== i.listPrice)
          .map((i) => [i.productId, Number(i.unitPrice)] as const),
      );
      const priced = await priceItems(
        tx,
        order.items.map((i) => ({
          productId: i.productId,
          quantity: i.quantity,
          spareQty: i.spareQty,
          unitPrice: negotiated.get(i.productId) ?? null,
        })),
        order.pricingMode,
      );
      const totals = computeTotals(priced, rentalDays(start, end), {
        mode: order.pricingMode,
        lumpTotal: order.lumpTotal,
        depositOverride: order.depositOverride,
      });
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      await tx.orderItem.createMany({ data: priced.map((p) => ({ ...p, orderId: id })) });
      const last = await tx.orderQuote.aggregate({
        where: { orderId: id },
        _max: { version: true },
      });
      const version = (last._max.version ?? 0) + 1;
      await tx.orderQuote.create({
        data: {
          orderId: id,
          version,
          subtotal: totals.subtotal,
          depositTotal: totals.depositTotal,
          note: input.note ?? null,
          snapshot: JSON.parse(
            JSON.stringify(priced, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v)),
          ) as Prisma.InputJsonValue,
          createdBy: user.id,
        },
      });
      const from = await claimTransition(tx, id, ['PENDING_REVIEW', 'QUOTED'], 'QUOTED', {
        subtotal: totals.subtotal,
        depositTotal: totals.depositTotal,
      });
      await recordStatus(tx, id, from, 'QUOTED', user.id, `Penawaran v${version}`);
      await writeAudit(tx, req, {
        action: 'order.quote',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: {
          status: 'QUOTED',
          version,
          subtotal: totals.subtotal,
          depositTotal: totals.depositTotal,
        },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  /** Hold pembayaran: stok ditahan sementara (`expires_at`) sampai konfirmasi atau kadaluarsa. */
  router.post('/orders/:id/hold', requireCapability('order.approve'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = holdInputSchema.parse(req.body ?? {});
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + (input.holdMinutes ?? DEFAULT_HOLD_MINUTES) * 60_000,
    );
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      const from = await claimTransition(tx, id, ['QUOTED'], 'AWAITING_PAYMENT', {
        holdExpiresAt: expiresAt,
      });
      await allocateOrder(
        tx,
        { id, startDate: isoDate(order.startDate), endDate: isoDate(order.endDate) },
        items(order),
        { status: 'HOLD', expiresAt },
        now,
      );
      await recordStatus(tx, id, from, 'AWAITING_PAYMENT', currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'order.hold',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: { status: 'AWAITING_PAYMENT', holdExpiresAt: expiresAt },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  /**
   * Konfirmasi atomik: dalam satu transaksi produk dikunci, ketersediaan dihitung ulang dan seluruh
   * tanggal dialokasikan CONFIRMED. Kurang di satu tanggal saja → seluruh transaksi dibatalkan.
   */
  router.post('/orders/:id/confirm', requireCapability('order.approve'), async (req, res) => {
    const id = parseId(req.params.id);
    const { payment } = orderConfirmSchema.parse(req.body ?? {});
    if (payment && !hasCapability(currentUser(req).role, 'finance.write')) {
      throw new HttpError(403, 'FORBIDDEN', 'Tidak berwenang mencatat pembayaran');
    }
    const now = new Date();
    const target = await db.order.findUnique({ where: { id }, select: { startDate: true } });
    if (target && pickupDeadlinePassed(target.startDate, now)) {
      throw new HttpError(
        409,
        'ORDER_DATE_PASSED',
        'Tanggal sewa sudah lewat; pesanan tidak dapat dikonfirmasi',
      );
    }
    if (await expireOrderIfDue(db, id, now)) {
      throw new HttpError(409, 'HOLD_EXPIRED', 'Hold pembayaran sudah kadaluarsa');
    }
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      // Draft boleh langsung dikonfirmasi (tanpa tahap review); pelanggan harus masih aktif.
      if (order.status === 'DRAFT') await assertCustomerActive(tx, order.customerId);
      const from = await claimTransition(
        tx,
        id,
        ['DRAFT', 'PENDING_REVIEW', 'QUOTED', 'AWAITING_PAYMENT'],
        'CONFIRMED',
        {
          confirmedAt: now,
          holdExpiresAt: null,
        },
      );
      await allocateOrder(
        tx,
        { id, startDate: isoDate(order.startDate), endDate: isoDate(order.endDate) },
        items(order),
        { status: 'CONFIRMED' },
        now,
      );
      await recordStatus(tx, id, from, 'CONFIRMED', currentUser(req).id);
      // Pesanan disetujui → invoice terbit otomatis (nilai dari snapshot pesanan terbaru).
      const fresh = await tx.order.findUniqueOrThrow({ where: { id } });
      await issueInvoiceForOrder(tx, fresh, currentUser(req).id);
      // Pembayaran yang diterima saat menyetujui dicatat dalam transaksi yang sama (gagal = batal semua).
      if (payment) {
        const invoice = await tx.invoice.findFirst({
          where: { orderId: id, status: 'ISSUED', kind: 'BASE' },
          select: { id: true },
        });
        if (!invoice) {
          throw new HttpError(
            409,
            'NOTHING_TO_INVOICE',
            'Nilai pesanan nol; tidak ada yang ditagih',
          );
        }
        await recordPayment(
          tx,
          req,
          invoice.id,
          { ...payment, purpose: 'RENT' },
          currentUser(req).id,
        );
      }
      // Pesanan disetujui → langsung masuk gudang: pick list dibuat otomatis (tanpa langkah manual).
      await createPickListForOrder(tx, req, id, currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'order.confirm',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: { status: 'CONFIRMED' },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  router.post('/orders/:id/reject', requireCapability('order.approve'), async (req, res) => {
    const id = parseId(req.params.id);
    const { note } = orderNoteSchema.parse(req.body ?? {});
    await db.$transaction(async (tx) => {
      const from = await claimTransition(tx, id, ['PENDING_REVIEW', 'QUOTED'], 'REJECTED');
      await recordStatus(tx, id, from, 'REJECTED', currentUser(req).id, note);
      await writeAudit(tx, req, {
        action: 'order.reject',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: { status: 'REJECTED', note },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  /**
   * Batal: stok dilepas segera. Pesanan yang sudah menahan stok hanya dapat dibatalkan
   * `order.approve`. Bila sudah ada uang masuk, wajib diputuskan: hangus (`refund.amount` 0) atau
   * dikembalikan sebagian; sisa tagihan dianggap lunas.
   */
  router.post('/orders/:id/cancel', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { note, refund } = orderCancelSchema.parse(req.body ?? {});
    const user = currentUser(req);
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      if (
        ALLOCATED_ORDER_STATUSES.includes(order.status) &&
        !hasCapability(user.role, 'order.approve')
      ) {
        throw new HttpError(403, 'FORBIDDEN', 'Anda tidak memiliki izin untuk aksi ini');
      }
      // Kunci pick list dulu (urutan kunci sama dengan scan) lalu lepas aset yang sudah dipilih.
      await lockOrderPickLists(tx, id);
      // Dibaca ulang setelah terkunci: checkout bisa terjadi di antaranya.
      const current = await tx.order.findUniqueOrThrow({
        where: { id },
        select: { status: true, cancelRequestedAt: true },
      });
      // Barang masih di luar: status dan stok tidak berubah sampai semua barang kembali.
      const awaitingReturn = CANCEL_AFTER_RETURN_STATUSES.includes(current.status);
      let from: OrderStatus = current.status;
      let released = 0;
      if (awaitingReturn) {
        const claimed = await tx.order.updateMany({
          where: { id, status: current.status, cancelRequestedAt: null },
          data: { cancelRequestedAt: new Date() },
        });
        if (claimed.count === 0) {
          throw new HttpError(
            409,
            'CANCEL_ALREADY_REQUESTED',
            'Pembatalan sudah dicatat; menunggu barang kembali',
          );
        }
      } else {
        from = await claimTransition(tx, id, CANCELLABLE_ORDER_STATUSES, 'CANCELLED', {
          holdExpiresAt: null,
        });
        released = await releaseAllocations(tx, id, new Date());
      }
      const activePicks = await tx.pickList.findMany({
        where: { orderId: id, status: { in: ['OPEN', 'VERIFIED'] } },
        select: { id: true },
      });
      for (const p of activePicks) {
        await cancelPickList(tx, p.id, user.id, 'Pesanan dibatalkan');
      }
      const money = moneyOf(await lockOrderInvoices(tx, id));
      if (money.pending > 0) {
        throw new HttpError(
          409,
          'PAYMENT_PENDING',
          'Ada pembayaran menunggu konfirmasi; konfirmasi atau tolak terlebih dahulu',
        );
      }
      if (money.paid > 0) {
        if (!hasCapability(user.role, 'finance.write')) {
          throw new HttpError(403, 'FORBIDDEN', 'Tidak berwenang memutuskan pengembalian uang');
        }
        if (!refund) {
          throw new HttpError(
            409,
            'REFUND_DECISION_REQUIRED',
            'Pesanan sudah dibayar; tentukan uang hangus atau dikembalikan sebagian',
          );
        }
      }
      await closeInvoicesForCancellation(tx, id, user.id, 'Pesanan dibatalkan');
      if (refund && refund.amount > 0) await recordOrderRefund(tx, req, id, refund, user.id);
      const to: OrderStatus = awaitingReturn ? from : 'CANCELLED';
      const label = awaitingReturn ? 'Pembatalan dicatat; menunggu barang kembali' : null;
      await recordStatus(
        tx,
        id,
        from,
        to,
        user.id,
        [label, note].filter(Boolean).join(': ') || undefined,
      );
      await writeAudit(tx, req, {
        action: awaitingReturn ? 'order.cancel_request' : 'order.cancel',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: {
          status: to,
          releasedAllocations: released,
          note,
          paid: money.paid,
          refunded: refund?.amount ?? 0,
        },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  // ---------- Perpanjangan sewa ----------

  /** Pratinjau: hari tambahan, biaya, dan kecukupan stok untuk tanggal selesai baru. */
  router.get(
    '/orders/:id/extension-preview',
    requireCapability('order.approve'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const q = orderExtensionPreviewQuerySchema.parse(req.query);
      res.json({
        data: await previewExtension(db, id, q.newEndDate, q.extraAmount, canSeePrices(req)),
      });
    },
  );

  router.get('/orders/:id/extensions', requireCapability('order.read'), async (req, res) => {
    res.json({ data: await listExtensions(db, parseId(req.params.id), canSeePrices(req)) });
  });

  /** Perpanjang sewa (Owner/Admin): stok hari tambahan dialokasikan atomik; invoice tambahan terbit. */
  router.post('/orders/:id/extend', requireCapability('order.approve'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = orderExtendSchema.parse(req.body);
    const user = currentUser(req);
    const result = await db.$transaction(async (tx) => {
      const before = await tx.order.findUnique({
        where: { id },
        select: { endDate: true, subtotal: true },
      });
      const out = await applyExtension(tx, id, input, user.id, new Date());
      await writeAudit(tx, req, {
        action: 'order.extend',
        entity: 'order',
        entityId: id,
        before: before
          ? { endDate: isoDate(before.endDate), subtotal: Number(before.subtotal) }
          : null,
        after: {
          newEndDate: input.newEndDate,
          extensionId: out.extensionId,
          invoice: out.invoiceNumber,
        },
      });
      return out;
    });
    res.json({ data: { ...(await respond(id, req)), extensionInvoice: result.invoiceNumber } });
  });

  /** Jadwalkan: PIC gudang keluar, gudang kembali, dan lapangan wajib sudah ditetapkan. */
  router.post('/orders/:id/schedule', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    await db.$transaction(async (tx) => {
      const order = await loadOrder(tx, id);
      const missing = SINGLE_PIC_ROLES.filter((r) => !order.pics.some((p) => p.role === r));
      if (missing.length > 0) {
        throw new HttpError(409, 'PIC_REQUIRED', `PIC belum lengkap: ${missing.join(', ')}`, {
          roles: [...missing],
        });
      }
      const from = await claimTransition(tx, id, ['CONFIRMED'], 'SCHEDULED');
      await recordStatus(tx, id, from, 'SCHEDULED', currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'order.schedule',
        entity: 'order',
        entityId: id,
        before: { status: from },
        after: { status: 'SCHEDULED' },
      });
    });
    res.json({ data: await respond(id, req) });
  });

  // ---------- PIC pesanan ----------

  async function picData(tx: Tx, req: Request, input: ReturnType<typeof picInputSchema.parse>) {
    const actor = currentUser(req);
    let name = input.name ?? '';
    let phone = input.phone ?? null;
    let userId: string | null = null;
    if (input.source === 'OWNER') {
      const user = await tx.user.findUnique({ where: { id: input.userId } });
      if (!user || !user.active || user.role === 'CUSTOMER') {
        throw new HttpError(400, 'PIC_USER_INVALID', 'Pengguna internal tidak valid/nonaktif');
      }
      if (
        INTERNAL_ONLY_PIC_ROLES.includes(input.role) &&
        !(WAREHOUSE_PIC_USER_ROLES as readonly string[]).includes(user.role)
      ) {
        throw new HttpError(400, 'PIC_USER_INVALID', 'Pengguna ini tidak dapat menjadi PIC gudang');
      }
      name = user.name;
      phone = user.phone;
      userId = user.id;
    }
    return {
      role: input.role,
      source: input.source,
      userId,
      name,
      phone,
      organization: input.organization ?? null,
      authorization: input.authorization ?? null,
      // Jejak persetujuan penunjukan PIC pihak ketiga.
      approvedById: input.source === 'THIRD_PARTY' ? actor.id : null,
      approvedAt: input.source === 'THIRD_PARTY' ? new Date() : null,
    };
  }

  async function editablePicOrder(tx: Tx, id: string) {
    const order = await loadOrder(tx, id);
    if (PIC_LOCKED_STATUSES.includes(order.status)) {
      throw new HttpError(409, 'ORDER_LOCKED', 'PIC tidak dapat diubah pada pesanan berstatus ini');
    }
    return order;
  }

  router.get('/orders/:id/pics', requireCapability('order.read'), async (req, res) => {
    const order = await toOrderDto(db, await loadOrder(db, parseId(req.params.id)), false);
    res.json({ data: order.pics });
  });

  router.post('/orders/:id/pics', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = picInputSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const order = await editablePicOrder(tx, id);
      if (SINGLE_PIC_ROLES.includes(input.role) && order.pics.some((p) => p.role === input.role)) {
        throw new HttpError(409, 'PIC_ROLE_TAKEN', 'Peran PIC ini sudah ditetapkan; ubah yang ada');
      }
      const pic = await tx.orderPic.create({
        data: { orderId: id, ...(await picData(tx, req, input)) },
      });
      await writeAudit(tx, req, {
        action: 'order_pic.create',
        entity: 'order',
        entityId: id,
        after: pic,
      });
    });
    res.status(201).json({ data: (await respond(id, req)).pics });
  });

  router.put('/orders/:id/pics/:picId', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const picId = parseId(req.params.picId);
    const input = picInputSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const order = await editablePicOrder(tx, id);
      const before = order.pics.find((p) => p.id === picId);
      if (!before) throw new HttpError(404, 'NOT_FOUND', 'PIC tidak ditemukan');
      if (
        SINGLE_PIC_ROLES.includes(input.role) &&
        order.pics.some((p) => p.role === input.role && p.id !== picId)
      ) {
        throw new HttpError(409, 'PIC_ROLE_TAKEN', 'Peran PIC ini sudah ditetapkan');
      }
      if (
        before.role === 'CUSTOMER_PIC' &&
        input.role !== 'CUSTOMER_PIC' &&
        order.status !== 'DRAFT' &&
        order.pics.filter((p) => p.role === 'CUSTOMER_PIC').length === 1
      ) {
        throw new HttpError(
          409,
          'PIC_REQUIRED',
          'PIC penyewa terakhir tidak boleh diubah perannya',
        );
      }
      const updated = await tx.orderPic.update({
        where: { id: picId },
        data: await picData(tx, req, input),
      });
      await writeAudit(tx, req, {
        action: 'order_pic.update',
        entity: 'order',
        entityId: id,
        before,
        after: updated,
      });
    });
    res.json({ data: (await respond(id, req)).pics });
  });

  router.delete('/orders/:id/pics/:picId', requireCapability('order.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const picId = parseId(req.params.picId);
    await db.$transaction(async (tx) => {
      const order = await editablePicOrder(tx, id);
      const before = order.pics.find((p) => p.id === picId);
      if (!before) throw new HttpError(404, 'NOT_FOUND', 'PIC tidak ditemukan');
      if (
        before.role === 'CUSTOMER_PIC' &&
        order.status !== 'DRAFT' &&
        order.pics.filter((p) => p.role === 'CUSTOMER_PIC').length === 1
      ) {
        throw new HttpError(409, 'PIC_REQUIRED', 'PIC penyewa terakhir tidak boleh dihapus');
      }
      await tx.orderPic.delete({ where: { id: picId } });
      await writeAudit(tx, req, {
        action: 'order_pic.delete',
        entity: 'order',
        entityId: id,
        before,
      });
    });
    res.json({ data: (await respond(id, req)).pics });
  });

  // ---------- Kalender stok keluar / kembali ----------

  type MovementOrder = Prisma.OrderGetPayload<{
    include: {
      customer: { select: { name: true } };
      items: { include: { product: { select: { name: true; unitLabel: true } } } };
      pics: true;
    };
  }>;

  const movementInclude = {
    customer: { select: { name: true } },
    items: { include: { product: { select: { name: true, unitLabel: true } } } },
    pics: true,
  } satisfies Prisma.OrderInclude;

  /** Aset fisik per pesanan dari konversi paket (per hari, sama untuk tanggal keluar & kembali). */
  async function unitsPerOrder(orders: MovementOrder[]) {
    const productIds = [...new Set(orders.flatMap((o) => o.items.map((i) => i.productId)))];
    const plans = await planItems(
      db,
      productIds.map((productId) => ({ productId, quantity: 1 })),
    );
    const planById = new Map(plans.map((p) => [p.productId, p]));
    return new Map(
      orders.map((o) => {
        const units = new Map<string, { productName: string; quantity: number }>();
        for (const item of o.items) {
          for (const c of planById.get(item.productId)?.components ?? []) {
            const cur = units.get(c.productId) ?? { productName: c.productName, quantity: 0 };
            cur.quantity += c.perUnit * (item.quantity + item.spareQty);
            units.set(c.productId, cur);
          }
        }
        return [o.id, [...units.values()]] as [string, { productName: string; quantity: number }[]];
      }),
    );
  }

  const totalUnits = (u: readonly { quantity: number }[]) => u.reduce((n, x) => n + x.quantity, 0);

  router.get('/calendar', requireCapability('order.read'), async (req, res) => {
    const { from, to } = orderCalendarQuerySchema.parse(req.query);
    const range = { gte: dateOnlyToDate(from), lte: dateOnlyToDate(to) };
    const orders = await db.order.findMany({
      where: {
        status: { in: MOVEMENT_STATUSES },
        OR: [{ startDate: range }, { endDate: range }],
      },
      include: movementInclude,
    });
    const units = await unitsPerOrder(orders);
    const days = new Map<string, CalendarDayDto>(
      eachDate(from, to).map((date) => [
        date,
        { date, outgoingOrders: 0, outgoingUnits: 0, returningOrders: 0, returningUnits: 0 },
      ]),
    );
    for (const o of orders) {
      const n = totalUnits(units.get(o.id) ?? []);
      const out = days.get(isoDate(o.startDate));
      if (out) {
        out.outgoingOrders += 1;
        out.outgoingUnits += n;
      }
      const back = days.get(isoDate(o.endDate));
      if (back) {
        back.returningOrders += 1;
        back.returningUnits += n;
      }
    }
    res.json({ data: [...days.values()] });
  });

  /** Pesanan aktif (bukan ditolak/batal/kedaluwarsa) yang rentang sewanya beririsan dengan [from, to]. */
  router.get('/calendar/orders', requireCapability('order.read'), async (req, res) => {
    const { from, to } = orderCalendarQuerySchema.parse(req.query);
    const orders = await db.order.findMany({
      where: {
        status: { notIn: [...CALENDAR_HIDDEN_STATUSES] },
        startDate: { lte: dateOnlyToDate(to) },
        endDate: { gte: dateOnlyToDate(from) },
      },
      select: {
        id: true,
        number: true,
        status: true,
        startDate: true,
        endDate: true,
        customerId: true,
        eventLocation: true,
        customer: { select: { name: true } },
        items: { select: { productId: true, quantity: true, spareQty: true } },
      },
      orderBy: [{ startDate: 'asc' }, { number: 'asc' }],
    });
    // Isi pesanan diuraikan ke aset fisik (paket → komponen) untuk popover kalender.
    const plans = await planItems(
      db,
      [...new Set(orders.flatMap((o) => o.items.map((i) => i.productId)))].map((productId) => ({
        productId,
        quantity: 1,
      })),
    );
    const planById = new Map(plans.map((p) => [p.productId, p]));
    const orderIds = orders.map((o) => o.id);
    const transferRows = await db.eventTransfer.findMany({
      where: {
        status: { not: 'CANCELLED' },
        OR: [{ fromOrderId: { in: orderIds } }, { toOrderId: { in: orderIds } }],
      },
      select: {
        number: true,
        status: true,
        fromOrderId: true,
        toOrderId: true,
        fromOrder: { select: { number: true } },
        toOrder: { select: { number: true } },
        lines: { select: { quantity: true, product: { select: { name: true } } } },
      },
      orderBy: { number: 'asc' },
    });
    const transfersOf = (orderId: string): CalendarTransferDto[] =>
      transferRows.flatMap((tr) => {
        const lines = tr.lines.map((l) => ({ productName: l.product.name, quantity: l.quantity }));
        const rows: CalendarTransferDto[] = [];
        if (tr.toOrderId === orderId) {
          rows.push({
            number: tr.number,
            direction: 'IN',
            orderNumber: tr.fromOrder.number,
            status: tr.status,
            lines,
          });
        }
        if (tr.fromOrderId === orderId) {
          rows.push({
            number: tr.number,
            direction: 'OUT',
            orderNumber: tr.toOrder.number,
            status: tr.status,
            lines,
          });
        }
        return rows;
      });
    const data: CalendarOrderDto[] = orders.map((o) => ({
      orderId: o.id,
      orderNumber: o.number,
      status: o.status,
      customerId: o.customerId,
      customerName: o.customer.name,
      eventLocation: o.eventLocation,
      startDate: isoDate(o.startDate),
      endDate: isoDate(o.endDate),
      ...orderContents(o.items, planById),
      transfers: transfersOf(o.id),
    }));
    res.json({ data });
  });

  router.get('/calendar/day', requireCapability('order.read'), async (req, res) => {
    const { date } = calendarDayQuerySchema.parse(req.query);
    const day = dateOnlyToDate(date);
    const [outgoing, returning] = await Promise.all([
      db.order.findMany({
        where: { status: { in: MOVEMENT_STATUSES }, startDate: day },
        include: movementInclude,
        orderBy: { number: 'asc' },
      }),
      db.order.findMany({
        where: { status: { in: MOVEMENT_STATUSES }, endDate: day },
        include: movementInclude,
        orderBy: { number: 'asc' },
      }),
    ]);
    const units = await unitsPerOrder([...outgoing, ...returning]);
    const toMovement = (o: MovementOrder): CalendarMovementDto => ({
      orderId: o.id,
      orderNumber: o.number,
      status: o.status,
      customerName: o.customer.name,
      eventLocation: o.eventLocation,
      startDate: isoDate(o.startDate),
      endDate: isoDate(o.endDate),
      items: o.items.map((i) => ({
        productName: i.product.name,
        unitLabel: i.product.unitLabel,
        quantity: i.quantity,
      })),
      units: units.get(o.id) ?? [],
      pics: o.pics.map((p) => ({ role: p.role, name: p.name, phone: p.phone, source: p.source })),
    });
    const data: CalendarDayDetailDto = {
      date,
      outgoing: outgoing.map(toMovement),
      returning: returning.map(toMovement),
    };
    res.json({ data });
  });

  return router;
}
