import type { PickLineDto } from '@eventra/shared';

const num = (n: number): number => Number(n.toFixed(2));

/** Ringkasan per produk saat scan: dibutuhkan vs sudah dipindai (stok tidak terbatas tidak ikut). */
export function ScanSummary({
  lines,
  field,
}: {
  lines: PickLineDto[];
  /** `picked` untuk pilih aset, `verified` untuk verifikasi akhir. */
  field: 'picked' | 'verified';
}) {
  const rows = lines.filter((l) => !l.unlimited);
  if (rows.length === 0) return null;
  return (
    <ul className="ev-scansummary">
      {rows.map((l) => {
        const done = l[field];
        return (
          <li key={l.productId} className="ev-scansummary__item" data-done={done >= l.required}>
            <span className="ev-scansummary__name">{l.productName}</span>
            <span className="ev-scansummary__count">
              {num(done)} / {num(l.required)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
