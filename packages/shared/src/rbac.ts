/** Peran (TECHNICAL_SPEC §3) dan capability. Pemeriksaan akses memakai capability, bukan nama role. */
export const ROLES = [
  'OWNER',
  'ADMIN',
  'OPS_COORDINATOR',
  'WAREHOUSE',
  'FIELD_PIC',
  'CUSTOMER',
] as const;
export type Role = (typeof ROLES)[number];

export const CAPABILITIES = [
  'user.read',
  'user.manage',
  'customer.read',
  'customer.write',
  'product.read',
  'product.write',
  'master.read',
  'master.write',
  'asset.read',
  'asset.write',
  'asset.cost.read',
  'asset.status',
  'receipt.read',
  'receipt.write',
  'order.read',
  'order.write',
  'order.approve',
  /** Melihat harga/total/borongan pesanan; gudang tidak memilikinya. */
  'order.price.read',
  'availability.read',
  'warehouse.read',
  'warehouse.write',
  /** Verifikasi akhir/pengembalian dengan mengetik kode aset (tanpa memindai QR); hanya Owner/Admin, tercatat MANUAL. */
  'scan.manual',
  'handover.sign',
  'incident.read',
  'incident.report',
  'incident.review',
  'service.read',
  'service.write',
  'replacement.receive',
  'finance.read',
  'finance.write',
  /** Kebijakan keuangan: atur denda keterlambatan dan hapuskan denda. Hanya Owner. */
  'finance.policy',
  /** Melihat transfer antar-event (admin, gudang, koordinator; PIC lapangan hanya pada pesanannya). */
  'transfer.read',
  /** Merencanakan, mengubah, membatalkan transfer antar-event. */
  'transfer.write',
  /** Cek barang di lokasi asal dan terima di lokasi tujuan (scan/hitung, kondisi, foto). */
  'transfer.handover',
  /** Melihat temuan kerusakan/kehilangan saat retur. */
  'damage.read',
  /** Memutuskan temuan: tagih (invoice kerusakan) atau tidak ditagihkan. Hanya Owner/Admin. */
  'damage.decide',
  'dashboard.read',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const ROLE_CAPABILITIES: Record<Role, readonly Capability[]> = {
  // Owner memiliki otorisasi tertinggi: semua capability (superset Admin).
  OWNER: [...CAPABILITIES],
  ADMIN: CAPABILITIES.filter((c) => c !== 'finance.policy'),
  OPS_COORDINATOR: [
    // user.read: koordinator menunjuk PIC internal pada pesanan.
    'user.read',
    'customer.read',
    'product.read',
    'master.read',
    'asset.read',
    'asset.status',
    'receipt.read',
    'order.read',
    'order.write',
    'order.price.read',
    'availability.read',
    'warehouse.read',
    'transfer.read',
    'damage.read',
    // Review insiden dan tiket servis (TECHNICAL_SPEC §3: koordinator menangani insiden/penggantian).
    'incident.read',
    'incident.report',
    'incident.review',
    'service.read',
    'service.write',
    // Koordinator memantau kesehatan aset dan pergerakan barang (tanpa data keuangan).
    'dashboard.read',
  ],
  WAREHOUSE: [
    'product.read',
    'master.read',
    'asset.read',
    'asset.status',
    'receipt.read',
    'receipt.write',
    'order.read',
    'availability.read',
    'warehouse.read',
    'warehouse.write',
    'transfer.read',
    'transfer.write',
    'transfer.handover',
    'damage.read',
    'handover.sign',
    // Keputusan owner: gudang boleh verifikasi akhir lewat checklist/kode aset (tercatat sebagai scan MANUAL).
    'scan.manual',
    // Gudang membuat/memperbarui tiket servis; aset pengganti di-scan lewat warehouse.write.
    'service.read',
    'service.write',
  ],
  // PIC lapangan: lapor insiden, lihat laporannya sendiri, dan terima aset pengganti.
  FIELD_PIC: [
    'incident.read',
    'incident.report',
    'replacement.receive',
    // Cek di asal dan terima di tujuan; dibatasi pada pesanan tempat ia ditugaskan sebagai PIC lapangan.
    'transfer.read',
    'transfer.handover',
  ],
  // Pelanggan hanya lewat portal per pesanan; cakupan dibatasi pada pesanannya sendiri di API.
  CUSTOMER: ['incident.read', 'incident.report', 'replacement.receive'],
};

export function hasCapability(role: Role, capability: Capability): boolean {
  return ROLE_CAPABILITIES[role].includes(capability);
}

/** Email akun contoh per role (hanya untuk seed dev dan halaman login dev; password dari env). */
export function demoAccountEmail(role: Role): string {
  return `${role.toLowerCase().replace(/_/g, '-')}@eventra.test`;
}
