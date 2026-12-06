import { useState } from 'react';
import { mdiCheckAll, mdiClose } from '@mdi/js';
import { errorMessage } from '@/lib/errors';
import { Button } from './Button';
import { Muted } from './ui';

export interface ChecklistItem {
  id: string;
  code: string;
  /** Baris kedua (nama produk, kondisi tercatat). */
  detail: string;
}

interface AssetChecklistProps {
  open: boolean;
  title: string;
  /** Teks di atas daftar, mis. kondisi yang akan dicatat untuk semua yang dicentang. */
  hint?: string;
  items: ChecklistItem[] | null;
  loading?: boolean;
  /** Proses satu aset; lempar error bila ditolak (aturan jumlah/status tetap ditegakkan server). */
  onConfirm: (id: string) => Promise<void>;
  onClose: () => void;
}

/**
 * Checklist aset sebagai pengganti scan di lapangan: centang aset yang benar-benar ada lalu
 * konfirmasi. Aset yang berhasil hilang dari daftar; yang ditolak tetap tampil dengan alasannya.
 */
export function AssetChecklist({
  open,
  title,
  hint,
  items,
  loading,
  onConfirm,
  onClose,
}: AssetChecklistProps) {
  const [checked, setChecked] = useState<string[]>([]);
  const [done, setDone] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  if (!open) return null;

  const visible = (items ?? []).filter((i) => !done.includes(i.id));
  const selected = checked.filter((id) => visible.some((i) => i.id === id));
  const allOn = visible.length > 0 && selected.length === visible.length;
  const toggle = (id: string) =>
    setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const confirmSelected = async () => {
    const failed: Record<string, string> = {};
    const ok: string[] = [];
    // Berurutan: aturan batas jumlah per produk dicek server pada tiap aset.
    for (const id of selected) {
      try {
        await onConfirm(id);
        ok.push(id);
      } catch (e) {
        failed[id] = errorMessage(e);
      }
    }
    setDone((prev) => [...prev, ...ok]);
    setChecked((prev) => prev.filter((id) => !ok.includes(id)));
    setErrors(failed);
  };

  return (
    <dialog className="modal modal-open ev-modal" open>
      <div className="modal-box ev-modal__box ev-scanner">
        <div className="ev-scanner__head">
          <h3 className="ev-modal__title">{title}</h3>
          <Button variant="ghost" size="sm" icon={mdiClose} aria-label="Tutup" onClick={onClose} />
        </div>
        {hint && <Muted>{hint}</Muted>}
        {loading || items === null ? (
          <Muted>Memuat daftar aset…</Muted>
        ) : visible.length === 0 ? (
          <Muted>
            {done.length > 0
              ? `Selesai: ${done.length} aset dikonfirmasi.`
              : 'Tidak ada aset yang bisa dicentang.'}
          </Muted>
        ) : (
          <>
            <label className="ev-inline">
              <input
                type="checkbox"
                className="checkbox checkbox-primary"
                checked={allOn}
                onChange={() => setChecked(allOn ? [] : visible.map((i) => i.id))}
              />
              <span>
                Pilih semua ({selected.length}/{visible.length})
              </span>
            </label>
            <ul className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto">
              {visible.map((i) => (
                <li key={i.id} className="rounded-lg border border-base-300 p-2">
                  <label className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      className="checkbox checkbox-primary mt-1"
                      checked={checked.includes(i.id)}
                      onChange={() => toggle(i.id)}
                    />
                    <span className="flex flex-col">
                      <span className="font-semibold">{i.code}</span>
                      <span className="text-sm text-base-content/70">{i.detail}</span>
                      {errors[i.id] && <span className="text-sm text-error">{errors[i.id]}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        <Button
          className="ev-btn--block"
          icon={mdiCheckAll}
          disabled={selected.length === 0}
          onClick={confirmSelected}
        >
          Konfirmasi ({selected.length})
        </Button>
      </div>
    </dialog>
  );
}
