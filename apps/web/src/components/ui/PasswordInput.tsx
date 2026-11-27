import { useState, type InputHTMLAttributes } from 'react';
import { mdiEye, mdiEyeOff, mdiLockOutline } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'> & {
  /** Tampilkan ikon gembok di kiri (form login). */
  lockIcon?: boolean;
};

/** Input password dengan tombol tampilkan/sembunyikan. Pakai ini untuk semua isian password. */
export function PasswordInput({ lockIcon = false, ...props }: PasswordInputProps) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const label = visible ? t('common.hidePassword') : t('common.showPassword');
  return (
    <label className="input ev-control">
      {lockIcon && <Icon path={mdiLockOutline} className="ev-input-icon" />}
      <input {...props} type={visible ? 'text' : 'password'} />
      <button
        type="button"
        className="btn btn-ghost btn-xs btn-circle ev-password-toggle"
        aria-label={label}
        aria-pressed={visible}
        title={label}
        onClick={() => setVisible((v) => !v)}
      >
        <Icon path={visible ? mdiEyeOff : mdiEye} />
      </button>
    </label>
  );
}
