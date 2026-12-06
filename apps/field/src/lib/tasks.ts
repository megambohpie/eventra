import {
  OPEN_INCIDENT_STATUSES,
  hasCapability,
  type BadgeVariant,
  type Capability,
  type IncidentSummaryDto,
  type IncidentUrgency,
  type PickListSummaryDto,
  type ReplacementTaskDto,
  type TransferDto,
  type Role,
} from '@eventra/shared';

export type TaskKind =
  | 'PICK_LIST_PREPARE'
  | 'PICK_LIST_CHECKOUT'
  | 'PICK_LIST_RETURN'
  | 'REPLACEMENT_PREPARE'
  | 'REPLACEMENT_RECEIVE'
  | 'TRANSFER_HANDOVER'
  | 'TRANSFER_RECEIVE'
  | 'INCIDENT';

export interface Task {
  key: string;
  kind: TaskKind;
  title: string;
  subtitle: string;
  /** Teks status singkat di kartu (bahasa Indonesia). */
  status: string;
  badge: BadgeVariant;
  /** Lebih besar = lebih mendesak. */
  priority: number;
  /** Path halaman tujuan. */
  to: string;
  /** Tenggat/waktu acuan (ISO): yang lebih awal (termasuk yang sudah lewat) tampil lebih atas. */
  at: string;
}

export interface TaskSources {
  pickLists: PickListSummaryDto[];
  replacements: ReplacementTaskDto[];
  transfers: TransferDto[];
  incidents: IncidentSummaryDto[];
}

const URGENCY_PRIORITY: Record<IncidentUrgency, number> = {
  LOW: 10,
  MEDIUM: 20,
  HIGH: 30,
  CRITICAL: 40,
};

/** Sumber data yang boleh diminta peran ini (menghindari 403 yang tak perlu). */
export function taskSourcesFor(role: Role) {
  return {
    pickLists: hasCapability(role, 'warehouse.read'),
    replacements:
      hasCapability(role, 'warehouse.read') ||
      // Pelanggan menerima pengganti lewat halaman portal, bukan daftar tugas.
      (role !== 'CUSTOMER' && hasCapability(role, 'replacement.receive')),
    incidents: hasCapability(role, 'incident.read'),
    transfers: role !== 'CUSTOMER' && hasCapability(role, 'transfer.handover'),
  };
}

/**
 * Turunkan "tugas saya" dari data API (tanpa endpoint baru). Aksi tetap dibatasi capability di
 * layar detail dan di API; di sini hanya menentukan apa yang relevan bagi peran tersebut.
 */
export function buildTasks(role: Role, data: Partial<TaskSources>): Task[] {
  const tasks: Task[] = [];

  if (hasCapability(role, 'warehouse.read')) {
    for (const p of data.pickLists ?? []) {
      const base = {
        key: `pl:${p.id}`,
        title: `${p.number} · ${p.customerName}`,
        subtitle: `${p.orderNumber} · ${p.eventLocation}`,
        to: `/pick-lists/${p.id}`,
        // Persiapan/keluar gudang jatuh tempo di tanggal mulai; pengembalian di tanggal selesai.
        at: p.status === 'DISPATCHED' || p.status === 'RETURN_ISSUE' ? p.endDate : p.startDate,
      };
      if (p.status === 'OPEN') {
        // Bedakan: belum disiapkan, sedang memilih aset, atau semua terpilih dan perlu verifikasi akhir.
        const needsVerify = p.picked >= p.required && p.required > 0;
        tasks.push({
          ...base,
          kind: 'PICK_LIST_PREPARE',
          status: needsVerify
            ? `Perlu verifikasi akhir: ${p.verified}/${p.required} terverifikasi`
            : p.picked === 0
              ? `Belum disiapkan: 0/${p.required} dipilih`
              : `Siapkan aset: ${p.picked}/${p.required} dipilih`,
          badge: needsVerify ? 'info' : 'warning',
          priority: needsVerify ? 52 : 50,
        });
      } else if (p.status === 'VERIFIED') {
        tasks.push({
          ...base,
          kind: 'PICK_LIST_CHECKOUT',
          status: 'Siap keluar gudang',
          badge: 'info',
          priority: 55,
        });
      } else if (p.status === 'DISPATCHED') {
        tasks.push({
          ...base,
          kind: 'PICK_LIST_RETURN',
          status: 'Menunggu pengembalian',
          badge: 'primary',
          priority: 45,
        });
      } else if (p.status === 'RETURN_ISSUE') {
        tasks.push({
          ...base,
          kind: 'PICK_LIST_RETURN',
          status: 'Ada selisih pengembalian',
          badge: 'error',
          priority: 80,
        });
      }
    }
  }

  for (const r of data.replacements ?? []) {
    const base = {
      key: `rp:${r.id}`,
      title: `${r.number} · ${r.productName}`,
      subtitle: `${r.orderNumber} · ${r.eventLocation}`,
      to: `/replacements/${r.id}`,
      at: r.createdAt,
      priority: URGENCY_PRIORITY[r.urgency] + 40,
    };
    if (r.status === 'DISPATCHED' && hasCapability(role, 'replacement.receive')) {
      tasks.push({
        ...base,
        kind: 'REPLACEMENT_RECEIVE',
        status: 'Pengganti dalam perjalanan: terima',
        badge: 'primary',
      });
    } else if (
      (r.status === 'PENDING_PICK' || r.status === 'PICKED' || r.status === 'VERIFIED') &&
      hasCapability(role, 'warehouse.read')
    ) {
      tasks.push({
        ...base,
        kind: 'REPLACEMENT_PREPARE',
        status: 'Siapkan aset pengganti',
        badge: 'warning',
      });
    }
  }

  if (hasCapability(role, 'transfer.handover')) {
    for (const tr of data.transfers ?? []) {
      const base = {
        key: `tf:${tr.id}`,
        title: `${tr.number} · ${tr.from.number} → ${tr.to.number}`,
        subtitle: `${tr.from.eventLocation} → ${tr.to.eventLocation}`,
        to: `/transfers/${tr.id}`,
      };
      if (tr.status === 'PLANNED') {
        tasks.push({
          ...base,
          kind: 'TRANSFER_HANDOVER',
          status: tr.items.length > 0 ? 'Cek di asal berjalan' : 'Cek barang di lokasi asal',
          badge: 'warning',
          priority: 60,
          at: tr.from.endDate,
        });
      } else if (tr.status === 'IN_TRANSIT') {
        tasks.push({
          ...base,
          kind: 'TRANSFER_RECEIVE',
          status: 'Barang dalam perjalanan: terima di tujuan',
          badge: 'primary',
          priority: 65,
          at: tr.to.startDate,
        });
      }
    }
  }

  for (const i of data.incidents ?? []) {
    if (i.status !== 'DRAFT' && !OPEN_INCIDENT_STATUSES.includes(i.status)) continue;
    tasks.push({
      key: `inc:${i.id}`,
      kind: 'INCIDENT',
      title: `${i.number} · ${i.assetCode}`,
      subtitle: `${i.productName} · ${i.eventLocation}`,
      status: i.status === 'DRAFT' ? 'Draft: lengkapi foto & kirim' : 'Laporan berjalan',
      badge: i.status === 'DRAFT' ? 'neutral' : 'error',
      priority: URGENCY_PRIORITY[i.urgency] + (i.status === 'DRAFT' ? 60 : 0),
      to: `/incidents/${i.id}`,
      at: i.reportedAt ?? i.createdAt,
    });
  }

  return tasks.sort(compareTasks);
}

/** Prioritas dari sini ke atas dianggap mendesak (selisih retur, insiden/pengganti genting). */
const URGENT_PRIORITY = 70;

/**
 * Urutan daftar tugas: yang mendesak dulu; selebihnya menurut tenggat terdekat (yang sudah lewat
 * paling atas), lalu prioritas. Tenggat sama → nomor/judul agar urutan stabil.
 */
export function compareTasks(a: Task, b: Task): number {
  const urgentA = a.priority >= URGENT_PRIORITY ? 1 : 0;
  const urgentB = b.priority >= URGENT_PRIORITY ? 1 : 0;
  return (
    urgentB - urgentA ||
    (urgentA ? b.priority - a.priority : 0) ||
    a.at.localeCompare(b.at) ||
    b.priority - a.priority ||
    a.title.localeCompare(b.title)
  );
}

/** Menu/aksi yang tampil bagi peran ini; dipakai untuk tab dan tombol. */
export function fieldAccess(role: Role) {
  const can = (c: Capability) => hasCapability(role, c);
  return {
    tasks:
      can('warehouse.read') ||
      can('transfer.handover') ||
      can('incident.read') ||
      can('replacement.receive'),
    incidents: can('incident.read'),
    reportIncident: can('incident.report'),
    scanWarehouse: can('warehouse.write'),
    receiveReplacement: can('replacement.receive'),
    viewDocuments: can('warehouse.read'),
    checkAsset: can('asset.read'),
    handleTransfer: can('transfer.handover'),
  };
}
