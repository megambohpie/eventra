import { useEffect, useRef, useState } from 'react';
import { mdiAlertCircle, mdiCheckCircle, mdiClockOutline, mdiLoading } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { getAssetLabelsPdf } from '@eventra/api-client';
import { MAX_LABELS } from '@eventra/shared';
import { api } from '@/api';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Modal } from '@/components/ui/Modal';
import { downloadBlob } from '@/lib/download';

/** Jumlah label per berkas PDF; harus ≤ MAX_LABELS (batas API per permintaan). */
export const LABEL_PART_SIZE = Math.min(50, MAX_LABELS);

type PartStatus = 'waiting' | 'working' | 'done' | 'failed';
interface Part {
  status: PartStatus;
  /** 0–100; hanya bermakna saat working/done. */
  percent: number;
  error?: string;
}

export interface LabelAsset {
  id: string;
  code: string;
}

interface LabelPrintDialogProps {
  /** Aset yang dicetak; null = dialog tertutup. */
  assets: LabelAsset[] | null;
  /** Awalan nama berkas, mis. `label-qr`. */
  baseName: string;
  onClose: () => void;
}

/** Dialog cetak label: membagi per 50 label, menampilkan tiap bagian beserta persentasenya. */
export function LabelPrintDialog({ assets, baseName, onClose }: LabelPrintDialogProps) {
  if (!assets) return null;
  return <LabelPrintRun assets={assets} baseName={baseName} onClose={onClose} />;
}

function LabelPrintRun({
  assets,
  baseName,
  onClose,
}: {
  assets: LabelAsset[];
  baseName: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  // Urut kode aset agar rentang tiap bagian (dan nama berkasnya) berurutan.
  const [sorted] = useState(() => [...assets].sort((a, b) => a.code.localeCompare(b.code)));
  const ids = sorted.map((a) => a.id);
  const total = Math.ceil(ids.length / LABEL_PART_SIZE);
  const [parts, setParts] = useState<Part[]>(() =>
    Array.from({ length: total }, () => ({ status: 'waiting', percent: 0 })),
  );
  const [running, setRunning] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const stop = useRef(false);
  const started = useRef(false);

  const patch = (index: number, change: Partial<Part>) =>
    setParts((prev) => prev.map((p, i) => (i === index ? { ...p, ...change } : p)));

  /** Proses bagian yang belum selesai (menunggu atau gagal) secara berurutan. */
  const run = async (only: number[]) => {
    stop.current = false;
    setCancelled(false);
    setRunning(true);
    for (const index of only) {
      if (stop.current) {
        setCancelled(true);
        break;
      }
      patch(index, { status: 'working', percent: 0, error: undefined });
      try {
        const slice = ids.slice(index * LABEL_PART_SIZE, (index + 1) * LABEL_PART_SIZE);
        const blob = await getAssetLabelsPdf(api, slice, (fraction) =>
          // Sisa 10% untuk tahap menyimpan berkas setelah unduhan selesai.
          patch(index, { percent: Math.round(fraction * 90) }),
        );
        const first = sorted[index * LABEL_PART_SIZE]?.code ?? '';
        const last = sorted[Math.min((index + 1) * LABEL_PART_SIZE, sorted.length) - 1]?.code ?? '';
        // Contoh: label-qr-2-AST-000051-AST-000100.pdf (nomor bagian + rentang kode aset).
        const range = first === last ? first : `${first}-${last}`;
        downloadBlob(blob, `${baseName}-${index + 1}-${range}.pdf`);
        patch(index, { status: 'done', percent: 100 });
      } catch {
        // Alasan dari server sudah tampil sebagai notifikasi oleh client API.
        patch(index, { status: 'failed', percent: 0, error: t('assets.labelDialog.failedHint') });
      }
    }
    setRunning(false);
  };

  // Mulai otomatis saat dialog dibuka (ref mencegah dobel jalan di StrictMode).
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run(Array.from({ length: total }, (_, i) => i));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const done = parts.filter((p) => p.status === 'done').length;
  const failed = parts.filter((p) => p.status === 'failed').length;
  const overall = Math.round(parts.reduce((sum, p) => sum + p.percent, 0) / total);
  const finished = !running && done === total;
  const remaining = parts.flatMap((p, i) =>
    p.status === 'waiting' || p.status === 'failed' ? [i] : [],
  );

  const close = () => {
    stop.current = true;
    onClose();
  };

  return (
    <Modal open title={t('assets.labelDialog.title')} onClose={close}>
      <div className="space-y-3">
        <p className="text-sm">
          {t('assets.labelDialog.summary', {
            labels: ids.length,
            count: total,
            size: LABEL_PART_SIZE,
          })}
        </p>
        <div>
          <div className="mb-1 flex justify-between text-sm font-medium">
            <span>{t('assets.labelDialog.overall', { done, total })}</span>
            <span>{overall}%</span>
          </div>
          <progress className="progress progress-primary w-full" value={overall} max={100} />
        </div>
        <ul
          className="max-h-72 space-y-2 overflow-y-auto"
          aria-label={t('assets.labelDialog.parts')}
        >
          {parts.map((p, i) => {
            const from = i * LABEL_PART_SIZE + 1;
            const firstCode = sorted[i * LABEL_PART_SIZE]?.code;
            const lastCode = sorted[Math.min(from + LABEL_PART_SIZE - 2, ids.length - 1)]?.code;
            const to = Math.min((i + 1) * LABEL_PART_SIZE, ids.length);
            return (
              <li key={from} className="rounded-lg border border-base-300 p-2">
                <div className="flex items-center gap-2 text-sm">
                  <Icon
                    path={
                      p.status === 'done'
                        ? mdiCheckCircle
                        : p.status === 'failed'
                          ? mdiAlertCircle
                          : p.status === 'working'
                            ? mdiLoading
                            : mdiClockOutline
                    }
                    className={
                      p.status === 'done'
                        ? 'text-success'
                        : p.status === 'failed'
                          ? 'text-error'
                          : p.status === 'working'
                            ? 'animate-spin text-primary'
                            : 'text-base-content/50'
                    }
                  />
                  <span className="font-medium">
                    {t('assets.labelDialog.part', { n: i + 1, total })}
                  </span>
                  <span className="text-base-content/60">
                    {t('assets.labelDialog.range', { from, to })} · {firstCode}–{lastCode}
                  </span>
                  <span className="ml-auto tabular-nums">
                    {p.status === 'waiting'
                      ? t('assets.labelDialog.waiting')
                      : p.status === 'failed'
                        ? t('assets.labelDialog.failed')
                        : `${p.percent}%`}
                  </span>
                </div>
                <progress
                  className={`progress mt-1 w-full ${p.status === 'failed' ? 'progress-error' : 'progress-primary'}`}
                  value={p.percent}
                  max={100}
                />
                {p.error && <p className="mt-1 text-xs text-error">{p.error}</p>}
              </li>
            );
          })}
        </ul>
        {finished && (
          <p className="text-sm font-medium text-success" role="status">
            {t('assets.labelDialog.allDone', { count: total })}
          </p>
        )}
        {cancelled && !running && (
          <p className="text-sm text-warning" role="status">
            {t('assets.labelDialog.cancelled', { done, total })}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {running ? (
            <Button
              variant="ghost"
              onClick={() => {
                stop.current = true;
              }}
            >
              {t('assets.labelDialog.cancel')}
            </Button>
          ) : (
            <>
              {(failed > 0 || cancelled) && remaining.length > 0 && (
                <Button variant="secondary" onClick={() => run(remaining)}>
                  {t('assets.labelDialog.retry', { count: remaining.length })}
                </Button>
              )}
              <Button onClick={close}>{t('common.close')}</Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
