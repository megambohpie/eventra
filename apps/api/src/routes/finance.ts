import { Router } from 'express';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  ACTIVE_ORDER_STATUSES,
  INVOICEABLE_ORDER_STATUSES,
  dpWaiverSchema,
  invoiceCreateSchema,
  invoiceListQuerySchema,
  invoiceVoidSchema,
  lateFeePolicySchema,
  lateFeeWaiveSchema,
  paymentCreateSchema,
  paymentPolicySchema,
  type PaymentPolicyDto,
  paymentReasonSchema,
  reminderInputSchema,
  revenueQuerySchema,
  type InvoiceDto,
  type InvoiceSummaryDto,
  type LateFeeDto,
  type LateFeePolicyDto,
  type Page,
  type ReceivableItemDto,
  type ReceivablesReportDto,
  type RevenueGroup,
  type RevenuePointDto,
  type RevenueReportDto,
} from '@eventra/shared';
import { writeAudit } from '../audit';
import { currentUser, requireCapability } from '../auth/middleware';
import { buildInvoicePdf } from '../finance/pdf';
import { dateOnlyToDate } from '../assets/service';
import { HttpError } from '../errors';
import { parseId } from '../http';
import {
  balanceOf,
  getDpPercent,
  getDpStatus,
  getLateFeePolicy,
  setLateFeePolicy,
  toLateFeeDto,
  setDpPercent,
  invoiceInclude,
  isoDay,
  loadInvoice,
  lockInvoice,
  nextInvoiceNumber,
  recordReminder,
  settlePayment,
  toInvoiceDto,
  toInvoiceSummary,
} from '../finance/service';

const DAY_MS = 86_400_000;
/** Toleransi jam perangkat: pembayaran tidak boleh dicatat di masa depan. */
const FUTURE_SKEW_MS = 5 * 60_000;

const WIB_OFFSET_MS = 7 * 3_600_000;

/** Tanggal pilihan pengguna (WIB) digabung dengan jam server saat ini (WIB); tanpa tanggal = sekarang. */
function paidAtFromDate(date: string | undefined, now = new Date()): Date {
  if (!date) return now;
  const timeOfDay = (now.getTime() + WIB_OFFSET_MS) % DAY_MS;
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + timeOfDay - WIB_OFFSET_MS);
}

const periodOf = (day: string, group: RevenueGroup): string =>
  group === 'year' ? day.slice(0, 4) : group === 'month' ? day.slice(0, 7) : day;

/** Semua periode dari `from` hingga `to` (termasuk yang kosong) agar grafik tidak berlubang. */
function periods(from: string, to: string, group: RevenueGroup): string[] {
  const out = new Set<string>();
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    out.add(periodOf(new Date(t).toISOString().slice(0, 10), group));
  }
  return [...out];
}

export function financeRouter(db: PrismaClient): Router {
  const router = Router();
  const today = () => isoDay(new Date());

  const respond = async (id: string): Promise<InvoiceDto> =>
    toInvoiceDto(db, await loadInvoice(db, id), today());

  // ---------- Invoice ----------

  router.get('/invoices', requireCapability('finance.read'), async (req, res) => {
    const q = invoiceListQuerySchema.parse(req.query);
    const and: Prisma.InvoiceWhereInput[] = [];
    if (q.orderId) and.push({ orderId: q.orderId });
    if (q.state === 'VOID') and.push({ status: 'VOID' });
    else if (q.state) and.push({ status: 'ISSUED' });
    if (q.q) {
      and.push({
        OR: [
          { number: { contains: q.q, mode: 'insensitive' } },
          { order: { number: { contains: q.q, mode: 'insensitive' } } },
          { order: { customer: { name: { contains: q.q, mode: 'insensitive' } } } },
        ],
      });
    }
    const now = today();
    // Status pembayaran diturunkan dari pembayaran diterima, jadi disaring setelah dihitung.
    const rows = await db.invoice.findMany({
      where: { AND: and },
      include: invoiceInclude,
      orderBy: [{ issuedAt: 'desc' }],
    });
    const all = rows
      .map((r) => toInvoiceSummary(r, now))
      .filter((i) => !q.state || i.paymentState === q.state);
    const data: Page<InvoiceSummaryDto> = {
      items: all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
      total: all.length,
      page: q.page,
      pageSize: q.pageSize,
    };
    res.json({ data });
  });

  router.get('/invoices/:id', requireCapability('finance.read'), async (req, res) => {
    res.json({ data: await respond(parseId(req.params.id)) });
  });

  /** Cetak satu dokumen: invoice + riwayat pembayaran + sisa tagihan. */
  router.get('/invoices/:id/pdf', requireCapability('finance.read'), async (req, res) => {
    const id = parseId(req.params.id);
    const row = await loadInvoice(db, id);
    const invoice = await toInvoiceDto(db, row, today());
    const order = await db.order.findUniqueOrThrow({
      where: { id: row.orderId },
      select: {
        number: true,
        eventLocation: true,
        startDate: true,
        endDate: true,
        customer: { select: { name: true, phone: true, address: true } },
      },
    });
    const user = currentUser(req);
    const pdf = await buildInvoicePdf({
      invoice,
      customer: order.customer,
      order: {
        number: order.number,
        eventLocation: order.eventLocation,
        startDate: isoDay(order.startDate),
        endDate: isoDay(order.endDate),
      },
      printedAt: new Date(),
      printedBy: user.name,
    });
    await writeAudit(db, req, {
      action: 'invoice.pdf',
      entity: 'invoice',
      entityId: id,
      after: { number: invoice.number },
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${invoice.number}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  });

  /** Terbitkan invoice dari nilai pesanan (snapshot sewa + deposit); satu invoice aktif per pesanan. */
  router.post('/invoices', requireCapability('finance.write'), async (req, res) => {
    const input = invoiceCreateSchema.parse(req.body);
    const user = currentUser(req);
    const id = await db.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id: input.orderId } });
      if (!order) throw new HttpError(400, 'INVALID_REFERENCE', 'Pesanan tidak ditemukan');
      if (!(INVOICEABLE_ORDER_STATUSES as readonly string[]).includes(order.status)) {
        throw new HttpError(
          409,
          'ORDER_NOT_INVOICEABLE',
          `Pesanan berstatus ${order.status}; invoice hanya untuk pesanan yang menahan stok atau selesai`,
        );
      }
      const active = await tx.invoice.findFirst({
        where: { orderId: order.id, status: 'ISSUED', kind: 'BASE' },
        select: { number: true },
      });
      if (active) {
        throw new HttpError(
          409,
          'INVOICE_EXISTS',
          `Pesanan ini sudah punya invoice aktif (${active.number})`,
        );
      }
      if (order.subtotal + order.depositTotal <= 0n) {
        throw new HttpError(409, 'NOTHING_TO_INVOICE', 'Nilai pesanan nol; tidak ada yang ditagih');
      }
      const invoice = await tx.invoice.create({
        data: {
          number: await nextInvoiceNumber(tx),
          orderId: order.id,
          rentAmount: order.subtotal,
          depositAmount: order.depositTotal,
          dueDate: input.dueDate ? dateOnlyToDate(input.dueDate) : order.startDate,
          note: input.note ?? null,
          createdBy: user.id,
        },
      });
      await writeAudit(tx, req, {
        action: 'invoice.create',
        entity: 'invoice',
        entityId: invoice.id,
        after: {
          number: invoice.number,
          orderNumber: order.number,
          rentAmount: invoice.rentAmount,
          depositAmount: invoice.depositAmount,
          dueDate: isoDay(invoice.dueDate),
        },
      });
      return invoice.id;
    });
    res.status(201).json({ data: await respond(id) });
  });

  /** Batalkan invoice (mis. salah nominal) lalu terbitkan ulang. Ditolak bila sudah ada pembayaran aktif. */
  router.post('/invoices/:id/void', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = invoiceVoidSchema.parse(req.body);
    await db.$transaction(async (tx) => {
      await lockInvoice(tx, id);
      const invoice = await tx.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      if (invoice.status !== 'ISSUED') {
        throw new HttpError(409, 'INVALID_INVOICE_STATE', 'Invoice sudah dibatalkan');
      }
      if (invoice.payments.some((p) => p.status === 'SUCCEEDED' || p.status === 'PENDING')) {
        throw new HttpError(
          409,
          'INVOICE_HAS_PAYMENTS',
          'Batalkan (void) pembayaran invoice ini terlebih dahulu',
        );
      }
      await tx.invoice.update({
        where: { id },
        data: { status: 'VOID', voidedAt: new Date(), voidReason: reason },
      });
      await writeAudit(tx, req, {
        action: 'invoice.void',
        entity: 'invoice',
        entityId: id,
        before: { status: 'ISSUED' },
        after: { status: 'VOID', reason },
      });
    });
    res.json({ data: await respond(id) });
  });

  /** Kirim pengingat manual (dicatat; pemegang akses keuangan diberi notifikasi dalam aplikasi). */
  router.post('/invoices/:id/remind', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { note } = reminderInputSchema.parse(req.body ?? {});
    const user = currentUser(req);
    await db.$transaction(async (tx) => {
      const row = await loadInvoice(tx, id);
      if (row.status !== 'ISSUED' || balanceOf(row, today()).outstanding === 0) {
        throw new HttpError(409, 'NOTHING_OUTSTANDING', 'Invoice tidak memiliki sisa tagihan');
      }
      await recordReminder(tx, row, 'MANUAL', user.id, note, today());
      await writeAudit(tx, req, {
        action: 'invoice.remind',
        entity: 'invoice',
        entityId: id,
        after: { number: row.number },
      });
    });
    res.json({ data: await respond(id) });
  });

  // ---------- Kebijakan DP ----------

  router.get('/settings/payment-policy', requireCapability('finance.read'), async (_req, res) => {
    const data: PaymentPolicyDto = { dpMinPercent: await getDpPercent(db) };
    res.json({ data });
  });

  /** Owner mengatur persen DP minimum (0–100; 0 = tanpa syarat DP). */
  router.put('/settings/payment-policy', requireCapability('finance.policy'), async (req, res) => {
    const input = paymentPolicySchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const before = await getDpPercent(tx);
      await setDpPercent(tx, input.dpMinPercent, currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'settings.payment_policy',
        entity: 'settings',
        before: { dpMinPercent: before },
        after: { dpMinPercent: input.dpMinPercent },
      });
    });
    const data: PaymentPolicyDto = { dpMinPercent: await getDpPercent(db) };
    res.json({ data });
  });

  router.get('/orders/:id/dp', requireCapability('finance.read'), async (req, res) => {
    res.json({ data: await getDpStatus(db, parseId(req.params.id)) });
  });

  /** Owner mengizinkan barang keluar tanpa DP minimum (alasan wajib, tercatat di pesanan dan audit). */
  router.post('/orders/:id/dp-waiver', requireCapability('finance.policy'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = dpWaiverSchema.parse(req.body);
    const user = currentUser(req);
    await db.$transaction(async (tx) => {
      const order = await tx.order.findUnique({ where: { id }, select: { status: true } });
      if (!order) throw new HttpError(404, 'NOT_FOUND', 'Pesanan tidak ditemukan');
      if (order.status !== 'CONFIRMED' && order.status !== 'SCHEDULED') {
        throw new HttpError(
          409,
          'INVALID_ORDER_STATE',
          'Izin tanpa DP hanya untuk pesanan terkonfirmasi/terjadwal',
        );
      }
      await tx.order.update({
        where: { id },
        data: { dpWaivedAt: new Date(), dpWaivedBy: user.id, dpWaiveReason: reason },
      });
      await writeAudit(tx, req, {
        action: 'order.dp_waiver',
        entity: 'order',
        entityId: id,
        after: { reason },
      });
    });
    res.json({ data: await getDpStatus(db, id) });
  });

  // ---------- Denda keterlambatan ----------

  router.get('/settings/late-fee-policy', requireCapability('finance.read'), async (_req, res) => {
    const data: LateFeePolicyDto = await getLateFeePolicy(db);
    res.json({ data });
  });

  /** Owner mengaktifkan/menonaktifkan denda dan mengatur persen per hari + toleransi. */
  router.put('/settings/late-fee-policy', requireCapability('finance.policy'), async (req, res) => {
    const input = lateFeePolicySchema.parse(req.body);
    await db.$transaction(async (tx) => {
      const before = await getLateFeePolicy(tx);
      await setLateFeePolicy(tx, input, currentUser(req).id);
      await writeAudit(tx, req, {
        action: 'settings.late_fee_policy',
        entity: 'settings',
        before,
        after: input,
      });
    });
    const data: LateFeePolicyDto = await getLateFeePolicy(db);
    res.json({ data });
  });

  router.get('/orders/:id/late-fees', requireCapability('finance.read'), async (req, res) => {
    const rows = await db.lateFee.findMany({
      where: { orderId: parseId(req.params.id) },
      orderBy: { createdAt: 'asc' },
    });
    const data: LateFeeDto[] = rows.map(toLateFeeDto);
    res.json({ data });
  });

  /** Owner menghapuskan denda (alasan wajib). Nominal tidak diubah; status jadi WAIVED + audit. */
  router.post('/late-fees/:id/waive', requireCapability('finance.policy'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = lateFeeWaiveSchema.parse(req.body);
    const user = currentUser(req);
    const row = await db.$transaction(async (tx) => {
      const fee = await tx.lateFee.findUnique({ where: { id } });
      if (!fee) throw new HttpError(404, 'NOT_FOUND', 'Denda tidak ditemukan');
      if (fee.status === 'WAIVED') {
        throw new HttpError(409, 'LATE_FEE_ALREADY_WAIVED', 'Denda sudah dihapuskan');
      }
      if (fee.invoiceId) {
        await lockInvoice(tx, fee.invoiceId);
        const inv = await tx.invoice.findUniqueOrThrow({
          where: { id: fee.invoiceId },
          include: { payments: true },
        });
        if (inv.payments.some((p) => p.status === 'SUCCEEDED' || p.status === 'PENDING')) {
          throw new HttpError(
            409,
            'INVOICE_HAS_PAYMENTS',
            'Batalkan (void) pembayaran invoice denda ini terlebih dahulu',
          );
        }
        if (inv.status === 'ISSUED') {
          await tx.invoice.update({
            where: { id: inv.id },
            data: {
              status: 'VOID',
              voidedAt: new Date(),
              voidReason: `Denda dihapuskan: ${reason}`,
            },
          });
          await writeAudit(tx, req, {
            action: 'invoice.void',
            entity: 'invoice',
            entityId: inv.id,
            before: { status: 'ISSUED' },
            after: { status: 'VOID', reason, lateFeeId: id },
          });
        }
      }
      const updated = await tx.lateFee.update({
        where: { id },
        data: { status: 'WAIVED', waivedAt: new Date(), waivedBy: user.id, waiveReason: reason },
      });
      await writeAudit(tx, req, {
        action: 'late_fee.waive',
        entity: 'late_fee',
        entityId: id,
        before: { status: fee.status, amount: Number(fee.amount) },
        after: { status: 'WAIVED', reason },
      });
      return updated;
    });
    const data: LateFeeDto = toLateFeeDto(row);
    res.json({ data });
  });

  // ---------- Pembayaran ----------

  /**
   * Catat pembayaran. Tunai/transfer/lainnya dicatat oleh admin yang telah memverifikasi uangnya (langsung
   * SUCCEEDED); GATEWAY menunggu konfirmasi (PENDING). Nominal dibatasi sisa tagihan per tujuan (sewa/deposit)
   * termasuk pembayaran yang masih PENDING.
   */
  router.post('/invoices/:id/payments', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const input = paymentCreateSchema.parse(req.body);
    const user = currentUser(req);
    const paidAt = paidAtFromDate(input.paidAt);
    if (paidAt.getTime() > Date.now() + FUTURE_SKEW_MS) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'Waktu pembayaran tidak boleh di masa depan', {
        paidAt: ['Waktu pembayaran tidak boleh di masa depan'],
      });
    }
    await db.$transaction(async (tx) => {
      await lockInvoice(tx, id);
      const row = await loadInvoice(tx, id);
      if (row.status !== 'ISSUED') {
        throw new HttpError(409, 'INVALID_INVOICE_STATE', 'Invoice sudah dibatalkan');
      }
      const b = balanceOf(row, today());
      // Lunas sekaligus: sisa sewa dan sisa deposit dicatat sebagai dua baris agar pendapatan sewa
      // tetap terpisah dari deposit.
      const lines: { purpose: 'RENT' | 'DEPOSIT'; amount: number }[] =
        input.purpose === 'FULL'
          ? [
              { purpose: 'RENT' as const, amount: b.payableRent },
              { purpose: 'DEPOSIT' as const, amount: b.payableDeposit },
            ].filter((l) => l.amount > 0)
          : [{ purpose: input.purpose, amount: input.amount ?? 0 }];
      if (lines.length === 0) {
        throw new HttpError(409, 'NOTHING_OUTSTANDING', 'Invoice tidak memiliki sisa tagihan');
      }
      for (const line of lines) {
        const payable = line.purpose === 'RENT' ? b.payableRent : b.payableDeposit;
        if (line.amount > payable) {
          throw new HttpError(
            409,
            'OVERPAYMENT',
            `Nominal melebihi sisa tagihan ${line.purpose === 'RENT' ? 'sewa' : 'deposit'} (${payable})`,
          );
        }
      }
      const confirmed = input.method !== 'GATEWAY';
      for (const line of lines) {
        const payment = await tx.payment.create({
          data: {
            invoiceId: id,
            purpose: line.purpose,
            method: input.method,
            status: confirmed ? 'SUCCEEDED' : 'PENDING',
            amount: BigInt(line.amount),
            reference: input.reference ?? null,
            note: input.note ?? null,
            paidAt,
            recordedBy: user.id,
            confirmedBy: confirmed ? user.id : null,
            confirmedAt: confirmed ? new Date() : null,
          },
        });
        await writeAudit(tx, req, {
          action: 'payment.create',
          entity: 'payment',
          entityId: payment.id,
          after: {
            invoiceNumber: row.number,
            purpose: payment.purpose,
            method: payment.method,
            status: payment.status,
            amount: payment.amount,
            reference: payment.reference,
            full: input.purpose === 'FULL',
          },
        });
      }
    });
    res.status(201).json({ data: await respond(id) });
  });

  /** Konfirmasi pembayaran PENDING (verifikasi bukti manual atau hasil gateway). */
  router.post('/payments/:id/confirm', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const user = currentUser(req);
    const invoiceId = await db.$transaction(async (tx) => {
      const settled = await settlePayment(tx, id, { status: 'SUCCEEDED' }, user.id);
      await writeAudit(tx, req, {
        action: 'payment.confirm',
        entity: 'payment',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'SUCCEEDED', amount: settled.amount },
      });
      return settled.invoiceId;
    });
    res.json({ data: await respond(invoiceId) });
  });

  router.post('/payments/:id/reject', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = paymentReasonSchema.parse(req.body);
    const user = currentUser(req);
    const invoiceId = await db.$transaction(async (tx) => {
      const settled = await settlePayment(tx, id, { status: 'FAILED', reason }, user.id);
      await writeAudit(tx, req, {
        action: 'payment.reject',
        entity: 'payment',
        entityId: id,
        before: { status: 'PENDING' },
        after: { status: 'FAILED', reason },
      });
      return settled.invoiceId;
    });
    res.json({ data: await respond(invoiceId) });
  });

  /** Koreksi: pembayaran keliru dibatalkan (baris tetap ada dengan alasan; tidak dihapus/diubah nominalnya). */
  router.post('/payments/:id/void', requireCapability('finance.write'), async (req, res) => {
    const id = parseId(req.params.id);
    const { reason } = paymentReasonSchema.parse(req.body);
    const invoiceId = await db.$transaction(async (tx) => {
      const found = await tx.payment.findUnique({ where: { id } });
      if (!found) throw new HttpError(404, 'NOT_FOUND', 'Pembayaran tidak ditemukan');
      await lockInvoice(tx, found.invoiceId);
      const claimed = await tx.payment.updateMany({
        where: { id, status: { in: ['PENDING', 'SUCCEEDED'] } },
        data: { status: 'VOIDED', voidedAt: new Date(), voidReason: reason },
      });
      if (claimed.count === 0) {
        throw new HttpError(409, 'INVALID_PAYMENT_STATE', 'Pembayaran sudah dibatalkan/ditolak');
      }
      await writeAudit(tx, req, {
        action: 'payment.void',
        entity: 'payment',
        entityId: id,
        before: { status: found.status, amount: found.amount },
        after: { status: 'VOIDED', reason },
      });
      return found.invoiceId;
    });
    res.json({ data: await respond(invoiceId) });
  });

  // ---------- Laporan ----------

  /**
   * Pendapatan diterima = pembayaran sewa berstatus SUCCEEDED menurut tanggal diterima (UTC). Deposit
   * dilaporkan terpisah dan tidak pernah masuk pendapatan; tagihan belum dibayar tidak muncul di sini.
   */
  router.get('/reports/revenue', requireCapability('finance.read'), async (req, res) => {
    const q = revenueQuerySchema.parse(req.query);
    const payments = await db.payment.findMany({
      where: {
        status: 'SUCCEEDED',
        paidAt: {
          gte: new Date(`${q.from}T00:00:00.000Z`),
          lt: new Date(Date.parse(`${q.to}T00:00:00.000Z`) + DAY_MS),
        },
      },
      include: { invoice: { select: { dueDate: true } } },
    });
    const series = new Map<string, RevenuePointDto>(
      periods(q.from, q.to, q.groupBy).map((period) => [
        period,
        { period, rentReceived: 0, depositReceived: 0, payments: 0 },
      ]),
    );
    const report: RevenueReportDto = {
      from: q.from,
      to: q.to,
      groupBy: q.groupBy,
      rentReceived: 0,
      depositReceived: 0,
      payments: payments.length,
      latePayments: 0,
      latePaymentsAmount: 0,
      series: [],
    };
    for (const p of payments) {
      const amount = Number(p.amount);
      const point = series.get(periodOf(isoDay(p.paidAt), q.groupBy));
      if (point) point.payments += 1;
      if (p.purpose === 'RENT') {
        report.rentReceived += amount;
        if (point) point.rentReceived += amount;
      } else {
        report.depositReceived += amount;
        if (point) point.depositReceived += amount;
      }
      if (isoDay(p.paidAt) > isoDay(p.invoice.dueDate)) {
        report.latePayments += 1;
        report.latePaymentsAmount += amount;
      }
    }
    report.series = [...series.values()];
    res.json({ data: report });
  });

  /** Piutang aktual per invoice (sisa setelah pembayaran diterima) dan nilai sewa pesanan berjalan. */
  router.get('/reports/receivables', requireCapability('finance.read'), async (_req, res) => {
    const now = today();
    const invoices = await db.invoice.findMany({
      where: { status: 'ISSUED' },
      include: invoiceInclude,
    });
    const open = invoices
      .map((row) => ({ row, dto: toInvoiceSummary(row, now) }))
      .filter((x) => x.dto.outstanding > 0)
      .sort((a, b) => a.dto.dueDate.localeCompare(b.dto.dueDate));
    const pics = await db.orderPic.findMany({
      where: { orderId: { in: open.map((x) => x.row.orderId) }, role: 'CUSTOMER_PIC' },
      orderBy: { createdAt: 'asc' },
    });
    const items: ReceivableItemDto[] = open.map(({ row, dto }) => ({
      ...dto,
      pics: pics
        .filter((p) => p.orderId === row.orderId)
        .map((p) => ({ name: p.name, phone: p.phone })),
    }));
    const active = await db.order.aggregate({
      where: { status: { in: [...ACTIVE_ORDER_STATUSES] } },
      _sum: { subtotal: true },
      _count: { _all: true },
    });
    const overdue = items.filter((i) => i.paymentState === 'OVERDUE');
    const sum = (list: ReceivableItemDto[], pick: (i: ReceivableItemDto) => number) =>
      list.reduce((n, i) => n + pick(i), 0);
    const data: ReceivablesReportDto = {
      summary: {
        asOf: now,
        invoices: items.length,
        totalOutstanding: sum(items, (i) => i.outstanding),
        rentOutstanding: sum(items, (i) => i.outstandingRent),
        depositOutstanding: sum(items, (i) => i.outstandingDeposit),
        overdueInvoices: overdue.length,
        overdueOutstanding: sum(overdue, (i) => i.outstanding),
        activeOrders: active._count._all,
        activeOrderValue: Number(active._sum.subtotal ?? 0n),
      },
      items,
    };
    res.json({ data });
  });

  return router;
}
