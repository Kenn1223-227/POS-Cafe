import { useState, memo } from 'react'
import { formatVND } from '../../../utils/format'

function previewEqualSplit(conLai, soNguoi) {
  const n = Math.floor(Number(soNguoi || 0))
  const total = Math.round(Number(conLai || 0))
  if (n < 2 || total <= 0) return []
  if (total >= n * 1000) {
    const base = Math.floor(total / n / 1000) * 1000
    let rem = total - base * n
    const shares = new Array(n).fill(base)
    let idx = 0
    while (rem >= 1000) {
      shares[idx % n] += 1000
      rem -= 1000
      idx += 1
    }
    if (rem > 0) shares[0] += rem
    return shares
  }
  const base = Math.floor(total / n)
  const rem = total - base * n
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0))
}

const SplitBillModal = memo(function SplitBillModal({
  isOpen,
  activeInvoice,
  tables,
  splitQtyMap,
  onChangeSplitQtyMap,
  splitDestTable,
  onChangeSplitDestTable,
  splitSubmitting,
  onClose,
  onConfirm,
  onConfirmSplitEqual,
  onConfirmSplitAmount,
}) {
  const [tab, setTab] = useState('BY_ITEM') // 'BY_ITEM' | 'SPLIT_EQUAL' | 'SPLIT_AMOUNT'
  const [soNguoi, setSoNguoi] = useState(2)
  const [customShares, setCustomShares] = useState([
    { nhan: 'Khách 1', soTien: '' },
    { nhan: 'Khách 2', soTien: '' },
  ])

  if (!isOpen || !activeInvoice) return null

  const totalSelectedCups = Object.values(splitQtyMap).reduce((s, q) => s + Number(q || 0), 0)
  const conLai = Math.round(Number(activeInvoice.conLaiCanThu ?? activeInvoice.tongPhaiTra ?? activeInvoice.tongTamTinh ?? 0))
  const equalPreview = previewEqualSplit(conLai, soNguoi)
  const customSum = customShares.reduce((s, x) => s + Math.round(Number(x.soTien || 0)), 0)
  const customDiff = conLai - customSum

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
            <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" />
            </svg>
            <span>Tách / Chia Hóa Đơn <span className="font-mono-num">#{activeInvoice.maHoaDon}</span></span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] px-3 rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle text-ink-primary font-semibold text-xs cursor-pointer transition-colors"
          >
            ✕ [ESC]
          </button>
        </div>

        {/* 3 kiểu tách bill chuẩn F&B */}
        <div className="grid grid-cols-3 gap-1.5 bg-surface-2 border border-border-subtle p-1 rounded-xl text-xs font-bold">
          <button
            type="button"
            onClick={() => setTab('BY_ITEM')}
            className={`min-h-[44px] py-2 px-2 rounded-lg cursor-pointer transition ${
              tab === 'BY_ITEM'
                ? 'bg-accent text-accent-text shadow-xs'
                : 'text-ink-secondary hover:bg-surface-1 hover:text-ink-primary'
            }`}
          >
            Theo món
          </button>
          <button
            type="button"
            onClick={() => setTab('SPLIT_EQUAL')}
            className={`min-h-[44px] py-2 px-2 rounded-lg cursor-pointer transition ${
              tab === 'SPLIT_EQUAL'
                ? 'bg-accent text-accent-text shadow-xs'
                : 'text-ink-secondary hover:bg-surface-1 hover:text-ink-primary'
            }`}
          >
            Chia đều N
          </button>
          <button
            type="button"
            onClick={() => setTab('SPLIT_AMOUNT')}
            className={`min-h-[44px] py-2 px-2 rounded-lg cursor-pointer transition ${
              tab === 'SPLIT_AMOUNT'
                ? 'bg-accent text-accent-text shadow-xs'
                : 'text-ink-secondary hover:bg-surface-1 hover:text-ink-primary'
            }`}
          >
            Số tiền tùy ý
          </button>
        </div>

        {tab === 'BY_ITEM' && (
          <form onSubmit={onConfirm} className="space-y-3 text-xs">
            <p className="text-ink-secondary">
              Chọn món và số lượng ly muốn tách (giữ nguyên định lượng topping/ly, không làm hỏng báo cáo kho):
            </p>
            <div className="max-h-56 overflow-y-auto divide-y divide-border-subtle border border-border-subtle bg-surface-2 rounded-xl p-2">
              {(activeInvoice.danhSachMon || [])
                .filter((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy')
                .map((m) => {
                  const maxQty = Number(m.soLuong || 1)
                  const selectedQty = Number(splitQtyMap[m.maCTHD] || 0)
                  const checked = selectedQty > 0
                  const unitAmount = maxQty > 0 ? Math.round(Number(m.thanhTien || 0) / maxQty) : 0
                  return (
                    <div
                      key={m.maCTHD}
                      className={`flex items-center justify-between gap-2 py-2 px-1.5 rounded-lg transition-colors ${
                        checked ? 'bg-accent-soft' : 'hover:bg-surface-3'
                      }`}
                    >
                      <label className="flex items-center gap-2 font-semibold text-ink-primary cursor-pointer flex-1 min-w-0 min-h-[44px]">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            onChangeSplitQtyMap((prev) => {
                              const next = { ...prev }
                              if (checked) delete next[m.maCTHD]
                              else next[m.maCTHD] = maxQty > 1 ? 1 : maxQty
                              return next
                            })
                          }
                          className="w-5 h-5 accent-[var(--accent-primary)] shrink-0"
                        />
                        <span className="truncate">
                          {m.tenMon} ({m.kichThuoc}) <b className="text-accent font-mono-num">x{maxQty}</b>
                        </span>
                      </label>

                      <div className="flex items-center gap-2 shrink-0">
                        {checked && maxQty > 1 && (
                          <div className="inline-flex items-center border border-border-strong bg-surface-1 rounded-lg overflow-hidden">
                            <button
                              type="button"
                              onClick={() =>
                                onChangeSplitQtyMap((prev) => ({
                                  ...prev,
                                  [m.maCTHD]: Math.max(1, selectedQty - 1),
                                }))
                              }
                              className="min-w-[36px] min-h-[36px] px-2.5 py-1 font-extrabold text-ink-primary hover:bg-surface-3 cursor-pointer"
                            >
                              −
                            </button>
                            <span className="px-2 py-1 font-extrabold font-mono-num text-ink-primary">
                              {selectedQty}/{maxQty} ly
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                onChangeSplitQtyMap((prev) => ({
                                  ...prev,
                                  [m.maCTHD]: Math.min(maxQty, selectedQty + 1),
                                }))
                              }
                              className="min-w-[36px] min-h-[36px] px-2.5 py-1 font-extrabold text-ink-primary hover:bg-surface-3 cursor-pointer"
                            >
                              +
                            </button>
                          </div>
                        )}
                        <span className="font-bold font-mono-num text-ink-primary">
                          {checked && selectedQty < maxQty
                            ? formatVND(unitAmount * selectedQty)
                            : formatVND(m.thanhTien)}
                        </span>
                      </div>
                    </div>
                  )
                })}
            </div>

            <div>
              <label className="block font-bold text-ink-secondary mb-1">Chuyển các món đã chọn sang:</label>
              <select
                value={splitDestTable}
                onChange={(e) => onChangeSplitDestTable(e.target.value)}
                className="w-full min-h-[48px] px-3 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-semibold"
              >
                <option value="">Đơn tách thanh toán ngay (Mang đi / Quầy)</option>
                <optgroup label="Bàn trống — Mở hóa đơn mới">
                  {tables
                    .filter((b) => Number(b.trangThai) !== 2)
                    .map((b) => (
                      <option key={b.maBan} value={b.maBan}>
                        {b.tenBan} ({b.khuVuc})
                      </option>
                    ))}
                </optgroup>
                {tables.some((b) => Number(b.trangThai) === 2 && b.maBan !== activeInvoice.maBan) && (
                  <optgroup label="Bàn đang có khách — Chuyển ghép món sang bàn này">
                    {tables
                      .filter((b) => Number(b.trangThai) === 2 && b.maBan !== activeInvoice.maBan)
                      .map((b) => (
                        <option key={b.maBan} value={b.maBan}>
                          {b.tenBan} ({b.khuVuc}) — Đang có khách ({formatVND(b.tongTamTinh || 0)})
                        </option>
                      ))}
                  </optgroup>
                )}
              </select>
            </div>

            <div className="flex gap-2.5 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[48px] bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer transition-colors"
              >
                Hủy [ESC]
              </button>
              <button
                type="submit"
                disabled={splitSubmitting || totalSelectedCups === 0}
                className="flex-1 min-h-[48px] btn btn-primary rounded-xl font-extrabold"
              >
                {splitSubmitting ? 'Đang xử lý...' : `Xác nhận tách (${totalSelectedCups} ly)`}
              </button>
            </div>
          </form>
        )}

        {tab === 'SPLIT_EQUAL' && (
          <div className="space-y-3 text-xs">
            <p className="text-ink-secondary">
              Còn phải thu: <b className="text-accent font-mono-num text-sm">{formatVND(conLai)}</b> • Chia tròn bội số 1.000đ,
              không tách/vỡ dòng món (bảo toàn 100% kho & báo cáo).
            </p>
            <div className="flex items-center justify-between bg-surface-2 p-3 rounded-xl border border-border-subtle">
              <span className="font-bold text-ink-primary">Số người chia:</span>
              <div className="flex items-center gap-2">
                {[2, 3, 4, 5, 6].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setSoNguoi(n)}
                    className={`min-w-[44px] min-h-[44px] rounded-xl font-extrabold font-mono-num cursor-pointer transition-colors ${
                      soNguoi === n
                        ? 'bg-accent text-accent-text'
                        : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-surface-2 border border-border-subtle space-y-1.5">
              <p className="font-bold text-ink-secondary">Dự kiến chia ({soNguoi} phần):</p>
              {equalPreview.map((amt, i) => (
                <div key={i} className="flex justify-between font-semibold text-ink-primary">
                  <span>Phần {i + 1}/{soNguoi}</span>
                  <span className="text-accent font-extrabold font-mono-num">{formatVND(amt)}</span>
                </div>
              ))}
            </div>
            <div className="flex gap-2.5 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[48px] bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={splitSubmitting || conLai <= 0 || !onConfirmSplitEqual}
                onClick={() => onConfirmSplitEqual?.(soNguoi)}
                className="flex-1 min-h-[48px] btn btn-primary rounded-xl font-extrabold"
              >
                {splitSubmitting ? 'Đang chia...' : `Xác nhận chia ${soNguoi} phần`}
              </button>
            </div>
          </div>
        )}

        {tab === 'SPLIT_AMOUNT' && (
          <div className="space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-ink-secondary">
                Tổng cần chia: <b className="text-ink-primary font-mono-num">{formatVND(conLai)}</b>
              </span>
              <span className={`font-extrabold font-mono-num ${customDiff === 0 ? 'text-status-success' : 'text-status-danger'}`}>
                {customDiff === 0 ? 'Khớp tuyệt đối' : `Chênh: ${formatVND(customDiff)}`}
              </span>
            </div>
            <div className="space-y-2 max-h-52 overflow-y-auto">
              {customShares.map((sh, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={sh.nhan}
                    onChange={(e) =>
                      setCustomShares((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, nhan: e.target.value } : x))
                      )
                    }
                    className="w-28 min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl font-semibold"
                    placeholder={`Phần ${idx + 1}`}
                  />
                  <input
                    type="number"
                    min="0"
                    step="1000"
                    value={sh.soTien}
                    onChange={(e) =>
                      setCustomShares((prev) =>
                        prev.map((x, i) => (i === idx ? { ...x, soTien: e.target.value } : x))
                      )
                    }
                    className="flex-1 min-h-[44px] px-3 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl font-extrabold font-mono-num"
                    placeholder="Nhập số tiền..."
                  />
                  {customShares.length > 2 && (
                    <button
                      type="button"
                      onClick={() => setCustomShares((prev) => prev.filter((_, i) => i !== idx))}
                      className="min-w-[44px] min-h-[44px] px-2.5 py-2 rounded-xl bg-status-danger-bg text-status-danger font-bold cursor-pointer"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={() =>
                setCustomShares((prev) => [
                  ...prev,
                  { nhan: `Khách ${prev.length + 1}`, soTien: customDiff > 0 ? String(customDiff) : '' },
                ])
              }
              className="w-full min-h-[44px] py-2 rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
            >
              + Thêm phần chia
            </button>
            <div className="flex gap-2.5 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 min-h-[48px] bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer transition-colors"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={splitSubmitting || customDiff !== 0 || !onConfirmSplitAmount}
                onClick={() =>
                  onConfirmSplitAmount?.(
                    customShares.map((s) => ({ nhan: s.nhan, soTien: Math.round(Number(s.soTien || 0)) }))
                  )
                }
                className="flex-1 min-h-[48px] btn btn-primary rounded-xl font-extrabold"
              >
                {splitSubmitting ? 'Đang tạo...' : 'Lưu bảng chia tiền'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
})

export default SplitBillModal
