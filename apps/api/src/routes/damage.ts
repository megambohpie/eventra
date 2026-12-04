import { Router } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  damageDecisionSchema,
  damageListQuerySchema,
  type DamageFindingDto,
  type Page,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability } from '../auth/middleware';
import { damageInclude, loadFinding, toDamageDtos } from '../damage/service';
import { HttpError } from '../errors';
import { issueDamageInvoice } from '../finance/service';
import { parseId } from '../http';

/** Tanggal hari ini (WIB) sebagai tanggal murni UTC 00:00, sebanding dengan kolom tanggal lain. */
const todayWib = (): Date => {
  const wib = new Date(Date.now() + 7 * 3_600_000);
  return new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()));
};

export function damageRouter(db: PrismaClient): Router {
  const router = Router();

  const respond = async (id: string): Promise<DamageFindingDto> => {
    const [dto] = await toDamageDtos(db, [await loadFinding(db, id)]);
    if (!dto) throw new HttpError(404, 'NOT_FOUND', 'Temuan kerusakan tidak ditemukan');
    return dto;
  };

  router.get('/damage-findings', requireCapability('damage.read'), async (req, res) => {
    const q = damageListQuerySchema.parse(req.query);
    const where: Prisma.DamageFindingWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.orderId ? { orderId: q.orderId } : {}),
    };
    const [total, rows] = await Promise.all([
      db.damageFinding.count({ where }),
      db.damageFinding.findMany({
        where,
        include: damageInclude,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
    ]);
    const page: Page<DamageFindingDto> = {
      items: await toDamageDtos(db, rows),
      total,
      page: q.page,
      pageSize: q.pageSize,
    };
    res.json({ data: page });
  });

  router.get('/damage-findings/:id', requireCapability('damage.read'), async (req, res) => {
    res.json({ data: await respond(parseId(req.params.id)) });
  });

  router.get(
    '/damage-findings/:id/photos/:photoId',
    requireCapability('damage.read'),
    async (req, res) => {
      const finding = await db.damageFinding.findUnique({
        where: { id: parseId(req.params.id) },
        select: { pickListId: true, assetId: true },
      });
      if (!finding?.pickListId || !finding.assetId) {
        throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      }
      const photo = await db.scanPhoto.findFirst({
        where: {
          id: parseId(req.params.photoId),
          item: { pickListId: finding.pickListId, assetId: finding.assetId },
        },
      });
      if (!photo) throw new HttpError(404, 'NOT_FOUND', 'Foto tidak ditemukan');
      res.setHeader('Content-Type', photo.mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(Buffer.from(photo.data));
    },
  );

  /**
   * Keputusan admin: tagih (nominal kesepakatan → invoice DAMAGE terpisah) atau tidak ditagihkan (alasan wajib).
   * Dapat diubah selama tagihan belum terbit; temuan ditagih yang invoicenya sudah di-void boleh diputuskan ulang.
   */
  router.post(
    '/damage-findings/:id/decision',
    requireCapability('damage.decide'),
    async (req, res) => {
      const id = parseId(req.params.id);
      const input = damageDecisionSchema.parse(req.body);
      const user = currentUser(req);
      await db.$transaction(async (tx) => {
        const before = await loadFinding(tx, id);
        const now = new Date();
        const decidable: Prisma.DamageFindingWhereInput = {
          id,
          OR: [
            { status: { in: ['PENDING', 'WAIVED'] } },
            { status: 'BILLED', invoice: { status: 'VOID' } },
          ],
        };
        if (input.decision === 'WAIVE') {
          const claimed = await tx.damageFinding.updateMany({
            where: decidable,
            data: {
              status: 'WAIVED',
              amount: null,
              invoiceId: null,
              decisionReason: input.reason,
              decidedBy: user.id,
              decidedAt: now,
            },
          });
          if (claimed.count === 0) {
            throw new HttpError(
              409,
              'DAMAGE_ALREADY_BILLED',
              'Tagihan sudah terbit; void invoice dulu untuk mengubah',
            );
          }
        } else {
          const claimed = await tx.damageFinding.updateMany({
            where: decidable,
            data: {
              status: 'BILLED',
              amount: BigInt(input.amount),
              invoiceId: null,
              decisionReason: input.note ?? null,
              decidedBy: user.id,
              decidedAt: now,
            },
          });
          if (claimed.count === 0) {
            throw new HttpError(
              409,
              'DAMAGE_ALREADY_BILLED',
              'Tagihan sudah terbit; void invoice dulu untuk mengubah',
            );
          }
          const subject = before.asset?.code ?? before.product.name;
          const invoice = await issueDamageInvoice(
            tx,
            {
              orderId: before.orderId,
              orderNumber: before.order.number,
              amount: BigInt(input.amount),
              dueDate: input.dueDate ? new Date(`${input.dueDate}T00:00:00.000Z`) : todayWib(),
              note: `Tagihan ${before.kind === 'MISSING' ? 'kehilangan' : 'kerusakan'} ${subject}`,
            },
            user.id,
          );
          if (!invoice) throw new HttpError(500, 'INTERNAL', 'Invoice kerusakan gagal dibuat');
          await tx.damageFinding.update({ where: { id }, data: { invoiceId: invoice.id } });
        }
        await writeAudit(tx, req, {
          action: 'damage.decide',
          entity: 'damage_finding',
          entityId: id,
          before: {
            status: before.status,
            amount: before.amount === null ? null : Number(before.amount),
          },
          after:
            input.decision === 'BILL'
              ? { status: 'BILLED', amount: input.amount, note: input.note ?? null }
              : { status: 'WAIVED', reason: input.reason },
        });
      });
      res.json({ data: await respond(id) });
    },
  );

  return router;
}
