import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '@/auth/AuthProvider';
import { QrLoginForm } from '@/components/QrLoginForm';
import { Loading, Screen } from '@/components/ui';
import { DeliveryNoteReportPage } from './IncidentNewPage';

/**
 * Tujuan QR surat jalan (`/r/:token`). Staf yang sudah login melihat daftar aset untuk lapor
 * kerusakan; selain itu pelanggan memverifikasi 4 digit terakhir nomor HP lalu masuk ke pesanannya.
 */
export function QrEntryPage() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const { status, can } = useAuth();
  if (status === 'loading') return <Loading />;
  if (status === 'authenticated') {
    return can('incident.report') ? <DeliveryNoteReportPage /> : <Navigate to="/" replace />;
  }
  return (
    <Screen title="Masuk lewat QR">
      <QrLoginForm token={token} onCancel={() => navigate('/login', { replace: true })} />
    </Screen>
  );
}
