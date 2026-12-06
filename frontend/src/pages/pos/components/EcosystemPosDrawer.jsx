import { useState, useEffect, useCallback, useRef } from 'react'
import toast from 'react-hot-toast'
import { ecosystemService } from '../../../services/ecosystemService'
import { formatVND, formatDateTime } from '../../../utils/format'

const PLATFORM_BADGE = {
  GRABFOOD: 'bg-status-success-bg text-status-success border border-border-subtle',
  SHOPEEFOOD: 'bg-status-warning-bg text-status-warning border border-border-subtle',
  BEFOOD: 'bg-accent-soft text-accent-soft-text border border-border-subtle',
}

const SERVICE_TYPES = [
  { id: 'BIDA', label: 'Bàn Bida', defaultRate: 65000 },
  { id: 'BOARDGAME', label: 'Boardgame Cafe', defaultRate: 45000 },
  { id: 'COWORKING', label: 'Co-working Space', defaultRate: 50000 },
  { id: 'PHONG_VIP', label: 'Phòng họp / VIP', defaultRate: 120000 },
]

export default function EcosystemPosDrawer({
  isOpen,
  initialTab = 'qr',
  onClose,
  tables = [],
  onRefreshPos,
  onCountsChange,
}) {
  const [tab, setTab] = useState(initialTab)
  const [loading, setLoading] = useState(false)
  const [qrOrders, setQrOrders] = useState([])
  const [aggData, setAggData] = useState({ summary: [], orders: [] })
  const [timeSessions, setTimeSessions] = useState([])
  const [tableQrLink, setTableQrLink] = useState(null)

  const [timerBan, setTimerBan] = useState('')
  const [timerService, setTimerService] = useState('BIDA')
  const [timerRate, setTimerRate] = useState('65000')
  const [busyKey, setBusyKey] = useState('')
  const actionLockRef = useRef(false)

  const runLocked = async (key, fn) => {
    if (actionLockRef.current) return
    actionLockRef.current = true
    setBusyKey(key)
    try {
      await fn()
    } finally {
      actionLockRef.current = false
      setBusyKey('')
    }
  }

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      setTab(initialTab)
    }, 0)
    return () => clearTimeout(t)
  }, [isOpen, initialTab])

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [qrRes, aggRes, tbRes] = await Promise.all([
        ecosystemService.getQrOrders().catch(() => []),
        ecosystemService.getAggregatorOrders().catch(() => ({ summary: [], orders: [] })),
        ecosystemService.getActiveTimeBilling().catch(() => []),
      ])
      const qrList = Array.isArray(qrRes) ? qrRes : []
      const aggOrders = Array.isArray(aggRes?.orders) ? aggRes.orders : []
      const tbList = Array.isArray(tbRes) ? tbRes : []
      setQrOrders(qrList)
      setAggData({ summary: aggRes?.summary || [], orders: aggOrders })
      setTimeSessions(tbList)
      onCountsChange?.({
        qrPending: qrList.filter((q) => ['PENDING_APPROVAL', 'AWAITING_PAYMENT'].includes(q.trangThai)).length,
        aggNew: aggOrders.filter((a) => a.trangThai === 'NEW').length,
        timersRunning: tbList.filter((t) => t.trangThai === 'RUNNING').length,
      })
    } finally {
      setLoading(false)
    }
  }, [onCountsChange])

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      void loadAll()
    }, 0)
    return () => clearTimeout(t)
  }, [isOpen, loadAll])

  if (!isOpen) return null

  const pendingQr = qrOrders.filter((q) => ['PENDING_APPROVAL', 'AWAITING_PAYMENT'].includes(q.trangThai))
  const newAgg = aggData.orders.filter((a) => a.trangThai === 'NEW')
  const runningTimers = timeSessions.filter((t) => t.trangThai === 'RUNNING')

  const handleApproveQr = (maDonQr) =>
    runLocked(`approve:${maDonQr}`, async () => {
      try {
        const res = await ecosystemService.approveQrOrder(maDonQr, { daXacNhanVietQr: true })
        toast.success(res.message || 'Đã duyệt đơn QR!')
        await loadAll()
        await onRefreshPos?.()
      } catch {
        // Interceptor báo lỗi
      }
    })

  const handleRejectQr = (maDonQr) =>
    runLocked(`reject:${maDonQr}`, async () => {
      try {
        const res = await ecosystemService.rejectQrOrder(maDonQr, 'Thu ngân từ chối đơn nghi spam')
        toast.success(res.message || 'Đã từ chối đơn QR!')
        await loadAll()
      } catch {
        // Interceptor báo lỗi
      }
    })

  const handleRotateTableQr = (maBan) =>
    runLocked(`rotate:${maBan}`, async () => {
      try {
        const res = await ecosystemService.rotateTableQr(maBan, { rotateToken: true })
        setTableQrLink(res.tableQr)
        toast.success(res.message)
        await onRefreshPos?.()
      } catch {
        // Interceptor báo lỗi
      }
    })

  const handleSimulateAgg = (pf) =>
    runLocked(`sim:${pf}`, async () => {
      try {
        const res = await ecosystemService.simulateAggregatorOrder(pf)
        toast.success(res.message)
        await loadAll()
      } catch {
        // Interceptor báo lỗi
      }
    })

  const handleAcceptAgg = (maDonSan) =>
    runLocked(`accept:${maDonSan}`, async () => {
      try {
        const res = await ecosystemService.acceptAggregatorOrder(maDonSan)
        toast.success(res.message)
        await loadAll()
        await onRefreshPos?.()
      } catch {
        // Interceptor báo lỗi
      }
    })

  const handleStartTimer = async (e) => {
    e.preventDefault()
    if (!timerBan) {
      toast.error('Vui lòng chọn bàn để bấm giờ!')
      return
    }
    const rate = Number(timerRate)
    if (!Number.isFinite(rate) || rate < 0) {
      toast.error('Đơn giá giờ không được âm!')
      return
    }
    await runLocked('timer:start', async () => {
      try {
        const res = await ecosystemService.startTimeBilling({
          maBan: timerBan,
          loaiDichVu: timerService,
          donGiaTheoGio: rate > 0 ? rate : 60000,
        })
        toast.success(res.message)
        await loadAll()
        await onRefreshPos?.()
      } catch {
        // Interceptor báo lỗi
      }
    })
  }

  const handleStopTimer = (maPhien) =>
    runLocked(`timer:stop:${maPhien}`, async () => {
      try {
        const res = await ecosystemService.stopTimeBilling(maPhien)
        toast.success(res.message)
        await loadAll()
        await onRefreshPos?.()
      } catch {
        // Interceptor báo lỗi
      }
    })

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex justify-end">
      <div className="bg-surface-1 text-ink-primary border-l border-border-subtle w-full max-w-2xl h-full flex flex-col shadow-2xl">
        <div className="p-4 bg-surface-2 border-b border-border-subtle flex items-center justify-between">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0112 16.5c-3.162 0-6.133-.815-8.716-2.247m0 0A9.015 9.015 0 013 12c0-1.605.42-3.113 1.157-4.418" />
              </svg>
              <span>Trung tâm Omnichannel POS (QR • Sàn Giao Hàng • Tính giờ)</span>
            </h3>
            <p className="text-[11px] text-ink-secondary">
              Duyệt đơn QR 1 chạm • Nhận đơn Grab/Shopee/Be không gõ tay • Bấm giờ Bida/Boardgame
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        {/* Tab switcher */}
        <div className="p-3 bg-surface-2 border-b border-border-subtle flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setTab('qr')}
            className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-extrabold cursor-pointer transition-colors ${
              tab === 'qr'
                ? 'bg-accent text-accent-text'
                : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong'
            }`}
          >
            Đơn QR Tại Bàn (<span className="font-mono-num">{pendingQr.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => setTab('agg')}
            className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-extrabold cursor-pointer transition-colors ${
              tab === 'agg'
                ? 'bg-accent text-accent-text'
                : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong'
            }`}
          >
            Sàn Giao Hàng (<span className="font-mono-num">{newAgg.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => setTab('timer')}
            className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-extrabold cursor-pointer transition-colors ${
              tab === 'timer'
                ? 'bg-accent text-accent-text'
                : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong'
            }`}
          >
            Bấm Giờ Bida/Boardgame (<span className="font-mono-num">{runningTimers.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="ml-auto min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-xs font-bold text-ink-primary cursor-pointer transition-colors"
          >
            {loading ? '...' : 'Tải lại'}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {/* TAB 1: QR ORDER */}
          {tab === 'qr' && (
            <>
              {tableQrLink && (
                <div className="p-3.5 rounded-2xl bg-accent-soft border border-border-strong text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-black text-accent-soft-text">
                      Link QR mới của {tableQrLink.tenBan} (Token: <span className="font-mono-num">{tableQrLink.qrToken}</span>)
                    </span>
                    <button
                      type="button"
                      onClick={() => setTableQrLink(null)}
                      className="min-w-[36px] min-h-[36px] text-ink-secondary hover:text-ink-primary font-bold cursor-pointer"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      readOnly
                      value={`${window.location.origin}${tableQrLink.qrPath}`}
                      className="flex-1 min-h-[44px] px-2.5 py-1.5 rounded-lg bg-surface-1 text-ink-primary border border-border-strong font-mono-num text-[11px]"
                    />
                    <a
                      href={tableQrLink.qrPath}
                      target="_blank"
                      rel="noreferrer"
                      className="min-h-[44px] inline-flex items-center px-3 py-1.5 rounded-lg bg-accent text-accent-text font-bold shrink-0"
                    >
                      Mở thử QR ↗
                    </a>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <p className="text-xs font-extrabold text-ink-secondary uppercase">
                  Hàng đợi duyệt đơn QR (Chống phá hoại Lớp 1)
                </p>
                {qrOrders.length === 0 ? (
                  <p className="text-xs text-ink-muted bg-surface-2 border border-border-subtle p-4 rounded-xl text-center">
                    Chưa có đơn QR nào. Bạn có thể tạo link QR bàn bên dưới để khách quét đặt thử!
                  </p>
                ) : (
                  qrOrders.map((q) => {
                    const isPending = ['PENDING_APPROVAL', 'AWAITING_PAYMENT'].includes(q.trangThai)
                    return (
                      <div
                        key={q.maDonQr}
                        className={`p-3.5 rounded-2xl border space-y-2 text-xs ${
                          isPending ? 'bg-accent-soft border-border-strong' : 'bg-surface-2 border-border-subtle opacity-75'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-black text-ink-primary">
                            {q.tenBan || q.maBan} • <span className="font-mono-num">#{q.maDonQr}</span>
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-surface-1 text-ink-primary border border-border-subtle">
                            {q.trangThai === 'PENDING_APPROVAL'
                              ? 'CHỜ DUYỆT 1 CHẠM'
                              : q.trangThai === 'AWAITING_PAYMENT'
                              ? 'CHỜ VIETQR TRƯỚC'
                              : q.trangThai === 'APPROVED'
                              ? `ĐÃ DUYỆT (HĐ #${q.maHoaDonDaTao})`
                              : 'ĐÃ TỪ CHỐI'}
                          </span>
                        </div>
                        <ul className="space-y-0.5 text-ink-primary">
                          {q.danhSachMon.map((m, idx) => (
                            <li key={idx}>
                              • <b>{m.tenMon}</b> ({m.kichThuoc}) <span className="font-mono-num">x{m.soLuong}</span> — <span className="font-mono-num">{formatVND(m.thanhTien)}</span>
                              {m.ghiChu ? <i className="text-ink-secondary"> ({m.ghiChu})</i> : ''}
                            </li>
                          ))}
                        </ul>
                        <div className="flex items-center justify-between pt-1 border-t border-border-subtle">
                          <span className="font-extrabold font-mono-num text-accent">
                            Tổng: {formatVND(q.tongTienTamTinh)}
                            {q.tenKhach ? ` • ${q.tenKhach}` : ''}
                          </span>
                          {isPending && (
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={Boolean(busyKey)}
                                onClick={() => handleRejectQr(q.maDonQr)}
                                className="min-h-[44px] px-3 py-1.5 rounded-xl bg-status-danger-bg hover:opacity-90 text-status-danger font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {busyKey === `reject:${q.maDonQr}` ? 'Đang xử lý...' : 'Từ chối'}
                              </button>
                              <button
                                type="button"
                                disabled={Boolean(busyKey)}
                                onClick={() => handleApproveQr(q.maDonQr)}
                                className="min-h-[44px] px-4 py-1.5 rounded-xl btn btn-primary font-extrabold"
                              >
                                {busyKey === `approve:${q.maDonQr}` ? 'Đang duyệt...' : 'Duyệt đơn QR → Bar'}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })
                )}
              </div>

              <div className="space-y-2 pt-2 border-t border-border-subtle">
                <p className="text-xs font-extrabold text-ink-secondary uppercase">
                  Lấy link / Xoay mã QR động theo bàn (Chống phá hoại Lớp 2)
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {tables.slice(0, 12).map((b) => (
                    <button
                      key={b.maBan}
                      type="button"
                      disabled={Boolean(busyKey)}
                      onClick={() => handleRotateTableQr(b.maBan)}
                      className="min-h-[44px] p-2.5 rounded-xl border border-border-subtle bg-surface-2 hover:bg-surface-3 hover:border-accent text-left text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      <p className="font-extrabold text-ink-primary">{b.tenBan}</p>
                      <p className="text-[10px] text-accent font-semibold">Tạo/Xoay link QR</p>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* TAB 2: AGGREGATOR HUB */}
          {tab === 'agg' && (
            <>
              <div className="flex flex-wrap gap-2">
                {['GRABFOOD', 'SHOPEEFOOD', 'BEFOOD'].map((pf) => (
                  <button
                    key={pf}
                    type="button"
                    disabled={Boolean(busyKey)}
                    onClick={() => handleSimulateAgg(pf)}
                    className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-extrabold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${PLATFORM_BADGE[pf]}`}
                  >
                    + Giả lập đơn {pf}
                  </button>
                ))}
              </div>

              <div className="space-y-2.5">
                {aggData.orders.length === 0 ? (
                  <p className="text-xs text-ink-muted bg-surface-2 border border-border-subtle p-4 rounded-xl text-center">
                    Chưa có đơn từ GrabFood / ShopeeFood / BeFood. Bấm nút phía trên để thử luồng nhận đơn 1 chạm!
                  </p>
                ) : (
                  aggData.orders.map((o) => (
                    <div key={o.maDonSan} className="p-3.5 rounded-2xl border border-border-subtle bg-surface-2 space-y-2 text-xs shadow-xs">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded-md text-[10px] font-black ${PLATFORM_BADGE[o.nenTang] || 'bg-surface-3 text-ink-primary'}`}>
                            {o.nenTang}
                          </span>
                          <span className="font-mono-num font-black text-ink-primary">{o.maDonNgoai}</span>
                        </div>
                        <span className="text-[11px] font-bold font-mono-num text-ink-secondary">{formatDateTime(o.thoiGianTao)}</span>
                      </div>
                      <p className="text-[11px] text-ink-secondary">
                        {o.tenKhach} • {o.tenTaiXe} ({o.bienSoXe})
                      </p>
                      <ul className="text-ink-primary space-y-0.5">
                        {o.danhSachMon.map((m, idx) => (
                          <li key={idx}>
                            • <b>{m.tenMon}</b> ({m.kichThuoc}) <span className="font-mono-num">x{m.soLuong}</span>
                          </li>
                        ))}
                      </ul>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle">
                        <div className="space-x-2 font-mono-num">
                          <span>Hàng: <b>{formatVND(o.tongTienHang)}</b></span>
                          <span className="text-status-danger">Phí sàn: -{formatVND(o.phiChietKhauSan)}</span>
                          <span className="text-status-success font-black">Thực nhận: {formatVND(o.doanhThuThucNhan)}</span>
                        </div>
                        {o.trangThai === 'NEW' ? (
                          <button
                            type="button"
                            disabled={Boolean(busyKey)}
                            onClick={() => handleAcceptAgg(o.maDonSan)}
                            className="min-h-[44px] px-4 py-1.5 rounded-xl btn btn-primary font-extrabold"
                          >
                            {busyKey === `accept:${o.maDonSan}` ? 'Đang nhận...' : 'Nhận đơn vào POS → Bar'}
                          </button>
                        ) : (
                          <span className="px-2.5 py-1 rounded-lg bg-status-success-bg text-status-success font-bold font-mono-num">
                            {o.trangThai} {o.maHoaDonPos ? `• HĐ #${o.maHoaDonPos}` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {/* TAB 3: TIME-BASED BILLING */}
          {tab === 'timer' && (
            <>
              <form onSubmit={handleStartTimer} className="p-4 rounded-2xl bg-surface-2 border border-border-subtle space-y-3 text-xs">
                <p className="font-black text-ink-primary">Bắt đầu tính giờ theo bàn (Bida / Boardgame / Co-working)</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    value={timerBan}
                    onChange={(e) => setTimerBan(e.target.value)}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 text-ink-primary border border-border-strong font-semibold"
                    required
                  >
                    <option value="">-- Chọn bàn/phòng --</option>
                    {tables.map((b) => (
                      <option key={b.maBan} value={b.maBan}>
                        {b.tenBan} ({b.khuVuc})
                      </option>
                    ))}
                  </select>
                  <select
                    value={timerService}
                    onChange={(e) => {
                      const val = e.target.value
                      setTimerService(val)
                      const def = SERVICE_TYPES.find((s) => s.id === val)
                      if (def) setTimerRate(String(def.defaultRate))
                    }}
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 text-ink-primary border border-border-strong font-semibold"
                  >
                    {SERVICE_TYPES.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    step={5000}
                    value={timerRate}
                    onChange={(e) => setTimerRate(e.target.value)}
                    placeholder="VNĐ / giờ"
                    className="min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 text-ink-primary border border-border-strong font-bold font-mono-num"
                  />
                </div>
                <button
                  type="submit"
                  disabled={Boolean(busyKey)}
                  className="min-h-[44px] px-4 py-2 rounded-xl btn btn-primary font-extrabold"
                >
                  {busyKey === 'timer:start' ? 'Đang bắt đầu...' : 'Bấm giờ ngay (Tự cộng phụ thu giờ cao điểm 18h–23h x1.25)'}
                </button>
              </form>

              <div className="space-y-2">
                {timeSessions.map((s) => (
                  <div
                    key={s.maPhien}
                    className={`p-3.5 rounded-2xl border flex flex-wrap items-center justify-between gap-2 text-xs ${
                      s.trangThai === 'RUNNING' ? 'bg-status-success-bg border-border-strong' : 'bg-surface-2 border-border-subtle'
                    }`}
                  >
                    <div>
                      <p className="font-black text-ink-primary">
                        {s.tenBan} • {s.tenDichVu} (<span className="font-mono-num">{formatVND(s.donGiaTheoGio)}</span>/h)
                      </p>
                      <p className="text-[11px] text-ink-secondary">
                        <span className="font-mono-num">{s.soPhutSuDung}</span> phút • Tạm tính: <b className="text-accent font-mono-num">{formatVND(s.tongTienGio)}</b>
                        {s.maHoaDon ? ` • HĐ #${s.maHoaDon}` : ''}
                      </p>
                    </div>
                    {s.trangThai === 'RUNNING' ? (
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() => handleStopTimer(s.maPhien)}
                        className="min-h-[44px] px-4 py-2 rounded-xl bg-status-danger hover:opacity-90 text-white font-extrabold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {busyKey === `timer:stop:${s.maPhien}` ? 'Đang chốt...' : 'Dừng & Cộng vào Bill'}
                      </button>
                    ) : (
                      <span className="px-2.5 py-1 rounded-lg bg-surface-3 text-ink-secondary font-bold font-mono-num">
                        Đã chốt ({formatVND(s.tongTienGio)})
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
