import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { decideDamageFinding } from '@eventra/api-client';
import type { DamageFindingDto } from '@eventra/shared';
import { api } from '@/api';
import { Button } from '@/components/ui/Button';
import { CurrencyInput } from '@/components/ui/CurrencyInput';
import { FormField } from '@/components/ui/FormField';
import { Modal } from '@/components/ui/Modal';
import { notify } from '@/lib/notifications';

/**
 * Keputusan admin atas temuan: tagih (nominal hasil kesepakatan → invoice kerusakan terpisah) atau
 * tidak ditagihkan (alasan wajib). Tidak ada tagihan otomatis.
 */
export function DamageDecisionModal({
  finding,
  onClose,
  onDone,
}: {
  finding: DamageFindingDto;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [decision, setDecision] = useState<'BILL' | 'WAIVE'>(
    finding.status === 'WAIVED' ? 'WAIVE' : 'BILL',
  );
  const [amount, setAmount] = useState(finding.amount ? String(finding.amount) : '');
  const [dueDate, setDueDate] = useState('');
  const [text, setText] = useState(finding.decisionReason ?? '');
  const [saving, setSaving] = useState(false);

  const valid = decision === 'BILL' ? Number(amount) > 0 : text.trim().length >= 3;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setSaving(true);
    try {
      await decideDamageFinding(
        api,
        finding.id,
        decision === 'BILL'
          ? {
              decision: 'BILL',
              amount: Number(amount),
              ...(dueDate ? { dueDate } : {}),
              ...(text.trim() ? { note: text.trim() } : {}),
            }
          : { decision: 'WAIVE', reason: text.trim() },
      );
      notify('success', t(decision === 'BILL' ? 'damage.billedDone' : 'damage.waivedDone'));
      onDone();
      onClose();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open title={t('damage.decideTitle')} onClose={onClose}>
      <form className="ev-form" onSubmit={submit}>
        <p className="ev-hint">
          {finding.orderNumber} · {finding.assetCode ?? finding.productName} ·{' '}
          {t(`damage.kinds.${finding.kind}`)}
        </p>
        <div className="join">
          {(['BILL', 'WAIVE'] as const).map((d) => (
            <input
              key={d}
              className="btn join-item"
              type="radio"
              name="decision"
              aria-label={t(`damage.decisions.${d}`)}
              checked={decision === d}
              onChange={() => setDecision(d)}
            />
          ))}
        </div>
        <p className="ev-hint">{t(`damage.decisionHints.${decision}`)}</p>
        {decision === 'BILL' && (
          <>
            <FormField label={t('damage.amount')}>
              <CurrencyInput value={amount} onChange={setAmount} required />
            </FormField>
            <FormField label={t('damage.dueDate')}>
              <input
                type="date"
                className="input ev-control"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
              <span className="ev-hint">{t('damage.dueDateHint')}</span>
            </FormField>
          </>
        )}
        <FormField label={t(decision === 'BILL' ? 'damage.billNote' : 'damage.waiveReason')}>
          <textarea
            className="textarea ev-control"
            rows={3}
            maxLength={500}
            required={decision === 'WAIVE'}
            minLength={decision === 'WAIVE' ? 3 : undefined}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </FormField>
        <div className="modal-action">
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!valid}>
            {t('damage.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
