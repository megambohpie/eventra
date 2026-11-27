import type { Role } from '@eventra/shared';

/** Password akun contoh; hanya ada saat development dan bila diisi di .env (tidak pernah di-commit). */
export const DEMO_PASSWORD: string | undefined = import.meta.env.DEV
  ? import.meta.env.VITE_DEMO_PASSWORD
  : undefined;

/** Akun staf yang memakai aplikasi lapangan, beserta ringkasan fungsinya. */
export const FIELD_DEMO_ACCOUNTS: { role: Role; label: string; usage: string }[] = [
  {
    role: 'WAREHOUSE',
    label: 'Staf gudang',
    usage: 'Scan barang keluar/kembali, tanda tangan dokumen, terima aset pengganti',
  },
  {
    role: 'FIELD_PIC',
    label: 'PIC lapangan',
    usage: 'Lapor insiden dan terima aset pengganti',
  },
  {
    role: 'OPS_COORDINATOR',
    label: 'Koordinator operasional',
    usage: 'Lihat pick list dan dokumen, review insiden',
  },
  { role: 'OWNER', label: 'Owner', usage: 'Semua fitur' },
  { role: 'ADMIN', label: 'Admin', usage: 'Semua fitur' },
];
