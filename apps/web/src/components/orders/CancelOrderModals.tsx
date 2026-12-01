import { useState, type FormEvent } from 'react';
import { mdiCancel, mdiCashRefund } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { addOrderRefund, cancelOrder, listInvoices } from '@eventra/api-client';
import { PAYMENT_METHODS, type PaymentMethod } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { CurrencyInput } from '@/components/ui/CurrencyInput';
import { FormField } from '@/components/ui/FormField';
import { Loading } from '@/components/ui/Loading';
import { Modal } from '@/components/ui/Modal';
import { useResource } from '@/hooks/useResource';
import { formatRupiah } from '@/lib/format';
import { notify } from '@/lib/notifications';

interface RefundDraft {
  amount: string;
  method: PaymentMethod;
  reference: string;
}

const emptyRefund: RefundDraft = { amount: '', method: 'BANK_TRANSFER', reference: '' };

const toRefundInput = (d: RefundDraft) => ({
  amount: Number(d.amount),
  method: d.method,
  reference: d.reference,
});

function RefundFields({
  value,
  max,
  onChange,
}: {
  value: RefundDraft;
  max: number;
  onChange: (next: RefundDraft) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <FormField label={t('orders.cancel.refundAmount')}>
        <CurrencyInput
          value={value.amount}
          onChange={(amount) => onChange({ ...value, amount })}
          required
        />
        <span className="ev-hint">{t('finance.maxPayable', { amount: formatRupiah(max) })}</span>
        {Number(value.amount) > max && (
          <span className="ev-hint text-error">{t('errors.REFUND_TOO_LARGE')}</span>
        )}
      </FormField>
      <FormField label={t('finance.method')}>
        <select
          className="select ev-control"
          value={value.method}
          onChange={(e) => onChange({ ...value, method: e.target.value as PaymentMethod })}
        >
          {PAYMENT_METHODS.map((m) => (
            <option key={m} value={m}>
              {t(`finance.methods.${m}`)}
            </option>
          ))}
        </select>
      </FormField>
      <FormField label={t('finance.reference')}>
        <input
          className="input ev-control"
          maxLength={120}
          required={value.method === 'BANK_TRANSFER' || value.method === 'GATEWAY'}
          value={value.reference}
          onChange={(e) => onChange({ ...value, reference: e.target.value })}
        />
        <span className="ev-hint">{t('finance.referenceHint')}</span>
      </FormField>
    </>
  );
}

const refundValid = (d: RefundDraft, max: number) =>
  Number(d.amount) > 0 && Number(d.amount) <= max;

/** Uang diterima, menunggu, dikembalikan, dan sisa tagihan dari invoice aktif sebuah pesanan. */
async function loadOrderMoney(orderId: string) {
  const page = await listInvoices(api, { orderId, pageSize: 100 });
  const active = page.items.filter((i) => i.status === 'ISSUED');
  const sum = (pick: (i: (typeof active)[number]) => number) =>
    active.reduce((n, i) => n + pick(i), 0);
  return {
    paid: sum((i) => i.paid),
    pending: sum((i) => i.pending),
    outstanding: sum((i) => i.outstanding),
  };
}

/**
 * Batalkan pesanan. Bila sudah ada uang masuk, admin memilih: hangus seluruhnya atau dikembalikan
 * sebagian. Sisa tagihan selalu dianggap lunas.
 */
export function CancelOrderModal({
  orderId,
  awaitingReturn,
  onClose,
  onDone,
}: {
  orderId: string;
  /** Barang masih di luar: stok baru kembali setelah barang diterima gudang. */
  awaitingReturn: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const finance = can('finance.read');
  const { data: money, loading } = useResource(
    () => (finance ? loadOrderMoney(orderId) : Promise.resolve(undefined)),
    `cancel-money-${orderId}`,
  );
  const [note, setNote] = useState('');
  const [choice, setChoice] = useState<'forfeit' | 'partial' | null>(null);
  const [refund, setRefund] = useState<RefundDraft>(emptyRefund);
  const [saving, setSaving] = useState(false);

  const paid = money?.paid ?? 0;
  const pending = money?.pending ?? 0;
  const maxRefund = Math.max(0, paid - 1);
  // Gagal memuat data uang tidak boleh membuat keputusan terlewat.
  const blocked =
    (finance && !money) ||
    pending > 0 ||
    (paid > 0 && (!choice || (choice === 'partial' && !refundValid(refund, maxRefund))));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await cancelOrder(api, orderId, {
        note,
        refund:
          paid > 0 ? (choice === 'partial' ? toRefundInput(refund) : { amount: 0 }) : undefined,
      });
      notify('success', t('orders.updated'));
      onDone();
      onClose();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open title={t('orders.actions.cancel')} onClose={onClose}>
      {loading && finance && !money ? (
        <Loading />
      ) : (
        <form className="ev-form" onSubmit={submit}>
          <p className="ev-hint">
            {t(awaitingReturn ? 'orders.cancel.awaitingReturnHint' : 'orders.cancel.stockHint')}
          </p>
          {pending > 0 && (
            <div role="alert" className="alert alert-warning ev-notice">
              <span>{t('errors.PAYMENT_PENDING')}</span>
            </div>
          )}
          {paid > 0 && (
            <>
              <p className="ev-hint">
                {t('orders.cancel.paidSummary', {
                  paid: formatRupiah(paid),
                  outstanding: formatRupiah(money?.outstanding ?? 0),
                })}
              </p>
              <fieldset className="ev-form">
                <legend>{t('orders.cancel.decision')}</legend>
                {(['forfeit', 'partial'] as const).map((option) => (
                  <label key={option} className="label cursor-pointer justify-start gap-2">
                    <input
                      type="radio"
                      name="refund-choice"
                      className="radio radio-sm"
                      checked={choice === option}
                      disabled={option === 'partial' && maxRefund <= 0}
                      onChange={() => setChoice(option)}
                    />
                    <span>{t(`orders.cancel.${option}`)}</span>
                  </label>
                ))}
              </fieldset>
              {choice === 'partial' && (
                <RefundFields value={refund} max={maxRefund} onChange={setRefund} />
              )}
            </>
          )}
          <FormField label={t('common.note')}>
            <textarea
              className="textarea ev-control"
              rows={3}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </FormField>
          <div className="modal-action">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              icon={mdiCancel}
              loading={saving}
              disabled={blocked}
            >
              {t('orders.actions.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Pengembalian sebagian untuk pesanan yang sudah batal (mis. no-show). */
export function RefundModal({
  orderId,
  max,
  onClose,
  onDone,
}: {
  orderId: string;
  max: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [refund, setRefund] = useState<RefundDraft>(emptyRefund);
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await addOrderRefund(api, orderId, toRefundInput(refund));
      notify('success', t('orders.cancel.refunded'));
      onDone();
      onClose();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open title={t('orders.cancel.refundTitle')} onClose={onClose}>
      <form className="ev-form" onSubmit={submit}>
        <RefundFields value={refund} max={max} onChange={setRefund} />
        <div className="modal-action">
          <Button
            type="submit"
            variant="primary"
            icon={mdiCashRefund}
            loading={saving}
            disabled={!refundValid(refund, max)}
          >
            {t('orders.cancel.refundTitle')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
