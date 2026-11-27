import { useState, type FormEvent } from 'react';
import { mdiFingerprint, mdiQrcodeScan } from '@mdi/js';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { portalLogin } from '@eventra/api-client';
import { loginSchema, portalLoginSchema } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/Button';
import { PasswordInput } from '@/components/PasswordInput';
import { QrLoginForm } from '@/components/QrLoginForm';
import { Scanner } from '@/components/Scanner';
import { Field, Muted } from '@/components/ui';
import { DEMO_PASSWORD } from '@/lib/demoAccounts';
import { errorMessage } from '@/lib/errors';
import {
  hasLocalPasskey,
  loginWithPasskey,
  passkeyErrorMessage,
  passkeySupported,
} from '@/lib/passkey';
import { parseDeliveryNoteToken } from '@/lib/qr';
import { setPortal, setSession } from '@/lib/session';

type Mode = 'customer' | 'staff';

/** Masuk pelanggan (no HP + no pesanan, satu pesanan per login) atau staf (email + kata sandi). */
export function LoginPage() {
  const { status, login } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const from = (location.state as { from?: { pathname: string; search?: string } } | null)?.from;
  const [mode, setMode] = useState<Mode>('customer');
  const [phone, setPhone] = useState('');
  const [orderNumber, setOrderNumber] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [qrToken, setQrToken] = useState<string | null>(null);

  if (status === 'authenticated') {
    return <Navigate to={from ? `${from.pathname}${from.search ?? ''}` : '/'} replace />;
  }

  const submitCustomer = async () => {
    const parsed = portalLoginSchema.safeParse({ phone, orderNumber });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Periksa isian Anda.');
      return;
    }
    setPortal(await portalLogin(api, parsed.data));
    void navigate('/p', { replace: true });
  };

  /** QR surat jalan terbaca: simpan token, lalu minta 4 digit terakhir nomor HP (verifikasi). */
  const scanDeliveryNote = async (value: { qrToken?: string }): Promise<string> => {
    if (!value.qrToken) throw new Error('QR tidak valid.');
    setQrToken(value.qrToken);
    return 'QR terbaca';
  };

  const submitStaff = async () => {
    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      setError('Masukkan email yang valid dan kata sandi.');
      return;
    }
    await login(parsed.data);
    // Staf yang masuk menggantikan sesi pelanggan lama agar tidak terjebak di /p.
    setPortal(null);
  };

  /** Masuk dengan sidik jari/PIN perangkat tanpa mengetik email dan kata sandi. */
  const submitPasskey = async () => {
    setError(null);
    try {
      setSession(await loginWithPasskey());
      setPortal(null);
    } catch (e) {
      setError(passkeyErrorMessage(e));
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await (mode === 'customer' ? submitCustomer() : submitStaff());
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const switchMode = () => {
    setError(null);
    setMode(mode === 'customer' ? 'staff' : 'customer');
  };

  if (qrToken) {
    return (
      <div className="ev-login">
        <div className="card ev-card ev-login__card">
          <div className="card-body ev-card__body">
            <img className="ev-login__logo" src="/eventra-icon.svg" alt="Eventra" />
            <h1 className="ev-screen__title">Verifikasi pemesan</h1>
            <QrLoginForm token={qrToken} onCancel={() => setQrToken(null)} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ev-login">
      <form className="card ev-card ev-login__card" onSubmit={submit}>
        <div className="card-body ev-card__body">
          <img className="ev-login__logo" src="/eventra-icon.svg" alt="Eventra" />
          <h1 className="ev-screen__title">{mode === 'customer' ? 'Cek pesanan' : 'Masuk staf'}</h1>
          {mode === 'customer' ? (
            <>
              <Muted>
                Masukkan nomor HP yang dipakai saat memesan dan nomor pesanan. Satu login hanya
                untuk satu pesanan.
              </Muted>
              <Field label="Nomor HP">
                <input
                  className="input ev-control"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="0812 3456 7890"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
              </Field>
              <Field label="Nomor pesanan">
                <input
                  className="input ev-control"
                  autoCapitalize="characters"
                  autoComplete="off"
                  placeholder="ORD-2027-000123"
                  value={orderNumber}
                  onChange={(e) => setOrderNumber(e.target.value)}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Email">
                <input
                  className="input ev-control"
                  type="email"
                  autoComplete="email"
                  autoCapitalize="none"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </Field>
              <Field label="Kata sandi">
                <PasswordInput
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </Field>
            </>
          )}
          {error && <p className="ev-error-text">{error}</p>}
          <Button type="submit" className="ev-btn--block" loading={false}>
            {mode === 'customer' ? 'Lihat pesanan' : 'Masuk'}
          </Button>
          {mode === 'staff' && passkeySupported() && hasLocalPasskey() && (
            <Button
              variant="secondary"
              className="ev-btn--block"
              icon={mdiFingerprint}
              onClick={submitPasskey}
            >
              Masuk dengan sidik jari / PIN
            </Button>
          )}
          {mode === 'customer' && (
            <Button
              variant="secondary"
              className="ev-btn--block"
              icon={mdiQrcodeScan}
              onClick={() => setScanning(true)}
            >
              Scan QR surat jalan
            </Button>
          )}
          <div className="divider ev-login__divider" />
          <Button variant="outline" className="ev-btn--block" onClick={switchMode}>
            {mode === 'customer' ? 'Masuk sebagai staf' : 'Saya pelanggan'}
          </Button>
          {DEMO_PASSWORD && (
            <Link to="/demo-accounts" className="btn btn-ghost btn-sm ev-btn--block">
              Akun contoh
            </Link>
          )}
        </div>
      </form>
      <Scanner
        open={scanning}
        title="Scan QR surat jalan"
        parseToken={parseDeliveryNoteToken}
        onScan={scanDeliveryNote}
        onClose={() => setScanning(false)}
        closeOnSuccess
      />
      <Muted>Sistem ini dibuat oleh PT Trijaya Digital Koneksindo.</Muted>
    </div>
  );
}
