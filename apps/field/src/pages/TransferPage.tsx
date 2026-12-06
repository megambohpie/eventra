import { useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  completeTransferHandover,
  completeTransferReceive,
  countTransferHandover,
  countTransferReceive,
  getTransfer,
  getTransferHandoverCandidates,
  scanTransferHandover,
  scanTransferReceive,
  uploadTransferItemPhoto,
} from '@eventra/api-client';
import {
  ASSET_CONDITIONS,
  TRANSFER_STATUS_BADGE,
  type AssetCondition,
  type TransferHandoverCandidateDto,
  type TransferDto,
  type TransferItemDto,
  type TransferLineDto,
} from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { AssetChecklist } from '@/components/AssetChecklist';
import { Badge } from '@/components/Badge';
import { Button } from '@/components/Button';
import { PhotoSlot } from '@/components/PhotoSlot';
import { Scanner, type ScanValue } from '@/components/Scanner';
import {
  Card,
  Choice,
  ErrorState,
  Field,
  Loading,
  Muted,
  Row,
  Screen,
  Section,
  Strong,
} from '@/components/ui';
import { useAsync } from '@/hooks/useAsync';
import { confirm } from '@/lib/confirm';
import { formatDate, formatDateTime } from '@/lib/format';
import { CONDITION_LABEL, TRANSFER_STATUS_LABEL } from '@/lib/labels';
import { notify } from '@/lib/notifications';

const CONDITION_OPTIONS = ASSET_CONDITIONS.map((value) => ({
  value,
  label: CONDITION_LABEL[value],
}));

const MAX_PHOTOS = 5;

/** Foto bukti kondisi satu barang pada cek di asal. */
function ItemPhoto({
  transferId,
  item,
  onDone,
}: {
  transferId: string;
  item: TransferItemDto;
  onDone: (t: TransferDto) => void;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File>();
  if (item.photoIds.length >= MAX_PHOTOS) return <Muted>Foto: {item.photoIds.length}</Muted>;
  if (!open) {
    return (
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Foto kondisi ({item.photoIds.length})
      </Button>
    );
  }
  return (
    <>
      <PhotoSlot label="Foto kondisi" file={file} onChange={setFile} />
      <Button
        size="sm"
        disabled={!file}
        onClick={async () => {
          if (!file) return;
          onDone(await uploadTransferItemPhoto(api, transferId, item.id, file));
          notify('success', 'Foto kondisi terunggah.');
          setFile(undefined);
          setOpen(false);
        }}
      >
        Unggah foto
      </Button>
    </>
  );
}

/** Jumlah barang hitungan: input angka + simpan. `initial` untuk nilai awal yang disarankan. */
function CountRow({
  line,
  initial,
  label,
  onSave,
}: {
  line: TransferLineDto;
  initial: number;
  label: string;
  onSave: (quantity: number) => Promise<void>;
}) {
  const [value, setValue] = useState(String(initial));
  return (
    <Field label={`${line.productName} (${line.unitLabel}) · ${label}`}>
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
          disabled={value === '' || !Number.isInteger(Number(value))}
          onClick={() => onSave(Number(value))}
        >
          Simpan
        </Button>
      </div>
    </Field>
  );
}

/**
 * Serah-terima antar-event di lokasi. Di asal (status PLANNED): cek, scan, hitung, foto kondisi,
 * lalu kunci. Di tujuan (IN_TRANSIT): cek dan terima apa yang dikunci di asal.
 */
export function TransferPage() {
  const { id = '' } = useParams();
  const { can } = useAuth();
  const { data, error, loading, reload, setData } = useAsync(() => getTransfer(api, id), id);
  const [mode, setMode] = useState<'HANDOVER' | 'RECEIVE' | null>(null);
  // Checklist = alternatif scan di lapangan (scan khusus untuk pengeluaran dari gudang).
  const [checklist, setChecklist] = useState<'HANDOVER' | 'RECEIVE' | null>(null);
  const [candidates, setCandidates] = useState<TransferHandoverCandidateDto[] | null>(null);
  const [condition, setCondition] = useState<AssetCondition>('GOOD');
  const [note, setNote] = useState('');

  if (data === null) {
    return (
      <Screen title="Transfer" back>
        {loading ? <Loading /> : <ErrorState message={error ?? 'Gagal memuat'} onRetry={reload} />}
      </Screen>
    );
  }
  const tr = data;
  const handedAll = tr.lines.every((l) => l.handed >= l.quantity);
  const pending = tr.items.filter((i) => !i.receivedAt);

  const onScan = async (value: ScanValue): Promise<string> => {
    const input = { ...value, condition, note: note.trim() || undefined };
    if (mode === 'RECEIVE') {
      setData(await scanTransferReceive(api, tr.id, input));
      return 'Diterima';
    }
    setData(await scanTransferHandover(api, tr.id, input));
    return condition === 'DAMAGED' ? 'Diserahkan (rusak)' : 'Diserahkan';
  };

  const openChecklist = async (which: 'HANDOVER' | 'RECEIVE') => {
    setChecklist(which);
    if (which === 'HANDOVER') {
      setCandidates(null);
      setCandidates(await getTransferHandoverCandidates(api, tr.id));
    }
  };

  /** Satu aset dari checklist: memakai endpoint yang sama dengan scan, lewat id aset. */
  const confirmChecklistAsset = async (assetId: string) => {
    const input = { assetId, condition, note: note.trim() || undefined };
    setData(
      checklist === 'RECEIVE'
        ? await scanTransferReceive(api, tr.id, input)
        : await scanTransferHandover(api, tr.id, input),
    );
  };

  const finishHandover = async () => {
    const short = tr.lines.filter((l) => l.handed < l.quantity);
    if (short.length > 0) {
      const ok = await confirm(
        'Jumlah belum sesuai rencana',
        `${short.map((l) => `${l.productName}: ${l.handed}/${l.quantity}`).join('; ')}. Kekurangan di lokasi asal menjadi tanggung jawab pesanan asal. Tetap kunci?`,
        'Kunci dengan kekurangan',
      );
      if (!ok) return;
    } else if (
      !(await confirm(
        'Kunci cek di asal?',
        'Setelah dikunci, daftar barang tidak dapat diubah.',
        'Kunci',
      ))
    ) {
      return;
    }
    setData(
      await completeTransferHandover(api, tr.id, {
        acceptShortfall: !handedAll,
        note: note.trim() || undefined,
      }),
    );
    notify('success', 'Cek di asal selesai. Barang siap dibawa ke tujuan.');
  };

  const finishReceive = async () => {
    if (
      !(await confirm(
        'Selesaikan penerimaan?',
        'Semua barang sudah dicek dan diterima.',
        'Selesai',
      ))
    ) {
      return;
    }
    setData(await completeTransferReceive(api, tr.id, { note: note.trim() || undefined }));
    notify('success', 'Penerimaan selesai.');
  };

  const conditionPicker = (
    <>
      <Choice
        label="Kondisi barang"
        value={condition}
        options={CONDITION_OPTIONS}
        onChange={setCondition}
      />
      <Field label="Catatan (opsional)">
        <input
          className="input ev-control"
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
    </>
  );

  return (
    <Screen title={tr.number} back onRefresh={reload}>
      <Card>
        <div className="ev-badges">
          <Badge variant={TRANSFER_STATUS_BADGE[tr.status]}>
            {TRANSFER_STATUS_LABEL[tr.status]}
          </Badge>
        </div>
        <Row label="Dari" value={`${tr.from.number} · ${tr.from.eventLocation}`} />
        <Row label="Selesai" value={formatDate(tr.from.endDate)} />
        <Row label="Ke" value={`${tr.to.number} · ${tr.to.eventLocation}`} />
        <Row label="Mulai" value={formatDate(tr.to.startDate)} />
        {tr.note && <Row label="Catatan" value={tr.note} />}
      </Card>

      <Section title="Rencana">
        {tr.lines.map((l) => (
          <Card key={l.productId}>
            <Strong>{l.productName}</Strong>
            <Muted>
              Rencana {l.quantity} {l.unitLabel} · diserahkan {l.handed}
            </Muted>
          </Card>
        ))}
      </Section>

      {tr.status === 'PLANNED' && can('transfer.handover') && (
        <Section title="Cek di lokasi asal">
          <Muted>
            Periksa kondisi tiap barang, scan QR, lalu foto bila ada kerusakan. Barang rusak tetap
            dikirim ke tujuan dan dicatat sebagai temuan di pesanan asal. Jumlah harus cocok dengan
            rencana; kekurangan menjadi tanggung jawab pesanan asal.
          </Muted>
          {conditionPicker}
          {tr.lines.some((l) => !l.countable) && (
            <>
              <Button className="ev-btn--block" onClick={() => setMode('HANDOVER')}>
                Scan barang diserahkan
              </Button>
              <Button
                className="ev-btn--block"
                variant="outline"
                onClick={() => openChecklist('HANDOVER')}
              >
                Checklist aset
              </Button>
            </>
          )}
          {tr.lines
            .filter((l) => l.countable)
            .map((l) => (
              <CountRow
                key={l.productId}
                line={l}
                initial={l.handed || l.quantity}
                label="jumlah diserahkan"
                onSave={async (quantity) => {
                  setData(
                    await countTransferHandover(api, tr.id, {
                      productId: l.productId,
                      quantity,
                      note: note.trim() || undefined,
                    }),
                  );
                  notify('success', 'Jumlah tersimpan.');
                }}
              />
            ))}
          {tr.items.length > 0 && (
            <Button className="ev-btn--block" variant="primary" onClick={finishHandover}>
              Kunci cek di asal
            </Button>
          )}
        </Section>
      )}

      {tr.items.length > 0 && (
        <Section title="Barang diserahkan">
          {tr.items.map((it) => (
            <Card key={it.id}>
              <Strong>{it.assetCode ?? `${it.productName} × ${it.quantity}`}</Strong>
              <Muted>
                {it.assetCode ? `${it.productName} · ` : ''}
                {it.conditionOut ? CONDITION_LABEL[it.conditionOut] : '-'}
                {it.conditionIn ? ` → ${CONDITION_LABEL[it.conditionIn]} di tujuan` : ''}
              </Muted>
              <div className="ev-badges">
                {it.damagedFromOrigin && <Badge variant="warning">Rusak dari asal</Badge>}
                <Badge variant={it.receivedAt ? 'success' : 'info'}>
                  {it.receivedAt ? `Diterima ${formatDateTime(it.receivedAt)}` : 'Belum diterima'}
                </Badge>
              </div>
              {tr.status === 'PLANNED' && can('transfer.handover') && (
                <ItemPhoto transferId={tr.id} item={it} onDone={setData} />
              )}
            </Card>
          ))}
        </Section>
      )}

      {tr.status === 'IN_TRANSIT' && can('transfer.handover') && (
        <Section title="Terima di lokasi tujuan">
          <Muted>
            Cek fisik barang lalu scan QR. Barang yang rusak dari lokasi asal akan ditandai dan
            gudang menyusulkan pengganti. Jumlah barang hitungan harus sama persis dengan yang
            diserahkan.
          </Muted>
          {conditionPicker}
          {pending.some((i) => i.assetId) && (
            <>
              <Button className="ev-btn--block" onClick={() => setMode('RECEIVE')}>
                Scan & terima barang
              </Button>
              <Button
                className="ev-btn--block"
                variant="outline"
                onClick={() => openChecklist('RECEIVE')}
              >
                Checklist aset diterima
              </Button>
            </>
          )}
          {tr.lines
            .filter((l) => l.countable)
            .filter((l) => pending.some((i) => i.productId === l.productId && !i.assetId))
            .map((l) => (
              <CountRow
                key={l.productId}
                line={l}
                initial={l.handed}
                label="jumlah diterima"
                onSave={async (quantity) => {
                  setData(
                    await countTransferReceive(api, tr.id, {
                      productId: l.productId,
                      quantity,
                      note: note.trim() || undefined,
                    }),
                  );
                  notify('success', 'Barang hitungan diterima.');
                }}
              />
            ))}
          {pending.length === 0 && (
            <Button className="ev-btn--block" variant="primary" onClick={finishReceive}>
              Selesaikan penerimaan
            </Button>
          )}
        </Section>
      )}

      {tr.status === 'RECEIVED' && (
        <Card>
          <Strong>Diterima {tr.receivedAt ? formatDateTime(tr.receivedAt) : ''}</Strong>
          <Muted>{tr.receivedByName ?? ''}</Muted>
        </Card>
      )}
      {tr.status === 'CANCELLED' && <Muted>Transfer dibatalkan: {tr.cancelReason ?? '-'}</Muted>}

      <AssetChecklist
        key={checklist ?? 'closed'}
        open={checklist !== null}
        title={checklist === 'RECEIVE' ? 'Checklist aset diterima' : 'Checklist aset diserahkan'}
        hint={`Centang aset yang benar-benar ada. Kondisi yang dicatat: ${CONDITION_LABEL[condition]}. Aset rusak sebaiknya dikonfirmasi terpisah dengan kondisi "Rusak".`}
        loading={checklist === 'HANDOVER' && candidates === null}
        items={
          checklist === 'RECEIVE'
            ? pending.flatMap((i) =>
                i.assetId && i.assetCode
                  ? [
                      {
                        id: i.assetId,
                        code: i.assetCode,
                        detail: `${i.productName} · asal ${i.conditionOut ? CONDITION_LABEL[i.conditionOut] : '-'}`,
                      },
                    ]
                  : [],
              )
            : candidates === null
              ? null
              : candidates.map((c) => ({
                  id: c.assetId,
                  code: c.code,
                  detail: `${c.productName} · ${CONDITION_LABEL[c.condition]}`,
                }))
        }
        onConfirm={confirmChecklistAsset}
        onClose={() => {
          setChecklist(null);
          setCandidates(null);
        }}
      />

      <Scanner
        open={mode !== null}
        title={mode === 'RECEIVE' ? 'Scan QR barang diterima' : 'Scan QR barang diserahkan'}
        allowManual={can('scan.manual')}
        onScan={onScan}
        onClose={() => setMode(null)}
      />
    </Screen>
  );
}
