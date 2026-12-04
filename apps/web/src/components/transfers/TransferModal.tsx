import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createTransfer,
  getTransferPlanOptions,
  listTransferEligibleOrders,
  updateTransfer,
} from '@eventra/api-client';
import type { TransferDto } from '@eventra/shared';
import { api } from '@/api';
import { Button } from '@/components/ui/Button';
import { FormField } from '@/components/ui/FormField';
import { Modal } from '@/components/ui/Modal';
import { useResource } from '@/hooks/useResource';
import { formatDate } from '@/lib/format';
import { notify } from '@/lib/notifications';

interface TransferModalProps {
  /** Mengubah rencana yang ada (pesanan asal/tujuan tidak dapat diganti). */
  transfer?: TransferDto;
  /** Pesanan yang dipilih awal (mis. dari halaman detail pesanan). */
  fromOrderId?: string;
  onClose: () => void;
  onDone: (transfer: TransferDto) => void;
}

/** Rencana transfer: pilih pesanan asal dan tujuan, lalu produk dan jumlah yang dipindah langsung. */
export function TransferModal({ transfer, fromOrderId, onClose, onDone }: TransferModalProps) {
  const { t } = useTranslation();
  const editing = Boolean(transfer);
  const [from, setFrom] = useState(transfer?.from.id ?? fromOrderId ?? '');
  const [to, setTo] = useState(transfer?.to.id ?? '');
  const [note, setNote] = useState(transfer?.note ?? '');
  const [qty, setQty] = useState<Record<string, string>>(
    Object.fromEntries((transfer?.lines ?? []).map((l) => [l.productId, String(l.quantity)])),
  );
  const [saving, setSaving] = useState(false);

  const orders = useResource(() => listTransferEligibleOrders(api), 'transfer-eligible');
  const fromOrder = orders.data?.find((o) => o.id === from) ?? transfer?.from;
  // Sewa asal harus berakhir sebelum sewa tujuan mulai.
  const toChoices = (orders.data ?? []).filter(
    (o) => o.id !== from && (!fromOrder || o.startDate > fromOrder.endDate),
  );
  const options = useResource(
    () =>
      from && to
        ? getTransferPlanOptions(api, {
            fromOrderId: from,
            toOrderId: to,
            ...(transfer ? { excludeTransferId: transfer.id } : {}),
          })
        : Promise.resolve(undefined),
    `transfer-options-${from}-${to}-${transfer?.id ?? ''}`,
  );

  const chosen = (options.data ?? [])
    .map((o) => ({ option: o, quantity: Number(qty[o.productId] ?? 0) }))
    .filter((x) => x.quantity > 0);
  const valid = chosen.length > 0 && chosen.every((x) => x.quantity <= x.option.maxQuantity);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setSaving(true);
    try {
      const lines = chosen.map((x) => ({ productId: x.option.productId, quantity: x.quantity }));
      const saved = transfer
        ? await updateTransfer(api, transfer.id, {
            lines,
            ...(note.trim() ? { note: note.trim() } : {}),
          })
        : await createTransfer(api, {
            fromOrderId: from,
            toOrderId: to,
            lines,
            ...(note.trim() ? { note: note.trim() } : {}),
          });
      notify('success', t(editing ? 'transfers.modal.savedEdit' : 'transfers.modal.savedNew'));
      onDone(saved);
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      wide
      title={t(editing ? 'transfers.modal.titleEdit' : 'transfers.modal.titleNew')}
      onClose={onClose}
    >
      <form className="ev-form" onSubmit={submit}>
        <p className="ev-hint">{t('transfers.modal.scheduleHint')}</p>
        <FormField label={t('transfers.modal.fromOrder')}>
          <select
            className="select ev-control"
            required
            disabled={editing}
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              setTo('');
              setQty({});
            }}
          >
            <option value="">{t('transfers.modal.choose')}</option>
            {(editing && transfer ? [transfer.from] : (orders.data ?? [])).map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.customerName} · {formatDate(o.startDate)}–{formatDate(o.endDate)}
              </option>
            ))}
          </select>
        </FormField>
        <FormField label={t('transfers.modal.toOrder')}>
          <select
            className="select ev-control"
            required
            disabled={editing || !from}
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
              setQty({});
            }}
          >
            <option value="">{t('transfers.modal.choose')}</option>
            {(editing && transfer ? [transfer.to] : toChoices).map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.customerName} · {formatDate(o.startDate)}–{formatDate(o.endDate)}
              </option>
            ))}
          </select>
          {from && !editing && orders.data && toChoices.length === 0 && (
            <span className="ev-hint">{t('transfers.modal.noEligible')}</span>
          )}
        </FormField>

        {from && to && options.data && (
          <div className="ev-table-wrap">
            <table className="table">
              <thead className="ev-table__head">
                <tr>
                  <th>{t('transfers.product')}</th>
                  <th>{t('transfers.modal.originNeeds')}</th>
                  <th>{t('transfers.modal.targetNeeds')}</th>
                  <th>{t('transfers.modal.quantity')}</th>
                </tr>
              </thead>
              <tbody>
                {options.data.map((o) => {
                  const value = qty[o.productId] ?? '';
                  const over = Number(value) > o.maxQuantity;
                  return (
                    <tr key={o.productId} className="ev-table__row">
                      <td>{o.productName}</td>
                      <td>{o.fromQuantity}</td>
                      <td>{o.toQuantity}</td>
                      <td>
                        <input
                          type="number"
                          className={`input input-sm ev-control${over ? ' input-error' : ''}`}
                          min={0}
                          max={o.maxQuantity}
                          step={1}
                          value={value}
                          aria-label={`${t('transfers.modal.quantity')} ${o.productName}`}
                          onChange={(e) => setQty((q) => ({ ...q, [o.productId]: e.target.value }))}
                        />
                        <span className="ev-table__hint ev-table__hint--block">
                          {t('transfers.modal.max', { max: o.maxQuantity, unit: o.unitLabel })}
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {options.data.length === 0 && (
                  <tr>
                    <td colSpan={4} className="ev-table__empty">
                      {t('transfers.modal.noOptions')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        <FormField label={t('common.note')}>
          <textarea
            className="textarea ev-control"
            rows={2}
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </FormField>
        <div className="modal-action">
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!valid}>
            {t('transfers.modal.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
