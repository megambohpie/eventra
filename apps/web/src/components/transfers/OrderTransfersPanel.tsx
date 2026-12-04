import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { listDamageFindings, listTransfers } from '@eventra/api-client';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { TransferStatusBadge } from '@/components/transfers/badges';
import { DamageFindingsTable } from '@/components/transfers/DamageFindingsTable';
import { TransferModal } from '@/components/transfers/TransferModal';
import { Button } from '@/components/ui/Button';
import { PageCard } from '@/components/ui/PageCard';
import { useResource } from '@/hooks/useResource';

/** Transfer antar-event dan temuan kerusakan milik satu pesanan (tampil sesuai hak akses). */
export function OrderTransfersPanel({ orderId, canPlan }: { orderId: string; canPlan: boolean }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [planning, setPlanning] = useState(false);
  const showTransfers = can('transfer.read');
  const showDamage = can('damage.read');
  const transfers = useResource(
    () =>
      showTransfers ? listTransfers(api, { orderId, pageSize: 50 }) : Promise.resolve(undefined),
    `order-transfers-${orderId}`,
  );
  const damage = useResource(
    () =>
      showDamage ? listDamageFindings(api, { orderId, pageSize: 50 }) : Promise.resolve(undefined),
    `order-damage-${orderId}`,
  );

  const hasTransfers = (transfers.data?.items.length ?? 0) > 0;
  const hasDamage = (damage.data?.items.length ?? 0) > 0;
  if (!hasTransfers && !hasDamage && !(showTransfers && canPlan)) return null;

  return (
    <>
      {showTransfers && (hasTransfers || canPlan) && (
        <PageCard>
          <div className="ev-page-header">
            <h2 className="ev-section-title">{t('transfers.orderPanel')}</h2>
            {canPlan && (
              <div className="ev-page-header__actions">
                <Button size="sm" onClick={() => setPlanning(true)}>
                  {t('transfers.planFromHere')}
                </Button>
              </div>
            )}
          </div>
          {hasTransfers ? (
            <div className="ev-table-wrap">
              <table className="table">
                <tbody>
                  {transfers.data?.items.map((tr) => {
                    const outgoing = tr.from.id === orderId;
                    const other = outgoing ? tr.to : tr.from;
                    return (
                      <tr key={tr.id} className="ev-table__row">
                        <td>
                          <Link className="ev-link" to={`/transfers/${tr.id}`}>
                            {tr.number}
                          </Link>
                        </td>
                        <td>
                          {t(outgoing ? 'transfers.outgoing' : 'transfers.incoming', {
                            order: other.number,
                          })}
                        </td>
                        <td>
                          {tr.lines
                            .map((l) => `${l.productName} ${l.quantity} ${l.unitLabel}`)
                            .join(', ')}
                        </td>
                        <td>
                          <TransferStatusBadge status={tr.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="ev-hint">{t('transfers.orderPanelEmpty')}</p>
          )}
        </PageCard>
      )}
      {showDamage && hasDamage && (
        <PageCard>
          <h2 className="ev-section-title">{t('damage.panelTitle')}</h2>
          <DamageFindingsTable
            findings={damage.data?.items ?? []}
            canDecide={can('damage.decide')}
            showOrder={false}
            onChanged={damage.reload}
          />
        </PageCard>
      )}
      {planning && (
        <TransferModal
          fromOrderId={orderId}
          onClose={() => setPlanning(false)}
          onDone={(tr) => navigate(`/transfers/${tr.id}`)}
        />
      )}
    </>
  );
}
