// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

// Shared mock socket state so Socket.IO tests drive real connect / connect_error events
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

import toast from 'react-hot-toast'
import axiosClient from '../src/api/axiosClient'
import { useAuthStore } from '../src/store/authStore'
import { usePosStore } from '../src/store/posStore'
import { useSocketEvents } from '../src/socket/useSocketEvents'
import { getSocket, updateLastKdsSeq, resetLastKdsSeq } from '../src/socket/socketClient'
import EcosystemPosDrawer from '../src/pages/pos/components/EcosystemPosDrawer'
import PaidOrdersRefundModal from '../src/pages/pos/components/PaidOrdersRefundModal'
import PosPage from '../src/pages/pos/PosPage'
import Kho from '../src/pages/admin/Kho'
import HeSinhThai from '../src/pages/admin/HeSinhThai'
import ThucDon from '../src/pages/admin/ThucDon'
import NhanSu from '../src/pages/admin/NhanSu'
import CaLamViec from '../src/pages/admin/CaLamViec'
import BaristaPage from '../src/pages/barista/BaristaPage'
import SuperAdminPage from '../src/pages/SuperAdminPage'
import { authService } from '../src/services/authService'
import { ecosystemService } from '../src/services/ecosystemService'
import { orderService } from '../src/services/orderService'
import { sanPhamService } from '../src/services/sanPhamService'
import { khoService } from '../src/services/khoService'
import { banService } from '../src/services/banService'
import { caService } from '../src/services/caService'
import { saasService } from '../src/services/saasService'
import { khuyenMaiService } from '../src/services/khuyenMaiService'
import { khachHangService } from '../src/services/khachHangService'
import { nhanSuService } from '../src/services/nhanSuService'
import { platformService, platformAuth } from '../src/services/platformService'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

function SocketHarness({ subscribe, handlers = {} }) {
  useSocketEvents(handlers, { subscribe })
  return null
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Batch 3.6 — P1 Frontend Fixes (FS-095 .. FS-106)', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    resetLastKdsSeq()
    mockSocketState.reset()
    mockNavigate.mockReset()
    useAuthStore.getState().setAuth('jwt-b36-init', {
      maNV: 'NV_MANAGER',
      tenNV: 'Quản Lý Test',
      vaiTro: 1,
      tenantId: 'TN_B36',
      branchId: 'TN_B36_MAIN',
    })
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
    vi.useRealTimers()
  })

  it('[FS-095 / FS-096] Socket connect_error thử silent refresh trước khi logout và tự động room:subscribe với branchId + lastSeq động', async () => {
    const authExpiredEvents = []
    const onAuthExpired = () => authExpiredEvents.push(true)
    window.addEventListener('pos:auth-expired', onAuthExpired)

    updateLastKdsSeq(42)

    const { rerender } = render(
      <SocketHarness
        subscribe={{ branchId: 'BR_1', role: 'KDS', station: 'BAR_CHINH' }}
      />
    )

    mockSocketState.connected = true
    act(() => {
      mockSocketState.trigger('connect')
    })

    expect(mockSocketState.emit).toHaveBeenCalledWith('room:subscribe', {
      branchId: 'BR_1',
      role: 'KDS',
      station: 'BAR_CHINH',
      lastSeq: 42,
    })

    mockSocketState.emit.mockClear()
    rerender(
      <SocketHarness
        subscribe={{ branchId: 'BR_2', role: 'KDS', station: 'BAR_LANH' }}
      />
    )
    expect(mockSocketState.emit).toHaveBeenCalledWith('room:subscribe', {
      branchId: 'BR_2',
      role: 'KDS',
      station: 'BAR_LANH',
      lastSeq: 42,
    })

    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true })
    await act(async () => {
      mockSocketState.trigger('connect_error', { message: 'Token expired' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useAuthStore.getState().token).toBeNull()
    expect(authExpiredEvents.length).toBeGreaterThanOrEqual(1)
    window.removeEventListener('pos:auth-expired', onAuthExpired)
  })

  it('[FS-095] Socket connect_error tự reconnect bằng token mới khi silent refresh thành công', async () => {
    getSocket().connected = false
    const origXhr = window.XMLHttpRequest
    class MockSuccessXhr {
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return 'content-type: application/json\r\n'
      }
      send() {
        this.status = 200
        this.statusText = 'OK'
        this.readyState = 4
        this.responseText = JSON.stringify({
          token: 'jwt-refreshed-socket',
          user: { maNV: 'NV_MANAGER', vaiTro: 1, tenantId: 'TN_B36', branchId: 'TN_B36_MAIN' },
        })
        this.response = this.responseText
        queueMicrotask(() => {
          this.onreadystatechange?.()
          this.onload?.()
        })
      }
    }
    vi.stubGlobal('XMLHttpRequest', MockSuccessXhr)

    render(<SocketHarness subscribe={{ branchId: 'TN_B36_MAIN', role: 'POS' }} />)

    await act(async () => {
      mockSocketState.trigger('connect_error', { message: 'jwt expired' })
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(useAuthStore.getState().token).toBe('jwt-refreshed-socket')
    expect(mockSocketState.connect).toHaveBeenCalled()

    vi.stubGlobal('XMLHttpRequest', origXhr)
  })

  it('[FS-106] axiosClient không cho phép { silent: true } nuốt lỗi 403 TENANT_SUSPENDED trước hetPhienDangNhap()', async () => {
    vi.useFakeTimers()
    const expiredEvents = []
    const onExpired = () => expiredEvents.push(true)
    window.addEventListener('pos:auth-expired', onExpired)

    axiosClient.defaults.adapter = async () => {
      const err = new Error('Tenant suspended')
      err.response = {
        status: 403,
        data: { code: 'TENANT_SUSPENDED', message: 'Cửa hàng đã bị khóa' },
      }
      err.config = { url: '/orders/dang-mo', silent: true, headers: {} }
      throw err
    }

    await expect(axiosClient.get('/orders/dang-mo', { silent: true })).rejects.toBeTruthy()
    expect(useAuthStore.getState().token).toBeNull()
    expect(expiredEvents).toHaveLength(1)

    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    window.removeEventListener('pos:auth-expired', onExpired)
  })

  it('[FS-097 / FS-101] EcosystemPosDrawer chặn bấm đúp duyệt đơn QR & chặn timerRate âm', async () => {
    const dfd = deferred()
    vi.spyOn(ecosystemService, 'getQrOrders').mockResolvedValue([
      {
        maDonQr: 'QR_1',
        tenBan: 'Bàn 1',
        tongTienTamTinh: 45000,
        trangThai: 'PENDING_APPROVAL',
        danhSachMon: [{ tenMon: 'Bạc xỉu', kichThuoc: 'M', soLuong: 1, thanhTien: 45000 }],
      },
    ])
    vi.spyOn(ecosystemService, 'getAggregatorOrders').mockResolvedValue({ orders: [] })
    vi.spyOn(ecosystemService, 'getActiveTimeBilling').mockResolvedValue([])
    const approveSpy = vi.spyOn(ecosystemService, 'approveQrOrder').mockImplementation(() => dfd.promise)
    const startTimerSpy = vi.spyOn(ecosystemService, 'startTimeBilling').mockResolvedValue({})

    render(
      <EcosystemPosDrawer
        isOpen
        tables={[{ maBan: 'B1', tenBan: 'Bàn 1' }]}
        onClose={() => {}}
        onRefreshPos={() => {}}
        onCountsChange={() => {}}
      />
    )

    const approveBtn = await screen.findByRole('button', { name: /Duyệt đơn QR/i })
    fireEvent.click(approveBtn)
    fireEvent.click(approveBtn)
    expect(approveSpy).toHaveBeenCalledTimes(1)
    expect(approveBtn.disabled).toBe(true)

    await act(async () => {
      dfd.resolve({ maHoaDon: 'HD_QR_1' })
      await dfd.promise
    })

    fireEvent.click(screen.getByRole('button', { name: /Bấm Giờ/i }))
    const rateInput = screen.getByPlaceholderText(/VNĐ \/ giờ/i)
    expect(rateInput.getAttribute('min')).toBe('0')
    fireEvent.change(rateInput, { target: { value: '-10000' } })
    const timerBtn = screen.getByRole('button', { name: /Bấm giờ ngay/i })
    fireEvent.submit(timerBtn.closest('form'))
    expect(startTimerSpy).not.toHaveBeenCalled()
  })

  it('[FS-097 / FS-101] HeSinhThai chặn bấm đúp API & validate tỷ lệ/hạn mức âm', async () => {
    const dfd = deferred()
    vi.spyOn(banService, 'getAll').mockResolvedValue([])
    vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([])
    vi.spyOn(khoService, 'getAllNguyenLieu').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getBranches').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getConsolidatedReport').mockResolvedValue(null)
    vi.spyOn(ecosystemService, 'getRegionalPrices').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getTransfers').mockResolvedValue([])
    const toastErrSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})
    const createBranchSpy = vi.spyOn(ecosystemService, 'createBranch').mockImplementation(() => dfd.promise)

    render(<HeSinhThai />)
    const maCnInput = await screen.findByPlaceholderText(/Mã CN \(VD: CN02\)/i)
    const tenCnInput = screen.getByPlaceholderText(/Tên chi nhánh/i)
    const royaltyInput = screen.getByPlaceholderText(/% Phí nhượng quyền/i)

    expect(royaltyInput.getAttribute('min')).toBe('0')
    fireEvent.change(maCnInput, { target: { value: 'CN02' } })
    fireEvent.change(tenCnInput, { target: { value: 'Chi nhánh Quận 1' } })

    fireEvent.change(royaltyInput, { target: { value: '-5' } })
    const submitBtn = screen.getByRole('button', { name: /Khởi tạo Chi nhánh & Quầy POS/i })
    fireEvent.submit(submitBtn.closest('form'))
    expect(createBranchSpy).not.toHaveBeenCalled()
    expect(toastErrSpy).toHaveBeenCalled()

    fireEvent.change(royaltyInput, { target: { value: '5' } })
    fireEvent.click(submitBtn)
    fireEvent.click(submitBtn)
    expect(createBranchSpy).toHaveBeenCalledTimes(1)
    expect(submitBtn.disabled).toBe(true)

    await act(async () => {
      dfd.resolve({})
      await dfd.promise
    })
  })

  it('[FS-097 / FS-101] ThucDon chặn giá âm và chặn bấm đúp nút Lưu món', async () => {
    const dfd = deferred()
    vi.spyOn(sanPhamService, 'getQuanLy').mockResolvedValue([])
    vi.spyOn(khoService, 'getAllNguyenLieu').mockResolvedValue([])
    vi.spyOn(sanPhamService, 'getToppingQuanLy').mockResolvedValue([])
    const saveSpy = vi.spyOn(sanPhamService, 'create').mockImplementation(() => dfd.promise)
    const toastErrSpy = vi.spyOn(toast, 'error').mockImplementation(() => {})

    render(
      <MemoryRouter>
        <ThucDon />
      </MemoryRouter>
    )
    const maInputs = await screen.findAllByPlaceholderText(/Mã món/i)
    fireEvent.change(maInputs[0], { target: { value: 'CF01' } })
    fireEvent.change(screen.getByPlaceholderText(/Tên món/i), { target: { value: 'Espresso' } })

    const giaSInput = screen.getByPlaceholderText(/Giá Size S/i)
    expect(giaSInput.getAttribute('min')).toBe('0')
    fireEvent.change(giaSInput, { target: { value: '-1000' } })
    const submitBtn = screen.getByRole('button', { name: /\+ Thêm món/i })
    fireEvent.submit(submitBtn.closest('form'))
    expect(saveSpy).not.toHaveBeenCalled()
    expect(toastErrSpy).toHaveBeenCalled()

    fireEvent.change(giaSInput, { target: { value: '28000' } })
    fireEvent.click(submitBtn)
    fireEvent.click(submitBtn)
    expect(saveSpy).toHaveBeenCalledTimes(1)
    expect(submitBtn.disabled).toBe(true)

    await act(async () => {
      dfd.resolve({})
      await dfd.promise
    })
  })

  it('[FS-098] Kho ẩn tồn hệ thống với Barista và gửi chiTietDonVi khi nộp kiểm kê mù', async () => {
    useAuthStore.getState().setAuth('jwt-barista', {
      maNV: 'NV_BAR',
      tenNV: 'Pha Chế Kho',
      vaiTro: 2,
      tenantId: 'TN_B36',
      branchId: 'TN_B36_MAIN',
    })
    vi.spyOn(khoService, 'getAllNguyenLieu').mockResolvedValue([
      { maNL: 'NL1', tenNL: 'Sữa tươi', donViTinh: 'ml', tonKho: 2400, hanMuc: 500, giaVonDonVi: 22 },
    ])
    vi.spyOn(khoService, 'canhBao').mockResolvedValue([
      { maNL: 'NL1', tenNL: 'Sữa tươi', donViTinh: 'ml', tonKho: 2400, hanMuc: 500 },
    ])
    vi.spyOn(khoService, 'canDoi').mockResolvedValue([
      { maNL: 'NL1', tenNL: 'Sữa tươi', donViTinh: 'ml', tonKho: 2400, giaVonDonVi: 22 },
    ])
    vi.spyOn(khoService, 'getQuyDoi').mockResolvedValue([
      { id: 1, maNL: 'NL1', tenDonVi: 'Hộp', heSoQuyDoi: 1000 },
    ])
    vi.spyOn(khoService, 'getBanThanhPham').mockResolvedValue([])
    vi.spyOn(khoService, 'getLoTonKho').mockResolvedValue({
      lots: [{ id: 1, maNL: 'NL1', tenNL: 'Sữa tươi', soLuongConLai: 2400 }],
      expiringAlerts: [],
    })
    vi.spyOn(khoService, 'getPurchaseOrders').mockResolvedValue([])
    vi.spyOn(khoService, 'getNhaCungCap').mockResolvedValue([])
    vi.spyOn(axiosClient, 'get').mockResolvedValue({ danhSach: [] })
    vi.spyOn(khoService, 'startBlindStocktake').mockResolvedValue({
      sessionId: 'BLIND_01',
      items: [{ maNL: 'NL1', tenNL: 'Sữa tươi', donViTinh: 'ml' }],
      recountItems: null,
    })
    const submitBlindSpy = vi.spyOn(khoService, 'submitBlindStocktake').mockResolvedValue({
      message: 'OK',
      summary: { totalItems: 1 },
    })

    const { container } = render(<Kho />)

    const matches = await screen.findAllByText(/Sữa tươi/i)
    expect(matches.length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/Còn 2,400/i)).toBeNull()
    expect(screen.queryByText(/2\.400/)).toBeNull()
    expect(screen.queryByText(/Theo dõi Lô HSD & FEFO/i)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Kiểm kê nhanh 60s/i }))
    await screen.findByText(/Chế độ Kiểm Kho Mù 60s/i)

    const spinInputs = container.querySelectorAll('form input[type="number"]')
    fireEvent.change(spinInputs[1], { target: { value: '2' } })
    fireEvent.change(spinInputs[2], { target: { value: '300' } })

    const submitBtn = container.querySelector('form button[type="submit"]')
    fireEvent.click(submitBtn)

    await waitFor(() => expect(submitBlindSpy).toHaveBeenCalledTimes(1))
    expect(submitBlindSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'BLIND_01',
        danhSachNguyenLieu: [
          expect.objectContaining({
            maNL: 'NL1',
            chiTietDonVi: [
              expect.objectContaining({ tenDonVi: 'Hộp', soLuong: 2, heSoQuyDoi: 1000 }),
              expect.objectContaining({ tenDonVi: 'ml', soLuong: 300, heSoQuyDoi: 1 }),
            ],
          }),
        ],
      })
    )
  })

  it('[FS-099] PaidOrdersRefundModal hiển thị đúng tổng tiền các món được chọn & hỗ trợ topping/modifier khi Đổi món', async () => {
    const orderSummary = {
      maHoaDon: 'HD_99',
      tenBan: 'Bàn 9',
      thoiGianThanhToan: '2026-12-01T10:00:00.000Z',
      phuongThucTT: 'TIEN_MAT',
      tongLy: 4,
      tongTienThanhToan: 150000,
    }
    vi.spyOn(orderService, 'getLichSuHomNay').mockResolvedValue([orderSummary])
    vi.spyOn(orderService, 'getById').mockResolvedValue({
      ...orderSummary,
      danhSachMon: [
        { maCTHD: 101, maMon: 'M1', tenMon: 'Cà phê sữa', kichThuoc: 'M', soLuong: 2, thanhTien: 60000, trangThaiPhaChe: 'ChoPhaChe' },
        { maCTHD: 102, maMon: 'M2', tenMon: 'Trà đào', kichThuoc: 'L', soLuong: 2, thanhTien: 90000, trangThaiPhaChe: 'ChoPhaChe' },
      ],
    })
    vi.spyOn(authService, 'getStaffQuickList').mockResolvedValue([])
    vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([
      {
        maMon: 'M3',
        tenMon: 'Matcha Latte',
        nhomMon: 'Trà',
        tamHet: false,
        sizes: [{ kichThuoc: 'M', giaBan: 45000 }],
        modifierGroups: [
          { id: 1, tenNhom: 'Độ ngọt', options: [{ id: 10, tenOption: 'Thêm Shot', giaThem: 10000 }] },
        ],
      },
    ])
    vi.spyOn(orderService, 'getToppings').mockResolvedValue([
      { maTopping: 'TP1', tenTopping: 'Trân châu', giaBan: 8000, tamHet: false },
    ])
    const swapSpy = vi.spyOn(orderService, 'swapOrderItem').mockResolvedValue({ message: 'OK' })

    render(<PaidOrdersRefundModal isOpen onClose={() => {}} onSuccess={() => {}} />)
    await screen.findByText(/#HD_99/i)

    fireEvent.click(screen.getByRole('button', { name: /Hoàn tiền/i }))
    const traDaoCb = await screen.findByRole('checkbox', { name: /Trà đào/i })
    fireEvent.click(traDaoCb)
    const partialSubmit = screen.getByRole('button', { name: /Xác nhận hoàn/i })
    expect(partialSubmit.textContent).toMatch(/60\.000|60,000/)
    expect(partialSubmit.textContent).not.toMatch(/150\.000|150,000/)

    fireEvent.click(screen.getByRole('button', { name: /^Hủy$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Đổi món/i }))
    await screen.findByText(/2\. Đổi sang món mới:/i)

    fireEvent.click(await screen.findByRole('button', { name: /Trân châu/i }))
    fireEvent.click(screen.getByRole('button', { name: /Thêm Shot/i }))
    fireEvent.click(screen.getByRole('button', { name: /Xác nhận đổi món/i }))

    await waitFor(() => expect(swapSpy).toHaveBeenCalledTimes(1))
    expect(swapSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        maCTHD: 101,
        newItem: expect.objectContaining({
          maMon: 'M3',
          toppings: [expect.objectContaining({ maTopping: 'TP1' })],
          modifiers: [expect.objectContaining({ optionId: 10 })],
        }),
      })
    )
  })

  it('[FS-100 / FS-101] PosPage không bật VietQR nếu tạo đơn thất bại và chặn tiền đầu ca âm', async () => {
    vi.spyOn(banService, 'getAll').mockResolvedValue([])
    vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([
      { maMon: 'M1', tenMon: 'Americano', nhomMon: 'Cà phê', sizes: [{ kichThuoc: 'M', giaBan: 35000 }], dangBan: true },
    ])
    vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
    const getCaSpy = vi.spyOn(caService, 'getCaHienTai').mockResolvedValue({ maCaThuNgan: 'CA_1', trangThaiCa: 1 })
    vi.spyOn(orderService, 'getDangMo').mockResolvedValue([])
    vi.spyOn(orderService, 'getLuuTam').mockResolvedValue([])
    vi.spyOn(saasService, 'getBankSettings').mockResolvedValue(null)
    vi.spyOn(khuyenMaiService, 'getDangChay').mockResolvedValue({ happyHours: [], codes: [] })
    vi.spyOn(khachHangService, 'getCache').mockResolvedValue({ khachHang: [] })
    vi.spyOn(ecosystemService, 'getQrOrders').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getAggregatorOrders').mockResolvedValue({ orders: [] })
    vi.spyOn(ecosystemService, 'getActiveTimeBilling').mockResolvedValue([])
    vi.spyOn(ecosystemService, 'getSmartUpsell').mockResolvedValue({ suggestions: [] })
    const http400 = Object.assign(new Error('Tồn kho không đủ'), {
      response: { status: 400, data: { message: 'Tồn kho không đủ' } },
    })
    vi.spyOn(orderService, 'create').mockRejectedValue(http400)

    const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => {})
    render(<PosPage />)
    await screen.findByText('Americano')

    act(() => {
      usePosStore.getState().addToCart({
        maMon: 'M1',
        tenMon: 'Americano',
        kichThuoc: 'M',
        donGia: 35000,
        soLuong: 1,
        toppings: [],
      })
    })

    const vietQrBtn = await screen.findByRole('button', { name: /^📱 VietQR$/i })
    await waitFor(() => expect(vietQrBtn.disabled).toBe(false))
    fireEvent.click(vietQrBtn)
    await waitFor(() => expect(orderService.create).toHaveBeenCalled())
    const vietQrSuccessCalls = toastSuccessSpy.mock.calls.filter((c) =>
      String(c[0]).includes('Đang hiện mã VietQR')
    )
    expect(vietQrSuccessCalls).toHaveLength(0)

    cleanup()
    act(() => {
      usePosStore.getState().setCurrentShift(null)
      usePosStore.getState().clearCart()
    })
    getCaSpy.mockResolvedValue(null)
    const moCaSpy = vi.spyOn(caService, 'moCa').mockResolvedValue({})
    render(
      <MemoryRouter>
        <PosPage />
      </MemoryRouter>
    )
    const cashInput = await screen.findByPlaceholderText(/Tiền đầu ca/i)
    expect(cashInput.getAttribute('min')).toBe('0')
    fireEvent.change(cashInput, { target: { value: '-50000' } })
    fireEvent.submit(cashInput.closest('form'))
    expect(moCaSpy).not.toHaveBeenCalled()
  })

  it('[FS-102] NhanSu an toàn với tongSoGio null & cho phép chia Tip Pool động theo từng nhân viên', async () => {
    const staffList = Array.from({ length: 6 }, (_, i) => ({
      maNV: `NV${i + 1}`,
      tenNV: `Nhân viên ${i + 1}`,
      vaiTro: 4,
      trangThaiLamViec: true,
    }))
    vi.spyOn(nhanSuService, 'getNhanVien').mockResolvedValue(staffList)
    vi.spyOn(nhanSuService, 'getCaLamViec').mockResolvedValue([
      { maCa: 'CA_SANG', tenCa: 'Ca Sáng', gioBatDau: '07:00', gioKetThuc: '15:00' },
    ])
    vi.spyOn(nhanSuService, 'tinhLuong').mockResolvedValue({
      bangLuong: [
        { maNV: 'NV1', tenNV: 'Nhân viên 1', soCaHoanThanh: 2, tongSoGio: null, tongTienOT: 0, tongTienTip: 0, tongLuong: 500000 },
      ],
    })
    const postSpy = vi.spyOn(axiosClient, 'post').mockResolvedValue({})
    vi.spyOn(axiosClient, 'get').mockImplementation((url) => {
      if (url === '/nhansu/phanca') return Promise.resolve({ danhSachPhanCa: [] })
      if (url === '/hr/tip-pools') return Promise.resolve({ tipPools: [] })
      if (url === '/hr/ot-logs') return Promise.resolve({ logs: [] })
      return Promise.resolve({})
    })

    render(<NhanSu />)
    await screen.findByLabelText('Giờ công Nhân viên 6')

    fireEvent.change(screen.getByLabelText('Giờ công Nhân viên 6'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: /\+ Tạo & Phân Bổ Tip Pool/i }))

    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith(
        '/hr/tip-pools',
        expect.objectContaining({
          participants: expect.arrayContaining([
            expect.objectContaining({ maNV: 'NV6', hoursWorked: 10 }),
          ]),
        })
      )
    )
    const sentParticipants = postSpy.mock.calls.find((c) => c[0] === '/hr/tip-pools')[1].participants
    expect(sentParticipants).toHaveLength(6)

    fireEvent.click(screen.getByRole('button', { name: /Tính lương tự động/i }))
    expect(await screen.findByText(/0\.00 giờ/i)).toBeTruthy()
  })

  it('[FS-103] CaLamViec gọi settleEdcBatch TRƯỚC getEodReconciliation khi đối soát EOD', async () => {
    const callOrder = []
    vi.spyOn(caService, 'getDanhSachCa').mockResolvedValue([
      {
        maCaThuNgan: 'CA_103',
        trangThaiCa: 1,
        tienMatBanDau: 500000,
        thoiGianMoCa: '2026-12-01T07:00:00.000Z',
        tenNV: 'Thu Ngân',
      },
    ])
    vi.spyOn(caService, 'getDanhSachThuChi').mockResolvedValue([])
    vi.spyOn(caService, 'getAuditLogs').mockResolvedValue([])
    vi.spyOn(caService, 'getVietQrLogs').mockResolvedValue([])
    vi.spyOn(caService, 'getAlertConfig').mockResolvedValue({})
    vi.spyOn(caService, 'settleEdcBatch').mockImplementation(async () => {
      callOrder.push('settleEdcBatch')
      return {}
    })
    vi.spyOn(caService, 'getEodReconciliation').mockImplementation(async () => {
      callOrder.push('getEodReconciliation')
      return {
        bankReconciliation: {
          posBankAutoWebhook: 0,
          posBankManual: 0,
          webhookMatchedTotal: 0,
          variance: 0,
          hasManualRisk: false,
        },
        edcReconciliation: {
          posCardCount: 1,
          posCardTotal: 250000,
          tongChotLoEDC: 250000,
          variance: 0,
          matched: true,
        },
      }
    })

    render(
      <MemoryRouter>
        <CaLamViec />
      </MemoryRouter>
    )
    const caRows = await screen.findAllByText(/CA_103/i)
    expect(caRows.length).toBeGreaterThanOrEqual(1)

    const edcInput = screen.getByPlaceholderText(/Tổng chốt lô máy EDC/i)
    fireEvent.change(edcInput, { target: { value: '250000' } })
    fireEvent.click(screen.getByRole('button', { name: /Đối soát ngay/i }))

    await waitFor(() => expect(callOrder).toEqual(['settleEdcBatch', 'getEodReconciliation']))
  })

  it('[FS-104] BaristaPage refresh getAllNguyenLieu sau Toggle 86 & phát room:subscribe kèm station động', async () => {
    vi.spyOn(orderService, 'syncKds').mockResolvedValue({ queue: [], serverNowMs: Date.now(), latestSeq: 15 })
    vi.spyOn(khoService, 'canhBao').mockResolvedValue([])
    vi.spyOn(orderService, 'getVuaTra').mockResolvedValue([])
    vi.spyOn(axiosClient, 'get').mockResolvedValue({ batches: [] })
    vi.spyOn(sanPhamService, 'getMenu').mockResolvedValue([])
    vi.spyOn(orderService, 'getToppings').mockResolvedValue([])
    const getAllNlSpy = vi
      .spyOn(khoService, 'getAllNguyenLieu')
      .mockResolvedValueOnce([{ maNL: 'NL_86', tenNL: 'Bột Matcha', tamHet: false }])
      .mockResolvedValueOnce([{ maNL: 'NL_86', tenNL: 'Bột Matcha', tamHet: true }])
    vi.spyOn(khoService, 'setNguyenLieuTamHet').mockResolvedValue({ message: 'Đã bật 86 nguyên liệu' })

    render(<BaristaPage />)
    await waitFor(() => expect(orderService.syncKds).toHaveBeenCalled())

    mockSocketState.connected = true
    mockSocketState.emit.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Bar Lạnh/i }))
    expect(mockSocketState.emit).toHaveBeenCalledWith(
      'room:subscribe',
      expect.objectContaining({ branchId: 'TN_B36_MAIN', station: 'BAR_LANH' })
    )

    fireEvent.click(screen.getByRole('button', { name: /Báo hết món \(86\)/i }))
    const nlTabBtn = await screen.findByRole('button', { name: /Nguyên liệu/i })
    fireEvent.click(nlTabBtn)

    const nlText = await screen.findByText(/Bột Matcha/i)
    const nlRow = nlText.closest('div').parentElement
    const toggleBtn = within(nlRow).getByRole('button', { name: /Hết NL/i })
    fireEvent.click(toggleBtn)

    await waitFor(() => expect(getAllNlSpy).toHaveBeenCalledTimes(2))
  })

  it('[FS-105] SuperAdminPage đọc paginated { items, total, page, limit, totalPages } và chuyển trang', async () => {
    platformAuth.setSession('plat-jwt', { username: 'superroot', role: 'ROOT' })
    vi.spyOn(platformService, 'me').mockResolvedValue({ admin: { username: 'superroot' } })
    vi.spyOn(platformService, 'getOverview').mockResolvedValue({ kpis: {}, cohortDistribution: [], churnRadar: [] })
    vi.spyOn(platformService, 'getExpansionRequests').mockResolvedValue([])

    const getTenantsSpy = vi.spyOn(platformService, 'getTenants').mockImplementation(async ({ page }) => ({
      items: [
        {
          tenantId: `TN_${page}`,
          tenQuan: `Quán Trang ${page}`,
          maTienTo: `Q${page}`,
          goiCuoc: 'PRO',
          trangThai: 'ACTIVE',
          soBan: 10,
          soNhanVien: 5,
        },
      ],
      total: 45,
      page,
      limit: 20,
      totalPages: 3,
    }))
    vi.spyOn(platformService, 'getBillingOrders').mockResolvedValue({
      items: [],
      total: 25,
      page: 1,
      limit: 20,
      totalPages: 2,
    })

    render(
      <MemoryRouter>
        <SuperAdminPage />
      </MemoryRouter>
    )
    await screen.findByText('Quán Trang 1')
    expect(screen.getByText(/Tổng 45 quán/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Trang sau/i }))
    await screen.findByText('Quán Trang 2')
    expect(getTenantsSpy).toHaveBeenCalledWith({ page: 2, limit: 20 })
  })
})
