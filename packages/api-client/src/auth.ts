import type { AxiosInstance } from 'axios';
import type {
  AuthSession,
  CreateUserInput,
  LoginInput,
  Page,
  PasskeyDto,
  PasskeyLoginInput,
  PasskeyOptionsDto,
  PasskeyRegisterInput,
  SetUserPasswordInput,
  UpdateUserInput,
  UserDto,
} from '@eventra/shared';

type Envelope<T> = { data: T };

export const login = async (client: AxiosInstance, input: LoginInput): Promise<AuthSession> =>
  (await client.post<Envelope<AuthSession>>('/auth/login', input)).data.data;

export const refreshSession = async (
  client: AxiosInstance,
  refreshToken: string,
): Promise<AuthSession> =>
  (await client.post<Envelope<AuthSession>>('/auth/refresh', { refreshToken })).data.data;

export const logout = async (client: AxiosInstance, refreshToken: string): Promise<void> => {
  await client.post('/auth/logout', { refreshToken });
};

export const requestPasswordReset = async (client: AxiosInstance, email: string): Promise<void> => {
  await client.post('/auth/password-reset/request', { email });
};

export const confirmPasswordReset = async (
  client: AxiosInstance,
  token: string,
  password: string,
): Promise<void> => {
  await client.post('/auth/password-reset/confirm', { token, password });
};

export const getMe = async (client: AxiosInstance): Promise<UserDto> =>
  (await client.get<Envelope<UserDto>>('/me')).data.data;

export const listUsers = async (
  client: AxiosInstance,
  params: { q?: string; page?: number; pageSize?: number } = {},
): Promise<Page<UserDto>> =>
  (await client.get<Envelope<Page<UserDto>>>('/users', { params })).data.data;

export const createUser = async (client: AxiosInstance, input: CreateUserInput): Promise<UserDto> =>
  (await client.post<Envelope<UserDto>>('/users', input)).data.data;

export const updateUser = async (
  client: AxiosInstance,
  id: string,
  input: UpdateUserInput,
): Promise<UserDto> => (await client.patch<Envelope<UserDto>>(`/users/${id}`, input)).data.data;

export const setUserPassword = async (
  client: AxiosInstance,
  id: string,
  input: SetUserPasswordInput,
): Promise<void> => {
  await client.post(`/users/${id}/password`, input);
};

export const passkeyRegisterOptions = async (client: AxiosInstance): Promise<PasskeyOptionsDto> =>
  (await client.post<Envelope<PasskeyOptionsDto>>('/auth/passkey/register/options')).data.data;

export const passkeyRegister = async (
  client: AxiosInstance,
  input: PasskeyRegisterInput,
): Promise<PasskeyDto> =>
  (await client.post<Envelope<PasskeyDto>>('/auth/passkey/register', input)).data.data;

export const listPasskeys = async (client: AxiosInstance): Promise<PasskeyDto[]> =>
  (await client.get<Envelope<PasskeyDto[]>>('/auth/passkeys')).data.data;

export const deletePasskey = async (client: AxiosInstance, id: string): Promise<void> => {
  await client.delete(`/auth/passkeys/${id}`);
};

export const passkeyLoginOptions = async (client: AxiosInstance): Promise<PasskeyOptionsDto> =>
  (await client.post<Envelope<PasskeyOptionsDto>>('/auth/passkey/login/options')).data.data;

export const passkeyLogin = async (
  client: AxiosInstance,
  input: PasskeyLoginInput,
): Promise<AuthSession> =>
  (await client.post<Envelope<AuthSession>>('/auth/passkey/login', input)).data.data;

export const revokeUserPasskeys = async (client: AxiosInstance, userId: string): Promise<void> => {
  await client.delete(`/users/${userId}/passkeys`);
};
