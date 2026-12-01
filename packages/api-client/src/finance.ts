import type { AxiosInstance } from 'axios';
import type {
  AssetMetricsDto,
  AssetRentalDto,
  DashboardQuery,
  InvoiceCreateInput,
  InvoiceDto,
  InvoiceListQuery,
  InvoiceSummaryDto,
  InvoiceVoidInput,
  LateFeeDto,
  LateFeePolicyDto,
  LateFeePolicyInput,
  LateFeeWaiveInput,
  OwnerDashboardDto,
  Page,
  PaymentCreateInput,
  PaymentReasonInput,
  ReceivablesReportDto,
  ReminderInput,
  RevenueQuery,
  RevenueReportDto,
} from '@eventra/shared';

type Envelope<T> = { data: T };

// ---------- Denda keterlambatan ----------

export const getLateFeePolicy = async (c: AxiosInstance) =>
  (await c.get<Envelope<LateFeePolicyDto>>('/settings/late-fee-policy')).data.data;
export const updateLateFeePolicy = async (c: AxiosInstance, input: LateFeePolicyInput) =>
  (await c.put<Envelope<LateFeePolicyDto>>('/settings/late-fee-policy', input)).data.data;
export const getOrderLateFees = async (c: AxiosInstance, orderId: string) =>
  (await c.get<Envelope<LateFeeDto[]>>(`/orders/${orderId}/late-fees`)).data.data;
export const waiveLateFee = async (c: AxiosInstance, id: string, input: LateFeeWaiveInput) =>
  (await c.post<Envelope<LateFeeDto>>(`/late-fees/${id}/waive`, input)).data.data;

// ---------- Invoice & pembayaran ----------

export const listInvoices = async (c: AxiosInstance, params: InvoiceListQuery = {}) =>
  (await c.get<Envelope<Page<InvoiceSummaryDto>>>('/invoices', { params })).data.data;
export const getInvoice = async (c: AxiosInstance, id: string) =>
  (await c.get<Envelope<InvoiceDto>>(`/invoices/${id}`)).data.data;
/** PDF gabungan: invoice, riwayat pembayaran, dan sisa tagihan. */
export const getInvoicePdf = async (c: AxiosInstance, id: string): Promise<Blob> =>
  (await c.get<Blob>(`/invoices/${id}/pdf`, { responseType: 'blob' })).data;
export const createInvoice = async (c: AxiosInstance, input: InvoiceCreateInput) =>
  (await c.post<Envelope<InvoiceDto>>('/invoices', input)).data.data;
export const voidInvoice = async (c: AxiosInstance, id: string, input: InvoiceVoidInput) =>
  (await c.post<Envelope<InvoiceDto>>(`/invoices/${id}/void`, input)).data.data;
export const remindInvoice = async (c: AxiosInstance, id: string, input: ReminderInput = {}) =>
  (await c.post<Envelope<InvoiceDto>>(`/invoices/${id}/remind`, input)).data.data;
export const createPayment = async (c: AxiosInstance, id: string, input: PaymentCreateInput) =>
  (await c.post<Envelope<InvoiceDto>>(`/invoices/${id}/payments`, input)).data.data;
export const confirmPayment = async (c: AxiosInstance, paymentId: string) =>
  (await c.post<Envelope<InvoiceDto>>(`/payments/${paymentId}/confirm`)).data.data;
export const rejectPayment = async (
  c: AxiosInstance,
  paymentId: string,
  input: PaymentReasonInput,
) => (await c.post<Envelope<InvoiceDto>>(`/payments/${paymentId}/reject`, input)).data.data;
export const voidPayment = async (c: AxiosInstance, paymentId: string, input: PaymentReasonInput) =>
  (await c.post<Envelope<InvoiceDto>>(`/payments/${paymentId}/void`, input)).data.data;

// ---------- Laporan & dashboard ----------

export const getRevenueReport = async (c: AxiosInstance, params: RevenueQuery) =>
  (await c.get<Envelope<RevenueReportDto>>('/reports/revenue', { params })).data.data;
export const getReceivablesReport = async (c: AxiosInstance) =>
  (await c.get<Envelope<ReceivablesReportDto>>('/reports/receivables')).data.data;
export const getOwnerDashboard = async (c: AxiosInstance, params: DashboardQuery = {}) =>
  (await c.get<Envelope<OwnerDashboardDto>>('/dashboards/owner', { params })).data.data;
export const listAssetRentals = async (c: AxiosInstance, assetId: string) =>
  (await c.get<Envelope<AssetRentalDto[]>>(`/assets/${assetId}/rentals`)).data.data;
export const getAssetMetrics = async (c: AxiosInstance, assetId: string) =>
  (await c.get<Envelope<AssetMetricsDto>>(`/assets/${assetId}/metrics`)).data.data;
