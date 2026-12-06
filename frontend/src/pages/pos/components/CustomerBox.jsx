import { useState, memo } from 'react'
import toast from 'react-hot-toast'
import { khachHangService } from '../../../services/khachHangService'
import { useAuthStore } from '../../../store/authStore'
import { searchCachedCustomers } from '../../../offline/offlineDb'
import { isNetworkError } from '../../../offline/syncEngine'

const CustomerBox = memo(function CustomerBox({ customer, onSelectCustomer, inputRef }) {
  const user = useAuthStore((s) => s.user)
  const tenantId = String(user?.tenantId || '').trim()
  const [soDienThoai, setSoDienThoai] = useState('')
  const [tenKH, setTenKH] = useState('')
  const [needRegister, setNeedRegister] = useState(false)
  const [loading, setLoading] = useState(false)

  const handleOfflineLookup = async (sdt) => {
    if (!tenantId) {
      toast.error('Thiếu thông tin quán (TenantId)!')
      return false
    }
    const matches = await searchCachedCustomers(tenantId, sdt)
    if (matches.length > 0) {
      const kh = matches[0]
      onSelectCustomer(kh)
      toast.success(`📡 Đã chọn KH (Offline Cache): ${kh.tenKH} • ${kh.diemTichLuy} điểm`)
      setNeedRegister(false)
      return true
    }
    toast.error('Đang ngoại tuyến — không tìm thấy khách hàng này trong bộ nhớ Offline!')
    return false
  }

  const handleSearch = async (e) => {
    e.preventDefault()
    const sdt = soDienThoai.trim()
    if (!sdt) {
      toast.error('Vui lòng nhập số điện thoại khách hàng')
      return
    }
    setLoading(true)
    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await handleOfflineLookup(sdt)
        return
      }
      if (!needRegister) {
        const kh = await khachHangService.traCuu(sdt, { silent: true })
        if (kh) {
          onSelectCustomer(kh)
          toast.success(`Đã chọn KH: ${kh.tenKH}`)
          setNeedRegister(false)
        } else {
          setNeedRegister(true)
          toast('Chưa có SĐT này, hãy nhập tên để đăng ký nhanh!', { icon: '📝' })
        }
      } else {
        if (!tenKH.trim()) {
          toast.error('Vui lòng nhập tên khách hàng mới')
          return
        }
        const res = await khachHangService.timHoacTao(sdt, tenKH.trim())
        onSelectCustomer(res.khachHang)
        toast.success(res.message || 'Đăng ký khách hàng thành công')
        setNeedRegister(false)
        setTenKH('')
      }
    } catch (err) {
      if (isNetworkError(err)) {
        await handleOfflineLookup(sdt)
      } else {
        toast.error(err?.response?.data?.message || 'Không thể tra cứu khách hàng')
      }
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="bg-surface-2 border border-border-subtle rounded-lg p-3.5 space-y-2">
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-ink-secondary">
          <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
          </svg>
          <span>Khách hàng thân thiết (Tích điểm)</span>
        </span>
        {customer && (
          <button
            type="button"
            onClick={() => {
              onSelectCustomer(null)
              setSoDienThoai('')
              setNeedRegister(false)
            }}
            className="min-h-11 px-2 text-xs text-status-danger font-semibold hover:underline cursor-pointer"
          >
            Bỏ gắn KH
          </button>
        )}
      </div>

      {customer ? (
        <div className="bg-surface-1 p-2.5 rounded-lg border border-border-subtle flex items-center justify-between text-xs">
          <div>
            <p className="font-bold text-ink-primary text-sm">{customer.tenKH}</p>
            <p className="text-ink-secondary font-mono-num">
              SĐT: {customer.soDienThoai} • Mã: {customer.maKH}
            </p>
          </div>
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-accent-soft text-accent-soft-text font-bold font-mono-num">
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" />
            </svg>
            <span>{customer.diemTichLuy} điểm</span>
          </span>
        </div>
      ) : (
        <form onSubmit={handleSearch} className="space-y-2">
          <div className="flex gap-2.5">
            <input
              ref={inputRef}
              type="tel"
              value={soDienThoai}
              onChange={(e) => {
                setSoDienThoai(e.target.value)
                setNeedRegister(false)
              }}
              placeholder="SĐT / 4 số cuối / Quét thẻ [F8]..."
              className="flex-1 min-h-12 px-3 py-2 bg-surface-1 text-ink-primary rounded-lg border border-border-strong text-xs font-mono-num outline-none focus:border-accent"
            />
            <button
              type="submit"
              disabled={loading}
              className="btn btn-primary min-h-12 px-4 py-2 text-xs shrink-0"
            >
              {loading ? '...' : needRegister ? 'Đăng ký' : 'Tra cứu [F8]'}
            </button>
          </div>

          {needRegister && (
            <input
              type="text"
              value={tenKH}
              onChange={(e) => setTenKH(e.target.value)}
              placeholder="Nhập họ tên khách hàng mới..."
              className="w-full min-h-12 px-3 py-2 bg-surface-1 text-ink-primary rounded-lg border border-accent text-xs outline-none"
              autoFocus
            />
          )}
        </form>
      )}
    </div>
  )
})

export default CustomerBox
