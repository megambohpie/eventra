import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import type { Capability } from '@eventra/shared';
import { useAuth } from '@/auth/AuthProvider';
import { FinanceSettings } from '@/components/finance/FinanceSettings';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { MasterSettings } from '@/pages/MasterPage';

const TABS: { key: 'finance' | 'master'; capability: Capability }[] = [
  { key: 'finance', capability: 'finance.policy' },
  { key: 'master', capability: 'master.read' },
];

/** Satu menu Pengaturan; setiap kelompok pengaturan menjadi tab dan disaring per hak akses. */
export function SettingsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = TABS.filter((tab) => can(tab.capability));
  const active = tabs.find((tab) => tab.key === params.get('tab')) ?? tabs[0];

  return (
    <PageCard>
      <PageHeader title={t('settings.title')} subtitle={t('settings.subtitle')} />
      {active && (
        <>
          <div role="tablist" className="tabs tabs-border ev-tabs">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                role="tab"
                className={`tab ${active.key === tab.key ? 'tab-active' : ''}`.trim()}
                aria-selected={active.key === tab.key}
                onClick={() => setParams({ tab: tab.key }, { replace: true })}
              >
                {t(`settings.tabs.${tab.key}`)}
              </button>
            ))}
          </div>
          {active.key === 'finance' ? <FinanceSettings /> : <MasterSettings />}
        </>
      )}
    </PageCard>
  );
}
