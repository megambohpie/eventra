import { useState } from 'react';
import { mdiPlus, mdiPrinter } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  createPickList,
  getHandoverPdf,
  getPickListTabCounts,
  listPickLists,
  listPickableOrders,
} from '@eventra/api-client';
import { PICK_LIST_TABS, type PickListTab } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { FormField } from '@/components/ui/FormField';
import { Loading } from '@/components/ui/Loading';
import { Modal } from '@/components/ui/Modal';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Pagination } from '@/components/ui/Pagination';
import { SearchInput } from '@/components/ui/SearchInput';
import { SearchSelect } from '@/components/ui/SearchSelect';
import { TransferFlag } from '@/components/transfers/TransferFlag';
import { PickListProgressBadge } from '@/components/warehouse/badges';
import { useResource } from '@/hooks/useResource';
import { formatDate } from '@/lib/format';

const PAGE_SIZE = 20;

export function WarehousePage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const canWrite = can('warehouse.write');
  const [params] = useSearchParams();

  const [q, setQ] = useState(params.get('q') ?? '');
  const initialTab = params.get('tab');
  const [tab, setTab] = useState<PickListTab>(
    PICK_LIST_TABS.find((x) => x === initialTab) ?? 'TO_DISPATCH',
  );
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [orderId, setOrderId] = useState('');

  const { data, loading } = useResource(
    () => listPickLists(api, { q: q || undefined, tab, page, pageSize: PAGE_SIZE }),
    `${q}|${tab}|${page}`,
  );
  const counts = useResource(() => getPickListTabCounts(api), `counts-${tab}-${data?.total ?? 0}`);
  const eligible = useResource(
    () => (creating ? listPickableOrders(api) : Promise.resolve(undefined)),
    `eligible-${creating}`,
  );

  const create = async () => {
    if (!orderId) return;
    try {
      const pick = await createPickList(api, orderId);
      navigate(`/warehouse/pick-lists/${pick.id}`);
    } catch {
      /* error sudah tampil sebagai notifikasi */
    }
  };

  return (
    <>
      <PageCard>
        <PageHeader title={t('warehouse.title')} subtitle={t('warehouse.subtitle')}>
          <SearchInput
            value={q}
            onChange={(value) => {
              setQ(value);
              setPage(1);
            }}
          />
          {canWrite && (
            <Button size="sm" variant="primary" icon={mdiPlus} onClick={() => setCreating(true)}>
              {t('warehouse.new')}
            </Button>
          )}
        </PageHeader>

        <div role="tablist" className="tabs tabs-border ev-tabs">
          {PICK_LIST_TABS.map((key) => (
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
              {t(`warehouse.tabs.${key}`)}
              {counts.data && (
                <span className="ev-tabs__count" data-alert={key === 'RETURN_CHECK'}>
                  {counts.data[key]}
                </span>
              )}
            </button>
          ))}
        </div>
        <p className="ev-hint">{t(`warehouse.tabHints.${tab}`)}</p>

        {loading && !data ? (
          <Loading />
        ) : (
          <div className="ev-table-wrap">
            <table className="table">
              <thead className="ev-table__head">
                <tr>
                  <th>{t('warehouse.number')}</th>
                  <th>{t('warehouse.orderNumber')}</th>
                  <th>{t('warehouse.customer')}</th>
                  <th>{t('warehouse.period')}</th>
                  <th>{t('warehouse.progress')}</th>
                  <th>{t('common.status')}</th>
                  <th>{t('warehouse.documents.title')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data?.items.map((p) => (
                  <tr key={p.id} className="ev-table__row">
                    <td>
                      <Link className="ev-link" to={`/warehouse/pick-lists/${p.id}`}>
                        {p.number}
                      </Link>
                    </td>
                    <td>
                      {p.orderNumber}
                      <TransferFlag flags={p.transfer} />
                    </td>
                    <td>{p.customerName}</td>
                    <td>
                      {formatDate(p.startDate)} – {formatDate(p.endDate)}
                    </td>
                    <td>
                      <span className="ev-table__hint ev-table__hint--block">
                        {t('warehouse.progressPicked', { n: p.picked, total: p.required })}
                      </span>
                      <span className="ev-table__hint ev-table__hint--block">
                        {t('warehouse.progressVerified', { n: p.verified, total: p.required })}
                      </span>
                    </td>
                    <td>
                      <PickListProgressBadge pick={p} />
                    </td>
                    <td>
                      <div className="ev-actions">
                        {p.documents.length === 0 && <span className="ev-hint">-</span>}
                        {p.documents.map((d) => (
                          <Button
                            key={d.id}
                            size="sm"
                            variant="ghost"
                            icon={mdiPrinter}
                            onClick={async () => {
                              try {
                                window.open(
                                  URL.createObjectURL(await getHandoverPdf(api, d.id)),
                                  '_blank',
                                );
                              } catch {
                                /* error sudah tampil sebagai notifikasi */
                              }
                            }}
                          >
                            {t(`warehouse.documents.short.${d.type}`)} v{d.version}
                          </Button>
                        ))}
                      </div>
                    </td>
                    <td className="ev-table__actions">
                      <Link className="btn btn-ghost btn-sm" to={`/warehouse/pick-lists/${p.id}`}>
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

      <Modal
        open={creating}
        title={t('warehouse.newTitle')}
        onClose={() => {
          setCreating(false);
          setOrderId('');
        }}
      >
        {eligible.data && eligible.data.length === 0 ? (
          <p>{t('warehouse.noEligible')}</p>
        ) : (
          <FormField label={t('warehouse.order')}>
            <SearchSelect
              ariaLabel={t('warehouse.order')}
              value={orderId}
              onChange={setOrderId}
              options={(eligible.data ?? []).map((o) => ({
                value: o.id,
                label: `${o.number} · ${o.customerName} · ${formatDate(o.startDate)}`,
              }))}
            />
          </FormField>
        )}
        <div className="modal-action">
          <Button variant="primary" icon={mdiPlus} disabled={!orderId} onClick={create}>
            {t('warehouse.new')}
          </Button>
        </div>
      </Modal>
    </>
  );
}
