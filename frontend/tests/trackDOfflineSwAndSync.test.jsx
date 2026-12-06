// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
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

vi.mock('workbox-precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  createHandlerBoundToURL: vi.fn(() => () => {}),
  precacheAndRoute: vi.fn(),
}))

vi.mock('workbox-routing', () => ({
  NavigationRoute: class {},
  registerRoute: vi.fn(),
}))

import axiosClient from '../src/api/axiosClient'
import { useAuthStore } from '../src/store/authStore'
import { usePosStore } from '../src/store/posStore'
import {
  buildOfflineOrderJob,
  saveOfflineOrder,
  flushOutboxQueue,
} from '../src/offline/syncEngine'
import * as offlineDb from '../src/offline/offlineDb'
import {
  getSocket,
  disconnectSocket,
  emitRoomSubscribe,
  updateLastKdsSeq,
  getLastKdsSeq,
  resetLastKdsSeq,
} from '../src/socket/socketClient'
import { useSocketEvents } from '../src/socket/useSocketEvents'
import { saasService } from '../src/services/saasService'
import { khoService } from '../src/services/khoService'
import { nhanSuService } from '../src/services/nhanSuService'
import { baoCaoService } from '../src/services/baoCaoService'
import { ecosystemService } from '../src/services/ecosystemService'
import { orderService } from '../src/services/orderService'
import { banService } from '../src/services/banService'
import { sanPhamService } from '../src/services/sanPhamService'
import { caService } from '../src/services/caService'
import { khuyenMaiService } from '../src/services/khuyenMaiService'
import { khachHangService } from '../src/services/khachHangService'
import { authService } from '../src/services/authService'
import OnboardingPage from '../src/pages/OnboardingPage'
import PrintBridgeModal from '../src/pages/pos/components/PrintBridgeModal'
import Dashboard from '../src/pages/admin/Dashboard'
import QrOrderPage from '../src/pages/public/QrOrderPage'
import SaasPortal from '../src/pages/admin/SaasPortal'
import WaiterPage from '../src/pages/waiter/WaiterPage'
import TableMap from '../src/pages/pos/components/TableMap'
import PaidOrdersRefundModal from '../src/pages/pos/components/PaidOrdersRefundModal'
import PosPage from '../src/pages/pos/PosPage'
import vercelConfig from '../vercel.json'

function createInMemoryIdbShim(initialJobs = []) {
  const stores = {
    catalog_cache: new Map(),
    outbox_queue: new Map(initialJobs.map((j) => [j.id, { ...j }])),
    print_jobs: new Map(),
  }

  const makeReq = (executor) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null }
    queueMicrotask(() => {
      try {
        req.result = executor()
        req.onsuccess?.({ target: req })
      } catch (err) {
        req.error = err
        req.onerror?.({ target: req })
      }
    })
    return req
  }

  const db = {
    objectStoreNames: {
      contains: (name) => Object.prototype.hasOwnProperty.call(stores, name),
    },
    createObjectStore: (name) => {
      if (!stores[name]) stores[name] = new Map()
      return { createIndex: () => {} }
    },
    transaction: (storeName) => {
      const map = stores[storeName]
      const tx = {
        oncomplete: null,
        onerror: null,
        error: null,
        objectStore: () => ({
          getAll: () =>
            makeReq(() => Array.from(map.values()).map((v) => structuredClone(v))),
          get: (id) => makeReq(() => (map.has(id) ? structuredClone(map.get(id)) : undefined)),
          put: (val) => {
            const req = makeReq(() => {
              map.set(val.id, structuredClone(val))
              return val.id
            })
            queueMicrotask(() => tx.oncomplete?.())
            return req
          },
          delete: (id) => {
            const req = makeReq(() => {
              map.delete(id)
              return undefined
            })
            queueMicrotask(() => tx.oncomplete?.())
            return req
          },
        }),
      }
      return tx
    },
    close: vi.fn(),
  }

  return {
    stores,
    indexedDB: {
      open: vi.fn(() => {
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null }
        queueMicrotask(() => {
          req.onsuccess?.({ target: req })
        })
        return req
      }),
    },
  }
}

function SocketHarness({ subscribe, handlers = {} }) {
  useSocketEvents(handlers, { subscribe })
  return null
}

describe('Track D — Contracts, Offline Sync, SW, Socket.IO, Null Safety & Vercel CSP', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    resetLastKdsSeq()
    mockSocketState.reset()
    useAuthStore.getState().clearLocalAuth()
    usePosStore.setState({
      cart: [],
      selectedTable: null,
      activeInvoice: null,
      customer: null,
      orderType: 'MANG_DI',
      tenKhachVangLai: '',
    })
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
    vi.restoreAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  describe('1. syncEngine — Tenant isolation, offlineSyncProof & headers', () => {
    it('throws MISSING_TENANT_CONTEXT when tenantId is missing (no DEFAULT fallback)', () => {
      expect(() =>
        buildOfflineOrderJob({
          type: 'ORDER_CREATE',
          payload: { danhSachMon: [] },
          cart: [{ maMon: 'CF01', tenMon: 'Cafe', kichThuoc: 'M', donGia: 25000, soLuong: 1 }],
        })
      ).toThrow('MISSING_TENANT_CONTEXT')

      expect(() =>
        buildOfflineOrderJob({
          type: 'ORDER_CREATE',
          payload: { danhSachMon: [] },
          cart: [],
          tenantId: '   ',
        })
      ).toThrow('MISSING_TENANT_CONTEXT')
    })

    it('stores offlineSyncProof, branchId, deviceId, apiBaseUrl on job and does not leak offlineSyncProof to LAN hub', async () => {
      useAuthStore.getState().setAuth(
        'jwt-d1',
        {
          maNV: 'NV01',
          tenNV: 'Cashier',
          vaiTro: 4,
          tenantId: 'TN_D1',
          branchId: 'TN_D1_CN2',
        },
        'proof-secret-xyz'
      )

      const fetchMock = vi.fn(async () => ({
        ok: true,
        json: async () => ({ ok: true }),
      }))
      vi.stubGlobal('fetch', fetchMock)
      vi.spyOn(offlineDb, 'enqueueOutboxJob').mockResolvedValue(undefined)

      const job = await saveOfflineOrder({
        type: 'ORDER_CREATE',
        payload: { danhSachMon: [{ maMon: 'CF01', kichThuoc: 'M', soLuong: 1 }] },
        cart: [{ maMon: 'CF01', tenMon: 'Cafe', kichThuoc: 'M', donGia: 25000, soLuong: 1 }],
        tenantId: 'TN_D1',
      })

      expect(job.tenantId).toBe('TN_D1')
      expect(job.offlineSyncProof).toBe('proof-secret-xyz')
      expect(job.branchId).toBe('TN_D1_CN2')
      expect(job.deviceId).toMatch(/^[A-Z0-9]{4}$/)
      expect(job.apiBaseUrl).toBeTruthy()

      const lanCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/lan/orders'))
      expect(lanCall).toBeTruthy()
      expect(lanCall[1].body).not.toContain('proof-secret-xyz')
      expect(lanCall[1].body).not.toContain('offlineSyncProof')
    })

    it('flushOutboxQueue fails closed without tenantId and sends X-Offline-Proof and X-Branch-Id', async () => {
      await expect(flushOutboxQueue({ tenantId: '' })).rejects.toThrow('MISSING_TENANT_CONTEXT')

      useAuthStore.getState().setAuth(
        'jwt-d2',
        {
          maNV: 'NV01',
          tenNV: 'Cashier',
          vaiTro: 4,
          tenantId: 'TN_D2',
          branchId: 'TN_D2_B1',
        },
        'sync-proof-header-val'
      )

      const fakeJob = {
        id: 'JOB_1',
        tenantId: 'TN_D2',
        branchId: 'TN_D2_B1',
        deviceId: 'ABCD',
        offlineSyncProof: 'sync-proof-header-val',
        idempotencyKey: 'idem-key-1234',
        endpoint: '/order',
        payload: { offlineClientId: 'OFF-1', danhSachMon: [] },
        status: 'PENDING',
      }
      vi.spyOn(offlineDb, 'getAllOutboxJobs').mockResolvedValue([fakeJob])
      vi.spyOn(offlineDb, 'updateOutboxJob').mockResolvedValue(fakeJob)
      vi.spyOn(offlineDb, 'deleteOutboxJob').mockResolvedValue(undefined)
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, headers: new Headers(), json: async () => ({ serverNowMs: Date.now() }) })))
      const postSpy = vi.spyOn(axiosClient, 'post').mockResolvedValue({ ok: true })

      const res = await flushOutboxQueue({ tenantId: 'TN_D2' })
      expect(res.synced).toBe(1)
      expect(postSpy).toHaveBeenCalledWith(
        '/order',
        fakeJob.payload,
        expect.objectContaining({
          headers: expect.objectContaining({
            'Idempotency-Key': 'idem-key-1234',
            'X-Offline-Sync': '1',
            'X-Offline-Proof': 'sync-proof-header-val',
            'X-Branch-Id': 'TN_D2_B1',
          }),
        })
      )
    })
  })

  describe('2. sw.js — Background Sync direct replay with IDB shim & fetch mock', () => {
    it('sends X-Offline-Proof, X-Device-Id, X-Branch-Id, resolves apiBaseUrl, deletes on 200/201, marks FAILED on 400/422/403 non-token, throws on 401/503/HTML', async () => {
      const jobs = [
        {
          id: 'J_OK',
          endpoint: '/order',
          apiBaseUrl: 'https://api.example.com/api',
          idempotencyKey: 'KEY_OK_1234',
          offlineSyncProof: 'proof-abc',
          deviceId: 'DEV1',
          branchId: 'BR_SW_1',
          payload: { a: 1 },
          status: 'PENDING',
          createdAt: '2026-12-06T00:00:01Z',
        },
        {
          id: 'J_400',
          endpoint: '/order',
          apiBaseUrl: 'https://api.example.com/api',
          idempotencyKey: 'KEY_400_1234',
          offlineSyncProof: 'proof-abc',
          deviceId: 'DEV1',
          branchId: 'BR_SW_1',
          payload: { a: 2 },
          status: 'PENDING',
          createdAt: '2026-12-06T00:00:02Z',
        },
        {
          id: 'J_422',
          endpoint: '/order',
          apiBaseUrl: 'https://api.example.com/api',
          idempotencyKey: 'KEY_422_1234',
          offlineSyncProof: 'proof-abc',
          deviceId: 'DEV1',
          branchId: 'BR_SW_1',
          payload: { a: 3 },
          status: 'PENDING',
          createdAt: '2026-12-06T00:00:03Z',
        },
        {
          id: 'J_403_NON_TOKEN',
          endpoint: '/order',
          apiBaseUrl: 'https://api.example.com/api',
          idempotencyKey: 'KEY_403_1234',
          offlineSyncProof: 'proof-abc',
          deviceId: 'DEV1',
          branchId: 'BR_SW_1',
          payload: { a: 4 },
          status: 'PENDING',
          createdAt: '2026-12-06T00:00:04Z',
        },
      ]

      const idb = createInMemoryIdbShim(jobs)
      vi.stubGlobal('indexedDB', idb.indexedDB)
      vi.stubGlobal('self', {
        __WB_MANIFEST: [],
        addEventListener: vi.fn(),
        skipWaiting: vi.fn(),
        location: { origin: 'https://pos.example.com' },
        clients: { matchAll: vi.fn().mockResolvedValue([]) },
      })

      const fetchCalls = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url, init) => {
          fetchCalls.push({ url, init })
          const key = init.headers['Idempotency-Key']
          if (key === 'KEY_OK_1234') {
            return { ok: true, status: 201, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}) }
          }
          if (key === 'KEY_400_1234') {
            return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ message: 'Bad payload' }) }
          }
          if (key === 'KEY_422_1234') {
            return { ok: false, status: 422, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ message: 'Idempotency reused' }) }
          }
          return { ok: false, status: 403, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ message: 'Insufficient permission' }) }
        })
      )

      const { handlePosOutboxBackgroundSync } = await import('../src/sw.js')
      const res = await handlePosOutboxBackgroundSync('pos-outbox-sync')

      expect(res).toEqual({ mode: 'SW_DIRECT_SYNC', synced: 1 })
      expect(fetchCalls[0].url).toBe('https://api.example.com/api/order')
      expect(fetchCalls[0].init.headers['X-Offline-Proof']).toBe('proof-abc')
      expect(fetchCalls[0].init.headers['X-Offline-Sync-Proof']).toBeUndefined()
      expect(fetchCalls[0].init.headers['X-Device-Id']).toBe('DEV1')
      expect(fetchCalls[0].init.headers['X-Branch-Id']).toBe('BR_SW_1')

      expect(idb.stores.outbox_queue.has('J_OK')).toBe(false)
      expect(idb.stores.outbox_queue.get('J_400')?.status).toBe('FAILED')
      expect(idb.stores.outbox_queue.get('J_422')?.status).toBe('FAILED')
      expect(idb.stores.outbox_queue.get('J_403_NON_TOKEN')?.status).toBe('FAILED')

      // Retryable 401
      const idb401 = createInMemoryIdbShim([{ ...jobs[0], id: 'J_401' }])
      vi.stubGlobal('indexedDB', idb401.indexedDB)
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ message: 'Token expired' }) })))
      await expect(handlePosOutboxBackgroundSync('pos-outbox-sync')).rejects.toThrow(/401/)
      expect(idb401.stores.outbox_queue.get('J_401')?.status).toBe('PENDING')

      // Retryable 503
      const idb503 = createInMemoryIdbShim([{ ...jobs[0], id: 'J_503' }])
      vi.stubGlobal('indexedDB', idb503.indexedDB)
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ message: 'Unavailable' }) })))
      await expect(handlePosOutboxBackgroundSync('pos-outbox-sync')).rejects.toThrow(/503/)
      expect(idb503.stores.outbox_queue.get('J_503')?.status).toBe('PENDING')

      // Reject text/html response instead of deleting job
      const idbHtml = createInMemoryIdbShim([{ ...jobs[0], id: 'J_HTML', apiBaseUrl: '' }])
      vi.stubGlobal('indexedDB', idbHtml.indexedDB)
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }) })))
      await expect(handlePosOutboxBackgroundSync('pos-outbox-sync')).rejects.toThrow(/HTML/i)
      expect(idbHtml.stores.outbox_queue.has('J_HTML')).toBe(true)
    })
  })

  describe('3. socketClient & useSocketEvents', () => {
    it('disconnects even when socket.connected === false and resets lastKdsSeq on pos:auth-cleared', () => {
      const sock = getSocket()
      sock.connected = false
      updateLastKdsSeq(77)
      expect(getLastKdsSeq()).toBe(77)

      window.dispatchEvent(new CustomEvent('pos:auth-cleared'))

      expect(mockSocketState.disconnect).toHaveBeenCalled()
      expect(getLastKdsSeq()).toBe(0)

      disconnectSocket()
      expect(mockSocketState.disconnect).toHaveBeenCalledTimes(2)

      // emitRoomSubscribe skips if no branchId
      useAuthStore.setState({ user: null })
      expect(emitRoomSubscribe({})).toBe(false)
      expect(mockSocketState.emit).not.toHaveBeenCalled()
    })

    it('waits for auth token before connecting, and stops reconnect & calls logout() on SUSPENDED/LOCKED/STAFF_DISABLED/REVOKED', async () => {
      useAuthStore.setState({ token: null, user: null, authBootstrapped: false })
      render(<SocketHarness subscribe={{ branchId: 'BR_1', role: 'POS' }} />)
      expect(mockSocketState.connect).not.toHaveBeenCalled()

      await act(async () => {
        useAuthStore.getState().setAuth('tok-ready', {
          maNV: 'NV1',
          vaiTro: 4,
          tenantId: 'T1',
          branchId: 'BR_1',
        })
      })
      expect(mockSocketState.connect).toHaveBeenCalledTimes(1)

      for (const fatalMsg of ['TENANT_SUSPENDED', 'ACCOUNT_LOCKED', 'STAFF_DISABLED', 'TOKEN_REVOKED']) {
        useAuthStore.getState().setAuth('tok-ready', {
          maNV: 'NV1',
          vaiTro: 4,
          tenantId: 'T1',
          branchId: 'BR_1',
        })
        const logoutSpy = vi.spyOn(useAuthStore.getState(), 'logout').mockImplementation(() => {})
        mockSocketState.disconnect.mockClear()

        await act(async () => {
          mockSocketState.trigger('connect_error', { message: fatalMsg })
          await Promise.resolve()
        })

        expect(mockSocketState.disconnect).toHaveBeenCalled()
        expect(logoutSpy).toHaveBeenCalled()
        logoutSpy.mockRestore()
      }
    })
  })

  describe('4. Services, Onboarding, PrintBridgeModal, Null-safety, WaiterPage & SaasPortal', () => {
    it('saasService.createBillingOrder forwards branchCount for CHAIN and SaasPortal renders all 13 features', async () => {
      const postSpy = vi.spyOn(axiosClient, 'post').mockResolvedValue({ order: {} })
      await saasService.createBillingOrder({ goiCuoc: 'CHAIN', soThang: 12, branchCount: 5 })
      expect(postSpy).toHaveBeenCalledWith(
        '/saas/billing/create-order',
        expect.objectContaining({ goiCuoc: 'CHAIN', soThang: 12, branchCount: 5 })
      )

      useAuthStore.getState().setAuth('tok-saas', {
        maNV: 'QL1',
        vaiTro: 1,
        tenantId: 'TN_SAAS',
        branchId: 'TN_SAAS_MAIN',
        goiCuoc: 'PRO',
        featureFlags: {
          offline_pwa: true,
          ai_menu_importer: true,
          receipt_watermark: false,
          inventory_bom: true,
          vietqr_webhook: true,
          audit_logs: true,
          qr_order: true,
          crm_tiers: true,
          aggregator_hub: true,
          horizontal_fnb: true,
          ai_forecast_upsell: true,
          einvoice: true,
          multi_branch: false,
        },
      })
      vi.spyOn(saasService, 'getMyTenant').mockResolvedValue({
        tenant: {
          tenantId: 'TN_SAAS',
          tenQuan: 'Saas Cafe',
          maTienTo: 'SC',
          goiCuoc: 'PRO',
          featureFlags: useAuthStore.getState().user.featureFlags,
          subscription: { laDungThu: false, hetHan: false },
        },
        usage: { soDonThangNay: 10 },
        checklist: [],
        billingHistory: [],
      })

      render(
        <MemoryRouter>
          <SaasPortal />
        </MemoryRouter>
      )

      expect(await screen.findByText(/CRM Loyalty & Hạng thành viên/i)).toBeTruthy()
      expect(screen.getByText(/Aggregator Hub \(Grab\/Shopee\/Be\)/i)).toBeTruthy()
      expect(screen.getByText(/Hóa đơn điện tử \(MTT\)/i)).toBeTruthy()
      expect(screen.getByText(/AI Dự báo & Smart Upsell/i)).toBeTruthy()
      expect(screen.getByText(/Bida \/ Boardgame \(Tính giờ\)/i)).toBeTruthy()
      expect(screen.getByText(/Hóa đơn K80 sạch \(Không Watermark\)/i)).toBeTruthy()
    })

    it('OnboardingPage passes offlineSyncProof to setAuth', async () => {
      vi.spyOn(saasService, 'getTemplates').mockResolvedValue({
        templates: [{ id: 'CAFE_TAKEAWAY', name: 'Cafe Takeaway', description: 'Desc', productCount: 5, sampleProducts: ['Cafe'] }],
      })
      vi.spyOn(saasService, 'registerTenant').mockResolvedValue({
        token: 'onboard-jwt',
        user: { maNV: 'OWNER1', tenQuan: 'Quan Moi', vaiTro: 1, tenantId: 'TN_NEW', branchId: 'TN_NEW_MAIN' },
        offlineSyncProof: 'onboard-sync-proof-999',
        seededSummary: { moHinh: 'CAFE_TAKEAWAY', soMon: 5, soNguyenLieu: 3, soTopping: 2, soBan: 8 },
        demoAccounts: [],
      })
      const setAuthSpy = vi.spyOn(useAuthStore.getState(), 'setAuth')

      render(
        <MemoryRouter>
          <OnboardingPage />
        </MemoryRouter>
      )

      fireEvent.change(screen.getByPlaceholderText(/VD: Mộc Coffee/i), { target: { value: 'Quan Moi' } })
      fireEvent.click(screen.getByRole('button', { name: /Tiếp tục/i }))
      fireEvent.change(screen.getByPlaceholderText(/VD: Nguyễn Minh Anh/i), { target: { value: 'Minh Anh' } })
      fireEvent.change(screen.getByPlaceholderText(/VD: chuquan/i), { target: { value: 'minhanh' } })
      fireEvent.change(screen.getByPlaceholderText(/Nhập mật khẩu/i), { target: { value: 'secret123' } })
      fireEvent.click(screen.getByRole('button', { name: /Bắt đầu dùng thử/i }))

      await waitFor(() =>
        expect(setAuthSpy).toHaveBeenCalledWith(
          'onboard-jwt',
          expect.objectContaining({ tenantId: 'TN_NEW' }),
          'onboard-sync-proof-999'
        )
      )
    })

    it('PrintBridgeModal never passes DEFAULT when user.tenantId is missing', async () => {
      const idb = createInMemoryIdbShim([])
      idb.stores.print_jobs.set('PJ_DEFAULT', {
        id: 'PJ_DEFAULT',
        tenantId: 'DEFAULT',
        kind: 'RECEIPT',
        label: 'Should Not Leak DEFAULT',
        status: 'FAILED',
        attempts: 1,
        createdAt: '2026-12-06T00:00:00Z',
      })
      vi.stubGlobal('indexedDB', idb.indexedDB)
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))

      render(<PrintBridgeModal isOpen onClose={() => {}} user={{ maNV: 'NV1' }} />)

      await waitFor(() => {
        expect(screen.getByText(/Local Print Bridge — In Không Hộp Thoại/i)).toBeTruthy()
      })
      expect(screen.queryByText(/Should Not Leak DEFAULT/i)).toBeNull()
    })

    it('khoService, nhanSuService, Dashboard and QrOrderPage handle null/non-array API fields safely', async () => {
      vi.spyOn(axiosClient, 'get').mockImplementation(async (url) => {
        if (url === '/kho/nguyenlieu') return null
        if (url === '/nhansu/phancacuatoi') return { danhSachPhanCa: null }
        return null
      })

      expect(await khoService.getAllNguyenLieu()).toEqual([])
      expect(await nhanSuService.phanCaCuaToi('2026-12-06')).toEqual([])

      vi.spyOn(baoCaoService, 'dashboard').mockResolvedValue({
        tongSoDon: null,
        tongDoanhThu: null,
        bieuDoDoanhThu: null,
        doanhThuTheoPhuongThuc: null,
        topMonBanChay: null,
      })
      vi.spyOn(baoCaoService, 'menuEngineering').mockResolvedValue(null)
      useAuthStore.getState().setAuth('tok-dash', {
        maNV: 'QL1',
        vaiTro: 1,
        tenantId: 'T1',
        branchId: 'B1',
        featureFlags: { inventory_bom: true },
      })

      render(
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>
      )
      expect(await screen.findByText(/Báo Cáo Kinh Doanh/i)).toBeTruthy()
      cleanup()

      vi.spyOn(ecosystemService, 'getPublicQrMenu').mockResolvedValue({
        tenant: null,
        table: null,
        antiSpamPolicy: null,
        upsells: null,
        toppings: null,
        menu: null,
      })

      render(
        <MemoryRouter initialEntries={['/m/shop/tok']}>
          <Routes>
            <Route path="/m/:tenantSlug/:tableToken" element={<QrOrderPage />} />
          </Routes>
        </MemoryRouter>
      )
      expect(await screen.findByText(/QR Order Tại Bàn/i)).toBeTruthy()
    })

    it('WaiterPage handles expo:order_all_ready socket event', async () => {
      useAuthStore.getState().setAuth('tok-waiter', {
        maNV: 'PV1',
        tenNV: 'Phuc Vu',
        vaiTro: 3,
        tenantId: 'TN_W',
        branchId: 'TN_W_MAIN',
      })
      const getChoPhucVuSpy = vi.spyOn(orderService, 'getChoPhucVu').mockResolvedValue([])

      render(
        <MemoryRouter>
          <WaiterPage />
        </MemoryRouter>
      )

      await waitFor(() => expect(getChoPhucVuSpy).toHaveBeenCalledTimes(1))
      await act(async () => {
        mockSocketState.trigger('expo:order_all_ready', { maHoaDon: 'HD99', tenBan: 'Bàn 9' })
      })
      await waitFor(() => expect(getChoPhucVuSpy).toHaveBeenCalledTimes(2))
    })
  })

  describe('5. PosPage / TableMap / PaidOrdersRefundModal contracts (409, 403 PIN, DEST_TABLE_CLEANING)', () => {
    it('TableMap handles 409 DEST_TABLE_CLEANING via ConfirmPinModal forceClean:true and 409 ORDER_CONCURRENT_MODIFIED in merge', async () => {
      const chuyenSpy = vi
        .spyOn(banService, 'chuyenBan')
        .mockRejectedValueOnce({
          response: { status: 409, data: { maLoi: 'DEST_TABLE_CLEANING', message: 'Bàn đích đang chờ dọn' } },
        })
        .mockResolvedValueOnce({ message: 'Chuyển bàn thành công!' })

      const tables = [
        { maBan: 'B1', tenBan: 'Bàn 1', khuVuc: 'T1', trangThai: 2 },
        { maBan: 'B2', tenBan: 'Bàn 2', khuVuc: 'T1', trangThai: 3 },
      ]

      render(
        <TableMap
          tables={tables}
          selectedTable={tables[0]}
          onSelectTable={vi.fn()}
          onRefresh={vi.fn()}
          userRole={1}
        />
      )

      fireEvent.click(screen.getByRole('button', { name: /Chuyển bàn/i }))
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận chuyển/i }))

      expect(await screen.findByRole('heading', { name: /Bàn đích đang chờ dọn/i })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /^Xác nhận chuyển ngay$/i }))

      await waitFor(() =>
        expect(chuyenSpy).toHaveBeenCalledWith({
          fromMaBan: 'B1',
          toMaBan: 'B2',
          forceClean: true,
        })
      )

      cleanup()
      // Test 409 ORDER_CONCURRENT_MODIFIED in TableMap.handleMergeTable
      const servingTables = [
        { maBan: 'B1', tenBan: 'Bàn 1', khuVuc: 'T1', trangThai: 2, maHoaDonMo: 'HD1' },
        { maBan: 'B2', tenBan: 'Bàn 2', khuVuc: 'T1', trangThai: 2, maHoaDonMo: 'HD2' },
      ]
      vi.spyOn(orderService, 'getById').mockResolvedValue({ maHoaDon: 'HD2', version: 5 })
      const concurrentErr = {
        response: {
          status: 409,
          data: {
            maLoi: 'ORDER_CONCURRENT_MODIFIED',
            message: 'Bàn 2 vừa thay đổi món',
            hoaDonMoiNhat: { maHoaDon: 'HD2', version: 6, trangThaiTT: 0 },
          },
        },
      }
      vi.spyOn(banService, 'gopBan').mockRejectedValueOnce(concurrentErr)
      const onConcurrentModified = vi.fn()

      render(
        <TableMap
          tables={servingTables}
          selectedTable={servingTables[0]}
          onSelectTable={vi.fn()}
          onRefresh={vi.fn()}
          userRole={1}
          onConcurrentModified={onConcurrentModified}
        />
      )

      fireEvent.click(screen.getByRole('button', { name: /Gộp bàn/i }))
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận gộp bàn/i }))

      await waitFor(() => {
        expect(onConcurrentModified).toHaveBeenCalledWith(concurrentErr, 'Bàn 2')
      })
    })

    it('PaidOrdersRefundModal requires PIN for swap when daInTamTinh is true or item is DaPhucVu', async () => {
      const orderSummary = {
        maHoaDon: 'HD_PREBILL',
        tenBan: 'Bàn 5',
        thoiGianThanhToan: '2026-12-06T01:00:00Z',
        phuongThucTT: 'TIEN_MAT',
        tongLy: 1,
        tongTienThanhToan: 50000,
      }
      vi.spyOn(orderService, 'getLichSuHomNay').mockResolvedValue([orderSummary])
      vi.spyOn(orderService, 'getById').mockResolvedValue({
        ...orderSummary,
        daInTamTinh: true,
        danhSachMon: [
          { maCTHD: 501, maMon: 'M1', tenMon: 'Latte', kichThuoc: 'M', soLuong: 1, thanhTien: 50000, trangThaiPhaChe: 'DaPhucVu' },
        ],
      })
      vi.spyOn(authService, 'getStaffQuickList').mockResolvedValue([])
      vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([
        { maMon: 'M2', tenMon: 'Americano', nhomMon: 'Cafe', tamHet: false, sizes: [{ kichThuoc: 'M', giaBan: 45000 }] },
      ])
      vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
      const swapSpy = vi.spyOn(orderService, 'swapOrderItem').mockResolvedValue({ message: 'OK' })

      render(<PaidOrdersRefundModal isOpen onClose={() => {}} isManager={false} onRefundSuccess={() => {}} />)

      fireEvent.click(await screen.findByRole('button', { name: /Đổi món/i }))
      const pinInput = await screen.findByPlaceholderText(/PIN Quản lý/i)
      fireEvent.change(pinInput, { target: { value: '1234' } })
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận đổi món/i }))

      await waitFor(() =>
        expect(swapSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            maCTHD: 501,
            forceWasteIfInProgress: true,
            managerPin: '1234',
          })
        )
      )
    })

    it('PosPage handles 409 ORDER_CONCURRENT_MODIFIED & 403 PREBILL_DISCOUNT_FORBIDDEN via ConfirmPinModal', async () => {
      useAuthStore.getState().setAuth('jwt-cashier', {
        maNV: 'NV_TN',
        tenNV: 'Thu Ngan',
        vaiTro: 4,
        tenantId: 'TN_POS',
        branchId: 'TN_POS_MAIN',
      })
      vi.spyOn(banService, 'getAll').mockResolvedValue([
        { maBan: 'B1', tenBan: 'Bàn 1', khuVuc: 'T1', trangThai: 2 },
      ])
      vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([])
      vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
      vi.spyOn(caService, 'getCaHienTai').mockResolvedValue({ maCaThuNgan: 'CA_1', trangThaiCa: 1 })
      vi.spyOn(orderService, 'getDangMo').mockResolvedValue([])
      vi.spyOn(orderService, 'getLuuTam').mockResolvedValue([])
      vi.spyOn(saasService, 'getBankSettings').mockResolvedValue(null)
      vi.spyOn(khuyenMaiService, 'getDangChay').mockResolvedValue({ happyHours: [], codes: [] })
      vi.spyOn(khachHangService, 'getCache').mockResolvedValue({ khachHang: [] })
      vi.spyOn(ecosystemService, 'getQrOrders').mockResolvedValue([])
      vi.spyOn(ecosystemService, 'getAggregatorOrders').mockResolvedValue({ orders: [] })
      vi.spyOn(ecosystemService, 'getActiveTimeBilling').mockResolvedValue([])
      vi.spyOn(ecosystemService, 'getSmartUpsell').mockResolvedValue({ suggestions: [] })

      const initialInv = {
        maHoaDon: 'HD_POS_1',
        version: 3,
        trangThaiTT: 0,
        daInTamTinh: true,
        tongTamTinh: 50000,
        tongPhaiTra: 50000,
        conLaiCanThu: 50000,
        tongGiamGia: 0,
        daThanhToan: 0,
        danhSachMon: [{ maCTHD: 11, tenMon: 'Latte', kichThuoc: 'M', soLuong: 1, donGia: 50000, thanhTien: 50000, trangThaiPhaChe: 'ChoPhaChe' }],
        danhSachThanhToan: [],
      }

      const apUuDaiSpy = vi
        .spyOn(orderService, 'apUuDai')
        .mockRejectedValueOnce({
          response: {
            status: 403,
            data: { maLoi: 'CAN_PIN_QUAN_LY', code: 'PREBILL_DISCOUNT_FORBIDDEN', message: 'Pre-bill cần PIN' },
          },
        })
        .mockResolvedValueOnce({
          message: 'Đã áp ưu đãi!',
          hoaDon: { ...initialInv, version: 4, tienGiamKM: 10000, tongGiamGia: 10000, tongPhaiTra: 40000, conLaiCanThu: 40000 },
        })
        .mockRejectedValueOnce({
          response: {
            status: 409,
            data: {
              maLoi: 'ORDER_CONCURRENT_MODIFIED',
              message: 'Hóa đơn vừa được cập nhật từ máy khác!',
              hoaDonMoiNhat: { ...initialInv, version: 5, tienGiamKM: 0, tongGiamGia: 0, tongPhaiTra: 50000, conLaiCanThu: 50000 },
            },
          },
        })

      render(
        <MemoryRouter>
          <PosPage />
        </MemoryRouter>
      )

      await act(async () => {
        usePosStore.getState().setActiveInvoice(initialInv)
      })

      const promoInput = await screen.findByPlaceholderText(/Mã giảm giá/i, {}, { timeout: 3000 })
      fireEvent.change(promoInput, { target: { value: 'GIAM10K' } })
      fireEvent.click(screen.getByRole('button', { name: /Áp dụng/i }))

      await waitFor(() => expect(apUuDaiSpy).toHaveBeenCalledTimes(1), { timeout: 3000 })
      const pinField = await screen.findByPlaceholderText('••••', {}, { timeout: 3000 })
      const confirmPinBtn = screen.getByRole('button', { name: /^Xác nhận$/i })
      await waitFor(() => expect(confirmPinBtn.disabled).toBe(false), { timeout: 3000 })
      fireEvent.change(pinField, { target: { value: '9999' } })
      await waitFor(() => expect(pinField.value).toBe('9999'), { timeout: 3000 })
      fireEvent.click(confirmPinBtn)

      await waitFor(
        () =>
          expect(apUuDaiSpy).toHaveBeenNthCalledWith(
            2,
            'HD_POS_1',
            expect.objectContaining({
              maKhuyenMai: 'GIAM10K',
              expectedVersion: 3,
              managerPin: '9999',
            })
          ),
        { timeout: 3000 }
      )

      // Now trigger Gỡ ưu đãi -> mock 409 ORDER_CONCURRENT_MODIFIED -> updates activeInvoice to version 5 and shows concurrency banner
      const clearBtn = await screen.findByRole('button', { name: /Gỡ ưu đãi/i }, { timeout: 3000 })
      fireEvent.click(clearBtn)

      expect(await screen.findByText(/Hóa đơn vừa được cập nhật từ máy khác!/i, {}, { timeout: 3000 })).toBeTruthy()
      expect(usePosStore.getState().activeInvoice?.version).toBe(5)
    })

    it('PosPage handleSubmitOrder handles 403 COMP_DISCOUNT_FORBIDDEN via ConfirmPinModal & handleConfirmVoidItem resolves missing version via getById', async () => {
      useAuthStore.getState().setAuth('jwt-cashier-2', {
        maNV: 'NV_TN2',
        tenNV: 'Thu Ngan 2',
        vaiTro: 4,
        tenantId: 'TN_POS2',
        branchId: 'TN_POS2_MAIN',
      })
      vi.spyOn(banService, 'getAll').mockResolvedValue([])
      vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([])
      vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
      vi.spyOn(caService, 'getCaHienTai').mockResolvedValue({ maCaThuNgan: 'CA_2', trangThaiCa: 1 })
      vi.spyOn(orderService, 'getDangMo').mockResolvedValue([])
      vi.spyOn(orderService, 'getLuuTam').mockResolvedValue([])
      vi.spyOn(saasService, 'getBankSettings').mockResolvedValue(null)
      vi.spyOn(khuyenMaiService, 'getDangChay').mockResolvedValue({ happyHours: [], codes: [] })
      vi.spyOn(khachHangService, 'getCache').mockResolvedValue({ khachHang: [] })
      vi.spyOn(ecosystemService, 'getQrOrders').mockResolvedValue([])
      vi.spyOn(ecosystemService, 'getAggregatorOrders').mockResolvedValue({ orders: [] })
      vi.spyOn(ecosystemService, 'getActiveTimeBilling').mockResolvedValue([])
      vi.spyOn(ecosystemService, 'getSmartUpsell').mockResolvedValue({ suggestions: [] })

      const createSpy = vi
        .spyOn(orderService, 'create')
        .mockRejectedValueOnce({
          response: {
            status: 403,
            data: { maLoi: 'CAN_PIN_QUAN_LY', code: 'COMP_DISCOUNT_FORBIDDEN', message: 'Tặng món cần PIN' },
          },
        })
        .mockResolvedValueOnce({
          maHoaDon: 'HD_COMP_1',
          hoaDon: {
            maHoaDon: 'HD_COMP_1',
            trangThaiTT: 0,
            tongTamTinh: 0,
            tongPhaiTra: 0,
            conLaiCanThu: 0,
            danhSachMon: [{ maCTHD: 77, tenMon: 'Americano', kichThuoc: 'M', soLuong: 1, donGia: 35000, thanhTien: 0, trangThaiPhaChe: 'ChoPhaChe' }],
            danhSachThanhToan: [],
          },
        })

      render(
        <MemoryRouter>
          <PosPage />
        </MemoryRouter>
      )

      await act(async () => {
        usePosStore.getState().addToCart({
          maMon: 'M1',
          tenMon: 'Americano',
          kichThuoc: 'M',
          donGia: 35000,
          soLuong: 1,
          toppings: [],
        })
      })

      const submitOrderBtn = await screen.findByRole('button', { name: /Gửi đơn|Tạo order/i }, { timeout: 3000 })
      fireEvent.click(submitOrderBtn)

      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1), { timeout: 3000 })
      const pinField = await screen.findByPlaceholderText('••••', {}, { timeout: 3000 })
      const confirmPinBtn = screen.getByRole('button', { name: /^Xác nhận$/i })
      await waitFor(() => expect(confirmPinBtn.disabled).toBe(false), { timeout: 3000 })
      fireEvent.change(pinField, { target: { value: '5678' } })
      await waitFor(() => expect(pinField.value).toBe('5678'), { timeout: 3000 })
      fireEvent.click(confirmPinBtn)

      await waitFor(
        () =>
          expect(createSpy).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ managerPin: '5678' }),
            expect.any(String),
            expect.objectContaining({ silent: true })
          ),
        { timeout: 3000 }
      )

      // Active invoice was returned WITHOUT version -> voiding item must fetch getById first instead of inventing expectedVersion: 1
      const getByIdSpy = vi.spyOn(orderService, 'getById').mockResolvedValueOnce({
        maHoaDon: 'HD_COMP_1',
        version: 9,
        trangThaiTT: 0,
        danhSachMon: [{ maCTHD: 77, tenMon: 'Americano', kichThuoc: 'M', soLuong: 1, donGia: 35000, thanhTien: 0, trangThaiPhaChe: 'ChoPhaChe' }],
      })
      const huyMonSpy = vi.spyOn(orderService, 'huyMon').mockResolvedValueOnce({
        message: 'Đã hủy món',
        hoaDon: { maHoaDon: 'HD_COMP_1', version: 10, trangThaiTT: 0, danhSachMon: [], danhSachThanhToan: [] },
      })

      const voidBtn = await screen.findByTitle('Hủy món này')
      fireEvent.click(voidBtn)
      const reasonInput = await screen.findByPlaceholderText(/lý do cụ thể/i)
      fireEvent.change(reasonInput, { target: { value: 'Khách đổi ý không lấy' } })
      fireEvent.submit(reasonInput.closest('form'))

      await waitFor(() => expect(getByIdSpy).toHaveBeenCalledWith('HD_COMP_1'), { timeout: 3000 })
      await waitFor(
        () =>
          expect(huyMonSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              maCTHD: 77,
              expectedVersion: 9,
            })
          ),
        { timeout: 3000 }
      )
    })
  })

  describe('6. vercel.json strict CSP & cache headers', () => {
    it('enforces strict CSP without unsafe-inline in script-src, HSTS, no-cache for index.html & sw.js, SPA rewrites, and zero *.vercel.app', () => {
      const rawJson = JSON.stringify(vercelConfig)
      expect(rawJson).not.toContain('*.vercel.app')

      const globalHeaders = vercelConfig.headers?.[0]?.headers || []
      const csp = globalHeaders.find((h) => h.key === 'Content-Security-Policy')?.value || ''
      const hsts = globalHeaders.find((h) => h.key === 'Strict-Transport-Security')?.value || ''

      expect(csp).toContain("script-src 'self'")
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/)
      expect(csp).toContain("object-src 'none'")
      expect(csp).toContain("worker-src 'self'")
      expect(csp).toContain("img-src 'self' data: blob: https:")
      expect(csp).toContain('https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*')
      expect(hsts).toContain('max-age=')

      const indexRule = vercelConfig.headers?.find((r) => r.source === '/index.html')
      const swRule = vercelConfig.headers?.find((r) => r.source === '/sw.js')
      expect(indexRule?.headers?.some((h) => h.key === 'Cache-Control' && h.value.includes('no-cache'))).toBe(true)
      expect(swRule?.headers?.some((h) => h.key === 'Cache-Control' && h.value.includes('no-cache'))).toBe(true)

      expect(vercelConfig.rewrites).toEqual(
        expect.arrayContaining([expect.objectContaining({ source: '/(.*)', destination: '/index.html' })])
      )
    })
  })
})
