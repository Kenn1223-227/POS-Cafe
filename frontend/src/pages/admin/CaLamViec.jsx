import { useState, useEffect, useCallback, useRef } from 'react'
import toast from 'react-hot-toast'
import { caService } from '../../services/caService'
import { useAuthStore } from '../../store/authStore'
import FeatureLockedCard from '../../components/FeatureLockedCard'
import FraudAlertConfigPanel from './components/FraudAlertConfigPanel'
import ConfirmPinModal from '../../components/ConfirmPinModal'
import { hasFeatureFlag } from '../../utils/featureFlags'
import { formatVND, formatDateTime, getTodayISO } from '../../utils/format'
import { printZReportK80 } from '../../utils/printHelper'
import DenominationCounterGrid from '../../components/DenominationCounterGrid'

const AUDIT_LABELS = {
  SHIFT_OPEN: '🟢 Mở ca',
  SHIFT_CLOSE: '🔒 Chốt ca',
  CASH_PAYIN: '📥 Thu lặt vặt',
  CASH_PAYOUT: '📤 Chi lặt vặt',
  CASH_SAFE_DROP: '🏦 Rút két an toàn (Safe Drop)',
  ITEM_VOID_RETURN_STOCK: '↩️ Hủy món (Hoàn kho)',
  ITEM_VOID_WASTE: '🗑️ Hủy món (Hao hụt)',
  PREBILL_PRINT: '🧾 In tạm tính',
  RECEIPT_PRINT: '🖨️ In hóa đơn',
  RECEIPT_REPRINT: '⚠️ In lại hóa đơn',
  TABLE_MOVE: '🔄 Chuyển bàn',
  TABLE_MERGE: '🔗 Gộp bàn',
  ORDER_SPLIT: '✂️ Tách hóa đơn',
  MANAGER_PIN_UPDATED: '🔢 Cập nhật PIN Quản lý',
  DRAWER_NO_SALE_KICK: '💰 Mở két tiền không bán (No-Sale)',
  MENU_86_TOGGLE: '🚫 Báo hết/Mở món',
  INVENTORY_STOCK_IN: '📦 Nhập kho',
  INVENTORY_WASTAGE: '🗑️ Xuất hủy kho',
  INVENTORY_STOCKTAKE: '📋 Kiểm kê kho',
  SPLIT_PAYMENT_SETTLED: '🔀 Chốt thanh toán hỗn hợp',
  PARTIAL_PAYMENT_RECORDED: '⏳ Thu trước 1 phần',
  VIETQR_AUTO_SETTLED: '📱 VietQR tự động chốt đơn',
  VIETQR_PARTIAL_RECEIVED: '📱 VietQR nhận CK 1 phần',
  MANUAL_TRANSFER_CONFIRMED: '⚠️ Xác nhận CK thủ công tại quầy',
  OFFLINE_ORDER_SYNCED: '📡 Đồng bộ đơn Offline',
  TENANT_REGISTERED: '🎁 Khởi tạo bản dùng thử 30 ngày',
  SUBSCRIPTION_ACTIVATED: '💳 Kích hoạt bản chính thức',
  SAAS_PLAN_CHANGED: '💎 Đổi gói cước SaaS',
  AI_MENU_IMPORTED: '✨ AI Import thực đơn',
  BANK_SETTINGS_UPDATED: '🏦 Đổi STK VietQR nhận tiền',
  RECIPE_UPDATED: '🧪 Sửa công thức BOM',
  TOPPING_BOM_UPDATED: '🧋 Sửa công thức BOM Topping',
  UOM_UPDATED: '📐 Cập nhật quy đổi đơn vị kho',
  PRICE_UPDATED: '🏷️ Đổi giá / Sửa món',
  PRODUCT_DELETED: '❌ Ngừng bán món',
  TOPPING_86_TOGGLE: '🚫 Báo hết/Mở topping',
  STAFF_CREATED: '👤 Tạo tài khoản nhân viên',
  STAFF_STATUS_CHANGED: '🔐 Khóa/Mở tài khoản nhân viên',
  STAFF_PASSWORD_RESET: '🔑 Đặt lại mật khẩu nhân viên',
  PLATFORM_BILLING_APPROVED: '🛡️ Super Admin duyệt gói bản quyền',
  PLATFORM_TENANT_UPDATED: '⚙️ Super Admin cập nhật gói/Feature Flags',
  PLATFORM_IMPERSONATION_STARTED: '🕵️ Super Admin mở phiên hỗ trợ 15p',
  ORDER_POST_PAYMENT_REFUND: '↩️ Hoàn tiền / Hủy đơn sau thanh toán',
  ORPHAN_PAYMENTS_ATTACHED: '🔗 Gắn giao dịch VietQR ngoài giờ vào ca mới',
  INGREDIENT_86_CASCADE: '📦 Khóa/Mở 86 hàng loạt theo nguyên liệu',
  FRAUD_ALERT_CONFIG_UPDATED: '🔔 Cập nhật cảnh báo gian lận Telegram/Webhook',
  PROMOTION_CREATED: '🎁 Tạo chương trình khuyến mãi / Happy Hour',
  STAFF_PIN_SWITCH: '🔄 Đổi nhân viên nhanh bằng mã PIN',
}

export default function CaLamViec() {
  const { user } = useAuthStore()
  const allowAuditLogs = hasFeatureFlag(user, 'audit_logs')
  const allowVietQrWebhook = hasFeatureFlag(user, 'vietqr_webhook')
  const [tuNgay, setTuNgay] = useState(() => getTodayISO())
  const [denNgay, setDenNgay] = useState(() => getTodayISO())
  const [danhSachCa, setDanhSachCa] = useState([])
  const [selectedCa, setSelectedCa] = useState(null)
  const [thuChiList, setThuChiList] = useState([])
  const [auditLogs, setAuditLogs] = useState([])
  const [vietQrLogs, setVietQrLogs] = useState([])

  const [tienThucTeInput, setTienThucTeInput] = useState('')
  const [chiTietMenhGia, setChiTietMenhGia] = useState({})
  const [tienGiuLaiKet, setTienGiuLaiKet] = useState('0')
  const [recountNeeded, setRecountNeeded] = useState(false)
  const [ghiChuChenhLech, setGhiChuChenhLech] = useState('')
  const [doiSoatResult, setDoiSoatResult] = useState(null)
  const [eodRecon, setEodRecon] = useState(null)
  const [edcInput, setEdcInput] = useState('')
  const [loadingAction, setLoadingAction] = useState(false)

  const selectedCaRef = useRef(null)
  useEffect(() => {
    selectedCaRef.current = selectedCa
  }, [selectedCa])

  // [Phân hệ 3 - Blind Drop Tuyệt đối] Chỉ Quản lý / tài khoản có quyền shift.view_x_report mới thấy nút Kiểm tra quỹ (X-Report)
  const canViewXReport =
    Number(user?.vaiTro) === 1 || Boolean(user?.permissionsOverride?.['shift.view_x_report'])

  const handleSelectCa = useCallback(async (ca) => {
    setSelectedCa(ca)
    setDoiSoatResult(null)
    setTienThucTeInput(ca?.tienMatThucTe !== null && ca?.tienMatThucTe !== undefined ? String(ca.tienMatThucTe) : '')
    if (!ca) {
      setThuChiList([])
      return
    }
    try {
      const tc = await caService.getDanhSachThuChi(ca.maCaThuNgan)
      setThuChiList(tc)
    } catch {
      setThuChiList([])
    }
  }, [])

  const caSeqRef = useRef(0)

  const loadCaData = useCallback(async () => {
    const reqId = ++caSeqRef.current
    try {
      const [list, logs, vqrLogs] = await Promise.all([
        caService.getDanhSachCa(tuNgay, denNgay),
        allowAuditLogs ? caService.getAuditLogs(60).catch(() => []) : Promise.resolve([]),
        allowVietQrWebhook ? caService.getVietQrLogs(50).catch(() => []) : Promise.resolve([]),
      ])
      if (reqId !== caSeqRef.current) return
      setDanhSachCa(list)
      setAuditLogs(Array.isArray(logs) ? logs : [])
      setVietQrLogs(Array.isArray(vqrLogs) ? vqrLogs : [])
      if (list.length > 0) {
        // [FS-103] Đưa side-effect handleSelectCa ra khỏi state updater để tránh chạy lặp / StrictMode bug
        const prev = selectedCaRef.current
        const target = prev ? list.find((c) => c.maCaThuNgan === prev.maCaThuNgan) || list[0] : list[0]
        await handleSelectCa(target)
      } else {
        setSelectedCa(null)
        setThuChiList([])
      }
    } catch {
      // Interceptor xử lý
    }
  }, [tuNgay, denNgay, handleSelectCa, allowAuditLogs, allowVietQrWebhook])

  useEffect(() => {
    const t = setTimeout(() => {
      void loadCaData()
    }, 0)
    return () => clearTimeout(t)
  }, [loadCaData])

  const handleCheckDoiSoat = async (e) => {
    e?.preventDefault()
    if (!selectedCa || tienThucTeInput === '') {
      toast.error('Vui lòng nhập tiền mặt kiểm đếm thực tế!')
      return
    }
    setLoadingAction(true)
    try {
      const res = await caService.doiSoat({
        maCaThuNgan: selectedCa.maCaThuNgan,
        tienMatThucTe: Number(tienThucTeInput),
      })
      setDoiSoatResult(res.doiSoat)
      toast.success('Đã tính toán đối soát ca')
    } catch {
      // Interceptor xử lý
    } finally {
      setLoadingAction(false)
    }
  }

  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false)

  const handleDongCa = () => {
    if (!selectedCa || tienThucTeInput === '') {
      toast.error('Vui lòng nhập kiểm đếm mệnh giá / số tiền thực tế trước khi chốt ca!')
      return
    }
    if (recountNeeded && ghiChuChenhLech.trim().length < 10) {
      toast.error('Vui lòng nhập lý do giải trình chênh lệch tối thiểu 10 ký tự để xác nhận lần 2!')
      return
    }
    setConfirmCloseOpen(true)
  }

  const executeDongCa = async () => {
    setConfirmCloseOpen(false)
    setLoadingAction(true)
    try {
      const res = await caService.dongCa(Number(tienThucTeInput), {
        maCaThuNgan: selectedCa.maCaThuNgan,
        chiTietMenhGia: Object.keys(chiTietMenhGia).length > 0 ? chiTietMenhGia : undefined,
        tienGiuLaiKet: Number(tienGiuLaiKet || 0),
        confirmRecount: recountNeeded,
        ghiChuChenhLech: ghiChuChenhLech.trim() || undefined,
      })
      toast.success(res.message || 'Đã chốt ca thành công!')
      setRecountNeeded(false)
      setGhiChuChenhLech('')
      setDoiSoatResult(res.doiSoat)
      await loadCaData()
    } catch (err) {
      if (err?.response?.status === 422 && err?.response?.data?.code === 'BLIND_RECOUNT_REQUIRED') {
        setRecountNeeded(true)
        toast.error(err.response.data.message || 'Số tiền đang chênh lệch! Vui lòng kiểm đếm lại 1 lần nữa.')
      }
    } finally {
      setLoadingAction(false)
    }
  }

  const handleConfirmSafeDrop = async (maPhieuTC, status) => {
    setLoadingAction(true)
    try {
      const res = await caService.confirmSafeDrop(maPhieuTC, { status })
      toast.success(res.message)
      if (selectedCa) await handleSelectCa(selectedCa)
    } catch {
      // Interceptor xử lý
    } finally {
      setLoadingAction(false)
    }
  }

  const handleCheckEodReconciliation = async () => {
    if (edcInput !== '' && Number(edcInput) < 0) {
      toast.error('Tổng chốt lô EDC không được âm.')
      return
    }
    setLoadingAction(true)
    try {
      if (selectedCa && edcInput !== '') {
        await caService.settleEdcBatch({
          maCaThuNgan: selectedCa.maCaThuNgan,
          tongChotLoEDC: Number(edcInput),
        })
      }
      const res = await caService.getEodReconciliation({
        tuNgay,
        denNgay,
        ...(selectedCa ? { maCaThuNgan: selectedCa.maCaThuNgan } : {}),
        ...(edcInput !== '' ? { tongChotLoEDC: Number(edcInput) } : {}),
      })
      setEodRecon(res)
      toast.success('Đã hoàn tất đối soát 3 chiều Ngân hàng & Chốt lô EDC!')
    } catch {
      // Interceptor xử lý
    } finally {
      setLoadingAction(false)
    }
  }

  const handlePrintShiftZReport = async (ca = selectedCa) => {
    if (!ca) return
    setLoadingAction(true)
    try {
      let ds = doiSoatResult && doiSoatResult.maCaThuNgan === ca.maCaThuNgan ? doiSoatResult : null
      if (!ds) {
        const params = { maCaThuNgan: ca.maCaThuNgan }
        if (ca.trangThaiCa !== 2 && tienThucTeInput !== '') {
          params.tienMatThucTe = Number(tienThucTeInput)
        }
        const res = await caService.doiSoat(params)
        ds = res.doiSoat
        setDoiSoatResult(ds)
      }
      const printRes = await printZReportK80(ds, {
        tenQuan: user?.tenQuan || '',
        nguoiIn: user?.tenNV || '',
        laBanSao: ca.trangThaiCa === 2,
      })
      if (printRes?.mode === 'BRIDGE') {
        toast.success(`🖨️ Đã in Z-Report Ca #${ca.maCaThuNgan} (Silent Print)`)
      }
    } catch {
      // Interceptor xử lý
    } finally {
      setLoadingAction(false)
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
        Ca Thu Ngân, Đối Soát Quỹ &amp; Nhật Ký Kiểm Toán (Anti-Fraud)
      </h1>

      <div className="bg-surface-2 p-4 rounded-2xl border border-border-subtle flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-bold text-ink-primary text-sm">Lịch sử Ca Thu Ngân</h3>
        <div className="flex items-center gap-2">
          <input
            type="date"
            value={tuNgay}
            onChange={(e) => setTuNgay(e.target.value)}
            className="px-2.5 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num outline-none"
          />
          <span className="text-ink-muted">→</span>
          <input
            type="date"
            value={denNgay}
            onChange={(e) => setDenNgay(e.target.value)}
            className="px-2.5 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num outline-none"
          />
          <button
            onClick={loadCaData}
            className="btn btn-primary px-3.5 text-xs font-bold"
          >
            Lọc ca
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 bg-surface-2 p-4 rounded-2xl border border-border-subtle space-y-3 max-h-[620px] overflow-y-auto">
          <h4 className="font-bold text-xs uppercase text-ink-secondary">
            Danh sách ca (<span className="font-mono-num">{danhSachCa.length}</span>)
          </h4>
          {danhSachCa.length === 0 ? (
            <p className="text-xs text-ink-muted py-8 text-center">Không có ca thu ngân nào trong khoảng thời gian này</p>
          ) : (
            <div className="space-y-2">
              {danhSachCa.map((ca) => {
                const isSelected = selectedCa?.maCaThuNgan === ca.maCaThuNgan
                return (
                  <div
                    key={ca.maCaThuNgan}
                    onClick={() => handleSelectCa(ca)}
                    className={`p-3.5 rounded-xl border transition cursor-pointer flex justify-between items-center ${
                      isSelected
                        ? 'border-accent bg-accent-soft'
                        : 'border-border-subtle bg-surface-1 hover:bg-surface-3'
                    }`}
                  >
                    <div>
                      <p className="font-bold text-ink-primary text-xs">
                        Ca <span className="font-mono-num">#{String(ca.maCaThuNgan).slice(0, 8)}</span> • {ca.tenNV}
                      </p>
                      <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
                        Mở: {formatDateTime(ca.thoiGianMoCa)}
                      </p>
                      {ca.chenhLech !== null && ca.chenhLech !== 0 && (
                        <p className="text-[11px] font-bold text-status-danger mt-0.5 font-mono-num">
                          Lệch quỹ: {formatVND(ca.chenhLech)}
                        </p>
                      )}
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-full text-[10px] font-extrabold ${
                        ca.trangThaiCa === 2
                          ? 'bg-status-success-bg text-status-success'
                          : 'bg-status-warning-bg text-status-warning'
                      }`}
                    >
                      {ca.trangThaiCa === 2 ? 'Đã chốt ca' : 'Đang mở'}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="lg:col-span-7 space-y-4">
          {selectedCa ? (
            <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
              <div className="flex justify-between items-start border-b border-border-subtle pb-3">
                <div>
                  <h3 className="font-display font-bold text-lg text-ink-primary">
                    Chi tiết Ca <span className="font-mono-num">#{selectedCa.maCaThuNgan}</span>
                  </h3>
                  <p className="text-xs text-ink-secondary">Người mở ca: <b className="text-ink-primary">{selectedCa.tenNV}</b></p>
                  {selectedCa.ghiChuChenhLech && (
                    <p className="text-xs text-accent mt-1">
                      Giải trình bàn giao: <i>{selectedCa.ghiChuChenhLech}</i>
                    </p>
                  )}
                </div>
                <div className="text-right text-xs space-y-1">
                  <p className="text-ink-secondary">Tiền đầu ca: <b className="font-mono-num text-ink-primary">{formatVND(selectedCa.tienMatDauCa)}</b></p>
                  <p className="text-status-success font-bold font-mono-num">
                    Tổng thu HĐ: {formatVND(selectedCa.tongThuHoaDon || 0)}
                  </p>
                  {Number(selectedCa.tongRutKet || 0) > 0 && (
                    <p className="text-accent font-bold font-mono-num">
                      Rút két: -{formatVND(selectedCa.tongRutKet)}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={loadingAction}
                    onClick={() => handlePrintShiftZReport(selectedCa)}
                    className="mt-1 min-h-[44px] px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold rounded-lg text-[11px] cursor-pointer disabled:opacity-50"
                  >
                    In Z-Report (K80)
                  </button>
                </div>
              </div>

              <div className="bg-surface-1 p-4 rounded-xl border border-border-subtle space-y-3">
                <h4 className="font-bold text-xs uppercase text-ink-secondary">Đối soát Mù (Blind Drop) &amp; Chốt quỹ ca</h4>
                {selectedCa.trangThaiCa === 1 && (
                  <DenominationCounterGrid
                    value={chiTietMenhGia}
                    onChange={(map, total) => {
                      setChiTietMenhGia(map)
                      setTienThucTeInput(String(total))
                    }}
                  />
                )}
                {recountNeeded && (
                  <div className="p-3 rounded-xl bg-status-warning-bg border border-status-warning/50 text-xs text-status-warning space-y-2">
                    <p className="font-extrabold">
                      YÊU CẦU KIỂM ĐẾM LẠI (LẦN 2): Số tiền kiểm đếm đang chênh lệch so với sổ quỹ. Vui lòng kiểm tra ngăn kéo và nhập lý do giải trình!
                    </p>
                    <input
                      type="text"
                      value={ghiChuChenhLech}
                      onChange={(e) => setGhiChuChenhLech(e.target.value)}
                      placeholder="Nhập lý do giải trình chênh lệch (tối thiểu 10 ký tự)..."
                      className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-lg text-xs"
                    />
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <input
                    type="number"
                    min="0"
                    disabled={selectedCa.trangThaiCa === 2}
                    value={tienThucTeInput}
                    onChange={(e) => setTienThucTeInput(e.target.value)}
                    placeholder="Tổng tiền mặt kiểm đếm thực tế..."
                    className="flex-1 min-w-[160px] px-3 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num outline-none focus:border-accent disabled:bg-surface-3"
                  />
                  {selectedCa.trangThaiCa === 1 && (
                    <input
                      type="number"
                      min="0"
                      value={tienGiuLaiKet}
                      onChange={(e) => setTienGiuLaiKet(e.target.value)}
                      placeholder="Quỹ tiền lẻ giữ lại cho ca sau..."
                      className="w-44 px-3 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num outline-none"
                    />
                  )}
                  {canViewXReport && (
                    <button
                      type="button"
                      disabled={loadingAction}
                      onClick={handleCheckDoiSoat}
                      className="min-h-[44px] px-3.5 py-2 bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold rounded-xl text-xs cursor-pointer disabled:opacity-50"
                    >
                      Kiểm tra quỹ (X-Report)
                    </button>
                  )}
                  {selectedCa.trangThaiCa === 1 && (
                    <button
                      type="button"
                      disabled={loadingAction}
                      onClick={handleDongCa}
                      className="btn btn-primary px-4 text-xs font-bold"
                    >
                      {recountNeeded ? 'Xác nhận chốt ca (Lần 2)' : 'Chốt ca ngay'}
                    </button>
                  )}
                </div>

                {doiSoatResult && (
                  <div className="p-4 bg-surface-2 rounded-xl border border-border-subtle text-xs space-y-2 mt-3">
                    <h5 className="font-display font-bold text-ink-primary border-b border-border-subtle pb-1 text-sm">Bảng Tổng Hợp Đối Soát</h5>
                    <div className="grid grid-cols-2 gap-2 text-ink-secondary">
                      <p>Tiền mặt đầu ca: <b className="font-mono-num text-ink-primary">{formatVND(doiSoatResult.tienMatDauCa)}</b></p>
                      <p>Thu Tiền mặt: <b className="text-status-success font-mono-num">+{formatVND(doiSoatResult.doanhThu?.tienMat || 0)}</b></p>
                      <p>Thu Chuyển khoản (VietQR): <b className="text-accent font-mono-num">{formatVND(doiSoatResult.doanhThu?.chuyenKhoan || 0)}</b></p>
                      <p>Thu Thẻ / Voucher: <b className="font-mono-num text-ink-primary">{formatVND((doiSoatResult.doanhThu?.the || 0) + (doiSoatResult.doanhThu?.voucher || 0))}</b></p>
                      <p>Thu lặt vặt: <b className="text-status-success font-mono-num">+{formatVND(doiSoatResult.thuLatVat || 0)}</b></p>
                      <p>Chi lặt vặt: <b className="text-status-danger font-mono-num">-{formatVND(doiSoatResult.chiLatVat || 0)}</b></p>
                      <p>Rút két (Safe Drop): <b className="text-accent font-mono-num">-{formatVND(doiSoatResult.rutKet || 0)}</b></p>
                      <p>Số hóa đơn trong ca: <b className="font-mono-num text-ink-primary">{Number(doiSoatResult.doanhThu?.soHoaDon || 0)} đơn</b></p>
                      {doiSoatResult.hoanTien?.tong > 0 && (
                        <>
                          <p>Hoàn tiền mặt sau TT: <b className="text-status-danger font-mono-num">-{formatVND(doiSoatResult.hoanTien.tienMat || 0)}</b></p>
                          <p>Hoàn CK / Thẻ sau TT: <b className="text-status-danger font-mono-num">{formatVND((doiSoatResult.hoanTien.chuyenKhoan || 0) + (doiSoatResult.hoanTien.the || 0))}</b></p>
                        </>
                      )}
                    </div>
                    <div className="pt-2 border-t border-border-subtle flex justify-between items-center text-xs">
                      <span className="text-ink-secondary">Quỹ tiền mặt lý thuyết:</span>
                      <span className="font-extrabold text-base text-ink-primary font-mono-num">{formatVND(doiSoatResult.tienMatLyThuyet)}</span>
                    </div>
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-ink-secondary">Thực tế kiểm đếm:</span>
                      <span className="font-extrabold text-base text-accent font-mono-num">{formatVND(doiSoatResult.tienMatThucTe)}</span>
                    </div>
                    <div
                      className={`p-2 rounded-lg font-extrabold flex justify-between items-center font-mono-num ${
                        doiSoatResult.chenhLech === 0
                          ? 'bg-status-success-bg text-status-success'
                          : 'bg-status-danger-bg text-status-danger'
                      }`}
                    >
                      <span>Chênh lệch: {doiSoatResult.trangThai}</span>
                      <span>{formatVND(doiSoatResult.chenhLech)}</span>
                    </div>
                  </div>
                )}
              </div>

              <div>
                <h4 className="font-bold text-xs uppercase text-ink-secondary mb-2">
                  Khoản Thu / Chi lặt vặt &amp; Rút két (<span className="font-mono-num">{thuChiList.length}</span>)
                </h4>
                {thuChiList.length === 0 ? (
                  <p className="text-xs text-ink-muted italic">Không có khoản thu chi / rút két phát sinh trong ca này</p>
                ) : (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                    {thuChiList.map((tc) => (
                      <div key={tc.maPhieuTC} className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle flex flex-wrap justify-between items-center gap-2 text-xs">
                        <div>
                          <span
                            className={`px-2 py-0.5 rounded font-bold text-[10px] mr-2 ${
                              tc.loaiThuChi === 'THU'
                                ? 'bg-status-success-bg text-status-success'
                                : tc.loaiThuChi === 'RUT_KET'
                                ? 'bg-accent-soft text-accent-soft-text'
                                : tc.loaiThuChi === 'THOI_CK_DU'
                                ? 'bg-status-warning-bg text-status-warning'
                                : 'bg-status-danger-bg text-status-danger'
                            }`}
                          >
                            {tc.loaiThuChi === 'RUT_KET'
                              ? 'RÚT KÉT'
                              : tc.loaiThuChi === 'THOI_CK_DU'
                              ? 'THỐI CK DƯ'
                              : tc.loaiThuChi}
                          </span>
                          <span className="font-semibold text-ink-primary">{tc.lyDo}</span>
                          {tc.loaiThuChi === 'RUT_KET' && (
                            <span
                              className={`ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                tc.trangThaiXacNhan === 'CONFIRMED'
                                  ? 'bg-status-success-bg text-status-success'
                                  : tc.trangThaiXacNhan === 'DISPUTED'
                                  ? 'bg-status-danger-bg text-status-danger'
                                  : 'bg-status-warning-bg text-status-warning'
                              }`}
                            >
                              {tc.trangThaiXacNhan === 'CONFIRMED'
                                ? 'Chủ quán đã nhận'
                                : tc.trangThaiXacNhan === 'DISPUTED'
                                ? 'Đang báo sai lệch'
                                : 'Chờ chủ quán xác nhận'}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold font-mono-num text-ink-primary">{formatVND(tc.soTien)}</span>
                          {tc.loaiThuChi === 'RUT_KET' && tc.trangThaiXacNhan === 'PENDING_RECEIPT' && canViewXReport && (
                            <>
                              <button
                                type="button"
                                disabled={loadingAction}
                                onClick={() => handleConfirmSafeDrop(tc.maPhieuTC, 'CONFIRMED')}
                                className="min-h-[44px] px-3 py-1 rounded bg-status-success-bg hover:bg-surface-3 border border-status-success/40 text-status-success font-bold text-[10px] cursor-pointer"
                              >
                                Đã nhận
                              </button>
                              <button
                                type="button"
                                disabled={loadingAction}
                                onClick={() => handleConfirmSafeDrop(tc.maPhieuTC, 'DISPUTED')}
                                className="min-h-[44px] px-3 py-1 rounded bg-status-danger-bg hover:bg-surface-3 border border-status-danger/40 text-status-danger font-bold text-[10px] cursor-pointer"
                              >
                                Lệch
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* [Phân hệ 3 - Trụ cột 6] Đối soát 3 Chiều Cuối Ngày (POS <-> Webhook Ngân hàng <-> Chốt lô EDC) */}
              {canViewXReport && (
                <div className="bg-surface-1 p-4 rounded-xl border border-border-subtle space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="font-extrabold text-ink-primary">
                      Đối soát 3 Chiều (POS ↔ Webhook Ngân hàng ↔ Chốt lô Thẻ EDC)
                    </h4>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min="0"
                        value={edcInput}
                        onChange={(e) => setEdcInput(e.target.value)}
                        placeholder="Tổng chốt lô máy EDC (VND)..."
                        className="w-48 px-2.5 py-1.5 bg-surface-2 border border-border-strong text-ink-primary rounded-lg text-xs font-mono-num"
                      />
                      <button
                        type="button"
                        disabled={loadingAction}
                        onClick={handleCheckEodReconciliation}
                        className="min-h-[44px] px-3 py-1.5 bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold rounded-lg cursor-pointer"
                      >
                        Đối soát ngay
                      </button>
                    </div>
                  </div>
                  {eodRecon && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                      <div className="p-3 rounded-lg bg-surface-2 border border-border-subtle space-y-1">
                        <p className="font-extrabold text-ink-primary">Đối soát Chuyển khoản</p>
                        <p className="text-ink-secondary">POS Auto Webhook: <b className="font-mono-num text-ink-primary">{formatVND(eodRecon.bankReconciliation?.posBankAutoWebhook || 0)}</b></p>
                        <p className={eodRecon.bankReconciliation?.hasManualRisk ? 'text-status-danger font-bold' : 'text-ink-secondary'}>
                          POS Xác nhận thủ công: <b className="font-mono-num">{formatVND(eodRecon.bankReconciliation?.posBankManual || 0)}</b>
                        </p>
                        <p className="text-ink-secondary">Webhook Sao kê khớp: <b className="text-status-success font-mono-num">{formatVND(eodRecon.bankReconciliation?.webhookMatchedTotal || 0)}</b></p>
                        <p className="text-ink-secondary">Chênh lệch: <b className={`font-mono-num ${eodRecon.bankReconciliation?.variance === 0 ? 'text-status-success' : 'text-status-danger'}`}>{formatVND(eodRecon.bankReconciliation?.variance || 0)}</b></p>
                      </div>
                      <div className="p-3 rounded-lg bg-surface-2 border border-border-subtle space-y-1">
                        <p className="font-extrabold text-ink-primary">Đối soát Chốt lô EDC</p>
                        <p className="text-ink-secondary">Sổ Thẻ POS (<span className="font-mono-num">{eodRecon.edcReconciliation?.posCardCount || 0}</span> GD): <b className="font-mono-num text-ink-primary">{formatVND(eodRecon.edcReconciliation?.posCardTotal || 0)}</b></p>
                        <p className="text-ink-secondary">Tổng chốt lô máy EDC: <b className="font-mono-num text-ink-primary">{eodRecon.edcReconciliation?.tongChotLoEDC !== null ? formatVND(eodRecon.edcReconciliation.tongChotLoEDC) : 'Chưa nhập'}</b></p>
                        {eodRecon.edcReconciliation?.variance !== null && (
                          <p className="text-ink-secondary">
                            Chênh lệch EDC:{' '}
                            <b className={`font-mono-num ${eodRecon.edcReconciliation.matched ? 'text-status-success' : 'text-status-danger'}`}>
                              {formatVND(eodRecon.edcReconciliation.variance)}
                            </b>
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="bg-surface-2 p-12 rounded-2xl border border-border-subtle text-center text-ink-muted text-xs">
              Chọn một ca bên trái để xem chi tiết đối soát và chốt quỹ
            </div>
          )}
        </div>
      </div>

      {/* Nhật ký Webhook VietQR tự động (SePay / PayOS) */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display font-bold text-lg text-ink-primary">
              Biến Động Số Dư VietQR Tự Động (SePay / PayOS Webhook)
            </h3>
            <p className="text-xs text-ink-secondary">
              Endpoint nhận webhook: <code className="bg-surface-1 border border-border-subtle px-1.5 py-0.5 rounded">POST /api/webhooks/sepay</code> •{' '}
              <code className="bg-surface-1 border border-border-subtle px-1.5 py-0.5 rounded">POST /api/webhooks/payos</code>
            </p>
          </div>
          <span className="text-xs font-bold text-ink-secondary font-mono-num">{vietQrLogs.length} giao dịch gần nhất</span>
        </div>

        {!allowVietQrWebhook ? (
          <FeatureLockedCard
            title="VietQR Auto Webhook (SePay / PayOS)"
            description="Tự động đối soát biến động số dư ngân hàng và chốt đơn real-time khi khách chuyển khoản VietQR."
            requiredPlan="PRO"
            currentPlan={user?.goiCuoc || 'STARTER'}
          />
        ) : (
        <div className="overflow-x-auto max-h-64 overflow-y-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-surface-3 text-ink-secondary uppercase sticky top-0">
              <tr>
                <th className="p-2.5">Thời gian</th>
                <th className="p-2.5">Cổng</th>
                <th className="p-2.5 text-right">Số tiền</th>
                <th className="p-2.5">Nội dung CK</th>
                <th className="p-2.5">HĐ khớp</th>
                <th className="p-2.5">Trạng thái</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {vietQrLogs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="p-6 text-center text-ink-muted">
                    Chưa có biến động chuyển khoản VietQR nào được ghi nhận
                  </td>
                </tr>
              ) : (
                vietQrLogs.map((v) => (
                  <tr key={v.id} className="hover:bg-surface-3/60">
                    <td className="p-2.5 whitespace-nowrap text-ink-muted font-mono-num">{formatDateTime(v.thoiGianNhan)}</td>
                    <td className="p-2.5 font-mono text-[11px] text-ink-primary">{v.nhaCungCap}</td>
                    <td className="p-2.5 text-right font-extrabold text-status-success font-mono-num">{formatVND(v.soTien)}</td>
                    <td className="p-2.5 text-ink-primary">{v.noiDungCK || '—'}</td>
                    <td className="p-2.5 font-mono-num font-bold text-ink-primary">{v.maHoaDonKhop ? `#${v.maHoaDonKhop}` : '—'}</td>
                    <td className="p-2.5">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                          v.trangThaiXuLy === 'MATCHED_PAID'
                            ? 'bg-status-success-bg text-status-success'
                            : v.trangThaiXuLy === 'PARTIAL_PAID'
                            ? 'bg-status-warning-bg text-status-warning'
                            : 'bg-status-danger-bg text-status-danger'
                        }`}
                      >
                        {v.trangThaiXuLy}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        )}
      </div>

      {/* Cấu hình Cảnh báo Gian lận Tức thời về Telegram / Webhook Chủ quán */}
      <FraudAlertConfigPanel allowAuditLogs={allowAuditLogs} user={user} />

      {/* Nhật ký Kiểm toán Bất biến (Anti-Fraud Audit Trail) */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-display font-bold text-lg text-ink-primary">
              Nhật Ký Kiểm Toán Hệ Thống (Anti-Fraud Audit Trail)
            </h3>
            <p className="text-xs text-ink-secondary">
              Ghi vết bất biến mọi thao tác nhạy cảm: Hủy món, In tạm tính/In lại bill, Thu/Chi két tiền, Chốt ca, Chuyển bàn
            </p>
          </div>
          <span className="text-xs font-bold text-ink-secondary font-mono-num">{auditLogs.length} sự kiện gần nhất</span>
        </div>

        {!allowAuditLogs ? (
          <FeatureLockedCard
            title="Nhật ký Kiểm toán Anti-Fraud bất biến"
            description="Theo dõi chi tiết từng lần hủy món, in lại tạm tính, mở két tiền không bán (No-Sale) và duyệt PIN Quản lý."
            requiredPlan="PRO"
            currentPlan={user?.goiCuoc || 'STARTER'}
          />
        ) : (
        <div className="overflow-x-auto max-h-80 overflow-y-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-surface-3 text-ink-secondary uppercase sticky top-0">
              <tr>
                <th className="p-2.5">Thời gian</th>
                <th className="p-2.5">Nhân viên</th>
                <th className="p-2.5">Hành động</th>
                <th className="p-2.5">Đối tượng</th>
                <th className="p-2.5">Lý do / Chi tiết</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {auditLogs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="p-6 text-center text-ink-muted">
                    Chưa có bản ghi kiểm toán nào
                  </td>
                </tr>
              ) : (
                auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-surface-3/60">
                    <td className="p-2.5 whitespace-nowrap text-ink-muted font-mono-num">{formatDateTime(log.thoiGianTao)}</td>
                    <td className="p-2.5 font-bold text-ink-primary">{log.tenNV}</td>
                    <td className="p-2.5 font-semibold text-ink-primary">
                      {AUDIT_LABELS[log.hanhDong] || log.hanhDong}
                    </td>
                    <td className="p-2.5 font-mono-num text-[11px] text-ink-secondary">
                      {log.doiTuong} #{log.maDoiTuong}
                    </td>
                    <td className="p-2.5 text-ink-secondary">
                      {log.lyDo || (log.giaTriMoi ? JSON.stringify(log.giaTriMoi) : '—')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        )}
      </div>
      <ConfirmPinModal
        open={confirmCloseOpen}
        mode="confirm"
        danger
        title="Xác nhận chốt ca & đóng băng Z-Report"
        message={selectedCa ? `Xác nhận chốt ca #${selectedCa.maCaThuNgan}? Sau khi chốt sẽ đóng băng Z-Report bất biến.` : ''}
        confirmText="Chốt ca ngay"
        onConfirm={executeDongCa}
        onCancel={() => setConfirmCloseOpen(false)}
      />
    </div>
  )
}
