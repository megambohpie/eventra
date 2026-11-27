import { useState, type InputHTMLAttributes } from 'react';
import { mdiEye, mdiEyeOff } from '@mdi/js';
import { Icon } from './Icon';

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'>;

/** Input kata sandi dengan tombol tampilkan/sembunyikan. */
export function PasswordInput(props: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  const label = visible ? 'Sembunyikan kata sandi' : 'Tampilkan kata sandi';
  return (
    <label className="input ev-control">
      <input {...props} type={visible ? 'text' : 'password'} />
      <button
        type="button"
        className="btn btn-ghost btn-sm btn-circle ev-password-toggle"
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
