import { useState } from 'react';
import { mdiMagnify, mdiQrcodeScan } from '@mdi/js';
import { getAsset, listAssets, scanAssetQr } from '@eventra/api-client';
import type { AssetDto } from '@eventra/shared';
import { api } from '@/api';
import { AssetDetail } from '@/components/AssetDetail';
import { Button } from '@/components/Button';
import { Scanner, type ScanValue } from '@/components/Scanner';
import { Card, Field, Muted, Screen } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import { parseAssetCode, parseQrToken } from '@/lib/qr';

/** Ambil aset dari token QR atau nomor aset (AST-…). */
async function fetchAsset(value: ScanValue): Promise<AssetDto> {
  if (value.qrToken) return getAsset(api, (await scanAssetQr(api, value.qrToken)).id);
  const page = await listAssets(api, { q: value.assetCode, pageSize: 20 });
  const found = page.items.find((a) => a.code.toUpperCase() === value.assetCode);
  if (!found) throw new Error('Aset tidak ditemukan.');
  return found;
}

/** Cek aset: tulis nomor aset atau scan QR, lalu tampilkan detailnya (tanpa mengubah data). */
export function AssetCheckPage() {
  const [input, setInput] = useState('');
  const [asset, setAsset] = useState<AssetDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const lookup = async () => {
    setError(null);
    const code = parseAssetCode(input);
    const token = parseQrToken(input);
    // Nomor aset berawalan AST- diutamakan; selain itu token QR, lalu kode lain.
    const value: ScanValue | null = code?.startsWith('AST-')
      ? { assetCode: code }
      : token
        ? { qrToken: token }
        : code
          ? { assetCode: code }
          : null;
    if (!value) {
      setError('Kode tidak valid. Tulis nomor aset, mis. AST-000123.');
      return;
    }
    try {
      setAsset(await fetchAsset(value));
    } catch (e) {
      setAsset(null);
      setError(errorMessage(e));
    }
  };

  const onScan = async (value: ScanValue): Promise<string> => {
    const found = await fetchAsset(value);
    setAsset(found);
    setError(null);
    return found.code;
  };

  return (
    <Screen title="Cek aset">
      <Card>
        <Muted>Tulis nomor aset atau scan QR pada stiker untuk melihat detailnya.</Muted>
        <Field label="Nomor aset">
          <input
            className="input ev-control"
            autoCapitalize="characters"
            autoComplete="off"
            placeholder="AST-000123"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && input.trim()) void lookup();
            }}
          />
        </Field>
        {error && <p className="ev-error-text">{error}</p>}
        <Button
          className="ev-btn--block"
          icon={mdiMagnify}
          disabled={!input.trim()}
          onClick={lookup}
        >
          Cek
        </Button>
        <Button
          variant="secondary"
          className="ev-btn--block"
          icon={mdiQrcodeScan}
          onClick={() => setScanning(true)}
        >
          Scan QR
        </Button>
      </Card>

      {asset && <AssetDetail key={asset.id} asset={asset} />}

      <Scanner
        open={scanning}
        title="Scan QR aset"
        onScan={onScan}
        onClose={() => setScanning(false)}
        allowManual
        closeOnSuccess
      />
    </Screen>
  );
}
