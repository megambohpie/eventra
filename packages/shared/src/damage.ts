import { z } from 'zod';
import type { AssetCondition } from './assets';
import type { BadgeVariant } from './status';

// ---------- Temuan kerusakan dan tagihan kerusakan (PRD §7, FR-28) ----------

export const DAMAGE_KINDS = ['DAMAGED', 'MISSING'] as const;
export type DamageKind = (typeof DAMAGE_KINDS)[number];

/** PENDING = menunggu keputusan admin; BILLED = ditagih (invoice DAMAGE terbit); WAIVED = tidak ditagihkan. */
export const DAMAGE_DECISIONS = ['PENDING', 'BILLED', 'WAIVED'] as const;
export type DamageDecision = (typeof DAMAGE_DECISIONS)[number];

export const DAMAGE_DECISION_BADGE: Record<DamageDecision, BadgeVariant> = {
  PENDING: 'warning',
  BILLED: 'error',
  WAIVED: 'neutral',
};

export const MAX_DAMAGE_AMOUNT = 1_000_000_000_000;

const note = z
  .string()
  .trim()
  .max(500)
  .optional()
  .transform((v) => (v ? v : undefined));

export const damageListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(DAMAGE_DECISIONS).optional(),
  orderId: z.uuid().optional(),
});
export type DamageListQuery = z.input<typeof damageListQuerySchema>;

/**
 * Keputusan admin atas temuan: BILL = tagih dengan nominal kesepakatan (invoice `DAMAGE` terpisah),
 * WAIVE = tidak ditagihkan (alasan wajib). Tidak ada tagihan otomatis.
 */
export const damageDecisionSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('BILL'),
    amount: z.number().int().min(1).max(MAX_DAMAGE_AMOUNT),
    /** Tanggal jatuh tempo (YYYY-MM-DD); default hari ini. */
    dueDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    note,
  }),
  z.object({
    decision: z.literal('WAIVE'),
    reason: z.string().trim().min(3).max(500),
  }),
]);
export type DamageDecisionInput = z.input<typeof damageDecisionSchema>;

export interface DamageFindingDto {
  id: string;
  orderId: string;
  orderNumber: string;
  customerName: string;
  kind: DamageKind;
  productId: string;
  productName: string;
  assetId: string | null;
  assetCode: string | null;
  condition: AssetCondition | null;
  note: string | null;
  status: DamageDecision;
  /** Nominal tagihan (rupiah) setelah diputuskan ditagih. */
  amount: number | null;
  decisionReason: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** Asal temuan bila berasal dari transfer antar-event. */
  transfer: { number: string; fromOrderNumber: string; toOrderNumber: string } | null;
  /** Foto bukti kondisi saat retur/cek (maks. 5). */
  photoIds: string[];
  createdAt: string;
  createdByName: string | null;
}
