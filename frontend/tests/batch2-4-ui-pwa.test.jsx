// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('workbox-precaching', () => ({
  cleanupOutdatedCaches: vi.fn(),
  createHandlerBoundToURL: vi.fn(() => () => {}),
  precacheAndRoute: vi.fn(),
}))
vi.mock('workbox-routing', () => ({
  NavigationRoute: class {},
  registerRoute: vi.fn(),
}))
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import PosPage from '../src/pages/pos/PosPage'
import Cart from '../src/pages/pos/components/Cart'
import CfdPage from '../src/pages/pos/CfdPage'
import QrOrderPage from '../src/pages/public/QrOrderPage'
import { useAuthStore } from '../src/store/authStore'
import { usePosStore } from '../src/store/posStore'
import { banService } from '../src/services/banService'
import { sanPhamService } from '../src/services/sanPhamService'
import { orderService } from '../src/services/orderService'
import { caService } from '../src/services/caService'
import { saasService } from '../src/services/saasService'
import { khuyenMaiService } from '../src/services/khuyenMaiService'
import { khachHangService } from '../src/services/khachHangService'
import { ecosystemService } from '../src/services/ecosystemService'

// Helper tạo mock BroadcastChannel kiểm chứng đồng bộ PosPage -> CfdPage
function installMockBroadcastChannel() {
  const listeners = new Set()
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name
      this.onmessage = null
      listeners.add(this)
    }
    postMessage(data) {
      for (const peer of listeners) {
        if (peer !== this && peer.name === this.name && typeof peer.onmessage === 'function') {
          peer.onmessage({ data })
        }
      }
    }
    close() {
      listeners.delete(this)
    }
  }
  vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
  return MockBroadcastChannel
}

describe('Batch 2.4 — Frontend POS Race, QrOrderPage, Cart/CFD Totals & PWA Verification', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    useAuthStore.getState().setAuth('jwt-b24-test', {
      maNV: 'NV_B24',
      tenNV: 'Thu Ngân B24',
      vaiTro: 1,
      tenantId: 'TN_B24',
      branchId: 'TN_B24_MAIN',
    })
    usePosStore.setState({
      cart: [],
      selectedTable: null,
      activeInvoice: null,
      customer: null,
      orderType: 'MANG_DI',
      tenKhachVangLai: '',
    })
    vi.restoreAllMocks()
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('[FS-035 / FE-UI-001] PosPage handleSelectTable dùng requestSeqRef + AbortController triệt tiêu race condition khi chuyển bàn nhanh', async () => {
    vi.spyOn(banService, 'getAll').mockResolvedValue([
      { maBan: 'B1', tenBan: 'Bàn 1 Chậm', khuVuc: 'T1', trangThai: 2, qrYeuCauMoBan: true },
      { maBan: 'B2', tenBan: 'Bàn 2 Nhanh', khuVuc: 'T1', trangThai: 2, qrYeuCauMoBan: true },
    ])
    vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([])
    vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
    vi.spyOn(caService, 'getCaHienTai').mockResolvedValue({ maCaThuNgan: 'CA_B24', trangThaiCa: 1 })
    vi.spyOn(orderService, 'getDangMo').mockResolvedValue([])
    vi.spyOn(orderService, 'getLuuTam').mockResolvedValue([])
    vi.spyOn(saasService, 'getBankSettings').mockResolvedValue(null)
    vi.spyOn(khuyenMaiService, 'getDangChay').mockResolvedValue({ happyHours: [], codes: [] })
    vi.spyOn(khachHangService, 'getCache').mockResolvedValue({ khachHang: [] })
    vi.spyOn(ecosystemService, 'getQrOrders').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getAggregatorOrders').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getActiveTimeBilling').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getSmartUpsell').mockResolvedValue([])

    let resolveB1
    let capturedSignalB1
    const getByTableSpy = vi.spyOn(orderService, 'getByTable').mockImplementation((maBan, opts) => {
      if (maBan === 'B1') {
        capturedSignalB1 = opts?.signal
        return new Promise((resolve) => {
          resolveB1 = resolve
        })
      }
      return Promise.resolve({
        maHoaDon: 'HD_BAN_2',
        trangThaiTT: 0,
        tongTamTinh: 88000,
        tongPhaiTra: 88000,
        conLaiCanThu: 88000,
        ban: [{ maBan: 'B2', tenBan: 'Bàn 2 Nhanh' }],
        danhSachMon: [{ maCTHD: 'C2', tenMon: 'Matcha Bàn 2', kichThuoc: 'M', soLuong: 1, donGia: 88000, trangThaiPhaChe: 'ChoPhaChe' }],
        danhSachThanhToan: [],
      })
    })

    render(
      <MemoryRouter>
        <PosPage />
      </MemoryRouter>
    )

    const btnB1 = await screen.findByText('Bàn 1 Chậm')
    const btnB2 = await screen.findByText('Bàn 2 Nhanh')

    // Bấm chọn Bàn 1 (đang treo response) rồi bấm ngay Bàn 2 (trả về nhanh)
    fireEvent.click(btnB1)
    fireEvent.click(btnB2)

    await waitFor(() => {
      expect(screen.getByText(/HD_BAN_2/)).toBeTruthy()
    })

    // Signal của request Bàn 1 phải đã bị abort
    expect(capturedSignalB1?.aborted).toBe(true)
    expect(getByTableSpy).toHaveBeenCalledTimes(2)

    // Bây giờ giả lập response cũ của Bàn 1 mới trả về muộn -> tuyệt đối KHÔNG được ghi đè HD_BAN_2!
    await act(async () => {
      resolveB1({
        maHoaDon: 'HD_BAN_1_CU',
        trangThaiTT: 0,
        tongTamTinh: 35000,
        tongPhaiTra: 35000,
        conLaiCanThu: 35000,
        ban: [{ maBan: 'B1', tenBan: 'Bàn 1 Chậm' }],
        danhSachMon: [{ maCTHD: 'C1', tenMon: 'Cà phê Bàn 1', kichThuoc: 'M', soLuong: 1, donGia: 35000, trangThaiPhaChe: 'ChoPhaChe' }],
        danhSachThanhToan: [],
      })
    })

    expect(screen.getByText(/HD_BAN_2/)).toBeTruthy()
    expect(screen.queryByText(/HD_BAN_1_CU/)).toBeNull()
  })

  it('[FS-036 / FE-UI-002] QrOrderPage áp đúng soLuongMienPhi, chặn vượt chonToiDa, và giữ nguyên Idempotency-Key khi retry giỏ hàng', async () => {
    vi.spyOn(ecosystemService, 'getPublicQrMenu').mockResolvedValue({
      tenant: { tenantId: 'T1', tenQuan: 'Quán QR FE', slug: 'quan-qr', hasVietQr: false },
      table: { maBan: 'B1', tenBan: 'Bàn 01', khuVuc: 'T1', trangThai: 2, daMoBan: true },
      antiSpamPolicy: { canOrderImmediately: true, notice: 'OK' },
      toppings: [],
      upsells: [],
      menu: [
        {
          maMon: 'TS01',
          tenMon: 'Trà Sữa Đặc Biệt',
          nhomMon: 'Trà sữa',
          tamHet: false,
          sizes: [{ kichThuoc: 'M', giaBan: 50000, giaGoc: 50000 }],
          modifierGroups: [
            {
              id: 10,
              tenGroup: 'Topping Mod',
              loai: 'MULTI',
              batBuoc: true,
              chonToiThieu: 1,
              chonToiDa: 2,
              soLuongMienPhi: 1,
              options: [
                { id: 101, tenOption: 'Thạch Nhỏ', giaThem: 5000, toiDaSoLuong: 2, tamHet: false },
                { id: 102, tenOption: 'Trân Châu Đắt', giaThem: 12000, toiDaSoLuong: 2, tamHet: false },
                { id: 103, tenOption: 'Kem Phô Mai', giaThem: 15000, toiDaSoLuong: 2, tamHet: false },
              ],
            },
          ],
        },
      ],
    })

    const submitKeys = []
    const submitSpy = vi.spyOn(ecosystemService, 'submitPublicQrOrder').mockImplementation(async (_slug, _tok, _body, idemKey) => {
      submitKeys.push(idemKey)
      if (submitKeys.length === 1) {
        throw new Error('Network timeout')
      }
      return {
        message: 'OK',
        order: {
          maDonQr: 'QRFE0001',
          tongTienTamTinh: 62000,
          batBuocThanhToanTruoc: false,
        },
      }
    })

    render(
      <MemoryRouter initialEntries={['/m/quan-qr/tok-01']}>
        <Routes>
          <Route path="/m/:tenantSlug/:tableToken" element={<QrOrderPage />} />
        </Routes>
      </MemoryRouter>
    )

    const prodBtn = await screen.findByText('Trà Sữa Đặc Biệt')
    fireEvent.click(prodBtn)

    // Chọn option 5k và 12k (đạt chonToiDa = 2) -> thử bấm option thứ 3 (15k) phải bị chặn!
    fireEvent.click(await screen.findByText(/Thạch Nhỏ/))
    fireEvent.click(screen.getByText(/Trân Châu Đắt/))
    fireEvent.click(screen.getByText(/Kem Phô Mai/))

    // Bấm "Thêm vào giỏ" -> tổng phải là 50,000 + (0 miễn phí 5k + 12,000) = 62,000đ (KHÔNG phải 67k hay 82k)
    fireEvent.click(screen.getByText('Thêm vào giỏ'))
    const cartBarBtn = await screen.findByText(/Xem giỏ \(1 món\)/)
    expect(cartBarBtn.closest('button').textContent).toMatch(/62[.,]000/)

    // Mở modal checkout và bấm Gửi đơn 2 lần (lần 1 lỗi mạng, lần 2 thành công) -> phải dùng CÙNG 1 Idempotency-Key!
    fireEvent.click(cartBarBtn)
    const submitBtn = await screen.findByText(/Gửi đơn tới Quầy Thu ngân/)
    fireEvent.click(submitBtn)
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1))

    fireEvent.click(submitBtn)
    await waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(2))

    expect(submitKeys[0]).toBeTruthy()
    expect(submitKeys[0].length).toBeGreaterThanOrEqual(8)
    expect(submitKeys[1]).toBe(submitKeys[0])
  })

  it('[FS-037 / FE-UI-003] Cart & CfdPage tính và hiển thị đầy đủ VAT, phí phục vụ và phí đóng gói khớp backend tinhTongKeToanHoaDon', async () => {
    installMockBroadcastChannel()

    const cartItems = [
      {
        cartKey: 'CF_M',
        maMon: 'CF01',
        tenMon: 'Cà phê sữa đá',
        kichThuoc: 'M',
        donGia: 50000,
        giaModifiers: 0,
        soLuong: 1,
        isTakeaway: true,
        toppings: [],
        modifiers: [],
      },
    ]
    const feeConfig = {
      phiPhucVuPhanTram: 5, // 5% trên 50,000 = 2,500đ (khi TAI_QUAN)
      phiDongGoiMoiLy: 2000, // 1 ly takeaway * 2,000 = 2,000đ
      cachTinhThue: 'EXCLUDED', // +8% trên (50,000 + 2,500 + 2,000) = round(54,500 * 0.08) = 4,360đ
      thueVATPhanTram: 8,
    }
    // Tổng chuẩn: 54,500 + 4,360 = 58,860đ

    render(
      <Cart
        selectedTable={{ maBan: 'B1', tenBan: 'Bàn 1' }}
        orderType="TAI_QUAN"
        cart={cartItems}
        activeInvoice={null}
        feeConfig={feeConfig}
        onUpdateQty={vi.fn()}
        onUpdateNote={vi.fn()}
        onRemoveItem={vi.fn()}
        onClearCart={vi.fn()}
        onSubmitOrder={vi.fn()}
      />
    )

    const breakdown = screen.getByTestId('cart-fee-tax-breakdown')
    expect(breakdown.textContent).toMatch(/Phí phục vụ \(5%\)/)
    expect(breakdown.textContent).toMatch(/2[.,]500/)
    expect(breakdown.textContent).toMatch(/Phí đóng gói/)
    expect(breakdown.textContent).toMatch(/2[.,]000/)
    expect(breakdown.textContent).toMatch(/Thuế VAT \(8% • \+VAT\)/)
    expect(breakdown.textContent).toMatch(/4[.,]360/)
    expect(screen.getByTestId('cart-final-total').textContent).toMatch(/58[.,]860/)

    // Render CfdPage và bắn CFD_UPDATE qua BroadcastChannel khớp dữ liệu giỏ hàng
    render(<CfdPage />)
    await act(async () => {
      const ch = new window.BroadcastChannel('pos_cfd_channel')
      ch.postMessage({
        type: 'CFD_UPDATE',
        tableName: 'Bàn 1',
        orderType: 'TAI_QUAN',
        cart: cartItems,
        activeInvoice: null,
        feeConfig,
      })
      ch.close()
    })

    expect(screen.getByTestId('cfd-amount-due').textContent).toMatch(/58[.,]860/)
  })

  it('[FS-042 / FE-CORE-009] vite.config dùng injectManifest (không còn skipWaiting:true) & sw.js đăng ký sync listener pos-outbox-sync', async () => {
    const viteCfgMod = await import('../vite.config.js')
    const viteCfg = viteCfgMod.default || viteCfgMod
    const flatPlugins = (viteCfg.plugins || []).flat(Infinity).filter(Boolean)
    const pwaBuildPlugin = flatPlugins.find((p) => p.name === 'vite-plugin-pwa:build' || p.name === 'vite-plugin-pwa')
    expect(pwaBuildPlugin).toBeTruthy()
    const pwaCtxOptions = pwaBuildPlugin?.api?.ctx?.options || pwaBuildPlugin?.api?.options
    if (pwaCtxOptions) {
      expect(pwaCtxOptions.strategies).toBe('injectManifest')
      expect(pwaCtxOptions.registerType).toBe('prompt')
      expect(pwaCtxOptions.filename).toBe('sw.js')
      expect(pwaCtxOptions.workbox?.skipWaiting).not.toBe(true)
    }

    // Kiểm chứng thực thi hàm handlePosOutboxBackgroundSync & đăng ký sync/message listener thật trong src/sw.js
    const postMessage = vi.fn()
    const listeners = new Map()
    const skipWaiting = vi.fn()
    vi.stubGlobal('self', {
      __WB_MANIFEST: [],
      addEventListener: vi.fn((ev, cb) => listeners.set(ev, cb)),
      skipWaiting,
      location: { origin: 'http://localhost:5173' },
      clients: {
        matchAll: vi.fn().mockResolvedValue([{ postMessage }]),
      },
    })

    vi.resetModules()
    const swMod = await import('../src/sw.js')
    expect(listeners.has('sync')).toBe(true)
    expect(listeners.has('message')).toBe(true)

    listeners.get('message')({ data: { type: 'SKIP_WAITING' } })
    expect(skipWaiting).toHaveBeenCalledTimes(1)

    let waitUntilPromise = null
    listeners.get('sync')({
      tag: 'pos-outbox-sync',
      waitUntil: (p) => {
        waitUntilPromise = p
      },
    })
    const syncEventRes = await waitUntilPromise
    expect(syncEventRes).toEqual({ mode: 'CLIENT_NOTIFIED', clients: 1 })

    const syncRes = await swMod.handlePosOutboxBackgroundSync('pos-outbox-sync')
    expect(syncRes).toEqual({ mode: 'CLIENT_NOTIFIED', clients: 1 })
    expect(postMessage).toHaveBeenCalledWith({ type: 'TRIGGER_OUTBOX_SYNC', tag: 'pos-outbox-sync' })
  })
})
