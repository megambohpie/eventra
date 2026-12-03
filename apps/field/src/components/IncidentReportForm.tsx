import { useState } from 'react';
import { mdiSend } from '@mdi/js';
import { useNavigate } from 'react-router-dom';
import { createIncident, submitIncident, uploadIncidentPhoto } from '@eventra/api-client';
import {
  INCIDENT_KINDS,
  INCIDENT_URGENCIES,
  requiredPhotoKinds,
  type IncidentKind,
  type IncidentPhotoKind,
  type IncidentUrgency,
} from '@eventra/shared';
import { api } from '@/api';
import { INCIDENT_KIND_LABEL, incidentPhotoLabel, URGENCY_LABEL } from '@/lib/labels';
import { notify, notifyError } from '@/lib/notifications';
import { Button } from './Button';
import { PhotoSlot } from './PhotoSlot';
import { SearchSelect } from './SearchSelect';
import { Choice, Field, Muted } from './ui';

type Photos = Partial<Record<IncidentPhotoKind, File>>;

const URGENCY_OPTIONS = INCIDENT_URGENCIES.map((value) => ({
  value,
  label: URGENCY_LABEL[value],
}));

const KIND_OPTIONS = INCIDENT_KINDS.map((value) => ({ value, label: INCIDENT_KIND_LABEL[value] }));

/**
 * Formulir laporan sekali jalan (aset rusak / salah bawa barang): pilih aset → isi masalah → foto wajib → kirim.
 * Bila gagal setelah draft dibuat, buka detail insiden agar foto/pengiriman bisa dilanjutkan.
 */
export function IncidentReportForm({
  orderNumber,
  assets,
  products = [],
  initialAsset = '',
  detailBase = '/incidents',
}: {
  orderNumber: string;
  assets: { code: string; productName: string }[];
  /** Produk pesanan; pilihan "yang seharusnya dibawa" untuk laporan salah bawa. Kosong = hanya kerusakan (portal pelanggan). */
  products?: { id: string; name: string }[];
  /** Aset yang sudah terpilih (mis. dari tombol lapor pada daftar aset). */
  initialAsset?: string;
  /** Awalan rute detail insiden setelah laporan dibuat (`/p/incidents` untuk pelanggan). */
  detailBase?: string;
}) {
  const navigate = useNavigate();
  const [assetCode, setAssetCode] = useState(
    assets.some((a) => a.code === initialAsset) ? initialAsset : '',
  );
  const [kind, setKind] = useState<IncidentKind>('DAMAGE');
  const [expectedProductId, setExpectedProductId] = useState('');
  const [urgency, setUrgency] = useState<IncidentUrgency>('MEDIUM');
  const [description, setDescription] = useState('');
  const [locationNote, setLocationNote] = useState('');
  const [photos, setPhotos] = useState<Photos>({});

  const wrong = kind === 'WRONG_ITEM';
  const photoKinds = requiredPhotoKinds(kind);
  // Produk "seharusnya" tidak boleh sama dengan produk aset yang terpilih.
  const wrongProduct = assets.find((a) => a.code === assetCode)?.productName;
  const expectedOptions = products.filter((p) => p.name !== wrongProduct);

  const submit = async () => {
    if (!assetCode) {
      notifyError(wrong ? 'Pilih aset yang salah terbawa.' : 'Pilih aset yang rusak.');
      return;
    }
    if (wrong && !expectedProductId) {
      notifyError('Pilih produk yang seharusnya dibawa.');
      return;
    }
    if (description.trim().length < 5) {
      notifyError('Deskripsi masalah minimal 5 karakter.');
      return;
    }
    if (!photoKinds.every((k) => photos[k])) {
      notifyError(
        wrong
          ? 'Lampirkan foto barang yang terbawa dan foto barang dengan stiker aset.'
          : 'Lampirkan foto barang, foto kerusakan, dan foto barang dengan stiker aset.',
      );
      return;
    }
    let incidentId: string | null = null;
    try {
      const incident = await createIncident(api, {
        orderNumber,
        assetCode,
        kind,
        ...(wrong ? { expectedProductId } : {}),
        urgency,
        description,
        locationNote,
      });
      incidentId = incident.id;
      for (const photoKind of photoKinds) {
        const file = photos[photoKind];
        if (file) await uploadIncidentPhoto(api, incident.id, file, photoKind);
      }
      await submitIncident(api, incident.id);
      notify('success', `Laporan ${incident.number} terkirim.`);
    } catch {
      if (incidentId)
        notifyError('Laporan tersimpan sebagai draft. Lengkapi dan kirim dari detail.');
    }
    if (incidentId) void navigate(`${detailBase}/${incidentId}`, { replace: true });
  };

  return (
    <>
      {products.length > 0 && (
        <Choice
          label="Jenis laporan"
          value={kind}
          options={KIND_OPTIONS}
          onChange={(value) => {
            setKind(value);
            setExpectedProductId('');
          }}
        />
      )}
      <Field label={wrong ? 'Aset yang salah terbawa' : 'Aset yang rusak'}>
        <SearchSelect
          value={assetCode}
          options={assets.map((a) => ({ value: a.code, label: `${a.code} · ${a.productName}` }))}
          placeholder={
            assets.length ? 'Cari / pilih aset…' : 'Tidak ada aset yang dapat dilaporkan'
          }
          disabled={assets.length === 0}
          onChange={setAssetCode}
        />
      </Field>
      {wrong && (
        <Choice
          label="Produk yang seharusnya dibawa"
          value={expectedProductId}
          options={[
            { value: '', label: 'Pilih produk…' },
            ...expectedOptions.map((p) => ({ value: p.id, label: p.name })),
          ]}
          onChange={setExpectedProductId}
        />
      )}
      <Choice label="Urgensi" value={urgency} options={URGENCY_OPTIONS} onChange={setUrgency} />
      <Field label={wrong ? 'Keterangan (apa yang salah)' : 'Deskripsi masalah'}>
        <textarea
          className="textarea ev-control"
          rows={4}
          maxLength={2000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <Field label="Catatan lokasi (opsional)">
        <input
          className="input ev-control"
          maxLength={300}
          value={locationNote}
          onChange={(e) => setLocationNote(e.target.value)}
        />
      </Field>
      <div className="ev-photo-slots">
        <Muted>
          {wrong
            ? 'Wajib: foto barang yang terbawa dan foto barang dengan stiker aset terlihat.'
            : 'Wajib: foto barang, foto kerusakan, dan foto barang dengan stiker aset terlihat.'}
        </Muted>
        {photoKinds.map((photoKind) => (
          <PhotoSlot
            key={photoKind}
            label={incidentPhotoLabel(kind, photoKind)}
            file={photos[photoKind]}
            onChange={(file) => setPhotos((prev) => ({ ...prev, [photoKind]: file }))}
          />
        ))}
      </div>
      <Button variant="error" className="ev-btn--block" icon={mdiSend} onClick={submit}>
        Kirim laporan
      </Button>
    </>
  );
}
