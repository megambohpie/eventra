import type { Prisma, PrismaClient } from '@prisma/client';
import type { AssetCondition, DamageFindingDto, DamageKind } from '@eventra/shared';
import { HttpError } from '../errors';
import { userNames } from '../warehouse/service';

export type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;

export const damageInclude = {
  order: { select: { number: true, customer: { select: { name: true } } } },
  product: { select: { name: true } },
  asset: { select: { code: true } },
  invoice: { select: { number: true } },
  transferItem: {
    select: {
      transfer: {
        select: {
          number: true,
          fromOrder: { select: { number: true } },
          toOrder: { select: { number: true } },
        },
      },
    },
  },
} satisfies Prisma.DamageFindingInclude;

export type DamageRow = Prisma.DamageFindingGetPayload<{ include: typeof damageInclude }>;

export async function toDamageDtos(db: Db, rows: DamageRow[]): Promise<DamageFindingDto[]> {
  const names = await userNames(
    db,
    rows.flatMap((r) => [r.createdBy, r.decidedBy]),
  );
  // Foto bukti kondisi tersimpan di item pick list (retur/cek) pada pesanan dan aset yang sama.
  const keyed = rows.filter((r) => r.pickListId && r.assetId);
  const photos =
    keyed.length === 0
      ? []
      : await db.scanPhoto.findMany({
          where: {
            item: {
              OR: keyed.map((r) => ({
                pickListId: r.pickListId as string,
                assetId: r.assetId as string,
              })),
            },
          },
          select: { id: true, item: { select: { pickListId: true, assetId: true } } },
          orderBy: { createdAt: 'asc' },
        });
  const name = (id: string | null) => (id ? (names.get(id) ?? null) : null);
  return rows.map((r) => {
    const t = r.transferItem?.transfer;
    return {
      id: r.id,
      orderId: r.orderId,
      orderNumber: r.order.number,
      customerName: r.order.customer.name,
      kind: r.kind,
      productId: r.productId,
      productName: r.product.name,
      assetId: r.assetId,
      assetCode: r.asset?.code ?? null,
      condition: r.condition,
      note: r.note,
      status: r.status,
      amount: r.amount === null ? null : Number(r.amount),
      decisionReason: r.decisionReason,
      decidedByName: name(r.decidedBy),
      decidedAt: r.decidedAt?.toISOString() ?? null,
      invoiceId: r.invoiceId,
      invoiceNumber: r.invoice?.number ?? null,
      transfer: t
        ? { number: t.number, fromOrderNumber: t.fromOrder.number, toOrderNumber: t.toOrder.number }
        : null,
      photoIds: photos
        .filter((p) => p.item.pickListId === r.pickListId && p.item.assetId === r.assetId)
        .map((p) => p.id),
      createdAt: r.createdAt.toISOString(),
      createdByName: name(r.createdBy),
    };
  });
}

export async function loadFinding(db: Db, id: string): Promise<DamageRow> {
  const row = await db.damageFinding.findUnique({ where: { id }, include: damageInclude });
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Temuan kerusakan tidak ditemukan');
  return row;
}

/**
 * Catat temuan saat retur: hanya fakta (kondisi, catatan). Tidak ada tagihan otomatis; admin yang memutuskan.
 * Satu temuan per (pick list, aset, jenis) agar scan ulang/revisi tidak menggandakan.
 */
export async function recordFinding(
  tx: Tx,
  input: {
    orderId: string;
    pickListId: string;
    assetId: string;
    productId: string;
    kind: DamageKind;
    condition: AssetCondition | null;
    note: string | null;
    actorId: string | null;
  },
): Promise<void> {
  const exists = await tx.damageFinding.count({
    where: {
      pickListId: input.pickListId,
      assetId: input.assetId,
      kind: input.kind,
    },
  });
  if (exists > 0) return;
  await tx.damageFinding.create({
    data: {
      orderId: input.orderId,
      pickListId: input.pickListId,
      assetId: input.assetId,
      productId: input.productId,
      kind: input.kind,
      condition: input.condition,
      note: input.note,
      createdBy: input.actorId,
    },
  });
}
