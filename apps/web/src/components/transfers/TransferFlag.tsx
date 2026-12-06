import { mdiArrowBottomLeft, mdiArrowTopRight } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import type { OrderTransferFlagsDto } from '@eventra/shared';
import { Icon } from '@/components/ui/Icon';

/**
 * Penanda di daftar: pesanan ini menerima barang dari event lain (↙, kuning bila belum diterima)
 * dan/atau menyerahkan barang ke event lain (↗).
 */
export function TransferFlag({ flags }: { flags?: OrderTransferFlagsDto | null }) {
  const { t } = useTranslation();
  if (!flags || (flags.incoming === 0 && flags.outgoing === 0)) return null;
  return (
    <span className="ev-tf-flags">
      {flags.incoming > 0 && (
        <span
          className="ev-calendar__bar-tf"
          data-pending={flags.pending}
          title={t('calendar.transfer.incoming', { count: flags.incoming })}
        >
          <Icon path={mdiArrowBottomLeft} />
          {flags.incoming}
        </span>
      )}
      {flags.outgoing > 0 && (
        <span
          className="ev-calendar__bar-tf"
          data-direction="out"
          title={t('calendar.transfer.outgoing', { count: flags.outgoing })}
        >
          <Icon path={mdiArrowTopRight} />
          {flags.outgoing}
        </span>
      )}
    </span>
  );
}
