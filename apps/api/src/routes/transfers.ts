import { Router } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  transferCancelSchema,
  transferCreateSchema,
  transferListQuerySchema,
  transferPlanOptionsQuerySchema,
  transferUpdateSchema,
  type Page,
  type TransferDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability, type AuthUser } from '../auth/middleware';
import { HttpError } from '../errors';
import { parseId } from '../http';
import {
  eligibleOrders,
  loadTransfer,
  nextTransferNumber,
  planOptions,
  toTransferDtos,
  transferInclude,
  validatePlan,
} from '../transfers/service';

/** PIC lapangan hanya melihat transfer pada pesanan tempat ia ditugaskan. */
function scopeFor(user: AuthUser): Prisma.EventTransferWhereInput {
  if (user.role !== 'FIELD_PIC') return {};
  const mine = { pics: { some: { role: 'FIELD' as const, userId: user.id } } };
  return { OR: [{ fromOrder: mine }, { toOrder: mine }] };
}

export function transfersRouter(db: PrismaClient): Router {
  const router = Router();

  const respond = async (id: string): Promise<TransferDto> => {
    const [dto] = await toTransferDtos(db, [await loadTransfer(db, id)]);
    if (!dto) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
    return dto;
  };

  router.get('/transfers', requireCapability('transfer.read'), async (req, res) => {
    const q = transferListQuerySchema.parse(req.query);
    const user = currentUser(req);
    const and: Prisma.EventTransferWhereInput[] = [scopeFor(user)];
    if (q.status) and.push({ status: q.status });
    if (q.orderId) and.push({ OR: [{ fromOrderId: q.orderId }, { toOrderId: q.orderId }] });
    const where: Prisma.EventTransferWhereInput = { AND: and };
    const [total, rows] = await Promise.all([
      db.eventTransfer.count({ where }),
      db.eventTransfer.findMany({
        where,
        include: transferInclude,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    const page: Page<TransferDto> = {
      items: await toTransferDtos(db, rows),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
    res.json({ data: page });
  });

  // Bantuan form rencana (didaftarkan sebelum '/transfers/:id' agar tidak dianggap id).
  router.get(
    '/transfers/eligible-orders',
    requireCapability('transfer.write'),
    async (_req, res) => {
      res.json({ data: await eligibleOrders(db) });
    },
  );

  router.get('/transfers/plan-options', requireCapability('transfer.write'), async (req, res) => {
    res.json({ data: await planOptions(db, transferPlanOptionsQuerySchema.parse(req.query)) });
  });

  router.get('/transfers/:id', requireCapability('transfer.read'), async (req, res) => {
    const id = parseId(req.params.id);
    const visible = await db.eventTransfer.count({ where: { id, ...scopeFor(currentUser(req)) } });
    if (visible === 0) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
    res.json({ data: await respond(id) });
  });

  router.post('/transfers', requireCapability('transfer.write'), async (req, res) => {
    const input = transferCreateSchema.parse(req.body);
    const user = currentUser(req);
    const id = await db.$transaction(async (tx) => {
      await validatePlan(tx, input);
      const transfer = await tx.eventTransfer.create({
        data: {
          number: await nextTransferNumber(tx),
          fromOrderId: input.fromOrderId,
          toOrderId: input.toOrderId,
          note: input.note ?? null,
          createdBy: user.id,
          lines: {
            create: input.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
          },
        },
        include: { lines: true },
      });
      await writeAudit(tx, req, {
        action: 'transfer.create',
        entity: 'event_transfer',
        entityId: transfer.id,
        after: transfer,
      });
      return transfer.id;
    });
    res.status(201).json({ data: await respond(id) });
  });

  /** Ubah rencana: hanya selama PLANNED (cek di asal belum selesai). Baris diganti seluruhnya. */
  router.put('/transfers/:id', requireCapability('transfer.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = transferUpdateSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const before = await loadTransfer(tx, id);
      if (before.status !== 'PLANNED') {
        throw new HttpError(
          409,
          'TRANSFER_NOT_PLANNED',
          'Rencana hanya dapat diubah sebelum cek di lokasi asal',
        );
      }
      if (before.items.length > 0) {
        throw new HttpError(
          409,
          'TRANSFER_CHECK_STARTED',
          'Cek di lokasi asal sudah dimulai; rencana tidak dapat diubah',
        );
      }
      await validatePlan(
        tx,
        { fromOrderId: before.fromOrderId, toOrderId: before.toOrderId, lines: input.lines },
        id,
      );
      // Klaim bersyarat: cek di asal yang berpapasan membuat klaim gagal (bukan menimpa).
      const claimed = await tx.eventTransfer.updateMany({
        where: { id, status: 'PLANNED', items: { none: {} } },
        data: { note: input.note ?? null },
      });
      if (claimed.count === 0) {
        throw new HttpError(409, 'TRANSFER_NOT_PLANNED', 'Rencana sudah berjalan, muat ulang data');
      }
      await tx.eventTransferLine.deleteMany({ where: { transferId: id } });
      await tx.eventTransferLine.createMany({
        data: input.lines.map((l) => ({
          transferId: id,
          productId: l.productId,
          quantity: l.quantity,
        })),
      });
      await writeAudit(tx, req, {
        action: 'transfer.update',
        entity: 'event_transfer',
        entityId: id,
        before: {
          note: before.note,
          lines: before.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
        },
        after: { note: input.note ?? null, lines: input.lines },
      });
    });
    res.json({ data: await respond(id) });
  });

  router.post('/transfers/:id/cancel', requireCapability('transfer.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = transferCancelSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const claimed = await tx.eventTransfer.updateMany({
        where: { id, status: 'PLANNED', items: { none: {} } },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason },
      });
      if (claimed.count === 0) {
        const exists = await tx.eventTransfer.count({ where: { id } });
        if (exists === 0) throw new HttpError(404, 'NOT_FOUND', 'Transfer tidak ditemukan');
        throw new HttpError(
          409,
          'TRANSFER_NOT_PLANNED',
          'Transfer hanya dapat dibatalkan sebelum cek di lokasi asal dimulai',
        );
      }
      await writeAudit(tx, req, {
        action: 'transfer.cancel',
        entity: 'event_transfer',
        entityId: id,
        after: { status: 'CANCELLED', reason },
      });
    });
    res.json({ data: await respond(id) });
  });

  return router;
}
