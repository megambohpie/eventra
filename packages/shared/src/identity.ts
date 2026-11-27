import { z } from 'zod';
import { ROLES } from './rbac';

export const emailSchema = z.string().trim().toLowerCase().pipe(z.email());
export const passwordSchema = z.string().min(8).max(128);

export const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
export type LoginInput = z.infer<typeof loginSchema>;

export const refreshSchema = z.object({ refreshToken: z.string().min(1) });
export const passwordResetRequestSchema = z.object({ email: emailSchema });
export const passwordResetConfirmSchema = z.object({
  token: z.string().min(1),
  password: passwordSchema,
});

export const createUserSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: emailSchema,
  phone: z.string().trim().max(30).optional(),
  password: passwordSchema,
  role: z.enum(ROLES),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export interface UserDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: (typeof ROLES)[number];
  active: boolean;
}

export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  user: UserDto;
}

/** Peran staf internal; pelanggan masuk lewat portal per pesanan, bukan akun staf. */
export const STAFF_ROLES = ROLES.filter((r) => r !== 'CUSTOMER');

export const updateUserSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().max(30).nullable(),
    role: z.enum(ROLES),
    active: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0);
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export const setUserPasswordSchema = z.object({ password: passwordSchema });
export type SetUserPasswordInput = z.infer<typeof setUserPasswordSchema>;

/** Login cepat sidik jari/PIN perangkat (WebAuthn passkey). Semua nilai biner dikirim base64url. */
export const PASSKEY_ALGS = [-7, -257] as const; // ES256, RS256

const b64 = z.string().min(1).max(8192);

export const passkeyRegisterSchema = z.object({
  challengeToken: z.string().min(1).max(2048),
  id: b64,
  clientDataJSON: b64,
  /** SPKI DER dari `response.getPublicKey()`. */
  publicKey: b64,
  alg: z
    .number()
    .int()
    .refine((v) => (PASSKEY_ALGS as readonly number[]).includes(v)),
  label: z.string().trim().min(1).max(60).optional(),
});
export type PasskeyRegisterInput = z.infer<typeof passkeyRegisterSchema>;

export const passkeyLoginSchema = z.object({
  challengeToken: z.string().min(1).max(2048),
  id: b64,
  clientDataJSON: b64,
  authenticatorData: b64,
  signature: b64,
});
export type PasskeyLoginInput = z.infer<typeof passkeyLoginSchema>;

export interface PasskeyOptionsDto {
  challengeToken: string;
  /** Challenge acak (base64url) yang harus ditandatangani perangkat. */
  challenge: string;
  rpId: string;
  /** Hanya untuk pendaftaran. */
  rpName?: string;
  user?: { id: string; name: string; displayName: string };
  excludeCredentialIds?: string[];
}

export interface PasskeyDto {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}
