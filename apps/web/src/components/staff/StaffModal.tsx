import { useState, type FormEvent } from 'react';
import { mdiContentSave, mdiFingerprint, mdiLockReset } from '@mdi/js';
import { useTranslation } from 'react-i18next';
import { createUser, revokeUserPasskeys, setUserPassword, updateUser } from '@eventra/api-client';
import { STAFF_ROLES, type Role, type UserDto } from '@eventra/shared';
import { api } from '@/api';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { FormField } from '@/components/ui/FormField';
import { Modal } from '@/components/ui/Modal';
import { PasswordInput } from '@/components/ui/PasswordInput';
import { sanitizePhone } from '@/lib/format';
import { notify } from '@/lib/notifications';

interface StaffModalProps {
  /** Kosong berarti menambah staf baru. */
  staff?: UserDto;
  onClose: () => void;
  onChanged: () => void;
}

/** Tambah/ubah staf. Password hanya dikirim saat membuat atau lewat tombol atur ulang. */
export function StaffModal({ staff, onClose, onChanged }: StaffModalProps) {
  const { t } = useTranslation();
  const { user: me } = useAuth();
  const isSelf = staff?.id === me?.id;
  const [name, setName] = useState(staff?.name ?? '');
  const [email, setEmail] = useState(staff?.email ?? '');
  const [phone, setPhone] = useState(staff?.phone ?? '');
  const [role, setRole] = useState<Role>(staff?.role ?? 'WAREHOUSE');
  const [active, setActive] = useState(staff?.active ?? true);
  const [password, setPassword] = useState('');
  const [saving, setSaving] = useState(false);
  // Hanya Owner yang boleh memberi/mengubah peran Owner.
  const roles = STAFF_ROLES.filter((r) => r !== 'OWNER' || me?.role === 'OWNER');
  const locked = staff?.role === 'OWNER' && me?.role !== 'OWNER';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (staff) {
        await updateUser(api, staff.id, {
          name,
          phone: phone || null,
          ...(isSelf ? {} : { role, active }),
        });
      } else {
        await createUser(api, { name, email, phone: phone || undefined, password, role });
      }
      notify('success', t('common.saved'));
      onChanged();
      onClose();
    } catch {
      /* error sudah tampil sebagai notifikasi */
    } finally {
      setSaving(false);
    }
  };

  const revokeDevices = async () => {
    if (!staff) return;
    try {
      await revokeUserPasskeys(api, staff.id);
      notify('success', t('staff.devicesRevoked'));
    } catch {
      /* error sudah tampil sebagai notifikasi */
    }
  };

  const resetPassword = async () => {
    if (!staff) return;
    try {
      await setUserPassword(api, staff.id, { password });
      notify('success', t('staff.passwordSet'));
      setPassword('');
    } catch {
      /* error sudah tampil sebagai notifikasi */
    }
  };

  return (
    <Modal open title={staff ? staff.name : t('staff.new')} onClose={onClose} wide>
      <form onSubmit={submit}>
        <fieldset disabled={locked} className="ev-form-grid">
          <FormField label={t('staff.name')}>
            <input
              className="input ev-control"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <FormField label={t('staff.email')}>
            <input
              className="input ev-control"
              type="email"
              required
              disabled={Boolean(staff)}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </FormField>
          <FormField label={t('staff.phone')}>
            <input
              className="input ev-control"
              inputMode="numeric"
              value={phone}
              onChange={(e) => setPhone(sanitizePhone(e.target.value))}
            />
          </FormField>
          <FormField label={t('staff.role')}>
            <select
              className="select ev-control"
              disabled={isSelf}
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
            >
              {roles.map((value) => (
                <option key={value} value={value}>
                  {t(`roles.${value}`)}
                </option>
              ))}
            </select>
          </FormField>
          {!staff && (
            <FormField label={t('staff.password')}>
              <PasswordInput
                autoComplete="new-password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </FormField>
          )}
          {staff && !isSelf && (
            <label className="label ev-check">
              <input
                type="checkbox"
                className="toggle"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
              />
              {t('common.active')}
            </label>
          )}
        </fieldset>
        {staff && !locked && (
          <div className="ev-form-grid">
            <FormField label={t('staff.newPassword')}>
              <PasswordInput
                autoComplete="new-password"
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </FormField>
            <Button
              icon={mdiLockReset}
              type="button"
              disabled={password.length < 8}
              onClick={resetPassword}
            >
              {t('staff.setPassword')}
            </Button>
            <p className="ev-hint">{t('staff.setPasswordHint')}</p>
            <Button icon={mdiFingerprint} type="button" variant="ghost" onClick={revokeDevices}>
              {t('staff.revokeDevices')}
            </Button>
            <p className="ev-hint">{t('staff.revokeDevicesHint')}</p>
          </div>
        )}
        <div className="modal-action">
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {!locked && (
            <Button type="submit" variant="primary" icon={mdiContentSave} loading={saving}>
              {t('common.save')}
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}
