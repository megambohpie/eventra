import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listDamageFindings } from '@eventra/api-client';
import { DAMAGE_DECISIONS, type DamageDecision } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { DamageFindingsTable } from '@/components/transfers/DamageFindingsTable';
import { Loading } from '@/components/ui/Loading';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Pagination } from '@/components/ui/Pagination';
import { useResource } from '@/hooks/useResource';

const PAGE_SIZE = 20;

/** Temuan kerusakan/kehilangan: admin memutuskan tagih (nominal kesepakatan) atau tidak. */
export function DamageFindingsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const [status, setStatus] = useState<DamageDecision | ''>('PENDING');
  const [page, setPage] = useState(1);
  const { data, loading, reload } = useResource(
    () => listDamageFindings(api, { status: status || undefined, page, pageSize: PAGE_SIZE }),
    `${status}|${page}`,
  );

  return (
    <PageCard>
      <PageHeader title={t('damage.title')} subtitle={t('damage.subtitle')}>
        <select
          className="select select-sm ev-control ev-select--auto"
          aria-label={t('common.status')}
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as DamageDecision | '');
            setPage(1);
          }}
        >
          <option value="">{t('damage.allStatuses')}</option>
          {DAMAGE_DECISIONS.map((s) => (
            <option key={s} value={s}>
              {t(`damage.statuses.${s}`)}
            </option>
          ))}
        </select>
      </PageHeader>
      {loading && !data ? (
        <Loading />
      ) : (
        <DamageFindingsTable
          findings={data?.items ?? []}
          canDecide={can('damage.decide')}
          onChanged={reload}
        />
      )}
      {data && (
        <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onChange={setPage} />
      )}
    </PageCard>
  );
}
