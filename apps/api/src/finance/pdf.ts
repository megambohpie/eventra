import PDFDocument from 'pdfkit';
import type { InvoiceDto } from '@eventra/shared';

export interface InvoicePdfInput {
  invoice: InvoiceDto;
  customer: { name: string; phone: string | null; address: string | null };
  order: { number: string; eventLocation: string; startDate: string; endDate: string };
  printedAt: Date;
  printedBy: string;
}

const MARGIN = 40;
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const CONTENT_W = PAGE_W - MARGIN * 2;

const dateTime = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dateOnly = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});
const rupiah = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });

const fmtTime = (iso: string): string => `${dateTime.format(new Date(iso))} WIB`;
const fmtDate = (day: string): string => dateOnly.format(new Date(`${day}T00:00:00.000Z`));
const fmtRp = (n: number): string => `Rp ${rupiah.format(n)}`;

const STATE_ID: Record<string, string> = {
  UNPAID: 'BELUM DIBAYAR',
  PARTIAL: 'DIBAYAR SEBAGIAN',
  PAID: 'LUNAS',
  OVERDUE: 'TERLAMBAT',
  VOID: 'DIBATALKAN',
};
const PURPOSE_ID: Record<string, string> = { RENT: 'Sewa', DEPOSIT: 'Deposit' };
const METHOD_ID: Record<string, string> = {
  CASH: 'Tunai',
  BANK_TRANSFER: 'Transfer bank',
  GATEWAY: 'Gateway',
  OTHER: 'Lainnya',
};
const PAYMENT_STATUS_ID: Record<string, string> = {
  PENDING: 'Menunggu',
  SUCCEEDED: 'Diterima',
  FAILED: 'Ditolak',
  VOIDED: 'Dibatalkan',
};

/** Satu dokumen cetak: invoice, riwayat pembayaran, dan sisa tagihan (snapshot data saat dicetak). */
export async function buildInvoicePdf(input: InvoicePdfInput): Promise<Buffer> {
  const { invoice: inv, customer, order } = input;
  const doc = new PDFDocument({
    size: 'A4',
    margin: MARGIN,
    bufferPages: true,
    info: { Title: inv.number, Author: 'Eventra' },
  });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const ensure = (height: number) => {
    if (doc.y + height > PAGE_H - MARGIN - 20) doc.addPage();
  };
  const rule = () => {
    doc
      .moveTo(MARGIN, doc.y)
      .lineTo(MARGIN + CONTENT_W, doc.y)
      .lineWidth(0.5)
      .stroke('#999999');
    doc.moveDown(0.4);
  };
  const section = (title: string) => {
    ensure(40);
    doc.moveDown(0.6);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#000000').text(title, MARGIN, doc.y);
    rule();
  };
  /** Pasangan label–nilai; nilai rata kiri pada kolom kedua. */
  const pair = (label: string, value: string, bold = false) => {
    ensure(16);
    const y = doc.y;
    doc.font('Helvetica').fontSize(9.5).fillColor('#555555').text(label, MARGIN, y, { width: 130 });
    doc
      .font(bold ? 'Helvetica-Bold' : 'Helvetica')
      .fillColor('#000000')
      .text(value, MARGIN + 135, y, { width: CONTENT_W - 135 });
  };
  /** Baris jumlah: label di kiri, nominal rata kanan. */
  const amountRow = (label: string, value: string, bold = false) => {
    ensure(16);
    const y = doc.y;
    doc
      .font(bold ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(bold ? 10.5 : 9.5)
      .fillColor('#000000');
    doc.text(label, MARGIN, y, { width: CONTENT_W - 130 });
    doc.text(value, MARGIN + CONTENT_W - 130, y, { width: 130, align: 'right' });
    doc.y = y + (bold ? 16 : 14);
  };

  // Kepala dokumen
  doc.font('Helvetica-Bold').fontSize(18).fillColor('#000000').text('EVENTRA', MARGIN, MARGIN);
  doc
    .font('Helvetica-Bold')
    .fontSize(13)
    .text('INVOICE & RINCIAN PEMBAYARAN', MARGIN, doc.y + 2);
  doc
    .font('Helvetica')
    .fontSize(10)
    .text(`No. ${inv.number}`, MARGIN, doc.y + 2);
  doc.text(`Diterbitkan: ${fmtTime(inv.issuedAt)}`, MARGIN, doc.y);
  doc.text(`Jatuh tempo: ${fmtDate(inv.dueDate)}`, MARGIN, doc.y);
  doc
    .font('Helvetica-Bold')
    .fontSize(12)
    .text(STATE_ID[inv.paymentState] ?? inv.paymentState, MARGIN, doc.y + 4);
  if (inv.overdueDays > 0) {
    doc.font('Helvetica').fontSize(9.5).text(`Terlambat ${inv.overdueDays} hari`, MARGIN, doc.y);
  }
  if (inv.voidReason) {
    doc
      .font('Helvetica-Oblique')
      .fontSize(9.5)
      .text(`Dibatalkan: ${inv.voidReason}`, MARGIN, doc.y);
  }

  section('Pelanggan & pesanan');
  pair('Pelanggan', customer.name);
  if (customer.phone) pair('No. HP', customer.phone);
  if (customer.address) pair('Alamat', customer.address);
  pair('No. pesanan', order.number);
  pair('Lokasi acara', order.eventLocation);
  pair('Periode sewa', `${fmtDate(order.startDate)} – ${fmtDate(order.endDate)}`);
  if (inv.note) pair('Catatan', inv.note);

  section('Rincian tagihan');
  amountRow('Sewa (pendapatan)', fmtRp(inv.rentAmount));
  amountRow('Deposit (dikembalikan, bukan pendapatan)', fmtRp(inv.depositAmount));
  amountRow('Total tagihan', fmtRp(inv.total), true);

  section('Riwayat pembayaran');
  const cols = [
    { title: 'Tanggal', w: 95 },
    { title: 'Tujuan', w: 50 },
    { title: 'Metode', w: 70 },
    { title: 'Referensi', w: 120 },
    { title: 'Status', w: 55 },
    { title: 'Nominal', w: 125 },
  ];
  const drawHeader = () => {
    const y = doc.y;
    doc.rect(MARGIN, y - 2, CONTENT_W, 16).fill('#e5e7eb');
    doc.fillColor('#000000').font('Helvetica-Bold').fontSize(8.5);
    let x = MARGIN;
    for (const c of cols) {
      doc.text(c.title, x + 2, y + 1, {
        width: c.w - 4,
        lineBreak: false,
        align: c.title === 'Nominal' ? 'right' : 'left',
      });
      x += c.w;
    }
    doc.y = y + 18;
    doc.font('Helvetica').fontSize(8.5);
  };
  drawHeader();
  if (inv.payments.length === 0) {
    doc.fillColor('#555555').text('Belum ada pembayaran.', MARGIN + 2, doc.y);
    doc.fillColor('#000000').moveDown(0.3);
  }
  for (const p of inv.payments) {
    const cells = [
      fmtTime(p.paidAt),
      PURPOSE_ID[p.purpose] ?? p.purpose,
      METHOD_ID[p.method] ?? p.method,
      [p.reference, p.voidReason ? `(${p.voidReason})` : null].filter(Boolean).join(' ') || '-',
      PAYMENT_STATUS_ID[p.status] ?? p.status,
      fmtRp(p.amount),
    ];
    let h = 11;
    cells.forEach((cell, i) => {
      h = Math.max(h, doc.heightOfString(cell, { width: (cols[i]?.w ?? 80) - 4 }));
    });
    h = Math.ceil(h) + 5;
    if (doc.y + h > PAGE_H - MARGIN - 20) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    let x = MARGIN;
    doc.fillColor(p.status === 'SUCCEEDED' ? '#000000' : '#777777');
    cells.forEach((cell, i) => {
      const w = cols[i]?.w ?? 80;
      doc.text(cell, x + 2, y, { width: w - 4, align: i === cells.length - 1 ? 'right' : 'left' });
      x += w;
    });
    doc
      .moveTo(MARGIN, y + h - 2)
      .lineTo(MARGIN + CONTENT_W, y + h - 2)
      .lineWidth(0.3)
      .stroke('#cccccc');
    doc.y = y + h;
  }
  doc.fillColor('#000000');

  section('Ringkasan tagihan');
  amountRow('Total tagihan', fmtRp(inv.total));
  amountRow('Sudah diterima', fmtRp(inv.paid));
  if (inv.pending > 0) amountRow('Menunggu konfirmasi', fmtRp(inv.pending));
  if (inv.refunded > 0) amountRow('Dikembalikan', fmtRp(inv.refunded));
  if (inv.settledAt) amountRow('Sisa ditutup (pesanan batal)', fmtRp(inv.writtenOff));
  amountRow('Sisa tagihan (piutang)', fmtRp(inv.outstanding), true);
  if (inv.outstanding > 0) {
    doc.moveDown(0.2);
    amountRow(`  – Sisa sewa`, fmtRp(inv.outstandingRent));
    amountRow(`  – Sisa deposit`, fmtRp(inv.outstandingDeposit));
  }

  // Footer pada setiap halaman
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    doc
      .font('Helvetica')
      .fontSize(7.5)
      .fillColor('#777777')
      .text(
        `Dicetak ${fmtTime(input.printedAt.toISOString())} oleh ${input.printedBy} · ${inv.number} · Halaman ${i + 1}/${range.count}`,
        MARGIN,
        PAGE_H - MARGIN + 6,
        { width: CONTENT_W, align: 'center', lineBreak: false },
      );
  }

  doc.end();
  return done;
}
