import { useState } from 'react';
import { mdiCheckAll } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import {
  completeTransferHandover,
  completeTransferReceive,
  countTransferHandover,
  countTransferReceive,
  getTransferHandoverCandidates,
  scanTransferHandover,
  scanTransferReceive,
} from '@eventra/api-client';
import { ASSET_CONDITIONS, type AssetCondition, type TransferDto } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { ConfirmModal } from '@/components/ui/ConfirmModal';
import { Loading } from '@/components/ui/Loading';
import { useResource } from '@/hooks/useResource';
import { notify } from '@/lib/notifications';

interface Row {
  id: string;
  code: string;
  detail: string;
}

/**
 * Cek di asal (PLANNED) dan terima di tujuan (IN_TRANSIT) dari web, untuk admin/gudang:
 * centang aset (checklist) atau isi jumlah barang hitungan, lalu kunci/selesaikan.
 * Aturan yang sama dengan aplikasi lapangan; semua divalidasi server.
 */
export function TransferHandoverPanel({
  transfer: tr,
  onChanged,
}: {
  transfer: TransferDto;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const handover = tr.status === 'PLANNED' && can('transfer.handover');
  const receive = tr.status === 'IN_TRANSIT' && can('transfer.handover');
  const [condition, setCondition] = useState<AssetCondition>('GOOD');
  const [note, setNote] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);

  const candidates = useResource(
    () => (handover ? getTransferHandoverCandidates(api, tr.id) : Promise.resolve([])),
    `tf-cand-${tr.id}-${tr.items.length}-${handover}`,
  );
  if (!handover && !receive) return null;

  const handedIds = new Set(tr.items.map((i) => i.assetId));
  const rows: Row[] = handover
    ? (candidates.data ?? [])
        .filter((c) => !handedIds.has(c.assetId))
        .map((c) => ({
          id: c.assetId,
          code: c.code,
          detail: `${c.productName} · ${t(`assets.conditions.${c.condition}`)}`,
        }))
    : tr.items
        .filter((i) => !i.receivedAt && i.assetId && i.assetCode)
        .map((i) => ({
          id: i.assetId as string,
          code: i.assetCode as string,
          detail: `${i.productName} · ${t('transfers.handover.origin')}: ${
            i.conditionOut ? t(`assets.conditions.${i.conditionOut}`) : '-'
          }`,
        }));
  const selected = checked.filter((id) => rows.some((r) => r.id === id));
  const allOn = rows.length > 0 && selected.length === rows.length;
  const pending = tr.items.filter((i) => !i.receivedAt);
  const noteValue = note.trim() || undefined;

  const confirmSelected = async () => {
    const ok: string[] = [];
    // Berurutan: batas jumlah per produk dicek server pada tiap aset; yang ditolak tampil sebagai notifikasi.
    for (const assetId of selected) {
      try {
        const input = { assetId, condition, note: noteValue };
        await (handover
          ? scanTransferHandover(api, tr.id, input)
          : scanTransferReceive(api, tr.id, input));
        ok.push(assetId);
      } catch {
        /* error sudah tampil sebagai notifikasi */
      }
    }
    setChecked((prev) => prev.filter((id) => !ok.includes(id)));
    if (ok.length > 0) {
      notify('success', t('transfers.handover.confirmed', { count: ok.length }));
      onChanged();
    }
  };

  const saveCount = async (productId: string, quantity: number) => {
    try {
      await (handover
        ? countTransferHandover(api, tr.id, { productId, quantity, note: noteValue })
        : countTransferReceive(api, tr.id, { productId, quantity, note: noteValue }));
      notify('success', t('transfers.handover.countSaved'));
      onChanged();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    }
  };

  const short = tr.lines.filter((l) => l.handed < l.quantity);
  const finish = async () => {
    try {
      if (handover) {
        await completeTransferHandover(api, tr.id, {
          acceptShortfall: short.length > 0,
          note: noteValue,
        });
        notify('success', t('transfers.handover.handoverDone'));
      } else {
        await completeTransferReceive(api, tr.id, { note: noteValue });
        notify('success', t('transfers.handover.receiveDone'));
      }
    } catch {
      return;
    }
    setConfirming(false);
    onChanged();
  };

  const countLines = tr.lines
    .filter((l) => l.countable)
    .filter((l) => {
      if (handover) return true;
      return pending.some((i) => i.productId === l.productId && !i.assetId);
    });
  const canFinish = handover ? tr.items.length > 0 : pending.length === 0;

  return (
    <>
      <h2 className="ev-section-title">
        {t(handover ? 'transfers.handover.titleOrigin' : 'transfers.handover.titleTarget')}
      </h2>
      <p className="ev-hint">
        {t(handover ? 'transfers.handover.hintOrigin' : 'transfers.handover.hintTarget')}
      </p>
      <div className="ev-filters">
        <label className="ev-field">
          <span>{t('transfers.handover.condition')}</span>
          <select
            className="select select-bordered select-sm"
            value={condition}
            onChange={(e) => setCondition(e.target.value as AssetCondition)}
          >
            {ASSET_CONDITIONS.map((c) => (
              <option key={c} value={c}>
                {t(`assets.conditions.${c}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="ev-field">
          <span>{t('common.note')}</span>
          <input
            className="input input-bordered input-sm"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
      </div>

      {handover && candidates.loading && !candidates.data ? (
        <Loading />
      ) : rows.length > 0 ? (
        <div className="ev-table-wrap">
          <table className="table">
            <thead className="ev-table__head">
              <tr>
                <th>
                  <input
                    type="checkbox"
                    className="checkbox checkbox-primary checkbox-sm"
                    aria-label={t('transfers.handover.selectAll')}
                    checked={allOn}
                    onChange={() => setChecked(allOn ? [] : rows.map((r) => r.id))}
                  />
                </th>
                <th>{t('transfers.asset')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="ev-table__row">
                  <td>
                    <input
                      type="checkbox"
                      className="checkbox checkbox-primary checkbox-sm"
                      aria-label={r.code}
                      checked={checked.includes(r.id)}
                      onChange={() =>
                        setChecked((prev) =>
                          prev.includes(r.id) ? prev.filter((x) => x !== r.id) : [...prev, r.id],
                        )
                      }
                    />
                  </td>
                  <td>{r.code}</td>
                  <td>{r.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {rows.length > 0 && (
        <div className="ev-filters">
          <Button icon={mdiCheckAll} disabled={selected.length === 0} onClick={confirmSelected}>
            {t('transfers.handover.confirmSelected', { count: selected.length })}
          </Button>
        </div>
      )}

      {countLines.map((l) => {
        const value = counts[l.productId] ?? String(handover ? l.handed || l.quantity : l.handed);
        return (
          <div key={l.productId} className="ev-filters">
            <label className="ev-field">
              <span>
                {l.productName} ({l.unitLabel}) ·{' '}
                {t(handover ? 'transfers.handover.countOut' : 'transfers.handover.countIn')}
              </span>
              <input
                className="input input-bordered input-sm"
                type="number"
                min={0}
                step={1}
                value={value}
                onChange={(e) => setCounts((prev) => ({ ...prev, [l.productId]: e.target.value }))}
              />
            </label>
            <Button
              size="sm"
              disabled={value === '' || !Number.isInteger(Number(value))}
              onClick={() => saveCount(l.productId, Number(value))}
            >
              {t('common.save')}
            </Button>
          </div>
        );
      })}

      <div className="modal-action">
        <Button variant="primary" disabled={!canFinish} onClick={() => setConfirming(true)}>
          {t(handover ? 'transfers.handover.lock' : 'transfers.handover.finishReceive')}
        </Button>
      </div>
      {confirming && (
        <ConfirmModal
          title={t(handover ? 'transfers.handover.lockTitle' : 'transfers.handover.receiveTitle')}
          message={
            handover && short.length > 0
              ? t('transfers.handover.lockShort', {
                  items: short.map((l) => `${l.productName}: ${l.handed}/${l.quantity}`).join('; '),
                })
              : t(handover ? 'transfers.handover.lockMessage' : 'transfers.handover.receiveMessage')
          }
          confirmLabel={t(
            handover ? 'transfers.handover.lock' : 'transfers.handover.finishReceive',
          )}
          onConfirm={finish}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  );
}
