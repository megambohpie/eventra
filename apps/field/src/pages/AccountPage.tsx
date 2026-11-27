import { useEffect, useState } from 'react';
import { mdiFingerprint } from '@mdi/js';
import { deletePasskey, listPasskeys } from '@eventra/api-client';
import type { PasskeyDto, UserDto } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/Button';
import { Card, Muted, Row, Screen } from '@/components/ui';
import { errorMessage } from '@/lib/errors';
import {
  deviceLabel,
  passkeyErrorMessage,
  passkeySupported,
  registerPasskey,
  setLocalPasskey,
} from '@/lib/passkey';

const ROLE_LABEL: Record<UserDto['role'], string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  OPS_COORDINATOR: 'Koordinator operasional',
  WAREHOUSE: 'Gudang',
  FIELD_PIC: 'PIC lapangan',
  CUSTOMER: 'Pelanggan',
};

/** Pengaturan login cepat: daftarkan/cabut sidik jari atau PIN perangkat. */
function QuickLogin() {
  const [devices, setDevices] = useState<PasskeyDto[]>([]);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const supported = passkeySupported();

  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    listPasskeys(api).then(
      (list) => {
        if (cancelled) return;
        setDevices(list);
        if (list.length === 0) setLocalPasskey(false);
      },
      () => undefined, // error sudah dinotifikasi client
    );
    return () => {
      cancelled = true;
    };
  }, [supported, version]);

  const enable = async () => {
    setMessage(null);
    try {
      await registerPasskey(deviceLabel());
      setMessage({ ok: true, text: 'Login sidik jari/PIN aktif di perangkat ini.' });
      reload();
    } catch (e) {
      setMessage({ ok: false, text: passkeyErrorMessage(e) });
    }
  };

  const remove = async (id: string) => {
    try {
      await deletePasskey(api, id);
      reload();
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    }
  };

  return (
    <Card>
      <h2 className="ev-section__title">Login cepat</h2>
      {!supported ? (
        <Muted>
          Perangkat atau browser ini tidak mendukung login sidik jari/PIN (butuh HTTPS dan kunci
          layar aktif).
        </Muted>
      ) : (
        <>
          <Muted>
            Masuk cukup dengan sidik jari, wajah, atau PIN/pola kunci layar HP. Kata sandi tetap
            berlaku.
          </Muted>
          {devices.map((d) => (
            <Row
              key={d.id}
              label={d.label}
              value={
                <Button size="xs" variant="ghost" onClick={() => remove(d.id)}>
                  Cabut
                </Button>
              }
            />
          ))}
          {message && (
            <p className={message.ok ? 'ev-muted' : 'ev-error-text'} role="status">
              {message.text}
            </p>
          )}
          <Button variant="secondary" icon={mdiFingerprint} onClick={enable}>
            Aktifkan sidik jari / PIN
          </Button>
        </>
      )}
    </Card>
  );
}

export function AccountPage() {
  const { user, logout } = useAuth();
  if (!user) return null;
  return (
    <Screen title="Akun">
      <Card>
        <Row label="Nama" value={user.name} />
        <Row label="Email" value={user.email} />
        <Row label="Peran" value={ROLE_LABEL[user.role]} />
      </Card>
      <QuickLogin />
      <Button variant="ghost" className="ev-btn--block" onClick={logout}>
        Keluar
      </Button>
    </Screen>
  );
}
