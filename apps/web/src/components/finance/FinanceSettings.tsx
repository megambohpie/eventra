import { useState, type FormEvent } from 'react';
import { mdiContentSave } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import {
  getLateFeePolicy,
  getPaymentPolicy,
  updateLateFeePolicy,
  updatePaymentPolicy,
} from '@eventra/api-client';
import type { LateFeePolicyDto } from '@eventra/shared';
import { api } from '@/api';
import { Button } from '@/components/ui/Button';
import { FormField } from '@/components/ui/FormField';
import { Loading } from '@/components/ui/Loading';
import { useResource } from '@/hooks/useResource';
import { notify } from '@/lib/notifications';

function FinanceSettingsForm({
  dpMinPercent,
  lateFee,
  onSaved,
}: {
  dpMinPercent: number;
  lateFee: LateFeePolicyDto;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const [dp, setDp] = useState(String(dpMinPercent));
  const [enabled, setEnabled] = useState(lateFee.enabled);
  const [percent, setPercent] = useState(String(lateFee.percentPerDay));
  const [grace, setGrace] = useState(String(lateFee.graceDays));
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await updatePaymentPolicy(api, { dpMinPercent: Number(dp) });
      await updateLateFeePolicy(api, {
        enabled,
        percentPerDay: Number(percent),
        graceDays: Number(grace),
      });
      notify('success', t('finance.settings.saved'));
      onSaved();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="ev-form ev-settings__form" onSubmit={submit}>
      <section className="ev-settings__section">
        <header className="ev-settings__head">
          <h2 className="ev-section-title">{t('finance.dp.policyTitle')}</h2>
          <p className="ev-hint">{t('finance.dp.policyHint')}</p>
        </header>
        <div className="ev-settings__fields">
          <FormField label={t('finance.dp.percentLabel')}>
            <input
              type="number"
              className="input ev-control"
              min={0}
              max={100}
              step={1}
              required
              value={dp}
              onChange={(e) => setDp(e.target.value)}
            />
          </FormField>
        </div>
      </section>

      <section className="ev-settings__section">
        <header className="ev-settings__head">
          <h2 className="ev-section-title">{t('finance.lateFee.policyTitle')}</h2>
          <p className="ev-hint">{t('finance.lateFee.policyHint')}</p>
        </header>
        <div className="ev-settings__fields">
          <label className="ev-toggle-row">
            <input
              type="checkbox"
              className="toggle toggle-primary"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>{t('finance.lateFee.enabledLabel')}</span>
          </label>
          <FormField label={t('finance.lateFee.percentLabel')}>
            <input
              type="number"
              className="input ev-control"
              min={0}
              max={100}
              step="0.01"
              required
              disabled={!enabled}
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
            />
          </FormField>
          <FormField label={t('finance.lateFee.graceLabel')}>
            <input
              type="number"
              className="input ev-control"
              min={0}
              max={30}
              step={1}
              required
              disabled={!enabled}
              value={grace}
              onChange={(e) => setGrace(e.target.value)}
            />
          </FormField>
        </div>
      </section>

      <div className="ev-settings__actions">
        <Button type="submit" variant="primary" icon={mdiContentSave} loading={saving}>
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}

/** Pengaturan keuangan (DP minimum, denda keterlambatan); hanya Owner (`finance.policy`). */
export function FinanceSettings() {
  const dp = useResource(() => getPaymentPolicy(api), 'payment-policy');
  const lateFee = useResource(() => getLateFeePolicy(api), 'late-fee-policy');
  if (!dp.data || !lateFee.data) return <Loading />;

  return (
    <FinanceSettingsForm
      // Form dibuat ulang setelah simpan agar nilai awal mengikuti data terbaru.
      key={`${dp.data.dpMinPercent}|${lateFee.data.enabled}|${lateFee.data.percentPerDay}|${lateFee.data.graceDays}`}
      dpMinPercent={dp.data.dpMinPercent}
      lateFee={lateFee.data}
      onSaved={() => {
        dp.reload();
        lateFee.reload();
      }}
    />
  );
}
