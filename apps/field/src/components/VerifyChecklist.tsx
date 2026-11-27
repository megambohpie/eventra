import { useState } from 'react';
import { mdiCheckboxMarkedOutline } from '@mdi/js';
import { scanPickList } from '@eventra/api-client';
import type { PickListDto } from '@eventra/shared';
import { api } from '@/api';
import { errorMessage } from '@/lib/errors';
import { notify } from '@/lib/notifications';
import { Button } from './Button';
import { Muted } from './ui';

/**
 * Verifikasi akhir lewat checklist (tanpa scan). Untuk yang punya izin `scan.manual` (gudang, Owner, Admin)
 * ; tiap aset tercatat sebagai scan event MANUAL. Peran lain: checklist hanya-lihat.
 */
export function VerifyChecklist({
  list,
  manualAllowed,
  onChanged,
}: {
  list: PickListDto;
  manualAllowed: boolean;
  onChanged: (list: PickListDto) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const items = list.items.filter((i) => i.status === 'PICKED' || i.status === 'VERIFIED');
  const pending = items.filter((i) => i.status === 'PICKED');
  const chosen = selected.filter((id) => pending.some((i) => i.id === id));
  const allChosen = pending.length > 0 && chosen.length === pending.length;
  if (items.length === 0) return null;

  const toggle = (id: string) =>
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));

  const verify = async () => {
    setError(null);
    let done = 0;
    let latest: PickListDto | null = null;
    try {
      for (const item of pending.filter((i) => chosen.includes(i.id))) {
        latest = (await scanPickList(api, list.id, { action: 'VERIFY', assetCode: item.assetCode }))
          .pickList;
        done += 1;
      }
      notify('success', `${done} aset terverifikasi`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSelected([]);
      if (latest) onChanged(latest);
    }
  };

  return (
    <div className="ev-checklist">
      <div className="ev-checklist__head">
        <label className="ev-checklist__all">
          <input
            type="checkbox"
            className="checkbox checkbox-sm checkbox-primary"
            disabled={!manualAllowed || pending.length === 0}
            checked={allChosen}
            onChange={() => setSelected(allChosen ? [] : pending.map((i) => i.id))}
          />
          Pilih semua
        </label>
        <Muted>
          {items.length - pending.length}/{items.length} terverifikasi
        </Muted>
      </div>
      <ul className="ev-checklist__list">
        {items.map((item) => (
          <li key={item.id} className="ev-checklist__item">
            <label className="ev-checklist__label">
              <input
                type="checkbox"
                className="checkbox checkbox-sm checkbox-primary"
                checked={item.status === 'VERIFIED' || selected.includes(item.id)}
                disabled={item.status !== 'PICKED' || !manualAllowed}
                onChange={() => toggle(item.id)}
              />
              <span>
                <strong>{item.assetCode}</strong>
                <span className="ev-checklist__sub">{item.productName}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {manualAllowed ? (
        <Button
          variant="secondary"
          className="ev-btn--block"
          icon={mdiCheckboxMarkedOutline}
          disabled={chosen.length === 0}
          onClick={verify}
        >
          Verifikasi terpilih ({chosen.length})
        </Button>
      ) : (
        <Muted>Verifikasi akhir untuk peran Anda wajib scan QR aset.</Muted>
      )}
      {error && <p className="ev-error-text">{error}</p>}
    </div>
  );
}
