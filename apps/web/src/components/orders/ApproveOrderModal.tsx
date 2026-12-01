import { useState, type FormEvent } from 'react';
import { mdiCheckCircle } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { confirmOrder } from '@eventra/api-client';
import { PAYMENT_METHODS, type OrderDto, type PaymentMethod } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { CurrencyInput } from '@/components/ui/CurrencyInput';
import { FormField } from '@/components/ui/FormField';
import { Modal } from '@/components/ui/Modal';
import { formatRupiah } from '@/lib/format';
import { notify } from '@/lib/notifications';

/**
 * Setujui pesanan sekaligus mencatat pembayaran yang diterima. Pembayaran boleh dikosongkan; setelah
 * disetujui pesanan langsung masuk gudang tanpa syarat pembayaran.
 */
export function ApproveOrderModal({
  order,
  onClose,
  onDone,
}: {
  order: OrderDto;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canPay = can('finance.write') && !order.pricesHidden && order.subtotal > 0;
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<PaymentMethod>('BANK_TRANSFER');
  const [reference, setReference] = useState('');
  const [paidAt, setPaidAt] = useState('');
  // Batas tanggal lokal "hari ini" (pembayaran tidak boleh di masa depan).
  const [maxPaidAt] = useState(() =>
    new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10),
  );
  const [saving, setSaving] = useState(false);
  const paying = canPay && Number(amount) > 0;
  const tooMuch = paying && Number(amount) > order.subtotal;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await confirmOrder(
        api,
        order.id,
        paying
          ? {
              payment: {
                method,
                amount: Number(amount),
                reference,
                paidAt: paidAt || undefined,
              },
            }
          : {},
      );
      notify('success', t('orders.confirmed'));
      onDone();
      onClose();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open title={t('orders.approve.title')} onClose={onClose}>
      <form className="ev-form" onSubmit={submit}>
        <p className="ev-hint">{t('orders.approve.hint')}</p>
        {canPay && (
          <>
            <FormField label={t('orders.approve.amount')}>
              <CurrencyInput value={amount} onChange={setAmount} />
              <span className="ev-hint">
                {t('orders.approve.amountHint', { total: formatRupiah(order.subtotal) })}
              </span>
              {tooMuch && <span className="ev-hint text-error">{t('errors.OVERPAYMENT')}</span>}
            </FormField>
            {paying && (
              <>
                <FormField label={t('finance.method')}>
                  <select
                    className="select ev-control"
                    value={method}
                    onChange={(e) => setMethod(e.target.value as PaymentMethod)}
                  >
                    {PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {t(`finance.methods.${m}`)}
                      </option>
                    ))}
                  </select>
                  {method === 'GATEWAY' && (
                    <span className="ev-hint">{t('finance.gatewayHint')}</span>
                  )}
                </FormField>
                <FormField label={t('finance.reference')}>
                  <input
                    className="input ev-control"
                    maxLength={120}
                    required={method === 'BANK_TRANSFER' || method === 'GATEWAY'}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                  />
                  <span className="ev-hint">{t('finance.referenceHint')}</span>
                </FormField>
                <FormField label={t('finance.paidAt')}>
                  <input
                    type="date"
                    className="input ev-control"
                    value={paidAt}
                    max={maxPaidAt}
                    onChange={(e) => setPaidAt(e.target.value)}
                  />
                </FormField>
              </>
            )}
          </>
        )}
        <div className="modal-action">
          <Button
            type="submit"
            variant="success"
            icon={mdiCheckCircle}
            loading={saving}
            disabled={tooMuch}
          >
            {paying ? t('orders.approve.withPayment') : t('orders.approve.withoutPayment')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
