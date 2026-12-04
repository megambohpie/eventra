import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { getDamageFindingPhoto } from '@eventra/api-client';
import type { DamageFindingDto } from '@eventra/shared';
import { api } from '@/api';
import { DamageDecisionBadge, DamageKindBadge } from '@/components/transfers/badges';
import { DamageDecisionModal } from '@/components/transfers/DamageDecisionModal';
import { Button } from '@/components/ui/Button';
import { PhotoStrip } from '@/components/ui/PhotoStrip';
import { formatDateTime, formatRupiah } from '@/lib/format';

/**
 * Daftar temuan kerusakan/kehilangan. Admin (`canDecide`) memutuskan tagih atau tidak; keputusan
 * tidak dapat diubah lagi setelah invoice kerusakan terbit (kecuali invoicenya di-void).
 */
export function DamageFindingsTable({
  findings,
  canDecide,
  showOrder = true,
  onChanged,
}: {
  findings: DamageFindingDto[];
  canDecide: boolean;
  showOrder?: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const [deciding, setDeciding] = useState<DamageFindingDto | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const columns = 6 + (showOrder ? 1 : 0);

  return (
    <>
      <div className="ev-table-wrap">
        <table className="table">
          <thead className="ev-table__head">
            <tr>
              {showOrder && <th>{t('damage.order')}</th>}
              <th>{t('damage.item')}</th>
              <th>{t('damage.kind')}</th>
              <th>{t('damage.note')}</th>
              <th>{t('common.status')}</th>
              <th>{t('damage.amount')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {findings.map((f) => (
              <tr key={f.id} className="ev-table__row">
                {showOrder && (
                  <td>
                    <Link className="ev-link" to={`/orders/${f.orderId}`}>
                      {f.orderNumber}
                    </Link>
                    <span className="ev-table__hint ev-table__hint--block">{f.customerName}</span>
                  </td>
                )}
                <td>
                  {f.assetCode ?? f.productName}
                  <span className="ev-table__hint ev-table__hint--block">{f.productName}</span>
                  {f.transfer && (
                    <span className="ev-table__hint ev-table__hint--block">
                      {t('damage.fromTransfer', {
                        number: f.transfer.number,
                        from: f.transfer.fromOrderNumber,
                        to: f.transfer.toOrderNumber,
                      })}
                    </span>
                  )}
                </td>
                <td>
                  <DamageKindBadge kind={f.kind} />
                  {f.condition && (
                    <span className="ev-table__hint ev-table__hint--block">
                      {t(`assets.conditions.${f.condition}`)}
                    </span>
                  )}
                </td>
                <td>
                  {f.note ?? '—'}
                  <span className="ev-table__hint ev-table__hint--block">
                    {formatDateTime(f.createdAt)}
                    {f.createdByName ? ` · ${f.createdByName}` : ''}
                  </span>
                  {f.photoIds.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setOpen(open === f.id ? null : f.id)}
                    >
                      {t('damage.photos', { count: f.photoIds.length })}
                    </Button>
                  )}
                </td>
                <td>
                  <DamageDecisionBadge status={f.status} />
                  {f.decisionReason && (
                    <span className="ev-table__hint ev-table__hint--block">{f.decisionReason}</span>
                  )}
                  {f.decidedByName && f.decidedAt && (
                    <span className="ev-table__hint ev-table__hint--block">
                      {f.decidedByName} · {formatDateTime(f.decidedAt)}
                    </span>
                  )}
                </td>
                <td>
                  {f.amount != null ? formatRupiah(f.amount) : '—'}
                  {f.invoiceId && f.invoiceNumber && (
                    <Link className="ev-link ev-table__hint--block" to={`/invoices/${f.invoiceId}`}>
                      {f.invoiceNumber}
                    </Link>
                  )}
                </td>
                <td className="ev-table__actions">
                  {canDecide && f.status !== 'BILLED' && (
                    <Button variant="ghost" size="sm" onClick={() => setDeciding(f)}>
                      {t('damage.decide')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {findings.length === 0 && (
              <tr>
                <td colSpan={columns} className="ev-table__empty">
                  {t('damage.empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {findings
        .filter((f) => f.id === open)
        .map((f) => (
          <PhotoStrip
            key={f.id}
            title={t('damage.photosTitle', { item: f.assetCode ?? f.productName })}
            photoIds={f.photoIds}
            load={(photoId) => getDamageFindingPhoto(api, f.id, photoId)}
          />
        ))}
      {deciding && (
        <DamageDecisionModal
          finding={deciding}
          onClose={() => setDeciding(null)}
          onDone={onChanged}
        />
      )}
    </>
  );
}
