import { z } from 'zod';
import { phoneSchema } from './master';
import type { BadgeVariant } from './status';
import type { TransferStatus } from './transfers';
import type { PickPrepStage } from './warehouse';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

const dateOnly = z.iso.date();

// ---------- Status pesanan (TECHNICAL_SPEC §5) ----------

export const ORDER_STATUSES = [
  'DRAFT',
  'PENDING_REVIEW',
  'QUOTED',
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'ISSUE',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Transisi yang valid; setiap perubahan divalidasi backend dan dicatat sebagai event. */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  DRAFT: ['PENDING_REVIEW', 'CONFIRMED', 'CANCELLED'],
  PENDING_REVIEW: ['QUOTED', 'CONFIRMED', 'REJECTED', 'CANCELLED'],
  QUOTED: ['AWAITING_PAYMENT', 'CONFIRMED', 'REJECTED', 'CANCELLED', 'QUOTED'],
  AWAITING_PAYMENT: ['CONFIRMED', 'EXPIRED', 'CANCELLED'],
  CONFIRMED: ['SCHEDULED', 'IN_PROGRESS', 'CANCELLED'],
  SCHEDULED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'ISSUE'],
  ISSUE: ['IN_PROGRESS', 'COMPLETED'],
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export const canTransitionOrder = (from: OrderStatus, to: OrderStatus): boolean =>
  ORDER_TRANSITIONS[from].includes(to);

/** Status yang masih boleh dibatalkan sebelum barang keluar gudang. */
export const CANCELLABLE_ORDER_STATUSES: readonly OrderStatus[] = [
  'DRAFT',
  'PENDING_REVIEW',
  'QUOTED',
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'SCHEDULED',
];

/**
 * Barang sudah keluar gudang: pembatalan hanya dicatat. Pesanan menjadi CANCELLED dan stok kembali
 * setelah semua barang diterima gudang.
 */
export const CANCEL_AFTER_RETURN_STATUSES: readonly OrderStatus[] = ['IN_PROGRESS', 'ISSUE'];

/** Status yang mengubah stok: pembatalan di sini memerlukan `order.approve`. */
export const ALLOCATED_ORDER_STATUSES: readonly OrderStatus[] = [
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'ISSUE',
];

export const ORDER_STATUS_BADGE: Record<OrderStatus, BadgeVariant> = {
  DRAFT: 'neutral',
  PENDING_REVIEW: 'warning',
  QUOTED: 'info',
  AWAITING_PAYMENT: 'warning',
  CONFIRMED: 'success',
  SCHEDULED: 'success',
  IN_PROGRESS: 'primary',
  COMPLETED: 'neutral',
  REJECTED: 'error',
  CANCELLED: 'error',
  EXPIRED: 'neutral',
  ISSUE: 'error',
};

// ---------- Tanggal sewa ----------

/** Batas rentang sewa agar jumlah baris alokasi per pesanan terbatas. */
export const MAX_RENTAL_DAYS = 120;
const DAY_MS = 86_400_000;

const toUtc = (value: string): number => Date.parse(`${value}T00:00:00.000Z`);

/** Jumlah hari sewa, tanggal mulai dan selesai sama-sama dihitung (PRD §ketersediaan). */
export const rentalDays = (start: string, end: string): number =>
  Math.round((toUtc(end) - toUtc(start)) / DAY_MS) + 1;

/** Daftar tanggal `YYYY-MM-DD` dari `start` hingga `end` inklusif. */
export function eachDate(start: string, end: string): string[] {
  const out: string[] = [];
  for (let t = toUtc(start); t <= toUtc(end); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const dateRange = <T extends { startDate: string; endDate: string }>(r: T): boolean =>
  rentalDays(r.startDate, r.endDate) >= 1 && rentalDays(r.startDate, r.endDate) <= MAX_RENTAL_DAYS;
const dateRangeMessage = {
  path: ['endDate'],
  message: `Tanggal selesai harus sama/setelah tanggal mulai dan maksimal ${MAX_RENTAL_DAYS} hari`,
};

// ---------- Paket / konversi ----------

export const bundleComponentSchema = z.object({
  componentProductId: z.uuid(),
  quantity: z.number().int().min(1).max(1000),
});
export const bundleInputSchema = z
  .object({ components: z.array(bundleComponentSchema).max(20) })
  .refine(
    (b) => new Set(b.components.map((c) => c.componentProductId)).size === b.components.length,
    { path: ['components'], message: 'Komponen duplikat' },
  );
export type BundleInput = z.input<typeof bundleInputSchema>;

export interface BundleComponentDto {
  componentProductId: string;
  componentName: string;
  /** Jumlah aset fisik per 1 satuan sewa. */
  quantity: number;
}
export interface ProductBundleDto {
  productId: string;
  productName: string;
  unitLabel: string;
  components: BundleComponentDto[];
}

// ---------- Ketersediaan ----------

export const requestItemSchema = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(1).max(100_000),
});

export const availabilityCheckSchema = z
  .object({
    startDate: dateOnly,
    endDate: dateOnly,
    items: z.array(requestItemSchema).min(1).max(50),
    /** Abaikan alokasi pesanan ini (mis. saat memeriksa ulang pesanan sendiri). */
    excludeOrderId: z.uuid().optional(),
    /**
     * Hitung tiap item sendiri-sendiri (tidak saling mengurangi stok). Dipakai daftar stok live POS,
     * yang menanyakan banyak produk sekaligus padahal bukan satu pesanan.
     */
    independent: z.boolean().optional(),
  })
  .refine(dateRange, dateRangeMessage);
export type AvailabilityCheckInput = z.input<typeof availabilityCheckSchema>;

export const availabilityCalendarQuerySchema = z
  .object({
    from: dateOnly,
    to: dateOnly,
    productId: z.uuid().optional(),
  })
  .refine((r) => rentalDays(r.from, r.to) >= 1 && rentalDays(r.from, r.to) <= 62, {
    path: ['to'],
    message: 'Rentang kalender maksimal 62 hari',
  });
export type AvailabilityCalendarQuery = z.input<typeof availabilityCalendarQuerySchema>;

export interface ComponentAvailabilityDto {
  productId: string;
  productName: string;
  /** Aset fisik yang dibutuhkan per baris ini. */
  required: number;
  /** Sisa terkecil sepanjang rentang sewa. */
  minRemaining: number;
  total: number;
  /** Stok tidak terbatas: tidak pernah membatasi pesanan (total/minRemaining = 0 tidak bermakna). */
  unlimited: boolean;
}

/** Batas kuantitas item pesanan (sama dengan skema); dipakai sebagai maksimum barang stok tak terbatas. */
export const MAX_ITEM_QUANTITY = 100_000;

export interface ItemAvailabilityDto {
  productId: string;
  productName: string;
  requested: number;
  /** Kuantitas satuan sewa maksimum yang masih dapat dipenuhi pada seluruh tanggal. */
  maxQuantity: number;
  available: boolean;
  components: ComponentAvailabilityDto[];
}

export interface AvailabilityResultDto {
  startDate: string;
  endDate: string;
  ok: boolean;
  items: ItemAvailabilityDto[];
}

export interface AvailabilityDayDto {
  date: string;
  productId: string;
  productName: string;
  total: number;
  confirmed: number;
  held: number;
  remaining: number;
}

// ---------- Pesanan ----------

export const ORDER_PRICING_MODES = ['LINE', 'LUMP'] as const;
export type OrderPricingMode = (typeof ORDER_PRICING_MODES)[number];

/** Batas nominal harga (rupiah) agar aman sebagai angka JS dan BIGINT. */
export const MAX_ORDER_PRICE = 999_999_999_999;

export const orderItemInputSchema = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(1).max(100_000),
  /** Cadangan: unit tambahan tanpa harga untuk kerusakan mendadak; ikut mengunci stok dan dikirim. */
  spareQty: z.number().int().min(0).max(100_000).default(0),
  /** Harga final per unit per hari hasil negosiasi; kosong = harga default produk. Diabaikan pada borongan. */
  unitPrice: z.number().int().min(0).max(MAX_ORDER_PRICE).nullish(),
});

export const orderInputSchema = z
  .object({
    customerId: z.uuid(),
    startDate: dateOnly,
    endDate: dateOnly,
    eventLocation: z.string().trim().min(1).max(300),
    /** Alamat lengkap lokasi acara. */
    eventAddress: optionalText(1000),
    /** Titik peta (WGS84, sama dengan koordinat Google Maps); keduanya terisi atau kosong. */
    eventLat: z.number().min(-90).max(90).nullish(),
    eventLng: z.number().min(-180).max(180).nullish(),
    note: optionalText(1000),
    /** LINE = harga per baris (default); LUMP = borongan, satu total untuk seluruh pesanan. */
    pricingMode: z.enum(ORDER_PRICING_MODES).default('LINE'),
    /** Total borongan seluruh sewa (tidak dikali hari); wajib bila LUMP, harus kosong bila LINE. */
    lumpTotal: z.number().int().min(0).max(MAX_ORDER_PRICE).nullish(),
    /** Nominal deposit hasil negosiasi (seluruh pesanan, tidak dikali hari); kosong = deposit default per unit. */
    depositOverride: z.number().int().min(0).max(MAX_ORDER_PRICE).nullish(),
    items: z.array(orderItemInputSchema).min(1).max(50),
  })
  .refine(dateRange, dateRangeMessage)
  .refine((o) => (o.pricingMode === 'LUMP') === (o.lumpTotal != null), {
    path: ['lumpTotal'],
    message: 'Total borongan wajib diisi pada harga borongan dan kosong pada harga per baris',
  })
  .refine((o) => (o.eventLat == null) === (o.eventLng == null), {
    path: ['eventLat'],
    message: 'Latitude dan longitude harus diisi bersamaan',
  })
  .refine((o) => new Set(o.items.map((i) => i.productId)).size === o.items.length, {
    path: ['items'],
    message: 'Produk duplikat pada item pesanan',
  });
export type OrderInput = z.input<typeof orderInputSchema>;

/**
 * Kelompok daftar pesanan: TO_PREPARE = disetujui tapi belum selesai disiapkan; READY = siap, belum
 * keluar gudang; UNAPPROVED = belum disetujui; OUT = barang di luar; DONE = selesai/gugur.
 */
export const ORDER_LIST_TABS = ['TO_PREPARE', 'READY', 'UNAPPROVED', 'OUT', 'DONE'] as const;
export type OrderListTab = (typeof ORDER_LIST_TABS)[number];
export type OrderListTabCounts = Record<OrderListTab, number>;

export const orderListQuerySchema = z.object({
  /** Kelompok; sekaligus menentukan urutan (tanggal terdekat di atas, kecuali DONE). */
  tab: z.enum(ORDER_LIST_TABS).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(ORDER_STATUSES).optional(),
  customerId: z.uuid().optional(),
  /** Pesanan yang rentang sewanya beririsan dengan [from, to]. */
  from: dateOnly.optional(),
  to: dateOnly.optional(),
});
export type OrderListQuery = z.input<typeof orderListQuerySchema>;

export const quoteInputSchema = z.object({ note: optionalText(500) });
export type QuoteInput = z.input<typeof quoteInputSchema>;

export const MIN_HOLD_MINUTES = 5;
export const MAX_HOLD_MINUTES = 1440;
export const DEFAULT_HOLD_MINUTES = 60;
export const holdInputSchema = z.object({
  holdMinutes: z.number().int().min(MIN_HOLD_MINUTES).max(MAX_HOLD_MINUTES).optional(),
});
export type HoldInput = z.input<typeof holdInputSchema>;

export const orderNoteSchema = z.object({ note: optionalText(500) });
export type OrderNoteInput = z.input<typeof orderNoteSchema>;

export interface OrderItemComponentDto {
  productId: string;
  productName: string;
  /** Aset fisik per 1 satuan sewa. */
  perUnit: number;
  /** Total aset fisik untuk baris ini (per hari). */
  required: number;
}

export interface OrderItemDto {
  id: string;
  productId: string;
  productName: string;
  unitLabel: string;
  quantity: number;
  /** Cadangan tanpa harga (di luar `quantity`). */
  spareQty: number;
  /** Harga final per unit per hari (0 pada borongan). 0 dan `pricesHidden` bila pengguna tak berhak melihat harga. */
  unitPrice: number;
  /** Harga default produk saat pesanan dibuat; pembanding negosiasi saja. */
  listPrice: number;
  unitDeposit: number;
  lineTotal: number;
  lineDeposit: number;
  components: OrderItemComponentDto[];
}

export interface QuoteDto {
  id: string;
  version: number;
  subtotal: number;
  depositTotal: number;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface OrderStatusEventDto {
  id: string;
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  note: string | null;
  actor: string | null;
  createdAt: string;
}

export interface OrderSummaryDto {
  id: string;
  number: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerPhone: string | null;
  startDate: string;
  endDate: string;
  days: number;
  eventLocation: string;
  subtotal: number;
  depositTotal: number;
  pricingMode: OrderPricingMode;
  /** Total borongan; null pada harga per baris. */
  lumpTotal: number | null;
  /** Deposit hasil negosiasi; null = deposit default per unit. */
  depositOverride: number | null;
  /** Waktu pesanan batal otomatis karena barang tidak keluar sampai batas; deposit hangus. null = bukan no-show. */
  noShowAt: string | null;
  /** Terisi bila batal diminta saat barang di luar dan barang belum semuanya kembali. */
  cancelRequestedAt: string | null;
  /** True bila pengguna tidak punya `order.price.read`: semua nominal harga dikosongkan (0). */
  pricesHidden: boolean;
  holdExpiresAt: string | null;
  createdAt: string;
  /** Hanya terisi pada daftar pesanan; null bila tidak ada transfer aktif. */
  transfer?: OrderTransferFlagsDto | null;
  /** Hanya terisi pada daftar pesanan; null bila tidak sedang dalam tahap persiapan gudang. */
  prepStage?: PickPrepStage | null;
}

export interface OrderDto extends OrderSummaryDto {
  /** Total sewa menurut harga default produk (Σ harga default × qty × hari); pembanding negosiasi. */
  listSubtotal: number;
  eventAddress: string | null;
  eventLat: number | null;
  eventLng: number | null;
  note: string | null;
  confirmedAt: string | null;
  items: OrderItemDto[];
  pics: OrderPicDto[];
  quotes: QuoteDto[];
  history: OrderStatusEventDto[];
}

// ---------- PIC pesanan ----------

export const PIC_ROLES = ['CUSTOMER_PIC', 'WAREHOUSE_OUT', 'WAREHOUSE_IN', 'FIELD'] as const;
export type PicRole = (typeof PIC_ROLES)[number];

/** Asal PIC (PRD): pemilik/internal, penyewa, atau pihak ketiga tepercaya. */
export const PIC_SOURCES = ['OWNER', 'CUSTOMER', 'THIRD_PARTY'] as const;
export type PicSource = (typeof PIC_SOURCES)[number];

/** Peran yang wajib dipegang pengguna internal. */
export const INTERNAL_ONLY_PIC_ROLES: readonly PicRole[] = ['WAREHOUSE_OUT', 'WAREHOUSE_IN'];
/** Peran pengguna internal yang boleh menjadi PIC gudang. */
export const WAREHOUSE_PIC_USER_ROLES = ['WAREHOUSE', 'OPS_COORDINATOR', 'ADMIN'] as const;
/** Peran selain PIC penyewa hanya boleh satu per pesanan. */
export const SINGLE_PIC_ROLES: readonly PicRole[] = ['WAREHOUSE_OUT', 'WAREHOUSE_IN', 'FIELD'];

export const picInputSchema = z
  .object({
    role: z.enum(PIC_ROLES),
    source: z.enum(PIC_SOURCES),
    /** Pengguna internal; bila ada, nama/telepon diambil dari akun. */
    userId: z.uuid().optional(),
    name: optionalText(160),
    phone: phoneSchema,
    organization: optionalText(160),
    /** Bukti/otorisasi persetujuan gudang untuk PIC pihak ketiga. */
    authorization: optionalText(500),
  })
  .superRefine((p, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (p.source === 'OWNER') {
      if (!p.userId) issue('userId', 'PIC pemilik harus berupa pengguna internal');
    } else {
      if (p.userId) issue('userId', 'Pengguna internal hanya untuk sumber Pemilik');
      if (!p.name) issue('name', 'Nama wajib diisi');
      if (!p.phone) issue('phone', 'Nomor telepon wajib diisi');
    }
    if (p.source === 'THIRD_PARTY') {
      if (!p.organization) issue('organization', 'Organisasi/relasi wajib diisi');
      if (!p.authorization) issue('authorization', 'Bukti/otorisasi persetujuan wajib diisi');
    }
    if (INTERNAL_ONLY_PIC_ROLES.includes(p.role) && p.source !== 'OWNER') {
      issue('source', 'PIC gudang harus pengguna internal');
    }
  });
export type PicInput = z.input<typeof picInputSchema>;

export interface OrderPicDto {
  id: string;
  role: PicRole;
  source: PicSource;
  userId: string | null;
  name: string;
  phone: string | null;
  organization: string | null;
  authorization: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
}

// ---------- Kalender stok keluar/kembali ----------

export const orderCalendarQuerySchema = availabilityCalendarQuerySchema;
export const calendarDayQuerySchema = z.object({ date: dateOnly });

export interface CalendarDayDto {
  date: string;
  outgoingOrders: number;
  outgoingUnits: number;
  returningOrders: number;
  returningUnits: number;
}

export interface CalendarMovementDto {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  customerName: string;
  eventLocation: string;
  startDate: string;
  endDate: string;
  items: { productName: string; unitLabel: string; quantity: number }[];
  /** Aset fisik per produk pemenuhan pada tanggal tersebut. */
  units: { productName: string; quantity: number }[];
  pics: Pick<OrderPicDto, 'role' | 'name' | 'phone' | 'source'>[];
}

/** Status yang tidak lagi menempati kalender (pesanan gugur). */
export const CALENDAR_HIDDEN_STATUSES: readonly OrderStatus[] = [
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
];

/** Satu pesanan pada kalender depan; ditampilkan sebagai blok sepanjang rentang sewa. */
/** Isi pesanan untuk popover kalender: aset berQR, stok tak terbatas (hitung jumlah), atau luas (m²). */
export interface CalendarOrderLineDto {
  productName: string;
  quantity: number;
  kind: 'ASSET' | 'BULK' | 'AREA';
}

/** Ringkasan transfer aktif pesanan untuk penanda di daftar (barang masuk/keluar dari/ke event lain). */
export interface OrderTransferFlagsDto {
  /** Jumlah barang yang datang lewat transfer dari event lain. */
  incoming: number;
  /** Jumlah barang yang diserahkan ke event lain. */
  outgoing: number;
  /** True bila ada barang masuk yang belum diterima di lokasi. */
  pending: boolean;
}

/** Transfer antar-event yang melibatkan pesanan di kalender (selain yang dibatalkan). */
export interface CalendarTransferDto {
  number: string;
  /** IN = pesanan ini menerima barang dari event lain; OUT = menyerahkan barang ke event lain. */
  direction: 'IN' | 'OUT';
  /** Nomor pesanan di seberang (asal bila IN, tujuan bila OUT). */
  orderNumber: string;
  status: TransferStatus;
  lines: { productName: string; quantity: number }[];
}

export interface CalendarOrderDto {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  /** Dipakai kalender untuk memberi warna berbeda per pelanggan. */
  customerId: string;
  customerName: string;
  eventLocation: string;
  startDate: string;
  endDate: string;
  /** Jumlah aset fisik berQR pada pesanan (paket sudah diuraikan; tanpa barang tak terbatas dan m²). */
  assetCount: number;
  lines: CalendarOrderLineDto[];
  /** Transfer aktif: tanda pesanan butuh/menyerahkan aset dari/ke event lain. */
  transfers: CalendarTransferDto[];
}

export interface CalendarDayDetailDto {
  date: string;
  outgoing: CalendarMovementDto[];
  returning: CalendarMovementDto[];
}

// ---------- Perpanjangan sewa ----------

/** Status pesanan yang boleh diperpanjang (barang belum kembali; pick list kembali dicek di server). */
export const EXTENDABLE_ORDER_STATUSES: readonly OrderStatus[] = [
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'ISSUE',
];

export const orderExtendSchema = z.object({
  /** Tanggal selesai baru; harus lebih akhir dari tanggal selesai saat ini. */
  newEndDate: dateOnly,
  /** Biaya tambahan; wajib untuk pesanan borongan (LUMP), tidak boleh untuk pesanan per baris. */
  extraAmount: z.number().int().min(0).max(1_000_000_000_000).optional(),
  note: optionalText(500),
});
export type OrderExtendInput = z.input<typeof orderExtendSchema>;

export const orderExtensionPreviewQuerySchema = z.object({
  newEndDate: dateOnly,
  extraAmount: z.coerce.number().int().min(0).max(1_000_000_000_000).optional(),
});
export type OrderExtensionPreviewQuery = z.input<typeof orderExtensionPreviewQuerySchema>;

/** Hari tambahan dari tanggal selesai lama ke baru (`YYYY-MM-DD`); 0 bila tidak lebih akhir. */
export function extensionDays(previousEnd: string, newEnd: string): number {
  return Math.max(0, Math.round((toUtc(newEnd) - toUtc(previousEnd)) / DAY_MS));
}

export interface OrderExtensionPreviewDto {
  previousEndDate: string;
  newEndDate: string;
  extraDays: number;
  /** Biaya tambahan; null bila pemanggil tanpa izin melihat harga. */
  amount: number | null;
  /** Pesanan borongan: nominal wajib diisi manual. */
  needsAmount: boolean;
  /** Stok mencukupi untuk seluruh hari tambahan. */
  available: boolean;
  availability: AvailabilityResultDto;
}

export interface OrderExtensionDto {
  id: string;
  orderId: string;
  previousEndDate: string;
  newEndDate: string;
  extraDays: number;
  amount: number | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  note: string | null;
  createdByName: string | null;
  createdAt: string;
}
