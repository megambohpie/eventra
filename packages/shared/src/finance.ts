import { z } from 'zod';
import type { AssetCondition } from './assets';
import type { OrderStatus } from './orders';
import type { AssetStatus, BadgeVariant } from './status';

const dateOnly = z.iso.date();
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

/** Batas nominal satu transaksi (rupiah, integer) agar aman di BigInt/JSON number. */
export const MAX_MONEY = 1_000_000_000_000;
const money = z.number().int().min(1).max(MAX_MONEY);

const DAY_MS = 86_400_000;

/**
 * Keputusan owner (19 Nov 2026): tidak ada deposit. Pembayaran diurus di sisi pesanan oleh admin;
 * persetujuan pesanan adalah satu-satunya gerbang ke gudang (tidak ada syarat DP, 1 Des 2026).
 * Kolom/data deposit lama tetap ada demi riwayat; pesanan baru selalu berdeposit 0.
 */
export const DEPOSIT_ENABLED = false;

// ---------- Invoice ----------

export const INVOICE_STATUSES = ['ISSUED', 'VOID'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

/** BASE = invoice utama; EXTENSION = tagihan perpanjangan sewa; LATE_FEE = denda; DAMAGE = tagihan kerusakan (keputusan admin). */
export const INVOICE_KINDS = ['BASE', 'EXTENSION', 'LATE_FEE', 'DAMAGE'] as const;
export type InvoiceKind = (typeof INVOICE_KINDS)[number];

/** Status pembayaran turunan (PRD: Belum dibayar, Sebagian, Lunas, Terlambat). */
export const INVOICE_PAYMENT_STATES = ['UNPAID', 'PARTIAL', 'PAID', 'OVERDUE', 'VOID'] as const;
export type InvoicePaymentState = (typeof INVOICE_PAYMENT_STATES)[number];

export const INVOICE_STATE_BADGE: Record<InvoicePaymentState, BadgeVariant> = {
  UNPAID: 'warning',
  PARTIAL: 'info',
  PAID: 'success',
  OVERDUE: 'error',
  VOID: 'neutral',
};

/** Status pesanan yang boleh ditagih (stok sudah dialokasikan atau pesanan selesai). */
export const INVOICEABLE_ORDER_STATUSES = [
  'AWAITING_PAYMENT',
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'ISSUE',
  'COMPLETED',
] as const;

/** Pesanan berjalan untuk laporan "nilai sewa pesanan aktif". */
export const ACTIVE_ORDER_STATUSES = ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'ISSUE'] as const;

export const PAYMENT_PURPOSES = ['RENT', 'DEPOSIT'] as const;
export type PaymentPurpose = (typeof PAYMENT_PURPOSES)[number];

export const PAYMENT_METHODS = ['CASH', 'BANK_TRANSFER', 'GATEWAY', 'OTHER'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_STATUSES = ['PENDING', 'SUCCEEDED', 'FAILED', 'VOIDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_STATUS_BADGE: Record<PaymentStatus, BadgeVariant> = {
  PENDING: 'warning',
  SUCCEEDED: 'success',
  FAILED: 'error',
  VOIDED: 'neutral',
};

export interface InvoiceBalanceInput {
  rentAmount: number;
  depositAmount: number;
  /** Pembayaran berstatus SUCCEEDED (uang benar-benar diterima). */
  paidRent: number;
  paidDeposit: number;
  /** Pembayaran PENDING; belum dihitung sebagai diterima, tetapi menahan batas bayar. */
  pendingRent: number;
  pendingDeposit: number;
  dueDate: string;
  /** Tanggal hari ini `YYYY-MM-DD` (UTC). */
  today: string;
  voided: boolean;
  /** Pesanan batal: sisa tagihan ditutup (dianggap lunas). */
  settled?: boolean;
  /** Total uang yang dikembalikan ke penyewa. */
  refunded?: number;
}

export interface InvoiceBalance {
  total: number;
  paid: number;
  pending: number;
  outstandingRent: number;
  outstandingDeposit: number;
  /** Piutang aktual: sisa tagihan setelah pembayaran diterima. */
  outstanding: number;
  /** Sisa yang masih boleh dibayar (sudah dikurangi pembayaran PENDING). */
  payableRent: number;
  payableDeposit: number;
  refunded: number;
  /** Sisa tagihan yang ditutup karena pesanan batal. */
  writtenOff: number;
  paymentState: InvoicePaymentState;
  overdueDays: number;
}

const utcDay = (value: string) => Date.parse(`${value}T00:00:00.000Z`);

/** Hitung saldo invoice; satu-satunya sumber kebenaran piutang (backend dan test). */
export function computeInvoiceBalance(i: InvoiceBalanceInput): InvoiceBalance {
  const total = i.rentAmount + i.depositAmount;
  const closed = i.voided || Boolean(i.settled);
  const outstandingRent = closed ? 0 : Math.max(0, i.rentAmount - i.paidRent);
  const outstandingDeposit = closed ? 0 : Math.max(0, i.depositAmount - i.paidDeposit);
  const outstanding = outstandingRent + outstandingDeposit;
  const paid = i.paidRent + i.paidDeposit;
  const writtenOff = !i.voided && i.settled ? Math.max(0, total - paid) : 0;
  const late = Math.floor((utcDay(i.today) - utcDay(i.dueDate)) / DAY_MS);
  let paymentState: InvoicePaymentState;
  if (i.voided) paymentState = 'VOID';
  else if (outstanding === 0) paymentState = 'PAID';
  else if (late > 0) paymentState = 'OVERDUE';
  else paymentState = paid > 0 ? 'PARTIAL' : 'UNPAID';
  return {
    total,
    paid,
    pending: i.pendingRent + i.pendingDeposit,
    outstandingRent,
    outstandingDeposit,
    outstanding,
    payableRent: closed ? 0 : Math.max(0, i.rentAmount - i.paidRent - i.pendingRent),
    payableDeposit: closed ? 0 : Math.max(0, i.depositAmount - i.paidDeposit - i.pendingDeposit),
    refunded: i.refunded ?? 0,
    writtenOff,
    paymentState,
    overdueDays: outstanding > 0 && late > 0 ? late : 0,
  };
}

export const invoiceCreateSchema = z.object({
  orderId: z.uuid(),
  /** Default: tanggal mulai sewa. */
  dueDate: dateOnly.optional(),
  note: optionalText(500),
});
export type InvoiceCreateInput = z.input<typeof invoiceCreateSchema>;

export const invoiceVoidSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export type InvoiceVoidInput = z.input<typeof invoiceVoidSchema>;

export const invoiceListQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  state: z.enum(INVOICE_PAYMENT_STATES).optional(),
  orderId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type InvoiceListQuery = z.input<typeof invoiceListQuerySchema>;

/** Tujuan di permintaan: `FULL` melunasi sisa sewa + deposit sekaligus (dicatat sebagai dua baris). */
export const PAYMENT_REQUEST_PURPOSES = [...PAYMENT_PURPOSES, 'FULL'] as const;
export type PaymentRequestPurpose = (typeof PAYMENT_REQUEST_PURPOSES)[number];

export const paymentCreateSchema = z
  .object({
    purpose: z.enum(PAYMENT_REQUEST_PURPOSES),
    method: z.enum(PAYMENT_METHODS),
    /** Wajib kecuali `FULL` (nominal ditentukan dari sisa tagihan). */
    amount: money.optional(),
    /** Nomor bukti transfer / referensi gateway. */
    reference: optionalText(120),
    note: optionalText(300),
    /** Tanggal uang diterima (`YYYY-MM-DD`); jam mengikuti jam server. Default hari ini. */
    paidAt: z.iso.date().optional(),
  })
  .refine((v) => v.purpose === 'FULL' || v.amount !== undefined, {
    path: ['amount'],
    message: 'Nominal wajib diisi',
  })
  .refine((v) => v.method === 'CASH' || v.method === 'OTHER' || Boolean(v.reference), {
    path: ['reference'],
    message: 'Referensi/bukti wajib untuk transfer bank dan gateway',
  });
export type PaymentCreateInput = z.input<typeof paymentCreateSchema>;

/** Pembayaran sewa yang diterima saat pesanan disetujui. */
export const approvalPaymentSchema = z
  .object({
    method: z.enum(PAYMENT_METHODS),
    amount: money,
    reference: optionalText(120),
    note: optionalText(300),
    paidAt: z.iso.date().optional(),
  })
  .refine((v) => v.method === 'CASH' || v.method === 'OTHER' || Boolean(v.reference), {
    path: ['reference'],
    message: 'Referensi/bukti wajib untuk transfer bank dan gateway',
  });

/** Setujui pesanan; pembayaran boleh dikosongkan (diputuskan admin). */
export const orderConfirmSchema = z.object({
  note: optionalText(500),
  payment: approvalPaymentSchema.optional(),
});
export type OrderConfirmInput = z.input<typeof orderConfirmSchema>;

export const paymentReasonSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export type PaymentReasonInput = z.input<typeof paymentReasonSchema>;

export const reminderInputSchema = z.object({ note: optionalText(300) });
export type ReminderInput = z.input<typeof reminderInputSchema>;

export interface PaymentDto {
  id: string;
  invoiceId: string;
  purpose: PaymentPurpose;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  reference: string | null;
  note: string | null;
  paidAt: string;
  recordedBy: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  /** Dibayar setelah jatuh tempo (hanya relevan untuk pembayaran diterima). */
  late: boolean;
}

// ---------- Pembatalan dan pengembalian uang ----------

const refundFields = {
  method: z.enum(PAYMENT_METHODS).optional(),
  reference: optionalText(120),
  note: optionalText(300),
};
type RefundShape = { amount: number; method?: PaymentMethod; reference?: string };
const needsMethod = (v: RefundShape) => v.amount === 0 || v.method !== undefined;
const needsReference = (v: RefundShape) =>
  v.amount === 0 || v.method === 'CASH' || v.method === 'OTHER' || Boolean(v.reference);
const methodIssue = { path: ['method'], message: 'Metode pengembalian wajib diisi' };
const referenceIssue = {
  path: ['reference'],
  message: 'Referensi/bukti wajib untuk transfer bank dan gateway',
};

/**
 * Keputusan atas uang yang sudah diterima saat pesanan batal: `amount` 0 = hangus seluruhnya;
 * selain itu dikembalikan sebagian (harus lebih kecil dari uang yang diterima).
 */
export const cancelRefundSchema = z
  .object({ amount: z.number().int().min(0).max(MAX_MONEY), ...refundFields })
  .refine(needsMethod, methodIssue)
  .refine(needsReference, referenceIssue);

export const orderCancelSchema = z.object({
  note: optionalText(500),
  /** Wajib bila pesanan sudah menerima pembayaran. */
  refund: cancelRefundSchema.optional(),
});
export type OrderCancelInput = z.input<typeof orderCancelSchema>;

/** Pengembalian sebagian setelah pesanan batal (mis. setelah no-show). */
export const orderRefundSchema = z
  .object({ amount: money, ...refundFields })
  .refine(needsMethod, methodIssue)
  .refine(needsReference, referenceIssue);
export type OrderRefundInput = z.input<typeof orderRefundSchema>;

export interface RefundDto {
  id: string;
  method: PaymentMethod;
  amount: number;
  reference: string | null;
  note: string | null;
  recordedBy: string | null;
  createdAt: string;
}

export interface ReminderDto {
  id: string;
  kind: 'MANUAL' | 'AUTO';
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface InvoiceSummaryDto {
  id: string;
  number: string;
  orderId: string;
  orderNumber: string;
  customerName: string;
  kind: InvoiceKind;
  status: InvoiceStatus;
  paymentState: InvoicePaymentState;
  rentAmount: number;
  depositAmount: number;
  total: number;
  paid: number;
  pending: number;
  outstanding: number;
  outstandingRent: number;
  outstandingDeposit: number;
  payableRent: number;
  payableDeposit: number;
  dueDate: string;
  overdueDays: number;
  issuedAt: string;
  refunded: number;
  writtenOff: number;
  /** Terisi bila sisa tagihan ditutup karena pesanan batal. */
  settledAt: string | null;
}

export interface InvoiceDto extends InvoiceSummaryDto {
  note: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  settleReason: string | null;
  payments: PaymentDto[];
  refunds: RefundDto[];
  reminders: ReminderDto[];
}

/** Piutang per invoice beserta PIC penyewa (PRD: rincian piutang owner). */
export interface ReceivableItemDto extends InvoiceSummaryDto {
  pics: { name: string; phone: string | null }[];
}

// ---------- Laporan ----------

export const REVENUE_GROUPS = ['day', 'month', 'year'] as const;
export type RevenueGroup = (typeof REVENUE_GROUPS)[number];

export const revenueQuerySchema = z
  .object({
    from: dateOnly,
    to: dateOnly,
    groupBy: z.enum(REVENUE_GROUPS).default('day'),
  })
  .refine((v) => v.from <= v.to, { path: ['to'], message: 'Tanggal akhir harus setelah awal' })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 366 * 5 * DAY_MS, {
    path: ['to'],
    message: 'Rentang maksimal 5 tahun',
  });
export type RevenueQuery = z.input<typeof revenueQuerySchema>;

export interface RevenuePointDto {
  /** `YYYY-MM-DD`, `YYYY-MM`, atau `YYYY` sesuai pengelompokan. */
  period: string;
  rentReceived: number;
  depositReceived: number;
  refunded: number;
  payments: number;
}

export interface RevenueReportDto {
  from: string;
  to: string;
  groupBy: RevenueGroup;
  /** Pembayaran sewa SUCCEEDED dalam periode dikurangi pengembalian (deposit tidak termasuk). */
  rentReceived: number;
  depositReceived: number;
  /** Uang yang dikembalikan dalam periode; sudah dikurangkan dari `rentReceived`. */
  refunded: number;
  payments: number;
  /** Pembayaran yang diterima setelah jatuh tempo invoice. */
  latePayments: number;
  latePaymentsAmount: number;
  series: RevenuePointDto[];
}

export interface ReceivablesSummaryDto {
  asOf: string;
  invoices: number;
  totalOutstanding: number;
  rentOutstanding: number;
  depositOutstanding: number;
  overdueInvoices: number;
  overdueOutstanding: number;
  /** Nilai sewa pesanan berjalan (bukan pendapatan diterima). */
  activeOrders: number;
  activeOrderValue: number;
}

export interface ReceivablesReportDto {
  summary: ReceivablesSummaryDto;
  items: ReceivableItemDto[];
}

// ---------- Dashboard owner ----------

export const dashboardQuerySchema = z.object({
  staleDays: z.coerce.number().int().min(1).max(365).default(30),
});
export type DashboardQuery = z.input<typeof dashboardQuerySchema>;

export interface AssetRankDto {
  assetId: string;
  code: string;
  productName: string;
  count: number;
}

export interface StaleAssetDto {
  assetId: string;
  code: string;
  productName: string;
  status: AssetStatus;
  condition: AssetCondition;
  lastUpdateAt: string;
  daysSince: number;
}

export interface OwnerDashboardDto {
  generatedAt: string;
  staleDays: number;
  totalAssets: number;
  byStatus: Record<AssetStatus, number>;
  /** Aset tidak pensiun dengan kondisi rusak. */
  damaged: number;
  staleCount: number;
  staleAssets: StaleAssetDto[];
  openIncidents: number;
  openServiceTickets: number;
  mostRented: AssetRankDto[];
  mostDamaged: AssetRankDto[];
}

/** Satu penyewaan unit aset: pesanan tempat unit dikirim, beserta kondisi keluar dan kembali. */
export interface AssetRentalDto {
  orderId: string;
  orderNumber: string;
  orderStatus: OrderStatus;
  customerName: string;
  eventLocation: string;
  startDate: string;
  endDate: string;
  days: number;
  dispatchedAt: string;
  /** Kosong selama unit masih di luar gudang. */
  returnedAt: string | null;
  dispatchCondition: AssetCondition | null;
  returnCondition: AssetCondition | null;
  returnNote: string | null;
}

export interface AssetMetricsDto {
  assetId: string;
  ageDays: number | null;
  purchaseDate: string | null;
  /** Hanya untuk pemegang `asset.cost.read`. */
  purchasePrice: number | null;
  rentalCount: number;
  /** Total hari sewa pesanan tempat aset dikirim (tanggal mulai dan selesai dihitung). */
  rentalDays: number;
  serviceCount: number;
  /** Hanya untuk pemegang `asset.cost.read`. */
  serviceCost: number | null;
  incidentCount: number;
}

// ---------- Denda keterlambatan ----------

/**
 * Kebijakan denda keterlambatan pengembalian (keputusan owner, 20 Nov 2026): nonaktif secara
 * default; Owner mengaktifkan, mengatur persen per hari dari nilai sewa, dan masa toleransi.
 */
export const DEFAULT_LATE_FEE_POLICY = { enabled: false, percentPerDay: 10, graceDays: 0 } as const;

export const lateFeePolicySchema = z.object({
  enabled: z.boolean(),
  /** Persen dari nilai sewa pesanan per hari terlambat (0–100). */
  percentPerDay: z.number().min(0).max(100),
  /** Hari toleransi setelah tanggal selesai sewa sebelum denda dihitung. */
  graceDays: z.number().int().min(0).max(30),
});
export type LateFeePolicyInput = z.input<typeof lateFeePolicySchema>;
export interface LateFeePolicyDto {
  enabled: boolean;
  percentPerDay: number;
  graceDays: number;
}

export const LATE_FEE_STATUSES = ['ACTIVE', 'WAIVED'] as const;
export type LateFeeStatus = (typeof LATE_FEE_STATUSES)[number];

export const lateFeeWaiveSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export type LateFeeWaiveInput = z.input<typeof lateFeeWaiveSchema>;

export interface LateFeeDto {
  id: string;
  orderId: string;
  pickListId: string;
  /** Hari terlambat sebelum toleransi dikurangkan (tanggal kembali − tanggal selesai sewa). */
  daysLate: number;
  /** Hari yang dikenai denda (daysLate − graceDays). */
  chargeableDays: number;
  /** Snapshot kebijakan saat denda dihitung. */
  percentPerDay: number;
  graceDays: number;
  /** Nilai sewa pesanan saat dihitung (dasar denda). */
  baseAmount: number;
  amount: number;
  status: LateFeeStatus;
  returnedOn: string;
  waivedAt: string | null;
  waiveReason: string | null;
  /** Invoice denda (kind LATE_FEE); null bila belum/tidak diterbitkan. */
  invoiceId: string | null;
  createdAt: string;
}

export interface LateFeeResult {
  daysLate: number;
  chargeableDays: number;
  amount: number;
}

/**
 * Denda = nilai sewa × persen/hari × hari terkena denda (dibulatkan ke atas ke rupiah bulat).
 * Tanggal berupa `YYYY-MM-DD`. Kembali tepat waktu/lebih awal atau masih dalam toleransi = 0.
 */
export function computeLateFee(input: {
  endDate: string;
  returnedOn: string;
  rentAmount: number;
  percentPerDay: number;
  graceDays: number;
}): LateFeeResult {
  const daysLate = Math.max(
    0,
    Math.floor((utcDay(input.returnedOn) - utcDay(input.endDate)) / DAY_MS),
  );
  const chargeableDays = Math.max(0, daysLate - input.graceDays);
  const amount = Math.ceil((input.rentAmount * input.percentPerDay * chargeableDays) / 100);
  return { daysLate, chargeableDays, amount };
}
