import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiRequestError, portalLoginByQr } from '@eventra/api-client';
import { portalQrLoginSchema } from '@eventra/shared';
import { api } from '@/api';
import { errorMessage } from '@/lib/errors';
import { setPortal } from '@/lib/session';
import { Button } from './Button';
import { Field, Muted } from './ui';

/**
 * Langkah kedua login lewat QR surat jalan: pemegang surat jalan memasukkan 4 digit terakhir nomor
 * HP pemesan sebagai verifikasi, lalu masuk ke portal pesanan pada dokumen itu.
 */
export function QrLoginForm({ token, onCancel }: { token: string; onCancel: () => void }) {
  const navigate = useNavigate();
  const [digits, setDigits] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const parsed = portalQrLoginSchema.safeParse({ token, phoneLast4: digits });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Periksa isian Anda.');
      return;
    }
    setBusy(true);
    try {
      setPortal(await portalLoginByQr(api, parsed.data));
      void navigate('/p', { replace: true });
    } catch (e) {
      // Pesan server untuk QR lebih tepat daripada pesan umum login nomor HP.
      setError(
        e instanceof ApiRequestError && e.code === 'INVALID_PORTAL_CREDENTIALS'
          ? e.message
          : errorMessage(e),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="ev-qrlogin" onSubmit={submit}>
      <Muted>
        QR surat jalan terbaca. Untuk keamanan, masukkan 4 digit terakhir nomor HP yang dipakai saat
        memesan.
      </Muted>
      <Field label="4 digit terakhir nomor HP">
        <input
          className="input ev-control ev-qrlogin__input"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={4}
          autoComplete="off"
          autoFocus
          placeholder="••••"
          value={digits}
          onChange={(e) => setDigits(e.target.value.replace(/\D/g, '').slice(0, 4))}
        />
      </Field>
      {error && <p className="ev-error-text">{error}</p>}
      <Button type="submit" className="ev-btn--block" loading={busy} disabled={digits.length !== 4}>
        Masuk
      </Button>
      <Button variant="ghost" className="ev-btn--block" onClick={onCancel}>
        Batal
      </Button>
    </form>
  );
}
