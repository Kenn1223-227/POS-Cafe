import { useState, useEffect, useRef, useCallback } from 'react'
import toast from 'react-hot-toast'
import axiosClient from '../../../api/axiosClient'
import { caService } from '../../../services/caService'
import { formatVND } from '../../../utils/format'

// Nén ảnh chụp chứng từ phía trình duyệt về JPEG gọn nhẹ (<= 120KB) để lưu nhanh & đối soát cuối ngày
function compressReceiptImage(file, maxWidth = 720, quality = 0.72) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Không đọc được file ảnh'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('Định dạng ảnh không hợp lệ'))
      img.onload = () => {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(img.width * scale)
        canvas.height = Math.round(img.height * scale)
        const ctx = canvas.getContext('2d')
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
        resolve(canvas.toDataURL('image/jpeg', quality))
      }
      img.src = String(reader.result || '')
    }
    reader.readAsDataURL(file)
  })
}

const LOAI_OPTIONS = [
  {
    id: 'THU',
    label: 'Thu lặt vặt',
    activeCls: 'bg-status-success text-white border-status-success',
    desc: 'Tiền bổ sung thêm vào ngăn kéo (VD: Đổi thêm tiền lẻ đầu ca, thu hộ...).',
    placeholder: 'VD: Bổ sung thêm tiền lẻ từ chủ quán...',
  },
  {
    id: 'CHI',
    label: 'Chi lặt vặt',
    activeCls: 'bg-status-danger text-white border-status-danger',
    desc: 'Chi phí vận hành phát sinh trong ca (VD: Mua thêm đá viên, sữa, túi rác...).',
    placeholder: 'VD: Mua 2 bao đá viên, tiền đổ rác...',
  },
  {
    id: 'RUT_KET',
    label: 'Rút két (Safe Drop)',
    activeCls: 'bg-accent text-accent-text border-accent',
    desc: 'Rút tiền mặt từ ngăn kéo cất két sắt / nộp chủ quán giữa ca. Trừ vào quỹ két nhưng KHÔNG tính là chi phí quán.',
    placeholder: 'VD: Chủ quán (Anh Nam) rút két an toàn 2 triệu giữa ca trưa...',
  },
]

const DANH_MUC_CHI_OPTIONS = [
  { id: 'MUA_DA', label: 'Mua đá viên' },
  { id: 'NGUYEN_LIEU_GAP', label: 'Nguyên liệu gấp' },
  { id: 'SHIP', label: 'Phí giao hàng / Ship' },
  { id: 'VE_SINH', label: 'Vệ sinh / Tạp phẩm' },
  { id: 'KHAC', label: 'Chi phí khác' },
]

export default function ThuChiModal({ isOpen, onClose, onSuccess }) {
  const [loaiThuChi, setLoaiThuChi] = useState('CHI')
  const [danhMucChi, setDanhMucChi] = useState('MUA_DA')
  const [soTien, setSoTien] = useState('')
  const [lyDo, setLyDo] = useState('')
  const [anhChungTuUrl, setAnhChungTuUrl] = useState('')
  const [idChungTu, setIdChungTu] = useState('')
  const [uploadingPhoto, setUploadingPhoto] = useState(false)
  const [managerPin, setManagerPin] = useState('')
  const [recentList, setRecentList] = useState([])
  const [previewImg, setPreviewImg] = useState(null)
  const previewBlobRef = useRef(null)
  const [loading, setLoading] = useState(false)

  const closePreview = useCallback(() => {
    if (previewBlobRef.current) {
      URL.revokeObjectURL(previewBlobRef.current)
      previewBlobRef.current = null
    }
    setPreviewImg(null)
  }, [])

  const openPreview = useCallback(async (url) => {
    if (!url) return
    if (previewBlobRef.current) {
      URL.revokeObjectURL(previewBlobRef.current)
      previewBlobRef.current = null
    }
    if (url.startsWith('/api/')) {
      try {
        const apiPath = url.replace(/^\/api(?=\/)/, '')
        const rawApiPath = apiPath.includes('?') ? `${apiPath}&raw=1` : `${apiPath}?raw=1`
        const blob = await axiosClient.get(rawApiPath, { responseType: 'blob' })
        if (blob?.type && blob.type.includes('application/json')) {
          const text = await blob.text()
          const json = JSON.parse(text)
          setPreviewImg(json.dataurl || json.dataUrl || json.url || null)
          return
        }
        const objUrl = URL.createObjectURL(blob)
        previewBlobRef.current = objUrl
        setPreviewImg(objUrl)
      } catch {
        toast.error('Không thể tải ảnh chứng từ!')
      }
      return
    }
    setPreviewImg(url)
  }, [])

  useEffect(() => {
    return () => {
      if (previewBlobRef.current) {
        URL.revokeObjectURL(previewBlobRef.current)
        previewBlobRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      caService
        .getDanhSachThuChi()
        .then((res) => setRecentList(Array.isArray(res) ? res : []))
        .catch(() => setRecentList([]))
    }, 0)
    return () => clearTimeout(t)
  }, [isOpen])

  if (!isOpen) return null

  const currentOpt = LOAI_OPTIONS.find((o) => o.id === loaiThuChi) || LOAI_OPTIONS[1]

  const soTienNum = Number(soTien || 0)
  const needsReceiptPhoto = loaiThuChi === 'CHI' && soTienNum >= 50000
  const needsManagerPin = loaiThuChi === 'CHI' && soTienNum >= 200000

  const handlePickPhoto = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setUploadingPhoto(true)
    try {
      const compressed = await compressReceiptImage(file)
      setAnhChungTuUrl(compressed)
      const uploaded = await caService.uploadReceiptPhoto({
        dataUrl: compressed,
        mimeType: 'image/jpeg',
      })
      const nextId = uploaded?.idChungTu || uploaded?.id || ''
      setIdChungTu(nextId)
      toast.success(nextId ? `📷 Đã tải ảnh chứng từ (#${nextId.slice(0, 8)})!` : '📷 Đã đính kèm ảnh chứng từ!')
    } catch {
      setIdChungTu('')
      toast.error('Không thể tải lên ảnh chứng từ!')
    } finally {
      setUploadingPhoto(false)
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!soTien || soTienNum <= 0) {
      toast.error('Vui lòng nhập số tiền hợp lệ (> 0)')
      return
    }
    if (lyDo.trim().length < 3) {
      toast.error(
        loaiThuChi === 'RUT_KET'
          ? 'Vui lòng ghi rõ tên người nhận rút két / ghi chú bàn giao (tối thiểu 3 ký tự)'
          : 'Vui lòng nhập lý do thu/chi (tối thiểu 3 ký tự)'
      )
      return
    }
    if (needsReceiptPhoto && !idChungTu) {
      toast.error('Phiếu chi từ 50.000đ trở lên bắt buộc tải lên ảnh chụp chứng từ!')
      return
    }
    if (needsManagerPin && !managerPin.trim()) {
      toast.error('Phiếu chi từ 200.000đ trở lên bắt buộc nhập mã PIN Quản lý phê duyệt!')
      return
    }

    setLoading(true)
    try {
      const res = await caService.thuChi({
        loaiThuChi,
        danhMucChi: loaiThuChi === 'CHI' ? danhMucChi : loaiThuChi === 'RUT_KET' ? 'RUT_KET' : 'KHAC',
        soTien: soTienNum,
        lyDo: lyDo.trim(),
        idChungTu: idChungTu || undefined,
        anhChungTuUrl: anhChungTuUrl || null,
        ...(managerPin.trim() ? { managerPin: managerPin.trim() } : {}),
      })
      toast.success(res?.message || `Đã ghi nhận khoản ${loaiThuChi} thành công!`)
      setSoTien('')
      setLyDo('')
      setAnhChungTuUrl('')
      setIdChungTu('')
      setManagerPin('')
      onSuccess()
      onClose()
    } catch {
      // Interceptor xử lý lỗi
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
            <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 18.75a60.07 60.07 0 0115.797 2.101c.727.198 1.453-.342 1.453-1.096V18.75M3.75 4.5v.75A.75.75 0 013 6h-.75m0 0v-.375c0-.621.504-1.125 1.125-1.125H20.25M2.25 6v9m18-10.5v.75c0 .414.336.75.75.75h.75m-1.5-1.5h.375c.621 0 1.125.504 1.125 1.125v9.75c0 .621-.504 1.125-1.125 1.125h-.375m1.5-1.5H21a.75.75 0 00-.75.75v.75m0 0H3.75m0 0h-.375a1.125 1.125 0 01-1.125-1.125V15m1.5 1.5v-.75A.75.75 0 003 15h-.75M15 10.5a3 3 0 11-6 0 3 3 0 016 0zm3 0h.008v.008H18V10.5zm-12 0h.008v.008H6V10.5z" />
            </svg>
            <span>Thu / Chi Lặt Vặt &amp; Rút Két (Safe Drop)</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            {LOAI_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setLoaiThuChi(opt.id)}
                className={`min-h-[44px] py-2.5 px-1.5 rounded-xl font-bold text-[11px] border cursor-pointer transition ${
                  loaiThuChi === opt.id
                    ? opt.activeCls
                    : 'bg-surface-2 text-ink-primary border-border-subtle hover:bg-surface-3'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div
            className={`p-2.5 rounded-xl text-[11px] border border-border-subtle ${
              loaiThuChi === 'RUT_KET'
                ? 'bg-accent-soft text-accent-soft-text'
                : loaiThuChi === 'THU'
                ? 'bg-status-success-bg text-status-success'
                : 'bg-status-warning-bg text-status-warning'
            }`}
          >
            {currentOpt.desc}
          </div>

          {loaiThuChi === 'CHI' && (
            <div>
              <label className="block text-xs font-bold text-ink-secondary mb-1">Danh mục chi</label>
              <select
                value={danhMucChi}
                onChange={(e) => setDanhMucChi(e.target.value)}
                data-testid="thuchi-danhmuc-select"
                className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl text-xs font-semibold outline-none focus:border-accent bg-surface-1 text-ink-primary"
              >
                {DANH_MUC_CHI_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-ink-secondary mb-1">Số tiền (VND)</label>
            <input
              type="number"
              required
              min="1000"
              step="1000"
              value={soTien}
              onChange={(e) => setSoTien(e.target.value)}
              data-testid="thuchi-amount-input"
              placeholder="Nhập số tiền..."
              className="w-full min-h-[44px] px-3 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl text-sm font-bold font-mono-num outline-none focus:border-accent"
            />
          </div>

          {needsManagerPin && (
            <div className="p-2.5 rounded-xl bg-status-danger-bg border border-border-strong space-y-1.5">
              <label className="block text-xs font-bold text-status-danger">
                Mã PIN Quản lý phê duyệt (bắt buộc cho phiếu chi &ge; 200.000đ) *
              </label>
              <input
                type="password"
                inputMode="numeric"
                autoComplete="off"
                value={managerPin}
                onChange={(e) => setManagerPin(e.target.value)}
                data-testid="thuchi-manager-pin-input"
                placeholder="Nhập mã PIN Quản lý..."
                className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl text-sm font-bold font-mono-num outline-none focus:border-accent bg-surface-1 text-ink-primary"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-ink-secondary mb-1">
              {loaiThuChi === 'RUT_KET' ? 'Người nhận tiền & Ghi chú bàn giao *' : 'Lý do phát sinh *'}
            </label>
            <textarea
              required
              rows="2"
              value={lyDo}
              onChange={(e) => setLyDo(e.target.value)}
              placeholder={currentOpt.placeholder}
              className="w-full px-3 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-xl text-xs outline-none focus:border-accent"
            />
          </div>

          {/* Chụp / Đính kèm ảnh biên nhận hoặc chứng từ chi tại quầy (upload thật -> idChungTu) */}
          <div
            className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 text-xs ${
              needsReceiptPhoto && !idChungTu
                ? 'bg-status-warning-bg border-border-strong'
                : 'bg-surface-2 border-border-subtle'
            }`}
          >
            <div className="space-y-0.5">
              <label className="inline-flex items-center gap-1.5 min-h-[44px] px-3 py-1.5 rounded-lg bg-surface-1 border border-border-strong hover:bg-surface-3 font-bold text-ink-primary cursor-pointer transition-colors">
                <span>
                  {uploadingPhoto
                    ? 'Đang tải ảnh...'
                    : anhChungTuUrl
                    ? 'Đổi ảnh chứng từ'
                    : needsReceiptPhoto
                    ? 'Tải ảnh chứng từ (Bắt buộc >= 50k) *'
                    : 'Chụp / Đính kèm ảnh biên nhận'}
                </span>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  data-testid="thuchi-receipt-file"
                  onChange={handlePickPhoto}
                  className="hidden"
                />
              </label>
              {idChungTu && (
                <p className="text-[10px] text-status-success font-semibold font-mono-num">
                  Đã xác thực chứng từ: {idChungTu}
                </p>
              )}
            </div>
            {anhChungTuUrl && (
              <div className="flex items-center gap-2">
                <img
                  src={anhChungTuUrl}
                  alt="Chứng từ"
                  onClick={() => setPreviewImg(anhChungTuUrl)}
                  className="w-11 h-11 object-cover rounded-lg border border-border-subtle cursor-pointer"
                />
                <button
                  type="button"
                  onClick={() => {
                    setAnhChungTuUrl('')
                    setIdChungTu('')
                  }}
                  className="min-w-[44px] min-h-[44px] text-status-danger font-bold cursor-pointer"
                >
                  ✕
                </button>
              </div>
            )}
          </div>

          <div className="flex gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 min-h-[44px] py-2.5 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-xl text-xs font-bold cursor-pointer text-ink-primary transition-colors"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={loading}
              className="flex-1 min-h-[44px] py-2.5 btn btn-primary rounded-xl text-xs font-bold"
            >
              {loading
                ? 'Đang lưu...'
                : loaiThuChi === 'RUT_KET'
                ? 'Xác nhận Rút két'
                : 'Xác nhận ghi nhận'}
            </button>
          </div>
        </form>

        {/* Danh sách các phiếu thu/chi/rút két trong ca hiện tại (kèm xem ảnh chứng từ) */}
        {recentList.length > 0 && (
          <div className="pt-2 border-t border-border-subtle space-y-1.5 text-xs">
            <p className="font-extrabold text-ink-secondary">Phiếu đã lập trong ca ({recentList.length}):</p>
            <div className="max-h-32 overflow-y-auto divide-y divide-border-subtle pr-1">
              {recentList.slice(0, 6).map((p) => (
                <div key={p.maPhieuTC} className="py-1.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-bold font-mono-num text-ink-primary">
                      [{p.loaiThuChi}] {formatVND(p.soTien)}
                    </span>
                    <p className="text-[11px] text-ink-secondary truncate">{p.lyDo}</p>
                  </div>
                  {p.anhChungTuUrl && (
                    <button
                      type="button"
                      onClick={() => void openPreview(p.anhChungTuUrl)}
                      className="min-h-[36px] px-2.5 py-1 rounded bg-accent-soft text-accent-soft-text font-bold text-[10px] shrink-0 cursor-pointer"
                    >
                      Xem ảnh
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {previewImg && (
          <div
            onClick={closePreview}
            className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          >
            <img
              src={previewImg}
              alt="Ảnh chứng từ phóng to"
              className="max-h-[85vh] max-w-full rounded-xl shadow-2xl"
            />
          </div>
        )}
      </div>
    </div>
  )
}