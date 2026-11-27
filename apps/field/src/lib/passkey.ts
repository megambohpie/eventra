import {
  passkeyLogin,
  passkeyLoginOptions,
  passkeyRegister,
  passkeyRegisterOptions,
} from '@eventra/api-client';
import type { AuthSession } from '@eventra/shared';
import { api } from '@/api';

/**
 * Login cepat sidik jari / PIN perangkat (WebAuthn). `userVerification: 'required'` membuat HP
 * meminta sidik jari/wajah, atau PIN/pola kunci layar bila tidak ada sensor biometrik.
 */
const FLAG_KEY = 'eventra.passkey';

const toBytes = (value: string): Uint8Array<ArrayBuffer> => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

export const toB64u = (buf: ArrayBuffer): string => {
  let bin = '';
  new Uint8Array(buf).forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Browser mendukung WebAuthn (butuh HTTPS atau localhost). */
export const passkeySupported = (): boolean =>
  typeof window !== 'undefined' &&
  window.isSecureContext &&
  'PublicKeyCredential' in window &&
  Boolean(navigator.credentials);

/** Perangkat ini pernah didaftarkan; hanya petunjuk tampilan, server tetap memverifikasi. */
export const hasLocalPasskey = (): boolean => {
  try {
    return localStorage.getItem(FLAG_KEY) === '1';
  } catch {
    return false;
  }
};

export const setLocalPasskey = (on: boolean): void => {
  try {
    if (on) localStorage.setItem(FLAG_KEY, '1');
    else localStorage.removeItem(FLAG_KEY);
  } catch {
    /* abaikan */
  }
};

/** Pesan ramah untuk kegagalan WebAuthn (dibatalkan, tidak ada kredensial, dst). */
export function passkeyErrorMessage(e: unknown): string {
  const name = e instanceof DOMException ? e.name : '';
  const tag = name ? ` (${name})` : '';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return `Dibatalkan, atau perangkat belum punya sidik jari/PIN/kunci layar yang aktif. Aktifkan kunci layar (Windows Hello, PIN, atau pola) di pengaturan perangkat lalu coba lagi.${tag}`;
  }
  if (name === 'SecurityError') {
    return `Alamat aplikasi tidak cocok dengan domain login cepat. Buka lewat alamat yang sama dengan WEBAUTHN_RP_ID/WEB_BASE_URL di server (mis. https://localhost:5175).${tag}`;
  }
  if (name === 'InvalidStateError') return `Perangkat ini sudah terdaftar.${tag}`;
  if (name === 'NotSupportedError') {
    return `Perangkat ini tidak mendukung login sidik jari/PIN.${tag}`;
  }
  return e instanceof Error ? `${e.message}${tag}` : 'Gagal memakai sidik jari/PIN.';
}

/**
 * Periksa lebih dulu bahwa alamat yang dibuka cocok dengan domain login cepat di server. Browser
 * hanya menjawab "dibatalkan" untuk banyak penyebab, jadi alamat yang salah dijelaskan di sini.
 */
function assertOriginMatches(rpId: string): void {
  const host = window.location.hostname;
  if (/^[0-9.]+$/.test(host) || host.startsWith('[')) {
    throw new Error(
      `Login cepat tidak bisa dipakai lewat alamat IP (${host}). Buka aplikasi lewat nama domain HTTPS (mis. tunnel), lalu set WEBAUTHN_RP_ID di server.`,
    );
  }
  if (host !== rpId && !host.endsWith(`.${rpId}`)) {
    throw new Error(
      `Alamat yang dibuka (${host}) tidak cocok dengan domain login cepat di server (${rpId}). Samakan WEB_BASE_URL dan WEBAUTHN_RP_ID di .env dengan alamat ini, lalu restart API.`,
    );
  }
}

/** Daftarkan perangkat ini untuk user yang sedang login. */
export async function registerPasskey(label: string): Promise<void> {
  const options = await passkeyRegisterOptions(api);
  assertOriginMatches(options.rpId);
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: toBytes(options.challenge),
      rp: { id: options.rpId, name: options.rpName ?? 'Eventra' },
      user: {
        id: toBytes(options.user?.id ?? ''),
        name: options.user?.name ?? '',
        displayName: options.user?.displayName ?? '',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        userVerification: 'required',
      },
      excludeCredentials: (options.excludeCredentialIds ?? []).map((id) => ({
        type: 'public-key' as const,
        id: toBytes(id),
      })),
      attestation: 'none',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Pendaftaran dibatalkan.');
  const response = cred.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey();
  const alg = response.getPublicKeyAlgorithm();
  if (!publicKey) throw new Error('Perangkat ini tidak mendukung login sidik jari/PIN.');
  await passkeyRegister(api, {
    challengeToken: options.challengeToken,
    id: cred.id,
    clientDataJSON: toB64u(response.clientDataJSON),
    publicKey: toB64u(publicKey),
    alg,
    label,
  });
  setLocalPasskey(true);
}

/** Login dengan sidik jari/PIN tanpa mengetik email/kata sandi. */
export async function loginWithPasskey(): Promise<AuthSession> {
  const options = await passkeyLoginOptions(api);
  assertOriginMatches(options.rpId);
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: toBytes(options.challenge),
      rpId: options.rpId,
      userVerification: 'required',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Dibatalkan.');
  const r = cred.response as AuthenticatorAssertionResponse;
  return passkeyLogin(api, {
    challengeToken: options.challengeToken,
    id: cred.id,
    clientDataJSON: toB64u(r.clientDataJSON),
    authenticatorData: toB64u(r.authenticatorData),
    signature: toB64u(r.signature),
  });
}

/** Nama perangkat sederhana untuk daftar perangkat. */
export const deviceLabel = (): string => {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : 'Perangkat';
  return `${os} · ${new Date().toLocaleDateString('id-ID')}`;
};
