import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { listTransfers } from '@eventra/api-client';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { TransferStatusBadge } from '@/components/transfers/badges';
import { useResource } from '@/hooks/useResource';

/**
 * Penanda di atas detail pesanan: pesanan ini memerlukan aset dari event lain (transfer masuk)
 * dan/atau menyerahkan aset ke event lain (transfer keluar), lengkap dengan statusnya.
 */
export function OrderTransferNotice({ orderId }: { orderId: string }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const allowed = can('transfer.read');
  const transfers = useResource(
    () => (allowed ? listTransfers(api, { orderId, pageSize: 50 }) : Promise.resolve(undefined)),
    `order-transfers-${orderId}`,
  );
  const active = (transfers.data?.items ?? []).filter((tr) => tr.status !== 'CANCELLED');
  const incoming = active.filter((tr) => tr.to.id === orderId);
  const outgoing = active.filter((tr) => tr.from.id === orderId);
  if (!allowed || active.length === 0) return null;

  const row = (tr: (typeof active)[number], dir: 'IN' | 'OUT') => (
    <li key={`${tr.id}|${dir}`} className="flex flex-wrap items-center gap-2">
      <Link className="ev-link" to={`/transfers/${tr.id}`}>
        {tr.number}
      </Link>
      <span>
        {tr.lines.map((l) => `${l.productName} × ${l.quantity} ${l.unitLabel}`).join(', ')} ·{' '}
        {t(dir === 'IN' ? 'transfers.incoming' : 'transfers.outgoing', {
          order: dir === 'IN' ? tr.from.number : tr.to.number,
        })}
      </span>
      <TransferStatusBadge status={tr.status} />
    </li>
  );

  const waiting = incoming.some((tr) => tr.status !== 'RECEIVED');
  return (
    <>
      {incoming.length > 0 && (
        <div
          role="alert"
          className={`alert ${waiting ? 'alert-warning' : 'alert-success'} ev-notice`}
          data-testid="order-transfer-in"
        >
          <div className="grid gap-1">
            <strong>{t('transfers.needsTitle')}</strong>
            <span>{t(waiting ? 'transfers.needsWaiting' : 'transfers.needsDone')}</span>
            <ul className="grid gap-1">{incoming.map((tr) => row(tr, 'IN'))}</ul>
          </div>
        </div>
      )}
      {outgoing.length > 0 && (
        <div role="alert" className="alert alert-info ev-notice" data-testid="order-transfer-out">
          <div className="grid gap-1">
            <strong>{t('transfers.givesTitle')}</strong>
            <ul className="grid gap-1">{outgoing.map((tr) => row(tr, 'OUT'))}</ul>
          </div>
        </div>
      )}
    </>
  );
}
