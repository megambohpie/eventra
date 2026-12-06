import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import { cancelTransfer, getTransfer, getTransferItemPhoto } from '@eventra/api-client';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { TransferStatusBadge } from '@/components/transfers/badges';
import { TransferHandoverPanel } from '@/components/transfers/TransferHandoverPanel';
import { TransferModal } from '@/components/transfers/TransferModal';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Loading } from '@/components/ui/Loading';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { PhotoStrip } from '@/components/ui/PhotoStrip';
import { ReasonModal } from '@/components/ui/ReasonModal';
import { useResource } from '@/hooks/useResource';
import { formatDate, formatDateTime } from '@/lib/format';
import { notify } from '@/lib/notifications';

export function TransferDetailPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const { id = '' } = useParams();
  const { data: tr, loading, reload } = useResource(() => getTransfer(api, id), id);
  const [editing, setEditing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [photosOf, setPhotosOf] = useState<string | null>(null);

  if (loading && !tr) return <Loading />;
  if (!tr) {
    return (
      <PageCard>
        <p>{t('common.empty')}</p>
        <Link className="btn btn-ghost btn-sm" to="/transfers">
          {t('transfers.back')}
        </Link>
      </PageCard>
    );
  }

  // Rencana hanya dapat diubah/dibatalkan selama cek di asal belum dimulai.
  const editable = tr.status === 'PLANNED' && tr.items.length === 0 && can('transfer.write');

  return (
    <>
      <PageCard>
        <PageHeader title={t('transfers.detailTitle', { number: tr.number })}>
          <TransferStatusBadge status={tr.status} />
          {editable && (
            <>
              <Button size="sm" onClick={() => setEditing(true)}>
                {t('transfers.edit')}
              </Button>
              <Button size="sm" variant="error" onClick={() => setCancelling(true)}>
                {t('transfers.cancel')}
              </Button>
            </>
          )}
          <Link className="btn btn-ghost btn-sm" to="/transfers">
            {t('transfers.back')}
          </Link>
        </PageHeader>

        {tr.status === 'PLANNED' && (
          <p className="ev-notice">
            {tr.items.length === 0 ? t('transfers.plannedHint') : t('transfers.lockedHint')}
          </p>
        )}
        {tr.status === 'CANCELLED' && tr.cancelledAt && (
          <p className="ev-notice">
            {t('transfers.cancelledAt', {
              date: formatDateTime(tr.cancelledAt),
              reason: tr.cancelReason ?? '—',
            })}
          </p>
        )}

        <dl className="ev-dl">
          {(['from', 'to'] as const).map((side) => (
            <div key={side} className="ev-dl__row">
              <dt className="ev-dl__term">{t(`transfers.${side}`)}</dt>
              <dd className="ev-dl__desc">
                <Link className="ev-link" to={`/orders/${tr[side].id}`}>
                  {tr[side].number}
                </Link>{' '}
                · {tr[side].customerName} · {tr[side].eventLocation} ·{' '}
                {formatDate(tr[side].startDate)}–{formatDate(tr[side].endDate)}
              </dd>
            </div>
          ))}
          {tr.note && (
            <div className="ev-dl__row">
              <dt className="ev-dl__term">{t('common.note')}</dt>
              <dd className="ev-dl__desc">{tr.note}</dd>
            </div>
          )}
          <div className="ev-dl__row">
            <dt className="ev-dl__term">{t('common.status')}</dt>
            <dd className="ev-dl__desc">
              {t('transfers.created', {
                name: tr.createdByName ?? '—',
                date: formatDateTime(tr.createdAt),
              })}
              {tr.checkedAt && (
                <span className="ev-table__hint--block">
                  {t('transfers.checked', {
                    name: tr.checkedByName ?? '—',
                    date: formatDateTime(tr.checkedAt),
                  })}
                </span>
              )}
              {tr.receivedAt && (
                <span className="ev-table__hint--block">
                  {t('transfers.received', {
                    name: tr.receivedByName ?? '—',
                    date: formatDateTime(tr.receivedAt),
                  })}
                </span>
              )}
            </dd>
          </div>
        </dl>

        <TransferHandoverPanel transfer={tr} onChanged={reload} />

        <h2 className="ev-section-title">{t('transfers.plan')}</h2>
        <div className="ev-table-wrap">
          <table className="table">
            <thead className="ev-table__head">
              <tr>
                <th>{t('transfers.product')}</th>
                <th>{t('transfers.planned')}</th>
                <th>{t('transfers.handed')}</th>
              </tr>
            </thead>
            <tbody>
              {tr.lines.map((l) => (
                <tr key={l.productId} className="ev-table__row">
                  <td>{l.productName}</td>
                  <td>
                    {l.quantity} {l.unitLabel}
                  </td>
                  <td>
                    {l.handed} {l.unitLabel}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {tr.items.length > 0 && (
          <>
            <h2 className="ev-section-title">{t('transfers.handedItems')}</h2>
            <div className="ev-table-wrap">
              <table className="table">
                <thead className="ev-table__head">
                  <tr>
                    <th>{t('transfers.asset')}</th>
                    <th>{t('transfers.quantity')}</th>
                    <th>{t('transfers.conditionOut')}</th>
                    <th>{t('transfers.conditionIn')}</th>
                    <th>{t('transfers.receivedAt')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {tr.items.map((it) => (
                    <tr key={it.id} className="ev-table__row">
                      <td>
                        {it.assetCode ?? it.productName}
                        <span className="ev-table__hint ev-table__hint--block">
                          {it.productName}
                        </span>
                        {it.damagedFromOrigin && (
                          <Badge variant="warning">{t('transfers.damagedFromOrigin')}</Badge>
                        )}
                      </td>
                      <td>{it.quantity}</td>
                      <td>{it.conditionOut ? t(`assets.conditions.${it.conditionOut}`) : '—'}</td>
                      <td>{it.conditionIn ? t(`assets.conditions.${it.conditionIn}`) : '—'}</td>
                      <td>
                        {it.receivedAt ? formatDateTime(it.receivedAt) : t('transfers.notReceived')}
                      </td>
                      <td className="ev-table__actions">
                        {it.photoIds.length > 0 && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPhotosOf(photosOf === it.id ? null : it.id)}
                          >
                            {t('transfers.photos', { count: it.photoIds.length })}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {tr.items
              .filter((it) => it.id === photosOf)
              .map((it) => (
                <PhotoStrip
                  key={it.id}
                  title={it.assetCode ?? it.productName}
                  photoIds={it.photoIds}
                  load={(photoId) => getTransferItemPhoto(api, tr.id, it.id, photoId)}
                />
              ))}
          </>
        )}
      </PageCard>

      {editing && (
        <TransferModal
          transfer={tr}
          onClose={() => setEditing(false)}
          onDone={() => {
            setEditing(false);
            reload();
          }}
        />
      )}
      {cancelling && (
        <ReasonModal
          title={t('transfers.cancelTitle')}
          label={t('transfers.cancelReason')}
          confirmLabel={t('transfers.cancel')}
          onClose={() => setCancelling(false)}
          onConfirm={async (reason) => {
            try {
              await cancelTransfer(api, tr.id, { reason });
            } catch {
              return;
            }
            notify('success', t('transfers.cancelDone'));
            setCancelling(false);
            reload();
          }}
        />
      )}
    </>
  );
}
