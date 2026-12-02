// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const mockSocketState = vi.hoisted(() => {
  const listeners = new Map()
  return {
    connected: false,
    listeners,
    on: vi.fn((ev, cb) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(cb)
    }),
    off: vi.fn((ev, cb) => {
      listeners.get(ev)?.delete(cb)
    }),
    emit: vi.fn(),
    connect: vi.fn(function () {
      this.connected = true
    }),
    disconnect: vi.fn(function () {
      this.connected = false
    }),
    trigger(ev, payload) {
      const set = listeners.get(ev)
      if (set) {
        for (const cb of [...set]) cb(payload)
      }
    },
    reset() {
      this.connected = false
      listeners.clear()
      this.on.mockClear()
      this.off.mockClear()
      this.emit.mockClear()
      this.connect.mockClear()
      this.disconnect.mockClear()
    },
  }
})

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocketState),
}))

import { useAuthStore } from '../src/store/authStore'
import { usePosStore } from '../src/store/posStore'
import { hasFeatureFlag } from '../src/utils/featureFlags'
import ProtectedRoute from '../src/routes/ProtectedRoute'
import GlobalErrorBoundary from '../src/components/GlobalErrorBoundary'
import DenominationCounterGrid from '../src/components/DenominationCounterGrid'
import { calcCartTotal } from '../src/utils/orderPayload'
import { checkServerClockDrift } from '../src/offline/syncEngine'
import { useSocketEvents } from '../src/socket/useSocketEvents'
import { subscribeLanEvents, saveLanHubSettings } from '../src/utils/lanHub'
import { cleanupWakeLockListener } from '../src/utils/sound'
import vercelConfig from '../vercel.json'

describe('Batch 4.2 — Frontend P2 & P3 Remediation Tests', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    mockSocketState.reset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('FS-123: logout() và đổi nhân viên reset sạch usePosStore & pos_vietqr_config', () => {
    useAuthStore.getState().setAuth('tok-1', {
      maNV: 'NV01',
      vaiTro: 4,
      tenantId: 'T1',
      branchId: 'CN1',
    })
    usePosStore.getState().setCurrentShift({ maCaThuNgan: 99 })
    usePosStore.getState().setActiveInvoice({ maHoaDon: 'HD01' })
    usePosStore.getState().setCustomer({ maKH: 'KH01', tenKH: 'Anh A' })
    localStorage.setItem('pos_vietqr_config', JSON.stringify({ bank: 'MB' }))

    // Đổi sang nhân viên khác -> reset store
    useAuthStore.getState().setAuth('tok-2', {
      maNV: 'NV02',
      vaiTro: 4,
      tenantId: 'T1',
      branchId: 'CN1',
    })
    expect(usePosStore.getState().currentShift).toBeNull()
    expect(usePosStore.getState().activeInvoice).toBeNull()
    expect(usePosStore.getState().customer).toBeNull()

    // Logout -> xóa luôn pos_vietqr_config
    usePosStore.getState().setCurrentShift({ maCaThuNgan: 100 })
    useAuthStore.getState().logout()
    expect(usePosStore.getState().currentShift).toBeNull()
    expect(localStorage.getItem('pos_vietqr_config')).toBeNull()
  })

  it('FS-124: hasFeatureFlag Fail-Closed & ProtectedRoute kiểm tra permissionsOverride, goiCuoc, SUSPENDED', () => {
    expect(hasFeatureFlag(null, 'ai_bi')).toBe(false)
    expect(hasFeatureFlag({}, 'ai_bi')).toBe(false)
    expect(hasFeatureFlag({ featureFlags: {} }, 'ai_bi')).toBe(false)
    expect(hasFeatureFlag({ featureFlags: { ai_bi: true } }, 'ai_bi')).toBe(true)

    // Tài khoản bị SUSPENDED -> redirect /login
    useAuthStore.getState().setAuth('tok-susp', {
      maNV: 'NV01',
      vaiTro: 1,
      tenantId: 'T1',
      branchId: 'CN1',
      trangThai: 'SUSPENDED',
      goiCuoc: 'PRO',
      featureFlags: { ai_bi: true },
    })

    render(
      <MemoryRouter initialEntries={['/admin']}>
        <Routes>
          <Route path="/login" element={<div>Login Page</div>} />
          <Route
            path="/admin"
            element={
              <ProtectedRoute allowedRoles={[1]} requiredFeature="ai_bi" allowedPlans={['PRO']}>
                <div>Secret Admin</div>
              </ProtectedRoute>
            }
          />
        </Routes>
      </MemoryRouter>
    )
    expect(screen.getByText('Login Page')).toBeTruthy()
    cleanup()

    // Nhân viên có token hợp lệ nhưng thiếu permissionOverride -> bị chặn về ROLE_HOME
    useAuthStore.getState().setAuth('tok-ok', {
      maNV: 'NV04',
      vaiTro: 4,
      tenantId: 'T1',
      branchId: 'CN1',
      goiCuoc: 'PRO',
      permissionsOverride: { 'order.refund.approve': false },
      featureFlags: { ai_bi: true },
    })
    render(
      <MemoryRouter initialEntries={['/pos']}>
        <Routes>
          <Route path="/pos" element={<div>POS Home</div>} />
          <Route
            path="/refund"
            element={
              <ProtectedRoute allowedRoles={[1, 4]} requiredPermission="order.refund.approve">
                <div>Refund Screen</div>
              </ProtectedRoute>
            }
          />
        </Routes>
      </MemoryRouter>
    )
    expect(screen.queryByText('Refund Screen')).toBeNull()
  })

  it('FS-125: vercel.json có CSP & Security Headers', () => {
    const headerRules = vercelConfig.headers?.[0]?.headers || []
    const keys = headerRules.map((h) => h.key)
    expect(keys).toContain('Content-Security-Policy')
    expect(keys).toContain('X-Frame-Options')
    expect(keys).toContain('X-Content-Type-Options')
  })

  it('FS-126: checkServerClockDrift() đọc fallback serverNowMs khi header Date bị CORS/CDN strip', async () => {
    const driftedServerMs = Date.now() + 20 * 60 * 1000
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        headers: new Headers(), // Không có header Date
        json: async () => ({ ready: true, serverNowMs: driftedServerMs }),
      }))
    )

    const drift = await checkServerClockDrift()
    expect(drift.drifted).toBe(true)
    expect(drift.driftMinutes).toBeGreaterThanOrEqual(19)
    expect(drift.warning).toContain('Cảnh báo lệch đồng hồ')
  })

  it('FS-128: useSocketEvents bind động handler mới khi re-render & subscribeLanEvents không gửi token qua query string', () => {
    const onLateEvent = vi.fn()
    function DynamicSocketComp({ includeExtra }) {
      const handlers = {
        BASE_EVT: () => {},
        ...(includeExtra ? { MODIFIER_TAM_HET: onLateEvent } : {}),
      }
      useSocketEvents(handlers, { subscribe: false })
      return <div>OK</div>
    }

    const { rerender } = render(<DynamicSocketComp includeExtra={false} />)
    expect(mockSocketState.listeners.has('MODIFIER_TAM_HET')).toBe(false)

    rerender(<DynamicSocketComp includeExtra={true} />)
    expect(mockSocketState.listeners.has('MODIFIER_TAM_HET')).toBe(true)
    act(() => {
      mockSocketState.trigger('MODIFIER_TAM_HET', { optionId: 5, tamHet: true })
    })
    expect(onLateEvent).toHaveBeenCalledWith({ optionId: 5, tamHet: true })

    // subscribeLanEvents dùng fetch header thay vì ?token=
    const fetchMock = vi.fn(async () => ({
      ok: true,
      body: {
        getReader: () => ({
          read: async () => ({ done: true, value: undefined }),
        }),
      },
    }))
    vi.stubGlobal('fetch', fetchMock)
    saveLanHubSettings({ enabled: true, url: 'http://127.0.0.1:9100', token: 'secret-lan-tok' })
    const unsub = subscribeLanEvents('T1', {})
    expect(fetchMock).toHaveBeenCalled()
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]
    expect(calledUrl).not.toContain('secret-lan-tok')
    expect(calledInit.headers.Authorization).toBe('Bearer secret-lan-tok')
    unsub()
  })

  it('FS-129: GlobalErrorBoundary bắt lỗi runtime & sound.js cleanupWakeLockListener dọn listener', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldCrash = true
    function BuggyChild() {
      if (shouldCrash) throw new Error('Crash test UI')
      return <div>Recovered Child</div>
    }

    render(
      <GlobalErrorBoundary>
        <BuggyChild />
      </GlobalErrorBoundary>
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('Crash test UI')).toBeTruthy()

    shouldCrash = false
    fireEvent.click(screen.getByText('Thử khôi phục'))
    expect(screen.getByText('Recovered Child')).toBeTruthy()

    expect(() => cleanupWakeLockListener()).not.toThrow()
  })

  it('FS-131 & FS-133: calcCartTotal cộng đủ giaModifiers & soLuongMoiLy; DenominationCounterGrid hỗ trợ cả value & counts', () => {
    const total = calcCartTotal([
      {
        donGia: 30000,
        giaModifiers: 10000,
        soLuong: 2,
        toppings: [{ donGia: 5000, soLuongMoiLy: 2 }],
      },
    ])
    // (30000 + 10000 + 5000*2) * 2 = 100000
    expect(total).toBe(100000)

    const onChange = vi.fn()
    render(<DenominationCounterGrid counts={{ 500000: 2 }} onChange={onChange} totalLabel="Tổng két:" />)
    expect(screen.getByText(/1\.000\.000/)).toBeTruthy()
    const inputs = screen.getAllByRole('spinbutton')
    fireEvent.change(inputs[0], { target: { value: '3' } })
    expect(onChange).toHaveBeenCalledWith({ 500000: 3 }, 1500000)
  })
})
