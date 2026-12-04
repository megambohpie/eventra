import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { listTransfers } from '@eventra/api-client';
import { TRANSFER_STATUSES, type TransferOrderRef, type TransferStatus } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { TransferStatusBadge } from '@/components/transfers/badges';
import { TransferModal } from '@/components/transfers/TransferModal';
import { Button } from '@/components/ui/Button';
import { Loading } from '@/components/ui/Loading';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Pagination } from '@/components/ui/Pagination';
import { useResource } from '@/hooks/useResource';
import { formatDate } from '@/lib/format';

const PAGE_SIZE = 20;

function OrderCell({ order }: { order: TransferOrderRef }) {
  return (
    <>
      <Link className="ev-link" to={`/orders/${order.id}`}>
        {order.number}
      </Link>
      <span className="ev-table__hint ev-table__hint--block">
        {order.customerName} · {formatDate(order.startDate)}–{formatDate(order.endDate)}
      </span>
    </>
  );
}

/** Daftar transfer antar-event: barang pindah langsung dari event yang selesai ke event berikutnya. */
export function TransfersPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState<TransferStatus | ''>('');
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const { data, loading } = useResource(
    () => listTransfers(api, { status: status || undefined, page, pageSize: PAGE_SIZE }),
    `${status}|${page}`,
  );

  return (
    <PageCard>
      <PageHeader title={t('transfers.title')} subtitle={t('transfers.subtitle')}>
        <select
          className="select select-sm ev-control ev-select--auto"
          aria-label={t('common.status')}
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as TransferStatus | '');
            setPage(1);
          }}
        >
          <option value="">{t('transfers.allStatuses')}</option>
          {TRANSFER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(`transfers.statuses.${s}`)}
            </option>
          ))}
        </select>
        {can('transfer.write') && (
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            {t('transfers.new')}
          </Button>
        )}
      </PageHeader>

      {loading && !data ? (
        <Loading />
      ) : (
        <div className="ev-table-wrap">
          <table className="table">
            <thead className="ev-table__head">
              <tr>
                <th>{t('transfers.detailTitle', { number: '' }).trim()}</th>
                <th>{t('transfers.from')}</th>
                <th>{t('transfers.to')}</th>
                <th>{t('transfers.items')}</th>
                <th>{t('common.status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.items.map((tr) => (
                <tr key={tr.id} className="ev-table__row">
                  <td>
                    <Link className="ev-link" to={`/transfers/${tr.id}`}>
                      {tr.number}
                    </Link>
                  </td>
                  <td>
                    <OrderCell order={tr.from} />
                  </td>
                  <td>
                    <OrderCell order={tr.to} />
                  </td>
                  <td>
                    {tr.lines.map((l) => (
                      <span key={l.productId} className="ev-table__hint--block">
                        {l.productName}: {l.quantity} {l.unitLabel}
                      </span>
                    ))}
                  </td>
                  <td>
                    <TransferStatusBadge status={tr.status} />
                  </td>
                  <td className="ev-table__actions">
                    <Link className="btn btn-ghost btn-sm" to={`/transfers/${tr.id}`}>
                      {t('common.details')}
                    </Link>
                  </td>
                </tr>
              ))}
              {data?.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="ev-table__empty">
                    {t('transfers.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onChange={setPage} />
      )}
      {creating && (
        <TransferModal
          onClose={() => setCreating(false)}
          onDone={(tr) => navigate(`/transfers/${tr.id}`)}
        />
      )}
    </PageCard>
  );
}
