import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import ProtectedRoute from '../src/routes/ProtectedRoute'
import PlatformProtectedRoute from '../src/routes/PlatformProtectedRoute'
import { useAuthStore, getActiveBranchId } from '../src/store/authStore'
import axiosClient from '../src/api/axiosClient'
import { orderService } from '../src/services/orderService'
import { platformAuth, platformService } from '../src/services/platformService'

describe('Batch 1.4 Frontend Auth, Shell & Branch Isolation', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    useAuthStore.getState().clearLocalAuth()
    platformAuth.clearSession()
    vi.restoreAllMocks()
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
  })

  it('[FS-039] /super-admin chưa đăng nhập bị chuyển hướng sang /super-admin/login & không lưu platform_admin_token vào localStorage', async () => {
    vi.spyOn(platformService, 'me').mockRejectedValue(new Error('401 Unauthorized'))

    render(
      <MemoryRouter initialEntries={['/super-admin']}>
        <Routes>
          <Route
            path="/super-admin"
            element={
              <PlatformProtectedRoute>
                <div>SUPER_ADMIN_CONSOLE</div>
              </PlatformProtectedRoute>
            }
          />
          <Route path="/super-admin/login" element={<div>PLATFORM_LOGIN_GATE</div>} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('PLATFORM_LOGIN_GATE')).toBeTruthy()
    })
    expect(screen.queryByText('SUPER_ADMIN_CONSOLE')).toBeNull()
    expect(localStorage.getItem('platform_admin_token')).toBeNull()
    expect(localStorage.getItem('platform_admin_profile')).toBeNull()
  })

  it('[FS-040] Giả mạo localStorage.pos_user khi không có token/offlineProof bị chặn & đẩy về /login (kể cả khi offline)', async () => {
    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true })
    localStorage.setItem(
      'pos_user',
      JSON.stringify({ maNV: 'HACKER', tenNV: 'Fake Admin', vaiTro: 1, tenantId: 'TN_1', branchId: 'TN_1_MAIN' })
    )
    useAuthStore.setState({
      token: null,
      user: { maNV: 'HACKER', tenNV: 'Fake Admin', vaiTro: 1, tenantId: 'TN_1', branchId: 'TN_1_MAIN' },
      authBootstrapped: true,
    })

    render(
      <MemoryRouter initialEntries={['/admin/dashboard']}>
        <Routes>
          <Route
            path="/admin/*"
            element={
              <ProtectedRoute allowedRoles={[1]}>
                <div>ADMIN_SECRET_VIEW</div>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<div>POS_LOGIN_SCREEN</div>} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('POS_LOGIN_SCREEN')).toBeTruthy()
    })
    expect(screen.queryByText('ADMIN_SECRET_VIEW')).toBeNull()
    expect(sessionStorage.getItem('pos_access_token')).toBeNull()
  })

  it('[FS-041] axiosClient gắn header X-Branch-Id thực & orderService không còn hardcode DEFAULT', async () => {
    useAuthStore.getState().setAuth('mem-jwt-token', {
      maNV: 'NV_CN02',
      tenNV: 'Barista CN02',
      vaiTro: 2,
      tenantId: 'TN_ABC',
      branchId: 'TN_ABC_CN02',
    })

    expect(getActiveBranchId(useAuthStore.getState().user)).toBe('TN_ABC_CN02')

    const reqHandlers = axiosClient.interceptors.request.handlers
    const reqConfig = await reqHandlers[0].fulfilled({ headers: {} })
    expect(reqConfig.headers['X-Branch-Id']).toBe('TN_ABC_CN02')
    expect(reqConfig.headers.Authorization).toBe('Bearer mem-jwt-token')

    const getSpy = vi.spyOn(axiosClient, 'get').mockResolvedValue({ items: [] })
    const postSpy = vi.spyOn(axiosClient, 'post').mockResolvedValue({ ok: true })

    await orderService.syncKds()
    expect(getSpy).toHaveBeenCalledWith('/kds/sync', {
      params: { branchId: 'TN_ABC_CN02', station: 'ALL', lastSeq: 0 },
    })

    await orderService.cascadeIngredient86({ maNL: 'NL_SUA', action: 'LOCK' })
    expect(postSpy).toHaveBeenCalledWith('/kho/ingredient-86', {
      maNL: 'NL_SUA',
      action: 'LOCK',
      branchId: 'TN_ABC_CN02',
    })
  })

  it('[FS-038] Banner Impersonation hiển thị nhất quán trên BaristaPage, WaiterPage và BlindStocktakePage', () => {
    useAuthStore.getState().setAuth('imp-jwt-token', {
      maNV: 'QL_1',
      tenNV: 'Chủ Quán [Hỗ trợ: superadmin]',
      vaiTro: 1,
      tenantId: 'TN_IMP',
      branchId: 'TN_IMP_MAIN',
      tenQuan: 'Cafe Demo',
      impersonatedBy: 'superadmin',
    })

    for (const screenName of ['BARISTA_SCREEN', 'WAITER_SCREEN', 'STOCKTAKE_SCREEN']) {
      const { unmount } = render(
        <MemoryRouter>
          <ProtectedRoute allowedRoles={[1, 2, 3, 4]}>
            <div>{screenName}</div>
          </ProtectedRoute>
        </MemoryRouter>
      )
      expect(screen.getByText(/CHẾ ĐỘ HỖ TRỢ KỸ THUẬT \(IMPERSONATION\)/)).toBeTruthy()
      expect(screen.getByText(screenName)).toBeTruthy()
      unmount()
    }
  })
})
