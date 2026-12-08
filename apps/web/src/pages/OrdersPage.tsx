import { useState } from 'react';
import { mdiPlus } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { getOrderTabCounts, listOrders } from '@eventra/api-client';
import {
  ORDER_LIST_TABS,
  ORDER_STATUSES,
  PICK_PREP_STAGE_BADGE,
  rentalDays,
  type OrderStatus,
} from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { OrderStatusBadge } from '@/components/orders/OrderStatusBadge';
import { TransferFlag } from '@/components/transfers/TransferFlag';
import { Badge } from '@/components/ui/Badge';
import { Icon } from '@/components/ui/Icon';
import { Loading } from '@/components/ui/Loading';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Pagination } from '@/components/ui/Pagination';
import { SearchInput } from '@/components/ui/SearchInput';
import { useResource } from '@/hooks/useResource';
import { formatDate, formatRupiah } from '@/lib/format';

const PAGE_SIZE = 20;
const TABS = [...ORDER_LIST_TABS, 'ALL'] as const;

/** Jarak hari ini ke tanggal mulai (atau selesai, bila barang sedang di luar). */
function DueHint({ date, kind }: { date: string; kind: 'start' | 'end' }) {
  const { t } = useTranslation();
  const days = rentalDays(new Date().toLocaleDateString('en-CA'), date) - 1;
  const key = days < 0 ? 'late' : days === 0 ? 'today' : days === 1 ? 'tomorrow' : 'later';
  return (
    <span className="ev-table__hint ev-table__hint--block">
      {t(`orders.due.${kind}.${key}`, { count: Math.abs(days) })}
    </span>
  );
}

export function OrdersPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canWrite = can('order.write');

  const [q, setQ] = useState('');
  const [tab, setTab] = useState<(typeof TABS)[number]>('TO_PREPARE');
  const [status, setStatus] = useState<OrderStatus | ''>('');
  const [page, setPage] = useState(1);

  const { data, loading } = useResource(
    () =>
      listOrders(api, {
        q: q || undefined,
        tab: tab === 'ALL' ? undefined : tab,
        status: tab === 'ALL' && status ? status : undefined,
        page,
        pageSize: PAGE_SIZE,
      }),
    `${q}|${tab}|${status}|${page}`,
  );
  const counts = useResource(() => getOrderTabCounts(api), `counts-${tab}-${data?.total ?? 0}`);

  return (
    <PageCard>
      <PageHeader title={t('orders.title')} subtitle={t('orders.subtitle')}>
        <SearchInput
          value={q}
          onChange={(value) => {
            setQ(value);
            setPage(1);
          }}
        />
        {tab === 'ALL' && (
          <select
            className="select select-sm ev-control ev-select--auto"
            aria-label={t('common.status')}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as OrderStatus | '');
              setPage(1);
            }}
          >
            <option value="">
              {t('common.status')}: {t('common.all')}
            </option>
            {ORDER_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`orders.statuses.${s}`)}
              </option>
            ))}
          </select>
        )}
        {canWrite && (
          <Link className="btn btn-primary btn-sm" to="/orders/new">
            <Icon path={mdiPlus} />
            {t('orders.new')}
          </Link>
        )}
      </PageHeader>

      <div role="tablist" className="tabs tabs-border ev-tabs">
        {TABS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            className={`tab ${tab === key ? 'tab-active' : ''}`.trim()}
            aria-selected={tab === key}
            onClick={() => {
              setTab(key);
              setPage(1);
            }}
          >
            {t(`orders.tabs.${key}`)}
            {key !== 'ALL' && counts.data && (
              <span className="ev-tabs__count">{counts.data[key]}</span>
            )}
          </button>
        ))}
      </div>
      <p className="ev-hint">{t(`orders.tabHints.${tab}`)}</p>

      {loading && !data ? (
        <Loading />
      ) : (
        <div className="ev-table-wrap">
          <table className="table">
            <thead className="ev-table__head">
              <tr>
                <th>{t('orders.number')}</th>
                <th>{t('orders.customer')}</th>
                <th>{t('orders.customerPhone')}</th>
                <th>{t('orders.period')}</th>
                <th>{t('orders.eventLocation')}</th>
                <th>{t('orders.subtotal')}</th>
                <th>{t('common.status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.items.map((order) => (
                <tr key={order.id} className="ev-table__row">
                  <td>
                    {order.number}
                    <TransferFlag flags={order.transfer} />
                  </td>
                  <td>{order.customerName}</td>
                  <td>{order.customerPhone ?? '-'}</td>
                  <td>
                    {formatDate(order.startDate)}
                    {order.endDate !== order.startDate && ` – ${formatDate(order.endDate)}`}
                    {(tab === 'TO_PREPARE' || tab === 'READY' || tab === 'UNAPPROVED') && (
                      <DueHint date={order.startDate} kind="start" />
                    )}
                    {tab === 'OUT' && <DueHint date={order.endDate} kind="end" />}
                  </td>
                  <td>{order.eventLocation}</td>
                  <td>{order.pricesHidden ? '—' : formatRupiah(order.subtotal)}</td>
                  <td>
                    <OrderStatusBadge status={order.status} />
                    {order.prepStage && (
                      <Badge variant={PICK_PREP_STAGE_BADGE[order.prepStage]}>
                        {t(`warehouse.prepStages.${order.prepStage}`)}
                      </Badge>
                    )}
                  </td>
                  <td className="ev-table__actions">
                    <Link className="btn btn-ghost btn-sm" to={`/orders/${order.id}`}>
                      {t('common.details')}
                    </Link>
                  </td>
                </tr>
              ))}
              {data?.items.length === 0 && (
                <tr>
                  <td colSpan={8} className="ev-table__empty">
                    {t('common.empty')}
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
    </PageCard>
  );
}
