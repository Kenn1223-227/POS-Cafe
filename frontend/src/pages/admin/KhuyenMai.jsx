import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import { khuyenMaiService } from '../../services/khuyenMaiService'
import { formatVND } from '../../utils/format'
import ConfirmPinModal from '../../components/ConfirmPinModal'

const WEEKDAYS = [
  { id: '1', label: 'T2' },
  { id: '2', label: 'T3' },
  { id: '3', label: 'T4' },
  { id: '4', label: 'T5' },
  { id: '5', label: 'T6' },
  { id: '6', label: 'T7' },
  { id: '0', label: 'CN' },
]

const EMPTY_FORM = {
  loaiKM: 'CODE',
  maCode: '',
  tenChuongTrinh: '',
  kieuGiam: 'PERCENT',
  giaTriGiam: '10',
  giamToiDa: '',
  donToiThieu: '0',
  khungGioTu: '14:00',
  khungGioDen: '17:00',
  ngayTrongTuan: ['1', '2', '3', '4', '5'],
  tuNgay: '',
  denNgay: '',
  gioiHanLuotDung: '',
}

export default function KhuyenMai() {
  const [list, setList] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState(EMPTY_FORM)

  const loadList = useCallback(async () => {
    setLoading(true)
    try {
      const data = await khuyenMaiService.getAll()
      setList(Array.isArray(data) ? data : [])
    } catch {
      // Interceptor xử lý
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      void loadList()
    }, 0)
    return () => clearTimeout(t)
  }, [loadList])

  const toggleWeekday = (id) => {
    setForm((prev) => {
      const has = prev.ngayTrongTuan.includes(id)
      const next = has ? prev.ngayTrongTuan.filter((d) => d !== id) : [...prev.ngayTrongTuan, id]
      return { ...prev, ngayTrongTuan: next }
    })
  }

  const handleCreate = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      const payload = {
        loaiKM: form.loaiKM,
        maCode: form.loaiKM === 'CODE' ? form.maCode.trim().toUpperCase() : null,
        tenChuongTrinh: form.tenChuongTrinh.trim(),
        kieuGiam: form.kieuGiam,
        giaTriGiam: Number(form.giaTriGiam),
        giamToiDa: form.kieuGiam === 'PERCENT' && form.giamToiDa !== '' ? Number(form.giamToiDa) : null,
        donToiThieu: Number(form.donToiThieu || 0),
        khungGioTu: form.loaiKM === 'HAPPY_HOUR' ? form.khungGioTu : null,
        khungGioDen: form.loaiKM === 'HAPPY_HOUR' ? form.khungGioDen : null,
        ngayTrongTuan:
          form.loaiKM === 'HAPPY_HOUR' && form.ngayTrongTuan.length > 0
            ? form.ngayTrongTuan.join(',')
            : null,
        tuNgay: form.tuNgay || null,
        denNgay: form.denNgay || null,
        gioiHanLuotDung: form.gioiHanLuotDung !== '' ? Number(form.gioiHanLuotDung) : null,
      }
      const res = await khuyenMaiService.create(payload)
      toast.success(res.message || 'Đã tạo khuyến mãi thành công!')
      setForm(EMPTY_FORM)
      await loadList()
    } catch {
      // Interceptor xử lý
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (km) => {
    try {
      const res = await khuyenMaiService.toggleTrangThai(km.id, !km.dangHoatDong)
      toast.success(res.message)
      await loadList()
    } catch {
      // Interceptor xử lý
    }
  }

  const [deleteTarget, setDeleteTarget] = useState(null)

  const handleDelete = (km) => {
    setDeleteTarget(km)
  }

  const executeDelete = async () => {
    if (!deleteTarget) return
    const km = deleteTarget
    setDeleteTarget(null)
    try {
      const res = await khuyenMaiService.remove(km.id)
      toast.success(res.message)
      await loadList()
    } catch {
      // Interceptor xử lý
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
          Khuyến Mãi (Happy Hour / Mã Giảm Giá) &amp; Quy Tắc Điểm Loyalty
        </h1>
        <p className="text-xs text-ink-secondary mt-1">
          Quy đổi Loyalty mặc định: <b>Tích <span className="font-mono-num">1</span> điểm / <span className="font-mono-num">10.000đ</span></b> thực thanh toán • <b>Đổi <span className="font-mono-num">1</span> điểm = <span className="font-mono-num">1.000đ</span></b> trừ thẳng vào hóa đơn tại quầy POS.
        </p>
      </div>

      {/* Form tạo chương trình khuyến mãi */}
      <form onSubmit={handleCreate} className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
          <h3 className="font-display font-bold text-lg text-ink-primary">Tạo Chương Trình Khuyến Mãi Mới</h3>
          <div className="flex gap-2">
            {[
              { id: 'CODE', label: 'Mã giảm giá (Voucher Code)' },
              { id: 'HAPPY_HOUR', label: 'Happy Hour (Tự động theo giờ)' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setForm((prev) => ({ ...prev, loaiKM: t.id }))}
                className={`min-h-[44px] px-3.5 py-2 rounded-xl font-bold border cursor-pointer transition ${
                  form.loaiKM === t.id
                    ? 'bg-accent text-accent-text border-accent'
                    : 'bg-surface-1 text-ink-primary border-border-strong hover:bg-surface-3'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div className="md:col-span-2">
            <label className="block font-bold text-ink-secondary mb-1">Tên chương trình *</label>
            <input
              type="text"
              required
              value={form.tenChuongTrinh}
              onChange={(e) => setForm({ ...form, tenChuongTrinh: e.target.value })}
              placeholder={
                form.loaiKM === 'HAPPY_HOUR'
                  ? 'VD: Happy Hour Khung giờ vàng 14h–17h giảm 20%'
                  : 'VD: Khai trương giảm 15% cho khách mới'
              }
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
            />
          </div>

          {form.loaiKM === 'CODE' && (
            <div>
              <label className="block font-bold text-ink-secondary mb-1">Mã giảm giá (Code) *</label>
              <input
                type="text"
                required
                value={form.maCode}
                onChange={(e) =>
                  setForm({ ...form, maCode: e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '') })
                }
                placeholder="VD: CAFE15"
                className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono font-extrabold uppercase outline-none focus:border-accent"
              />
            </div>
          )}

          <div>
            <label className="block font-bold text-ink-secondary mb-1">Kiểu giảm</label>
            <select
              value={form.kieuGiam}
              onChange={(e) => setForm({ ...form, kieuGiam: e.target.value })}
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-bold"
            >
              <option value="PERCENT">Giảm theo Phần trăm (%)</option>
              <option value="FIXED">Giảm số tiền cố định (VND)</option>
            </select>
          </div>

          <div>
            <label className="block font-bold text-ink-secondary mb-1">
              {form.kieuGiam === 'PERCENT' ? 'Phần trăm giảm (%) *' : 'Số tiền giảm (VND) *'}
            </label>
            <input
              type="number"
              required
              min="1"
              max={form.kieuGiam === 'PERCENT' ? 100 : undefined}
              value={form.giaTriGiam}
              onChange={(e) => setForm({ ...form, giaTriGiam: e.target.value })}
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-bold font-mono-num outline-none focus:border-accent"
            />
          </div>

          {form.kieuGiam === 'PERCENT' && (
            <div>
              <label className="block font-bold text-ink-secondary mb-1">Giảm tối đa (VND, tùy chọn)</label>
              <input
                type="number"
                min="0"
                step="1000"
                value={form.giamToiDa}
                onChange={(e) => setForm({ ...form, giamToiDa: e.target.value })}
                placeholder="VD: 30000"
                className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
              />
            </div>
          )}

          <div>
            <label className="block font-bold text-ink-secondary mb-1">Đơn tối thiểu (VND)</label>
            <input
              type="number"
              min="0"
              step="1000"
              value={form.donToiThieu}
              onChange={(e) => setForm({ ...form, donToiThieu: e.target.value })}
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
            />
          </div>

          <div>
            <label className="block font-bold text-ink-secondary mb-1">Giới hạn lượt dùng (trống = ∞)</label>
            <input
              type="number"
              min="1"
              value={form.gioiHanLuotDung}
              onChange={(e) => setForm({ ...form, gioiHanLuotDung: e.target.value })}
              placeholder="VD: 100"
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
            />
          </div>

          <div>
            <label className="block font-bold text-ink-secondary mb-1">Từ ngày (tùy chọn)</label>
            <input
              type="date"
              value={form.tuNgay}
              onChange={(e) => setForm({ ...form, tuNgay: e.target.value })}
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
            />
          </div>

          <div>
            <label className="block font-bold text-ink-secondary mb-1">Đến ngày (tùy chọn)</label>
            <input
              type="date"
              value={form.denNgay}
              onChange={(e) => setForm({ ...form, denNgay: e.target.value })}
              className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
            />
          </div>
        </div>

        {form.loaiKM === 'HAPPY_HOUR' && (
          <div className="p-3.5 rounded-xl bg-surface-1 border border-border-subtle flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="font-bold text-ink-primary">Khung giờ (VN):</span>
              <input
                type="time"
                required
                value={form.khungGioTu}
                onChange={(e) => setForm({ ...form, khungGioTu: e.target.value })}
                className="px-2.5 py-1.5 bg-surface-2 border border-border-strong text-ink-primary rounded-lg font-bold font-mono-num"
              />
              <span className="text-ink-muted">→</span>
              <input
                type="time"
                required
                value={form.khungGioDen}
                onChange={(e) => setForm({ ...form, khungGioDen: e.target.value })}
                className="px-2.5 py-1.5 bg-surface-2 border border-border-strong text-ink-primary rounded-lg font-bold font-mono-num"
              />
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-bold text-ink-primary mr-1">Ngày áp dụng:</span>
              {WEEKDAYS.map((d) => {
                const active = form.ngayTrongTuan.includes(d.id)
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => toggleWeekday(d.id)}
                    className={`min-h-[44px] w-10 rounded-lg font-bold border cursor-pointer ${
                      active
                        ? 'bg-accent text-accent-text border-accent'
                        : 'bg-surface-2 text-ink-secondary border-border-strong hover:bg-surface-3'
                    }`}
                  >
                    {d.label}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <div>
          <button
            type="submit"
            disabled={saving}
            className="btn btn-primary px-5 text-xs font-extrabold"
          >
            {saving ? 'Đang tạo...' : 'Tạo chương trình khuyến mãi'}
          </button>
        </div>
      </form>

      {/* Danh sách chương trình khuyến mãi */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-display font-bold text-lg text-ink-primary">
            Danh sách Khuyến mãi của quán (<span className="font-mono-num">{list.length}</span>)
          </h3>
          <button
            type="button"
            onClick={loadList}
            className="min-h-[44px] px-3.5 py-1.5 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary text-xs font-bold cursor-pointer"
          >
            Tải lại
          </button>
        </div>

        {loading ? (
          <p className="text-xs text-ink-muted py-6 text-center">Đang tải danh sách khuyến mãi...</p>
        ) : list.length === 0 ? (
          <p className="text-xs text-ink-muted py-8 text-center italic">
            Chưa có chương trình khuyến mãi nào. Hãy tạo Mã giảm giá hoặc Happy Hour ở trên!
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-surface-3 text-ink-secondary uppercase">
                <tr>
                  <th className="p-2.5">Loại / Mã</th>
                  <th className="p-2.5">Chương trình</th>
                  <th className="p-2.5">Mức giảm</th>
                  <th className="p-2.5">Điều kiện &amp; Thời gian</th>
                  <th className="p-2.5 text-center">Lượt dùng</th>
                  <th className="p-2.5">Trạng thái</th>
                  <th className="p-2.5 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {list.map((km) => (
                  <tr key={km.id} className="hover:bg-surface-3/60">
                    <td className="p-2.5">
                      {km.loaiKM === 'HAPPY_HOUR' ? (
                        <span className="px-2 py-0.5 rounded-full bg-accent-soft text-accent-soft-text font-extrabold text-[10px]">
                          HAPPY HOUR
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-surface-1 border border-border-strong text-ink-primary font-mono font-extrabold text-[11px]">
                          {km.maCode}
                        </span>
                      )}
                    </td>
                    <td className="p-2.5 font-bold text-ink-primary">{km.tenChuongTrinh}</td>
                    <td className="p-2.5 font-extrabold text-status-success font-mono-num">
                      {km.kieuGiam === 'PERCENT'
                        ? `-${km.giaTriGiam}%${km.giamToiDa ? ` (tối đa ${formatVND(km.giamToiDa)})` : ''}`
                        : `-${formatVND(km.giaTriGiam)}`}
                    </td>
                    <td className="p-2.5 text-ink-secondary space-y-0.5">
                      {km.donToiThieu > 0 && <p>Đơn tối thiểu: <b className="font-mono-num text-ink-primary">{formatVND(km.donToiThieu)}</b></p>}
                      {km.khungGioTu && km.khungGioDen && (
                        <p>Khung giờ: <b className="font-mono-num text-ink-primary">{km.khungGioTu}–{km.khungGioDen}</b></p>
                      )}
                      {(km.tuNgay || km.denNgay) && (
                        <p className="font-mono-num">{km.tuNgay || '...'} → {km.denNgay || '...'}</p>
                      )}
                    </td>
                    <td className="p-2.5 text-center font-mono-num font-bold text-ink-primary">
                      {km.soLuotDaDung} / {km.gioiHanLuotDung ?? '∞'}
                    </td>
                    <td className="p-2.5">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                          km.dangHoatDong
                            ? 'bg-status-success-bg text-status-success'
                            : 'bg-surface-3 text-ink-muted'
                        }`}
                      >
                        {km.dangHoatDong ? 'ĐANG CHẠY' : 'TẠM NGƯNG'}
                      </span>
                    </td>
                    <td className="p-2.5 text-right space-x-1.5 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleToggle(km)}
                        className={`min-h-[44px] px-3 py-1.5 rounded-xl font-bold cursor-pointer border ${
                          km.dangHoatDong
                            ? 'bg-status-warning-bg hover:bg-surface-3 text-status-warning border-status-warning/40'
                            : 'bg-status-success-bg hover:bg-surface-3 text-status-success border-status-success/40'
                        }`}
                      >
                        {km.dangHoatDong ? 'Tạm ngưng' : 'Bật lại'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(km)}
                        className="min-h-[44px] px-3 py-1.5 rounded-xl bg-status-danger-bg hover:bg-surface-3 border border-status-danger/40 text-status-danger font-bold cursor-pointer"
                      >
                        Xóa
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <ConfirmPinModal
        open={Boolean(deleteTarget)}
        mode="confirm"
        danger
        title="Xóa chương trình khuyến mãi"
        message={deleteTarget ? `Xóa chương trình "${deleteTarget.tenChuongTrinh}"?` : ''}
        confirmText="Xóa chương trình"
        onConfirm={executeDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
