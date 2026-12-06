import type { AxiosInstance } from 'axios';
import type {
  DamageDecisionInput,
  DamageFindingDto,
  DamageListQuery,
  Page,
  TransferCancelInput,
  TransferCreateInput,
  TransferDto,
  TransferHandoverCompleteInput,
  TransferHandoverCandidateDto,
  TransferHandoverCountInput,
  TransferHandoverScanInput,
  TransferListQuery,
  TransferOrderRef,
  TransferPlanOptionDto,
  TransferPlanOptionsQuery,
  TransferReceiveCompleteInput,
  TransferReceiveCountInput,
  TransferReceiveScanInput,
  TransferUpdateInput,
} from '@eventra/shared';
import { uploadBody, type UploadFile } from './upload';

type Envelope<T> = { data: T };

// ---------- Transfer antar-event ----------

export const listTransfers = async (c: AxiosInstance, params: TransferListQuery = {}) =>
  (await c.get<Envelope<Page<TransferDto>>>('/transfers', { params })).data.data;
export const getTransfer = async (c: AxiosInstance, id: string) =>
  (await c.get<Envelope<TransferDto>>(`/transfers/${id}`)).data.data;
export const createTransfer = async (c: AxiosInstance, input: TransferCreateInput) =>
  (await c.post<Envelope<TransferDto>>('/transfers', input)).data.data;
export const updateTransfer = async (c: AxiosInstance, id: string, input: TransferUpdateInput) =>
  (await c.put<Envelope<TransferDto>>(`/transfers/${id}`, input)).data.data;
export const cancelTransfer = async (c: AxiosInstance, id: string, input: TransferCancelInput) =>
  (await c.post<Envelope<TransferDto>>(`/transfers/${id}/cancel`, input)).data.data;

export const listTransferEligibleOrders = async (c: AxiosInstance) =>
  (await c.get<Envelope<TransferOrderRef[]>>('/transfers/eligible-orders')).data.data;
export const getTransferPlanOptions = async (c: AxiosInstance, params: TransferPlanOptionsQuery) =>
  (await c.get<Envelope<TransferPlanOptionDto[]>>('/transfers/plan-options', { params })).data.data;

// Cek di lokasi asal dan terima di lokasi tujuan (aplikasi lapangan; tersedia juga untuk admin/gudang).
export const scanTransferHandover = async (
  c: AxiosInstance,
  id: string,
  input: TransferHandoverScanInput,
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/handover/scan`, input)).data.data;
/** Daftar checklist cek di asal (aset yang boleh dicentang). */
export const getTransferHandoverCandidates = async (c: AxiosInstance, id: string) =>
  (await c.get<Envelope<TransferHandoverCandidateDto[]>>(`/transfers/${id}/handover/candidates`))
    .data.data;
export const countTransferHandover = async (
  c: AxiosInstance,
  id: string,
  input: TransferHandoverCountInput,
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/handover/count`, input)).data.data;
export const completeTransferHandover = async (
  c: AxiosInstance,
  id: string,
  input: TransferHandoverCompleteInput = {},
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/handover/complete`, input)).data.data;
export const scanTransferReceive = async (
  c: AxiosInstance,
  id: string,
  input: TransferReceiveScanInput,
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/receive/scan`, input)).data.data;
export const countTransferReceive = async (
  c: AxiosInstance,
  id: string,
  input: TransferReceiveCountInput,
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/receive/count`, input)).data.data;
export const completeTransferReceive = async (
  c: AxiosInstance,
  id: string,
  input: TransferReceiveCompleteInput = {},
) => (await c.post<Envelope<TransferDto>>(`/transfers/${id}/receive/complete`, input)).data.data;
export const uploadTransferItemPhoto = async (
  c: AxiosInstance,
  id: string,
  itemId: string,
  file: UploadFile,
) =>
  (
    await c.post<Envelope<TransferDto>>(
      `/transfers/${id}/items/${itemId}/photos`,
      uploadBody(file),
      { headers: { 'Content-Type': file.type } },
    )
  ).data.data;
export const getTransferItemPhoto = async (
  c: AxiosInstance,
  id: string,
  itemId: string,
  photoId: string,
): Promise<Blob> =>
  (
    await c.get<Blob>(`/transfers/${id}/items/${itemId}/photos/${photoId}`, {
      responseType: 'blob',
    })
  ).data;

// ---------- Temuan dan tagihan kerusakan ----------

export const listDamageFindings = async (c: AxiosInstance, params: DamageListQuery = {}) =>
  (await c.get<Envelope<Page<DamageFindingDto>>>('/damage-findings', { params })).data.data;
export const decideDamageFinding = async (
  c: AxiosInstance,
  id: string,
  input: DamageDecisionInput,
) => (await c.post<Envelope<DamageFindingDto>>(`/damage-findings/${id}/decision`, input)).data.data;
export const getDamageFindingPhoto = async (
  c: AxiosInstance,
  id: string,
  photoId: string,
): Promise<Blob> =>
  (await c.get<Blob>(`/damage-findings/${id}/photos/${photoId}`, { responseType: 'blob' })).data;
