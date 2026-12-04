import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './auth/AuthProvider';
import { usePortal } from './auth/portal';
import { Layout } from './components/Layout';
import { Loading, Muted } from './components/ui';
import { AccountPage } from './pages/AccountPage';
import { AssetCheckPage } from './pages/AssetCheckPage';
import { DemoAccountsPage } from './pages/DemoAccountsPage';
import { DocumentPage } from './pages/DocumentPage';
import { HomePage } from './pages/HomePage';
import { IncidentDetailPage } from './pages/IncidentDetailPage';
import { IncidentNewPage } from './pages/IncidentNewPage';
import { QrEntryPage } from './pages/QrEntryPage';
import { IncidentsPage } from './pages/IncidentsPage';
import { LoginPage } from './pages/LoginPage';
import { PortalHomePage } from './pages/PortalHomePage';
import { PortalReportPage } from './pages/PortalReportPage';
import { PickListPage } from './pages/PickListPage';
import { ReplacementPage } from './pages/ReplacementPage';
import { TransferPage } from './pages/TransferPage';
import { TasksPage } from './pages/TasksPage';
import type { Capability } from '@eventra/shared';

/** Wajib login; yang belum login diarahkan ke /login lalu kembali ke halaman semula (mis. hasil scan QR). */
function RequireAuth() {
  const { status } = useAuth();
  const portal = usePortal();
  const location = useLocation();
  if (status === 'loading') return <Loading />;
  // Pelanggan yang sudah masuk lewat no HP + no pesanan dialihkan ke halaman pesanannya.
  if (status === 'anonymous' && portal) return <Navigate to="/p" replace />;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location }} />;
  return <Outlet />;
}

/** Halaman pelanggan: wajib sudah masuk dengan no HP + no pesanan. */
function RequirePortal() {
  const portal = usePortal();
  if (!portal) return <Navigate to="/login" replace />;
  return <Outlet />;
}

function RequireCapability({ capability }: { capability: Capability }) {
  const { can } = useAuth();
  if (!can(capability)) {
    return <Muted>Anda tidak memiliki izin untuk membuka halaman ini.</Muted>;
  }
  return <Outlet />;
}

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="login" element={<LoginPage />} />
        <Route path="demo-accounts" element={<DemoAccountsPage />} />
        <Route path="r/:token" element={<QrEntryPage />} />
        <Route path="p" element={<RequirePortal />}>
          <Route index element={<PortalHomePage />} />
          <Route path="report" element={<PortalReportPage />} />
          <Route path="incidents/:id" element={<IncidentDetailPage />} />
        </Route>
        <Route element={<RequireAuth />}>
          <Route index element={<HomePage />} />
          <Route path="tasks" element={<TasksPage />} />
          <Route path="account" element={<AccountPage />} />
          <Route element={<RequireCapability capability="asset.read" />}>
            <Route path="asset-check" element={<AssetCheckPage />} />
          </Route>
          <Route element={<RequireCapability capability="warehouse.read" />}>
            <Route path="pick-lists/:id" element={<PickListPage />} />
            <Route path="replacements/:id" element={<ReplacementPage />} />
            <Route path="documents/:id" element={<DocumentPage />} />
          </Route>
          <Route element={<RequireCapability capability="transfer.handover" />}>
            <Route path="transfers/:id" element={<TransferPage />} />
          </Route>
          <Route element={<RequireCapability capability="incident.read" />}>
            <Route path="incidents" element={<IncidentsPage />} />
            <Route path="incidents/:id" element={<IncidentDetailPage />} />
          </Route>
          <Route element={<RequireCapability capability="incident.report" />}>
            <Route path="incidents/new" element={<IncidentNewPage />} />
          </Route>
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
