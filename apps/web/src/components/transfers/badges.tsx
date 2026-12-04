import { useTranslation } from 'react-i18next';
import {
  DAMAGE_DECISION_BADGE,
  TRANSFER_STATUS_BADGE,
  type DamageDecision,
  type DamageKind,
  type TransferStatus,
} from '@eventra/shared';
import { Badge } from '@/components/ui/Badge';

export function TransferStatusBadge({ status }: { status: TransferStatus }) {
  const { t } = useTranslation();
  return <Badge variant={TRANSFER_STATUS_BADGE[status]}>{t(`transfers.statuses.${status}`)}</Badge>;
}

export function DamageDecisionBadge({ status }: { status: DamageDecision }) {
  const { t } = useTranslation();
  return <Badge variant={DAMAGE_DECISION_BADGE[status]}>{t(`damage.statuses.${status}`)}</Badge>;
}

export function DamageKindBadge({ kind }: { kind: DamageKind }) {
  const { t } = useTranslation();
  return (
    <Badge variant={kind === 'MISSING' ? 'error' : 'warning'}>{t(`damage.kinds.${kind}`)}</Badge>
  );
}
