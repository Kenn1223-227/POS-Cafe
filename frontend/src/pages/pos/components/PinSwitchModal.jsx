import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { authService } from '../../../services/authService'
import { useAuthStore } from '../../../store/authStore'
import { disconnectSocket } from '../../../socket/socketClient'
import { ROLE_LABEL, ROLE_HOME } from '../../../constants/roles'
import { parseStaffQuickList } from '../../../utils/staffQuickList'

const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫']

export default function PinSwitchModal({ isOpen, onClose, onSwitched }) {
  const { user, setAuth } = useAuthStore()
  const navigate = useNavigate()
  const [staffList, setStaffList] = useState([])
  const [loading, setLoading] = useState(false)
  const [selectedMaNV, setSelectedMaNV] = useState('')
  const [pin, setPin] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const loadStaff = useCallback(async () => {
    setLoading(true)
    try {
      const data = await authService.getStaffQuickList()
      const list = parseStaffQuickList(data)
      setStaffList(list)
      const firstOther = list.find((s) => s.daDatPin && s.maNV !== user?.maNV) || list.find((s) => s.daDatPin) || list[0]
      setSelectedMaNV(firstOther?.maNV || '')
    } catch {
      // Interceptor đã xử lý
    } finally {
      setLoading(false)
    }
  }, [user?.maNV])

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      setPin('')
      void loadStaff()
    }, 0)
    return () => clearTimeout(t)
  }, [isOpen, loadStaff])

  if (!isOpen) return null

  const selectedStaff = staffList.find((s) => s.maNV === selectedMaNV) || null

  const handleKeyPress = (k) => {
    if (k === 'C') return setPin('')
    if (k === '⌫') return setPin((p) => p.slice(0, -1))
    setPin((p) => (p.length < 6 ? p + k : p))
  }

  const handleSubmit = async (e) => {
    e?.preventDefault()
    if (!selectedMaNV) {
      toast.error('Vui lòng chọn nhân viên cần chuyển sang!')
      return
    }
    if (!/^\d{4,6}$/.test(pin)) {
      toast.error('Vui lòng nhập mã PIN gồm 4–6 chữ số!')
      return
    }
    setSubmitting(true)
    try {
      const res = await authService.pinSwitch(selectedMaNV, pin)
      // Ngắt socket cũ để mở lại kết nối bằng JWT nhân viên mới
      disconnectSocket()
      setAuth(res.token, res.user, res.offlineSyncProof || null)
      toast.success(res.message || `Đã chuyển sang ${res.user.tenNV}!`)
      setPin('')
      onClose()
      if (typeof onSwitched === 'function') onSwitched(res.user)
      // Nếu chuyển sang Barista -> đưa thẳng về KDS; ngược lại giữ POS hoặc về trang mặc định vai trò
      if (Number(res.user.vaiTro) === 2) {
        navigate('/barista', { replace: true })
      } else if (![1, 3, 4].includes(Number(res.user.vaiTro))) {
        navigate(ROLE_HOME[res.user.vaiTro] || '/pos', { replace: true })
      }
    } catch {
      setPin('')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" />
              </svg>
              <span>Chuyển Nhân Viên Nhanh (Mã PIN)</span>
            </h3>
            <p className="text-xs text-ink-secondary">
              Đang đăng nhập: <b className="text-ink-primary">{user?.tenNV}</b> ({ROLE_LABEL[user?.vaiTro]})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        {loading ? (
          <p className="text-center text-xs text-ink-muted py-8">Đang tải danh sách nhân viên...</p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <p className="text-xs font-bold text-ink-secondary">1. Chọn nhân viên nhận máy:</p>
              <div className="grid grid-cols-2 gap-2 max-h-36 overflow-y-auto pr-1">
                {staffList.map((nv) => {
                  const isSel = nv.maNV === selectedMaNV
                  const isCurrent = nv.maNV === user?.maNV
                  return (
                    <button
                      key={nv.maNV}
                      type="button"
                      onClick={() => {
                        setSelectedMaNV(nv.maNV)
                        setPin('')
                      }}
                      className={`min-h-[44px] p-2.5 rounded-xl border text-left transition cursor-pointer ${
                        isSel
                          ? 'bg-accent text-accent-text border-accent shadow-xs'
                          : 'bg-surface-2 hover:bg-surface-3 border-border-subtle text-ink-primary'
                      }`}
                    >
                      <p className="font-extrabold text-xs truncate">
                        {nv.tenNV} {isCurrent ? '(Hiện tại)' : ''}
                      </p>
                      <p className={`text-[10px] mt-0.5 ${isSel ? 'opacity-90' : 'text-ink-secondary'}`}>
                        {ROLE_LABEL[nv.vaiTro]} • {nv.daDatPin ? 'Đã có PIN' : 'Chưa có PIN'}
                      </p>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-bold text-ink-secondary">
                2. Nhập mã PIN 4–6 số {selectedStaff ? `của ${selectedStaff.tenNV}` : ''}:
              </p>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="• • • •"
                className="w-full min-h-[48px] py-2.5 text-center text-2xl font-black font-mono-num tracking-[0.6em] bg-surface-2 text-ink-primary border-2 border-border-strong rounded-xl outline-none focus:border-accent"
              />
              <div className="grid grid-cols-3 gap-2">
                {KEYPAD.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => handleKeyPress(k)}
                    className={`min-h-12 rounded-xl font-black font-mono-num text-lg border cursor-pointer transition ${
                      k === 'C' || k === '⌫'
                        ? 'bg-surface-2 hover:bg-surface-3 text-ink-secondary border-border-subtle'
                        : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border-border-strong shadow-2xs'
                    }`}
                  >
                    {k}
                  </button>
                ))}
              </div>
            </div>

            {selectedStaff && !selectedStaff.daDatPin && (
              <p className="text-[11px] text-status-warning bg-status-warning-bg border border-border-strong rounded-xl p-2.5">
                Nhân viên này chưa có mã PIN. Quản lý hãy vào <b>Admin → Nhân sự → Đặt PIN</b> để cấp PIN 4–6 số.
              </p>
            )}

            <button
              type="submit"
              disabled={submitting || pin.length < 4 || !selectedStaff?.daDatPin}
              className="w-full min-h-12 btn btn-primary rounded-xl text-sm font-extrabold"
            >
              {submitting ? 'Đang xác thực PIN...' : 'Xác nhận đổi nhân viên'}
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
