import { useState } from 'react'
import toast from 'react-hot-toast'
import { caService } from '../../../services/caService'
import { useAuthStore } from '../../../store/authStore'
import { formatVND } from '../../../utils/format'
import { printZReportK80 } from '../../../utils/printHelper'
import ConfirmPinModal from '../../../components/ConfirmPinModal'
import DenominationCounterGrid, {
  calcDenominationTotal,
  buildDenominationMap,
} from '../../../components/DenominationCounterGrid'

export { DenominationCounterGrid, calcDenominationTotal, buildDenominationMap }

// [P0/P1] Đối soát MÙ thực sự (Blind Cash Reconciliation) + Bảng đếm mệnh giá + Tiền giữ lại két + In Z-Report K80
export default function DongCaModal({
  isOpen,
  onClose,
  currentShift,
  preCloseWarning = null,
  preCloseCheck = null,
  outboxPendingCount = 0,
  onShiftClosed,
}) {
  const { user } = useAuthStore()
  const [useCounter, setUseCounter] = useState(true)
  const [counts, setCounts] = useState({})
  const [manualCash, setManualCash] = useState('')
  const [tienGiuLaiKet, setTienGiuLaiKet] = useState('')
  const [ghiChuChenhLech, setGhiChuChenhLech] = useState('')
  const [recountNeeded, setRecountNeeded] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [printing, setPrinting] = useState(false)
  const [ketQuaChot, setKetQuaChot] = useState(null)
  const [confirmDongCaOpen, setConfirmDongCaOpen] = useState(false)

  if (!isOpen || (!currentShift && !ketQuaChot)) return null

  const preCheck = preCloseWarning || preCloseCheck || null
  const openOrdersCount = Number(
    preCheck?.soHoaDonDangMo ??
      (Array.isArray(preCheck?.openOrders) ? preCheck.openOrders.length : preCheck?.openOrders) ??
      0
  )
  const parkedCount = Number(preCheck?.soDonLuuTam ?? preCheck?.parkedOrdersCount ?? 0)
  const effectiveOutboxPending = Number(outboxPendingCount || preCheck?.outboxPendingCount || 0)
  const preCheckWarnings = [
    ...(Array.isArray(preCheck?.warnings) ? preCheck.warnings : []),
    ...(Array.isArray(preCheck?.blockingReasons) ? preCheck.blockingReasons : []),
  ]
  const hasPreCloseAlert =
    openOrdersCount > 0 ||
    parkedCount > 0 ||
    Number(preCheck?.soBanChuaDong || 0) > 0 ||
    effectiveOutboxPending > 0 ||
    preCheckWarnings.length > 0

  const maCaHienThi = currentShift?.maCaThuNgan || ketQuaChot?.doiSoat?.maCaThuNgan
  const tongTuMenhGia = calcDenominationTotal(counts)
  const tienThucTeNum = useCounter ? tongTuMenhGia : manualCash === '' ? null : Number(manualCash)

  const handleCloseAndReset = () => {
    setCounts({})
    setManualCash('')
    setTienGiuLaiKet('')
    setGhiChuChenhLech('')
    setRecountNeeded(false)
    setKetQuaChot(null)
    onClose()
  }

  const handlePrintZReport = async (doiSoat) => {
    if (!doiSoat) return
    setPrinting(true)
    try {
      const res = await printZReportK80(doiSoat, {
        tenQuan: user?.tenQuan || '',
        nguoiIn: user?.tenNV || '',
        laBanSao: false,
      })
      if (res?.mode === 'BRIDGE') {
        toast.success(`🖨️ Đã in phiếu chốt ca Z-Report Ca #${doiSoat.maCaThuNgan} (Silent Print)`)
      }
    } finally {
      setPrinting(false)
    }
  }

  const handleDongCa = (e) => {
    e.preventDefault()
    if (outboxPendingCount > 0) {
      toast.error(`Còn ${outboxPendingCount} đơn Offline chưa đồng bộ lên server! Vui lòng đồng bộ trước khi đóng ca.`)
      return
    }
    if (tienThucTeNum === null || Number.isNaN(tienThucTeNum) || tienThucTeNum < 0) {
      toast.error('Vui lòng kiểm đếm và nhập số tiền mặt thực tế (>= 0)!')
      return
    }
    if (recountNeeded && ghiChuChenhLech.trim().length < 10) {
      toast.error('Vui lòng nhập lý do giải trình chênh lệch tối thiểu 10 ký tự để xác nhận lần 2!')
      return
    }
    setConfirmDongCaOpen(true)
  }

  const executeDongCa = async () => {
    setConfirmDongCaOpen(false)
    const chiTietMenhGia = useCounter ? buildDenominationMap(counts) : undefined

    setSubmitting(true)
    try {
      const res = await caService.dongCa(tienThucTeNum, {
        ghiChuChenhLech: ghiChuChenhLech.trim() || undefined,
        chiTietMenhGia: chiTietMenhGia && Object.keys(chiTietMenhGia).length > 0 ? chiTietMenhGia : undefined,
        tienGiuLaiKet: Math.max(0, Number(tienGiuLaiKet || 0)),
        confirmRecount: recountNeeded,
        outboxPendingCount,
      })
      toast.success(res.message || 'Đã chốt ca thành công!')
      setRecountNeeded(false)
      setKetQuaChot(res)
      onShiftClosed()
    } catch (err) {
      if (err?.response?.status === 422 && err?.response?.data?.code === 'BLIND_RECOUNT_REQUIRED') {
        setRecountNeeded(true)
        toast.error(err.response.data.message || 'Số tiền đang chênh lệch! Vui lòng kiểm đếm lại lần 2 và nhập lý do giải trình.')
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />
              </svg>
              <span>Đóng Ca &amp; Kiểm Đếm Tiền Mặt (Blind Drop)</span>
            </h3>
            <p className="text-xs text-ink-secondary">
              Ca <span className="font-mono-num">#{maCaHienThi}</span> • Hệ thống chỉ đối chiếu sau khi bạn xác nhận đếm xong
            </p>
          </div>
          <button
            type="button"
            onClick={handleCloseAndReset}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Sau khi chốt thành công: hiển thị biên bản Z-Report đối chiếu & nút in nhiệt K80 */}
        {ketQuaChot ? (
          <div className="space-y-4">
            <div className="p-4 rounded-2xl bg-status-success-bg border border-border-subtle space-y-2 text-xs text-ink-primary">
              <h4 className="font-extrabold text-sm text-status-success flex items-center gap-1.5">
                <svg className="w-4 h-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span>Biên Bản Chốt Ca (Z-Report) • <span className="font-mono-num">{Number(ketQuaChot.doiSoat?.doanhThu?.soHoaDon || 0)}</span> đơn</span>
              </h4>
              <div className="flex justify-between">
                <span className="text-ink-secondary">Tiền đầu ca:</span>
                <b className="font-mono-num">{formatVND(ketQuaChot.doiSoat?.tienMatDauCa)}</b>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-secondary">Doanh thu tiền mặt:</span>
                <b className="text-status-success font-mono-num">+{formatVND(ketQuaChot.doiSoat?.doanhThu?.tienMat)}</b>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-secondary">Chuyển khoản / Thẻ:</span>
                <b className="font-mono-num">
                  {formatVND(
                    (ketQuaChot.doiSoat?.doanhThu?.chuyenKhoan || 0) +
                      (ketQuaChot.doiSoat?.doanhThu?.the || 0)
                  )}
                </b>
              </div>
              {Number(ketQuaChot.doiSoat?.hoanTien?.tienMat || 0) > 0 && (
                <div className="flex justify-between">
                  <span className="text-ink-secondary">Hoàn tiền mặt sau TT:</span>
                  <b className="text-status-danger font-mono-num">-{formatVND(ketQuaChot.doiSoat.hoanTien.tienMat)}</b>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-ink-secondary">Thu / Chi lặt vặt:</span>
                <b className="font-mono-num">
                  +{formatVND(ketQuaChot.doiSoat?.thuLatVat)} / -
                  {formatVND(ketQuaChot.doiSoat?.chiLatVat)}
                </b>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-secondary">Rút két an toàn (Safe Drop):</span>
                <b className="text-accent font-mono-num">-{formatVND(ketQuaChot.doiSoat?.rutKet || 0)}</b>
              </div>
              <hr className="border-border-subtle" />
              <div className="flex justify-between text-sm">
                <span>Quỹ lý thuyết tại két:</span>
                <b className="font-mono-num">{formatVND(ketQuaChot.doiSoat?.tienMatLyThuyet)}</b>
              </div>
              <div className="flex justify-between text-sm">
                <span>Tiền mặt thực tế kiểm đếm:</span>
                <b className="text-accent font-mono-num">{formatVND(ketQuaChot.doiSoat?.tienMatThucTe)}</b>
              </div>
              <div
                className={`p-2.5 rounded-xl font-extrabold flex justify-between text-sm ${
                  ketQuaChot.doiSoat?.chenhLech === 0
                    ? 'bg-surface-1 text-status-success border border-border-subtle'
                    : 'bg-status-danger-bg text-status-danger border border-border-strong'
                }`}
              >
                <span>Chênh lệch ({ketQuaChot.doiSoat?.trangThai}):</span>
                <span className="font-mono-num">{formatVND(ketQuaChot.doiSoat?.chenhLech)}</span>
              </div>
              {ketQuaChot.soHoaDonDangMo > 0 && (
                <p className="text-status-warning font-semibold pt-1">
                  Lưu ý: Hiện còn <span className="font-mono-num">{ketQuaChot.soHoaDonDangMo}</span> hóa đơn chưa thanh toán chuyển sang ca sau.
                </p>
              )}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                disabled={printing}
                onClick={() => handlePrintZReport(ketQuaChot.doiSoat)}
                className="flex-1 min-h-12 btn btn-primary rounded-xl text-sm font-extrabold"
              >
                {printing ? 'Đang gửi máy in...' : 'In phiếu Z-Report (K80)'}
              </button>
              <button
                type="button"
                onClick={handleCloseAndReset}
                className="px-5 min-h-12 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold rounded-xl text-sm cursor-pointer transition-colors"
              >
                Đóng
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleDongCa} className="space-y-4">
            {hasPreCloseAlert && (
              <div className="p-3 rounded-xl bg-status-danger-bg border border-border-strong text-xs text-status-danger space-y-1">
                <p className="font-extrabold">Cảnh báo trước khi đóng ca (Pre-Close Check):</p>
                {openOrdersCount > 0 && (
                  <p>• Còn {openOrdersCount} hóa đơn/bàn đang mở chưa thanh toán.</p>
                )}
                {parkedCount > 0 && (
                  <p>• Còn {parkedCount} đơn lưu tạm chưa xử lý.</p>
                )}
                {effectiveOutboxPending > 0 && (
                  <p>• Còn {effectiveOutboxPending} đơn offline (Outbox) chưa đồng bộ lên máy chủ.</p>
                )}
                {preCheckWarnings.map((w, idx) => (
                  <p key={idx}>• {typeof w === 'string' ? w : w.message || JSON.stringify(w)}</p>
                ))}
              </div>
            )}

            <div className="bg-status-warning-bg border border-border-subtle rounded-xl p-3 text-xs text-ink-primary">
              <b className="text-status-warning">Chế độ Kiểm tiền mù (Chống gian lận):</b> Hãy đếm chính xác toàn bộ tiền mặt
              trong két theo từng tờ tiền rồi xác nhận. Số chênh lệch sẽ được ghi nhận vào nhật ký kiểm toán.
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setUseCounter(true)}
                className={`flex-1 min-h-[44px] rounded-xl text-xs font-bold border cursor-pointer transition-colors ${
                  useCounter
                    ? 'bg-accent text-accent-text border-accent'
                    : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
                }`}
              >
                Đếm theo mệnh giá tờ
              </button>
              <button
                type="button"
                onClick={() => setUseCounter(false)}
                className={`flex-1 min-h-[44px] rounded-xl text-xs font-bold border cursor-pointer transition-colors ${
                  !useCounter
                    ? 'bg-accent text-accent-text border-accent'
                    : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
                }`}
              >
                Nhập tổng trực tiếp
              </button>
            </div>

            {useCounter ? (
              <DenominationCounterGrid
                counts={counts}
                onChange={setCounts}
                totalLabel="Tổng tiền mặt đã đếm:"
              />
            ) : (
              <div>
                <label className="block text-xs font-bold text-ink-secondary mb-1">
                  Tổng tiền mặt kiểm đếm thực tế (VND) <span className="text-status-danger">*</span>
                </label>
                <input
                  type="number"
                  required
                  min="0"
                  value={manualCash}
                  onChange={(e) => setManualCash(e.target.value)}
                  placeholder="Nhập chính xác số tiền trong két..."
                  className="w-full min-h-12 px-3.5 py-2.5 border border-border-strong bg-surface-1 text-ink-primary rounded-xl text-base font-bold font-mono-num outline-none focus:border-accent"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-ink-secondary mb-1">
                Tiền lẻ giữ lại két cho ca sau (VND)
              </label>
              <input
                type="number"
                min="0"
                step="1000"
                value={tienGiuLaiKet}
                onChange={(e) => setTienGiuLaiKet(e.target.value)}
                data-testid="dongca-tien-giu-lai-ket"
                placeholder="VD: 500000 (để khớp quỹ bàn giao đầu ca sau)"
                className="w-full min-h-11 px-3 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl text-xs font-bold font-mono-num outline-none focus:border-accent"
              />
            </div>

            {recountNeeded && (
              <div className="p-3 rounded-xl bg-status-warning-bg border border-border-strong text-xs text-status-warning font-semibold">
                Số tiền kiểm đếm đang chênh lệch so với sổ quỹ. Vui lòng kiểm tra lại ngăn kéo / tờ tiền kẹt và nhập giải trình (tối thiểu 10 ký tự) để xác nhận lần 2.
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-ink-secondary mb-1">
                {recountNeeded ? 'Lý do giải trình chênh lệch (bắt buộc ≥ 10 ký tự) *' : 'Ghi chú bàn giao / Giải trình (nếu có)'}
              </label>
              <input
                type="text"
                required={recountNeeded}
                value={ghiChuChenhLech}
                onChange={(e) => setGhiChuChenhLech(e.target.value)}
                placeholder={recountNeeded ? 'VD: Đã đếm lại lần 2, hụt do thối nhầm tiền lẻ...' : 'VD: Bàn giao đầy đủ tiền lẻ, không phát sinh bất thường...'}
                className="w-full min-h-11 px-3 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl text-xs outline-none focus:border-accent"
              />
            </div>

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={handleCloseAndReset}
                className="flex-1 min-h-12 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-xl text-xs font-bold text-ink-primary cursor-pointer transition-colors"
              >
                Hủy bỏ
              </button>
              <button
                type="submit"
                disabled={submitting || outboxPendingCount > 0}
                className="flex-1 min-h-12 bg-status-danger hover:opacity-90 text-white rounded-xl text-xs font-extrabold shadow cursor-pointer disabled:opacity-50"
              >
                {submitting ? 'Đang chốt & đối chiếu...' : 'Xác nhận Chốt Ca'}
              </button>
            </div>
          </form>
        )}
      </div>
      <ConfirmPinModal
        open={confirmDongCaOpen}
        mode="confirm"
        danger
        title="Xác nhận Chốt Ca"
        message={`Xác nhận chốt ca với tiền mặt thực tế ${formatVND(tienThucTeNum)}?`}
        confirmText="Chốt ca ngay"
        onConfirm={executeDongCa}
        onCancel={() => setConfirmDongCaOpen(false)}
      />
    </div>
  )
}
