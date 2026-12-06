import { useState, useEffect, memo } from 'react'
import toast from 'react-hot-toast'
import { banService } from '../../../services/banService'
import { orderService } from '../../../services/orderService'
import { formatVND } from '../../../utils/format'
import ConfirmPinModal from '../../../components/ConfirmPinModal'

const TableMap = memo(function TableMap({
  tables,
  selectedTable,
  onSelectTable,
  onRefresh,
  userRole,
  onConcurrentModified,
}) {
  const areas = ['Tất cả', ...new Set(tables.map((t) => t.khuVuc || 'Khu chính'))]
  const [activeArea, setActiveArea] = useState('Tất cả')
  const [showAddModal, setShowAddModal] = useState(false)
  const [showMoveModal, setShowMoveModal] = useState(false)
  const [showMergeModal, setShowMergeModal] = useState(false)
  const [targetMaBan, setTargetMaBan] = useState('')
  const [mergeTargetMaBan, setMergeTargetMaBan] = useState('')
  const [newBan, setNewBan] = useState({ maBan: '', tenBan: '', khuVuc: 'Khu chính' })
  const [loading, setLoading] = useState(false)
  const [reservedTableConfirm, setReservedTableConfirm] = useState(null)
  const [cleaningConfirm, setCleaningConfirm] = useState(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])

  const filtered =
    activeArea === 'Tất cả'
      ? tables
      : tables.filter((t) => (t.khuVuc || 'Khu chính') === activeArea)

  const servingTables = tables.filter((t) => Number(t.trangThai) === 2)
  const servingCount = servingTables.length
  const otherServingTables = servingTables.filter((t) => t.maBan !== selectedTable?.maBan)
  const cleaningTables = tables.filter((t) => Number(t.trangThai) === 3)
  const cleaningCount = cleaningTables.length
  const emptyTables = tables.filter((t) => Number(t.trangThai) !== 2)
  const trulyEmptyCount = tables.filter((t) => Number(t.trangThai) === 1).length

  const handleToggleTableStatus = async (maBan, trangThaiMoi) => {
    setLoading(true)
    try {
      const res = await banService.doiTrangThai(maBan, trangThaiMoi)
      toast.success(res.message || 'Đã cập nhật trạng thái bàn!')
      if (onRefresh) await onRefresh()
      if (selectedTable?.maBan === maBan) {
        onSelectTable({ ...selectedTable, trangThai: trangThaiMoi })
      }
    } catch {
      // Interceptor xử lý
    } finally {
      setLoading(false)
    }
  }

  const handleCreateBan = async (e) => {
    e.preventDefault()
    setLoading(true)
    try {
      await banService.create(newBan)
      toast.success('Thêm bàn mới thành công!')
      setShowAddModal(false)
      setNewBan({ maBan: '', tenBan: '', khuVuc: 'Khu chính' })
      if (onRefresh) onRefresh()
    } catch {
      // Interceptor xử lý lỗi
    } finally {
      setLoading(false)
    }
  }

  const handleMoveTable = async (e) => {
    e.preventDefault()
    if (!selectedTable || !targetMaBan) return
    setLoading(true)
    try {
      const res = await banService.chuyenBan({
        fromMaBan: selectedTable.maBan,
        toMaBan: targetMaBan,
      })
      toast.success(res.message || 'Chuyển bàn thành công!')
      setShowMoveModal(false)
      const destTable = tables.find((t) => t.maBan === targetMaBan)
      if (onRefresh) await onRefresh()
      if (destTable) onSelectTable({ ...destTable, trangThai: 2 })
    } catch (err) {
      const status = err?.response?.status
      const maLoi = err?.response?.data?.maLoi || err?.response?.data?.code
      if (status === 409 && maLoi === 'DEST_TABLE_CLEANING') {
        const destTable = tables.find((t) => t.maBan === targetMaBan) || null
        setCleaningConfirm({
          fromMaBan: selectedTable.maBan,
          toMaBan: targetMaBan,
          destTable,
          message:
            err.response?.data?.message ||
            `${destTable?.tenBan || targetMaBan} đang ở trạng thái Chờ dọn! Xác nhận chuyển bàn và nhận khách ngay?`,
        })
      }
    } finally {
      setLoading(false)
    }
  }

  const handleMergeTable = async (e) => {
    e.preventDefault()
    if (!selectedTable || !mergeTargetMaBan) return
    setLoading(true)
    const destTableObj = tables.find((t) => t.maBan === mergeTargetMaBan)
    try {
      let destVersion = destTableObj?.hoaDonHienTai?.version ?? null
      if ((destVersion === null || destVersion === undefined) && Number(destTableObj?.trangThai) === 2) {
        try {
          const destInvoice = destTableObj?.maHoaDonMo
            ? await orderService.getById(destTableObj.maHoaDonMo)
            : await orderService.getByTable(mergeTargetMaBan)
          destVersion = destInvoice?.version ?? null
        } catch {
          // Để server xác thực lại nếu không tải được version trước
        }
      }
      const res = await banService.gopBan({
        fromMaBan: selectedTable.maBan,
        toMaBan: mergeTargetMaBan,
        expectedVersion: destVersion,
      })
      toast.success(res.message || 'Gộp bàn thành công!')
      setShowMergeModal(false)
      if (onRefresh) await onRefresh()
      if (destTableObj) onSelectTable({ ...destTableObj, trangThai: 2 })
    } catch (err) {
      const status = err?.response?.status
      const maLoi = err?.response?.data?.maLoi || err?.response?.data?.code
      if (status === 409 && maLoi === 'ORDER_CONCURRENT_MODIFIED') {
        setShowMergeModal(false)
        if (typeof onConcurrentModified === 'function') {
          await onConcurrentModified(err, destTableObj?.tenBan || mergeTargetMaBan)
        } else {
          toast.error(err.response?.data?.message || 'Hóa đơn bàn đích vừa được cập nhật, vui lòng thử lại!')
          if (onRefresh) await onRefresh()
        }
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="bg-surface-2 rounded-lg shadow-sm p-4 border border-border-subtle space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          {areas.map((area) => (
            <button
              type="button"
              key={area}
              onClick={() => setActiveArea(area)}
              className={`min-h-12 px-3.5 py-2 rounded-lg text-xs font-bold transition cursor-pointer border ${
                activeArea === area
                  ? 'bg-accent text-accent-text border-accent'
                  : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border-border-strong'
              }`}
            >
              {area}
            </button>
          ))}
          <button
            type="button"
            onClick={() => onSelectTable(null)}
            className={`min-h-12 px-3.5 py-2 rounded-lg text-xs font-bold border transition cursor-pointer inline-flex items-center gap-1.5 ${
              selectedTable === null
                ? 'bg-ink-primary text-surface-1 border-ink-primary'
                : 'bg-surface-1 text-ink-primary border-border-strong hover:bg-surface-3'
            }`}
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 10.5V6a3.75 3.75 0 1 0-7.5 0v4.5m11.356-1.993 1.263 12c.07.665-.45 1.243-1.119 1.243H4.25a1.125 1.125 0 0 1-1.12-1.243l1.264-12A1.125 1.125 0 0 1 5.513 7.5h12.974c.576 0 1.059.435 1.119 1.007Z" />
            </svg>
            <span>Mang đi [F2]</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold font-mono-num text-status-success">
            <span className="w-2.5 h-2.5 rounded-full bg-status-success" />
            Trống ({trulyEmptyCount})
          </span>
          <span className="inline-flex items-center gap-1.5 font-semibold font-mono-num text-status-warning">
            <span className="w-2.5 h-2.5 rounded-full bg-status-warning" />
            Có khách ({servingCount})
          </span>
          {cleaningCount > 0 && (
            <span className="inline-flex items-center gap-1.5 font-semibold font-mono-num text-ink-secondary">
              <span className="w-2.5 h-2.5 rounded-full bg-border-strong" />
              Chờ dọn ({cleaningCount})
            </span>
          )}

          {selectedTable && Number(selectedTable.trangThai) === 3 && (
            <button
              type="button"
              disabled={loading}
              onClick={() => handleToggleTableStatus(selectedTable.maBan, 1)}
              className="btn btn-primary min-h-12 px-3.5 py-2 text-xs"
            >
              Đã dọn xong ({selectedTable.tenBan})
            </button>
          )}

          {selectedTable && Number(selectedTable.trangThai) === 1 && (
            <button
              type="button"
              disabled={loading}
              onClick={() => handleToggleTableStatus(selectedTable.maBan, 3)}
              className="min-h-12 px-3.5 py-2 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold cursor-pointer transition"
              title="Đánh dấu bàn đang chờ nhân viên dọn dẹp trước khi đón khách mới"
            >
              Báo chờ dọn
            </button>
          )}

          {selectedTable && Number(selectedTable.trangThai) === 2 && emptyTables.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setTargetMaBan(emptyTables[0]?.maBan || '')
                setShowMoveModal(true)
              }}
              className="min-h-12 px-3.5 py-2 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold cursor-pointer transition"
            >
              Chuyển bàn
            </button>
          )}

          {selectedTable && Number(selectedTable.trangThai) === 2 && otherServingTables.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setMergeTargetMaBan(otherServingTables[0]?.maBan || '')
                setShowMergeModal(true)
              }}
              className="min-h-12 px-3.5 py-2 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold cursor-pointer transition"
            >
              Gộp bàn
            </button>
          )}

          {Number(userRole) === 1 && (
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="min-h-12 px-3.5 py-2 bg-surface-1 hover:bg-surface-3 text-ink-primary border border-border-strong rounded-lg font-semibold cursor-pointer transition"
            >
              + Thêm bàn
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Làm mới sơ đồ bàn"
            className="min-h-12 min-w-12 px-3 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-lg font-bold text-ink-primary cursor-pointer inline-flex items-center justify-center"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2.5">
        {filtered.map((ban) => {
          const st = Number(ban.trangThai)
          const isServing = st === 2
          const isCleaning = st === 3
          const isReserved = st === 4
          const isSelected = selectedTable?.maBan === ban.maBan

          const dwellMins =
            isServing && ban.thoiGianMoBan
              ? Math.max(1, Math.floor((nowMs - new Date(ban.thoiGianMoBan).getTime()) / 60000))
              : 0
          const idleSinceLastOrderMins =
            isServing && ban.lastOrderAt
              ? Math.max(0, Math.floor((nowMs - new Date(ban.lastOrderAt).getTime()) / 60000))
              : 0
          const dwellBadgeCls =
            dwellMins > 90 || idleSinceLastOrderMins > 30
              ? 'bg-status-danger text-white'
              : dwellMins >= 45
              ? 'bg-status-warning text-white'
              : 'bg-status-success text-white'

          const kdsTotal = Number(ban.kdsProgress?.tongMon || 0)
          const kdsDone = Number(ban.kdsProgress?.daXong || 0)
          const resv = ban.upcomingReservation || null
          const resvTime = resv?.thoiGianDen
            ? new Date(resv.thoiGianDen).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })
            : ''

          const handleClickTable = () => {
            if (!isServing && resv) {
              setReservedTableConfirm({ ban, resv, resvTime })
              return
            }
            onSelectTable(ban)
          }

          return (
            <div
              key={ban.maBan}
              onClick={handleClickTable}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && handleClickTable()}
              className={`p-3 rounded-lg border text-left transition flex flex-col justify-between min-h-[104px] cursor-pointer ${
                isSelected ? 'ring-2 ring-accent border-accent' : ''
              } ${
                isServing
                  ? 'bg-status-warning-bg border-status-warning/50 text-ink-primary hover:bg-surface-3'
                  : isCleaning
                  ? 'bg-surface-3 border-border-strong border-dashed text-ink-secondary hover:bg-surface-1'
                  : isReserved
                  ? 'bg-accent-soft border-accent/50 text-ink-primary hover:bg-surface-3'
                  : 'bg-status-success-bg border-status-success/40 text-ink-primary hover:bg-surface-3'
              }`}
            >
              <div className="flex items-center justify-between w-full gap-1">
                <span className="font-bold text-sm truncate">
                  {ban.tenBan}
                  {isServing && Number(ban.soKhach) > 0 && (
                    <span className="ml-1 text-[11px] font-semibold font-mono-num text-ink-secondary">
                      ({ban.soKhach})
                    </span>
                  )}
                </span>
                {isServing && dwellMins > 0 ? (
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold font-mono-num shrink-0 ${dwellBadgeCls}`}>
                    {dwellMins}p
                  </span>
                ) : (
                  <span
                    className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                      isServing
                        ? 'bg-status-warning animate-pulse'
                        : isCleaning
                        ? 'bg-border-strong'
                        : isReserved
                        ? 'bg-accent'
                        : 'bg-status-success'
                    }`}
                  />
                )}
              </div>

              <div className="mt-1.5 space-y-1">
                {resv && (
                  <p className="text-[10px] font-bold font-mono-num px-1.5 py-0.5 rounded bg-accent text-accent-text truncate">
                    {resvTime} - {resv.tenKhach} ({resv.soKhach})
                  </p>
                )}

                {isServing ? (
                  <div className="space-y-0.5">
                    {ban.tongTamTinh > 0 && (
                      <p className="text-xs font-bold font-mono-num text-ink-primary">{formatVND(ban.tongTamTinh)}</p>
                    )}
                    {kdsTotal > 0 && (
                      <p className="text-[10px] font-semibold font-mono-num text-ink-secondary">
                        {kdsDone}/{kdsTotal} món đã ra
                      </p>
                    )}
                  </div>
                ) : isCleaning ? (
                  <div className="flex items-center justify-between gap-1 pt-0.5">
                    <span className="text-[11px] font-bold text-ink-secondary">Chờ dọn</span>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={(e) => {
                        e.stopPropagation()
                        handleToggleTableStatus(ban.maBan, 1)
                      }}
                      className="min-h-11 px-2.5 py-1 rounded-lg bg-status-success text-white text-[10px] font-bold cursor-pointer"
                    >
                      Đã dọn
                    </button>
                  </div>
                ) : isReserved ? (
                  <p className="text-xs font-bold text-accent-soft-text">Đã đặt trước</p>
                ) : (
                  <p className="text-xs font-semibold text-status-success">Bàn trống</p>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* Modal Chuyển bàn */}
      {showMoveModal && selectedTable && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-sm w-full p-6 shadow-md space-y-4">
            <h3 className="font-bold text-base text-ink-primary">
              Chuyển từ {selectedTable.tenBan} sang bàn trống
            </h3>
            <p className="text-xs text-ink-secondary">
              Màn hình Quầy Pha Chế (Barista) và Phục vụ sẽ tự động cập nhật số bàn mới.
            </p>
            <form onSubmit={handleMoveTable} className="space-y-3">
              <select
                value={targetMaBan}
                onChange={(e) => setTargetMaBan(e.target.value)}
                className="w-full min-h-11 px-3 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-sm font-semibold"
              >
                {emptyTables.map((b) => (
                  <option key={b.maBan} value={b.maBan}>
                    {b.tenBan} ({b.khuVuc})
                  </option>
                ))}
              </select>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowMoveModal(false)}
                  className="flex-1 min-h-11 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-lg text-xs font-semibold cursor-pointer text-ink-primary"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="btn btn-primary flex-1 min-h-11 text-xs"
                >
                  {loading ? 'Đang chuyển...' : 'Xác nhận chuyển'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Gộp bàn (Merge Table) */}
      {showMergeModal && selectedTable && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-sm w-full p-6 shadow-md space-y-4">
            <h3 className="font-bold text-base text-ink-primary">
              Gộp {selectedTable.tenBan} vào bàn khác
            </h3>
            <p className="text-xs text-ink-secondary">
              Toàn bộ món & khoản thanh toán của <b>{selectedTable.tenBan}</b> sẽ được gộp vào hóa đơn của bàn đích và trả trống {selectedTable.tenBan}.
            </p>
            <form onSubmit={handleMergeTable} className="space-y-3">
              <select
                value={mergeTargetMaBan}
                onChange={(e) => setMergeTargetMaBan(e.target.value)}
                className="w-full min-h-11 px-3 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-sm font-semibold"
              >
                {otherServingTables.map((b) => (
                  <option key={b.maBan} value={b.maBan}>
                    {b.tenBan} ({b.khuVuc}) — {formatVND(b.tongTamTinh || 0)}
                  </option>
                ))}
              </select>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowMergeModal(false)}
                  className="flex-1 min-h-11 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-lg text-xs font-semibold cursor-pointer text-ink-primary"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="btn btn-primary flex-1 min-h-11 text-xs"
                >
                  {loading ? 'Đang gộp...' : 'Xác nhận gộp bàn'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Thêm Bàn mới dành cho Quản lý */}
      {showAddModal && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-sm w-full p-6 shadow-md space-y-4">
            <h3 className="font-bold text-base text-ink-primary">Thêm Bàn Mới</h3>
            <form onSubmit={handleCreateBan} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-ink-secondary mb-1">Mã bàn (VD: B09)</label>
                <input
                  type="text"
                  required
                  value={newBan.maBan}
                  onChange={(e) => setNewBan({ ...newBan, maBan: e.target.value })}
                  className="w-full min-h-11 px-3 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-xs outline-none focus:border-accent"
                  placeholder="Nhập mã bàn..."
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-ink-secondary mb-1">Tên bàn (VD: Bàn 09)</label>
                <input
                  type="text"
                  required
                  value={newBan.tenBan}
                  onChange={(e) => setNewBan({ ...newBan, tenBan: e.target.value })}
                  className="w-full min-h-11 px-3 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-xs outline-none focus:border-accent"
                  placeholder="Nhập tên bàn..."
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-ink-secondary mb-1">Khu vực</label>
                <input
                  type="text"
                  required
                  value={newBan.khuVuc}
                  onChange={(e) => setNewBan({ ...newBan, khuVuc: e.target.value })}
                  className="w-full min-h-11 px-3 py-2 bg-surface-1 text-ink-primary border border-border-strong rounded-lg text-xs outline-none focus:border-accent"
                  placeholder="Nhập khu vực..."
                />
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="flex-1 min-h-11 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-lg text-xs font-semibold cursor-pointer text-ink-primary"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="btn btn-primary flex-1 min-h-11 text-xs"
                >
                  {loading ? 'Đang thêm...' : 'Xác nhận thêm'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <ConfirmPinModal
        open={Boolean(reservedTableConfirm)}
        mode="confirm"
        title="Bàn đã có lịch đặt trước"
        message={
          reservedTableConfirm
            ? `⚠️ ${reservedTableConfirm.ban.tenBan} có lịch ĐẶT TRƯỚC lúc ${reservedTableConfirm.resvTime} - ${reservedTableConfirm.resv.tenKhach} (${reservedTableConfirm.resv.soKhach} khách). Bạn vẫn muốn xếp khách vãng lai ngồi bàn này?`
            : ''
        }
        confirmText="Vẫn xếp bàn này"
        onConfirm={() => {
          if (reservedTableConfirm?.ban) onSelectTable(reservedTableConfirm.ban)
          setReservedTableConfirm(null)
        }}
        onCancel={() => setReservedTableConfirm(null)}
      />
      <ConfirmPinModal
        open={Boolean(cleaningConfirm)}
        mode="confirm"
        title="Bàn đích đang chờ dọn"
        message={cleaningConfirm?.message || ''}
        confirmText="Xác nhận chuyển ngay"
        onConfirm={async () => {
          if (!cleaningConfirm) return
          const pending = cleaningConfirm
          setCleaningConfirm(null)
          setLoading(true)
          try {
            const res = await banService.chuyenBan({
              fromMaBan: pending.fromMaBan,
              toMaBan: pending.toMaBan,
              forceClean: true,
            })
            toast.success(res.message || 'Chuyển bàn thành công!')
            setShowMoveModal(false)
            if (onRefresh) await onRefresh()
            if (pending.destTable) onSelectTable({ ...pending.destTable, trangThai: 2 })
          } catch {
            // Interceptor xử lý
          } finally {
            setLoading(false)
          }
        }}
        onCancel={() => setCleaningConfirm(null)}
      />
    </div>
  )
})

export default TableMap
