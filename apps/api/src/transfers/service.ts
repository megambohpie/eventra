import type { Prisma, PrismaClient } from '@prisma/client';
import {
  CM2_PER_M2,
  TRANSFER_ORDER_STATUSES,
  unitAreaCm2,
  type OrderTransferFlagsDto,
  type TransferDto,
  type TransferOrderRef,
  type TransferPlanOptionDto,
} from '@eventra/shared';
import { HttpError } from '../errors';
import { lockPickList, userNames } from '../warehouse/service';

export type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;

const orderRefSelect = {
  id: true,
  number: true,
  eventLocation: true,
  startDate: true,
  endDate: true,
  customer: { select: { name: true } },
} satisfies Prisma.OrderSelect;

export const transferInclude = {
  fromOrder: { select: orderRefSelect },
  toOrder: { select: orderRefSelect },
  lines: { include: { product: { select: { name: true, unitLabel: true, stockMode: true } } } },
  items: {
    orderBy: { createdAt: 'asc' },
    include: {
      product: { select: { name: true, areaPoolId: true, widthCm: true, heightCm: true } },
      asset: { select: { code: true } },
      source: { select: { photos: { select: { id: true }, orderBy: { createdAt: 'asc' } } } },
    },
  },
} satisfies Prisma.EventTransferInclude;

export type TransferRow = Prisma.EventTransferGetPayload<{ include: typeof transferInclude }>;

const day = (d: Date) => d.toISOString().slice(0, 10);

function toOrderRef(o: TransferRow['fromOrder']): TransferOrderRef {
  return {
    id: o.id,
    number: o.number,
    customerName: o.customer.name,
    eventLocation: o.eventLocation,
    startDate: day(o.startDate),
    endDate: day(o.endDate),
  };
}

/**
 * Jumlah yang sudah diserahkan untuk satu baris rencana, dalam satuan baris: unit (aset QR), m² (kelompok
 * per meter; anggota kabinet dihitung luasnya), atau jumlah hitung (stok tidak terbatas).
 */
export function handedOf(
  line: { productId: string; product: { stockMode: string } },
  items: TransferRow['items'],
): number {
  if (line.product.stockMode === 'UNLIMITED') {
    return items.filter((i) => i.productId === line.productId).reduce((n, i) => n + i.quantity, 0);
  }
  if (line.product.stockMode === 'AREA_POOL') {
    const cm2 = items
      .filter((i) => i.product.areaPoolId === line.productId)
      .reduce((n, i) => n + (unitAreaCm2(i.product) ?? 0), 0);
    return cm2 / CM2_PER_M2;
  }
  return items.filter((i) => i.productId === line.productId).length;
}

export async function toTransferDtos(db: Db, rows: TransferRow[]): Promise<TransferDto[]> {
  const names = await userNames(
    db,
    rows.flatMap((r) => [r.createdBy, r.checkedBy, r.receivedBy]),
  );
  const name = (id: string | null) => (id ? (names.get(id) ?? null) : null);
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    status: r.status,
    from: toOrderRef(r.fromOrder),
    to: toOrderRef(r.toOrder),
    note: r.note,
    lines: r.lines.map((l) => ({
      productId: l.productId,
      productName: l.product.name,
      quantity: l.quantity,
      unitLabel: l.product.unitLabel,
      countable: l.product.stockMode === 'UNLIMITED',
      handed: handedOf(l, r.items),
    })),
    items: r.items.map((i) => ({
      id: i.id,
      productId: i.productId,
      productName: i.product.name,
      assetId: i.assetId,
      assetCode: i.asset?.code ?? null,
      quantity: i.quantity,
      conditionOut: i.conditionOut,
      conditionIn: i.conditionIn,
      damagedFromOrigin: i.damagedFromOrigin,
      photoIds: i.source?.photos.map((p) => p.id) ?? [],
      receivedAt: i.receivedAt?.toISOString() ?? null,
    })),
    checkedAt: r.checkedAt?.toISOString() ?? null,
    checkedByName: name(r.checkedBy),
    receivedAt: r.receivedAt?.toISOString() ?? null,
    receivedByName: name(r.receivedBy),
    cancelledAt: r.cancelledAt?.toISOString() ?? null,
    cancelReason: r.cancelReason,
    createdAt: r.createdAt.toISOString(),
    createdByName: name(r.createdBy),
  }));
}

export async function loadTransfer(db: Db, id: string): Promise<TransferRow> {
  const row = await db.eventTransfer.findUnique({ where: { id }, include: transferInclude });
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
  return row;
}

export async function nextTransferNumber(tx: Tx, date = new Date()): Promise<string> {
  const rows = await tx.$queryRaw<
    { n: bigint }[]
  >`SELECT nextval('event_transfer_number_seq') AS n`;
  return `TRF-${date.getUTCFullYear()}-${String(rows[0]?.n ?? 0).padStart(6, '0')}`;
}

/** Status pick list yang masih berjalan (belum kembali/batal). */
const LIVE_PICK_STATUSES = ['OPEN', 'VERIFIED', 'DISPATCHED'] as const;

export interface PlanLine {
  productId: string;
  quantity: number;
}

/**
 * Validasi rencana transfer dan kunci kedua pick list (urutan id, bebas deadlock). Aturan:
 * pesanan berbeda dan berstatus berjalan; asal selesai sebelum tujuan mulai (tidak tumpang tindih);
 * tiap produk ada pada pick list asal dan tujuan; jumlah (digabung transfer aktif lain) tidak melebihi
 * kebutuhan masing-masing pick list. `excludeTransferId` = transfer yang sedang diubah.
 */
export async function validatePlan(
  tx: Tx,
  input: { fromOrderId: string; toOrderId: string; lines: PlanLine[] },
  excludeTransferId?: string,
): Promise<{ fromPickListId: string; toPickListId: string }> {
  if (input.fromOrderId === input.toOrderId) {
    throw new HttpError(400, 'TRANSFER_SAME_ORDER', 'Pesanan asal dan tujuan harus berbeda');
  }
  const orders = await tx.order.findMany({
    where: { id: { in: [input.fromOrderId, input.toOrderId] } },
    select: { id: true, number: true, status: true, startDate: true, endDate: true },
  });
  const from = orders.find((o) => o.id === input.fromOrderId);
  const to = orders.find((o) => o.id === input.toOrderId);
  if (!from || !to) throw new HttpError(400, 'INVALID_REFERENCE', 'Pesanan tidak ditemukan');
  for (const o of [from, to]) {
    if (!(TRANSFER_ORDER_STATUSES as readonly string[]).includes(o.status)) {
      throw new HttpError(
        409,
        'TRANSFER_ORDER_STATE',
        `Pesanan ${o.number} tidak berstatus dikonfirmasi/berjalan`,
      );
    }
  }
  if (from.endDate.getTime() >= to.startDate.getTime()) {
    throw new HttpError(
      409,
      'TRANSFER_SCHEDULE_OVERLAP',
      'Sewa pesanan asal harus berakhir sebelum sewa pesanan tujuan mulai',
    );
  }

  const picks = await tx.pickList.findMany({
    where: {
      orderId: { in: [from.id, to.id] },
      status: { in: [...LIVE_PICK_STATUSES] },
    },
    include: { lines: true },
    orderBy: { id: 'asc' },
  });
  const fromPick = picks.find((p) => p.orderId === from.id);
  const toPick = picks.find((p) => p.orderId === to.id);
  if (!fromPick || !toPick) {
    throw new HttpError(
      409,
      'TRANSFER_PICK_LIST_MISSING',
      'Kedua pesanan harus sudah punya pick list yang berjalan',
    );
  }
  for (const p of picks) await lockPickList(tx, p.id);

  const others = await tx.eventTransferLine.findMany({
    where: {
      transfer: {
        status: { not: 'CANCELLED' },
        ...(excludeTransferId ? { id: { not: excludeTransferId } } : {}),
        OR: [{ fromOrderId: from.id }, { toOrderId: to.id }],
      },
    },
    select: {
      productId: true,
      quantity: true,
      transfer: { select: { fromOrderId: true, toOrderId: true } },
    },
  });
  const sum = (side: 'from' | 'to', productId: string) =>
    others
      .filter(
        (o) =>
          o.productId === productId &&
          (side === 'from' ? o.transfer.fromOrderId === from.id : o.transfer.toOrderId === to.id),
      )
      .reduce((n, o) => n + o.quantity, 0);

  for (const line of input.lines) {
    const fromLine = fromPick.lines.find((l) => l.productId === line.productId);
    const toLine = toPick.lines.find((l) => l.productId === line.productId);
    if (!fromLine || !toLine) {
      throw new HttpError(
        409,
        'TRANSFER_PRODUCT_NOT_IN_ORDERS',
        'Produk harus dibutuhkan oleh pesanan asal dan pesanan tujuan',
        { lines: [line.productId] },
      );
    }
    if (line.quantity + sum('from', line.productId) > fromLine.quantity) {
      throw new HttpError(
        409,
        'TRANSFER_EXCEEDS_ORIGIN',
        'Jumlah melebihi yang dipakai pesanan asal',
        { lines: [line.productId] },
      );
    }
    if (line.quantity + sum('to', line.productId) > toLine.quantity) {
      throw new HttpError(
        409,
        'TRANSFER_EXCEEDS_TARGET',
        'Jumlah melebihi kebutuhan pesanan tujuan',
        { lines: [line.productId] },
      );
    }
  }
  return { fromPickListId: fromPick.id, toPickListId: toPick.id };
}

/**
 * Pesanan asal wajib menyelesaikan cek transfer lebih dulu sebelum mengembalikan barang ke gudang
 * (PRD: sebelum A melanjutkan atau mengembalikan, barang dicek dulu).
 */
export async function assertNoPendingTransferOut(tx: Tx, orderId: string): Promise<void> {
  const pending = await tx.eventTransfer.findMany({
    where: { fromOrderId: orderId, status: 'PLANNED' },
    select: { number: true },
  });
  if (pending.length > 0) {
    throw new HttpError(
      409,
      'TRANSFER_CHECK_PENDING',
      `Selesaikan cek transfer ${pending.map((p) => p.number).join(', ')} sebelum pengembalian`,
      { items: pending.map((p) => p.number) },
    );
  }
}

/** Jumlah barang hitungan (stok tidak terbatas) yang sudah diserahkan ke event lain per produk. */
export async function transferredOutQty(tx: Tx, orderId: string): Promise<Map<string, number>> {
  const rows = await tx.eventTransferItem.groupBy({
    by: ['productId'],
    where: {
      assetId: null,
      transfer: { fromOrderId: orderId, status: { in: ['IN_TRANSIT', 'RECEIVED'] } },
    },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId, r._sum.quantity ?? 0]));
}

/**
 * Barang yang masih dalam perjalanan ke pesanan tujuan (cek di asal selesai, belum diterima), per produk baris
 * pick list: unit (aset QR), cm² (kelompok per meter), atau jumlah hitung. Barang yang sudah rusak dari asal
 * tidak dihitung (tujuan disusuli pengganti dari gudang).
 */
export async function incomingFor(tx: Tx, orderId: string): Promise<Map<string, number>> {
  const items = await tx.eventTransferItem.findMany({
    where: { transfer: { toOrderId: orderId, status: { in: ['IN_TRANSIT', 'RECEIVED'] } } },
    include: { product: { select: { areaPoolId: true, widthCm: true, heightCm: true } } },
  });
  const sum = new Map<string, number>();
  const add = (key: string, n: number) => sum.set(key, (sum.get(key) ?? 0) + n);
  for (const i of items) {
    // Yang sudah diterima tidak lagi "datang": aset QR sudah jadi item pick list, barang hitungan sudah
    // masuk jumlah dikemas tujuan.
    if (i.receivedAt || i.damagedFromOrigin) continue;
    if (i.assetId === null) {
      add(i.productId, i.quantity);
      continue;
    }
    if (i.product.areaPoolId) add(i.product.areaPoolId, unitAreaCm2(i.product) ?? 0);
    else add(i.productId, 1);
  }
  return sum;
}

/** Barang hitungan yang sudah diterima dari event lain per produk (tambahan atas jumlah dikemas gudang). */
export async function receivedInQty(tx: Tx, orderId: string): Promise<Map<string, number>> {
  const rows = await tx.eventTransferItem.groupBy({
    by: ['productId'],
    where: {
      assetId: null,
      receivedAt: { not: null },
      transfer: { toOrderId: orderId, status: { in: ['IN_TRANSIT', 'RECEIVED'] } },
    },
    _sum: { quantity: true },
  });
  return new Map(rows.map((r) => [r.productId, r._sum.quantity ?? 0]));
}

const day2 = (d: Date) => d.toISOString().slice(0, 10);

/** Pesanan yang boleh menjadi asal/tujuan: berjalan dan sudah punya pick list yang berjalan. */
export async function eligibleOrders(db: Db): Promise<TransferOrderRef[]> {
  const orders = await db.order.findMany({
    where: {
      status: { in: [...TRANSFER_ORDER_STATUSES] },
      pickLists: { some: { status: { in: [...LIVE_PICK_STATUSES] } } },
    },
    select: orderRefSelect,
    orderBy: [{ startDate: 'asc' }, { number: 'asc' }],
    take: 300,
  });
  return orders.map((o) => ({
    id: o.id,
    number: o.number,
    customerName: o.customer.name,
    eventLocation: o.eventLocation,
    startDate: day2(o.startDate),
    endDate: day2(o.endDate),
  }));
}

/** Produk yang dibutuhkan pesanan asal dan tujuan beserta sisa jumlah yang masih dapat dipindah. */
export async function planOptions(
  db: Db,
  input: { fromOrderId: string; toOrderId: string; excludeTransferId?: string },
): Promise<TransferPlanOptionDto[]> {
  const picks = await db.pickList.findMany({
    where: {
      orderId: { in: [input.fromOrderId, input.toOrderId] },
      status: { in: [...LIVE_PICK_STATUSES] },
    },
    include: { lines: { include: { product: { select: { name: true, unitLabel: true } } } } },
  });
  const fromPick = picks.find((p) => p.orderId === input.fromOrderId);
  const toPick = picks.find((p) => p.orderId === input.toOrderId);
  if (!fromPick || !toPick) return [];
  const used = await db.eventTransferLine.findMany({
    where: {
      transfer: {
        status: { not: 'CANCELLED' },
        ...(input.excludeTransferId ? { id: { not: input.excludeTransferId } } : {}),
        OR: [{ fromOrderId: input.fromOrderId }, { toOrderId: input.toOrderId }],
      },
    },
    select: {
      productId: true,
      quantity: true,
      transfer: { select: { fromOrderId: true, toOrderId: true } },
    },
  });
  const sum = (side: 'from' | 'to', productId: string) =>
    used
      .filter(
        (u) =>
          u.productId === productId &&
          (side === 'from'
            ? u.transfer.fromOrderId === input.fromOrderId
            : u.transfer.toOrderId === input.toOrderId),
      )
      .reduce((n, u) => n + u.quantity, 0);
  const options: TransferPlanOptionDto[] = [];
  for (const fl of fromPick.lines) {
    const tl = toPick.lines.find((l) => l.productId === fl.productId);
    if (!tl) continue;
    const max = Math.min(
      fl.quantity - sum('from', fl.productId),
      tl.quantity - sum('to', fl.productId),
    );
    if (max <= 0) continue;
    options.push({
      productId: fl.productId,
      productName: fl.product.name,
      unitLabel: fl.product.unitLabel,
      maxQuantity: max,
      fromQuantity: fl.quantity,
      toQuantity: tl.quantity,
    });
  }
  return options.sort((a, b) => a.productName.localeCompare(b.productName));
}

/** Penanda transfer aktif (bukan batal) per pesanan untuk daftar pesanan/pick list; hanya yang punya transfer. */
export async function transferFlagsFor(
  db: Db,
  orderIds: string[],
): Promise<Map<string, OrderTransferFlagsDto>> {
  const flags = new Map<string, OrderTransferFlagsDto>();
  if (orderIds.length === 0) return flags;
  const rows = await db.eventTransfer.findMany({
    where: {
      status: { not: 'CANCELLED' },
      OR: [{ fromOrderId: { in: orderIds } }, { toOrderId: { in: orderIds } }],
    },
    select: {
      status: true,
      fromOrderId: true,
      toOrderId: true,
      lines: { select: { quantity: true } },
    },
  });
  const flag = (id: string) => {
    let f = flags.get(id);
    if (!f) {
      f = { incoming: 0, outgoing: 0, pending: false };
      flags.set(id, f);
    }
    return f;
  };
  const wanted = new Set(orderIds);
  for (const tr of rows) {
    const qty = tr.lines.reduce((n, l) => n + l.quantity, 0);
    if (wanted.has(tr.toOrderId)) {
      const f = flag(tr.toOrderId);
      f.incoming += qty;
      if (tr.status !== 'RECEIVED') f.pending = true;
    }
    if (wanted.has(tr.fromOrderId)) flag(tr.fromOrderId).outgoing += qty;
  }
  return flags;
}
