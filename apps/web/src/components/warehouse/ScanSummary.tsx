import { useTranslation } from 'react-i18next';
import type { PickListDto } from '@eventra/shared';

const num = (n: number): number => Number(n.toFixed(2));

/**
 * Ringkasan per produk saat memilih/verifikasi aset: dibutuhkan vs sudah di-scan, sehingga terlihat
 * produk mana yang masih kurang. Baris stok tidak terbatas (dihitung jumlah) tidak ikut.
 */
export function ScanSummary({ pick, mode }: { pick: PickListDto; mode: 'PICK' | 'VERIFY' }) {
  const { t } = useTranslation();
  const lines = pick.lines.filter((l) => !l.unlimited);
  if (lines.length === 0) return null;

  return (
    <div className="ev-table-wrap">
      <table className="table table-sm">
        <thead className="ev-table__head">
          <tr>
            <th>{t('warehouse.detail.summaryProduct')}</th>
            <th>{t('warehouse.detail.summaryNeeded')}</th>
            <th>
              {t(
                mode === 'PICK'
                  ? 'warehouse.detail.summaryPicked'
                  : 'warehouse.detail.summaryVerified',
              )}
            </th>
            <th>{t('warehouse.detail.summaryRemaining')}</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => {
            const done = mode === 'PICK' ? l.picked : l.verified;
            const rest = Math.max(l.required - done, 0);
            return (
              <tr key={l.productId} className="ev-scansummary__row" data-done={rest === 0}>
                <td>{l.productName}</td>
                <td>{num(l.required)}</td>
                <td>{num(done)}</td>
                <td>{rest === 0 ? t('warehouse.detail.summaryComplete') : num(rest)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
