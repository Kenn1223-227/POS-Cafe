import { useState } from 'react'
import toast from 'react-hot-toast'
import { saasService } from '../../../services/saasService'

const SAMPLE_TEXT_MENU = `=== CÀ PHÊ ===
Cà phê đen đá - 25k / 29k / 35k
Cà phê sữa Sài Gòn - 29k / 35k / 39k
Bạc xỉu kem muối - 35k / 42k / 48k

=== TRÀ TRÁI CÂY ===
Trà đào cam sả - 39k / 45k / 52k
Trà mãng cầu tươi - 42k / 49k / 55k
Trà vải hoa hồng - 39k / 45k / 49k

=== BÁNH NGỌT ===
Croissant bơ Pháp, Bánh ngọt, 35000, 35000, 35000
Tiramisu cà phê, Bánh ngọt, 49000, 49000, 49000`

export default function AiMenuImporterModal({ isOpen, onClose, onImported }) {
  const [tab, setTab] = useState('TEXT') // 'TEXT' | 'IMAGE'
  const [rawText, setRawText] = useState('')
  const [imagePreview, setImagePreview] = useState(null)
  const [imageMime, setImageMime] = useState('image/jpeg')
  const [parsing, setParsing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [parsedItems, setParsedItems] = useState([])
  const [engineUsed, setEngineUsed] = useState(null)

  if (!isOpen) return null

  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (file.size > 6 * 1024 * 1024) {
      toast.error('Ảnh menu tối đa 6MB!')
      return
    }
    setImageMime(file.type || 'image/jpeg')
    const reader = new FileReader()
    reader.onload = () => setImagePreview(reader.result)
    reader.readAsDataURL(file)
  }

  const handleParse = async () => {
    if (tab === 'TEXT' && !rawText.trim()) {
      toast.error('Hãy dán danh sách thực đơn hoặc bấm "Điền mẫu thử"!')
      return
    }
    if (tab === 'IMAGE' && !imagePreview) {
      toast.error('Hãy chọn ảnh chụp tờ menu giấy trước!')
      return
    }

    setParsing(true)
    try {
      const res = await saasService.aiParseMenu(
        tab === 'IMAGE'
          ? { imageBase64: imagePreview, mimeType: imageMime }
          : { rawText }
      )
      setEngineUsed(res.engine)
      if (res.hint && (!res.items || res.items.length === 0)) {
        toast(res.hint, { duration: 6000 })
      }
      setParsedItems(res.items || [])
      if (res.items?.length > 0) {
        toast.success(`✨ Đã bóc tách thành công ${res.items.length} món!`)
      }
    } catch {
      // Interceptor xử lý
    } finally {
      setParsing(false)
    }
  }

  const handleImportAll = async () => {
    if (parsedItems.length === 0) return
    setImporting(true)
    try {
      const res = await saasService.aiImportMenu(parsedItems)
      toast.success(res.message)
      setParsedItems([])
      setRawText('')
      setImagePreview(null)
      if (onImported) onImported()
      onClose()
    } catch {
      // Interceptor xử lý
    } finally {
      setImporting(false)
    }
  }

  const updateRow = (idx, field, val) => {
    setParsedItems((prev) => prev.map((it, i) => (i === idx ? { ...it, [field]: val } : it)))
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-3xl w-full p-6 space-y-4 max-h-[92vh] flex flex-col">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display font-bold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
              </svg>
              AI Menu Importer — Tạo toàn bộ thực đơn trong 15 giây
            </h3>
            <p className="text-xs text-ink-secondary">
              Chụp ảnh tờ menu giấy (Gemini Vision) hoặc dán danh sách món từ Zalo / Excel / GrabFood
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] rounded-full bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer inline-flex items-center justify-center"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex gap-2 text-xs font-bold">
          <button
            type="button"
            onClick={() => setTab('TEXT')}
            className={`min-h-[44px] px-4 py-2 rounded-xl cursor-pointer inline-flex items-center gap-2 ${
              tab === 'TEXT'
                ? 'bg-accent text-accent-text'
                : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
            }`}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Dán văn bản / CSV / Zalo (Chạy ngay)
          </button>
          <button
            type="button"
            onClick={() => setTab('IMAGE')}
            className={`min-h-[44px] px-4 py-2 rounded-xl cursor-pointer inline-flex items-center gap-2 ${
              tab === 'IMAGE'
                ? 'bg-accent text-accent-text'
                : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
            }`}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0z" />
            </svg>
            Tải ảnh tờ Menu giấy (AI Vision)
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-4 pr-1">
          {tab === 'TEXT' ? (
            <div className="space-y-2">
              <div className="flex justify-between items-center text-xs">
                <span className="font-bold text-ink-secondary">Nội dung thực đơn thô:</span>
                <button
                  type="button"
                  onClick={() => setRawText(SAMPLE_TEXT_MENU)}
                  className="min-h-[44px] px-2 text-accent font-bold hover:underline cursor-pointer inline-flex items-center gap-1"
                >
                  Điền mẫu menu thử nghiệm
                </button>
              </div>
              <textarea
                rows={6}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="Dán danh sách món (VD: Cà phê sữa đá - 29k / 35k / 39k)..."
                className="w-full p-3 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono outline-none focus:border-accent"
              />
            </div>
          ) : (
            <div className="border-2 border-dashed border-border-strong rounded-2xl p-6 text-center space-y-3 bg-surface-1">
              <input
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="text-xs text-ink-primary"
              />
              {imagePreview ? (
                <img
                  src={imagePreview}
                  alt="Ảnh menu tải lên"
                  className="max-h-48 mx-auto rounded-xl border border-border-subtle"
                />
              ) : (
                <p className="text-xs text-ink-secondary">
                  Chọn ảnh chụp thực đơn (JPEG/PNG). Cần cấu hình <code>GEMINI_API_KEY</code> trên backend để AI Vision đọc trực tiếp từ ảnh.
                </p>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={parsing}
            onClick={handleParse}
            className="w-full min-h-[44px] bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold rounded-xl text-xs cursor-pointer disabled:opacity-50 inline-flex items-center justify-center gap-2"
          >
            {parsing ? 'AI đang phân tích thực đơn...' : 'Bóc tách tự động Tên món, Nhóm & Bảng giá Size'}
          </button>

          {/* Bảng xem trước & chỉnh sửa */}
          {parsedItems.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-extrabold text-status-success">
                  Xem trước <span className="font-mono-num">{parsedItems.length}</span> món ({engineUsed})
                </span>
                <span className="text-ink-muted">Bạn có thể sửa nhanh giá trước khi lưu</span>
              </div>
              <div className="overflow-x-auto border border-border-subtle rounded-xl bg-surface-1">
                <table className="w-full text-xs text-left">
                  <thead className="bg-surface-3 text-ink-secondary uppercase">
                    <tr>
                      <th className="p-2">Mã</th>
                      <th className="p-2">Tên món</th>
                      <th className="p-2">Nhóm</th>
                      <th className="p-2">Size S</th>
                      <th className="p-2">Size M</th>
                      <th className="p-2">Size L</th>
                      <th className="p-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {parsedItems.map((it, idx) => (
                      <tr key={idx}>
                        <td className="p-1.5">
                          <input
                            value={it.maMon}
                            onChange={(e) => updateRow(idx, 'maMon', e.target.value)}
                            className="w-16 px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded font-mono-num"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            value={it.tenMon}
                            onChange={(e) => updateRow(idx, 'tenMon', e.target.value)}
                            className="w-full min-w-[140px] px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded font-bold"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            value={it.nhomMon}
                            onChange={(e) => updateRow(idx, 'nhomMon', e.target.value)}
                            className="w-28 px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={0}
                            value={it.giaS}
                            onChange={(e) => updateRow(idx, 'giaS', Math.max(0, Number(e.target.value) || 0))}
                            className="w-20 px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded text-right font-mono-num"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={0}
                            value={it.giaM}
                            onChange={(e) => updateRow(idx, 'giaM', Math.max(0, Number(e.target.value) || 0))}
                            className="w-20 px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded text-right font-mono-num"
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min={0}
                            value={it.giaL}
                            onChange={(e) => updateRow(idx, 'giaL', Math.max(0, Number(e.target.value) || 0))}
                            className="w-20 px-2 py-1 bg-surface-1 border border-border-strong text-ink-primary rounded text-right font-mono-num"
                          />
                        </td>
                        <td className="p-1.5">
                          <button
                            type="button"
                            onClick={() => setParsedItems((prev) => prev.filter((_, i) => i !== idx))}
                            className="min-h-[44px] min-w-[44px] text-status-danger font-bold cursor-pointer inline-flex items-center justify-center"
                          >
                            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border-subtle pt-3">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
          >
            Đóng
          </button>
          <button
            type="button"
            disabled={importing || parsedItems.length === 0}
            onClick={handleImportAll}
            className="btn btn-primary px-6 text-xs font-extrabold"
          >
            {importing ? 'Đang lưu vào POS...' : `Nhập toàn bộ ${parsedItems.length} món vào POS`}
          </button>
        </div>
      </div>
    </div>
  )
}
