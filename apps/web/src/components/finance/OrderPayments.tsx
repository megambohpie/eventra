import { useState } from 'react';
import { mdiCash, mdiCashRefund } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { getInvoice, listInvoices } from '@eventra/api-client';
import type { InvoiceDto } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { InvoiceStateBadge, PaymentStatusBadge } from '@/components/finance/badges';
import { PaymentModal } from '@/components/finance/InvoiceModals';
import { RefundModal } from '@/components/orders/CancelOrderModals';
import { Button } from '@/components/ui/Button';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { useResource } from '@/hooks/useResource';
import { formatDateTime, formatRupiah } from '@/lib/format';

/** Invoice aktif sebuah pesanan beserta riwayat pembayarannya. */
async function loadOrderInvoices(orderId: string): Promise<InvoiceDto[]> {
  const page = await listInvoices(api, { orderId, pageSize: 100 });
  const active = page.items.filter((i) => i.status === 'ISSUED');
  return Promise.all(active.map((i) => getInvoice(api, i.id)));
}

/**
 * Bagian pembayaran di detail pesanan: total, dibayar, sisa, tagihan (utama, perpanjangan, denda)
 * dan riwayatnya. Koreksi (void/konfirmasi) dilakukan di halaman invoice. `version` berubah bila
 * pesanan berubah sehingga data dimuat ulang.
 */
export function OrderPayments({
  orderId,
  version,
  cancelled,
}: {
  orderId: string;
  version: string;
  /** Pesanan batal: tampilkan pengembalian dan sisa tagihan yang ditutup. */
  cancelled: boolean;
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const [paying, setPaying] = useState<InvoiceDto | null>(null);
  const [refunding, setRefunding] = useState(false);
  const { data, reload } = useResource(
    () => loadOrderInvoices(orderId),
    `order-payments-${orderId}-${version}`,
  );

  // Belum ada tagihan (belum disetujui atau nilai nol): tidak ada yang ditampilkan.
  if (!data || data.length === 0) return null;

  const sum = (pick: (i: InvoiceDto) => number) => data.reduce((n, i) => n + pick(i), 0);
  const payments = data
    .flatMap((invoice) => invoice.payments.map((p) => ({ ...p, invoiceNumber: invoice.number })))
    .sort((a, b) => b.paidAt.localeCompare(a.paidAt));
  const summary: [string, number][] = [
    [t('finance.total'), sum((i) => i.total)],
    [t('finance.paid'), sum((i) => i.paid)],
    [t('finance.outstanding'), sum((i) => i.outstanding)],
  ];
  const refunded = sum((i) => i.refunded);
  const writtenOff = sum((i) => i.writtenOff);
  if (cancelled) {
    summary.push([t('finance.refundedTotal'), refunded], [t('finance.writtenOff'), writtenOff]);
  }
  // Pengembalian harus tetap lebih kecil dari uang yang diterima.
  const maxRefund = Math.max(0, sum((i) => i.paid) - refunded - 1);

  return (
    <PageCard>
      <PageHeader title={t('finance.payments')}>
        {cancelled && can('finance.write') && maxRefund > 0 && (
          <Button
            size="sm"
            variant="secondary"
            icon={mdiCashRefund}
            onClick={() => setRefunding(true)}
          >
            {t('orders.cancel.refundTitle')}
          </Button>
        )}
      </PageHeader>
      <dl className="ev-dl">
        {summary.map(([label, value]) => (
          <div key={label} className="ev-dl__row">
            <dt className="ev-dl__term">{label}</dt>
            <dd className="ev-dl__desc">{formatRupiah(value)}</dd>
          </div>
        ))}
      </dl>

      <div className="ev-table-wrap">
        <table className="table">
          <thead className="ev-table__head">
            <tr>
              <th>{t('finance.number')}</th>
              <th>{t('finance.total')}</th>
              <th>{t('finance.outstanding')}</th>
              <th>{t('common.status')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.map((invoice) => (
              <tr key={invoice.id} className="ev-table__row">
                <td>
                  <Link className="ev-link" to={`/invoices/${invoice.id}`}>
                    {invoice.number}
                  </Link>
                  {invoice.kind !== 'BASE' && (
                    <span className="ev-table__hint ev-table__hint--block">
                      {t(
                        invoice.kind === 'LATE_FEE'
                          ? 'finance.lateFeeInvoice'
                          : 'finance.extensionInvoice',
                      )}
                    </span>
                  )}
                </td>
                <td>{formatRupiah(invoice.total)}</td>
                <td>{formatRupiah(invoice.outstanding)}</td>
                <td>
                  <InvoiceStateBadge state={invoice.paymentState} />
                </td>
                <td className="ev-table__actions">
                  {can('finance.write') && invoice.payableRent + invoice.payableDeposit > 0 && (
                    <Button
                      size="xs"
                      variant="primary"
                      icon={mdiCash}
                      onClick={() => setPaying(invoice)}
                    >
                      {t('finance.recordPayment')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="ev-table-wrap">
        <table className="table">
          <thead className="ev-table__head">
            <tr>
              <th>{t('finance.paidAt')}</th>
              <th>{t('finance.number')}</th>
              <th>{t('finance.method')}</th>
              <th>{t('finance.amount')}</th>
              <th>{t('common.status')}</th>
            </tr>
          </thead>
          <tbody>
            {payments.map((p) => (
              <tr key={p.id} className="ev-table__row">
                <td>{formatDateTime(p.paidAt)}</td>
                <td>{p.invoiceNumber}</td>
                <td>
                  {t(`finance.methods.${p.method}`)}
                  {p.reference && (
                    <span className="ev-table__hint ev-table__hint--block">{p.reference}</span>
                  )}
                </td>
                <td>{formatRupiah(p.amount)}</td>
                <td>
                  <PaymentStatusBadge status={p.status} />
                </td>
              </tr>
            ))}
            {payments.length === 0 && (
              <tr>
                <td colSpan={5} className="ev-table__empty">
                  {t('finance.noPayments')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {refunding && (
        <RefundModal
          orderId={orderId}
          max={maxRefund}
          onClose={() => setRefunding(false)}
          onDone={reload}
        />
      )}
      {paying && (
        <PaymentModal invoice={paying} onClose={() => setPaying(null)} onChanged={reload} />
      )}
    </PageCard>
  );
}
