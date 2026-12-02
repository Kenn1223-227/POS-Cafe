import axiosClient from '../api/axiosClient'

export const einvoiceService = {
  getConfig: () => axiosClient.get('/einvoices/config'),
  updateConfig: (body) => axiosClient.put('/einvoices/config', body),
  list: (params = {}) => axiosClient.get('/einvoices', { params }),
  // Tuyệt đối không truyền provider override từ client — Backend tự dùng cấu hình riêng của Tenant
  issueForOrder: (maHoaDon, { buyerTaxCode, buyerCompanyName, buyerAddress, buyerEmail, immediate = true } = {}) =>
    axiosClient.post(`/einvoices/${encodeURIComponent(maHoaDon)}/issue`, {
      buyerTaxCode,
      buyerCompanyName,
      buyerAddress,
      buyerEmail,
      immediate,
    }),
  processQueue: (limit = 20) => axiosClient.post('/einvoices/process-queue', { limit }),
  publicLookup: (lookupCode) =>
    axiosClient.get(`/public/einvoice/${encodeURIComponent(lookupCode)}`),
  publicRequest: (body) => axiosClient.post('/public/einvoice/request', body),
}
