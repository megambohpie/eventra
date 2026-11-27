import { useTranslation } from 'react-i18next';
import {
  PICK_ITEM_STATUS_BADGE,
  PICK_LIST_STATUS_BADGE,
  PICK_PREP_STAGE_BADGE,
  pickPrepStage,
  type PickItemStatus,
  type PickListStatus,
  type PickListSummaryDto,
} from '@eventra/shared';
import { Badge } from '@/components/ui/Badge';

export function PickListStatusBadge({ status }: { status: PickListStatus }) {
  const { t } = useTranslation();
  return (
    <Badge variant={PICK_LIST_STATUS_BADGE[status]}>{t(`warehouse.statuses.${status}`)}</Badge>
  );
}

/**
 * Status pick list di daftar gudang. Selama masih tahap persiapan, yang tampil adalah tahapnya
 * (belum disiapkan / menyiapkan / perlu verifikasi akhir / siap keluar); setelah itu status biasa.
 */
export function PickListProgressBadge({
  pick,
}: {
  pick: Pick<PickListSummaryDto, 'status' | 'required' | 'picked' | 'verified'>;
}) {
  const { t } = useTranslation();
  const stage = pickPrepStage(pick);
  if (!stage) return <PickListStatusBadge status={pick.status} />;
  return <Badge variant={PICK_PREP_STAGE_BADGE[stage]}>{t(`warehouse.prepStages.${stage}`)}</Badge>;
}

export function PickItemStatusBadge({ status }: { status: PickItemStatus }) {
  const { t } = useTranslation();
  return (
    <Badge variant={PICK_ITEM_STATUS_BADGE[status]}>{t(`warehouse.itemStatuses.${status}`)}</Badge>
  );
}
