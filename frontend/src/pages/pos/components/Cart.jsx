import { useState, memo } from 'react'
import toast from 'react-hot-toast'
import { formatVND } from '../../../utils/format'
import { getSmartCashSuggestions, buildVietQrEmvcoPayload } from '../../../utils/vietqrEmvco'
import { buildVietQrUrl, getVietQrConfig } from '../../../utils/printHelper'
import { computeFrontendInvoiceTotals } from '../../../utils/invoiceTotals'
import { caService } from '../../../services/caService'
import CartItemList from './CartItemList'

const TRANG_THAI_PHA_CHE_LABEL = {
  ChoPhaChe: 'Chờ pha',
  DangLam: 'Đang pha',
  DaXong: 'Đã xong',
  DaPhucVu: 'Đã phục vụ',
  DaHuy: 'Đã hủy',
}

const PTTT_BADGE = {
  TIEN_MAT: 'Tiền mặt',
  CHUYEN_KHOAN: 'VietQR',
  THE: 'Thẻ',
  VOUCHER: 'Voucher',
  VI_KHACH: 'Ví thành viên',
  VI_DIEN_TU: 'Ví điện tử',
  SAN_GIAO_HANG: 'App Sàn',
}

const Cart = memo(function Cart({
  selectedTable,
  orderType = 'MANG_DI',
  onChangeOrderType,
  tenKhachVangLai = '',
  onChangeTenKhachVangLai,
  cart,
  activeInvoice,
  canPay = true,
  isManager = false,
  onUpdateQty,
  onUpdateNote,
  onSplitItem,
  onCloneItem,
  onEditItem,
  onToggleTakeaway,
  onToggleHoldCourse,
  onRemoveItem,
  onClearCart,
  onHoldOrder,
  onSubmitOrder,
  onQuickCheckout,
  onStartVietQrOrder,
  onOpenSplitBill,
  onPayInvoice,
  onFireCourse,
  firingCourse = false,
  onSimulateVietQr,
  onVoidInvoiceItem,
  onPrintInvoice,
  onPrintLabels,
  onOpenBankConfig,
  customer = null,
  activeHappyHours = [],
  promoCodeInput = '',
  onChangePromoCode,
  diemSuDungInput = '',
  onChangeDiemSuDung,
  promoPreview = null,
  onApplyPromo,
  onClearPromo,
  soTheRung = '',
  onChangeSoTheRung,
  preferVietQrKey = 0,
  upsellSuggestions = [],
  onQuickAddUpsell,
  concurrencyBanner = null,
  onDismissConcurrencyBanner,
  submitting,
  paying,
  feeConfig = {},
}) {
  const [payModeState, setPayModeState] = useState({ qrKey: 0, mode: 'TIEN_MAT' })
  const phuongThucTT =
    preferVietQrKey > 0 && payModeState.qrKey !== preferVietQrKey
      ? 'CHUYEN_KHOAN'
      : payModeState.mode
  const setPhuongThucTT = (mode) => setPayModeState({ qrKey: preferVietQrKey, mode })
  const [cashEntry, setCashEntry] = useState({ key: '', value: '' })
  const [splitState, setSplitState] = useState({
    key: '',
    rows: [
      { phuongThucTT: 'TIEN_MAT', soTien: '' },
      { phuongThucTT: 'CHUYEN_KHOAN', soTien: '' },
    ],
  })

  const invoiceId = activeInvoice?.maHoaDon || ''
  const cashKey = `${invoiceId}|${selectedTable?.maBan || ''}`
  const tienKhachDua = cashEntry.key === cashKey ? cashEntry.value : ''
  const setTienKhachDua = (value) => setCashEntry({ key: cashKey, value })

  const splitRows =
    splitState.key === cashKey
      ? splitState.rows
      : [
          { phuongThucTT: 'TIEN_MAT', soTien: '' },
          { phuongThucTT: 'CHUYEN_KHOAN', soTien: '' },
        ]
  const setSplitRows = (updater) => {
    setSplitState((prev) => {
      const base =
        prev.key === cashKey
          ? prev.rows
          : [
              { phuongThucTT: 'TIEN_MAT', soTien: '' },
              { phuongThucTT: 'CHUYEN_KHOAN', soTien: '' },
            ]
      const next = typeof updater === 'function' ? updater(base) : updater
      return { key: cashKey, rows: next }
    })
  }

  const cartTotals = computeFrontendInvoiceTotals({
    activeInvoice: null,
    cart,
    orderType,
    selectedTable,
    promoPreview: !activeInvoice ? promoPreview : null,
    feeConfig,
  })
  const invoiceTotals = activeInvoice
    ? computeFrontendInvoiceTotals({
        activeInvoice,
        cart: [],
        orderType,
        selectedTable,
        promoPreview,
        feeConfig,
      })
    : null

  const cartTotal = cartTotals.tamTinhMon
  const cartFinalTotal = cartTotals.tongPhaiTra
  const invoiceTotal = invoiceTotals ? invoiceTotals.tamTinhMon : 0
  const daThanhToan = invoiceTotals ? invoiceTotals.daThanhToan : 0
  const conLaiCanThu = invoiceTotals ? invoiceTotals.conLaiCanThu : 0
  const previewAppliesToInvoice =
    Boolean(activeInvoice) &&
    Number(activeInvoice?.tongGiamGia || 0) === 0 &&
    promoPreview &&
    Number(promoPreview.tongGiamGia || 0) > 0

  const renderFeeTaxRows = (totals, testPrefix = 'summary') => {
    if (!totals) return null
    const hasDetails =
      totals.tienPhiPhucVu > 0 ||
      totals.phiDongGoi > 0 ||
      totals.tienThueVAT > 0 ||
      totals.tienLamTron !== 0
    if (!hasDetails) return null
    const vatModeLabel = totals.cachTinhThue === 'EXCLUDED' ? '+VAT' : 'Đã gồm VAT'
    return (
      <div className="space-y-0.5 text-[11px] text-ink-secondary" data-testid={`${testPrefix}-fee-tax-breakdown`}>
        {totals.tienPhiPhucVu > 0 && (
          <div className="flex justify-between">
            <span>Phí phục vụ ({totals.phiPhucVuPhanTram}%):</span>
            <span className="font-semibold font-mono-num text-ink-primary">+{formatVND(totals.tienPhiPhucVu)}</span>
          </div>
        )}
        {totals.phiDongGoi > 0 && (
          <div className="flex justify-between">
            <span>Phí đóng gói:</span>
            <span className="font-semibold font-mono-num text-ink-primary">+{formatVND(totals.phiDongGoi)}</span>
          </div>
        )}
        {totals.tienThueVAT > 0 && (
          <div className="flex justify-between">
            <span>
              Thuế VAT ({totals.thueVATPhanTram}% • {vatModeLabel}):
            </span>
            <span className="font-semibold font-mono-num text-ink-primary">
              {totals.cachTinhThue === 'EXCLUDED' ? `+${formatVND(totals.tienThueVAT)}` : formatVND(totals.tienThueVAT)}
            </span>
          </div>
        )}
        {totals.tienLamTron !== 0 && (
          <div className="flex justify-between">
            <span>Làm tròn:</span>
            <span className="font-semibold font-mono-num text-ink-primary">
              {totals.tienLamTron > 0 ? `+${formatVND(totals.tienLamTron)}` : formatVND(totals.tienLamTron)}
            </span>
          </div>
        )}
      </div>
    )
  }

  const khachHangHienTai = activeInvoice?.khachHang || customer || null
  const diemKhachCo = Math.max(0, Math.floor(Number(khachHangHienTai?.diemTichLuy || 0)))
  const baseForPromo = activeInvoice ? invoiceTotal : cartTotal
  const maxDiemCoTheDoi = Math.min(diemKhachCo, Math.floor(baseForPromo / 1000))
  const diemMuonDoiNum = Math.max(0, Math.floor(Number(diemSuDungInput || 0)))
  const promoCodeSach = promoCodeInput.trim().toUpperCase()

  const cashSuggestions = getSmartCashSuggestions(conLaiCanThu)
  const [unmatchedQrList, setUnmatchedQrList] = useState([])
  const [loadingUnmatched, setLoadingUnmatched] = useState(false)
  const [showUnmatchedQueue, setShowUnmatchedQueue] = useState(false)
  const [resolvingOverpayId, setResolvingOverpayId] = useState(null)
  const [overpayManagerPin, setOverpayManagerPin] = useState('')
  const [voucherManagerPin, setVoucherManagerPin] = useState('')
  const [manualQrProof, setManualQrProof] = useState({ key: '', idChungTu: '', preview: '' })
  const [uploadingManualQr, setUploadingManualQr] = useState(false)

  const manualQrIdChungTu = manualQrProof.key === cashKey ? manualQrProof.idChungTu : ''
  const manualQrPreview = manualQrProof.key === cashKey ? manualQrProof.preview : ''

  const handleUploadManualQrProof = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingManualQr(true)
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error('Không đọc được ảnh'))
        reader.onload = () => resolve(String(reader.result || ''))
        reader.readAsDataURL(file)
      })
      const uploaded = await caService.uploadReceiptPhoto({
        dataUrl,
        mimeType: file.type || 'image/jpeg',
      })
      const idChungTu = uploaded?.idChungTu || uploaded?.id || ''
      setManualQrProof({ key: cashKey, idChungTu, preview: dataUrl })
      toast.success('📷 Đã đính kèm ảnh chụp chuyển khoản!')
    } catch {
      toast.error('Không thể tải ảnh chụp chuyển khoản!')
    } finally {
      setUploadingManualQr(false)
    }
  }

  const handleResolveOverpayment = async (ev, action) => {
    if (!ev?.id) return
    if (action === 'WALLET_CREDITED' && !khachHangHienTai?.maKH) {
      toast.error('Vui lòng chọn Khách hàng thành viên trước khi bảo lưu tiền dư vào ví!')
      return
    }
    if (!isManager && ['CASH_RETURNED', 'WALLET_CREDITED'].includes(action) && !/^\d{4,6}$/.test(overpayManagerPin.trim())) {
      toast.error('Thối tiền mặt hoặc nạp ví từ VietQR chuyển dư yêu cầu mã PIN Quản lý (4–6 số)!')
      return
    }
    setResolvingOverpayId(ev.id)
    try {
      const res = await caService.resolveVietQrOverpayment({
        webhookEventId: ev.id,
        action,
        maKH: action === 'WALLET_CREDITED' ? khachHangHienTai?.maKH : null,
        managerPin: !isManager && overpayManagerPin.trim() ? overpayManagerPin.trim() : null,
      })
      toast.success(res?.message || 'Đã xử lý khoản chuyển khoản dư thành công!')
      setOverpayManagerPin('')
      setUnmatchedQrList((prev) => prev.filter((item) => item.id !== ev.id))
    } catch {
      // Interceptor xử lý lỗi
    } finally {
      setResolvingOverpayId(null)
    }
  }

  const bankConfig = getVietQrConfig()
  const transferMemo = activeInvoice ? `POSHD${activeInvoice.maHoaDon}` : ''
  let emvcoPayload = ''
  let vietQrBankError = ''
  if (bankConfig?.accountNo) {
    try {
      emvcoPayload = buildVietQrEmvcoPayload({
        bankId: bankConfig.bankId,
        accountNo: bankConfig.accountNo,
        amount: conLaiCanThu,
        memo: transferMemo,
      })
    } catch (err) {
      vietQrBankError = err?.message || 'Mã ngân hàng VietQR chưa hợp lệ!'
    }
  }

  const handleLoadUnmatchedQr = async () => {
    setLoadingUnmatched(true)
    setShowUnmatchedQueue(true)
    try {
      const list = await caService.getUnmatchedVietQr(30)
      setUnmatchedQrList(Array.isArray(list) ? list : [])
    } catch {
      setUnmatchedQrList([])
    } finally {
      setLoadingUnmatched(false)
    }
  }

  const handleMatchUnmatchedToCurrent = async (ev) => {
    if (!activeInvoice?.maHoaDon) return
    try {
      const res = await caService.matchUnmatchedVietQr({
        webhookEventId: ev.id,
        maHoaDon: activeInvoice.maHoaDon,
      })
      toast.success(res.message || 'Đã khớp giao dịch ngân hàng thành công!')
      setUnmatchedQrList((prev) => prev.filter((x) => x.id !== ev.id))
    } catch {
      // Interceptor xử lý
    }
  }
  const tienThuaDuKien =
    phuongThucTT === 'TIEN_MAT' && tienKhachDua !== ''
      ? Number(tienKhachDua) - conLaiCanThu
      : null
  const cashInsufficient =
    phuongThucTT === 'TIEN_MAT' && tienKhachDua !== '' && Number(tienKhachDua) < conLaiCanThu

  // Tính toán cho chế độ Thanh toán hỗn hợp (Split Tender)
  const validSplitRows = splitRows
    .map((r) => ({ ...r, soTienNum: Number(r.soTien || 0) }))
    .filter((r) => r.soTienNum > 0)
  const splitEnteredTotal = validSplitRows.reduce((s, r) => s + r.soTienNum, 0)
  const splitRemaining = Math.max(0, Math.round((conLaiCanThu - splitEnteredTotal) * 100) / 100)
  const splitEnough = splitEnteredTotal + 0.01 >= conLaiCanThu && conLaiCanThu > 0

  const vietQrUrl =
    phuongThucTT === 'CHUYEN_KHOAN' && activeInvoice && conLaiCanThu > 0
      ? buildVietQrUrl({ amount: conLaiCanThu, addInfo: transferMemo })
      : null

  return (
    <div className="bg-surface-2 rounded-lg shadow-sm p-4 border border-border-subtle flex flex-col h-full space-y-3">
      {/* Banner cảnh báo ghi đè đồng thời (Optimistic Locking 409 ORDER_CONCURRENT_MODIFIED) */}
      {concurrencyBanner && (
        <div className="p-2.5 rounded-lg bg-status-danger text-white text-xs font-bold flex items-center justify-between gap-2">
          <span>{concurrencyBanner}</span>
          {onDismissConcurrencyBanner && (
            <button
              type="button"
              onClick={onDismissConcurrencyBanner}
              aria-label="Đóng cảnh báo"
              className="min-w-8 min-h-8 px-2 py-0.5 rounded bg-black/20 hover:bg-black/30 cursor-pointer shrink-0"
            >
              ✕
            </button>
          )}
        </div>
      )}

      {/* Nút chuyển nhanh 1 chạm Order Type: Tại bàn / Mang đi / Giao hàng */}
      {onChangeOrderType && (
        <div className="grid grid-cols-3 gap-1 bg-surface-3 p-1 rounded-lg text-[11px] font-bold">
          {[
            { id: 'TAI_QUAN', label: 'Tại bàn' },
            { id: 'MANG_DI', label: 'Mang đi' },
            { id: 'GIAO_HANG', label: 'Giao hàng' },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => onChangeOrderType(opt.id)}
              className={`min-h-11 py-2 px-1.5 rounded-md cursor-pointer transition ${
                (selectedTable ? 'TAI_QUAN' : orderType) === opt.id
                  ? 'bg-accent text-accent-text'
                  : 'text-ink-secondary hover:bg-surface-1 hover:text-ink-primary'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Ô nhập nhanh Tên khách vãng lai in lên tem cốc Takeaway */}
      {!selectedTable && onChangeTenKhachVangLai && (
        <input
          type="text"
          value={tenKhachVangLai}
          onChange={(e) => onChangeTenKhachVangLai(e.target.value)}
          placeholder="Tên khách in tem cốc (VD: Anh Huy)..."
          className="w-full min-h-11 px-3 py-2 rounded-lg border border-border-strong bg-surface-1 text-ink-primary text-xs font-semibold outline-none focus:border-accent"
        />
      )}

      {/* Header Bàn */}
      <div className="flex items-center justify-between border-b border-border-subtle pb-2.5">
        <div>
          <h3 className="font-bold text-base text-ink-primary">
            {selectedTable ? selectedTable.tenBan : 'Đơn Mang Đi (Counter)'}
          </h3>
          <p className="text-xs text-ink-secondary">
            {selectedTable
              ? `Mã: ${selectedTable.maBan} • ${
                  Number(selectedTable.trangThai) === 2 ? 'Đang có khách' : 'Bàn trống'
                }`
              : 'Thanh toán nhanh 1 chạm (F9 / F10) hoặc tạo đơn chờ VietQR'}
          </p>
        </div>
        {cart.length > 0 && (
          <div className="flex items-center gap-2">
            {onHoldOrder && (
              <button
                type="button"
                onClick={onHoldOrder}
                className="min-h-11 px-3.5 py-2 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary text-xs font-semibold cursor-pointer"
                title="Lưu tạm giỏ hàng để phục vụ khách sau (F4)"
              >
                Lưu tạm [F4]
              </button>
            )}
            <button
              type="button"
              onClick={onClearCart}
              className="min-h-11 px-3 py-2 rounded-lg bg-status-danger-bg hover:bg-status-danger/20 text-xs text-status-danger font-semibold cursor-pointer"
            >
              Xóa giỏ
            </button>
          </div>
        )}
      </div>

      {/* Hóa đơn đang mở */}
      {activeInvoice && (
        <div className="p-3 rounded-lg bg-surface-1 border border-border-strong space-y-2.5 text-xs">
          <div className="flex items-center justify-between font-bold text-ink-primary gap-2">
            <span className="flex items-center gap-1.5 flex-wrap">
              {Number(activeInvoice.soThuTuNgay) > 0 && (
                <span className="px-2 py-0.5 rounded bg-ink-primary text-surface-1 font-bold font-mono-num text-xs">
                  SỐ #{String(activeInvoice.soThuTuNgay).padStart(2, '0')}
                </span>
              )}
              <span className="font-mono-num">HĐ #{activeInvoice.maHoaDon}</span>
              {activeInvoice.daInTamTinh && (
                <span className="px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger text-[10px] font-semibold">
                  Đã in tạm tính
                </span>
              )}
            </span>
            <div className="flex items-center gap-2">
              {canPay &&
                onOpenSplitBill &&
                (activeInvoice.danhSachMon || [])
                  .filter((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy')
                  .reduce((s, m) => s + Number(m.soLuong || 1), 0) > 1 && (
                  <button
                    type="button"
                    onClick={onOpenSplitBill}
                    className="min-h-11 px-3.5 py-2 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary text-xs font-semibold cursor-pointer"
                    title="Tách lẻ theo số lượng ly hoặc chuyển ghép món sang bàn khác"
                  >
                    Tách đơn
                  </button>
                )}
              <span className="text-sm font-bold font-mono-num text-accent">
                {formatVND(invoiceTotals?.tongPhaiTra ?? invoiceTotal)}
              </span>
            </div>
          </div>

          <div className="max-h-36 overflow-y-auto divide-y divide-border-subtle pr-1">
            {activeInvoice.danhSachMon?.map((m) => {
              const isVoided = m.daHuy || m.trangThaiPhaChe === 'DaHuy'
              return (
                <div
                  key={m.maCTHD}
                  className={`py-1.5 flex justify-between items-start gap-2 ${
                    isVoided ? 'opacity-50 line-through' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <span className="font-semibold text-ink-primary">
                      {m.tenMon} ({m.kichThuoc}) <span className="font-mono-num">x{m.soLuong}</span>
                    </span>
                    <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-surface-2 border border-border-subtle text-ink-secondary">
                      {TRANG_THAI_PHA_CHE_LABEL[m.trangThaiPhaChe] || m.trangThaiPhaChe}
                    </span>
                    {m.toppings?.length > 0 && (
                      <p className="text-[11px] text-accent">
                        + {m.toppings.map((t) => `${t.tenTopping} (x${t.soLuong})`).join(', ')}
                      </p>
                    )}
                    {m.ghiChu && (
                      <p className="text-[11px] text-ink-muted italic">Ghi chú: {m.ghiChu}</p>
                    )}
                    {isVoided && m.lyDoHuy && (
                      <p className="text-[10px] text-status-danger no-underline">Lý do: {m.lyDoHuy}</p>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-bold font-mono-num text-ink-primary">{formatVND(m.thanhTien)}</span>
                    {!isVoided && canPay && onVoidInvoiceItem && (
                      <button
                        type="button"
                        onClick={() => onVoidInvoiceItem(m)}
                        className={`min-h-11 px-3 py-1.5 rounded-lg font-semibold text-xs cursor-pointer ${
                          (activeInvoice.daInTamTinh || m.trangThaiPhaChe !== 'ChoPhaChe') && !isManager
                            ? 'bg-status-warning-bg text-status-warning border border-status-warning/40'
                            : 'bg-status-danger-bg text-status-danger'
                        }`}
                        title={
                          (activeInvoice.daInTamTinh || m.trangThaiPhaChe !== 'ChoPhaChe') && !isManager
                            ? 'Yêu cầu mã PIN Quản lý / Ca trưởng để phê duyệt hủy món'
                            : 'Hủy món này'
                        }
                      >
                        {(activeInvoice.daInTamTinh || m.trangThaiPhaChe !== 'ChoPhaChe') && !isManager
                          ? 'Hủy (PIN)'
                          : 'Hủy'}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          {invoiceTotals &&
            (invoiceTotals.tienPhiPhucVu > 0 ||
              invoiceTotals.phiDongGoi > 0 ||
              invoiceTotals.tienThueVAT > 0 ||
              invoiceTotals.tienLamTron !== 0) && (
              <div className="p-2 rounded-lg bg-surface-2 border border-border-subtle space-y-1 text-[11px]">
                <div className="flex justify-between text-ink-secondary">
                  <span>Tạm tính món:</span>
                  <span className="font-semibold font-mono-num text-ink-primary">{formatVND(invoiceTotals.tamTinhMon)}</span>
                </div>
                {renderFeeTaxRows(invoiceTotals, 'invoice')}
                <div className="flex justify-between font-bold text-ink-primary border-t border-border-subtle pt-1">
                  <span>Tổng hóa đơn:</span>
                  <span className="font-mono-num">{formatVND(invoiceTotals.tongPhaiTra)}</span>
                </div>
              </div>
            )}

          {/* Nút Báo bếp ra Đợt 2 (Course Firing) nếu hóa đơn có món đang HELD */}
          {onFireCourse &&
            (activeInvoice.danhSachMon || []).some(
              (m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy' && m.fireStatus === 'HELD'
            ) && (
              <button
                type="button"
                disabled={firingCourse}
                onClick={() => onFireCourse(activeInvoice.maHoaDon)}
                className="w-full min-h-11 px-3 py-2 rounded-lg bg-status-warning text-white font-bold text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {firingCourse ? (
                  'Đang báo bếp ra Đợt 2...'
                ) : (
                  <>
                    Báo bếp ra Đợt 2 (
                    {
                      (activeInvoice.danhSachMon || []).filter(
                        (m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy' && m.fireStatus === 'HELD'
                      ).length
                    }{' '}
                    món đang chờ)
                  </>
                )}
              </button>
            )}

          {/* Bảng Chia tiền Hóa đơn (Kiểu 2 Chia đều / Kiểu 3 Số tiền tùy ý — Thanh toán từng phần riêng biệt) */}
          {activeInvoice.danhSachChiaTien?.length > 0 && (
            <div className="p-2.5 rounded-lg bg-surface-2 border border-border-subtle space-y-1.5 text-[11px]">
              <p className="font-bold text-ink-primary">Bảng chia tiền ({activeInvoice.danhSachChiaTien.length} phần):</p>
              {activeInvoice.danhSachChiaTien.map((sh) => (
                <div key={sh.id} className="flex items-center justify-between gap-2 bg-surface-1 px-2 py-1.5 rounded-lg border border-border-subtle">
                  <div>
                    <span className="font-bold text-ink-primary">{sh.nhanChia}</span>
                    <span className="ml-2 font-bold font-mono-num text-accent">{formatVND(sh.soTienPhaiTra)}</span>
                  </div>
                  {sh.trangThai === 'PAID' ? (
                    <span className="px-2 py-0.5 rounded bg-status-success-bg text-status-success font-bold text-[10px]">
                      ĐÃ THU
                    </span>
                  ) : (
                    canPay && (
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={paying}
                          onClick={() =>
                            onPayInvoice({
                              maHoaDon: activeInvoice.maHoaDon,
                              phuongThucTT: 'TIEN_MAT',
                              chiaTienId: sh.id,
                              choPhepThuMotPhan: true,
                            })
                          }
                          className="min-h-11 px-2.5 py-1 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[10px] cursor-pointer"
                        >
                          TM
                        </button>
                        <button
                          type="button"
                          disabled={paying}
                          onClick={() =>
                            onPayInvoice({
                              maHoaDon: activeInvoice.maHoaDon,
                              phuongThucTT: 'CHUYEN_KHOAN',
                              chiaTienId: sh.id,
                              choPhepThuMotPhan: true,
                            })
                          }
                          className="min-h-11 px-2.5 py-1 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[10px] cursor-pointer"
                        >
                          QR
                        </button>
                      </div>
                    )
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Hiển thị lịch sử các khoản đã thu trước (Split / Partial Payment) */}
          {activeInvoice.danhSachThanhToan?.length > 0 && (
            <div className="p-2.5 rounded-lg bg-status-success-bg border border-status-success/30 space-y-1 text-[11px]">
              <p className="font-bold text-status-success">Đã ghi nhận thanh toán 1 phần:</p>
              {activeInvoice.danhSachThanhToan.map((p) => (
                <div key={p.id} className="flex justify-between text-ink-primary">
                  <span>
                    {PTTT_BADGE[p.phuongThucTT] || p.phuongThucTT}{' '}
                    {p.nguonXacNhan?.includes('WEBHOOK') && (
                      <span className="px-1 py-0.5 rounded bg-surface-1 border border-border-subtle text-[9px] font-bold">AUTO</span>
                    )}
                  </span>
                  <b className="font-mono-num">{formatVND(p.soTien)}</b>
                </div>
              ))}
              <div className="pt-1 border-t border-status-success/30 flex justify-between font-bold text-xs text-status-danger">
                <span>Còn lại cần thu:</span>
                <span className="font-mono-num">{formatVND(conLaiCanThu)}</span>
              </div>
            </div>
          )}

          {/* Khu vực Thanh toán (4 chế độ: Tiền mặt / VietQR Auto / Thẻ / Hỗn hợp Split Tender) */}
          {canPay ? (
            <div className="pt-2 border-t border-border-subtle space-y-2.5">
              {/* Khuyến mãi (Happy Hour / Mã giảm giá) & Đổi điểm Loyalty cho Hóa đơn đang mở */}
              {Number(activeInvoice.tongGiamGia || 0) > 0 ? (
                <div className="p-2.5 rounded-lg bg-status-success-bg border border-status-success/30 text-[11px] text-ink-primary space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-status-success">Đã khóa ưu đãi lên hóa đơn (khớp VietQR):</span>
                    {daThanhToan === 0 && onClearPromo && (
                      <button
                        type="button"
                        onClick={onClearPromo}
                        className="px-2 py-0.5 rounded bg-surface-1 hover:bg-status-danger-bg text-status-danger border border-status-danger/30 font-semibold text-[10px] cursor-pointer"
                        title="Gỡ khuyến mãi & hoàn lại điểm tạm giữ trên hóa đơn"
                      >
                        Gỡ ưu đãi
                      </button>
                    )}
                  </div>
                  {Number(activeInvoice.tienGiamKM || 0) > 0 && (
                    <div className="flex justify-between">
                      <span>{activeInvoice.tenKhuyenMai || (activeInvoice.maKhuyenMai ? `KM (${activeInvoice.maKhuyenMai})` : 'Khuyến mãi')}:</span>
                      <b className="font-mono-num">-{formatVND(activeInvoice.tienGiamKM)}</b>
                    </div>
                  )}
                  {Number(activeInvoice.tienGiamDiem || 0) > 0 && (
                    <div className="flex justify-between">
                      <span>Đổi {activeInvoice.diemSuDung} điểm Loyalty:</span>
                      <b className="font-mono-num">-{formatVND(activeInvoice.tienGiamDiem)}</b>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-status-success/30 pt-1 font-bold text-xs">
                    <span>Còn phải thu:</span>
                    <span className="text-status-success font-mono-num">{formatVND(conLaiCanThu)}</span>
                  </div>
                </div>
              ) : (
                onApplyPromo && (
                  <div className="p-2.5 rounded-lg bg-surface-2 border border-border-subtle space-y-2 text-[11px]">
                    {activeHappyHours.length > 0 && !promoCodeSach && (
                      <div className="px-2 py-1 rounded bg-status-warning-bg text-status-warning font-bold">
                        Happy Hour đang tự động áp dụng: {activeHappyHours[0].tenChuongTrinh}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={promoCodeInput}
                        onChange={(e) => onChangePromoCode?.(e.target.value.toUpperCase())}
                        placeholder="Mã giảm giá (VD: CAFE15)..."
                        className="flex-1 min-h-11 px-2.5 py-1 bg-surface-1 text-ink-primary border border-border-strong rounded-lg font-mono-num font-bold uppercase text-xs outline-none focus:border-accent"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          onApplyPromo({
                            tongTamTinh: invoiceTotal,
                            maKhuyenMai: promoCodeSach || null,
                            maKH: khachHangHienTai?.maKH || null,
                            diemSuDung: diemMuonDoiNum,
                          })
                        }
                        className="min-h-11 px-3 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer"
                      >
                        Áp dụng
                      </button>
                      {(promoCodeSach || diemMuonDoiNum > 0 || promoPreview) && onClearPromo && (
                        <button
                          type="button"
                          onClick={onClearPromo}
                          aria-label="Xóa mã giảm giá"
                          className="min-h-11 px-2.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-secondary font-bold cursor-pointer"
                          title="Xóa mã / điểm đang chọn"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                    {diemKhachCo > 0 && (
                      <div className="flex items-center justify-between gap-1.5 bg-accent-soft border border-accent/30 rounded-lg px-2 py-1.5">
                        <span className="font-bold text-accent-soft-text font-mono-num">
                          Có {diemKhachCo} điểm ({formatVND(diemKhachCo * 1000)})
                        </span>
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={0}
                            max={maxDiemCoTheDoi}
                            value={diemSuDungInput}
                            onChange={(e) => onChangeDiemSuDung?.(e.target.value.replace(/\D/g, ''))}
                            placeholder="Điểm đổi"
                            className="w-16 min-h-11 px-1.5 py-0.5 bg-surface-1 text-ink-primary border border-border-strong rounded text-center font-bold font-mono-num text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              onChangeDiemSuDung?.(String(maxDiemCoTheDoi))
                              onApplyPromo({
                                tongTamTinh: invoiceTotal,
                                maKhuyenMai: promoCodeSach || null,
                                maKH: khachHangHienTai?.maKH || null,
                                diemSuDung: maxDiemCoTheDoi,
                              })
                            }}
                            className="min-h-11 px-2.5 py-0.5 rounded bg-accent text-accent-text font-semibold text-[10px] cursor-pointer"
                          >
                            Dùng tối đa
                          </button>
                        </div>
                      </div>
                    )}
                    {previewAppliesToInvoice && (
                      <div className="p-2 rounded-lg bg-status-success-bg border border-status-success/30 text-ink-primary space-y-0.5">
                        {promoPreview.tienGiamKM > 0 && (
                          <div className="flex justify-between">
                            <span>{promoPreview.tenKhuyenMai || promoPreview.maKhuyenMai}:</span>
                            <b className="font-mono-num">-{formatVND(promoPreview.tienGiamKM)}</b>
                          </div>
                        )}
                        {promoPreview.tienGiamDiem > 0 && (
                          <div className="flex justify-between">
                            <span>Đổi {promoPreview.diemSuDung} điểm:</span>
                            <b className="font-mono-num">-{formatVND(promoPreview.tienGiamDiem)}</b>
                          </div>
                        )}
                        <div className="flex justify-between border-t border-status-success/30 pt-1 font-bold text-xs">
                          <span>Còn phải thu sau ưu đãi:</span>
                          <span className="text-status-success font-mono-num">{formatVND(conLaiCanThu)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )
              )}

              <div className="grid grid-cols-4 gap-2">
                {[
                  { id: 'TIEN_MAT', label: 'Mặt' },
                  { id: 'CHUYEN_KHOAN', label: 'VietQR' },
                  { id: 'THE', label: 'Thẻ' },
                  { id: 'HON_HOP', label: 'Hỗn hợp' },
                ].map((pt) => (
                  <button
                    type="button"
                    key={pt.id}
                    onClick={() => setPhuongThucTT(pt.id)}
                    className={`min-h-12 py-2 rounded-lg font-bold text-xs border cursor-pointer transition ${
                      phuongThucTT === pt.id
                        ? 'bg-accent text-accent-text border-accent'
                        : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-strong'
                    }`}
                  >
                    {pt.label}
                  </button>
                ))}
              </div>

              {/* 1. Tiền mặt */}
              {phuongThucTT === 'TIEN_MAT' && (
                <div className="space-y-2">
                  {cashSuggestions.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {cashSuggestions.map((val, idx) => (
                        <button
                          type="button"
                          key={val}
                          onClick={() => setTienKhachDua(String(val))}
                          className={`min-h-12 px-3.5 py-2 rounded-lg text-xs font-bold font-mono-num border cursor-pointer active:translate-y-[1px] ${
                            Number(tienKhachDua) === val
                              ? 'bg-status-success text-white border-status-success'
                              : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-strong'
                          }`}
                        >
                          {idx === 0 ? `Vừa đủ (${val / 1000}k)` : `${val / 1000}k`}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="space-y-2">
                    <input
                      type="number"
                      min="0"
                      value={tienKhachDua}
                      onChange={(e) => setTienKhachDua(e.target.value)}
                      placeholder="Tiền khách đưa (VND)..."
                      className="w-full min-h-12 px-3 py-2 bg-surface-2 text-ink-primary border border-border-strong rounded-lg text-sm font-bold font-mono-num outline-none focus:border-accent"
                    />
                    {tienThuaDuKien !== null && (
                      <div
                        data-testid="cash-change-due"
                        className={`flex items-center justify-between px-3.5 py-2.5 rounded-lg border ${
                          tienThuaDuKien >= 0
                            ? 'bg-status-success-bg border-status-success text-status-success'
                            : 'bg-status-danger-bg border-status-danger text-status-danger'
                        }`}
                      >
                        <span className="text-xs font-bold uppercase tracking-wide">
                          {tienThuaDuKien >= 0 ? 'Tiền thối lại khách' : 'Tiền khách đưa còn thiếu'}
                        </span>
                        <span className="text-xl font-bold font-mono-num">
                          {formatVND(Math.abs(tienThuaDuKien))}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 2. VietQR Động + Auto Webhook */}
              {phuongThucTT === 'CHUYEN_KHOAN' && (
                <div className="bg-surface-2 rounded-lg border border-border-strong p-3 text-center space-y-2">
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-status-success-bg border border-status-success/30 text-status-success text-[10px] font-bold">
                    <span className="w-2 h-2 rounded-full bg-status-success animate-ping" />
                    Tự động chốt đơn khi nhận tiền (SePay / PayOS)
                  </div>
                  {vietQrUrl ? (
                    <>
                      <img
                        src={vietQrUrl}
                        alt="Mã thanh toán VietQR"
                        className="w-40 h-40 mx-auto object-contain rounded-lg bg-white p-1"
                      />
                      <p className="text-[11px] text-ink-secondary">
                        Số tiền: <b className="text-accent font-mono-num">{formatVND(conLaiCanThu)}</b> • ND CK:{' '}
                        <b className="font-mono-num bg-accent-soft text-accent-soft-text px-1.5 py-0.5 rounded">{transferMemo}</b>
                      </p>
                      {emvcoPayload && (
                        <p className="text-[9px] text-status-success font-mono-num truncate" title={emvcoPayload}>
                          EMVCo Napas247 cục bộ sẵn sàng (CRC16: {emvcoPayload.slice(-4)})
                        </p>
                      )}
                    </>
                  ) : (
                    <div className="py-2 space-y-1.5">
                      <p className="text-[11px] text-ink-secondary">
                        Chưa cấu hình STK hiển thị QR (Nội dung CK tự khớp: <b className="font-mono-num">{transferMemo}</b>)
                      </p>
                      {onOpenBankConfig && (
                        <button
                          type="button"
                          onClick={onOpenBankConfig}
                          className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg font-semibold text-xs cursor-pointer"
                        >
                          Cấu hình STK VietQR
                        </button>
                      )}
                    </div>
                  )}

                  {/* [Phân hệ 3 - Trụ cột 2] Hộp thư Khớp tay 1 chạm (Manual Bank Match Queue) cho khách xóa nhầm nội dung CK */}
                  <div className="pt-1 border-t border-border-subtle space-y-1.5 text-left">
                    <button
                      type="button"
                      onClick={handleLoadUnmatchedQr}
                      disabled={loadingUnmatched}
                      className="w-full min-h-11 py-1.5 px-2.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer"
                    >
                      {loadingUnmatched ? 'Đang kiểm tra biến động ngân hàng...' : 'Tiền vừa về chưa khớp (30 phút)'}
                    </button>
                    {showUnmatchedQueue && (
                      <div className="space-y-1 max-h-32 overflow-y-auto">
                        {unmatchedQrList.length === 0 ? (
                          <p className="text-[10px] text-ink-muted italic text-center py-1">
                            Chưa có giao dịch chuyển khoản chưa khớp nào trong 30 phút qua.
                          </p>
                        ) : (
                          unmatchedQrList.map((ev) => (
                            <div
                              key={ev.id}
                              className="p-2 rounded-lg bg-surface-1 border border-border-subtle space-y-1.5 text-[10px]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0">
                                  <p className="font-bold font-mono-num text-status-success">
                                    +{formatVND(ev.soTien)}
                                    {Number(ev.soTienConLai || 0) > 0 && (
                                      <span className="ml-1 text-status-warning">
                                        (Dư: {formatVND(ev.soTienConLai)})
                                      </span>
                                    )}
                                  </p>
                                  <p className="text-ink-secondary truncate">{ev.noiDungCK || ev.maGiaoDichNgoai}</p>
                                </div>
                                {ev.trangThaiXuLy === 'UNMATCHED' && (
                                  <button
                                    type="button"
                                    onClick={() => handleMatchUnmatchedToCurrent(ev)}
                                    className="min-h-11 px-2.5 py-1 rounded bg-status-success text-white font-bold shrink-0 cursor-pointer"
                                  >
                                    Khớp HĐ
                                  </button>
                                )}
                              </div>
                              {(ev.trangThaiXuLyDu === 'PENDING_ACTION' || Number(ev.soTienConLai || 0) > 0) && (
                                <div className="space-y-1 pt-1 border-t border-border-subtle">
                                  {!isManager && (
                                    <input
                                      type="password"
                                      value={overpayManagerPin}
                                      onChange={(e) => setOverpayManagerPin(e.target.value)}
                                      placeholder="PIN Quản lý (bắt buộc cho Thối tiền / Nạp ví)..."
                                      className="w-full min-h-11 px-2 py-1 border border-status-danger/40 rounded bg-surface-2 text-ink-primary text-[10px] font-mono-num"
                                    />
                                  )}
                                  <div className="flex flex-wrap gap-1">
                                    <button
                                      type="button"
                                      disabled={resolvingOverpayId === ev.id}
                                      onClick={() => handleResolveOverpayment(ev, 'CASH_RETURNED')}
                                      className="min-h-11 px-2.5 py-1 rounded bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer disabled:opacity-50"
                                    >
                                      Thối tiền mặt (THOI_CK_DU)
                                    </button>
                                    <button
                                      type="button"
                                      disabled={resolvingOverpayId === ev.id}
                                      onClick={() => handleResolveOverpayment(ev, 'TIP')}
                                      className="min-h-11 px-2.5 py-1 rounded bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer disabled:opacity-50"
                                    >
                                      Ghi nhận Tip
                                    </button>
                                    <button
                                      type="button"
                                      disabled={resolvingOverpayId === ev.id}
                                      onClick={() => handleResolveOverpayment(ev, 'WALLET_CREDITED')}
                                      className="min-h-11 px-2.5 py-1 rounded bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer disabled:opacity-50"
                                    >
                                      Bảo lưu ví khách
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>

                  {/* [Wave 2 — P0-02] Bắt buộc đính kèm ảnh chụp chứng từ khi xác nhận chuyển khoản thủ công (POS_MANUAL_PROVISIONAL) */}
                  <div className="pt-1.5 border-t border-border-subtle text-left space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 min-h-11 px-2.5 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer">
                        <span>
                          {uploadingManualQr
                            ? 'Đang tải ảnh CK...'
                            : manualQrIdChungTu
                            ? 'Đổi ảnh chứng từ CK'
                            : 'Ảnh chụp CK từ khách (Bắt buộc xác nhận tay)'}
                        </span>
                        <input
                          type="file"
                          accept="image/*"
                          capture="environment"
                          data-testid="manual-qr-proof-file"
                          onChange={handleUploadManualQrProof}
                          className="hidden"
                        />
                      </label>
                      {manualQrPreview && (
                        <img
                          src={manualQrPreview}
                          alt="Chứng từ CK"
                          className="w-9 h-9 rounded-lg object-cover border border-status-success"
                        />
                      )}
                    </div>
                    {manualQrIdChungTu && (
                      <p className="text-[10px] text-status-success font-semibold font-mono-num">
                        Đã lưu chứng từ xác nhận tạm: {manualQrIdChungTu}
                      </p>
                    )}
                  </div>

                  {isManager && onSimulateVietQr && conLaiCanThu > 0 && (
                    <button
                      type="button"
                      disabled={paying}
                      onClick={() => onSimulateVietQr(activeInvoice.maHoaDon, conLaiCanThu)}
                      className="w-full min-h-11 py-2 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer"
                    >
                      Giả lập Webhook đã nhận CK ({formatVND(conLaiCanThu)})
                    </button>
                  )}
                </div>
              )}

              {/* 3. Thanh toán Hỗn hợp (Split Tender & Chia đều hóa đơn N người) */}
              {phuongThucTT === 'HON_HOP' && (
                <div className="bg-surface-2 rounded-lg border border-border-subtle p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-ink-secondary text-[11px]">
                      Chia nhiều phương thức (Cần thu: <span className="font-mono-num text-ink-primary">{formatVND(conLaiCanThu)}</span>)
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setSplitRows((prev) => [...prev, { phuongThucTT: 'VOUCHER', soTien: '' }])
                      }
                      className="text-[11px] font-bold text-accent hover:underline cursor-pointer"
                    >
                      + Thêm dòng
                    </button>
                  </div>

                  {/* Chia đều hóa đơn cho N người (Equal Bill Split) */}
                  {conLaiCanThu > 0 && (
                    <div className="flex flex-wrap items-center gap-1 bg-surface-1 border border-border-subtle rounded-lg px-2 py-1.5">
                      <span className="text-[10px] font-bold text-ink-secondary mr-0.5">
                        Chia đều:
                      </span>
                      {[2, 3, 4, 5, 6].map((n) => {
                        const per = Math.floor(conLaiCanThu / n)
                        return (
                          <button
                            type="button"
                            key={n}
                            onClick={() => {
                              const rows = Array.from({ length: n }, (_, idx) => ({
                                phuongThucTT: idx === 0 ? 'TIEN_MAT' : 'CHUYEN_KHOAN',
                                soTien: String(
                                  idx === n - 1 ? conLaiCanThu - per * (n - 1) : per
                                ),
                              }))
                              setSplitRows(rows)
                            }}
                            className="min-h-11 px-2.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[10px] cursor-pointer"
                            title={`Chia đều ${formatVND(conLaiCanThu)} cho ${n} người (~${formatVND(per)}/người)`}
                          >
                            {n} người
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {splitRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <select
                        value={row.phuongThucTT}
                        onChange={(e) =>
                          setSplitRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, phuongThucTT: e.target.value } : r))
                          )
                        }
                        className="min-h-11 px-2 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-[11px] font-bold"
                      >
                        <option value="TIEN_MAT">Tiền mặt</option>
                        <option value="CHUYEN_KHOAN">VietQR</option>
                        <option value="THE">Thẻ EDC</option>
                        <option value="VI_KHACH">Ví thành viên</option>
                        <option value="VI_DIEN_TU">Ví điện tử (MoMo/ZaloPay)</option>
                        <option value="SAN_GIAO_HANG">App Giao hàng</option>
                        <option value="VOUCHER">Voucher</option>
                      </select>
                      <input
                        type="number"
                        min="0"
                        placeholder="Số tiền..."
                        value={row.soTien}
                        onChange={(e) =>
                          setSplitRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, soTien: e.target.value } : r))
                          )
                        }
                        className="flex-1 min-h-11 px-2.5 py-1.5 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-xs font-bold font-mono-num"
                      />
                      {splitRemaining > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setSplitRows((prev) =>
                              prev.map((r, i) =>
                                i === idx
                                  ? { ...r, soTien: String((Number(r.soTien) || 0) + splitRemaining) }
                                  : r
                              )
                            )
                          }
                          className="min-h-11 px-2.5 py-1.5 rounded-lg bg-accent-soft text-accent-soft-text font-bold text-[10px] cursor-pointer shrink-0"
                          title="Điền nhanh phần tiền còn thiếu"
                        >
                          +Đủ
                        </button>
                      )}
                      {splitRows.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setSplitRows((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label="Xóa dòng thanh toán"
                          className="min-h-11 min-w-11 px-1.5 text-status-danger font-bold cursor-pointer"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  ))}

                  {!isManager && splitRows.some((r) => r.phuongThucTT === 'VOUCHER') && (
                    <div className="p-2 rounded-lg bg-status-danger-bg border border-status-danger/40 space-y-1">
                      <label className="block text-[11px] font-bold text-status-danger">
                        Mã PIN Quản lý duyệt Voucher (bắt buộc cho Thu ngân) *
                      </label>
                      <input
                        type="password"
                        inputMode="numeric"
                        autoComplete="off"
                        value={voucherManagerPin}
                        onChange={(e) => setVoucherManagerPin(e.target.value)}
                        data-testid="split-voucher-manager-pin"
                        placeholder="Nhập PIN Quản lý..."
                        className="w-full min-h-11 px-2.5 py-1.5 bg-surface-1 text-ink-primary border border-status-danger/40 rounded-lg text-xs font-bold font-mono-num"
                      />
                    </div>
                  )}

                  {splitEnteredTotal > conLaiCanThu && splitRows.some((r) => r.phuongThucTT === 'TIEN_MAT') && (
                    <div
                      data-testid="split-cash-change-due"
                      className="flex items-center justify-between px-3 py-2 rounded-lg bg-status-success-bg border border-status-success text-status-success"
                    >
                      <span className="text-xs font-bold uppercase tracking-wide">
                        Tiền thối lại khách (Hỗn hợp)
                      </span>
                      <span className="text-xl font-bold font-mono-num">
                        {formatVND(splitEnteredTotal - conLaiCanThu)}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between text-[11px] pt-1 border-t border-border-subtle">
                    <span>Đã nhập: <b className="font-mono-num">{formatVND(splitEnteredTotal)}</b></span>
                    <span className={`font-bold font-mono-num ${splitRemaining <= 0 ? 'text-status-success' : 'text-status-danger'}`}>
                      {splitRemaining <= 0 ? 'Đủ chốt đơn' : `Còn thiếu: ${formatVND(splitRemaining)}`}
                    </span>
                  </div>
                </div>
              )}

              {/* Thanh nút hành động: In Bill / In Tem / Thanh toán (Touch Target 48px–56px) */}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => onPrintInvoice(activeInvoice)}
                  className="min-h-14 px-3.5 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold text-xs cursor-pointer"
                >
                  Bill
                </button>
                {onPrintLabels && (
                  <button
                    type="button"
                    onClick={() => onPrintLabels(activeInvoice)}
                    className="min-h-14 px-3.5 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold text-xs cursor-pointer"
                  >
                    Tem
                  </button>
                )}

                {phuongThucTT === 'HON_HOP' ? (
                  <button
                    type="button"
                    disabled={paying || (conLaiCanThu > 0 && validSplitRows.length === 0)}
                    onClick={() => {
                      const hasVoucher = validSplitRows.some((r) => r.phuongThucTT === 'VOUCHER')
                      if (hasVoucher && !isManager && !voucherManagerPin.trim()) {
                        toast.error('Vui lòng nhập mã PIN Quản lý để duyệt thanh toán bằng VOUCHER!')
                        return
                      }
                      const overCash = Math.max(0, splitEnteredTotal - conLaiCanThu)
                      let cashOverApplied = false
                      const payloadRows = validSplitRows.map((r) => {
                        if (r.phuongThucTT === 'TIEN_MAT' && overCash > 0 && !cashOverApplied) {
                          cashOverApplied = true
                          const netCash = Math.max(0, r.soTienNum - overCash)
                          return {
                            phuongThucTT: r.phuongThucTT,
                            soTien: netCash > 0 ? netCash : r.soTienNum,
                            tienKhachDua: r.soTienNum,
                          }
                        }
                        return {
                          phuongThucTT: r.phuongThucTT,
                          soTien: r.soTienNum,
                        }
                      })
                      onPayInvoice({
                        maHoaDon: activeInvoice.maHoaDon,
                        maKhuyenMai: promoCodeSach || null,
                        diemSuDung: diemMuonDoiNum,
                        thanhToan: payloadRows,
                        choPhepThuMotPhan: !splitEnough && conLaiCanThu > 0,
                        ...(voucherManagerPin.trim() ? { managerPin: voucherManagerPin.trim() } : {}),
                      })
                    }}
                    className="btn btn-primary flex-1 min-h-14 text-sm font-mono-num"
                  >
                    {paying
                      ? 'Đang xử lý...'
                      : conLaiCanThu === 0
                      ? 'Chốt đơn 0đ (Ưu đãi/Điểm)'
                      : splitEnough
                      ? `Thu hỗn hợp & Chốt (${formatVND(splitEnteredTotal)})`
                      : `Thu trước ${formatVND(splitEnteredTotal)} (Chờ QR phần còn lại)`}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={paying || cashInsufficient}
                    onClick={() => {
                      if (phuongThucTT === 'CHUYEN_KHOAN' && conLaiCanThu > 0 && !manualQrIdChungTu) {
                        toast.error('Xác nhận chuyển khoản thủ công bắt buộc đính kèm ảnh chụp chứng từ từ khách!')
                        return
                      }
                      onPayInvoice({
                        maHoaDon: activeInvoice.maHoaDon,
                        phuongThucTT,
                        maKhuyenMai: promoCodeSach || null,
                        diemSuDung: diemMuonDoiNum,
                        tienKhachDua:
                          phuongThucTT === 'TIEN_MAT' && tienKhachDua !== ''
                            ? Number(tienKhachDua)
                            : undefined,
                        ...(phuongThucTT === 'CHUYEN_KHOAN' && manualQrIdChungTu
                          ? { nguonXacNhan: 'POS_MANUAL_PROVISIONAL', idChungTu: manualQrIdChungTu }
                          : {}),
                      })
                    }}
                    className="btn btn-primary flex-1 min-h-14 text-sm font-mono-num"
                  >
                    {paying
                      ? 'Đang thu tiền...'
                      : conLaiCanThu === 0
                      ? 'Chốt đơn 0đ (Ưu đãi/Điểm)'
                      : phuongThucTT === 'CHUYEN_KHOAN'
                      ? `Xác nhận tay (${formatVND(conLaiCanThu)})`
                      : `Thanh toán (${formatVND(conLaiCanThu)})`}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-status-warning italic border-t border-border-subtle pt-2">
              Chỉ Thu ngân / Quản lý mới có quyền thanh toán hóa đơn.
            </p>
          )}
        </div>
      )}

      {/* Danh sách món mới trong giỏ (Tách sub-component bọc React.memo chống re-render khi gõ tiền/khuyến mãi) */}
      <CartItemList
        cart={cart}
        onUpdateQty={onUpdateQty}
        onUpdateNote={onUpdateNote}
        onSplitItem={onSplitItem}
        onCloneItem={onCloneItem}
        onEditItem={onEditItem}
        onToggleTakeaway={onToggleTakeaway}
        onToggleHoldCourse={onToggleHoldCourse}
        onRemoveItem={onRemoveItem}
      />

      {/* Footer gửi Order & Counter 1-Tap Quick Checkout */}
      <div className="border-t border-border-subtle pt-3 space-y-2">
        <div className="space-y-1">
          <div className="flex justify-between items-center">
            <span className="text-xs font-bold text-ink-secondary">
              Tạm tính giỏ (<span className="font-mono-num">{cart.reduce((s, i) => s + i.soLuong, 0)}</span> ly):
            </span>
            <span className="text-sm font-bold font-mono-num text-ink-primary">{formatVND(cartTotal)}</span>
          </div>
          {renderFeeTaxRows(cartTotals, 'cart')}
          <div className="flex justify-between items-center pt-0.5">
            <span className="text-xs font-bold text-ink-primary">Tổng thanh toán giỏ:</span>
            <span className="text-xl font-bold font-mono-num text-accent" data-testid="cart-final-total">
              {formatVND(cartFinalTotal)}
            </span>
          </div>
        </div>

        {!activeInvoice && cart.length > 0 && onApplyPromo && canPay && (
          <div className="p-2 rounded-lg bg-surface-1 border border-border-subtle space-y-1.5 text-[11px]">
            {activeHappyHours.length > 0 && !promoCodeSach && (
              <div className="px-2 py-1 rounded bg-status-warning-bg text-status-warning font-bold">
                Happy Hour tự động: {activeHappyHours[0].tenChuongTrinh}
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={promoCodeInput}
                onChange={(e) => onChangePromoCode?.(e.target.value.toUpperCase())}
                placeholder="Mã giảm giá (nếu có)..."
                className="flex-1 min-h-11 px-2.5 py-1 bg-surface-2 text-ink-primary border border-border-strong rounded-lg font-mono-num font-bold uppercase text-xs outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() =>
                  onApplyPromo({
                    tongTamTinh: cartTotal,
                    maKhuyenMai: promoCodeSach || null,
                    maKH: customer?.maKH || null,
                    diemSuDung: diemMuonDoiNum,
                  })
                }
                className="min-h-11 px-3 py-1 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer"
              >
                Kiểm tra
              </button>
            </div>
            {diemKhachCo > 0 && (
              <div className="flex items-center justify-between gap-1.5 bg-accent-soft border border-accent/30 rounded-lg px-2 py-1.5">
                <span className="font-bold text-accent-soft-text font-mono-num">
                  Đổi điểm ({diemKhachCo}đ = {formatVND(diemKhachCo * 1000)})
                </span>
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min={0}
                    max={maxDiemCoTheDoi}
                    value={diemSuDungInput}
                    onChange={(e) => onChangeDiemSuDung?.(e.target.value.replace(/\D/g, ''))}
                    placeholder="0"
                    className="w-14 min-h-11 px-1 py-0.5 bg-surface-1 text-ink-primary border border-border-strong rounded text-center font-bold font-mono-num text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      onChangeDiemSuDung?.(String(maxDiemCoTheDoi))
                      onApplyPromo({
                        tongTamTinh: cartTotal,
                        maKhuyenMai: promoCodeSach || null,
                        maKH: customer?.maKH || null,
                        diemSuDung: maxDiemCoTheDoi,
                      })
                    }}
                    className="min-h-11 px-2.5 py-0.5 rounded bg-accent text-accent-text font-semibold text-[10px] cursor-pointer"
                  >
                    Max
                  </button>
                </div>
              </div>
            )}
            {promoPreview && promoPreview.tongGiamGia > 0 && (
              <div className="flex justify-between font-bold font-mono-num text-status-success bg-status-success-bg px-2 py-1 rounded-lg border border-status-success/30">
                <span>Giảm ưu đãi/điểm: -{formatVND(promoPreview.tongGiamGia)}</span>
                <span>Thu: {formatVND(promoPreview.tongSauGiam)}</span>
              </div>
            )}
          </div>
        )}

        {upsellSuggestions.length > 0 && onQuickAddUpsell && (
          <div className="bg-surface-1 border border-border-subtle rounded-lg p-2 space-y-1.5">
            <p className="text-[10px] font-bold uppercase text-ink-secondary">
              AI Smart Upsell — Gợi ý bán kèm 1 chạm
            </p>
            <div className="flex flex-wrap gap-1.5">
              {upsellSuggestions.slice(0, 3).map((u) => (
                <button
                  key={u.maMon}
                  type="button"
                  onClick={() => onQuickAddUpsell(u)}
                  className="min-h-11 px-2.5 py-1.5 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-left text-[11px] font-bold text-ink-primary cursor-pointer transition"
                  title={u.lyDo}
                >
                  {u.badgeText}
                  {u.dangGiamGiaBanh && (
                    <span className="ml-1 px-1 py-0.5 rounded bg-status-danger text-white text-[9px] font-mono-num">
                      -{u.phanTramGiam}%
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {!activeInvoice && cart.length > 0 && onChangeSoTheRung && (
          <div className="flex items-center justify-between gap-2 bg-surface-1 border border-border-subtle rounded-lg px-2.5 py-1.5 text-xs">
            <span className="font-bold text-ink-secondary shrink-0">Thẻ rung / STT:</span>
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={999}
                value={soTheRung}
                onChange={(e) => onChangeSoTheRung(e.target.value.replace(/\D/g, '').slice(0, 3))}
                placeholder="Tự động 01→99"
                className="w-28 min-h-11 px-2 py-1 bg-surface-2 text-ink-primary border border-border-strong rounded-lg text-xs font-bold font-mono-num text-center"
              />
              {soTheRung && (
                <button
                  type="button"
                  onClick={() => onChangeSoTheRung('')}
                  aria-label="Xóa số thẻ rung"
                  className="min-h-11 min-w-11 text-ink-muted hover:text-status-danger font-bold px-1 cursor-pointer"
                  title="Xóa để tự động đánh số 01→99"
                >
                  ✕
                </button>
              )}
            </div>
          </div>
        )}

        {!selectedTable && !activeInvoice && canPay && onQuickCheckout && (
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => onQuickCheckout('TIEN_MAT')}
              disabled={submitting || paying || cart.length === 0}
              className="btn btn-primary min-h-14 px-3 text-sm"
              title="Bán nhanh 2 chạm: Thu tiền mặt vừa đủ, tự in bill + tem + đá két RJ11 (Phím tắt F9)"
            >
              Tiền mặt nhanh [F9]
            </button>
            <button
              type="button"
              aria-label="📱 VietQR"
              onClick={() => (onStartVietQrOrder ? onStartVietQrOrder() : onSubmitOrder())}
              disabled={submitting || paying || cart.length === 0}
              className="min-h-14 px-3 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              title="Tạo đơn và hiện mã VietQR chờ Webhook ngân hàng tự động xác nhận (Phím tắt F10)"
            >
              Tạo QR chờ tiền [F10]
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={onSubmitOrder}
          disabled={submitting || cart.length === 0}
          className={
            !selectedTable && !activeInvoice && canPay && onQuickCheckout
              ? 'w-full min-h-14 px-3 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
              : activeInvoice && canPay
              ? 'w-full min-h-14 px-3 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
              : 'btn btn-primary w-full min-h-14 text-sm'
          }
        >
          {submitting
            ? 'Đang xử lý & trừ kho...'
            : activeInvoice
            ? '+ Gọi thêm món vào Hóa đơn này'
            : selectedTable
            ? 'Gửi Pha chế (Trả tiền sau tại bàn)'
            : 'Tạo đơn chờ thanh toán / Quét VietQR Auto'}
        </button>
      </div>
    </div>
  )
})

export default Cart
