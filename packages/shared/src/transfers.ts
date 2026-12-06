import { z } from 'zod';
import { ASSET_CONDITIONS, type AssetCondition } from './assets';
import type { BadgeVariant } from './status';

// ---------- Transfer antar-event (PRD §7, FR-25–FR-27) ----------

/** PLANNED = rencana admin; IN_TRANSIT = sudah dicek di asal; RECEIVED = diterima di tujuan; CANCELLED hanya sebelum cek di asal. */
export const TRANSFER_STATUSES = ['PLANNED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_STATUS_BADGE: Record<TransferStatus, BadgeVariant> = {
  PLANNED: 'warning',
  IN_TRANSIT: 'info',
  RECEIVED: 'success',
  CANCELLED: 'neutral',
};

/** Status pesanan yang boleh menjadi asal/tujuan transfer. */
export const TRANSFER_ORDER_STATUSES = ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS'] as const;

export const TRANSFER_MAX_LINES = 50;

const transferLineSchema = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(1).max(100000),
});

const note = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((v) => (v ? v : undefined));

const linesSchema = z
  .array(transferLineSchema)
  .min(1)
  .max(TRANSFER_MAX_LINES)
  .refine((lines) => new Set(lines.map((l) => l.productId)).size === lines.length, {
    message: 'Produk tidak boleh dobel',
  });

export const transferCreateSchema = z.object({
  fromOrderId: z.uuid(),
  toOrderId: z.uuid(),
  note,
  lines: linesSchema,
});
export type TransferCreateInput = z.input<typeof transferCreateSchema>;

/** Ubah rencana (hanya saat PLANNED): mengganti seluruh baris dan catatan. */
export const transferUpdateSchema = z.object({ note, lines: linesSchema });
export type TransferUpdateInput = z.input<typeof transferUpdateSchema>;

export const transferCancelSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export type TransferCancelInput = z.input<typeof transferCancelSchema>;

export const transferListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(TRANSFER_STATUSES).optional(),
  /** Transfer yang melibatkan pesanan ini, sebagai asal maupun tujuan. */
  orderId: z.uuid().optional(),
});
export type TransferListQuery = z.input<typeof transferListQuerySchema>;

export interface TransferOrderRef {
  id: string;
  number: string;
  customerName: string;
  eventLocation: string;
  startDate: string;
  endDate: string;
}

export interface TransferLineDto {
  productId: string;
  productName: string;
  quantity: number;
  unitLabel: string;
  /** Barang tanpa QR (stok tak terbatas): diserahkan/diterima dengan hitungan, bukan scan. */
  countable: boolean;
  /** Sudah diserahkan pada cek di asal, dalam satuan baris (unit, m², atau jumlah hitung). */
  handed: number;
}

export interface TransferItemDto {
  id: string;
  productId: string;
  productName: string;
  assetId: string | null;
  assetCode: string | null;
  quantity: number;
  conditionOut: AssetCondition | null;
  conditionIn: AssetCondition | null;
  damagedFromOrigin: boolean;
  /** Foto bukti kondisi pada cek di asal (id foto; maks. 5). */
  photoIds: string[];
  receivedAt: string | null;
}

export interface TransferDto {
  id: string;
  number: string;
  status: TransferStatus;
  from: TransferOrderRef;
  to: TransferOrderRef;
  note: string | null;
  lines: TransferLineDto[];
  /** Terisi setelah cek di asal. */
  items: TransferItemDto[];
  checkedAt: string | null;
  checkedByName: string | null;
  receivedAt: string | null;
  receivedByName: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  createdAt: string;
  createdByName: string | null;
}

// ---------- Cek di lokasi asal (FR-26) ----------

const qrToken = z.string().trim().min(16).max(64);
const assetCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{3,40}$/);

/**
 * Aset berQR diserahkan ke tujuan: scan QR, centang di daftar (`assetId`, untuk semua peran
 * `transfer.handover`), atau ketik kode aset (hanya peran dengan `scan.manual`).
 */
export const transferHandoverScanSchema = z
  .object({
    qrToken: qrToken.optional(),
    assetCode: assetCode.optional(),
    assetId: z.uuid().optional(),
    condition: z.enum(ASSET_CONDITIONS),
    note,
  })
  .refine((v) => [v.qrToken, v.assetCode, v.assetId].filter(Boolean).length === 1, {
    path: ['qrToken'],
    message: 'Isi tepat satu: token QR, kode aset, atau id aset (checklist)',
  });
export type TransferHandoverScanInput = z.input<typeof transferHandoverScanSchema>;

/** Aset di lokasi asal yang boleh dicentang pada checklist cek di asal. */
export interface TransferHandoverCandidateDto {
  assetId: string;
  code: string;
  productId: string;
  productName: string;
  condition: AssetCondition;
}

/** Barang tanpa QR (stok tidak terbatas): jumlah total yang diserahkan untuk produk itu (0 = batal). */
export const transferHandoverCountSchema = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(0).max(100000),
  note,
});
export type TransferHandoverCountInput = z.input<typeof transferHandoverCountSchema>;

/** Kunci hasil cek di asal. Bila jumlah kurang dari rencana, wajib dikonfirmasi eksplisit. */
export const transferHandoverCompleteSchema = z.object({
  acceptShortfall: z.boolean().default(false),
  note,
});
export type TransferHandoverCompleteInput = z.input<typeof transferHandoverCompleteSchema>;

// ---------- Terima di lokasi tujuan (FR-26) ----------

/** Scan penerimaan: aset harus salah satu yang dikunci pada cek di asal; kondisi saat diterima dicatat. */
export const transferReceiveScanSchema = transferHandoverScanSchema;
export type TransferReceiveScanInput = z.input<typeof transferReceiveScanSchema>;

/** Barang tanpa QR: jumlah diterima wajib sama persis dengan yang diserahkan di asal. */
export const transferReceiveCountSchema = z.object({
  productId: z.uuid(),
  quantity: z.number().int().min(1).max(100000),
  note,
});
export type TransferReceiveCountInput = z.input<typeof transferReceiveCountSchema>;

export const transferReceiveCompleteSchema = z.object({ note });
export type TransferReceiveCompleteInput = z.input<typeof transferReceiveCompleteSchema>;

// ---------- Bantuan form rencana ----------

export const transferPlanOptionsQuerySchema = z.object({
  fromOrderId: z.uuid(),
  toOrderId: z.uuid(),
  /** Transfer yang sedang diubah: jumlahnya tidak dihitung sebagai terpakai. */
  excludeTransferId: z.uuid().optional(),
});
export type TransferPlanOptionsQuery = z.input<typeof transferPlanOptionsQuerySchema>;

/** Produk yang dibutuhkan kedua pesanan, dengan jumlah maksimal yang masih dapat dipindah. */
export interface TransferPlanOptionDto {
  productId: string;
  productName: string;
  unitLabel: string;
  /** Satuan baris: unit, m² (kelompok per meter), atau jumlah hitung. */
  maxQuantity: number;
  fromQuantity: number;
  toQuantity: number;
}
