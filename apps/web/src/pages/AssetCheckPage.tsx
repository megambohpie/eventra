import { useState } from 'react';
import { mdiMagnify, mdiQrcodeScan } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { listAssets, scanAssetQr } from '@eventra/api-client';
import { api } from '@/api';
import { AssetDetailView } from '@/components/assets/AssetDetailView';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { PageCard, PageHeader } from '@/components/ui/PageCard';
import { Scanner, type ScanValue } from '@/components/ui/Scanner';
import { notifyError } from '@/lib/notifications';
import { parseAssetCode, parseQrToken } from '@/lib/qr';

/** Cek aset: scan QR atau ketik nomor aset, lalu tampilkan detail aset di halaman. */
export function AssetCheckPage() {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [assetId, setAssetId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  /** Terjemahkan token QR atau nomor aset menjadi id aset. */
  const resolveId = async (value: ScanValue): Promise<string> => {
    if (value.qrToken) return (await scanAssetQr(api, value.qrToken)).id;
    const page = await listAssets(api, { q: value.assetCode, pageSize: 20 });
    const found = page.items.find((a) => a.code.toUpperCase() === value.assetCode);
    if (!found) throw new Error(t('assetCheck.notFound'));
    return found.id;
  };

  const lookup = async (raw: string) => {
    const code = parseAssetCode(raw);
    const token = parseQrToken(raw);
    // Nomor aset berawalan AST- diutamakan; selain itu token QR, lalu kode lain.
    const value: ScanValue | null = code?.startsWith('AST-')
      ? { assetCode: code }
      : token
        ? { qrToken: token }
        : code
          ? { assetCode: code }
          : null;
    if (!value) {
      notifyError(t('scanner.invalid'));
      return;
    }
    try {
      setAssetId(await resolveId(value));
    } catch (e) {
      setAssetId(null);
      notifyError(e instanceof Error ? e.message : t('assetCheck.notFound'));
    }
  };

  const onScan = async (value: ScanValue) => {
    setAssetId(await resolveId(value));
    setScanning(false);
  };

  return (
    <div className="ev-detail">
      <PageCard>
        <PageHeader title={t('assetCheck.title')} subtitle={t('assetCheck.subtitle')} />
        <div className="ev-asset-check__form">
          <label className="input ev-asset-check__input">
            <Icon path={mdiMagnify} className="ev-input-icon" />
            <input
              autoComplete="off"
              autoCapitalize="characters"
              placeholder={t('assetCheck.placeholder')}
              aria-label={t('assetCheck.placeholder')}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && input.trim()) void lookup(input);
              }}
            />
          </label>
          <Button
            variant="primary"
            icon={mdiMagnify}
            disabled={!input.trim()}
            onClick={() => lookup(input)}
          >
            {t('assetCheck.check')}
          </Button>
          <Button icon={mdiQrcodeScan} onClick={() => setScanning(true)}>
            {t('assetCheck.scan')}
          </Button>
        </div>
      </PageCard>
      {assetId ? (
        <AssetDetailView key={assetId} id={assetId} />
      ) : (
        <PageCard>
          <p className="ev-hint">{t('assetCheck.empty')}</p>
        </PageCard>
      )}
      <Scanner
        open={scanning}
        title={t('assetCheck.scan')}
        onScan={onScan}
        onClose={() => setScanning(false)}
        allowManual
      />
    </div>
  );
}
