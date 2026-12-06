// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import toast from 'react-hot-toast'
import PlatformProtectedRoute from '../src/routes/PlatformProtectedRoute'
import SuperAdminPage from '../src/pages/SuperAdminPage'
import axiosClient from '../src/api/axiosClient'
import { platformAuth, platformService } from '../src/services/platformService'
import { useAuthStore, getActiveBranchId, getOfflineSyncProof } from '../src/store/authStore'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

describe('Track C — Platform Auth, Anti Session-Drop & Auth Store', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    platformAuth.clearSession()
    useAuthStore.getState().clearLocalAuth()
    mockNavigate.mockReset()
    window.history.pushState({}, '', '/')
    vi.restoreAllMocks()
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('1. PlatformProtectedRoute verifies platformService.me() even when cachedAdmin exists, preserves token, and redirects on 401 or platform:auth-expired', async () => {
    platformAuth.setSession('plat-bearer-token-1', { id: 1, username: 'superadmin', role: 'SUPER_ADMIN' })
    const meSpy = vi.spyOn(platformService, 'me').mockResolvedValue({
      admin: { id: 1, username: 'superadmin', fullName: 'Root', role: 'SUPER_ADMIN' },
    })

    const { unmount } = render(
      <MemoryRouter initialEntries={['/super-admin']}>
        <Routes>
          <Route
            path="/super-admin"
            element={
              <PlatformProtectedRoute>
                <div>PLATFORM_CONSOLE_OK</div>
              </PlatformProtectedRoute>
            }
          />
          <Route path="/super-admin/login" element={<div>PLATFORM_LOGIN_PAGE</div>} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    expect(screen.getByText('PLATFORM_CONSOLE_OK')).toBeTruthy()
    expect(platformAuth.getToken()).toBe('plat-bearer-token-1')

    // Emitting platform:auth-expired redirects to /super-admin/login
    act(() => {
      window.dispatchEvent(new CustomEvent('platform:auth-expired'))
    })
    await waitFor(() => expect(screen.getByText('PLATFORM_LOGIN_PAGE')).toBeTruthy())
    expect(platformAuth.getToken()).toBeNull()
    unmount()

    // Cached admin with 401 from me() redirects to /super-admin/login
    platformAuth.setSession('stale-token', { id: 1, username: 'superadmin' })
    meSpy.mockRejectedValueOnce(Object.assign(new Error('401'), { response: { status: 401 } }))
    render(
      <MemoryRouter initialEntries={['/super-admin']}>
        <Routes>
          <Route
            path="/super-admin"
            element={
              <PlatformProtectedRoute>
                <div>PLATFORM_CONSOLE_OK</div>
              </PlatformProtectedRoute>
            }
          />
          <Route path="/super-admin/login" element={<div>PLATFORM_LOGIN_PAGE</div>} />
        </Routes>
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByText('PLATFORM_LOGIN_PAGE')).toBeTruthy())
  })

  it('2. axiosClient hetPhienDangNhap matches TOKEN_EXPIRED/INVALID_TOKEN and does NOT redirect to /login on /super-admin, /super-admin/login, or /m/...', async () => {
    vi.useFakeTimers()
    const expiredEvents = []
    const onExpired = () => expiredEvents.push(true)
    window.addEventListener('pos:auth-expired', onExpired)

    let nextErr = { status: 401, data: { message: 'Unauthorized' } }
    axiosClient.defaults.adapter = async (cfg) => {
      if (cfg.url === '/auth/refresh') {
        const err = new Error('No refresh')
        err.response = { status: 401, data: {} }
        throw err
      }
      const err = new Error('Token error')
      err.response = nextErr
      err.config = cfg
      throw err
    }

    for (const path of ['/super-admin', '/super-admin/login', '/m/cafe-demo/table-1']) {
      window.history.pushState({}, '', path)
      useAuthStore.getState().setAuth('jwt-old', { maNV: 'NV1', tenantId: 'T1', branchId: 'T1_MAIN', vaiTro: 1 })
      await expect(axiosClient.get('/orders/dang-mo')).rejects.toBeTruthy()
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(window.location.pathname).toBe(path)
    }
    expect(expiredEvents).toHaveLength(0)

    // On normal POS route, 403 TOKEN_EXPIRED must trigger hetPhienDangNhap
    window.history.pushState({}, '', '/pos')
    nextErr = { status: 403, data: { code: 'TOKEN_EXPIRED', message: 'Phiên hết hạn' } }
    useAuthStore.getState().setAuth('jwt-old', { maNV: 'NV1', tenantId: 'T1', branchId: 'T1_MAIN', vaiTro: 1 })
    await expect(axiosClient.get('/orders/dang-mo')).rejects.toBeTruthy()
    expect(expiredEvents).toHaveLength(1)
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(window.location.pathname).toBe('/login')

    window.removeEventListener('pos:auth-expired', onExpired)
  })

  it('3. SuperAdminPage stays logged in after login, sends q & status when active, supports 13 flags + CHAIN branchCount, validates pwd modal & updates token', async () => {
    vi.spyOn(platformService, 'login').mockResolvedValue({
      message: 'OK',
      token: 'fresh-plat-jwt',
      admin: { id: 1, username: 'superadmin', fullName: 'Super', role: 'SUPER_ADMIN' },
    })
    vi.spyOn(platformService, 'me').mockResolvedValue({
      admin: { id: 1, username: 'superadmin', fullName: 'Super', role: 'SUPER_ADMIN' },
    })
    vi.spyOn(platformService, 'getOverview').mockResolvedValue({
      kpi: { totalTenants: 1 },
      healthSummary: { GREEN: 1, YELLOW: 0, RED: 0, UPSELL: 0 },
      plans: {
        CHAIN: {
          minBranches: 3,
          maxOrdersPerMonth: -1,
          maxBranches: -1,
          maxDevices: -1,
          reportHistoryDays: -1,
          inventory_bom: true,
          vietqr_webhook: true,
          offline_pwa: true,
          ai_menu_importer: true,
          audit_logs: true,
          multi_branch: true,
          qr_order: true,
          crm_tiers: true,
          aggregator_hub: true,
          horizontal_fnb: true,
          ai_forecast_upsell: true,
          einvoice: true,
          receipt_watermark: false,
        },
      },
    })
    const getTenantsSpy = vi.spyOn(platformService, 'getTenants').mockResolvedValue({
      items: [
        {
          tenantId: 'TN_C1',
          tenQuan: 'Cafe Track C',
          goiCuoc: 'PRO',
          trangThai: 'ACTIVE',
          soMon: 10,
          soNV: 3,
          soDon3Ngay: 5,
          soDon7Ngay: 12,
          soDon: 50,
          soDonThangNay: 20,
          tongDoanhThu: 2000000,
          branchCount: 1,
          featureFlags: { inventory_bom: true },
          health: { healthColor: 'GREEN', healthScore: 95 },
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    })
    vi.spyOn(platformService, 'getBillingOrders').mockResolvedValue({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 })
    vi.spyOn(platformService, 'getExpansionRequests').mockResolvedValue([])
    const updateEntSpy = vi.spyOn(platformService, 'updateTenantEntitlements').mockResolvedValue({ message: 'Updated' })
    const changePwdSpy = vi.spyOn(platformService, 'changePassword').mockResolvedValue({
      message: 'Changed',
      token: 'rotated-plat-jwt',
    })
    const impSpy = vi.spyOn(platformService, 'impersonateTenant').mockResolvedValue({
      message: 'Impersonated',
      token: 'imp-jwt',
      user: { maNV: 'NV1', vaiTro: 1, tenantId: 'TN_C1', branchId: 'TN_C1_MAIN' },
      offlineSyncProof: 'sync-proof-imp',
    })
    const toastErrSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})

    render(
      <MemoryRouter>
        <SuperAdminPage />
      </MemoryRouter>
    )

    // Login
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 'StrongLogin#2026' } })
    fireEvent.click(screen.getByRole('button', { name: /Đăng nhập Cổng Quản Trị Nền Tảng/i }))

    await screen.findByText('Cafe Track C')
    expect(platformAuth.getToken()).toBe('fresh-plat-jwt')
    expect(getTenantsSpy).toHaveBeenCalledWith({ page: 1, limit: 20 })

    // Search & Status filter pass q and status when active
    fireEvent.change(screen.getByPlaceholderText(/Tìm theo tên quán/i), { target: { value: 'Track' } })
    await waitFor(() =>
      expect(getTenantsSpy).toHaveBeenCalledWith({ page: 1, limit: 20, q: 'Track' })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Chính thức' }))
    await waitFor(() =>
      expect(getTenantsSpy).toHaveBeenCalledWith({ page: 1, limit: 20, q: 'Track', status: 'ACTIVE' })
    )

    // Edit Tenant modal: verify 13 flags + CHAIN branchCount
    fireEvent.click(screen.getByRole('button', { name: /⚙️ Gói/i }))
    const checkboxes = document.querySelectorAll('form input[type="checkbox"]')
    expect(checkboxes.length).toBe(13)

    const selects = document.querySelectorAll('form select')
    fireEvent.change(selects[0], { target: { value: 'CHAIN' } })
    const branchInput = await screen.findByLabelText(/Số chi nhánh/i)
    expect(branchInput.getAttribute('min')).toBe('3')
    fireEvent.change(branchInput, { target: { value: '4' } })
    fireEvent.click(screen.getByRole('button', { name: /Lưu & Áp dụng tức thì/i }))
    await waitFor(() =>
      expect(updateEntSpy).toHaveBeenCalledWith(
        'TN_C1',
        expect.objectContaining({
          goiCuoc: 'CHAIN',
          branchCount: 4,
          featureFlags: expect.objectContaining({ einvoice: true, aggregator_hub: true }),
        })
      )
    )

    // Password change modal: blocks SuperAdmin@2026 & updates token on success
    fireEvent.click(screen.getByRole('button', { name: /🔑 Đổi mật khẩu/i }))
    const pwdInputs = document.querySelectorAll('form input[type="password"]')
    fireEvent.change(pwdInputs[0], { target: { value: 'StrongLogin#2026' } })
    fireEvent.change(pwdInputs[1], { target: { value: 'SuperAdmin@2026' } })
    fireEvent.change(pwdInputs[2], { target: { value: 'SuperAdmin@2026' } })
    fireEvent.submit(pwdInputs[0].closest('form'))
    expect(changePwdSpy).not.toHaveBeenCalled()
    expect(toastErrSpy).toHaveBeenCalled()

    fireEvent.change(pwdInputs[1], { target: { value: 'NewStrongPass#2027' } })
    fireEvent.change(pwdInputs[2], { target: { value: 'NewStrongPass#2027' } })
    fireEvent.submit(pwdInputs[0].closest('form'))
    await waitFor(() => expect(changePwdSpy).toHaveBeenCalledTimes(1))
    expect(platformAuth.getToken()).toBe('rotated-plat-jwt')

    // Impersonate passes offlineSyncProof
    fireEvent.click(screen.getByRole('button', { name: /🕵️ 15p/i }))
    await waitFor(() => expect(impSpy).toHaveBeenCalledTimes(1))
    expect(getOfflineSyncProof()).toBe('sync-proof-imp')
  })

  it('4. authStore clears pos_offline_sync_proof on staff/tenant switch or null proof, fails closed getActiveBranchId, and dispatches pos:auth-cleared on logout', () => {
    // Fail-closed getActiveBranchId when tenantId is missing
    expect(getActiveBranchId(null)).toBe('')
    expect(getActiveBranchId({ maNV: 'NV1', branchId: 'BR_1' })).toBe('')
    expect(getActiveBranchId({ maNV: 'NV1', tenantId: 'TN_1' })).toBe('TN_1_MAIN')

    // Set with proof
    useAuthStore.getState().setAuth('tok1', { maNV: 'NV1', tenantId: 'TN_1', branchId: 'TN_1_MAIN' }, 'proof-1')
    expect(getOfflineSyncProof()).toBe('proof-1')

    // Null proof clears previous proof
    useAuthStore.getState().setAuth('tok2', { maNV: 'NV1', tenantId: 'TN_1', branchId: 'TN_1_MAIN' }, null)
    expect(getOfflineSyncProof()).toBe('')

    // Staff switch clears proof if omitted
    useAuthStore.getState().setAuth('tok3', { maNV: 'NV1', tenantId: 'TN_1', branchId: 'TN_1_MAIN' }, 'proof-2')
    useAuthStore.getState().setAuth('tok4', { maNV: 'NV2', tenantId: 'TN_1', branchId: 'TN_1_MAIN' })
    expect(getOfflineSyncProof()).toBe('')

    // logout dispatches pos:auth-cleared
    const clearedEvents = []
    const onCleared = () => clearedEvents.push(true)
    window.addEventListener('pos:auth-cleared', onCleared)
    useAuthStore.getState().logout()
    expect(clearedEvents).toHaveLength(1)
    window.removeEventListener('pos:auth-cleared', onCleared)
  })
})
