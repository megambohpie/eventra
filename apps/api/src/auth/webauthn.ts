import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { PASSKEY_ALGS } from '@eventra/shared';
import { HttpError } from '../errors';

/**
 * Verifikasi WebAuthn minimal (passkey, attestation "none") memakai node:crypto tanpa dependensi.
 * Kunci publik dikirim klien sebagai SPKI (`getPublicKey()`); login memverifikasi tanda tangan
 * atas authenticatorData || SHA-256(clientDataJSON), origin, rpId, dan flag UP+UV.
 */
export interface WebauthnConfig {
  rpId: string;
  rpName: string;
  /** Origin aplikasi (skema+host+port) yang boleh memakai passkey ini. */
  origins: string[];
}

export const CHALLENGE_TTL_SECONDS = 120;

export const b64u = (buf: Buffer): string => buf.toString('base64url');
export const fromB64u = (value: string): Buffer => Buffer.from(value, 'base64url');

export function loadWebauthnConfig(env: NodeJS.ProcessEnv = process.env): WebauthnConfig {
  const base = new URL(env.WEB_BASE_URL ?? 'https://localhost:5175');
  const origins = (env.WEBAUTHN_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return {
    rpId: env.WEBAUTHN_RP_ID?.trim() || base.hostname,
    rpName: 'Eventra',
    origins: origins.length > 0 ? origins : [base.origin],
  };
}

export type ChallengePurpose = 'passkey-register' | 'passkey-login';

/** Challenge tanpa state di server: nonce acak dibungkus JWT berumur pendek (terikat tujuan/user). */
export function issueChallenge(
  secret: string,
  purpose: ChallengePurpose,
  userId?: string,
): { challenge: string; challengeToken: string } {
  const challenge = b64u(randomBytes(32));
  const challengeToken = jwt.sign({ ch: challenge, purpose }, secret, {
    algorithm: 'HS256',
    expiresIn: CHALLENGE_TTL_SECONDS,
    ...(userId ? { subject: userId } : {}),
  });
  return { challenge, challengeToken };
}

const bad = (message = 'Verifikasi sidik jari gagal') =>
  new HttpError(401, 'PASSKEY_INVALID', message);

export function readChallenge(
  secret: string,
  token: string,
  purpose: ChallengePurpose,
): { challenge: string; userId?: string } {
  try {
    const claims = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (claims.purpose !== purpose || typeof claims.ch !== 'string') throw bad();
    return { challenge: claims.ch, userId: claims.sub };
  } catch {
    throw bad('Permintaan kadaluarsa, coba lagi');
  }
}

export function checkClientData(
  clientDataJSON: Buffer,
  type: 'webauthn.create' | 'webauthn.get',
  challenge: string,
  config: WebauthnConfig,
): void {
  let data: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    data = JSON.parse(clientDataJSON.toString('utf8')) as typeof data;
  } catch {
    throw bad();
  }
  if (
    data.type !== type ||
    data.challenge !== challenge ||
    typeof data.origin !== 'string' ||
    !config.origins.includes(data.origin)
  ) {
    throw bad();
  }
}

/** Impor SPKI dan pastikan jenis kunci sesuai algoritma yang diklaim. */
export function importPublicKey(spki: Buffer, alg: number): KeyObject {
  if (!(PASSKEY_ALGS as readonly number[]).includes(alg)) throw bad();
  try {
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const ok =
      (alg === -7 && key.asymmetricKeyType === 'ec') ||
      (alg === -257 && key.asymmetricKeyType === 'rsa');
    if (!ok) throw bad();
    return key;
  } catch (e) {
    throw e instanceof HttpError ? e : bad();
  }
}

export interface AssertionCheck {
  publicKey: Buffer;
  alg: number;
  storedCounter: bigint;
  authenticatorData: Buffer;
  clientDataJSON: Buffer;
  signature: Buffer;
  rpId: string;
}

/** Verifikasi assertion; mengembalikan counter baru. Melempar PASSKEY_INVALID bila ada yang salah. */
export function verifyAssertion(input: AssertionCheck): bigint {
  const { authenticatorData: auth } = input;
  if (auth.length < 37) throw bad();
  const rpIdHash = createHash('sha256').update(input.rpId).digest();
  if (!auth.subarray(0, 32).equals(rpIdHash)) throw bad();
  const flags = auth[32] ?? 0;
  // Wajib hadir (UP) dan terverifikasi pengguna (UV): sidik jari atau PIN/kunci layar perangkat.
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) throw bad('Verifikasi perangkat diperlukan');
  const counter = BigInt(auth.readUInt32BE(33));
  // Penghitung yang tidak naik menandakan kredensial tergandakan (hanya bila perangkat memakainya).
  if ((counter > 0n || input.storedCounter > 0n) && counter <= input.storedCounter) throw bad();
  const signed = Buffer.concat([auth, createHash('sha256').update(input.clientDataJSON).digest()]);
  const key = importPublicKey(input.publicKey, input.alg);
  if (!verify('sha256', signed, key, input.signature)) throw bad();
  return counter;
}
