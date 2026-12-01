// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const user = {
  id: 'u1',
  name: 'Tester',
  email: 't@test.local',
  phone: null,
  role: 'ADMIN' as const,
  active: true,
};

describe('pemulihan sesi saat dimuat ulang', () => {
  afterEach(() => {
    localStorage.clear();
    vi.resetModules();
    vi.doUnmock('@eventra/api-client');
  });

  const setup = async (refresh: () => Promise<unknown>) => {
    localStorage.setItem('eventra.session', JSON.stringify({ user, refreshToken: 'old-token' }));
    vi.resetModules();
    const refreshSession = vi.fn(refresh);
    vi.doMock('@eventra/api-client', async (orig) => ({
      ...(await orig<typeof import('@eventra/api-client')>()),
      refreshSession,
    }));
    const { AuthProvider, useAuth } = await import('./AuthProvider');
    const session = await import('@/lib/session');
    let status = '';
    const Probe = () => {
      status = useAuth().status;
      return null;
    };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(
        <StrictMode>
          <AuthProvider>
            <Probe />
          </AuthProvider>
        </StrictMode>,
      );
    });
    await act(async () => root.unmount());
    return { refreshSession, session, status: () => status };
  };

  it('StrictMode tidak memakai refresh token yang sama dua kali dan sesi tetap aktif', async () => {
    const ok = { accessToken: 'new-access', refreshToken: 'new-token', user };
    const { refreshSession, session, status } = await setup(async () => ok);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(session.getSession().refreshToken).toBe('new-token');
    expect(status()).toBe('authenticated');
  });

  it('gangguan jaringan tidak menghapus sesi tersimpan', async () => {
    const { session } = await setup(async () => {
      throw Object.assign(new Error('network'), { code: 'NETWORK_ERROR' });
    });
    expect(session.getSession().refreshToken).toBe('old-token');
  });

  it('refresh token ditolak server (401) menghapus sesi', async () => {
    const { session } = await setup(async () => {
      throw Object.assign(new Error('invalid'), { status: 401 });
    });
    expect(session.getSession().refreshToken).toBeNull();
  });
});
