import { useState } from 'react';
import { mdiPlus } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { listUsers } from '@eventra/api-client';
import { api } from '@/api';
import { StaffModal } from '@/components/staff/StaffModal';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Loading } from '@/components/ui/Loading';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Pagination } from '@/components/ui/Pagination';
import { SearchInput } from '@/components/ui/SearchInput';
import { useResource } from '@/hooks/useResource';

const PAGE_SIZE = 20;

/** Daftar dan pengelolaan staf (akun internal) oleh Owner/Admin. */
export function StaffPage() {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  // 'new' membuka form baru; selain itu id staf yang dibuka.
  const [selected, setSelected] = useState<string | 'new' | null>(null);
  const { data, loading, reload } = useResource(
    () => listUsers(api, { q: q || undefined, page, pageSize: PAGE_SIZE }),
    `${q}|${page}`,
  );
  const current = data?.items.find((u) => u.id === selected);

  return (
    <>
      <PageCard>
        <PageHeader title={t('staff.title')} subtitle={t('staff.subtitle')}>
          <SearchInput
            value={q}
            onChange={(value) => {
              setQ(value);
              setPage(1);
            }}
          />
          <Button size="sm" variant="primary" icon={mdiPlus} onClick={() => setSelected('new')}>
            {t('staff.new')}
          </Button>
        </PageHeader>
        {loading && !data ? (
          <Loading />
        ) : (
          <div className="ev-table-wrap">
            <table className="table">
              <thead className="ev-table__head">
                <tr>
                  <th>{t('staff.name')}</th>
                  <th>{t('staff.role')}</th>
                  <th>{t('staff.phone')}</th>
                  <th>{t('staff.email')}</th>
                  <th>{t('common.status')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data?.items.map((u) => (
                  <tr key={u.id} className="ev-table__row">
                    <td>{u.name}</td>
                    <td>{t(`roles.${u.role}`)}</td>
                    <td>{u.phone ?? '-'}</td>
                    <td>{u.email}</td>
                    <td>
                      <Badge variant={u.active ? 'success' : 'neutral'}>
                        {u.active ? t('common.active') : t('common.inactive')}
                      </Badge>
                    </td>
                    <td className="ev-table__actions">
                      <Button size="sm" variant="ghost" onClick={() => setSelected(u.id)}>
                        {t('common.edit')}
                      </Button>
                    </td>
                  </tr>
                ))}
                {data?.items.length === 0 && (
                  <tr>
                    <td colSpan={6} className="ev-table__empty">
                      {t('common.empty')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {data && (
          <Pagination page={page} pageSize={PAGE_SIZE} total={data.total} onChange={setPage} />
        )}
      </PageCard>
      {selected === 'new' && <StaffModal onClose={() => setSelected(null)} onChanged={reload} />}
      {current && (
        <StaffModal
          key={current.id}
          staff={current}
          onClose={() => setSelected(null)}
          onChanged={reload}
        />
      )}
    </>
  );
}
