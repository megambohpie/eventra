import {
  getAssetHistory,
  getAssetMetrics,
  listAssetRentals,
  listServiceTickets,
} from '@eventra/api-client';
import {
  ASSET_STATUS_BADGE,
  INSPECTION_RESULTS,
  type AssetCondition,
  type AssetDto,
  type AssetEventDto,
  type AssetEventType,
} from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { useAsync } from '@/hooks/useAsync';
import { formatDate, formatDateTime, formatRupiah } from '@/lib/format';
import {
  ASSET_STATUS_LABEL,
  CONDITION_LABEL,
  ORDER_STATUS_LABEL,
  SERVICE_TICKET_STATUS_LABEL,
} from '@/lib/labels';
import { Badge } from './Badge';
import { Card, EmptyState, ErrorState, Loading, Muted, Row, Section, Strong } from './ui';

const EVENT_LABEL: Record<AssetEventType, string> = {
  RECEIVED: 'Diterima ke stok',
  CREATED: 'Aset dibuat',
  STATUS_CHANGED: 'Status berubah',
  CONDITION_CHANGED: 'Kondisi berubah',
  LOCATION_CHANGED: 'Lokasi berubah',
  QR_REGENERATED: 'QR dibuat ulang',
  UPDATED: 'Data diperbarui',
};

const INSPECTION_LABEL: Record<(typeof INSPECTION_RESULTS)[number], string> = {
  PASSED: 'Lolos',
  FAILED: 'Tidak lolos',
};

const conditionFlow = (from: AssetCondition | null, to: AssetCondition | null) =>
  [from && CONDITION_LABEL[from], to && CONDITION_LABEL[to]].filter(Boolean).join(' → ');

/** "dari → ke"; bila nilai awal kosong cukup nilai akhirnya. */
const change = (from?: string | null, to?: string | null) =>
  from ? `${from} → ${to ?? '-'}` : `→ ${to ?? '-'}`;

function eventLines(e: AssetEventDto): string[] {
  const lines: string[] = [];
  if (e.fromStatus || e.toStatus) {
    lines.push(
      change(
        e.fromStatus && ASSET_STATUS_LABEL[e.fromStatus],
        e.toStatus && ASSET_STATUS_LABEL[e.toStatus],
      ),
    );
  }
  if (e.fromCondition || e.toCondition) {
    lines.push(
      change(
        e.fromCondition && CONDITION_LABEL[e.fromCondition],
        e.toCondition && CONDITION_LABEL[e.toCondition],
      ),
    );
  }
  if (e.fromLocation || e.toLocation) lines.push(change(e.fromLocation, e.toLocation));
  if (e.type === 'UPDATED' && e.note) lines.push(`Kolom: ${e.note}`);
  else if (e.type === 'RECEIVED' && e.receiptNumber) lines.push(e.receiptNumber);
  else if (e.note) lines.push(e.note);
  return lines;
}

function Metrics({ assetId }: { assetId: string }) {
  const { data, error, loading, reload } = useAsync(() => getAssetMetrics(api, assetId), assetId);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;
  if (!data) return null;
  return (
    <Card>
      <Row label="Umur" value={`${data.ageDays ?? 0} hari`} />
      <Row label="Jumlah disewa" value={String(data.rentalCount)} />
      <Row label="Hari disewa" value={`${data.rentalDays} hari`} />
      <Row label="Tiket servis" value={String(data.serviceCount)} />
      {data.serviceCost !== null && (
        <Row label="Biaya servis" value={formatRupiah(data.serviceCost)} />
      )}
      <Row label="Laporan kerusakan" value={String(data.incidentCount)} />
    </Card>
  );
}

function Rentals({ assetId }: { assetId: string }) {
  const { data, error, loading, reload } = useAsync(() => listAssetRentals(api, assetId), assetId);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;
  if (!data || data.length === 0) return <EmptyState message="Belum pernah disewa." />;
  return (
    <>
      {data.map((r) => (
        <Card key={`${r.orderId}-${r.dispatchedAt}`}>
          <div className="ev-between">
            <Strong>{r.orderNumber}</Strong>
            <Badge variant="neutral">{ORDER_STATUS_LABEL[r.orderStatus]}</Badge>
          </div>
          <Muted>
            {r.customerName} · {r.eventLocation}
          </Muted>
          <Muted>
            {formatDate(r.startDate)} – {formatDate(r.endDate)} ({r.days} hari)
          </Muted>
          <Muted>
            Keluar {formatDateTime(r.dispatchedAt)}
            {' · '}
            {r.returnedAt ? `Kembali ${formatDateTime(r.returnedAt)}` : 'Belum kembali'}
          </Muted>
          {(r.dispatchCondition || r.returnCondition) && (
            <Muted>Kondisi: {conditionFlow(r.dispatchCondition, r.returnCondition)}</Muted>
          )}
          {r.returnNote && <Muted>{r.returnNote}</Muted>}
        </Card>
      ))}
    </>
  );
}

function Services({ assetId }: { assetId: string }) {
  const { data, error, loading, reload } = useAsync(
    () => listServiceTickets(api, { assetId, pageSize: 100 }),
    assetId,
  );
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;
  if (!data || data.items.length === 0) return <EmptyState message="Belum ada riwayat servis." />;
  return (
    <>
      {data.items.map((s) => (
        <Card key={s.id}>
          <div className="ev-between">
            <Strong>{s.number}</Strong>
            <div className="ev-badges">
              <Badge variant="neutral">{SERVICE_TICKET_STATUS_LABEL[s.status]}</Badge>
              {s.inspection && (
                <Badge variant={s.inspection === INSPECTION_RESULTS[0] ? 'success' : 'error'}>
                  {INSPECTION_LABEL[s.inspection]}
                </Badge>
              )}
            </div>
          </div>
          <Muted>{s.complaint}</Muted>
          {s.actionTaken && <Muted>Tindakan: {s.actionTaken}</Muted>}
          <Muted>
            {[
              formatDateTime(s.completedAt ?? s.startedAt ?? s.createdAt),
              s.vendor,
              s.incidentNumber,
              s.cost == null ? null : formatRupiah(s.cost),
            ]
              .filter(Boolean)
              .join(' · ')}
          </Muted>
          <Muted>Kondisi: {conditionFlow(s.conditionBefore, s.conditionAfter)}</Muted>
        </Card>
      ))}
    </>
  );
}

function History({ assetId }: { assetId: string }) {
  const { data, error, loading, reload } = useAsync(() => getAssetHistory(api, assetId), assetId);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;
  if (!data || data.length === 0) return <EmptyState message="Belum ada riwayat." />;
  return (
    <Card>
      <ul className="ev-timeline">
        {data.map((e) => (
          <li key={e.id} className="ev-timeline__item">
            <p className="ev-timeline__title">{EVENT_LABEL[e.type]}</p>
            {eventLines(e).map((line) => (
              <p key={line} className="ev-muted">
                {line}
              </p>
            ))}
            <p className="ev-muted">
              {formatDateTime(e.createdAt)}
              {e.actor ? ` · oleh ${e.actor}` : ''}
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Detail aset selengkap web: informasi, pemakaian, riwayat sewa, riwayat servis, dan riwayat aset. */
export function AssetDetail({ asset }: { asset: AssetDto }) {
  const { can } = useAuth();
  return (
    <>
      <Card>
        <Strong>{asset.code}</Strong>
        <div className="ev-badges">
          <Badge variant={ASSET_STATUS_BADGE[asset.status]}>
            {ASSET_STATUS_LABEL[asset.status]}
          </Badge>
          {asset.needsAttention && <Badge variant="warning">Perlu perhatian</Badge>}
        </div>
        <Row label="Barang" value={asset.product.name} />
        <Row label="Serial" value={asset.serial ?? '-'} />
        <Row label="Merek" value={asset.brand ?? '-'} />
        <Row label="Kelompok" value={asset.batchLabel ?? '-'} />
        <Row label="Kondisi" value={CONDITION_LABEL[asset.condition]} />
        <Row label="Lokasi" value={asset.location?.name ?? '-'} />
        <Row label="Pemasok" value={asset.supplier ?? '-'} />
        <Row
          label="Tanggal beli"
          value={asset.purchaseDate ? formatDate(asset.purchaseDate) : '-'}
        />
        {asset.purchasePrice != null && (
          <Row label="Harga beli" value={formatRupiah(asset.purchasePrice)} />
        )}
        <Row label="Penerimaan stok" value={asset.receiptNumber ?? '-'} />
        <Row label="Catatan" value={asset.notes ?? '-'} />
      </Card>
      <Section title="Pemakaian dan biaya">
        <Metrics assetId={asset.id} />
      </Section>
      {can('order.read') && (
        <Section title="Riwayat sewa">
          <Rentals assetId={asset.id} />
        </Section>
      )}
      {can('service.read') && (
        <Section title="Riwayat servis">
          <Services assetId={asset.id} />
        </Section>
      )}
      <Section title="Riwayat aset">
        <History assetId={asset.id} />
      </Section>
    </>
  );
}
