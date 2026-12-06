import type { Request } from 'express';
import { ACTIVE_PICK_ITEM_STATUSES, RETURNABLE_ASSET_STATUSES } from '@eventra/shared';
import { writeAudit } from '../audit';
import type { AuthUser } from '../auth/middleware';
import { HttpError } from '../errors';
import { recordFinding } from '../damage/service';
import { recordLateFee } from '../finance/service';
import { releaseAllocations } from '../orders/availability';
import { claimTransition, recordStatus } from '../orders/service';
import { assertNoPendingTransferOut, transferredOutQty } from '../transfers/service';
import { createHandoverDocument, lockPickList, moveAsset, type Tx } from './service';

const ACTIVE = [...ACTIVE_PICK_ITEM_STATUSES];

/** Tanggal hari ini (WIB) sebagai tanggal murni UTC 00:00, sebanding dengan `orders.end_date`. */
export const todayWib = (): Date => {
  const wib = new Date(Date.now() + 7 * 3_600_000);
  return new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()));
};

export interface ReturnCompleteArgs {
  pickListId: string;
  user: AuthUser;
  acceptMissing: boolean;
  note: string | null;
}

/**
 * Tutup pick list yang sedang di luar gudang: item belum kembali ditandai selisih, pesanan menjadi
 * selesai (atau kendala/batal), denda dihitung, dan berita acara kembali dibuat. Dipakai oleh gudang
 * (selesaikan pengembalian) dan otomatis saat seluruh barang pesanan asal sudah dialihkan lewat transfer.
 */
export async function completeReturn(
  tx: Tx,
  req: Request,
  args: ReturnCompleteArgs,
): Promise<void> {
  const { pickListId: id, user, note } = args;
  const orderStatus = await lockPickList(tx, id);
  const pick = await tx.pickList.findUniqueOrThrow({
    where: { id },
    include: {
      lines: { include: { product: { select: { name: true } } } },
      items: { where: { status: { in: [...ACTIVE, 'RETURNED'] } }, include: { asset: true } },
    },
  });
  if (pick.status !== 'DISPATCHED' && pick.status !== 'RETURN_ISSUE') {
    throw new HttpError(409, 'PICK_LIST_CLOSED', 'Pick list tidak sedang menunggu pengembalian');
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
        (l.packedQty ?? 0) - (l.returnedQty ?? 0) - (transferredByProduct.get(l.productId) ?? 0),
    }))
    .filter(({ l, lost }) => l.unlimited && lost > 0)
    .map(({ l, lost }) => `${l.product.name} −${lost}`);
  const unresolved = pick.items.filter((i) => i.status === 'DISPATCHED');
  if (unresolved.length > 0 && !args.acceptMissing) {
    const codes = unresolved.map((i) => i.asset.code);
    throw new HttpError(409, 'RETURN_INCOMPLETE', `Belum discan kembali: ${codes.join(', ')}`, {
      items: codes,
    });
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
      note,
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
        note,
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
    note,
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
}

/**
 * Setelah cek di asal transfer dikunci: bila SEMUA barang pesanan asal sudah dialihkan ke event lain
 * (tidak ada aset yang masih harus kembali ke gudang, barang hitungan sudah habis dialihkan atau dihitung),
 * pick list asal langsung diselesaikan agar tidak menggantung "di luar gudang". Mengembalikan true bila diselesaikan.
 */
export async function autoCompleteOriginReturn(
  tx: Tx,
  req: Request,
  user: AuthUser,
  orderId: string,
): Promise<boolean> {
  const pick = await tx.pickList.findFirst({
    where: { orderId, status: 'DISPATCHED' },
    include: {
      lines: true,
      items: {
        where: { status: { in: [...ACTIVE, 'RETURNED', 'TRANSFERRED'] } },
        select: { status: true },
      },
    },
  });
  if (!pick) return false;
  // Masih ada aset yang harus kembali/discan kembali → gudang yang menyelesaikan.
  if (pick.items.some((i) => ACTIVE.includes(i.status))) return false;
  if (!pick.items.some((i) => i.status === 'TRANSFERRED')) return false;
  const out = await transferredOutQty(tx, orderId);
  for (const l of pick.lines.filter((x) => x.unlimited)) {
    if (l.returnedQty !== null) continue;
    // Barang hitungan yang seluruhnya sudah dialihkan: tidak ada yang kembali.
    if ((l.packedQty ?? 0) - (out.get(l.productId) ?? 0) > 0) return false;
    await tx.pickListLine.update({ where: { id: l.id }, data: { returnedQty: 0 } });
  }
  await completeReturn(tx, req, {
    pickListId: pick.id,
    user,
    acceptMissing: false,
    note: 'Otomatis: seluruh barang sudah dialihkan lewat transfer',
  });
  return true;
}
