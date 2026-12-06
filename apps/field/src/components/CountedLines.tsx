import { useState } from 'react';
import { countPickList, listProducts } from '@eventra/api-client';
import type { PickLineDto, PickListDto } from '@eventra/shared';
import { api } from '@/api';
import { Button } from '@/components/Button';
import { Card, Choice, Field, Muted, Section, Strong } from '@/components/ui';
import { useAsync } from '@/hooks/useAsync';
import { notify } from '@/lib/notifications';

type CountMode = 'OUT' | 'RETURN';

interface CountedLinesProps {
  list: PickListDto;
  canWrite: boolean;
  onChanged: (list: PickListDto) => void;
}

/** Satu baris barang hitungan: input jumlah (dikemas saat keluar, kembali saat retur) + simpan. */
function CountRow({
  line,
  mode,
  listId,
  onChanged,
}: {
  line: PickLineDto;
  mode: CountMode | null;
  listId: string;
  onChanged: (list: PickListDto) => void;
}) {
  const current = mode === 'RETURN' ? line.returned : line.packed;
  const [value, setValue] = useState(current === null ? '' : String(current));
  const valid = value !== '' && Number.isInteger(Number(value)) && Number(value) >= 0;

  return (
    <Card>
      <Strong>{line.productName}</Strong>
      <Muted>
        {line.extra ? 'Tambahan' : `Perlu ${line.required}`} · dikemas {line.packed ?? '-'} ·
        kembali {line.returned ?? '-'}
      </Muted>
      {mode && (
        <Field label={mode === 'OUT' ? 'Jumlah dikemas' : 'Jumlah kembali'}>
          <div className="ev-inline">
            <input
              className="input ev-control"
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <Button
              size="sm"
              disabled={!valid}
              onClick={async () => {
                onChanged(
                  await countPickList(api, listId, {
                    action: mode,
                    productId: line.productId,
                    quantity: Number(value),
                  }),
                );
                notify('success', 'Jumlah tersimpan.');
              }}
            >
              Simpan
            </Button>
          </div>
        </Field>
      )}
    </Card>
  );
}

/** Tambah barang tanpa QR di luar pesanan (aksesori include, mis. kabel jumper). */
function AddExtra({
  list,
  onChanged,
}: {
  list: PickListDto;
  onChanged: (list: PickListDto) => void;
}) {
  const products = useAsync(() => listProducts(api, { pageSize: 100 }), 'extra-products');
  const [productId, setProductId] = useState('');
  const [quantity, setQuantity] = useState('');
  const taken = new Set(list.lines.map((l) => l.productId));
  const options = (products.data?.items ?? [])
    .filter((p) => p.active && p.stockMode === 'UNLIMITED' && !taken.has(p.id))
    .map((p) => ({ value: p.id, label: p.name }));
  if (options.length === 0) return null;
  const valid = productId !== '' && quantity !== '' && Number(quantity) >= 0;

  return (
    <Card>
      <Strong>Tambah aksesori hitungan</Strong>
      <Muted>Barang tanpa QR di luar pesanan (tidak dihargai), mis. kabel jumper.</Muted>
      <Choice
        label="Barang"
        value={productId}
        options={[{ value: '', label: 'Pilih barang…' }, ...options]}
        onChange={setProductId}
      />
      <Field label="Jumlah dikemas">
        <div className="ev-inline">
          <input
            className="input ev-control"
            type="number"
            inputMode="numeric"
            min={0}
            step={1}
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!valid}
            onClick={async () => {
              onChanged(
                await countPickList(api, list.id, {
                  action: 'OUT',
                  productId,
                  quantity: Number(quantity),
                  extra: true,
                }),
              );
              notify('success', 'Aksesori ditambahkan.');
              setProductId('');
              setQuantity('');
            }}
          >
            Tambah
          </Button>
        </div>
      </Field>
    </Card>
  );
}

/**
 * Barang stok tidak terbatas (tanpa QR): keluar/kembalinya dibuktikan dengan hitung jumlah.
 * Selisih saat kembali dicatat tetapi tidak memblokir pengembalian.
 */
export function CountedLines({ list, canWrite, onChanged }: CountedLinesProps) {
  const lines = list.lines.filter((l) => l.unlimited);
  const preparing = list.status === 'OPEN' || list.status === 'VERIFIED';
  const returning = list.status === 'DISPATCHED' || list.status === 'RETURN_ISSUE';
  const mode: CountMode | null = !canWrite ? null : preparing ? 'OUT' : returning ? 'RETURN' : null;
  if (lines.length === 0 && !(canWrite && preparing)) return null;

  return (
    <Section title="Barang hitungan (tanpa QR)">
      {lines.map((l) => (
        // Key memuat nilai tersimpan agar input ikut segar setelah disimpan/dimuat ulang.
        <CountRow
          key={`${l.productId}:${mode}:${mode === 'RETURN' ? l.returned : l.packed}`}
          line={l}
          mode={mode}
          listId={list.id}
          onChanged={onChanged}
        />
      ))}
      {canWrite && preparing && <AddExtra list={list} onChanged={onChanged} />}
    </Section>
  );
}
