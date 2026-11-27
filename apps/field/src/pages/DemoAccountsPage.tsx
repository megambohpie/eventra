import { Link, Navigate } from 'react-router-dom';
import { demoAccountEmail } from '@eventra/shared';
import { Card, Muted, Row, Screen, Strong } from '@/components/ui';
import { DEMO_PASSWORD, FIELD_DEMO_ACCOUNTS } from '@/lib/demoAccounts';

/** Daftar akun contoh untuk aplikasi lapangan (khusus development). */
export function DemoAccountsPage() {
  if (!DEMO_PASSWORD) return <Navigate to="/login" replace />;

  return (
    <Screen title="Akun contoh" back>
      <Muted>Akun staf untuk mencoba aplikasi lapangan (hanya development).</Muted>
      {FIELD_DEMO_ACCOUNTS.map((a) => (
        <Card key={a.role}>
          <Strong>{a.label}</Strong>
          <Muted>{a.usage}</Muted>
          <Row label="Email" value={<code>{demoAccountEmail(a.role)}</code>} />
          <Row label="Kata sandi" value={<code>{DEMO_PASSWORD}</code>} />
        </Card>
      ))}
      <Card>
        <Strong>Pelanggan</Strong>
        <Muted>
          Tidak memakai akun. Di halaman masuk pilih &quot;Saya pelanggan&quot;, lalu isi nomor HP
          pelanggan dan nomor pesanan miliknya.
        </Muted>
      </Card>
      <Link to="/login" className="btn btn-ghost ev-btn--block">
        Ke halaman masuk
      </Link>
    </Screen>
  );
}
