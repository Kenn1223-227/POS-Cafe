import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { useSocketEvents } from '../../socket/useSocketEvents'
import { getLastKdsSeq, updateLastKdsSeq } from '../../socket/socketClient'
import { orderService } from '../../services/orderService'
import { khoService } from '../../services/khoService'
import { sanPhamService } from '../../services/sanPhamService'
import { useAuthStore, getActiveBranchId } from '../../store/authStore'
import { ROLES } from '../../constants/roles'
import {
  playNewOrderSound,
  playRushOrRemakeSound,
  playCancelSound,
  playTableMovedSound,
  playAllReadySound,
  unlockAudioAndWakeLock,
} from '../../utils/sound'
import { printKdsItemLabels50x30 } from '../../utils/printHelper'
import { subscribeLanEvents, updateLanItemStatus } from '../../utils/lanHub'
import axiosClient from '../../api/axiosClient'

const KHOA_QUEUE_CU = 'barista_kds_queue'
const KHOA_TRAM_KDS = 'barista_kds_station'
const CHU_KY_DONG_BO_MS = 25000

const TRAM_KDS_LIST = [
  { id: 'ALL', label: 'Tất cả trạm', badge: 'Tất cả' },
  { id: 'BAR_CHINH', label: 'Bar Chính (Espresso)', badge: 'Bar Chính' },
  { id: 'BAR_LANH', label: 'Bar Lạnh (Trà/Đá xay)', badge: 'Bar Lạnh' },
  { id: 'BEP_BANH', label: 'Bếp & Bánh', badge: 'Bếp Bánh' },
]

const NHAN_TRANG_THAI = {
  ChoPhaChe: { text: 'Chờ pha', cls: 'bg-status-warning-bg text-status-warning' },
  DangLam: { text: 'Đang pha', cls: 'bg-accent-soft text-accent-soft-text' },
}

const gioHienThi = (v) => {
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })
}

const formatStt = (v) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? `#${String(n).padStart(2, '0')}` : null
}

const getElapsedMinutes = (thoiGianGoi, nowMs) => {
  const t = new Date(thoiGianGoi).getTime()
  if (Number.isNaN(t)) return 0
  return Math.max(0, Math.floor((nowMs - t) / 60000))
}

const getSlaStyle = (mins, dangHoan) => {
  if (dangHoan) return { border: 'border-border-subtle opacity-60', badge: 'bg-surface-3 text-ink-muted' }
  if (mins >= 10) return { border: 'border-status-danger ring-2 ring-status-danger/50 animate-pulse', badge: 'bg-status-danger text-white' }
  if (mins >= 5) return { border: 'border-status-warning', badge: 'bg-status-warning-bg text-status-warning' }
  return { border: 'border-status-success/60', badge: 'bg-status-success-bg text-status-success' }
}

export default function BaristaPage() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()

  const [queue, setQueue] = useState([])
  const [lanItems, setLanItems] = useState([])
  const [lanHubOnline, setLanHubOnline] = useState(false)
  const [recallList, setRecallList] = useState([])
  const [daTai, setDaTai] = useState(false)
  const [loiDongBo, setLoiDongBo] = useState(false)
  const [lanDongBoCuoi, setLanDongBoCuoi] = useState(null)
  const [hoan, setHoan] = useState(() => new Set())
  const [dangXuLy, setDangXuLy] = useState(() => new Set())
  const [lowStock, setLowStock] = useState([])
  const [soundEnabled, setSoundEnabled] = useState(true)
  const [wakeLockActive, setWakeLockActive] = useState(false)
  const [viewMode, setViewMode] = useState('ITEM') // 'ITEM' | 'TICKET' | 'BATCH' | 'EXPO' | 'RECALL'
  const [stationFilter, setStationFilter] = useState(
    () => localStorage.getItem(KHOA_TRAM_KDS) || 'ALL'
  )
  const [expoTickets, setExpoTickets] = useState([])
  const [clockOffsetMs, setClockOffsetMs] = useState(0)
  const [disconnectedOver5s, setDisconnectedOver5s] = useState(false)
  const [voidAlerts, setVoidAlerts] = useState([]) // [{ id, maCTHD, maHoaDon, tenMon, lyDo, at }]
  const [recentTableMoves, setRecentTableMoves] = useState({})
  const [resumePrintItem, setResumePrintItem] = useState(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Drawer báo hết món / topping / nguyên liệu (86'ing)
  const [show86Modal, setShow86Modal] = useState(false)
  const [tab86, setTab86] = useState('MENU') // 'MENU' | 'TOPPING' | 'INGREDIENT'
  const [menuList, setMenuList] = useState([])
  const [toppingList, setToppingList] = useState([])
  const [ingredientList, setIngredientList] = useState([])
  const [toggling86, setToggling86] = useState(null)

  const yeuCauRef = useRef(0)
  const daApDungRef = useRef(0)
  const daThayRef = useRef(null)
  const lastSeqRef = useRef(0)
  const soundRef = useRef(soundEnabled)
  const clockOffsetRef = useRef(0)

  useEffect(() => {
    soundRef.current = soundEnabled
  }, [soundEnabled])

  useEffect(() => {
    clockOffsetRef.current = clockOffsetMs
  }, [clockOffsetMs])

  // Ticker cập nhật SLA timer mỗi 10 giây (tự động bù lệch đồng hồ iPad bằng clockOffsetMs của Server!)
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now() + clockOffsetRef.current), 10000)
    return () => clearInterval(id)
  }, [])

  // Tự động dọn cảnh báo hủy món sau 60 giây nếu Barista chưa bấm xác nhận
  useEffect(() => {
    if (voidAlerts.length === 0) return
    const timer = setInterval(() => {
      const cutoff = Date.now() - 60000
      setVoidAlerts((prev) => prev.filter((a) => a.at > cutoff))
    }, 5000)
    return () => clearInterval(timer)
  }, [voidAlerts.length])

  const dongBo = useCallback(async () => {
    const stt = ++yeuCauRef.current
    try {
      const branchId = getActiveBranchId(user)
      const sinceSeq = Math.max(lastSeqRef.current, getLastKdsSeq())
      const [syncData, cb, vuaTra] = await Promise.all([
        orderService.syncKds(
          { branchId, station: stationFilter, lastSeq: sinceSeq },
          { silent: true }
        ),
        khoService.canhBao().catch(() => null),
        orderService.getVuaTra({ silent: true }).catch(() => null),
      ])
      if (stt < daApDungRef.current) return
      daApDungRef.current = stt

      // Bù lệch đồng hồ thiết bị iPad (Clock-Skew Compensation) chuẩn theo giờ Server
      if (syncData?.serverNowMs) {
        const offset = Number(syncData.serverNowMs) - Date.now()
        setClockOffsetMs(offset)
        setNowMs(Date.now() + offset)
      }
      if (syncData?.latestSeq) {
        const nextSeq = Math.max(sinceSeq, Number(syncData.latestSeq))
        lastSeqRef.current = nextSeq
        updateLastKdsSeq(nextSeq)
      }

      // Replay các sự kiện bị lỡ trong lúc rớt Wi-Fi (hủy món, đổi bàn, remake)
      if (Array.isArray(syncData?.missedEvents) && syncData.missedEvents.length > 0) {
        for (const ev of syncData.missedEvents) {
          if (ev.eventType === 'ITEM_VOID' || ev.eventType === 'ITEM_SWAP') {
            setVoidAlerts((prev) => [
              {
                id: `${ev.seq}-${ev.payload?.maCTHD || ev.payload?.oldMaCTHD || Date.now()}`,
                maCTHD: ev.payload?.maCTHD || ev.payload?.oldMaCTHD,
                maHoaDon: ev.maHoaDon,
                tenMon: ev.payload?.tenMon || ev.payload?.oldTenMon || 'Món vừa hủy/đổi',
                lyDo: ev.payload?.lyDo || 'Đã hủy trong lúc mất Wi-Fi',
                at: Date.now(),
              },
              ...prev.slice(0, 9),
            ])
          }
        }
      }

      const ds = Array.isArray(syncData?.tickets) ? syncData.tickets : []
      const ids = new Set(ds.map((m) => m.maCTHD))
      if (daThayRef.current) {
        const moi = ds.filter((m) => !daThayRef.current.has(m.maCTHD))
        if (moi.length > 0) {
          const hasRemake = moi.some((m) => Boolean(m.isRemake || m.remakeOfCTHD))
          const hasRush = moi.some(
            (m) => !m.isRemake && !m.remakeOfCTHD && (Boolean(m.isRush) || Number(m.mucDoUuTien || 0) >= 2)
          )
          if (soundRef.current) {
            if (hasRemake || hasRush) playRushOrRemakeSound()
            else playNewOrderSound()
          }
          const nhanBan = [...new Set(moi.map((m) => m.tenBan || 'Mang đi'))].join(', ')
          toast.success(
            hasRemake
              ? `⚡ LÀM LẠI / REMAKE ƯU TIÊN (${nhanBan})`
              : hasRush
              ? `🔥 ĐƠN GẤP / RUSH (${nhanBan})`
              : `🔔 ${moi.length} món mới (${nhanBan})`
          )
        }
      }
      daThayRef.current = ids

      setQueue(ds)
      if (Array.isArray(syncData?.expoTickets)) setExpoTickets(syncData.expoTickets)
      if (Array.isArray(cb)) setLowStock(cb)
      if (Array.isArray(vuaTra)) setRecallList(vuaTra)
      setHoan((prev) => new Set([...prev].filter((id) => ids.has(id))))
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
  }, [logout, navigate, stationFilter, user])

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

  // [Phân hệ 7] Local-LAN KDS Sync Fallback: lắng nghe đơn Offline từ máy Thu ngân qua Wi-Fi LAN khi đứt Internet
  useEffect(() => {
    const tenantId = String(user?.tenantId || '').trim()
    if (!tenantId) return undefined
    const flattenOrders = (orders) =>
      (Array.isArray(orders) ? orders : [])
        .filter((o) => !o.syncedToCloud)
        .flatMap((o) => (o.items || []).filter((i) => i.trangThaiPhaChe !== 'DaXong'))

    const unsub = subscribeLanEvents(tenantId, {
      onConnected: () => setLanHubOnline(true),
      onError: () => setLanHubOnline(false),
      onSnapshot: (snap) => {
        setLanHubOnline(true)
        setLanItems(flattenOrders(snap?.orders))
      },
      onOrderCreated: (order) => {
        setLanHubOnline(true)
        const activeItems = (order?.items || []).filter((i) => i.trangThaiPhaChe !== 'DaXong')
        if (activeItems.length > 0) {
          if (soundRef.current) playNewOrderSound()
          toast.success(`📡 [LAN Offline] ${activeItems.length} món mới (${order.tableName || 'Mang đi'})`)
          setLanItems((prev) => [
            ...activeItems,
            ...prev.filter((p) => String(p.maHoaDon) !== String(order.offlineClientId || order.id)),
          ])
        }
      },
      onItemUpdated: ({ orderId, itemId, trangThaiPhaChe }) => {
        setLanItems((prev) =>
          trangThaiPhaChe === 'DaXong'
            ? prev.filter((i) => !(String(i.maHoaDon) === String(orderId) && String(i.maCTHD) === String(itemId)))
            : prev.map((i) =>
                String(i.maHoaDon) === String(orderId) && String(i.maCTHD) === String(itemId)
                  ? { ...i, trangThaiPhaChe }
                  : i
              )
        )
      },
      onOrderSynced: ({ orderId }) => {
        setLanItems((prev) => prev.filter((i) => String(i.maHoaDon) !== String(orderId)))
        void dongBo()
      },
    })
    return unsub
  }, [user?.tenantId, dongBo])

  useEffect(() => {
    localStorage.setItem(KHOA_TRAM_KDS, stationFilter)
  }, [stationFilter])

  const [expiringBatches, setExpiringBatches] = useState([])
  const [discardingLotId, setDiscardingLotId] = useState(null)

  const loadExpiringBatches = useCallback(async () => {
    try {
      const res = await axiosClient.get('/kds/expiring-batches', { silent: true })
      if (Array.isArray(res?.batches)) setExpiringBatches(res.batches)
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    void loadExpiringBatches()
    const timer = setInterval(() => void loadExpiringBatches(), 60000)
    return () => clearInterval(timer)
  }, [loadExpiringBatches])

  const handleDiscardExpiredBatch = async (lotId) => {
    setDiscardingLotId(lotId)
    try {
      const res = await axiosClient.post(`/kds/batches/${lotId}/discard-expired`, {
        lyDo: 'Xuất hủy 1 chạm mẻ hết hạn từ màn hình KDS',
      })
      toast.success(res?.message || '🗑️ Đã xuất hủy mẻ hết hạn!')
      setExpiringBatches((prev) => prev.filter((b) => Number(b.lotId) !== Number(lotId)))
    } catch {
      // Interceptor xử lý
    } finally {
      setDiscardingLotId(null)
    }
  }

  useSocketEvents({
    'kds:batch_expiring_warning': (payload) => {
      if (Array.isArray(payload?.batches)) {
        setExpiringBatches(payload.batches)
        if (payload.batches.length > 0 && soundRef.current) {
          playRushOrRemakeSound()
        }
      }
    },
    CONNECTION_STATE: ({ disconnectedOver5s: isAlert }) => {
      setDisconnectedOver5s(Boolean(isAlert))
    },
    connect: () => {
      setDisconnectedOver5s(false)
      void dongBo()
    },
    RECONNECTED: ({ lastSeq } = {}) => {
      if (lastSeq) {
        lastSeqRef.current = Math.max(lastSeqRef.current, Number(lastSeq))
      }
      setDisconnectedOver5s(false)
      void dongBo()
    },
    'order:new': (info) => {
      if (info?.seq) {
        const nextSeq = Math.max(lastSeqRef.current, Number(info.seq))
        lastSeqRef.current = nextSeq
        updateLastKdsSeq(nextSeq)
      }
      void dongBo()
    },
    CO_DON_MOI: dongBo,
    MON_DANG_LAM: dongBo,
    MON_DA_XONG: dongBo,
    MON_HOAN_TAC: dongBo,
    MODIFIER_TAM_HET: ({ tenOption, tamHet } = {}) => {
      if (tenOption) {
        toast(tamHet ? `🚫 Tạm hết tùy chọn: ${tenOption}` : `✅ Đã mở lại tùy chọn: ${tenOption}`)
      }
      void dongBo()
    },
    'kds:item_recalled': dongBo,
    'kds:remake': (info) => {
      if (info?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, Number(info.seq))
      if (soundRef.current) playRushOrRemakeSound()
      toast.error(`⚡ VÉ LÀM LẠI (0đ • Ưu tiên cao nhất): ${info?.mon?.tenMon || ''}`, { duration: 7000 })
      void dongBo()
    },
    ORDER_RUSH_UPDATED: (info) => {
      if (info?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, Number(info.seq))
      if (info?.rush && soundRef.current) playRushOrRemakeSound()
      toast(
        info?.rush
          ? `🔥 ĐƠN GẤP: #${info.maHoaDon} vừa được đặt ưu tiên cao nhất!`
          : `Đã gỡ cờ GẤP cho đơn #${info?.maHoaDon}`,
        { duration: 5000 }
      )
      void dongBo()
    },
    ORDER_ALL_READY: (info) => {
      if (soundRef.current) playAllReadySound()
      toast.success(
        `✅ ĐỦ 100% MÓN ĐA QUẦY — ${info?.tenBan || `Đơn #${info?.soThuTuHienThi || info?.maHoaDon}`} sẵn sàng bưng!`,
        { duration: 7000 }
      )
      void dongBo()
    },
    'kds:item_voided': (info) => {
      if (info?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, Number(info.seq))
      if (soundRef.current) playCancelSound()
      setVoidAlerts((prev) => [
        {
          id: `${Date.now()}-${info?.maCTHD || ''}`,
          maCTHD: info?.maCTHD,
          maHoaDon: info?.maHoaDon,
          tenMon: info?.tenMon || 'Món vừa bị hủy',
          lyDo: info?.lyDo || 'Quầy thu ngân hủy món',
          at: Date.now(),
        },
        ...prev.slice(0, 9),
      ])
      toast.error(`🚫 DỪNG PHA! Món "${info?.tenMon || ''}" vừa bị HỦY!`, { duration: 7000 })
      void dongBo()
    },
    'kds:item_swapped': (info) => {
      if (info?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, Number(info.seq))
      if (soundRef.current) playCancelSound()
      setVoidAlerts((prev) => [
        {
          id: `swap-${Date.now()}-${info?.oldMaCTHD || ''}`,
          maCTHD: info?.oldMaCTHD,
          maHoaDon: info?.maHoaDon,
          tenMon: `${info?.oldTenMon || 'Món cũ'} ➔ ${info?.monMoi?.tenMon || 'Món mới'}`,
          lyDo: info?.lyDo || 'Đổi món tại quầy',
          at: Date.now(),
        },
        ...prev.slice(0, 9),
      ])
      toast(`🔄 ĐỔI MÓN HĐ #${info?.maHoaDon}: ${info?.oldTenMon || ''} ➔ ${info?.monMoi?.tenMon || ''}`, { duration: 7000 })
      void dongBo()
    },
    MON_DA_DOI: (info) => {
      if (soundRef.current) playNewOrderSound()
      toast.success(
        `🔄 Đổi món HĐ #${info?.maHoaDon}: ${info?.monCu?.tenMon || ''} → ${info?.monMoi?.tenMon || ''}`,
        { duration: 5000 }
      )
      void dongBo()
    },
    BAN_CHUYEN: (info) => {
      if (soundRef.current) playTableMovedSound()
      const tenCu = info?.tenBanCu || info?.fromMaBan || 'Bàn cũ'
      const tenMoi = info?.tenBanMoi || info?.toMaBan || 'Bàn mới'
      toast(`🔄 Đổi bàn: ${tenCu} → ${tenMoi}`, { icon: '⚠️', duration: 6000 })
      if (info?.maHoaDon) {
        setRecentTableMoves((prev) => ({
          ...prev,
          [info.maHoaDon]: { tenBanCu: tenCu, tenBanMoi: tenMoi, at: Date.now() },
          ...(info.maHoaDonGoc
            ? { [info.maHoaDonGoc]: { tenBanCu: tenCu, tenBanMoi: tenMoi, at: Date.now() } }
            : {}),
        }))
      }
      void dongBo()
    },
    'kds:table_moved': (info) => {
      if (info?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, Number(info.seq))
      if (soundRef.current) playTableMovedSound()
      const tenCu = info?.fromTenBan || info?.fromMaBan || 'Bàn cũ'
      const tenMoi = info?.toTenBan || info?.toMaBan || 'Bàn mới'
      toast(`🔄 CHUYỂN BÀN: ${tenCu} ➔ ${tenMoi}`, { icon: '🔔', duration: 7000 })
      if (info?.maHoaDon) {
        setRecentTableMoves((prev) => ({
          ...prev,
          [info.maHoaDon]: { tenBanCu: tenCu, tenBanMoi: tenMoi, at: Date.now() },
        }))
      }
      void dongBo()
    },
    'kds:orders_merged': (info) => {
      if (soundRef.current) playNewOrderSound()
      toast(`🔗 Gộp bàn: ${info?.fromTenBan || ''} ➔ ${info?.toTenBan || ''}`, { duration: 6000 })
      void dongBo()
    },
    'kds:item_transferred': (info) => {
      if (soundRef.current) playNewOrderSound()
      toast(`🔄 Chuyển món: ${info?.fromTenBan || ''} ➔ ${info?.toTenBan || ''}`, { duration: 6000 })
      void dongBo()
    },
    'kds:course_fired': (info) => {
      if (soundRef.current) playNewOrderSound()
      toast.success(`🔥 BÁO BẾP RA MÓN (Course ${info?.courseNo || 2}) — HĐ #${info?.maHoaDon}!`, { duration: 6000 })
      void dongBo()
    },
    MON_BI_HUY: () => {
      if (soundRef.current) playCancelSound()
      toast.error('🚫 Có món vừa bị HỦY từ quầy thu ngân!')
      dongBo()
    },
  }, {
    subscribe: {
      branchId: getActiveBranchId(user),
      station: stationFilter,
      role: viewMode === 'EXPO' ? 'EXPO' : 'KDS',
    },
  })

  const handleStartDish = async (item) => {
    if (dangXuLy.has(item.maCTHD)) return
    setDangXuLy((prev) => new Set(prev).add(item.maCTHD))
    try {
      if (item.laDonLanOffline) {
        await updateLanItemStatus(item.maHoaDon, item.maCTHD, 'DangLam', user?.tenantId)
        setLanItems((prev) =>
          prev.map((q) => (q.maCTHD === item.maCTHD ? { ...q, trangThaiPhaChe: 'DangLam' } : q))
        )
        return
      }
      await orderService.nhanLam(item.maCTHD)
      setQueue((prev) =>
        prev.map((q) => (q.maCTHD === item.maCTHD ? { ...q, trangThaiPhaChe: 'DangLam' } : q))
      )
    } catch {
      // Interceptor xử lý
    } finally {
      setDangXuLy((prev) => {
        const n = new Set(prev)
        n.delete(item.maCTHD)
        return n
      })
      if (!item.laDonLanOffline) dongBo()
    }
  }

  const handleFinishDish = async (item, { skipSync = false } = {}) => {
    if (dangXuLy.has(item.maCTHD)) return
    setDangXuLy((prev) => new Set(prev).add(item.maCTHD))
    try {
      if (item.laDonLanOffline) {
        await updateLanItemStatus(item.maHoaDon, item.maCTHD, 'DaXong', user?.tenantId)
        toast.success(`📡 Đã trả món (LAN Offline): ${item.tenMon}`)
        setLanItems((prev) => prev.filter((q) => q.maCTHD !== item.maCTHD))
        return
      }
      await orderService.traMon(item.maCTHD)
      toast.success(`Đã trả món: ${item.tenMon}`)
      setQueue((prev) => prev.filter((q) => q.maCTHD !== item.maCTHD))
    } catch {
      // Interceptor xử lý
    } finally {
      setDangXuLy((prev) => {
        const n = new Set(prev)
        n.delete(item.maCTHD)
        return n
      })
      if (!item.laDonLanOffline && !skipSync) dongBo()
    }
  }

  const handleRecallDish = async (item) => {
    if (dangXuLy.has(item.maCTHD)) return
    setDangXuLy((prev) => new Set(prev).add(item.maCTHD))
    try {
      const res = await orderService.recallKdsItem(item.maCTHD)
      toast.success(res.message || `↩️ Đã hoàn tác món "${item.tenMon}" về hàng đợi`)
      setRecallList((prev) => prev.filter((q) => q.maCTHD !== item.maCTHD))
    } catch {
      // Interceptor xử lý
    } finally {
      setDangXuLy((prev) => {
        const n = new Set(prev)
        n.delete(item.maCTHD)
        return n
      })
      dongBo()
    }
  }

  const open86Drawer = async () => {
    setShow86Modal(true)
    try {
      const [menus, tps, nls] = await Promise.all([
        sanPhamService.getMenu(),
        orderService.getToppings().catch(() => []),
        khoService.getAllNguyenLieu().catch(() => []),
      ])
      setMenuList(Array.isArray(menus) ? menus : [])
      setToppingList(Array.isArray(tps) ? tps : [])
      setIngredientList(Array.isArray(nls) ? nls : [])
    } catch {
      // ignore
    }
  }

  const handleToggle86Ingredient = async (nl, tamHet) => {
    setToggling86(`NL_${nl.maNL}`)
    try {
      const res = await khoService.setNguyenLieuTamHet(nl.maNL, tamHet)
      toast.success(res.message, { duration: 4500 })
      const [menus, tps, nls] = await Promise.all([
        sanPhamService.getMenu().catch(() => null),
        orderService.getToppings().catch(() => null),
        khoService.getAllNguyenLieu().catch(() => null),
      ])
      if (Array.isArray(menus)) setMenuList(menus)
      if (Array.isArray(tps)) setToppingList(tps)
      if (Array.isArray(nls)) setIngredientList(nls)
    } catch {
      // Interceptor xử lý
    } finally {
      setToggling86(null)
    }
  }

  const handleToggle86Topping = async (tp) => {
    setToggling86(tp.maTopping)
    try {
      const nextState = !tp.tamHet
      const res = await orderService.setToppingTamHet(tp.maTopping, nextState)
      toast.success(res.message)
      setToppingList((prev) =>
        prev.map((t) => (t.maTopping === tp.maTopping ? { ...t, tamHet: nextState } : t))
      )
    } catch {
      // Interceptor xử lý
    } finally {
      setToggling86(null)
    }
  }

  const handleToggle86 = async (mon) => {
    setToggling86(mon.maMon)
    try {
      const nextState = !mon.tamHet
      const res = await sanPhamService.setTamHet(mon.maMon, nextState)
      toast.success(res.message)
      setMenuList((prev) =>
        prev.map((m) => (m.maMon === mon.maMon ? { ...m, tamHet: nextState } : m))
      )
    } catch {
      // Interceptor xử lý
    } finally {
      setToggling86(null)
    }
  }

  const toggleHoan = (maCTHD) =>
    setHoan((prev) => {
      const n = new Set(prev)
      if (n.has(maCTHD)) n.delete(maCTHD)
      else n.add(maCTHD)
      return n
    })

  // [Phân hệ 2 - Trụ cột 1] Dedup Cloud Socket vs Local LAN Hub bằng clientOrderUid (Cloud luôn thay thế vé LAN trùng mã!)
  const cloudClientUids = new Set(queue.map((q) => q.clientOrderUid).filter(Boolean))
  const dedupedLanItems = lanItems.filter((li) => !li.clientOrderUid || !cloudClientUids.has(li.clientOrderUid))
  const combinedQueue = [...dedupedLanItems, ...queue].sort((a, b) => {
    const pa = Number(a.mucDoUuTien || 0)
    const pb = Number(b.mucDoUuTien || 0)
    if (pb !== pa) return pb - pa
    return new Date(a.firedAt || a.thoiGianGoi || 0).getTime() - new Date(b.firedAt || b.thoiGianGoi || 0).getTime()
  })

  const stationCounts = {
    ALL: combinedQueue.reduce((s, q) => s + Number(q.soLuong || 1), 0),
    BAR_CHINH: combinedQueue
      .filter((q) => (q.tramCheBien || 'BAR_CHINH') === 'BAR_CHINH')
      .reduce((s, q) => s + Number(q.soLuong || 1), 0),
    BAR_LANH: combinedQueue
      .filter((q) => q.tramCheBien === 'BAR_LANH')
      .reduce((s, q) => s + Number(q.soLuong || 1), 0),
    BEP_BANH: combinedQueue
      .filter((q) => q.tramCheBien === 'BEP_BANH')
      .reduce((s, q) => s + Number(q.soLuong || 1), 0),
  }

  const filteredQueue =
    stationFilter === 'ALL'
      ? combinedQueue
      : combinedQueue.filter((q) => (q.tramCheBien || 'BAR_CHINH') === stationFilter)

  const hienThi = [
    ...filteredQueue.filter((q) => !hoan.has(q.maCTHD)),
    ...filteredQueue.filter((q) => hoan.has(q.maCTHD)),
  ]

  // Dữ liệu cho Chế độ Gom món (Batch Summary / All-Day View — nhóm theo MaMon, KichThuoc + gom phụ theo Mức đường đá / Ghi chú)
  const batchSummary = Object.values(
    filteredQueue.reduce((acc, item) => {
      const modLabel =
        Array.isArray(item.modifiersSnapshot) && item.modifiersSnapshot.length > 0
          ? item.modifiersSnapshot
              .map((m) => {
                const mQty = Number(m.qty ?? m.soLuong ?? 1)
                const lbl = m.tenInNgan || m.tenOption || ''
                return mQty > 1 ? `${lbl} x${mQty}` : lbl
              })
              .filter(Boolean)
              .sort()
              .join(', ')
          : ''
      const key = `${item.maMon}|${item.kichThuoc}|${modLabel}`
      if (!acc[key]) {
        acc[key] = {
          key,
          tenMon: item.tenMon,
          kichThuoc: item.kichThuoc,
          modLabel,
          tramCheBien: item.tramCheBien || 'BAR_CHINH',
          tongLy: 0,
          nhomGhiChuMap: {},
          chiTiet: [],
        }
      }
      const sl = Number(item.soLuong || 1)
      acc[key].tongLy += sl
      const tpLabel = item.toppings?.length
        ? ` (+${item.toppings.map((t) => t.tenTopping).join(', ')})`
        : ''
      const baseNote = [modLabel, (item.ghiChu || '').trim()].filter(Boolean).join(' • ') || 'Bình thường'
      const noteKey = `${baseNote}${tpLabel}`
      acc[key].nhomGhiChuMap[noteKey] = (acc[key].nhomGhiChuMap[noteKey] || 0) + sl
      acc[key].chiTiet.push(item)
      return acc
    }, {})
  ).sort((a, b) => b.tongLy - a.tongLy)

  // Dữ liệu cho Chế độ Theo Đơn (Ticket View)
  const tickets = Object.values(
    filteredQueue.reduce((acc, item) => {
      if (!acc[item.maHoaDon]) {
        acc[item.maHoaDon] = {
          maHoaDon: item.maHoaDon,
          soThuTuNgay: item.soThuTuNgay,
          tenBan: item.tenBan || 'Mang đi',
          soTheRung: item.soTheRung || null,
          tenKhachVangLai: item.tenKhachVangLai || null,
          thoiGianGoi: item.thoiGianGoi,
          items: [],
        }
      } else {
        if (!acc[item.maHoaDon].soTheRung && item.soTheRung) acc[item.maHoaDon].soTheRung = item.soTheRung
        if (!acc[item.maHoaDon].tenKhachVangLai && item.tenKhachVangLai) acc[item.maHoaDon].tenKhachVangLai = item.tenKhachVangLai
      }
      acc[item.maHoaDon].items.push(item)
      return acc
    }, {})
  )

  const batchFinishLockRef = useRef(false)
  const handleFinishWholeBatch = async (batch) => {
    if (batchFinishLockRef.current) return
    batchFinishLockRef.current = true
    try {
      await Promise.all(
        (batch.chiTiet || []).map((item) => handleFinishDish(item, { skipSync: true }))
      )
    } finally {
      batchFinishLockRef.current = false
      void dongBo()
    }
  }

  // [Phân hệ 2 - Trụ cột 2] Hỗ trợ Bàn phím Bump Bar USB quầy Bar (1-9: Xử lý thẻ #N, 0: Recall món mới nhất, Space/.: Trả FIFO)
  const bumpBarStateRef = useRef({
    show86Modal,
    hienThi,
    recallList,
    handleStartDish,
    handleFinishDish,
    handleRecallDish,
  })
  useEffect(() => {
    bumpBarStateRef.current = {
      show86Modal,
      hienThi,
      recallList,
      handleStartDish,
      handleFinishDish,
      handleRecallDish,
    }
  })

  useEffect(() => {
    const onKeyDown = (e) => {
      const {
        show86Modal: is86Open,
        hienThi: activeList,
        recallList: recList,
        handleStartDish: startDish,
        handleFinishDish: finishDish,
        handleRecallDish: recallDish,
      } = bumpBarStateRef.current
      if (is86Open) return
      const tag = e.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1
        const item = activeList[idx]
        if (!item) return
        e.preventDefault()
        if (item.trangThaiPhaChe === 'ChoPhaChe') void startDish(item)
        else void finishDish(item)
      } else if (e.key === '0') {
        if (recList[0]) {
          e.preventDefault()
          void recallDish(recList[0])
        }
      } else if (e.key === '.' || e.key === ' ') {
        const oldest = activeList[0]
        if (oldest) {
          e.preventDefault()
          void finishDish(oldest)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div data-theme="dark" className="min-h-screen bg-surface-1 text-ink-primary flex flex-col">
      {/* [Wave 3B — P1-04] Cảnh báo HSD Bán thành phẩm sắp hết hạn trên KDS + nút 1 chạm Hủy mẻ */}
      {expiringBatches.length > 0 && (
        <div className="bg-status-danger-bg border-b border-status-danger/50 px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-status-danger uppercase inline-flex items-center gap-1.5">
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
              </svg>
              Cảnh báo HSD Bán thành phẩm:
            </span>
            {expiringBatches.map((b) => (
              <span
                key={b.lotId}
                className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-surface-2 border border-status-danger/40 text-ink-primary"
              >
                <b>{b.tenNL}</b> (<span className="font-mono-num">{b.maLo}</span>) —{' '}
                <span className="font-mono-num">{b.isExpired ? 'ĐÃ HẾT HẠN' : `còn ${b.minutesLeft} phút`}</span>
                <button
                  type="button"
                  disabled={discardingLotId === b.lotId}
                  onClick={() => handleDiscardExpiredBatch(b.lotId)}
                  className="min-h-[44px] px-3 py-1 rounded-lg bg-status-danger hover:opacity-90 text-white font-bold cursor-pointer disabled:opacity-50"
                >
                  {discardingLotId === b.lotId ? 'Đang hủy...' : 'Hủy mẻ hết hạn'}
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
      <header className="bg-surface-2 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle">
        <div>
          <h1 className="font-display text-xl font-bold text-ink-primary">
            KDS Quầy Pha Chế (Barista)
          </h1>
          <p className="text-xs text-ink-secondary flex flex-wrap items-center gap-1.5 mt-0.5">
            <span>{user?.tenNV}</span>
            <span>•</span>
            <b className="font-mono-num text-ink-primary">{queue.length} dòng</b>
            <span className="font-mono-num">({queue.reduce((s, q) => s + Number(q.soLuong), 0)} ly chờ)</span>
            <span>•</span>
            {loiDongBo ? (
              <span className="inline-flex items-center gap-1 text-status-danger font-semibold">
                <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
                </svg>
                Mất đồng bộ, đang thử lại...
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-status-success font-mono-num">
                <span className="w-2 h-2 rounded-full bg-status-success" aria-hidden="true" />
                Đồng bộ {lanDongBoCuoi ? lanDongBoCuoi.toLocaleTimeString('vi-VN') : '...'}
              </span>
            )}
            {lanHubOnline && (
              <span className="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-status-success-bg text-status-success font-bold text-[11px] font-mono-num">
                LAN Hub ON{lanItems.length > 0 ? ` (${lanItems.length} món Offline)` : ''}
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Chuyển đổi 5 chế độ xem (bao gồm Expo Gom món đa quầy & KDS Recall 15p) */}
          <div className="bg-surface-3 p-1 rounded-xl flex flex-wrap gap-1 text-xs font-bold border border-border-subtle">
            {[
              { id: 'ITEM', label: 'Theo ly' },
              { id: 'TICKET', label: 'Theo đơn' },
              { id: 'BATCH', label: 'Gom mẻ' },
              { id: 'EXPO', label: `Expo (${expoTickets.length})` },
              { id: 'RECALL', label: `Vừa trả (${recallList.length})` },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setViewMode(m.id)}
                className={`min-h-[44px] px-3 py-1.5 rounded-lg cursor-pointer transition font-mono-num ${
                  viewMode === m.id
                    ? m.id === 'EXPO'
                      ? 'bg-status-success text-white'
                      : 'bg-accent text-accent-text'
                    : 'text-ink-secondary hover:bg-surface-2 hover:text-ink-primary'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={async () => {
              const res = await unlockAudioAndWakeLock()
              setSoundEnabled(true)
              setWakeLockActive(res.wakeLockActive)
              toast.success(
                res.wakeLockActive
                  ? '🔊 Đã kích hoạt âm báo & Giữ sáng màn hình (Wake Lock ON)!'
                  : '🔊 Đã kích hoạt âm báo quầy Bar!'
              )
            }}
            className={`btn px-3 text-xs gap-1.5 ${
              wakeLockActive
                ? 'bg-status-success-bg text-status-success border border-status-success/40'
                : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
            }`}
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
            </svg>
            {wakeLockActive ? 'Giữ sáng: ON' : 'Âm thanh & Giữ sáng'}
          </button>

          <button
            type="button"
            onClick={open86Drawer}
            className="btn bg-status-warning-bg hover:bg-status-warning text-status-warning hover:text-surface-1 border border-status-warning/40 px-3.5 text-xs gap-1.5"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 0 0 5.636 5.636m12.728 12.728A9 9 0 0 1 5.636 5.636m12.728 12.728L5.636 5.636" />
            </svg>
            Báo hết món (86)
          </button>

          <button
            type="button"
            onClick={dongBo}
            className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3.5 text-xs gap-1.5"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
            Tải lại
          </button>

          {[ROLES.QUAN_LY, ROLES.BARISTA].includes(Number(user?.vaiTro)) && (
            <button
              type="button"
              onClick={() => navigate('/stocktake')}
              className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3.5 text-xs"
              title="Kiểm kê kho mù 60s cuối ca"
            >
              Kiểm kho mù
            </button>
          )}

          {Number(user?.vaiTro) === ROLES.QUAN_LY && (
            <button
              type="button"
              onClick={() => navigate('/pos')}
              className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3.5 text-xs"
            >
              POS
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              logout()
              navigate('/login', { replace: true })
            }}
            className="btn bg-status-danger-bg hover:bg-status-danger text-status-danger hover:text-white border border-status-danger/30 px-3.5 text-xs"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      {/* Thanh phân tuyến Trạm pha chế / Bếp (Multi-Station KDS Routing) */}
      <div className="bg-surface-2 border-b border-border-subtle px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-ink-secondary font-bold mr-1">Trạm KDS:</span>
          {TRAM_KDS_LIST.map((tr) => (
            <button
              key={tr.id}
              type="button"
              onClick={() => setStationFilter(tr.id)}
              className={`min-h-[44px] px-3.5 py-1.5 rounded-xl font-bold cursor-pointer transition font-mono-num ${
                stationFilter === tr.id
                  ? 'bg-accent text-accent-text'
                  : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
              }`}
            >
              {tr.label} ({stationCounts[tr.id] || 0} ly)
            </button>
          ))}
        </div>
        {Object.keys(recentTableMoves).length > 0 && (
          <button
            type="button"
            onClick={() => setRecentTableMoves({})}
            className="min-h-[44px] px-3 py-1 rounded-lg bg-status-danger-bg hover:bg-status-danger text-status-danger hover:text-white border border-status-danger/40 font-bold cursor-pointer"
          >
            Đã xem thông báo đổi bàn ({Object.keys(recentTableMoves).length})
          </button>
        )}
      </div>

      {/* Cảnh báo đỏ nhấp nháy khi rớt Wi-Fi / Socket quá 5 giây */}
      {disconnectedOver5s && (
        <div className="bg-status-danger text-white px-6 py-2.5 text-sm font-bold flex items-center justify-between gap-3 animate-pulse">
          <span>MẤT KẾT NỐI QUẦY BAR QUÁ 5 GIÂY — Kiểm tra Wi-Fi! Hệ thống sẽ tự kéo bù các đơn bị lỡ ngay khi có mạng.</span>
          <button
            type="button"
            onClick={dongBo}
            className="min-h-[44px] px-4 py-1.5 rounded-lg bg-surface-1 text-ink-primary border border-border-strong font-bold text-xs cursor-pointer shrink-0"
          >
            Thử kéo bù ngay
          </button>
        </div>
      )}

      {/* Banner găm đỏ cảnh báo Hủy món / Đổi món yêu cầu Barista xác nhận "Đã thấy hủy" */}
      {voidAlerts.length > 0 && (
        <div className="bg-status-danger-bg border-b-2 border-status-danger px-5 py-2.5 space-y-1.5">
          {voidAlerts.map((al) => (
            <div
              key={al.id}
              className="flex flex-wrap items-center justify-between gap-2 bg-surface-2 border border-status-danger/50 rounded-xl px-4 py-2 text-xs text-ink-primary"
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-2 py-0.5 rounded bg-status-danger text-white font-bold animate-pulse">
                  DỪNG PHA / HỦY MÓN
                </span>
                <span className="line-through font-bold text-ink-primary text-sm">{al.tenMon}</span>
                <span className="text-ink-secondary font-mono-num">(HĐ #{al.maHoaDon} • {al.lyDo})</span>
              </div>
              <button
                type="button"
                onClick={() => setVoidAlerts((prev) => prev.filter((x) => x.id !== al.id))}
                className="min-h-[44px] px-3.5 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer"
              >
                ✓ Đã thấy hủy
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Thanh cảnh báo tồn kho thấp */}
      {lowStock.length > 0 && (
        <div className="bg-status-danger-bg border-b border-status-danger/30 px-6 py-2 text-xs text-status-danger flex items-center gap-2 overflow-x-auto">
          <span className="font-bold shrink-0">Tồn kho thấp:</span>
          {lowStock.map((nl) => (
            <span
              key={nl.maNL}
              className="px-2.5 py-0.5 rounded-full bg-surface-2 border border-status-danger/40 text-ink-primary font-mono-num shrink-0"
            >
              {nl.tenNL}: còn {nl.tonKho} {nl.donViTinh}
            </span>
          ))}
        </div>
      )}

      <main className="flex-1 p-5">
        {!daTai ? (
          <div className="h-96 flex flex-col items-center justify-center text-ink-muted">
            <svg className="w-10 h-10 mb-3 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
            </svg>
            <p className="text-lg font-medium">Đang tải hàng đợi pha chế...</p>
          </div>
        ) : viewMode === 'EXPO' ? (
          /* Chế độ Trạm Gom Món Đa Quầy (Expo / Pass Screen) */
          expoTickets.length === 0 ? (
            <div className="h-96 flex flex-col items-center justify-center text-ink-muted">
              <svg className="w-10 h-10 mb-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
              </svg>
              <p className="text-lg font-medium">Chưa có đơn nào đang gom tại Trạm Expo</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {expoTickets.map((tk) => {
                const mins = getElapsedMinutes(tk.oldestTime, nowMs)
                return (
                  <div
                    key={tk.ticketKey}
                    className={`bg-surface-2 border-2 rounded-2xl p-5 flex flex-col justify-between space-y-3 ${
                      tk.allStationsReady
                        ? 'border-status-success ring-2 ring-status-success/40'
                        : 'border-border-subtle'
                    }`}
                  >
                    <div className="space-y-3">
                      <div className="flex items-center justify-between border-b border-border-subtle pb-2 gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {tk.soThuTuHienThi && (
                            <span className="px-2 py-0.5 rounded-md bg-accent text-accent-text font-bold font-mono-num text-xs">
                              #{tk.soThuTuHienThi}
                            </span>
                          )}
                          <span className="font-bold text-accent-soft-text text-base">
                            {tk.tenBan || 'Mang đi'}
                          </span>
                          <span className="text-xs text-ink-secondary font-mono-num">Đợt {tk.dotGoi}</span>
                        </div>
                        <span className="px-2 py-0.5 rounded-lg bg-surface-3 text-ink-primary text-xs font-bold font-mono-num">
                          {mins}p ({tk.doneItems}/{tk.totalItems})
                        </span>
                      </div>

                      {tk.hasRemake && (
                        <div className="px-3 py-1.5 rounded-xl bg-status-danger-bg text-status-danger border border-status-danger/30 text-xs font-bold text-center">
                          LÀM LẠI / REMAKE (0đ • ƯU TIÊN CAO NHẤT)
                        </div>
                      )}
                      {!tk.hasRemake && tk.hasRush && (
                        <div className="px-3 py-1.5 rounded-xl bg-status-warning-bg text-status-warning border border-status-warning/40 text-xs font-bold text-center">
                          GẤP / RUSH (ƯU TIÊN LÀM NGAY)
                        </div>
                      )}
                      {tk.allStationsReady && (
                        <div className="px-3 py-2 rounded-xl bg-status-success-bg text-status-success border border-status-success/40 text-xs font-bold text-center">
                          ✓ ĐỦ 100% MÓN ĐA QUẦY — SẴN SÀNG BƯNG / GỌI KHÁCH!
                        </div>
                      )}

                      <div className="flex flex-wrap gap-1.5 text-[11px] font-mono-num">
                        {(tk.stations || []).map((st) => (
                          <span
                            key={st.station}
                            className={`px-2.5 py-1 rounded-lg font-bold ${
                              st.ready
                                ? 'bg-status-success-bg text-status-success border border-status-success/40'
                                : 'bg-status-warning-bg text-status-warning border border-status-warning/40'
                            }`}
                          >
                            {st.ready ? '✓' : '•'} {st.station}: {st.done}/{st.total}
                          </span>
                        ))}
                      </div>

                      <div className="space-y-1.5 text-xs">
                        {(tk.items || []).map((it) => (
                          <div key={it.maCTHD} className="flex items-center justify-between bg-surface-3 px-3 py-2 rounded-lg">
                            <span className={it.trangThaiPhaChe === 'DaXong' || it.trangThaiPhaChe === 'DaPhucVu' ? 'text-status-success font-bold' : 'text-ink-primary'}>
                              {it.trangThaiPhaChe === 'DaXong' || it.trangThaiPhaChe === 'DaPhucVu' ? '✓ ' : '• '}
                              {it.tenMon} ({it.kichThuoc}) <span className="font-mono-num">×{it.soLuong}</span>
                            </span>
                            <span className="text-[11px] text-ink-secondary">{it.tramCheBien}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        ) : viewMode === 'RECALL' ? (
          /* Chế độ KDS Recall — Hoàn tác trả món trong 15 phút gần nhất */
          recallList.length === 0 ? (
            <div className="h-96 flex flex-col items-center justify-center text-ink-muted">
              <svg className="w-10 h-10 mb-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 15 3 9m0 0 6-6M3 9h12a6 6 0 0 1 0 12h-3" />
              </svg>
              <p className="text-lg font-medium">Chưa có món nào vừa trả trong 15 phút gần đây</p>
              <p className="text-xs text-ink-muted mt-1">
                Khi lỡ bấm nhầm &quot;Trả món&quot;, mở mục này để kéo món quay lại hàng đợi Đang pha.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {recallList.map((item) => {
                const stt = formatStt(item.soThuTuNgay)
                const doneMins = getElapsedMinutes(item.thoiGianXong || item.thoiGianGoi, nowMs)
                return (
                  <div
                    key={item.maCTHD}
                    className="bg-surface-2 border-2 border-border-strong rounded-2xl p-5 flex flex-col justify-between space-y-3"
                  >
                    <div>
                      <div className="flex items-center justify-between text-xs text-ink-secondary pb-2 border-b border-border-subtle gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {stt && (
                            <span className="px-2 py-0.5 rounded-md bg-accent text-accent-text font-bold font-mono-num text-xs">
                              {stt}
                            </span>
                          )}
                          <span className="font-bold text-accent-soft-text text-sm">
                            {item.tenBan || 'Mang đi'}
                          </span>
                        </div>
                        <span className="px-2 py-0.5 rounded-lg bg-status-success-bg text-status-success font-bold font-mono-num shrink-0">
                          ✓ {doneMins}p trước
                        </span>
                      </div>

                      <div className="my-3">
                        <div className="flex items-baseline justify-between gap-2">
                          <h3 className="font-display text-lg font-bold text-ink-primary">{item.tenMon}</h3>
                          <span className="px-2 py-0.5 rounded-lg bg-accent-soft text-accent-soft-text font-bold text-xs shrink-0">
                            Size {item.kichThuoc}
                          </span>
                        </div>
                        <p className="font-mono-num text-xl font-black text-status-success mt-1">×{item.soLuong}</p>
                        {item.toppings?.length > 0 && (
                          <p className="mt-1.5 text-xs text-accent-soft-text">
                            + {item.toppings.map((t) => `${t.tenTopping} ×${t.soLuong}`).join(', ')}
                          </p>
                        )}
                        {item.ghiChu && (
                          <p className="mt-1 text-xs text-ink-secondary italic">{item.ghiChu}</p>
                        )}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleRecallDish(item)}
                      disabled={dangXuLy.has(item.maCTHD)}
                      className="btn btn-primary w-full text-sm font-bold"
                    >
                      Hoàn tác về Đang pha
                    </button>
                  </div>
                )
              })}
            </div>
          )
        ) : filteredQueue.length === 0 ? (
          <div className="h-96 flex flex-col items-center justify-center text-ink-muted">
            <svg className="w-10 h-10 mb-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8Zm4-5v2m4-2v2m4-2v2" />
            </svg>
            <p className="text-lg font-medium">Hiện không có món nào đang chờ ở trạm này</p>
          </div>
        ) : viewMode === 'BATCH' ? (
          /* Chế độ Gom món pha theo mẻ (All-Day Batch View nhóm theo MaMon, KichThuoc, MucDuongDa) */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {batchSummary.map((b) => (
              <div
                key={b.key}
                className="bg-surface-2 border-2 border-border-strong rounded-2xl p-5 space-y-3 flex flex-col justify-between"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-border-subtle pb-3">
                    <div>
                      <h3 className="font-display text-xl font-bold text-ink-primary">{b.tenMon}</h3>
                      <span className="text-xs font-bold text-accent-soft-text">Size {b.kichThuoc}</span>
                    </div>
                    <span className="px-4 py-2 rounded-xl bg-status-success-bg text-status-success font-mono-num text-2xl font-black">
                      ×{b.tongLy}
                    </span>
                  </div>

                  {/* Bảng tóm tắt gom mẻ theo Mức đường/đá & Topping để Barista đong 1 lần */}
                  <div className="p-2.5 rounded-xl bg-accent-soft/50 border border-border-subtle space-y-1 text-xs">
                    <p className="font-bold text-accent-soft-text">Tóm tắt công thức mẻ ({b.tongLy} ly):</p>
                    {Object.entries(b.nhomGhiChuMap).map(([noteLabel, qty]) => (
                      <div key={noteLabel} className="flex items-center justify-between text-ink-primary">
                        <span className="truncate pr-2">• {noteLabel}</span>
                        <b className="px-2 py-0.5 rounded bg-surface-3 text-accent-soft-text font-mono-num shrink-0">
                          {qty} ly
                        </b>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {b.chiTiet.map((item) => {
                      const stt = formatStt(item.soThuTuNgay)
                      const itemIsRemake = Boolean(item.isRemake || item.remakeOfCTHD)
                      const itemIsRush = !itemIsRemake && (Boolean(item.isRush) || Number(item.mucDoUuTien || 0) >= 2)
                      return (
                        <div
                          key={item.maCTHD}
                          className={`p-2.5 rounded-xl bg-surface-3 flex items-center justify-between gap-2 text-xs ${
                            itemIsRemake
                              ? 'border border-status-danger/70'
                              : itemIsRush
                              ? 'border border-status-warning/70'
                              : 'border border-border-subtle'
                          }`}
                        >
                          <div>
                            <p className="font-bold text-accent-soft-text flex items-center gap-1.5 flex-wrap">
                              {stt && (
                                <span className="px-1.5 py-0.5 rounded bg-accent text-accent-text font-bold font-mono-num text-[11px]">
                                  {stt}
                                </span>
                              )}
                              {itemIsRemake && (
                                <span className="px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger font-bold text-[10px]">
                                  LÀM LẠI
                                </span>
                              )}
                              {itemIsRush && (
                                <span className="px-1.5 py-0.5 rounded bg-status-warning-bg text-status-warning font-bold text-[10px]">
                                  GẤP / RUSH
                                </span>
                              )}
                              <span className="text-ink-primary font-mono-num">
                                {item.tenBan || 'Mang đi'} (#{item.maHoaDon}) • x{item.soLuong}
                              </span>
                            </p>
                            {Array.isArray(item.modifiersSnapshot) && item.modifiersSnapshot.length > 0 && (
                              <p className="text-ink-secondary font-semibold">
                                {item.modifiersSnapshot
                                  .map((m) => {
                                    const mQty = Number(m.qty ?? m.soLuong ?? 1)
                                    const lbl = m.tenInNgan || m.tenOption || ''
                                    return mQty > 1 ? `${lbl} x${mQty}` : lbl
                                  })
                                  .join(', ')}
                              </p>
                            )}
                            {item.toppings?.length > 0 && (
                              <p className="text-accent-soft-text">
                                + {item.toppings.map((t) => `${t.tenTopping} x${t.soLuong}`).join(', ')}
                              </p>
                            )}
                            {item.ghiChu && <p className="text-ink-muted italic">{item.ghiChu}</p>}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleFinishDish(item)}
                            disabled={dangXuLy.has(item.maCTHD)}
                            className="btn bg-surface-1 hover:bg-surface-2 border border-border-strong text-ink-primary px-4 text-xs font-bold shrink-0"
                          >
                            ✓ Xong
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {b.chiTiet.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleFinishWholeBatch(b)}
                    className="btn btn-primary w-full text-sm font-bold"
                  >
                    ✓ Trả xong toàn bộ mẻ ({b.tongLy} ly)
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : viewMode === 'TICKET' ? (
          /* Chế độ Theo Đơn hàng (Ticket View) */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {tickets.map((tk) => {
              const mins = getElapsedMinutes(tk.thoiGianGoi, nowMs)
              const sla = getSlaStyle(mins, false)
              const stt = formatStt(tk.soThuTuNgay)
              return (
                <div
                  key={tk.maHoaDon}
                  className={`bg-surface-2 border-2 rounded-2xl p-5 flex flex-col justify-between space-y-3 ${sla.border}`}
                >
                  <div className="flex items-center justify-between border-b border-border-subtle pb-2 gap-2">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {stt && (
                        <span className="px-2 py-0.5 rounded-md bg-accent text-accent-text font-bold font-mono-num text-xs">
                          {stt}
                        </span>
                      )}
                      <span className="font-bold text-accent-soft-text text-base">{tk.tenBan}</span>
                      <span className="text-xs text-ink-secondary font-mono-num">#{tk.maHoaDon}</span>
                      {tk.soTheRung && (
                        <span className="px-2 py-0.5 rounded-md bg-accent-soft text-accent-soft-text font-bold font-mono-num text-xs">
                          Thẻ #{tk.soTheRung}
                        </span>
                      )}
                      {tk.tenKhachVangLai && (
                        <span className="px-2 py-0.5 rounded-md bg-surface-3 border border-border-subtle text-ink-primary font-bold text-xs">
                          {tk.tenKhachVangLai}
                        </span>
                      )}
                    </div>
                    <span className={`px-2.5 py-1 rounded-lg text-xs font-bold font-mono-num shrink-0 ${sla.badge}`}>
                      {mins} phút
                    </span>
                  </div>
                  <div className="space-y-2.5 flex-1">
                    {tk.items.map((item) => {
                      const tkItemRemake = Boolean(item.isRemake || item.remakeOfCTHD)
                      const tkItemRush = !tkItemRemake && (Boolean(item.isRush) || Number(item.mucDoUuTien || 0) >= 2)
                      return (
                      <div
                        key={item.maCTHD}
                        className={`p-3 rounded-xl bg-surface-3 space-y-2 ${
                          tkItemRemake
                            ? 'border border-status-danger/70'
                            : tkItemRush
                            ? 'border border-status-warning/70'
                            : 'border border-border-subtle'
                        }`}
                      >
                        <div className="flex justify-between items-start gap-2">
                          <div>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {tkItemRemake && (
                                <span className="px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger font-bold text-[10px]">
                                  LÀM LẠI / REMAKE
                                </span>
                              )}
                              {tkItemRush && (
                                <span className="px-1.5 py-0.5 rounded bg-status-warning-bg text-status-warning font-bold text-[10px]">
                                  GẤP / RUSH
                                </span>
                              )}
                              <p className="font-bold text-ink-primary text-sm">
                                {item.tenMon} ({item.kichThuoc}) <span className="font-mono-num">× {item.soLuong}</span>
                              </p>
                            </div>
                            {Array.isArray(item.modifiersSnapshot) && item.modifiersSnapshot.length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {item.modifiersSnapshot.map((m, idx) => {
                                  const mQty = Number(m.qty ?? m.soLuong ?? 1)
                                  const lbl = m.tenInNgan || m.tenOption || ''
                                  if (!lbl) return null
                                  return (
                                    <span
                                      key={`${m.optionId || idx}`}
                                      className="px-1.5 py-0.5 rounded bg-surface-1 border border-border-subtle text-ink-primary font-semibold text-[11px] font-mono-num"
                                    >
                                      {m.tenNhom ? `${m.tenNhom}: ` : ''}
                                      {lbl}
                                      {mQty > 1 ? ` ×${mQty}` : ''}
                                    </span>
                                  )
                                })}
                              </div>
                            )}
                            {item.toppings?.length > 0 && (
                              <p className="text-xs text-accent-soft-text font-mono-num">
                                + {item.toppings.map((t) => `${t.tenTopping} x${t.soLuong}`).join(', ')}
                              </p>
                            )}
                            {item.ghiChu && <p className="text-xs text-ink-secondary italic">{item.ghiChu}</p>}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleFinishDish(item)}
                            disabled={dangXuLy.has(item.maCTHD)}
                            className="btn btn-primary px-4 text-xs font-bold shrink-0"
                          >
                            ✓ Trả
                          </button>
                        </div>
                      </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          /* Chế độ Theo từng dòng món (Item View + SLA Timer + Nhận làm) */
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {hienThi.map((item, cardIdx) => {
              const dangHoan = hoan.has(item.maCTHD)
              const nhan = NHAN_TRANG_THAI[item.trangThaiPhaChe]
              const mins = getElapsedMinutes(item.firedAt || item.thoiGianGoi, nowMs)
              const sla = getSlaStyle(mins, dangHoan)
              const isMaking = item.trangThaiPhaChe === 'DangLam'
              const isRemake = Boolean(item.isRemake || item.remakeOfCTHD)
              const isRush = !isRemake && (Boolean(item.isRush) || Number(item.mucDoUuTien || 0) >= 2)
              const isOpenItem = Boolean(item.laMonThoiGia || item.tenMonTuyChinh || item.trongLuongGram)
              const stt = formatStt(item.soThuTuNgay)

              return (
                <div
                  key={item.maCTHD}
                  className={`bg-surface-2 border-2 rounded-2xl p-5 flex flex-col justify-between ${
                    isRemake
                      ? 'border-status-danger ring-2 ring-status-danger/50'
                      : isRush
                      ? 'border-status-warning ring-2 ring-status-warning/50'
                      : sla.border
                  }`}
                >
                  <div>
                    {isRemake && (
                      <div className="mb-2 px-3 py-1.5 rounded-xl bg-status-danger-bg text-status-danger border border-status-danger/30 text-xs font-bold flex items-center justify-between">
                        <span>LÀM LẠI / REMAKE (0đ • ƯU TIÊN CAO NHẤT)</span>
                        {cardIdx < 9 && <span className="px-1.5 py-0.5 rounded bg-surface-1 font-mono-num">Phím {cardIdx + 1}</span>}
                      </div>
                    )}
                    {isRush && (
                      <div className="mb-2 px-3 py-1.5 rounded-xl bg-status-warning-bg text-status-warning border border-status-warning/30 text-xs font-bold flex items-center justify-between">
                        <span>GẤP / RUSH (ƯU TIÊN LÀM NGAY)</span>
                        {cardIdx < 9 && <span className="px-1.5 py-0.5 rounded bg-surface-1 font-mono-num">Phím {cardIdx + 1}</span>}
                      </div>
                    )}
                    {isOpenItem && (
                      <div className="mb-2 px-2.5 py-1 rounded-lg bg-accent-soft border border-border-strong text-accent-soft-text text-[11px] font-bold font-mono-num">
                        OPEN ITEM{item.trongLuongGram ? ` • ${item.trongLuongGram}g` : ''}
                      </div>
                    )}
                    {recentTableMoves[item.maHoaDon] && (
                      <div className="mb-2.5 p-2 rounded-xl bg-status-danger-bg border border-status-danger/50 text-status-danger text-xs flex items-center justify-between gap-2 animate-pulse">
                        <span className="font-bold">
                          ĐỔI BÀN: {recentTableMoves[item.maHoaDon].tenBanCu} →{' '}
                          {recentTableMoves[item.maHoaDon].tenBanMoi}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            printKdsItemLabels50x30(item, {
                              tableMoveNotice: `${recentTableMoves[item.maHoaDon].tenBanCu} -> ${recentTableMoves[item.maHoaDon].tenBanMoi}`,
                            })
                          }
                          className="min-h-[44px] px-2.5 py-1 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-[11px] shrink-0 cursor-pointer"
                        >
                          In tem đính chính
                        </button>
                      </div>
                    )}
                    <div className="flex items-center justify-between text-xs text-ink-secondary pb-2 border-b border-border-subtle gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {stt && (
                          <span className="px-2 py-0.5 rounded-md bg-accent text-accent-text font-bold font-mono-num text-xs">
                            {stt}
                          </span>
                        )}
                        <span className="font-bold text-accent-soft-text text-sm">
                          {item.tenBan || 'Mang đi'}
                        </span>
                      </div>
                      <span className={`px-2 py-0.5 rounded-lg font-bold font-mono-num shrink-0 ${sla.badge}`}>
                        {mins}p • {gioHienThi(item.thoiGianGoi)}
                      </span>
                    </div>

                    <div className="my-3.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="font-display text-xl font-bold text-ink-primary">{item.tenMon}</h3>
                        <span className="px-2.5 py-1 rounded-lg bg-accent-soft text-accent-soft-text font-bold text-sm shrink-0">
                          Size {item.kichThuoc}
                        </span>
                      </div>
                      <div className="flex items-center justify-between mt-2 gap-2">
                        <p className="font-mono-num text-2xl font-black text-status-success">×{item.soLuong}</p>
                        <div className="flex items-center gap-1.5">
                          {!isRemake && (
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  const nextRush = !isRush
                                  await orderService.setOrderRush(item.maHoaDon, { rush: nextRush })
                                  toast.success(
                                    nextRush
                                      ? `🔥 Đã đặt ưu tiên GẤP / RUSH đơn #${item.maHoaDon}`
                                      : `Đã gỡ cờ GẤP / RUSH đơn #${item.maHoaDon}`
                                  )
                                  void dongBo()
                                } catch {
                                  // interceptor handles error
                                }
                              }}
                              className={`min-h-[44px] px-3 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                                isRush
                                  ? 'bg-status-warning text-surface-1'
                                  : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                              }`}
                            >
                              {isRush ? 'GẤP / RUSH' : 'Đặt gấp'}
                            </button>
                          )}
                          {nhan && (
                            <span className={`px-2.5 py-1 rounded-lg text-xs font-bold ${nhan.cls}`}>
                              {nhan.text}
                            </span>
                          )}
                        </div>
                      </div>

                      {Array.isArray(item.modifiersSnapshot) && item.modifiersSnapshot.length > 0 && (
                        <div className="mt-2 p-2.5 rounded-xl bg-surface-3 border border-border-subtle text-xs text-ink-primary flex flex-wrap gap-1">
                          {item.modifiersSnapshot.map((m, idx) => {
                            const mQty = Number(m.qty ?? m.soLuong ?? 1)
                            return (
                              <span
                                key={`${m.optionId || idx}`}
                                className="px-2 py-0.5 rounded bg-surface-1 border border-border-subtle font-bold font-mono-num"
                              >
                                {m.tenInNgan || m.tenOption}
                                {mQty > 1 ? ` x${mQty}` : ''}
                              </span>
                            )
                          })}
                        </div>
                      )}

                      {item.toppings?.length > 0 && (
                        <div className="mt-2.5 p-2.5 rounded-xl bg-surface-3 border border-border-subtle text-sm text-accent-soft-text space-y-0.5">
                          {item.toppings.map((t) => (
                            <p key={t.maTopping} className="font-semibold font-mono-num">
                              + {t.tenTopping} ×{t.soLuong}
                            </p>
                          ))}
                        </div>
                      )}

                      {item.ghiChu && (
                        <p className="mt-2 p-2.5 rounded-xl bg-surface-3 border border-border-subtle text-ink-secondary text-xs italic">
                          {item.ghiChu}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex gap-2 pt-3 border-t border-border-subtle">
                    {!isMaking && (
                      <button
                        type="button"
                        onClick={() => handleStartDish(item)}
                        disabled={dangXuLy.has(item.maCTHD)}
                        className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3 text-xs font-bold"
                      >
                        Nhận làm
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleFinishDish(item)}
                      disabled={dangXuLy.has(item.maCTHD)}
                      className="btn btn-primary flex-1 text-sm font-bold"
                    >
                      ✓ Trả món
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (Number(item.soLuong) > 1) {
                          setResumePrintItem(item)
                        } else {
                          void printKdsItemLabels50x30(item)
                        }
                      }}
                      title="In lại tem dán cốc (hoặc chọn in tiếp từ ly k/N khi kẹt giấy)"
                      aria-label="In lại tem dán cốc"
                      className="min-w-[44px] min-h-[44px] px-2.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-accent-soft-text rounded-xl flex items-center justify-center cursor-pointer"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9.568 3H5.25A2.25 2.25 0 0 0 3 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 0 0 5.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 0 0 9.568 3Z" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 6h.008v.008H6V6Z" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleHoan(item.maCTHD)}
                      className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-secondary px-3 text-xs"
                    >
                      {dangHoan ? 'Bỏ hoãn' : 'Hoãn'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </main>

      {/* Modal Báo Hết Món (86'ing) */}
      {show86Modal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-2xl max-w-lg w-full p-5 space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-display font-bold text-base text-accent-soft-text">
                  Khóa nhanh Món &amp; Topping Tạm Hết (86&apos;ing)
                </h3>
                <p className="text-xs text-ink-secondary">
                  Đồng bộ tức thì lên mọi màn hình Thu ngân &amp; Phục vụ
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShow86Modal(false)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] rounded-full bg-surface-3 text-ink-secondary hover:text-ink-primary flex items-center justify-center cursor-pointer"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="flex gap-2 text-xs font-bold">
              <button
                type="button"
                onClick={() => setTab86('MENU')}
                className={`flex-1 min-h-[44px] py-2 rounded-xl cursor-pointer font-mono-num ${
                  tab86 === 'MENU'
                    ? 'bg-accent text-accent-text'
                    : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                }`}
              >
                Món ({menuList.length})
              </button>
              <button
                type="button"
                onClick={() => setTab86('TOPPING')}
                className={`flex-1 min-h-[44px] py-2 rounded-xl cursor-pointer font-mono-num ${
                  tab86 === 'TOPPING'
                    ? 'bg-accent text-accent-text'
                    : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                }`}
              >
                Topping ({toppingList.length})
              </button>
              <button
                type="button"
                onClick={() => setTab86('INGREDIENT')}
                className={`flex-1 min-h-[44px] py-2 rounded-xl cursor-pointer font-mono-num ${
                  tab86 === 'INGREDIENT'
                    ? 'bg-accent text-accent-text'
                    : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                }`}
              >
                Nguyên liệu ({ingredientList.length})
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {tab86 === 'MENU'
                ? menuList.map((m) => (
                    <div
                      key={m.maMon}
                      className="p-3 rounded-xl bg-surface-3 border border-border-subtle flex items-center justify-between gap-2"
                    >
                      <div>
                        <p className="font-bold text-sm text-ink-primary">{m.tenMon}</p>
                        <p className="text-xs text-ink-secondary font-mono-num">{m.nhomMon} • {m.maMon}</p>
                      </div>
                      <button
                        type="button"
                        disabled={toggling86 === m.maMon}
                        onClick={() => handleToggle86(m)}
                        className={`min-h-[44px] px-4 rounded-xl text-xs font-bold cursor-pointer ${
                          m.tamHet
                            ? 'bg-status-success-bg text-status-success border border-status-success/40'
                            : 'bg-status-danger-bg text-status-danger border border-status-danger/40'
                        }`}
                      >
                        {m.tamHet ? '✓ Mở bán lại' : 'Báo tạm hết'}
                      </button>
                    </div>
                  ))
                : tab86 === 'TOPPING'
                ? toppingList.map((tp) => (
                    <div
                      key={tp.maTopping}
                      className="p-3 rounded-xl bg-surface-3 border border-border-subtle flex items-center justify-between gap-2"
                    >
                      <div>
                        <p className="font-bold text-sm text-ink-primary">{tp.tenTopping}</p>
                        <p className="text-xs text-ink-secondary font-mono-num">{tp.maTopping}</p>
                      </div>
                      <button
                        type="button"
                        disabled={toggling86 === tp.maTopping}
                        onClick={() => handleToggle86Topping(tp)}
                        className={`min-h-[44px] px-4 rounded-xl text-xs font-bold cursor-pointer ${
                          tp.tamHet
                            ? 'bg-status-success-bg text-status-success border border-status-success/40'
                            : 'bg-status-danger-bg text-status-danger border border-status-danger/40'
                        }`}
                      >
                        {tp.tamHet ? '✓ Mở topping' : 'Hết topping'}
                      </button>
                    </div>
                  ))
                : (
                  <>
                    <div className="p-2.5 rounded-xl bg-accent-soft border border-border-subtle text-xs text-accent-soft-text">
                      Chọn <b>Hết NL</b> để khóa tự động mọi Món &amp; Topping có dùng nguyên liệu đó theo công thức BOM.
                    </div>
                    {ingredientList.map((nl) => {
                      const busy = toggling86 === `NL_${nl.maNL}`
                      const isLow = nl.hanMuc > 0 && nl.tonKho <= nl.hanMuc
                      return (
                        <div
                          key={nl.maNL}
                          className="p-3 rounded-xl bg-surface-3 border border-border-subtle flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <p className="font-bold text-sm text-ink-primary truncate">{nl.tenNL}</p>
                            <p className={`text-xs font-mono-num ${isLow ? 'text-status-danger font-bold' : 'text-ink-secondary'}`}>
                              {nl.maNL} • Tồn: {nl.tonKho} {nl.donViTinh}
                              {isLow ? ' (Thấp)' : ''}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleToggle86Ingredient(nl, true)}
                              className="min-h-[44px] px-3 rounded-xl text-xs font-bold bg-status-danger-bg text-status-danger border border-status-danger/40 disabled:opacity-50 cursor-pointer"
                            >
                              Hết NL
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleToggle86Ingredient(nl, false)}
                              className="min-h-[44px] px-3 rounded-xl text-xs font-bold bg-status-success-bg text-status-success border border-status-success/40 disabled:opacity-50 cursor-pointer"
                            >
                              ✓ Mở lại
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </>
                )}
            </div>
          </div>
        </div>
      )}

      {/* Modal In lại / In tiếp tem dán cốc từ ly k/N khi máy in kẹt giấy */}
      {resumePrintItem && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-2xl max-w-sm w-full p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-border-subtle pb-2.5">
              <h3 className="font-display font-bold text-sm text-accent-soft-text">
                In tiếp tem cốc ({resumePrintItem.tenMon} <span className="font-mono-num">×{resumePrintItem.soLuong}</span>)
              </h3>
              <button
                type="button"
                onClick={() => setResumePrintItem(null)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] rounded-full bg-surface-3 text-ink-secondary hover:text-ink-primary flex items-center justify-center cursor-pointer"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <p className="text-xs text-ink-secondary">
              Khi máy in hết giấy/kẹt giấy giữa chừng, chọn ly bắt đầu in tiếp để không phải in lại từ ly 1:
            </p>
            <div className="grid grid-cols-2 gap-2">
              {Array.from({ length: Number(resumePrintItem.soLuong || 1) }, (_, idx) => idx + 1).map(
                (cupNum) => (
                  <button
                    key={cupNum}
                    type="button"
                    onClick={() => {
                      void printKdsItemLabels50x30(resumePrintItem, { startFromCup: cupNum })
                      setResumePrintItem(null)
                    }}
                    className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3 text-xs font-bold font-mono-num"
                  >
                    {cupNum === 1
                      ? `In đủ cả ${resumePrintItem.soLuong} tem`
                      : `In tiếp từ ly ${cupNum}/${resumePrintItem.soLuong}`}
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
