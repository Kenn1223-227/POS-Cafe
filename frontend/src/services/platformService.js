import axios from 'axios'
import toast from 'react-hot-toast'

const API_BASE_URL = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api').replace(/\/+$/, '')

// Dọn sạch token/profile legacy khỏi localStorage nếu tồn tại (FS-039)
try {
  localStorage.removeItem('platform_admin_token')
  localStorage.removeItem('platform_admin_profile')
} catch {
  // ignore
}

let inMemoryPlatformToken = null
let inMemoryPlatformAdmin = null

const platformClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 45000,
  withCredentials: true, // Gửi HttpOnly Cookie platform_admin_token (FS-039)
})

platformClient.interceptors.request.use((config) => {
  if (inMemoryPlatformToken) {
    config.headers = config.headers || {}
    config.headers.Authorization = `Bearer ${inMemoryPlatformToken}`
  }
  return config
})

platformClient.interceptors.response.use(
  (res) => res.data,
  (err) => {
    if (err.config?.silent) return Promise.reject(err)
    const status = err.response?.status
    const message = err.response?.data?.message
    if (!err.response) {
      toast.error(`Không kết nối được máy chủ (${API_BASE_URL})!`)
    } else if (status === 401 && !err.config?.url?.includes('/platform/auth/login')) {
      inMemoryPlatformToken = null
      inMemoryPlatformAdmin = null
      toast.error(message || 'Phiên Platform Admin đã hết hạn!')
    } else {
      toast.error(message || 'Có lỗi xảy ra trên Platform Console!')
    }
    return Promise.reject(err)
  }
)

export const platformAuth = {
  getToken: () => inMemoryPlatformToken,
  getAdmin: () => inMemoryPlatformAdmin,
  setSession: (token, admin) => {
    inMemoryPlatformToken = token || null
    inMemoryPlatformAdmin = admin || null
  },
  clearSession: () => {
    inMemoryPlatformToken = null
    inMemoryPlatformAdmin = null
  },
}

export const platformService = {
  login: (username, password) =>
    platformClient.post('/platform/auth/login', { username, password }),

  logout: () => platformClient.post('/platform/auth/logout'),

  me: () => platformClient.get('/platform/me', { silent: true }),

  changePassword: ({ currentPassword, newPassword }) =>
    platformClient.put('/platform/auth/password', { currentPassword, newPassword }),

  getOverview: () => platformClient.get('/platform/overview'),

  getTenants: (params = {}) => platformClient.get('/platform/tenants', { params }),

  updateTenantEntitlements: (tenantId, payload) =>
    platformClient.put(`/platform/tenants/${encodeURIComponent(tenantId)}/entitlements`, payload),

  getBillingOrders: (params = {}) => platformClient.get('/platform/billing/orders', { params }),

  manualApproveBilling: ({ maDonThanhToan, bankTxRef, ghiChu }) =>
    platformClient.post('/platform/billing/manual-approve', {
      maDonThanhToan,
      bankTxRef,
      ghiChu,
    }),

  impersonateTenant: (tenantId, lyDo) =>
    platformClient.post(`/platform/tenants/${encodeURIComponent(tenantId)}/impersonate`, { lyDo }),

  createRenewalLink: (tenantId, { goiCuoc, soThang = 12 } = {}) =>
    platformClient.post(`/platform/tenants/${encodeURIComponent(tenantId)}/create-renewal-link`, {
      ...(goiCuoc ? { goiCuoc } : {}),
      soThang,
    }),

  getExpansionRequests: () => platformClient.get('/platform/expansion/requests'),
}
