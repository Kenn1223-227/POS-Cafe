import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { useSocketEvents } from '../../socket/useSocketEvents'
import { orderService } from '../../services/orderService'
import { useAuthStore, getActiveBranchId } from '../../store/authStore'
import { playNewOrderSound } from '../../utils/sound'

// Dọn khóa hàng đợi cũ từng lưu sai nguồn sự thật ở localStorage
const KHOA_QUEUE_CU = 'waiter_ready_queue'
// Lưới an toàn: đồng bộ nền mỗi 20 giây phòng trường hợp socket rớt ngầm
const CHU_KY_DONG_BO_MS = 20000

const gioHienThi = (v) => {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('vi-VN')
}

export default function WaiterPage() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()

  const [readyList, setReadyList] = useState([])
  const [daTai, setDaTai] = useState(false)
  const [loiDongBo, setLoiDongBo] = useState(false)
  const [lanDongBoCuoi, setLanDongBoCuoi] = useState(null)
  const [dangXuLy, setDangXuLy] = useState(() => new Set())

  const yeuCauRef = useRef(0)    // số thứ tự request gần nhất đã gửi
  const daApDungRef = useRef(0)  // bỏ qua phản hồi cũ đến muộn
  const daThayRef = useRef(null) // null = lần tải đầu tiên (chưa bật toast món mới)

  const dongBo = useCallback(async () => {
    const stt = ++yeuCauRef.current
    try {
      const raw = await orderService.getChoPhucVu({ silent: true })
      if (stt < daApDungRef.current) return
      daApDungRef.current = stt

      const ds = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw?.danhSach)
        ? raw.danhSach
        : []

      const ids = new Set(ds.map((m) => m.maCTHD))
      if (daThayRef.current) {
        const moi = ds.filter((m) => !daThayRef.current.has(m.maCTHD))
        if (moi.length > 0) {
          playNewOrderSound()
          const nhanBan = [...new Set(moi.map((m) => m.tenBan || 'Mang đi'))].join(', ')
          toast.success(`🛎️ ${moi.length} món đã pha xong (${nhanBan})`)
        }
      }
      daThayRef.current = ids

      setReadyList(ds)
      setDaTai(true)
      setLoiDongBo(false)
      setLanDongBoCuoi(new Date())
    } catch (err) {
      const status = err.response?.status
      if (status === 401 || (status === 403 && /^Token/i.test(err.response?.data?.message || ''))) {
        toast.error('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại')
        logout()
        navigate('/login', { replace: true })
        return
      }
      setLoiDongBo(true)
    }
  }, [logout, navigate])

  // Mở trang + polling 20s + đồng bộ ngay khi màn hình tablet/điện thoại sáng lại
  useEffect(() => {
    localStorage.removeItem(KHOA_QUEUE_CU)
    const lanDau = setTimeout(dongBo, 0)
    const timer = setInterval(dongBo, CHU_KY_DONG_BO_MS)
    const khiHienLai = () => {
      if (document.visibilityState === 'visible') dongBo()
    }
    document.addEventListener('visibilitychange', khiHienLai)
    return () => {
      clearTimeout(lanDau)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', khiHienLai)
    }
  }, [dongBo])

  const recentAllReadyRef = useRef(new Map())
  const handleOrderAllReady = (info) => {
    const key = String(info?.maHoaDon || info?.soThuTuHienThi || info?.tenBan || 'ready')
    const now = Date.now()
    const lastSeen = recentAllReadyRef.current.get(key) || 0
    if (now - lastSeen < 2000) return
    recentAllReadyRef.current.set(key, now)
    toast.success(
      `✅ ĐỦ 100% MÓN — ${info?.tenBan || `Đơn #${info?.soThuTuHienThi || info?.maHoaDon}`} sẵn sàng bưng!`,
      { duration: 6000 }
    )
    dongBo()
  }

  // Socket làm tín hiệu kéo lại dữ liệu mới nhất từ server (không cộng tay payload)
  useSocketEvents({
    connect: () => {
      dongBo()
    },
    'menu:86_updated': (payload) => {
      if (payload?.tenNL || payload?.tenMon) {
        toast(
          payload.action === 'UNLOCK' || payload.tamHet === false
            ? `✅ Đã mở bán lại: ${payload.tenNL || payload.tenMon}`
            : `🚫 Tạm hết (86): ${payload.tenNL || payload.tenMon}`
        )
      }
    },
    ORDER_RUSH_UPDATED: (info) => {
      toast(info?.rush ? `🔥 Đơn #${info.maHoaDon} vừa được đặt ưu tiên GẤP!` : `Đã gỡ cờ GẤP đơn #${info?.maHoaDon}`)
      dongBo()
    },
    MON_DA_XONG: dongBo,
    MON_DA_PHUC_VU: dongBo,
    MON_BI_HUY: dongBo,
    BAN_CHUYEN: dongBo,
    DATBAN_CAP_NHAT: dongBo,
    MODIFIER_TAM_HET: ({ tenOption, tamHet } = {}) => {
      if (tenOption) {
        toast(tamHet ? `🚫 Tạm hết tùy chọn: ${tenOption}` : `✅ Đã mở lại tùy chọn: ${tenOption}`)
      }
    },
    ORDER_ALL_READY: handleOrderAllReady,
    'expo:order_all_ready': handleOrderAllReady,
  }, {
    subscribe: {
      branchId: getActiveBranchId(user),
      role: 'WAITER',
    },
  })

  const handleToggleRush = async (item) => {
    try {
      const isItemRemake = Boolean(item.isRemake || item.remakeOfCTHD)
      if (isItemRemake) return
      const isCurrentlyRush = Boolean(item.isRush) || Number(item.mucDoUuTien || 0) >= 2
      await orderService.setOrderRush(item.maHoaDon, { rush: !isCurrentlyRush })
      toast.success(!isCurrentlyRush ? `🔥 Đã đặt đơn #${item.maHoaDon} GẤP / RUSH!` : `Đã gỡ cờ GẤP / RUSH đơn #${item.maHoaDon}`)
      dongBo()
    } catch {
      // interceptor handles error
    }
  }

  const handleDelivered = async (item) => {
    if (dangXuLy.has(item.maCTHD)) return
    setDangXuLy((prev) => new Set(prev).add(item.maCTHD))
    try {
      await orderService.xacNhanPhucVu(item.maCTHD)
      toast.success(`Đã bưng: ${item.tenMon} → ${item.tenBan || 'Mang đi'}`)
      setReadyList((prev) => prev.filter((q) => q.maCTHD !== item.maCTHD))
    } catch {
      // Interceptor đã báo lỗi (vd. phục vụ khác vừa xác nhận xong); dongBo() bên dưới sẽ cập nhật lại
    } finally {
      setDangXuLy((prev) => {
        const n = new Set(prev)
        n.delete(item.maCTHD)
        return n
      })
      dongBo()
    }
  }

  return (
    <div className="min-h-screen bg-surface-1 text-ink-primary flex flex-col">
      <header className="bg-surface-2 border-b border-border-subtle text-ink-primary px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold text-ink-primary">Màn hình Phục Vụ (Waiter)</h1>
          <p className="text-xs text-ink-secondary flex flex-wrap items-center gap-1.5 mt-0.5">
            <span>Nhân viên: {user?.tenNV}</span>
            <span>•</span>
            <span className="font-mono-num font-semibold text-ink-primary">{readyList.length}</span>
            <span>món chờ bưng</span>
            <span>•</span>
            {loiDongBo ? (
              <span className="inline-flex items-center gap-1 text-status-danger font-semibold">
                <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
                </svg>
                Mất đồng bộ với máy chủ, đang thử lại...
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-status-success font-mono-num">
                <span className="w-2 h-2 rounded-full bg-status-success" aria-hidden="true" />
                Đồng bộ {lanDongBoCuoi ? lanDongBoCuoi.toLocaleTimeString('vi-VN') : '...'}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => navigate('/pos')}
            className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-4 text-xs gap-1.5"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 17.25v1.007a3 3 0 0 1-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0 1 15 18.257V17.25m6-12V15a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 15V5.25m18 0A2.25 2.25 0 0 0 18.75 3H5.25A2.25 2.25 0 0 0 3 5.25m18 0V12a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 12V5.25" />
            </svg>
            Về màn hình Order (/pos)
          </button>
          <button
            type="button"
            onClick={dongBo}
            className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-4 text-xs gap-1.5"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
            Tải lại
          </button>
          <button
            type="button"
            onClick={() => {
              logout()
              navigate('/login', { replace: true })
            }}
            className="btn bg-status-danger-bg hover:bg-status-danger text-status-danger hover:text-white border border-status-danger/30 px-4 text-xs gap-1.5"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0 0 13.5 3h-6a2.25 2.25 0 0 0-2.25 2.25v13.5A2.25 2.25 0 0 0 7.5 21h6a2.25 2.25 0 0 0 2.25-2.25V15m3 0 3-3m0 0-3-3m3 3H9" />
            </svg>
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="flex-1 p-4 sm:p-6 max-w-6xl w-full mx-auto">
        {!daTai ? (
          <div className="card p-12 text-center">
            <svg className="w-10 h-10 mx-auto mb-3 text-ink-muted animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
            <p className="text-ink-secondary font-medium">
              {loiDongBo ? 'Chưa tải được danh sách món, đang thử lại...' : 'Đang tải danh sách món chờ bưng...'}
            </p>
          </div>
        ) : readyList.length === 0 ? (
          <div className="card p-12 text-center">
            <svg className="w-10 h-10 mx-auto mb-3 text-ink-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 0 0 5.454-1.31A8.967 8.967 0 0 1 18 9.75V9A6 6 0 0 0 6 9v.75a8.967 8.967 0 0 1-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 0 1-5.714 0m5.714 0a3 3 0 1 1-5.714 0" />
            </svg>
            <p className="text-ink-secondary font-medium">
              Hiện chưa có món nào chờ bưng. Thông báo sẽ hiện tức thời khi Barista hoàn tất!
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {readyList.map((item) => {
              const isItemRush = Boolean(item.isRush) || Number(item.mucDoUuTien || 0) >= 2
              return (
                <div
                  key={item.maCTHD}
                  className="card p-5 border-l-4 border-l-status-success flex flex-col justify-between gap-4"
                >
                  <div>
                    <div className="flex items-center justify-between text-xs text-ink-secondary pb-2.5 border-b border-border-subtle">
                      <span className="font-bold text-accent text-sm">
                        {item.tenBan || 'Mang đi'}
                      </span>
                      <span className="font-mono-num">
                        {gioHienThi(item.thoiGianGoi)} • #{item.maHoaDon}
                      </span>
                    </div>

                    <div className="mt-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="font-display text-lg font-bold text-ink-primary">{item.tenMon}</h3>
                        <span className="px-2 py-0.5 rounded-md bg-accent-soft text-accent-soft-text font-bold text-xs shrink-0">
                          Size {item.kichThuoc}
                        </span>
                      </div>

                      <div className="flex items-center justify-between mt-2 gap-2">
                        <p className="font-mono-num text-xl font-extrabold text-status-success">
                          Số lượng: ×{item.soLuong}
                        </p>
                        {item.isRemake || item.remakeOfCTHD ? (
                          <span className="px-2.5 py-1 rounded-md text-xs font-extrabold bg-status-danger-bg text-status-danger border border-status-danger/30">
                            LÀM LẠI / REMAKE
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleToggleRush(item)}
                            className={`min-h-[44px] px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer inline-flex items-center gap-1.5 transition ${
                              isItemRush
                                ? 'bg-status-warning text-white'
                                : 'bg-surface-3 hover:bg-surface-1 border border-border-strong text-ink-primary'
                            }`}
                          >
                            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M15.362 5.214A8.252 8.252 0 0 1 12 21 8.25 8.25 0 0 1 6.038 7.047 8.287 8.287 0 0 0 9 9.601a8.983 8.983 0 0 1 3.361-6.867 8.21 8.21 0 0 0 3 2.48Z" />
                            </svg>
                            {isItemRush ? 'ĐANG GẤP / RUSH' : 'GẤP'}
                          </button>
                        )}
                      </div>

                      {Array.isArray(item.modifiersSnapshot) && item.modifiersSnapshot.length > 0 && (
                        <div className="mt-2.5 p-2.5 rounded-lg bg-surface-3 border border-border-subtle text-xs text-ink-primary flex flex-wrap gap-1.5">
                          {item.modifiersSnapshot.map((m, idx) => {
                            const mQty = Number(m.qty ?? m.soLuong ?? 1)
                            return (
                              <span
                                key={`${m.optionId || idx}`}
                                className="px-2 py-0.5 rounded bg-surface-1 border border-border-subtle font-semibold font-mono-num"
                              >
                                {m.tenInNgan || m.tenOption}
                                {mQty > 1 ? ` x${mQty}` : ''}
                              </span>
                            )
                          })}
                        </div>
                      )}

                      {item.toppings?.length > 0 && (
                        <div className="mt-2.5 p-2.5 rounded-lg bg-accent-soft/60 border border-border-subtle text-xs text-ink-primary space-y-0.5">
                          {item.toppings.map((t) => (
                            <p key={t.maTopping} className="font-semibold font-mono-num">
                              + {t.tenTopping} ×{t.soLuong}
                            </p>
                          ))}
                        </div>
                      )}

                      {item.ghiChu && (
                        <p className="mt-2.5 p-2.5 rounded-lg bg-surface-3 border border-border-subtle text-ink-secondary text-xs italic flex items-start gap-1.5">
                          <svg className="w-3.5 h-3.5 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125" />
                          </svg>
                          <span>{item.ghiChu}</span>
                        </p>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDelivered(item)}
                    disabled={dangXuLy.has(item.maCTHD)}
                    className="btn btn-primary w-full text-sm font-bold gap-2"
                  >
                    <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                    </svg>
                    {dangXuLy.has(item.maCTHD) ? 'Đang cập nhật...' : 'Đã bưng cho khách'}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </main>
    </div>
  )
}