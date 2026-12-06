import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { banService } from '../../services/banService'
import { sanPhamService } from '../../services/sanPhamService'
import { orderService } from '../../services/orderService'
import { caService } from '../../services/caService'
import { saasService } from '../../services/saasService'
import { khuyenMaiService } from '../../services/khuyenMaiService'
import { khachHangService } from '../../services/khachHangService'
import { authService } from '../../services/authService'
import { ecosystemService } from '../../services/ecosystemService'
import { useAuthStore, getActiveBranchId } from '../../store/authStore'
import { usePosStore } from '../../store/posStore'
import { useSocketEvents } from '../../socket/useSocketEvents'
import { useBarcodeScanner } from '../../hooks/useBarcodeScanner'
import { ROLES } from '../../constants/roles'
import { parseStaffQuickList } from '../../utils/staffQuickList'
import TableMap from './components/TableMap'
import MenuGrid from './components/MenuGrid'
import ToppingModal from './components/ToppingModal'
import CustomerBox from './components/CustomerBox'
import Cart from './components/Cart'
import ThuChiModal from './components/ThuChiModal'
import DongCaModal, {
  DenominationCounterGrid,
  calcDenominationTotal,
  buildDenominationMap,
} from './components/DongCaModal'
import PosErrorBoundary from './components/PosErrorBoundary'
import ConfirmPinModal from '../../components/ConfirmPinModal'
import axiosClient from '../../api/axiosClient'
import OfflineQueueModal from './components/OfflineQueueModal'
import PrintBridgeModal from './components/PrintBridgeModal'
import PaidOrdersRefundModal from './components/PaidOrdersRefundModal'
import PinSwitchModal from './components/PinSwitchModal'
import VoidItemModal from './components/VoidItemModal'
import SplitBillModal from './components/SplitBillModal'
import VietQrBankModal from './components/VietQrBankModal'
import EcosystemPosDrawer from './components/EcosystemPosDrawer'
import { checkBridgeHealth } from '../../utils/printBridge'
import { formatVND } from '../../utils/format'
import { newIdempotencyKey } from '../../utils/idempotency'
import {
  saveCatalogSnapshot,
  loadCatalogSnapshot,
  getAllOutboxJobs,
  deleteOutboxJob,
  getAllPersistentPrintJobs,
  evaluateOfflinePromo,
} from '../../offline/offlineDb'
import {
  isNetworkError,
  saveOfflineOrder,
  flushOutboxQueue,
} from '../../offline/syncEngine'
import {
  printReceiptK80,
  printCupLabels50x30,
  getVietQrConfig,
  saveVietQrConfig,
  buildVietQrUrl,
} from '../../utils/printHelper'
import { playCashSuccessSound, playVietQrReceivedSound, speakVietnamese } from '../../utils/sound'
import { buildOrderPayloadFromCart, buildHoldOrderPayloadFromCart, calcCartTotal } from '../../utils/orderPayload'
import { computeFrontendInvoiceTotals } from '../../utils/invoiceTotals'
import { shouldBlockPosHotkey, hasDomOpenModal, isEditableElement } from '../../utils/posHotkeys'

export default function PosPage() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()
  const userRole = Number(user?.vaiTro)
  const canManageCash = [ROLES.QUAN_LY, ROLES.THU_NGAN].includes(userRole)
  const canApproveVoidOrRefund =
    userRole === ROLES.QUAN_LY ||
    Boolean(user?.permissionsOverride?.isShiftSupervisor) ||
    Boolean(user?.permissionsOverride?.['order.item.void_approve'])

  // [PHÂN HỆ 6] Zustand Atomic Selectors — chống re-render chéo trên máy POS cảm ứng cấu hình thấp (Celeron/J4125)
  const selectedTable = usePosStore((s) => s.selectedTable)
  const orderType = usePosStore((s) => s.orderType)
  const tenKhachVangLai = usePosStore((s) => s.tenKhachVangLai)
  const setOrderType = usePosStore((s) => s.setOrderType)
  const setTenKhachVangLai = usePosStore((s) => s.setTenKhachVangLai)
  const activeInvoice = usePosStore((s) => s.activeInvoice)
  const customer = usePosStore((s) => s.customer)
  const cart = usePosStore((s) => s.cart)
  const heldOrders = usePosStore((s) => s.heldOrders)
  const currentShift = usePosStore((s) => s.currentShift)
  const setCurrentShift = usePosStore((s) => s.setCurrentShift)
  const setSelectedTable = usePosStore((s) => s.setSelectedTable)
  const setActiveInvoice = usePosStore((s) => s.setActiveInvoice)
  const setCustomer = usePosStore((s) => s.setCustomer)
  const addToCart = usePosStore((s) => s.addToCart)
  const replaceCart = usePosStore((s) => s.replaceCart)
  const updateCartQty = usePosStore((s) => s.updateCartQty)
  const updateCartItem = usePosStore((s) => s.updateCartItem)
  const updateCartNote = usePosStore((s) => s.updateCartNote)
  const splitCartItem = usePosStore((s) => s.splitCartItem)
  const cloneCartItem = usePosStore((s) => s.cloneCartItem)
  const toggleCartItemTakeaway = usePosStore((s) => s.toggleCartItemTakeaway)
  const toggleCartItemHoldCourse = usePosStore((s) => s.toggleCartItemHoldCourse)
  const removeFromCart = usePosStore((s) => s.removeFromCart)
  const clearCart = usePosStore((s) => s.clearCart)
  const holdCurrentOrder = usePosStore((s) => s.holdCurrentOrder)
  const restoreHeldOrder = usePosStore((s) => s.restoreHeldOrder)
  const deleteHeldOrder = usePosStore((s) => s.deleteHeldOrder)

  const [tables, setTables] = useState([])
  const [menu, setMenu] = useState([])
  const [toppings, setToppings] = useState([])
  const [openInvoices, setOpenInvoices] = useState([])
  const [pickingProduct, setPickingProduct] = useState(null)
  const [editingCartTarget, setEditingCartTarget] = useState(null) // { idx, item, product }
  const [concurrencyBanner, setConcurrencyBanner] = useState(null)
  const [pinChallenge, setPinChallenge] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [paying, setPaying] = useState(false)
  const [firingCourse, setFiringCourse] = useState(false)
  const fireLockRef = useRef(false)
  const [tienDauCaInput, setTienDauCaInput] = useState('500000')
  const [openingShift, setOpeningShift] = useState(false)

  const [showThuChiModal, setShowThuChiModal] = useState(false)
  const [showDongCaModal, setShowDongCaModal] = useState(false)
  const [preCloseWarning, setPreCloseWarning] = useState(null)
  const [onlineHeldOrders, setOnlineHeldOrders] = useState([])
  const [showOpenShiftModal, setShowOpenShiftModal] = useState(false)
  const [openShiftCounts, setOpenShiftCounts] = useState({})
  const payKeyRef = useRef({ fingerprint: '', key: '' })
  const [autoPrintLabelsOnCheckout, setAutoPrintLabelsOnCheckout] = useState(() => {
    try {
      return localStorage.getItem('pos_auto_print_labels_checkout') === '1'
    } catch {
      return false
    }
  })
  const [showOpenOrdersModal, setShowOpenOrdersModal] = useState(false)
  const [showBankModal, setShowBankModal] = useState(false)
  const [bankForm, setBankForm] = useState(() => getVietQrConfig())
  const [preferVietQrKey, setPreferVietQrKey] = useState(0)
  const [soTheRung, setSoTheRung] = useState('')
  const [showPinSwitchModal, setShowPinSwitchModal] = useState(false)
  const [activeHappyHours, setActiveHappyHours] = useState([])
  const [cachedPromotions, setCachedPromotions] = useState({ happyHours: [], codes: [], vndMoiDiemDoi: 1000 })
  const [promoCodeInput, setPromoCodeInput] = useState('')
  const [diemSuDungInput, setDiemSuDungInput] = useState('')
  const [promoPreview, setPromoPreview] = useState(null)

  // Modal Hủy món chuẩn hóa kèm Manager/Ca trưởng Override PIN O(1) (thay cho window.prompt)
  const [voidTarget, setVoidTarget] = useState(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidPin, setVoidPin] = useState('')
  const [pinApprovers, setPinApprovers] = useState([])
  const [voidApproverId, setVoidApproverId] = useState('')
  const [voidSubmitting, setVoidSubmitting] = useState(false)

  // Modal Tách hóa đơn theo món & số lượng lẻ / Chuyển ghép món sang bàn khác (Split Bill)
  const [showSplitModal, setShowSplitModal] = useState(false)
  const [splitQtyMap, setSplitQtyMap] = useState({})
  const [splitDestTable, setSplitDestTable] = useState('')
  const [splitSubmitting, setSplitSubmitting] = useState(false)

  // [Offline-First PWA] Trạng thái mạng + Hàng đợi IndexedDB Outbox
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  )
  const [outboxJobs, setOutboxJobs] = useState([])
  const [syncingOutbox, setSyncingOutbox] = useState(false)
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState(null)
  const [showOfflineModal, setShowOfflineModal] = useState(false)
  const [showPrintModal, setShowPrintModal] = useState(false)
  const [showPaidHistoryModal, setShowPaidHistoryModal] = useState(false)
  const [bridgeOnline, setBridgeOnline] = useState(false)
  const [showEcosystemDrawer, setShowEcosystemDrawer] = useState(false)
  const [ecosystemDrawerTab, setEcosystemDrawerTab] = useState('qr')
  const [ecoCounts, setEcoCounts] = useState({ qrPending: 0, aggNew: 0, timersRunning: 0 })
  const [upsellSuggestions, setUpsellSuggestions] = useState([])
  const [failedPrintCount, setFailedPrintCount] = useState(0)
  const [posTheme, setPosTheme] = useState(() => {
    try {
      return localStorage.getItem('pos_visual_theme') || 'light'
    } catch {
      return 'light'
    }
  })

  const cyclePosTheme = () => {
    const order = ['light', 'dark', 'high-contrast']
    const next = order[(order.indexOf(posTheme) + 1) % order.length]
    setPosTheme(next)
    try {
      localStorage.setItem('pos_visual_theme', next)
    } catch {
      // ignore
    }
    const label =
      next === 'dark'
        ? '🌙 Chế độ Tối (Lounge / Pub)'
        : next === 'high-contrast'
        ? '🔆 Chế độ Tương phản cao (Ngoài trời nắng gắt)'
        : '☀️ Chế độ Sáng tiêu chuẩn'
    toast.success(label, { duration: 1800 })
  }

  const submitLockRef = useRef(false)
  const payLockRef = useRef(false)
  const orderKeyRef = useRef(null)
  const tableSelectSeqRef = useRef(0)
  const tableSelectAbortRef = useRef(null)
  const searchInputRef = useRef(null)
  const customerInputRef = useRef(null)

  const [feeConfig] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('pos_tax_fee_config') || 'null')
      if (saved && typeof saved === 'object') {
        return {
          phiDongGoiMoiLy: Number(saved.phiDongGoiMoiLy || 0),
          phiPhucVuPhanTram: Number(saved.phiPhucVuPhanTram || 0),
          cachTinhThue: String(saved.cachTinhThue || 'INCLUDED').toUpperCase(),
          thueVATPhanTram: Number(saved.thueVATPhanTram || 0),
        }
      }
    } catch {
      // ignore
    }
    return {
      phiDongGoiMoiLy: Number(user?.taxConfig?.phiDongGoiMoiLy || 0),
      phiPhucVuPhanTram: Number(user?.taxConfig?.phiPhucVuPhanTram || 0),
      cachTinhThue: String(user?.taxConfig?.cachTinhThue || 'INCLUDED').toUpperCase(),
      thueVATPhanTram: Number(user?.taxConfig?.thueVATPhanTram || 0),
    }
  })

  useEffect(() => {
    return () => {
      tableSelectAbortRef.current?.abort()
    }
  }, [])

  const currentTenantId = String(user?.tenantId || '').trim()

  const refreshOutboxList = useCallback(async () => {
    if (!currentTenantId) {
      setOutboxJobs([])
      return []
    }
    const jobs = await getAllOutboxJobs(currentTenantId)
    setOutboxJobs(jobs)
    return jobs
  }, [currentTenantId])

  const refreshFailedPrintCount = useCallback(async () => {
    if (!currentTenantId) {
      setFailedPrintCount(0)
      return 0
    }
    const jobs = await getAllPersistentPrintJobs(currentTenantId)
    const failed = jobs.filter((j) => j.status === 'FAILED').length
    setFailedPrintCount(failed)
    return failed
  }, [currentTenantId])

  const loadPosData = useCallback(async () => {
    const hydrateFromCache = async () => {
      if (!currentTenantId) return
      const { data, updatedAt } = await loadCatalogSnapshot(
        ['tables', 'menu', 'toppings', 'shift', 'openInvoices', 'promotions'],
        currentTenantId
      )
      if (Array.isArray(data.tables)) setTables(data.tables)
      if (Array.isArray(data.menu)) setMenu(data.menu)
      if (Array.isArray(data.toppings)) setToppings(data.toppings)
      if (data.shift !== undefined) setCurrentShift(data.shift)
      if (Array.isArray(data.openInvoices)) setOpenInvoices(data.openInvoices)
      if (data.promotions && typeof data.promotions === 'object') {
        setCachedPromotions(data.promotions)
        if (Array.isArray(data.promotions.happyHours)) {
          setActiveHappyHours(data.promotions.happyHours)
        }
      }
      if (updatedAt) setCacheUpdatedAt(updatedAt)
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await hydrateFromCache()
      return
    }

    try {
      const [banList, menuList, toppingList, shift, openList, luuTamList, bankCfg, kmDangChay, cachedCustomers] = await Promise.all([
        banService.getAll(),
        sanPhamService.getMenu(),
        orderService.getToppings(),
        caService.getCaHienTai(),
        orderService.getDangMo().catch(() => []),
        orderService.getLuuTam().catch(() => []),
        saasService.getBankSettings().catch(() => null),
        khuyenMaiService.getDangChay({ silent: true }).catch(() => null),
        khachHangService.getCache({ silent: true }).catch(() => null),
      ])
      const promoSnap = kmDangChay
        ? {
            happyHours: Array.isArray(kmDangChay.happyHours) ? kmDangChay.happyHours : [],
            codes: Array.isArray(kmDangChay.codes) ? kmDangChay.codes : [],
            vndMoiDiemDoi: Number(kmDangChay.vndMoiDiemDoi || 1000),
          }
        : null
      if (promoSnap) {
        setCachedPromotions(promoSnap)
        setActiveHappyHours(promoSnap.happyHours)
      }
      if (bankCfg) {
        if (bankCfg.accountNo) saveVietQrConfig(bankCfg)
        setBankForm((prev) => ({
          ...prev,
          ...bankCfg,
          sepayApiKey: bankCfg.hasSepayKey ? '********' : '',
          payosChecksumKey: bankCfg.hasPayosKey ? '********' : '',
        }))
      }
      const openArr = Array.isArray(openList) ? openList : []
      const onlineHeldArr = Array.isArray(luuTamList) ? luuTamList : Array.isArray(luuTamList?.danhSach) ? luuTamList.danhSach : []
      setTables(banList)
      setMenu(menuList)
      setToppings(toppingList)
      setCurrentShift(shift)
      setOpenInvoices(openArr)
      setOnlineHeldOrders(onlineHeldArr)
      setCacheUpdatedAt(new Date().toISOString())
      // Lưu bản sao mới nhất xuống IndexedDB (Menu, Bàn, Ca, Khuyến mãi & Khách hàng — cô lập theo TenantId) để bán xuyên suốt khi đứt mạng
      if (currentTenantId) {
        void saveCatalogSnapshot(
          {
            tables: banList,
            menu: menuList,
            toppings: toppingList,
            shift,
            openInvoices: openArr,
            ...(promoSnap ? { promotions: promoSnap } : {}),
            ...(Array.isArray(cachedCustomers) ? { customers: cachedCustomers } : {}),
          },
          currentTenantId
        )
      }
    } catch (err) {
      if (isNetworkError(err)) {
        setIsOnline(false)
        await hydrateFromCache()
      }
    }
  }, [setCurrentShift, currentTenantId])

  // [P1 PERF FIX] Tách tải dữ liệu vận hành tức thời (bàn + đơn mở + ca) khỏi tải danh mục tĩnh (menu + topping + bank)
  // Giảm 50-65% lượng API thừa mỗi khi có đơn thanh toán trong giờ cao điểm!
  const loadLiveOperations = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    try {
      const [banList, shift, openList, luuTamRes] = await Promise.all([
        banService.getAll(),
        caService.getCaHienTai(),
        orderService.getDangMo().catch(() => []),
        orderService.getLuuTam().catch(() => []),
      ])
      const openArr = Array.isArray(openList) ? openList : []
      const onlineHeldArr = Array.isArray(luuTamRes) ? luuTamRes : Array.isArray(luuTamRes?.danhSach) ? luuTamRes.danhSach : []
      setTables(banList)
      setCurrentShift(shift)
      setOpenInvoices(openArr)
      setOnlineHeldOrders(onlineHeldArr)
      if (currentTenantId) {
        void saveCatalogSnapshot({ tables: banList, shift, openInvoices: openArr }, currentTenantId)
      }
    } catch (err) {
      if (isNetworkError(err)) setIsOnline(false)
    }
  }, [setCurrentShift, currentTenantId])

  const triggerOutboxSync = useCallback(
    async (includeFailed = false) => {
      if (!currentTenantId) return
      if (typeof navigator !== 'undefined' && !navigator.onLine) return
      setSyncingOutbox(true)
      try {
        const res = await flushOutboxQueue({
          tenantId: currentTenantId,
          includeFailed,
          onUpdate: (jobs) => setOutboxJobs(jobs),
        })
        if (res.synced > 0) {
          toast.success(`✅ Đã tự động đồng bộ ${res.synced} đơn Offline lên máy chủ!`)
          if (res.shiftWarnings?.length > 0) {
            toast(`ℹ️ ${res.shiftWarnings[0]}`, { duration: 6000 })
          }
          await loadLiveOperations()
        }
        if (res.shiftNotOpen) {
          toast('⏳ Có đơn Offline đang chờ: hãy mở ca thu ngân mới, hệ thống sẽ tự động đẩy lên ngay!', {
            icon: '🕒',
            duration: 6000,
          })
        } else if (res.authExpired) {
          toast.error('🔐 Phiên đăng nhập hết hạn khi đồng bộ Offline — các đơn vẫn được giữ an toàn, hãy mở khóa PIN hoặc đăng nhập lại để đồng bộ tiếp!', {
            duration: 7000,
          })
        } else if (res.failed > 0) {
          toast.error(`⚠️ Có ${res.failed} đơn Offline cần kiểm tra trong hàng đợi!`)
        }
      } finally {
        setSyncingOutbox(false)
      }
    },
    [loadLiveOperations, currentTenantId]
  )

  useEffect(() => {
    const t = setTimeout(() => {
      void loadPosData()
      void refreshOutboxList()
      void refreshFailedPrintCount()
      void checkBridgeHealth().then((h) => setBridgeOnline(h.online))
    }, 0)

    const onPrintQueueChanged = () => {
      void refreshFailedPrintCount()
    }
    window.addEventListener('pos:print-queue-changed', onPrintQueueChanged)

    const onOnline = () => {
      setIsOnline(true)
      toast.success('🟢 Đã có kết nối Internet — Đang đồng bộ hàng đợi Offline...')
      void triggerOutboxSync(false)
      void loadPosData()
    }
    const onOffline = () => {
      setIsOnline(false)
      toast('📡 Đã chuyển sang chế độ OFFLINE — Bạn vẫn bán hàng & in bill bình thường!', {
        duration: 5000,
      })
    }
    const onSwMessage = (event) => {
      if (event.data?.type === 'TRIGGER_OUTBOX_SYNC') {
        void triggerOutboxSync(false)
      }
    }

    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    navigator.serviceWorker?.addEventListener('message', onSwMessage)

    // Quét định kỳ 30s nếu còn đơn Pending khi có mạng
    const syncTimer = setInterval(() => {
      if (currentTenantId && navigator.onLine) {
        void getAllOutboxJobs(currentTenantId).then((jobs) => {
          setOutboxJobs(jobs)
          if (jobs.some((j) => j.status === 'PENDING')) {
            void triggerOutboxSync(false)
          }
        })
      }
    }, 30000)

    return () => {
      clearTimeout(t)
      clearInterval(syncTimer)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('pos:print-queue-changed', onPrintQueueChanged)
      navigator.serviceWorker?.removeEventListener('message', onSwMessage)
    }
  }, [currentTenantId, loadPosData, refreshOutboxList, refreshFailedPrintCount, triggerOutboxSync])

  const [reprintPrompt, setReprintPrompt] = useState(null) // { step: 'pin'|'reason', hoaDon, extraOpts, pin }
  const [combos, setCombos] = useState([])
  const [pickingCombo, setPickingCombo] = useState(null)
  const [comboSelections, setComboSelections] = useState({})

  useEffect(() => {
    axiosClient
      .get('/combos', { silent: true })
      .then((res) => {
        if (Array.isArray(res?.danhSachCombo)) setCombos(res.danhSachCombo)
        else if (Array.isArray(res)) setCombos(res)
      })
      .catch(() => {})
  }, [])

  // Đồng bộ Màn hình phụ Khách hàng (Customer Facing Display - /cfd) qua BroadcastChannel
  const postCfdMessage = useCallback((payload) => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('pos_cfd_channel')
    channel.postMessage(payload)
    channel.close()
  }, [])

  useEffect(() => {
    const cfdTotals = computeFrontendInvoiceTotals({
      activeInvoice,
      cart,
      orderType,
      selectedTable,
      promoPreview,
      feeConfig,
    })
    const discountAmount = cfdTotals.tongGiamGia
    const total = cfdTotals.tongPhaiTra
    const paidAmount = cfdTotals.daThanhToan
    const remainingAmount = cfdTotals.conLaiCanThu
    const hasInvoice = Boolean(activeInvoice?.maHoaDon)
    const transferMemo = hasInvoice ? `POSHD${activeInvoice.maHoaDon}` : ''

    postCfdMessage({
      type: 'CFD_UPDATE',
      tableName: selectedTable?.tenBan || (orderType === 'TAI_QUAN' ? 'Tại quán' : 'Đơn Mang Đi'),
      orderType: activeInvoice?.loaiDonHang || (selectedTable ? 'TAI_QUAN' : orderType),
      customer,
      cart,
      activeInvoice,
      promoPreview,
      feeConfig,
      subtotal: cfdTotals.tamTinhMon,
      discountAmount,
      phiPhucVuPhanTram: cfdTotals.phiPhucVuPhanTram,
      tienPhiPhucVu: cfdTotals.tienPhiPhucVu,
      phiDongGoi: cfdTotals.phiDongGoi,
      cachTinhThue: cfdTotals.cachTinhThue,
      thueVATPhanTram: cfdTotals.thueVATPhanTram,
      tienThueVAT: cfdTotals.tienThueVAT,
      tienLamTron: cfdTotals.tienLamTron,
      total,
      paidAmount,
      remainingAmount,
      transferMemo,
      vietQrUrl: hasInvoice && remainingAmount > 0 ? buildVietQrUrl({ amount: remainingAmount, addInfo: transferMemo }) : null,
    })
  }, [cart, activeInvoice, selectedTable, orderType, customer, promoPreview, feeConfig, postCfdMessage])

  const activeInvoiceId = activeInvoice?.maHoaDon || null

  // Đồng bộ đầy đủ sự kiện real-time (kể cả khi mất mạng kết nối lại)
  const refreshActiveInvoice = useCallback(async () => {
    if (!activeInvoiceId) return
    try {
      const updated = await orderService.getById(activeInvoiceId)
      if (updated && updated.trangThaiTT === 0) setActiveInvoice(updated)
      else setActiveInvoice(null)
    } catch {
      // ignore
    }
  }, [activeInvoiceId, setActiveInvoice])

  useSocketEvents({
    connect: () => {
      setIsOnline(true)
      void triggerOutboxSync(false)
      void loadPosData()
    },
    'menu:86_updated': (payload) => {
      const prods = Array.isArray(payload?.affectedProducts) ? payload.affectedProducts : []
      const mods = Array.isArray(payload?.affectedModifiers) ? payload.affectedModifiers : []
      const tps = Array.isArray(payload?.affectedToppings) ? payload.affectedToppings : []
      if (prods.length > 0 || mods.length > 0) {
        const prodMap = new Map(prods.map((p) => [p.maMon, Boolean(p.tamHet)]))
        const modMap = new Map(mods.map((m) => [Number(m.optionId), Boolean(m.tamHet)]))
        setMenu((prev) =>
          prev.map((m) => ({
            ...m,
            tamHet: prodMap.has(m.maMon) ? prodMap.get(m.maMon) : m.tamHet,
            modifierGroups: Array.isArray(m.modifierGroups)
              ? m.modifierGroups.map((g) => ({
                  ...g,
                  options: (g.options || []).map((o) =>
                    modMap.has(Number(o.id)) ? { ...o, tamHet: modMap.get(Number(o.id)) } : o
                  ),
                }))
              : m.modifierGroups,
          }))
        )
      }
      if (tps.length > 0) {
        const tpMap = new Map(tps.map((t) => [t.maTopping, Boolean(t.tamHet)]))
        setToppings((prev) =>
          prev.map((t) => (tpMap.has(t.maTopping) ? { ...t, tamHet: tpMap.get(t.maTopping) } : t))
        )
      }
      if (payload?.tenNL) {
        toast(
          payload.action === 'UNLOCK' || payload.tamHet === false
            ? `✅ Đã mở bán lại theo ${payload.tenNL}`
            : `🚫 Tạm hết (86) chi nhánh ${payload.branchId || ''}: ${payload.tenNL}`
        )
      }
    },
    BAN_THAY_DOI: ({ maBan, trangThai }) => {
      setTables((prev) => prev.map((b) => (b.maBan === maBan ? { ...b, trangThai } : b)))
    },
    BAN_CHUYEN: () => loadLiveOperations(),
    THUC_DON_THAY_DOI: ({ maMon, tamHet, tenMon }) => {
      setMenu((prev) => prev.map((m) => (m.maMon === maMon ? { ...m, tamHet } : m)))
      toast(tamHet ? `🚫 Quầy Bar báo TẠM HẾT: ${tenMon}` : `✅ Đã mở bán lại: ${tenMon}`)
    },
    TOPPING_THAY_DOI: ({ maTopping, tamHet, tenTopping }) => {
      setToppings((prev) => prev.map((t) => (t.maTopping === maTopping ? { ...t, tamHet } : t)))
      toast(tamHet ? `🚫 Quầy Bar báo HẾT TOPPING: ${tenTopping}` : `✅ Đã mở lại topping: ${tenTopping}`)
    },
    MODIFIER_TAM_HET: ({ optionId, tamHet, tenOption }) => {
      setMenu((prev) =>
        prev.map((m) => ({
          ...m,
          modifierGroups: Array.isArray(m.modifierGroups)
            ? m.modifierGroups.map((g) => ({
                ...g,
                options: (g.options || []).map((o) =>
                  Number(o.id) === Number(optionId) ? { ...o, tamHet: Boolean(tamHet) } : o
                ),
              }))
            : m.modifierGroups,
        }))
      )
      if (tenOption) {
        toast(tamHet ? `🚫 Quầy Bar báo TẠM HẾT tùy chọn: ${tenOption}` : `✅ Đã mở lại tùy chọn: ${tenOption}`)
      }
    },
    DATBAN_CAP_NHAT: () => {
      loadLiveOperations()
    },
    'shift:drawer_limit_warning': (payload) => {
      const cashEst = Number(payload?.estimatedCash || payload?.cashInDrawer || 0)
      toast.error(
        `⚠️ Cảnh báo két tiền vượt hạn mức${cashEst > 0 ? ` (${formatVND(cashEst)})` : ''}! Vui lòng thực hiện Rút két an toàn (Safe Drop).`,
        { duration: 8000 }
      )
    },
    CA_THAY_DOI: () => loadLiveOperations(),
    HOADON_DA_TT: () => loadLiveOperations(),
    HOADON_DA_HOAN: (ev) => {
      toast(`↩️ Hóa đơn #${ev?.maHoaDon} vừa được hoàn ${formatVND(ev?.tongHoan || 0)}`, { duration: 5000 })
      loadLiveOperations()
    },
    VIETQR_DA_NHAN: (ev) => {
      playVietQrReceivedSound()
      const soTienText = formatVND(ev.soTienNhan)
      const tienThuaCk = Number(ev.tienChuyenThua || 0)
      if (ev.daHoanTat) {
        toast.success(`📱 VietQR TỰ ĐỘNG chốt HĐ #${ev.maHoaDon} (${ev.tenBan}): +${soTienText}`, {
          duration: 6000,
        })
        if (tienThuaCk > 0) {
          toast.error(
            `⚠️ Khách chuyển DƯ ${formatVND(tienThuaCk)} qua VietQR (HĐ #${ev.maHoaDon}) — nhớ trả lại tiền thừa cho khách!`,
            { duration: 10000 }
          )
          speakVietnamese(`Đã nhận chuyển khoản ${Math.round(ev.soTienNhan)} đồng. Chú ý khách chuyển thừa ${Math.round(tienThuaCk)} đồng.`)
        } else {
          speakVietnamese(`Đã nhận chuyển khoản ${Math.round(ev.soTienNhan)} đồng. Hóa đơn đã thanh toán hoàn tất.`)
        }
        postCfdMessage({
          type: 'CFD_PAID_SUCCESS',
          amount: ev.soTienNhan,
          message: `Hóa đơn #${ev.maHoaDon} (${ev.tenBan}) đã xác nhận tự động qua VietQR`,
        })
        if (String(activeInvoiceId) === String(ev.maHoaDon)) {
          if (ev.hoaDon) handlePrintInvoice(ev.hoaDon)
          setActiveInvoice(null)
          setCustomer(null)
        }
      } else {
        toast(`📱 VietQR nhận 1 phần HĐ #${ev.maHoaDon}: +${soTienText} (còn thiếu ${formatVND(ev.conLai)})`, {
          duration: 6000,
        })
        speakVietnamese(`Đã nhận chuyển khoản ${Math.round(ev.soTienNhan)} đồng, còn thiếu ${Math.round(ev.conLai)} đồng.`)
        if (String(activeInvoiceId) === String(ev.maHoaDon) && ev.hoaDon) {
          setActiveInvoice(ev.hoaDon)
        }
      }
      loadLiveOperations()
    },
    MON_DANG_LAM: () => refreshActiveInvoice(),
    MON_DA_XONG: () => refreshActiveInvoice(),
    MON_DA_PHUC_VU: () => refreshActiveInvoice(),
    QR_ORDER_MOI: (ev) => {
      playCashSuccessSound()
      setEcoCounts((prev) => ({ ...prev, qrPending: prev.qrPending + 1 }))
      toast(`📱 Đơn QR mới từ ${ev?.tenBan || 'Bàn'} (${ev?.soMon || 1} món) — Bấm duyệt 1 chạm!`, {
        duration: 7000,
      })
    },
    QR_ORDER_CAP_NHAT: () => {
      setEcoCounts((prev) => ({ ...prev, qrPending: Math.max(0, prev.qrPending - 1) }))
      loadLiveOperations()
    },
    AGGREGATOR_ORDER_MOI: (ev) => {
      playCashSuccessSound()
      setEcoCounts((prev) => ({ ...prev, aggNew: prev.aggNew + 1 }))
      toast(`🛵 Đơn mới từ ${ev?.nenTang || 'Sàn'} #${ev?.maDonNgoai || ''} — Nhận ngay vào Bar!`, {
        duration: 7000,
      })
    },
    AGGREGATOR_ORDER_CAP_NHAT: () => {
      setEcoCounts((prev) => ({ ...prev, aggNew: Math.max(0, prev.aggNew - 1) }))
    },
    MON_BI_HUY: () => {
      refreshActiveInvoice()
      loadLiveOperations()
    },
    PARKED_ORDERS_UPDATED: () => {
      loadLiveOperations()
    },
  }, {
    subscribe: {
      branchId: getActiveBranchId(user),
      role: 'POS',
    },
  })

  const handleSelectTable = async (ban) => {
    const seq = ++tableSelectSeqRef.current
    tableSelectAbortRef.current?.abort()
    tableSelectAbortRef.current = null
    setSelectedTable(ban)
    if (!ban) return

    const controller = new AbortController()
    tableSelectAbortRef.current = controller
    try {
      const hd = await orderService.getByTable(ban.maBan, { signal: controller.signal })
      if (seq !== tableSelectSeqRef.current || controller.signal.aborted) return
      setActiveInvoice(hd)
    } catch (err) {
      if (
        seq !== tableSelectSeqRef.current ||
        controller.signal.aborted ||
        err?.name === 'AbortError' ||
        err?.name === 'CanceledError' ||
        err?.code === 'ERR_CANCELED'
      ) {
        return
      }
      setActiveInvoice(null)
    } finally {
      if (tableSelectAbortRef.current === controller) {
        tableSelectAbortRef.current = null
      }
    }
  }

  const handleOpenExistingInvoice = async (maHoaDon) => {
    try {
      const hd = await orderService.getById(maHoaDon)
      if (!hd) return
      if (hd.ban?.length) {
        const match = tables.find((t) => t.maBan === hd.ban[0].maBan)
        setSelectedTable(match || null)
      } else {
        setSelectedTable(null)
      }
      setActiveInvoice(hd)
      setShowOpenOrdersModal(false)
    } catch {
      // Interceptor xử lý
    }
  }

  // [Wave 2 — P0-06] Cô lập giỏ hàng & đơn lưu tạm theo tenantId khi đổi tài khoản quán trên cùng thiết bị
  useEffect(() => {
    if (currentTenantId) {
      usePosStore.getState().syncTenantStorage(currentTenantId)
    }
  }, [currentTenantId])

  const isConcurrentModifiedErr = (err) => {
    const status = err?.response?.status
    const code = String(err?.response?.data?.maLoi || err?.response?.data?.code || '').toUpperCase()
    return status === 409 && code === 'ORDER_CONCURRENT_MODIFIED'
  }

  const isManagerPinRequiredErr = (err) => {
    if (err?.response?.status !== 403) return false
    const maLoi = String(err?.response?.data?.maLoi || '').toUpperCase()
    const code = String(err?.response?.data?.code || '').toUpperCase()
    return (
      maLoi === 'CAN_PIN_QUAN_LY' ||
      code === 'CAN_PIN_QUAN_LY' ||
      code === 'PREBILL_DISCOUNT_FORBIDDEN' ||
      code === 'COMP_DISCOUNT_FORBIDDEN' ||
      code === 'PREBILL_SWAP_FORBIDDEN'
    )
  }

  const resolveExpectedVersion = useCallback(
    async (invoice) => {
      if (!invoice?.maHoaDon) return null
      if (invoice.version !== undefined && invoice.version !== null && Number(invoice.version) > 0) {
        return Number(invoice.version)
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) return null
      try {
        const fresh = await orderService.getById(invoice.maHoaDon)
        if (fresh) {
          setActiveInvoice(fresh)
          if (fresh.version !== undefined && fresh.version !== null && Number(fresh.version) > 0) {
            return Number(fresh.version)
          }
        }
      } catch {
        // ignore
      }
      return null
    },
    [setActiveInvoice]
  )

  const handleConcurrentModified = useCallback(
    async (err, fallbackLabel = '') => {
      const latest = err?.response?.data?.hoaDonMoiNhat
      if (latest) {
        if (latest.maBan && selectedTable?.maBan !== latest.maBan) {
          const targetBan = tables.find((t) => t.maBan === latest.maBan)
          if (targetBan) setSelectedTable({ ...targetBan, trangThai: Number(targetBan.trangThai) || 2 })
        }
        if (Number(latest.trangThaiTT) === 0) setActiveInvoice(latest)
        else setActiveInvoice(null)
      }
      const bannerMsg =
        err?.response?.data?.message ||
        `${fallbackLabel || 'Hóa đơn'} vừa được thiết bị khác cập nhật — vui lòng kiểm tra lại!`
      setConcurrencyBanner(bannerMsg)
      toast.error(bannerMsg, { duration: 6000 })
      await loadLiveOperations()
    },
    [loadLiveOperations, selectedTable?.maBan, setActiveInvoice, setSelectedTable, tables]
  )

  const handleOpenDongCa = async () => {
    setPreCloseWarning(null)
    if (typeof navigator === 'undefined' || navigator.onLine) {
      try {
        const check = await caService.preCloseCheck({ outboxPendingCount: outboxJobs.length })
        if (check) {
          setPreCloseWarning(check)
          const openCount = Array.isArray(check.openOrders)
            ? check.openOrders.length
            : Number(check.soHoaDonDangMo || 0)
          const heldCount = Number(check.parkedOrdersCount ?? check.soDonLuuTam ?? 0)
          if (openCount > 0 || heldCount > 0) {
            toast(`⚠️ Còn ${openCount} bàn/đơn đang mở và ${heldCount} đơn lưu tạm chưa chốt!`, {
              icon: '⚠️',
              duration: 5000,
            })
          }
        }
      } catch {
        // Không chặn mở modal nếu pre-close-check lỗi tạm thời
      }
    }
    setShowDongCaModal(true)
  }

  const handleOpenShift = async (e, useDenomCounts = false) => {
    if (e?.preventDefault) e.preventDefault()
    const rawAmount = useDenomCounts ? calcDenominationTotal(openShiftCounts) : Number(tienDauCaInput || 0)
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      toast.error('Tiền đầu ca không được âm!')
      return
    }
    setOpeningShift(true)
    try {
      const denomMap = useDenomCounts ? buildDenominationMap(openShiftCounts) : null
      const amount = rawAmount
      const res = await caService.moCa(amount, {
        ...(denomMap && Object.keys(denomMap).length > 0 ? { chiTietMenhGiaDauCa: denomMap } : {}),
      })
      toast.success(res?.message || 'Đã mở ca thu ngân thành công!', {
        duration: res?.soGiaoDichTuDongGanCa > 0 ? 7000 : 3000,
      })
      setShowOpenShiftModal(false)
      setOpenShiftCounts({})
      await loadPosData()
    } catch {
      // Interceptor xử lý
    } finally {
      setOpeningShift(false)
    }
  }

  const buildOrderPayload = useCallback(
    () =>
      buildOrderPayloadFromCart({
        selectedTable,
        activeInvoice,
        customer,
        cart,
        soTheRung,
        orderType,
        tenKhachVangLai,
        feeConfig,
      }),
    [selectedTable, activeInvoice, customer, cart, soTheRung, orderType, tenKhachVangLai, feeConfig]
  )

  const handleHoldOrder = useCallback(async () => {
    if (cart.length === 0) return false
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      try {
        const holdPayload = buildHoldOrderPayloadFromCart({
          selectedTable,
          customer,
          cart,
          orderType,
          tenKhachVangLai,
        })
        const res = await orderService.luuTam(holdPayload)
        clearCart()
        setSoTheRung('')
        await loadLiveOperations()
        toast.success(res.message || '⏸️ Đã lưu tạm đơn lên máy chủ!')
        return true
      } catch {
        // fallback local
      }
    }
    if (holdCurrentOrder()) {
      toast.success('⏸️ Đã lưu tạm đơn! Bạn có thể phục vụ khách tiếp theo.')
      return true
    }
    return false
  }, [cart, selectedTable, customer, orderType, tenKhachVangLai, clearCart, loadLiveOperations, holdCurrentOrder])

  const handlePrintInvoice = useCallback(
    async (hoaDon, extraOpts = {}) => {
      if (!hoaDon) return
      let printMeta = {
        soLanIn: 1,
        laBanSao: false,
        laTamTinh: hoaDon.trangThaiTT === 0,
        reprintBanner: null,
        printToken: null,
      }
      try {
        printMeta = await orderService.issuePrintToken(hoaDon.maHoaDon, {
          managerPin: extraOpts.managerPin || null,
          maNVDuyet: extraOpts.maNVDuyet || null,
          lyDo: extraOpts.lyDo || null,
        })
      } catch (err) {
        const status = err?.response?.status
        const code = err?.response?.data?.code || err?.response?.data?.maLoi
        if (status === 403 && (code === 'REPRINT_FORBIDDEN' || code === 'CAN_QUYEN_IN_LAI')) {
          setReprintPrompt({ step: 'pin', hoaDon, extraOpts, pin: '' })
          return
        } else if (err?.response) {
          // Lỗi từ máy chủ (400/401/403/404) -> không bỏ qua kiểm soát in!
          return
        }
        // Chỉ fallback in cục bộ khi mất kết nối mạng hoàn toàn (!err.response)
      }
      const res = await printReceiptK80(hoaDon, {
        ...printMeta,
        ...extraOpts,
        thuNgan: user?.tenNV || '',
        tenQuan: user?.tenQuan || '',
      })
      if (res?.mode === 'BRIDGE') {
        toast.success(`🖨️ Đã in Bill #${hoaDon.maHoaDon} (Silent Print)${extraOpts.isCashPayment ? ' + Mở két RJ11' : ''}`, {
          duration: 2500,
        })
      }
    },
    [user?.tenNV, user?.tenQuan]
  )

  const handleSubmitOrder = useCallback(async (submitOpts = {}) => {
    if (cart.length === 0) return false
    if (!currentShift) {
      toast.error('Bạn cần mở ca thu ngân trước khi tạo đơn!')
      return false
    }
    if (submitLockRef.current) return false
    submitLockRef.current = true
    setSubmitting(true)
    const basePayload = buildOrderPayload()
    let resolvedVersion = basePayload.expectedVersion ?? null
    if (
      activeInvoice?.maHoaDon &&
      (resolvedVersion === null || resolvedVersion === undefined) &&
      (typeof navigator === 'undefined' || navigator.onLine)
    ) {
      resolvedVersion = await resolveExpectedVersion(activeInvoice)
    }
    const payload = {
      ...basePayload,
      ...(resolvedVersion !== null && resolvedVersion !== undefined ? { expectedVersion: resolvedVersion } : {}),
      ...(submitOpts?.choThanhToanTruoc ? { choThanhToanTruoc: true } : {}),
      ...(submitOpts?.phuongThucDuKien ? { phuongThucDuKien: submitOpts.phuongThucDuKien } : {}),
    }
    const dauVanTay = JSON.stringify(payload)
    if (!orderKeyRef.current || orderKeyRef.current.dauVanTay !== dauVanTay) {
      orderKeyRef.current = { key: newIdempotencyKey(), dauVanTay }
    }
    const idemKey = orderKeyRef.current.key

    const enqueueLocally = async () => {
      const job = await saveOfflineOrder({
        type: 'ORDER_CREATE',
        payload,
        cart,
        selectedTable,
        customer,
        idempotencyKey: idemKey,
        tenantId: currentTenantId,
        maCaThuNganGoc: currentShift?.maCaThuNgan || null,
      })
      orderKeyRef.current = null
      await refreshOutboxList()
      clearCart()
      setSoTheRung('')
      if (selectedTable?.maBan) {
        setTables((prev) =>
          prev.map((b) => (b.maBan === selectedTable.maBan ? { ...b, trangThai: 2 } : b))
        )
        setSelectedTable({ ...selectedTable, trangThai: 2 })
      }
      toast.success(`📡 Đã lưu Offline (${job.localInvoice.maHoaDon})! Sẽ tự đồng bộ khi có mạng.`, {
        duration: 5000,
      })
      printReceiptK80(job.localInvoice, { laDonOffline: true, thuNgan: user?.tenNV || '', tenQuan: user?.tenQuan || '' })
    }

    const finalizeCreatedOrder = async (res) => {
      orderKeyRef.current = null
      const sttStr = Number(res.hoaDon?.soThuTuNgay) > 0 ? ` • Số #${String(res.hoaDon.soThuTuNgay).padStart(2, '0')}` : ''
      toast.success(`${res.message || `Đã tạo order #${res.maHoaDon}`}${sttStr}`)
      if (res.canhBaoTonThap?.length) {
        toast(
          `⚠️ Tồn kho thấp: ${res.canhBaoTonThap.map((n) => `${n.tenNL} (còn ${n.conLai} ${n.donViTinh})`).join(', ')}`,
          { duration: 5000 }
        )
      }
      clearCart()
      setSoTheRung('')
      setActiveInvoice(res.hoaDon)
      await loadPosData()
    }

    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await enqueueLocally()
        return true
      }
      const res = await orderService.create(payload, idemKey, { silent: true })
      await finalizeCreatedOrder(res)
      return true
    } catch (err) {
      if (isNetworkError(err)) {
        setIsOnline(false)
        await enqueueLocally()
        return true
      }
      if (isConcurrentModifiedErr(err)) {
        await handleConcurrentModified(
          err,
          selectedTable?.tenBan || (activeInvoice?.maHoaDon ? `HĐ #${activeInvoice.maHoaDon}` : '')
        )
        return false
      }
      if (isManagerPinRequiredErr(err)) {
        setPinChallenge({
          title: '🔒 Yêu cầu PIN Quản lý',
          message: err.response?.data?.message || 'Tặng món / chiết khấu yêu cầu mã PIN Quản lý (4–6 số):',
          onSubmitPin: async (pin) => {
            const res = await orderService.create(
              { ...payload, managerPin: pin },
              newIdempotencyKey(),
              { silent: true }
            )
            await finalizeCreatedOrder(res)
          },
        })
        return false
      }
      if (err?.response?.status === 428 && activeInvoice?.maHoaDon) {
        await resolveExpectedVersion({ ...activeInvoice, version: null })
      }
      toast.error(err.response?.data?.message || 'Không thể tạo order!')
      return false
    } finally {
      submitLockRef.current = false
      setSubmitting(false)
    }
  }, [
    cart,
    currentShift,
    buildOrderPayload,
    activeInvoice,
    resolveExpectedVersion,
    selectedTable,
    customer,
    currentTenantId,
    refreshOutboxList,
    clearCart,
    setSelectedTable,
    user?.tenNV,
    user?.tenQuan,
    setActiveInvoice,
    loadPosData,
    handleConcurrentModified,
  ])

  // [P0] Thanh toán nhanh 1 chạm cho Counter / Mang đi (hỗ trợ Offline Outbox Queue!)
  const handleQuickCheckout = useCallback(
    async (phuongThucTT = 'TIEN_MAT') => {
      if (cart.length === 0) return
      if (!currentShift) {
        toast.error('Bạn cần mở ca thu ngân trước khi bán hàng!')
        return
      }
      if (!canManageCash) {
        toast.error('Chỉ Thu ngân / Quản lý mới có quyền thanh toán!')
        return
      }
      if (submitLockRef.current) return
      submitLockRef.current = true
      setSubmitting(true)
      const payload = {
        ...buildOrderPayload(),
        phuongThucTT,
        maKhuyenMai: promoCodeInput.trim().toUpperCase() || null,
        diemSuDung: Math.max(0, Math.floor(Number(diemSuDungInput || 0))),
      }
      const dauVanTay = JSON.stringify(payload)
      if (!orderKeyRef.current || orderKeyRef.current.dauVanTay !== dauVanTay) {
        orderKeyRef.current = { key: newIdempotencyKey(), dauVanTay }
      }
      const idemKey = orderKeyRef.current.key

      const enqueueQuickLocally = async () => {
        const job = await saveOfflineOrder({
          type: 'QUICK_CHECKOUT',
          payload,
          cart,
          selectedTable,
          customer,
          promoPreview,
          idempotencyKey: idemKey,
          tenantId: currentTenantId,
          maCaThuNganGoc: currentShift?.maCaThuNgan || null,
        })
        orderKeyRef.current = null
        await refreshOutboxList()
        playCashSuccessSound()
        toast.success(`📡 Đã thu Offline (${job.localInvoice.maHoaDon}) & in bill! Tự đồng bộ khi có mạng.`, {
          duration: 5000,
        })
        clearCart()
        setSoTheRung('')
        setPromoCodeInput('')
        setDiemSuDungInput('')
        setPromoPreview(null)
        setCustomer(null)
        setActiveInvoice(null)
        printReceiptK80(job.localInvoice, {
          laDonOffline: true,
          isCashPayment: phuongThucTT === 'TIEN_MAT',
          thuNgan: user?.tenNV || '',
          tenQuan: user?.tenQuan || '',
        })
        if (autoPrintLabelsOnCheckout) {
          void printCupLabels50x30(job.localInvoice)
        }
      }

      try {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          await enqueueQuickLocally()
          return
        }
        const res = await orderService.quickCheckout(payload, idemKey, { silent: true })
        orderKeyRef.current = null
        playCashSuccessSound()
        const sttStr = Number(res.hoaDon?.soThuTuNgay) > 0 ? ` (Số #${String(res.hoaDon.soThuTuNgay).padStart(2, '0')})` : ''
        toast.success(
          `⚡ Thu nhanh ${phuongThucTT === 'CHUYEN_KHOAN' ? 'VietQR' : 'Tiền mặt'} thành công${sttStr}!${
            res.diemCong ? ` (+${res.diemCong} điểm KH)` : ''
          }`
        )
        clearCart()
        setSoTheRung('')
        setPromoCodeInput('')
        setDiemSuDungInput('')
        setPromoPreview(null)
        setCustomer(null)
        setActiveInvoice(null)
        if (res.hoaDon) {
          void handlePrintInvoice(res.hoaDon, { isCashPayment: phuongThucTT === 'TIEN_MAT' })
          if (autoPrintLabelsOnCheckout) {
            void printCupLabels50x30(res.hoaDon)
          }
        }
        await loadPosData()
      } catch (err) {
        if (isNetworkError(err)) {
          setIsOnline(false)
          await enqueueQuickLocally()
        } else {
          toast.error(err.response?.data?.message || 'Không thể thanh toán nhanh!')
        }
      } finally {
        submitLockRef.current = false
        setSubmitting(false)
      }
    },
    [
      cart,
      currentShift,
      canManageCash,
      buildOrderPayload,
      promoCodeInput,
      diemSuDungInput,
      promoPreview,
      selectedTable,
      customer,
      currentTenantId,
      refreshOutboxList,
      clearCart,
      setCustomer,
      setActiveInvoice,
      user?.tenNV,
      user?.tenQuan,
      handlePrintInvoice,
      autoPrintLabelsOnCheckout,
      loadPosData,
    ]
  )

  const handleApplyPromo = useCallback(
    async ({ tongTamTinh, maKhuyenMai, maKH, diemSuDung }) => {
      const applyOfflinePreview = () => {
        try {
          const baseTotal = activeInvoice?.tongTamTinh ?? tongTamTinh
          const preview = evaluateOfflinePromo({
            promotions: cachedPromotions,
            tongTamTinh: baseTotal,
            maKhuyenMai,
            customer,
            diemSuDung,
            tuDongHappyHour: true,
          })
          setPromoPreview(preview)
          if (preview.tongGiamGia > 0) {
            toast.success(`📡 Đã áp ưu đãi Offline (giảm ${formatVND(preview.tongGiamGia)}) — sẽ đối soát khi có mạng!`)
          } else {
            toast('Không có ưu đãi giảm giá phù hợp trong bộ nhớ Offline.', { icon: 'ℹ️' })
          }
        } catch (offErr) {
          setPromoPreview(null)
          toast.error(offErr.message || 'Mã khuyến mãi không hợp lệ!')
        }
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        applyOfflinePreview()
        return
      }

      try {
        // [P0 FIX] Nếu đang có hóa đơn mở -> khóa/lưu trực tiếp xuống HoaDon trên DB để VietQR Webhook khớp 100%!
        if (activeInvoice?.maHoaDon) {
          const expectedVersion = await resolveExpectedVersion(activeInvoice)
          const res = await orderService.apUuDai(
            activeInvoice.maHoaDon,
            {
              maKhuyenMai,
              diemSuDung,
              maKH: maKH || customer?.maKH || null,
              tuDongHappyHour: true,
              goBo: false,
              expectedVersion,
            },
            { silent: true }
          )
          if (res.hoaDon) setActiveInvoice(res.hoaDon)
          setPromoPreview(null)
          toast.success(res.message || 'Đã áp ưu đãi lên hóa đơn!')
          return
        }
        const preview = await khuyenMaiService.kiemTra({
          tongTamTinh,
          maKhuyenMai,
          maKH,
          diemSuDung,
        })
        setPromoPreview(preview)
        if (preview.tongGiamGia > 0) {
          toast.success(`🎁 Đã áp ưu đãi giảm ${formatVND(preview.tongGiamGia)}!`)
        } else {
          toast('Không có ưu đãi giảm giá nào được áp dụng cho đơn này.', { icon: 'ℹ️' })
        }
      } catch (err) {
        if (isNetworkError(err)) {
          setIsOnline(false)
          applyOfflinePreview()
        } else if (isConcurrentModifiedErr(err)) {
          await handleConcurrentModified(err, `HĐ #${activeInvoice?.maHoaDon}`)
        } else if (isManagerPinRequiredErr(err) && activeInvoice?.maHoaDon) {
          const targetInvoiceId = activeInvoice.maHoaDon
          setPinChallenge({
            title: '🔒 Yêu cầu PIN Quản lý (Pre-bill)',
            message: err.response?.data?.message || 'Hóa đơn đã in tạm tính — cần mã PIN Quản lý để áp ưu đãi:',
            onSubmitPin: async (pin) => {
              const latestVersion = await resolveExpectedVersion(activeInvoice)
              const res = await orderService.apUuDai(targetInvoiceId, {
                maKhuyenMai,
                diemSuDung,
                maKH: maKH || customer?.maKH || null,
                tuDongHappyHour: true,
                goBo: false,
                expectedVersion: latestVersion,
                managerPin: pin,
              })
              if (res.hoaDon) setActiveInvoice(res.hoaDon)
              setPromoPreview(null)
              toast.success(res.message || 'Đã áp ưu đãi lên hóa đơn!')
            },
          })
        } else {
          if (err?.response?.data?.message) toast.error(err.response.data.message)
          setPromoPreview(null)
        }
      }
    },
    [activeInvoice, customer, setActiveInvoice, cachedPromotions, resolveExpectedVersion, handleConcurrentModified]
  )

  const handleClearPromo = useCallback(async () => {
    if (
      activeInvoice?.maHoaDon &&
      Number(activeInvoice.tongGiamGia || 0) > 0 &&
      Number(activeInvoice.daThanhToan || 0) === 0
    ) {
      try {
        const expectedVersion = await resolveExpectedVersion(activeInvoice)
        const res = await orderService.apUuDai(
          activeInvoice.maHoaDon,
          { goBo: true, expectedVersion },
          { silent: true }
        )
        if (res.hoaDon) setActiveInvoice(res.hoaDon)
        toast.success(res.message || 'Đã gỡ ưu đãi khỏi hóa đơn!')
      } catch (err) {
        if (isConcurrentModifiedErr(err)) {
          await handleConcurrentModified(err, `HĐ #${activeInvoice.maHoaDon}`)
          return
        }
        if (isManagerPinRequiredErr(err)) {
          const targetInvoiceId = activeInvoice.maHoaDon
          setPinChallenge({
            title: '🔒 Yêu cầu PIN Quản lý (Pre-bill)',
            message: err.response?.data?.message || 'Hóa đơn đã in tạm tính — cần mã PIN Quản lý để gỡ ưu đãi:',
            onSubmitPin: async (pin) => {
              const latestVersion = await resolveExpectedVersion(activeInvoice)
              const res = await orderService.apUuDai(targetInvoiceId, {
                goBo: true,
                expectedVersion: latestVersion,
                managerPin: pin,
              })
              if (res.hoaDon) setActiveInvoice(res.hoaDon)
              setPromoCodeInput('')
              setDiemSuDungInput('')
              setPromoPreview(null)
              toast.success(res.message || 'Đã gỡ ưu đãi khỏi hóa đơn!')
            },
          })
          return
        }
        if (err?.response?.data?.message) toast.error(err.response.data.message)
        return
      }
    }
    setPromoCodeInput('')
    setDiemSuDungInput('')
    setPromoPreview(null)
  }, [activeInvoice, setActiveInvoice, resolveExpectedVersion, handleConcurrentModified])

  const handlePayInvoice = async ({
    maHoaDon,
    phuongThucTT,
    maKhuyenMai,
    diemSuDung,
    tienKhachDua,
    thanhToan,
    choPhepThuMotPhan,
    chiaTienId = null,
    managerPin = null,
    idChungTu = null,
    nguonXacNhan = null,
  }) => {
    if (payLockRef.current) return
    payLockRef.current = true
    setPaying(true)
    const payPayload = {
      maHoaDon,
      phuongThucTT,
      maKH: customer?.maKH || null,
      maKhuyenMai: maKhuyenMai || null,
      diemSuDung: Number(diemSuDung || 0),
      tienKhachDua,
      thanhToan,
      choPhepThuMotPhan,
      ...(chiaTienId ? { chiaTienId } : {}),
      ...(activeInvoice?.version ? { expectedVersion: activeInvoice.version } : {}),
      ...(managerPin ? { managerPin } : {}),
      ...(idChungTu ? { idChungTu } : {}),
      ...(nguonXacNhan ? { nguonXacNhan } : {}),
    }
    // [Wave 2 — P0-02] Cố định Idempotency-Key theo fingerprint đơn hàng để retry sau 502/504 không trừ tiền 2 lần
    const splitAmountSum = Array.isArray(thanhToan)
      ? thanhToan.reduce((s, r) => s + Number(r.soTien || 0), 0)
      : Number(activeInvoice?.conLaiCanThu ?? activeInvoice?.tongTamTinh ?? 0)
    const methodSig = Array.isArray(thanhToan)
      ? thanhToan.map((r) => `${r.phuongThucTT}:${r.soTien}`).join('+')
      : String(phuongThucTT || 'TIEN_MAT')
    const payFingerprint = `${maHoaDon}:${activeInvoice?.version ?? 0}:${splitAmountSum}:${methodSig}`
    if (payKeyRef.current.fingerprint !== payFingerprint || !payKeyRef.current.key) {
      payKeyRef.current = { fingerprint: payFingerprint, key: newIdempotencyKey() }
    }
    const payIdemKey = payKeyRef.current.key

    const enqueuePayLocally = async () => {
      const job = await saveOfflineOrder({
        type: 'INVOICE_PAY',
        payload: payPayload,
        existingInvoice: activeInvoice || { maHoaDon, ban: selectedTable ? [selectedTable] : [], danhSachMon: [] },
        selectedTable,
        customer,
        promoPreview,
        idempotencyKey: payIdemKey,
        tenantId: currentTenantId,
        maCaThuNganGoc: currentShift?.maCaThuNgan || null,
      })
      await refreshOutboxList()
      playCashSuccessSound()
      toast.success(`📡 Đã chốt thanh toán bàn Offline (${job.payload.offlineClientId}) & in bill! Tự đồng bộ khi có mạng.`, {
        duration: 5000,
      })
      printReceiptK80(job.localInvoice, { laDonOffline: true, thuNgan: user?.tenNV || '', tenQuan: user?.tenQuan || '' })
      setOpenInvoices((prev) => prev.filter((inv) => String(inv.maHoaDon) !== String(maHoaDon)))
      if (selectedTable?.maBan) {
        setTables((prev) =>
          prev.map((b) => (b.maBan === selectedTable.maBan ? { ...b, trangThai: 1 } : b))
        )
        setSelectedTable({ ...selectedTable, trangThai: 1 })
      }
      setActiveInvoice(null)
      setCustomer(null)
      setPromoCodeInput('')
      setDiemSuDungInput('')
      setPromoPreview(null)
    }

    try {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await enqueuePayLocally()
        return
      }
      const res = await orderService.thanhToan(payPayload, payIdemKey, { silent: true })
      payKeyRef.current = { fingerprint: '', key: '' }
      playCashSuccessSound()
      if (res.daHoanTat) {
        toast.success(
          `Thanh toán hoàn tất!${res.tienThua ? ` Tiền thối: ${formatVND(res.tienThua)}` : ''}${
            res.diemCong ? ` (+${res.diemCong} điểm)` : ''
          }`
        )
        postCfdMessage({
          type: 'CFD_PAID_SUCCESS',
          amount: res.hoaDon?.tongTienThanhToan || res.hoaDon?.tongTamTinh || 0,
          message: `Hóa đơn #${maHoaDon} đã thanh toán thành công`,
        })
        const hasCashPayment =
          phuongThucTT === 'TIEN_MAT' ||
          (Array.isArray(thanhToan) && thanhToan.some((t) => t.phuongThucTT === 'TIEN_MAT' && Number(t.soTien) > 0))
        await handlePrintInvoice(res.hoaDon, { isCashPayment: hasCashPayment })
        if (autoPrintLabelsOnCheckout && res.hoaDon) {
          printCupLabels50x30(res.hoaDon)
        }
        setActiveInvoice(null)
        setCustomer(null)
        setPromoCodeInput('')
        setDiemSuDungInput('')
        setPromoPreview(null)
        await loadPosData()
        if (selectedTable) setSelectedTable({ ...selectedTable, trangThai: 3 })
      } else {
        toast.success(res.message)
        setActiveInvoice(res.hoaDon)
        await loadPosData()
      }
    } catch (err) {
      if (isNetworkError(err)) {
        setIsOnline(false)
        await enqueuePayLocally()
      } else if (isConcurrentModifiedErr(err)) {
        await handleConcurrentModified(
          err,
          selectedTable?.tenBan || `HĐ #${maHoaDon}`
        )
      } else {
        toast.error(err?.response?.data?.message || 'Không thể thanh toán hóa đơn!')
      }
    } finally {
      payLockRef.current = false
      setPaying(false)
    }
  }

  const handleSimulateVietQr = async (maHoaDon, soTien) => {
    setPaying(true)
    try {
      await orderService.simulateVietQrWebhook({ maHoaDon, soTien })
      // Socket VIETQR_DA_NHAN sẽ tự động thông báo, đọc giọng nói & chốt màn hình!
    } catch {
      // Interceptor xử lý
    } finally {
      setPaying(false)
    }
  }

  const handleStartVietQrOrder = useCallback(async () => {
    // [Wave 3B — P1-02] Counter VietQR trả trước: chỉ bật VietQR & báo thành công khi tạo đơn thật sự thành công (FS-100)
    const ok = await handleSubmitOrder({
      choThanhToanTruoc: true,
      phuongThucDuKien: 'VIETQR_PREPAID',
    })
    if (!ok) return
    setPreferVietQrKey((k) => k + 1)
    toast('📱 Đã mở đơn AWAITING_PAYMENT & bật mã VietQR (chỉ bắn KDS khi tiền về 100%)!', { icon: '🏦' })
  }, [handleSubmitOrder])

  const handleVoidInvoiceItem = (item) => {
    setVoidTarget(item)
    setVoidReason('')
    setVoidPin('')
    if (
      (item?.trangThaiPhaChe !== 'ChoPhaChe' || activeInvoice?.daInTamTinh) &&
      !canApproveVoidOrRefund
    ) {
      authService
        .getStaffQuickList()
        .then((res) => {
          const list = parseStaffQuickList(res).filter((s) => s.coQuyenDuyetPin && s.daDatPin)
          setPinApprovers(list)
          if (list.length > 0) setVoidApproverId((prev) => prev || list[0].maNV)
        })
        .catch(() => {})
    }
  }

  const handleConfirmVoidItem = async (e) => {
    e.preventDefault()
    if (!voidTarget) return
    const daPha = voidTarget.trangThaiPhaChe !== 'ChoPhaChe'
    const canPin = (daPha || activeInvoice?.daInTamTinh) && !canApproveVoidOrRefund
    if (voidReason.trim().length < 3) {
      toast.error('Vui lòng chọn hoặc nhập lý do hủy món (tối thiểu 3 ký tự)!')
      return
    }
    if (canPin && !/^\d{4,6}$/.test(voidPin.trim())) {
      toast.error('Hóa đơn đã in tạm tính hoặc món đã pha — cần nhập mã PIN Quản lý / Ca trưởng (4–6 số)!')
      return
    }
    setVoidSubmitting(true)
    try {
      const expectedVersion = await resolveExpectedVersion(activeInvoice)
      const res = await orderService.huyMon({
        maCTHD: voidTarget.maCTHD,
        lyDo: voidReason.trim(),
        hoanKho: !daPha,
        managerPin: canPin ? voidPin.trim() : null,
        maNVDuyet: canPin && voidApproverId ? voidApproverId : null,
        expectedVersion,
      })
      toast.success(res.message)
      setActiveInvoice(res.hoaDon)
      setVoidTarget(null)
      await loadLiveOperations()
    } catch (err) {
      if (isConcurrentModifiedErr(err)) {
        setVoidTarget(null)
        await handleConcurrentModified(err, `HĐ #${activeInvoice?.maHoaDon}`)
      } else if (isManagerPinRequiredErr(err)) {
        const capturedTarget = voidTarget
        const capturedReason = voidReason.trim()
        setPinChallenge({
          title: '🔒 Yêu cầu PIN Quản lý để Hủy món',
          message: err.response?.data?.message || 'Hủy món yêu cầu mã PIN Quản lý (4–6 số):',
          onSubmitPin: async (pin) => {
            const latestVersion = await resolveExpectedVersion(activeInvoice)
            const res = await orderService.huyMon({
              maCTHD: capturedTarget.maCTHD,
              lyDo: capturedReason,
              hoanKho: capturedTarget.trangThaiPhaChe === 'ChoPhaChe',
              managerPin: pin,
              maNVDuyet: voidApproverId || null,
              expectedVersion: latestVersion,
            })
            toast.success(res.message)
            setActiveInvoice(res.hoaDon)
            setVoidTarget(null)
            await loadLiveOperations()
          },
        })
      }
    } finally {
      setVoidSubmitting(false)
    }
  }

  const handleOpenSplitBill = () => {
    if (!activeInvoice) return
    setSplitQtyMap({})
    setSplitDestTable('')
    setShowSplitModal(true)
  }

  const runSplitOrderRequest = async (payload, onSuccess) => {
    setSplitSubmitting(true)
    try {
      const expectedVersion = await resolveExpectedVersion(activeInvoice)
      const res = await orderService.tachDon({ ...payload, expectedVersion })
      toast.success(res.message)
      if (onSuccess) onSuccess(res)
      else {
        if (res.hoaDon) setActiveInvoice(res.hoaDon)
        setShowSplitModal(false)
      }
      await loadLiveOperations()
    } catch (err) {
      if (isConcurrentModifiedErr(err)) {
        setShowSplitModal(false)
        await handleConcurrentModified(err, `HĐ #${activeInvoice?.maHoaDon}`)
      }
    } finally {
      setSplitSubmitting(false)
    }
  }

  const handleConfirmSplitBill = async (e) => {
    e.preventDefault()
    const splitItems = Object.entries(splitQtyMap)
      .map(([maCTHD, soLuong]) => ({ maCTHD: Number(maCTHD), soLuong: Number(soLuong) }))
      .filter((it) => it.maCTHD > 0 && it.soLuong > 0)
    if (!activeInvoice || splitItems.length === 0) {
      toast.error('Vui lòng chọn ít nhất 1 món / 1 ly để tách!')
      return
    }
    const destObj = splitDestTable ? tables.find((t) => t.maBan === splitDestTable) : null
    const mode = destObj && Number(destObj.trangThai) === 2 ? 'TRANSFER_TO_TABLE' : 'NEW_INVOICE'

    await runSplitOrderRequest(
      {
        maHoaDon: activeInvoice.maHoaDon,
        splitItems,
        toMaBan: splitDestTable || null,
        mode,
      },
      (res) => {
        setShowSplitModal(false)
        if (res.hoaDonMoi) {
          setSelectedTable(splitDestTable && destObj ? { ...destObj, trangThai: 2 } : null)
          setActiveInvoice(res.hoaDonMoi)
        }
      }
    )
  }

  const handleConfirmSplitEqual = async (soNguoi) => {
    if (!activeInvoice) return
    await runSplitOrderRequest({ maHoaDon: activeInvoice.maHoaDon, mode: 'SPLIT_EQUAL', soNguoi })
  }

  const handleConfirmSplitAmount = async (shares) => {
    if (!activeInvoice) return
    await runSplitOrderRequest({ maHoaDon: activeInvoice.maHoaDon, mode: 'SPLIT_AMOUNT', shares })
  }

  const handleFireCourse = async (maHoaDon) => {
    if (fireLockRef.current) return
    fireLockRef.current = true
    setFiringCourse(true)
    try {
      const res = await orderService.fireCourse(maHoaDon, { courseNo: 2 })
      toast.success(res.message || '🔥 Đã báo bếp ra món!')
      if (res.hoaDon) setActiveInvoice(res.hoaDon)
      await loadLiveOperations()
    } catch {
      // Interceptor xử lý
    } finally {
      fireLockRef.current = false
      setFiringCourse(false)
    }
  }

  const handleOpenEditCartItem = (idx, item) => {
    const product = menu.find((m) => m.maMon === item.maMon) || {
      maMon: item.maMon,
      tenMon: item.tenMon,
      nhomMon: '',
      sizes: [{ kichThuoc: item.kichThuoc, giaBan: item.donGia }],
      modifierGroups: [],
    }
    setEditingCartTarget({ idx, item, product })
  }

  const handleSplitCartItemAndEdit = (idx) => {
    const newIdx = splitCartItem(idx)
    if (newIdx >= 0) {
      const freshCart = usePosStore.getState().cart
      const newItem = freshCart[newIdx]
      if (newItem) handleOpenEditCartItem(newIdx, newItem)
    }
  }

  const handleCloneCartItemAndEdit = (idx) => {
    const newIdx = cloneCartItem(idx)
    if (newIdx >= 0) {
      const freshCart = usePosStore.getState().cart
      const newItem = freshCart[newIdx]
      if (newItem) handleOpenEditCartItem(newIdx, newItem)
    }
  }

  const hasOpenModal = Boolean(
    pickingProduct ||
      editingCartTarget ||
      showThuChiModal ||
      showDongCaModal ||
      showOpenShiftModal ||
      showOpenOrdersModal ||
      showBankModal ||
      showOfflineModal ||
      showPrintModal ||
      showPaidHistoryModal ||
      voidTarget ||
      showSplitModal ||
      showPinSwitchModal ||
      showEcosystemDrawer ||
      reprintPrompt ||
      pinChallenge ||
      pickingCombo
  )

  // [P1 / Batch 5] Bộ phím tắt tốc độ cao chuẩn POS (F1, F2, F4, F8, F9, F10, ESC)
  // Chặn hoàn toàn kích hoạt phím tắt (đặc biệt [F9]/[F10]/[F4]/[F2]) khi có bất kỳ modal/dialog/input focus nào đang mở phía trên
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (hasOpenModal) {
          setPickingProduct(null)
          setEditingCartTarget(null)
          setShowThuChiModal(false)
          setShowDongCaModal(false)
          setShowOpenShiftModal(false)
          setShowOpenOrdersModal(false)
          setShowBankModal(false)
          setShowOfflineModal(false)
          setShowPrintModal(false)
          setShowPaidHistoryModal(false)
          setVoidTarget(null)
          setShowSplitModal(false)
          setShowPinSwitchModal(false)
          setShowEcosystemDrawer(false)
          setReprintPrompt(null)
          setPickingCombo(null)
          return
        }
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        if (isEditableElement(activeEl) && typeof activeEl.blur === 'function') {
          activeEl.blur()
        }
        return
      }

      if (
        shouldBlockPosHotkey({
          key: e.key,
          hasOpenModal,
          hasDomModal: hasDomOpenModal(),
          target: e.target,
          activeElement: typeof document !== 'undefined' ? document.activeElement : null,
        })
      ) {
        return
      }

      if (e.key === 'F1') {
        e.preventDefault()
        searchInputRef.current?.focus()
      } else if (e.key === 'F2') {
        e.preventDefault()
        setSelectedTable(null)
      } else if (e.key === 'F4') {
        e.preventDefault()
        void handleHoldOrder()
      } else if (e.key === 'F8') {
        e.preventDefault()
        customerInputRef.current?.focus()
      } else if (e.key === 'F9') {
        e.preventDefault()
        if (!selectedTable && !activeInvoice && cart.length > 0 && canManageCash) {
          handleQuickCheckout('TIEN_MAT')
        }
      } else if (e.key === 'F10') {
        e.preventDefault()
        // Chống gian lận F10 chốt chuyển khoản không kiểm tiền: tạo hóa đơn mở & bật VietQR chờ Webhook xác nhận thật!
        if (!selectedTable && !activeInvoice && cart.length > 0 && canManageCash) {
          void handleStartVietQrOrder()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasOpenModal, setSelectedTable, handleHoldOrder, selectedTable, activeInvoice, cart.length, canManageCash, handleQuickCheckout, handleStartVietQrOrder])

  // [PHÂN HỆ 6] Trình nghe Súng Quét Mã Vạch Toàn Cục (Global HID Barcode Listener <50ms/ký tự)
  const handleBarcodeScanned = useCallback(
    async (rawCode) => {
      const code = String(rawCode || '').trim()
      if (!code) return
      const upper = code.toUpperCase()

      // 1. Khớp mã món / SKU nước đóng chai trong Menu -> Tự động +1 vào giỏ hàng
      const matchedProduct = menu.find((m) => String(m.maMon || '').toUpperCase() === upper)
      if (matchedProduct) {
        if (matchedProduct.tamHet) {
          toast.error(`🚫 Món "${matchedProduct.tenMon}" đang TẠM HẾT (86)!`)
          return
        }
        const defSize =
          matchedProduct.sizes?.find((s) => s.kichThuoc === 'M') ||
          matchedProduct.sizes?.[0] || { kichThuoc: 'M', giaBan: 0 }
        addToCart({
          maMon: matchedProduct.maMon,
          tenMon: matchedProduct.tenMon,
          kichThuoc: defSize.kichThuoc,
          donGia: Number(defSize.giaBan),
          soLuong: 1,
          ghiChu: '',
          toppings: [],
        })
        toast.success(`🔫 [Barcode] +1 ${matchedProduct.tenMon} (${defSize.kichThuoc})`, {
          duration: 1800,
        })
        return
      }

      // 2. Khớp SĐT khách hàng (10 chữ số bắt đầu bằng 0) hoặc thẻ thành viên KH... -> Tự động tra cứu & gắn Loyalty
      if (/^0\d{9}$/.test(code) || /^KH[_-]?\w+/i.test(code)) {
        try {
          const kh = await khachHangService.traCuu(code)
          if (kh) {
            setCustomer(kh)
            toast.success(`🔫 [Thẻ KH] Đã gắn khách hàng: ${kh.tenKH} (⭐ ${kh.diemTichLuy} điểm)`)
          } else {
            toast.error(`🔫 Chưa tìm thấy khách hàng có mã/SĐT "${code}"!`)
          }
        } catch {
          toast.error(`🔫 Không tra cứu được mã khách hàng "${code}"!`)
        }
        return
      }

      // 3. Mặc định: coi là mã Voucher / Khuyến mãi -> Tự động điền và áp ưu đãi
      setPromoCodeInput(upper)
      const currentTotal = activeInvoice
        ? Number(activeInvoice.tongTamTinh || 0)
        : calcCartTotal(cart)
      if (currentTotal > 0) {
        toast(`🔫 Đang kiểm tra mã Voucher "${upper}"...`, { icon: '🎟️' })
        await handleApplyPromo({
          tongTamTinh: currentTotal,
          maKhuyenMai: upper,
          maKH: customer?.maKH || null,
          diemSuDung: Number(diemSuDungInput || 0),
        })
      } else {
        toast.success(`🔫 Đã nhận mã ưu đãi "${upper}" — hãy chọn món để áp dụng!`)
      }
    },
    [menu, addToCart, setCustomer, activeInvoice, cart, handleApplyPromo, customer, diemSuDungInput]
  )

  useBarcodeScanner({ onScan: handleBarcodeScanned, enabled: !hasOpenModal })

  // [PHÂN HỆ 8] Tải gợi ý AI Smart Upsell theo giỏ hàng hiện tại (debounced)
  const cartMaMonKey = cart.map((c) => c.maMon).join(',')
  useEffect(() => {
    if (!isOnline || menu.length === 0) return undefined
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        const ids = cartMaMonKey ? cartMaMonKey.split(',') : []
        const res = await ecosystemService.getSmartUpsell(ids)
        if (!cancelled && Array.isArray(res?.suggestions)) {
          setUpsellSuggestions(res.suggestions)
        }
      } catch {
        // ignore
      }
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [cartMaMonKey, isOnline, menu.length])

  const handleQuickAddUpsell = useCallback(
    (u) => {
      const prod = menu.find((m) => m.maMon === u.maMon)
      const sz = prod?.sizes?.find((s) => s.kichThuoc === u.kichThuoc) || prod?.sizes?.[0]
      addToCart({
        maMon: u.maMon,
        tenMon: u.tenMon,
        kichThuoc: sz?.kichThuoc || u.kichThuoc || 'M',
        donGia: Number(u.giaGoiY ?? sz?.giaBan ?? 0),
        soLuong: 1,
        toppings: [],
        ghiChu: u.dangGiamGiaBanh ? `[Bakery -${u.phanTramGiam}%]` : '',
      })
      toast.success(`✨ Đã thêm gợi ý: ${u.tenMon}`, { duration: 1400 })
    },
    [menu, addToCart]
  )

  const ecoAlertTotal = ecoCounts.qrPending + ecoCounts.aggNew
  const takeawayOpenCount = openInvoices.filter((o) => o.mangDi).length

  const themeClass =
    posTheme === 'dark'
      ? 'pos-theme-dark'
      : posTheme === 'high-contrast'
      ? 'pos-theme-high-contrast'
      : 'bg-stone-100'

  return (
    <div className={`min-h-screen flex flex-col bg-surface-1 text-ink-primary ${themeClass}`}>
      <header className="bg-surface-2 border-b border-border-subtle text-ink-primary px-4 py-3 flex flex-wrap items-center justify-between gap-2 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-display text-lg font-bold text-ink-primary">
            {user?.tenQuan || 'POS Bán Hàng'}
          </span>
          <span className="text-xs bg-surface-3 border border-border-subtle px-3 py-1.5 rounded-full text-ink-secondary font-semibold">
            {user?.tenNV}
          </span>

          {currentShift ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs bg-status-success-bg border border-status-success/40 text-status-success px-3 py-1.5 rounded-full font-semibold font-mono-num">
                Ca #{currentShift.maCaThuNgan}
                {/* Blind Drop: Chỉ Quản lý mới thấy quỹ lý thuyết; Thu ngân hoàn toàn không thấy */}
                {!currentShift.blindMode && currentShift.tienMatLyThuyet !== undefined && (
                  <> • Quỹ LT: <b>{formatVND(currentShift.tienMatLyThuyet)}</b></>
                )}
              </span>

              {canManageCash && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowThuChiModal(true)}
                    className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer transition"
                  >
                    Thu/Chi/Rút két
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenDongCa}
                    data-testid="pos-open-dongca-btn"
                    className="min-h-11 px-3 py-1.5 bg-status-danger-bg hover:bg-status-danger/20 border border-status-danger/40 text-status-danger rounded-lg text-xs font-semibold cursor-pointer transition"
                  >
                    Đóng ca
                  </button>
                  <label
                    className="min-h-11 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-surface-1 border border-border-strong text-xs text-ink-primary cursor-pointer"
                    title="Tự động bắn in tem cốc ngay sau khi chốt thanh toán"
                  >
                    <input
                      type="checkbox"
                      checked={autoPrintLabelsOnCheckout}
                      onChange={(e) => {
                        const next = e.target.checked
                        setAutoPrintLabelsOnCheckout(next)
                        try {
                          localStorage.setItem('pos_auto_print_labels_checkout', next ? '1' : '0')
                        } catch {
                          // ignore
                        }
                      }}
                    />
                    <span>Tự in tem</span>
                  </label>
                </>
              )}
            </div>
          ) : canManageCash ? (
            <form onSubmit={(e) => handleOpenShift(e, false)} className="flex items-center gap-1.5">
              <span className="text-xs text-status-warning font-semibold">Chưa mở ca:</span>
              <input
                type="number"
                min={0}
                value={tienDauCaInput}
                onChange={(e) => setTienDauCaInput(e.target.value)}
                placeholder="Tiền đầu ca..."
                className="w-28 min-h-11 px-2.5 py-1 rounded-lg bg-surface-1 border border-border-strong text-xs font-mono-num text-ink-primary"
              />
              <button
                type="button"
                onClick={() => setShowOpenShiftModal(true)}
                data-testid="pos-open-shift-denom-btn"
                className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
                title="Đếm tiền đầu ca theo mệnh giá tờ để khớp quỹ bàn giao"
              >
                Đếm mệnh giá
              </button>
              <button
                type="submit"
                disabled={openingShift}
                className="btn btn-primary min-h-11 px-3 py-1.5 text-xs"
              >
                Mở ca ngay
              </button>
            </form>
          ) : (
            <span className="text-xs text-status-warning font-semibold">
              Chờ Thu ngân / Quản lý mở ca
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Nút Trạng thái Mạng & Hàng đợi Offline Outbox */}
          <button
            type="button"
            onClick={() => setShowOfflineModal(true)}
            className={`min-h-11 px-3 py-1.5 rounded-lg text-xs font-bold font-mono-num cursor-pointer border transition ${
              !isOnline
                ? 'bg-status-danger border-status-danger text-white animate-pulse'
                : outboxJobs.length > 0
                ? 'bg-status-warning-bg border-status-warning text-status-warning'
                : 'bg-status-success-bg border-status-success/40 text-status-success'
            }`}
            title="Xem & đồng bộ hàng đợi đơn hàng Offline (IndexedDB)"
          >
            {!isOnline
              ? `OFFLINE (${outboxJobs.length} chờ)`
              : syncingOutbox
              ? `Đang đồng bộ (${outboxJobs.length})...`
              : outboxJobs.length > 0
              ? `Chờ đồng bộ (${outboxJobs.length})`
              : 'Online • PWA'}
          </button>

          <button
            type="button"
            onClick={() => setShowOpenOrdersModal(true)}
            className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold font-mono-num cursor-pointer"
            title="Xem mọi đơn đang chờ thanh toán (kể cả đơn Mang đi)"
          >
            Đơn chưa thu ({openInvoices.length}
            {takeawayOpenCount > 0 ? ` • ${takeawayOpenCount} Mang đi` : ''})
          </button>

          {canManageCash && (
            <button
              type="button"
              onClick={() => setShowPaidHistoryModal(true)}
              className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
              title="Xem hóa đơn đã thanh toán trong ngày & Hoàn tiền sau thu"
            >
              Đã thu / Hoàn
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowPrintModal(true)}
            className={`min-h-11 px-3.5 py-2 rounded-lg text-xs font-semibold font-mono-num cursor-pointer border transition ${
              failedPrintCount > 0
                ? 'bg-status-danger border-status-danger text-white animate-pulse'
                : bridgeOnline
                ? 'bg-status-success-bg border-status-success/40 text-status-success'
                : 'bg-surface-1 hover:bg-surface-3 border-border-strong text-ink-primary'
            }`}
            title={
              failedPrintCount > 0
                ? `Có ${failedPrintCount} lệnh in bị lỗi — Bấm để in lại ngay!`
                : 'Cấu hình Print Bridge / Cloud Relay / WebBluetooth / WebUSB / Két tiền RJ11'
            }
          >
            {failedPrintCount > 0
              ? `In lỗi (${failedPrintCount}) — In lại`
              : bridgeOnline
              ? 'Silent Print'
              : 'Máy in'}
          </button>

          <button
            type="button"
            onClick={cyclePosTheme}
            className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
            title="Chuyển đổi giao diện Sáng / Tối (Lounge) / Tương phản cao (Quầy ngoài trời nắng gắt)"
          >
            {posTheme === 'dark'
              ? 'Tối'
              : posTheme === 'high-contrast'
              ? 'Nắng gắt'
              : 'Sáng'}
          </button>

          <button
            type="button"
            onClick={() => window.open('/cfd', 'pos_cfd', 'width=900,height=650')}
            className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
            title="Mở Màn hình phụ hiển thị cho khách hàng (CFD)"
          >
            Màn hình khách
          </button>

          {userRole === ROLES.QUAN_LY && (
            <button
              type="button"
              onClick={() => setShowBankModal(true)}
              className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
              title="Chỉ Quản lý mới có quyền cấu hình STK VietQR của quán (lưu trên máy chủ & ghi Audit Log)"
            >
              VietQR
            </button>
          )}

          {userRole === ROLES.QUAN_LY && (
            <>
              <button
                type="button"
                onClick={() => navigate('/barista')}
                className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
              >
                KDS Bar
              </button>
              <button
                type="button"
                onClick={() => navigate('/admin/dashboard')}
                className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
              >
                Quản trị
              </button>
            </>
          )}

          {[ROLES.QUAN_LY, ROLES.THU_NGAN].includes(userRole) && (
            <button
              type="button"
              onClick={() => navigate('/stocktake')}
              className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
              title="Kiểm kê kho mù 60s cuối ca (ẩn tồn hệ thống & giá vốn)"
            >
              Kiểm kho mù
            </button>
          )}

          {[ROLES.PHUC_VU, ROLES.QUAN_LY].includes(userRole) && (
            <button
              type="button"
              onClick={() => navigate('/waiter')}
              className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
            >
              Bưng món
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setEcosystemDrawerTab(ecoCounts.aggNew > 0 && ecoCounts.qrPending === 0 ? 'agg' : 'qr')
              setShowEcosystemDrawer(true)
            }}
            className={`min-h-11 px-3 py-1.5 rounded-lg text-xs font-semibold font-mono-num cursor-pointer border transition ${
              ecoAlertTotal > 0
                ? 'bg-status-warning-bg border-status-warning text-status-warning animate-pulse'
                : 'bg-surface-1 hover:bg-surface-3 border-border-strong text-ink-primary'
            }`}
            title="Duyệt đơn QR tại bàn 1 chạm, nhận đơn GrabFood/ShopeeFood/BeFood & bấm giờ Bida/Boardgame"
          >
            QR/Sàn/Giờ{ecoAlertTotal > 0 ? ` (${ecoAlertTotal})` : ''}
          </button>

          <button
            type="button"
            onClick={() => setShowPinSwitchModal(true)}
            className="min-h-11 px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-lg text-xs font-semibold cursor-pointer"
            title="Chuyển nhanh sang nhân viên khác trên máy POS bằng mã PIN 4–6 số"
          >
            Đổi NV (PIN)
          </button>

          <button
            type="button"
            onClick={() => {
              logout()
              navigate('/login', { replace: true })
            }}
            className="min-h-11 px-3 py-1.5 bg-status-danger-bg hover:bg-status-danger/20 border border-status-danger/40 text-status-danger rounded-lg text-xs font-semibold cursor-pointer"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      {/* Banner thông báo rõ khi quán đang bán ở chế độ Offline */}
      {!isOnline && (
        <div className="bg-status-danger text-white px-4 py-2 text-xs font-bold flex flex-wrap items-center justify-between gap-2">
          <span>
            MẤT KẾT NỐI INTERNET — POS đang chạy từ bộ nhớ cục bộ (IndexedDB). Bạn vẫn tạo đơn, thu tiền mặt & in hóa đơn/tem bình thường!
          </span>
          <button
            type="button"
            onClick={() => setShowOfflineModal(true)}
            className="min-h-11 px-3 py-1 bg-surface-1 text-status-danger rounded-lg font-bold font-mono-num cursor-pointer"
          >
            Xem {outboxJobs.length} đơn chờ đồng bộ
          </button>
        </div>
      )}

      {/* Thanh đơn Lưu Tạm (Online DB /api/order/luu-tam + Local Offline Fallback) */}
      {(onlineHeldOrders.length > 0 || heldOrders.length > 0) && (
        <div
          data-testid="pos-held-orders-bar"
          className="bg-status-warning-bg border-b border-status-warning/30 px-4 py-2 flex flex-wrap items-center gap-2 text-xs"
        >
          <span className="font-bold font-mono-num text-status-warning">
            Đơn đang giữ tạm ({onlineHeldOrders.length + heldOrders.length}):
          </span>
          {onlineHeldOrders.map((h) => {
            const heldId = h.maHoaDon || h.id
            const itemCount = Number(h.tongLy ?? h.soMon ?? 0)
            return (
              <div
                key={`online-${heldId}`}
                className="inline-flex items-center gap-1 bg-surface-1 border border-status-success/50 rounded-lg px-2.5 py-1"
              >
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const restored = await orderService.khoiPhucTam(heldId)
                      if (Array.isArray(restored?.cart)) {
                        replaceCart(restored.cart)
                      }
                      setActiveInvoice(null)
                      if (restored?.loaiDonHang && restored.loaiDonHang !== 'TAI_QUAN') {
                        setSelectedTable(null)
                        setOrderType(restored.loaiDonHang)
                      }
                      setTenKhachVangLai(restored?.tenKhachVangLai || '')
                      if (restored?.khachHang) setCustomer(restored.khachHang)
                      await loadLiveOperations()
                      toast.success(restored?.message || `☁️ Đã khôi phục đơn tạm #${heldId} về giỏ hàng!`)
                    } catch {
                      toast.error('Không thể khôi phục đơn lưu tạm online!')
                    }
                  }}
                  className="min-h-11 font-semibold font-mono-num text-ink-primary hover:underline cursor-pointer"
                >
                  {h.label || h.tenKhachVangLai || h.ghiChu || `Đơn tạm #${heldId}`}
                  {itemCount > 0 ? ` (${itemCount} ly)` : ''}
                  {Number(h.tongTamTinh || 0) > 0 ? ` • ${formatVND(h.tongTamTinh)}` : ''}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await orderService.xoaLuuTam(heldId)
                      await loadLiveOperations()
                      toast.success(`Đã xóa đơn lưu tạm #${heldId}`)
                    } catch {
                      toast.error('Không thể xóa đơn lưu tạm online!')
                    }
                  }}
                  aria-label="Xóa đơn lưu tạm"
                  className="min-h-11 min-w-8 text-status-danger font-bold ml-1 cursor-pointer"
                  title="Xóa đơn lưu tạm"
                >
                  ✕
                </button>
              </div>
            )
          })}
          {heldOrders.map((h) => (
            <div
              key={h.id}
              className="inline-flex items-center gap-1 bg-surface-1 border border-border-strong rounded-lg px-2.5 py-1"
            >
              <button
                type="button"
                onClick={() => {
                  restoreHeldOrder(h.id)
                  toast.success(`Đã mở lại đơn tạm "${h.label}"`)
                }}
                className="min-h-11 font-semibold font-mono-num text-ink-primary hover:underline cursor-pointer"
              >
                {h.label} ({h.cart.reduce((s, i) => s + i.soLuong, 0)} ly)
              </button>
              <button
                type="button"
                onClick={() => deleteHeldOrder(h.id)}
                aria-label="Xóa đơn lưu tạm"
                className="min-h-11 min-w-8 text-status-danger font-bold ml-1 cursor-pointer"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex-1 p-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-8 space-y-4">
          <PosErrorBoundary section="Sơ đồ bàn (TableMap)">
            <TableMap
              tables={tables}
              selectedTable={selectedTable}
              onSelectTable={handleSelectTable}
              onRefresh={loadPosData}
              userRole={user?.vaiTro}
              onConcurrentModified={handleConcurrentModified}
            />
          </PosErrorBoundary>
          <PosErrorBoundary section="Thực đơn (MenuGrid)">
            <MenuGrid
              menu={menu}
              combos={combos}
              onPickProduct={setPickingProduct}
              onPickCombo={(cmb) => {
                const initSel = {}
                for (const sl of cmb.slots || []) {
                  const maxPick = Math.max(1, Number(sl.soLuongChon || 1))
                  const items = sl.items || []
                  if (items.length > 0) {
                    const arr = []
                    for (let i = 0; i < maxPick; i += 1) {
                      arr.push(items[i % items.length].maMon)
                    }
                    initSel[sl.id] = arr
                  } else {
                    initSel[sl.id] = []
                  }
                }
                setComboSelections(initSel)
                setPickingCombo(cmb)
              }}
              onQuickAdd={(item) => {
                addToCart(item)
                toast.success(`+1 ${item.tenMon} (${item.kichThuoc})`, { duration: 1200 })
              }}
              searchInputRef={searchInputRef}
            />
          </PosErrorBoundary>
        </div>

        <div className="lg:col-span-4 flex flex-col gap-3">
          <CustomerBox
            customer={customer}
            onSelectCustomer={setCustomer}
            inputRef={customerInputRef}
          />
          <div className="flex-1">
            <PosErrorBoundary section="Giỏ hàng & Thanh toán (Cart)">
              <Cart
              selectedTable={selectedTable}
              orderType={orderType}
              onChangeOrderType={setOrderType}
              tenKhachVangLai={tenKhachVangLai}
              onChangeTenKhachVangLai={setTenKhachVangLai}
              cart={cart}
              activeInvoice={activeInvoice}
              canPay={canManageCash}
              isManager={userRole === ROLES.QUAN_LY}
              onUpdateQty={updateCartQty}
              onUpdateNote={updateCartNote}
              onSplitItem={handleSplitCartItemAndEdit}
              onCloneItem={handleCloneCartItemAndEdit}
              onEditItem={handleOpenEditCartItem}
              onToggleTakeaway={toggleCartItemTakeaway}
              onToggleHoldCourse={toggleCartItemHoldCourse}
              onRemoveItem={removeFromCart}
              onClearCart={() => {
                clearCart()
                setSoTheRung('')
              }}
              onHoldOrder={handleHoldOrder}
              onSubmitOrder={handleSubmitOrder}
              onQuickCheckout={handleQuickCheckout}
              onStartVietQrOrder={handleStartVietQrOrder}
              onOpenSplitBill={handleOpenSplitBill}
              onPayInvoice={handlePayInvoice}
              onFireCourse={handleFireCourse}
              firingCourse={firingCourse}
              onSimulateVietQr={handleSimulateVietQr}
              onVoidInvoiceItem={handleVoidInvoiceItem}
              onPrintInvoice={handlePrintInvoice}
              onPrintLabels={printCupLabels50x30}
              onOpenBankConfig={userRole === ROLES.QUAN_LY ? () => setShowBankModal(true) : undefined}
              customer={customer}
              activeHappyHours={activeHappyHours}
              promoCodeInput={promoCodeInput}
              onChangePromoCode={(val) => {
                setPromoCodeInput(val)
                setPromoPreview(null)
              }}
              diemSuDungInput={diemSuDungInput}
              onChangeDiemSuDung={(val) => {
                setDiemSuDungInput(val)
                setPromoPreview(null)
              }}
              promoPreview={promoPreview}
              onApplyPromo={handleApplyPromo}
              onClearPromo={handleClearPromo}
              soTheRung={soTheRung}
              onChangeSoTheRung={setSoTheRung}
              preferVietQrKey={preferVietQrKey}
              upsellSuggestions={upsellSuggestions}
              onQuickAddUpsell={handleQuickAddUpsell}
              concurrencyBanner={concurrencyBanner}
              onDismissConcurrencyBanner={() => setConcurrencyBanner(null)}
              submitting={submitting}
              paying={paying}
              feeConfig={feeConfig}
            />
            </PosErrorBoundary>
          </div>
        </div>
      </div>

      <PosErrorBoundary section="Chọn món & Topping (ToppingModal)">
      <ToppingModal
        key={editingCartTarget ? `edit-${editingCartTarget.idx}-${editingCartTarget.item.cartKey}` : pickingProduct?.maMon || 'none'}
        product={editingCartTarget?.product || pickingProduct}
        initialCartItem={editingCartTarget?.item || null}
        availableToppings={toppings}
        isOpen={Boolean(editingCartTarget || pickingProduct)}
        onClose={() => {
          setPickingProduct(null)
          setEditingCartTarget(null)
        }}
        onConfirm={(configuredItem) => {
          if (editingCartTarget) {
            updateCartItem(editingCartTarget.idx, configuredItem)
            setEditingCartTarget(null)
          } else {
            addToCart(configuredItem)
          }
        }}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Phiếu Thu/Chi (ThuChiModal)">
      <ThuChiModal
        isOpen={showThuChiModal}
        onClose={() => setShowThuChiModal(false)}
        onSuccess={loadPosData}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Đóng ca thu ngân (DongCaModal)">
      <DongCaModal
        isOpen={showDongCaModal}
        onClose={() => {
          setShowDongCaModal(false)
          setPreCloseWarning(null)
        }}
        currentShift={currentShift}
        preCloseWarning={preCloseWarning}
        outboxPendingCount={outboxJobs.length}
        onShiftClosed={() => {
          setCurrentShift(null)
          setPreCloseWarning(null)
          loadPosData()
        }}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Mở ca thu ngân (OpenShiftModal)">

      {showOpenShiftModal && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-lg w-full p-6 shadow-md space-y-4">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-bold text-base text-ink-primary">
                  Kiểm Đếm Quỹ Đầu Ca Theo Mệnh Giá
                </h3>
                <p className="text-xs text-ink-secondary">
                  Đếm khớp từng tờ tiền lẻ nhận bàn giao để triệt tiêu cảnh báo lệch ca
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowOpenShiftModal(false)}
                aria-label="Đóng"
                className="min-w-11 min-h-11 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer"
              >
                ✕
              </button>
            </div>
            <DenominationCounterGrid
              counts={openShiftCounts}
              onChange={setOpenShiftCounts}
              totalLabel="Tổng quỹ tiền mặt đầu ca:"
            />
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowOpenShiftModal(false)}
                className="flex-1 min-h-11 bg-surface-1 hover:bg-surface-3 border border-border-strong rounded-lg text-xs font-semibold text-ink-primary cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={openingShift}
                onClick={(e) => handleOpenShift(e, true)}
                className="btn btn-primary flex-1 min-h-11 text-xs font-mono-num"
              >
                {openingShift
                  ? 'Đang mở ca...'
                  : `Xác nhận Mở ca (${formatVND(calcDenominationTotal(openShiftCounts))})`}
              </button>
            </div>
          </div>
        </div>
      )}
      </PosErrorBoundary>

      <PosErrorBoundary section="Hoàn tiền & Đổi món (PaidOrdersRefundModal)">
      <PaidOrdersRefundModal
        isOpen={showPaidHistoryModal}
        onClose={() => setShowPaidHistoryModal(false)}
        isManager={canApproveVoidOrRefund}
        onRefundSuccess={() => void loadLiveOperations()}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Chuyển ca nhanh (PinSwitchModal)">
      <PinSwitchModal
        isOpen={showPinSwitchModal}
        onClose={() => setShowPinSwitchModal(false)}
        onSwitched={() => void loadPosData()}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Hàng đợi Offline (OfflineQueueModal)">
      <OfflineQueueModal
        isOpen={showOfflineModal}
        onClose={() => setShowOfflineModal(false)}
        isOnline={isOnline}
        jobs={outboxJobs}
        syncing={syncingOutbox}
        cacheUpdatedAt={cacheUpdatedAt}
        onSyncNow={triggerOutboxSync}
        onDeleteJob={async (id) => {
          await deleteOutboxJob(id)
          await refreshOutboxList()
          toast.success('Đã xóa đơn khỏi hàng đợi Offline')
        }}
        thuNgan={user?.tenNV || ''}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Hóa đơn đang mở (OpenOrdersModal)">

      {/* Modal Danh sách Hóa đơn chưa thanh toán (chống Đơn Mang đi mồ côi) */}
      {showOpenOrdersModal && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-lg w-full p-5 shadow-md space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <h3 className="font-bold text-base text-ink-primary font-mono-num">
                Hóa đơn đang mở / Chưa thanh toán ({openInvoices.length})
              </h3>
              <button
                type="button"
                onClick={() => setShowOpenOrdersModal(false)}
                aria-label="Đóng"
                className="min-w-11 min-h-11 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-2">
              {openInvoices.length === 0 ? (
                <p className="text-center text-ink-muted text-xs py-10">
                  Không có hóa đơn nào đang chờ thanh toán!
                </p>
              ) : (
                openInvoices.map((hd) => (
                  <button
                    type="button"
                    key={hd.maHoaDon}
                    onClick={() => handleOpenExistingInvoice(hd.maHoaDon)}
                    className="w-full p-3.5 rounded-lg bg-surface-1 border border-border-subtle hover:border-accent hover:bg-surface-3 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div>
                      <p className="font-bold text-sm text-ink-primary flex items-center gap-1.5 flex-wrap">
                        {Number(hd.soThuTuNgay) > 0 && (
                          <span className="px-2 py-0.5 rounded bg-ink-primary text-surface-1 font-bold font-mono-num text-xs">
                            SỐ #{String(hd.soThuTuNgay).padStart(2, '0')}
                          </span>
                        )}
                        <span className="font-mono-num">
                          #{hd.maHoaDon} • {hd.tenBan || 'Mang đi (Chưa thu tiền)'}
                        </span>
                      </p>
                      <p className="text-xs text-ink-secondary font-mono-num">
                        {hd.tongLy} ly {hd.tenKH ? `• KH: ${hd.tenKH}` : ''}
                      </p>
                    </div>
                    <span className="font-bold font-mono-num text-accent text-sm">
                      {formatVND(hd.tongTamTinh)}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      </PosErrorBoundary>

      <PosErrorBoundary section="Hủy món & Tách hóa đơn (Void/Split)">
      {/* Modal Hủy món chuẩn hóa + Manager/Ca trưởng Override PIN O(1) (Bọc React.memo) */}
      <VoidItemModal
        voidTarget={voidTarget}
        activeInvoice={activeInvoice}
        canApproveVoidOrRefund={canApproveVoidOrRefund}
        voidReason={voidReason}
        onChangeVoidReason={setVoidReason}
        voidPin={voidPin}
        onChangeVoidPin={setVoidPin}
        pinApprovers={pinApprovers}
        voidApproverId={voidApproverId}
        onChangeVoidApproverId={setVoidApproverId}
        voidSubmitting={voidSubmitting}
        onClose={() => setVoidTarget(null)}
        onConfirm={handleConfirmVoidItem}
      />

      {/* Modal Tách Hóa Đơn theo món & số lượng lẻ (Bọc React.memo) */}
      <SplitBillModal
        isOpen={showSplitModal}
        activeInvoice={activeInvoice}
        tables={tables}
        splitQtyMap={splitQtyMap}
        onChangeSplitQtyMap={setSplitQtyMap}
        splitDestTable={splitDestTable}
        onChangeSplitDestTable={setSplitDestTable}
        splitSubmitting={splitSubmitting}
        onClose={() => setShowSplitModal(false)}
        onConfirm={handleConfirmSplitBill}
        onConfirmSplitEqual={handleConfirmSplitEqual}
        onConfirmSplitAmount={handleConfirmSplitAmount}
      />

      {/* Modal Cấu hình tài khoản nhận VietQR & Khóa Webhook riêng của quán (Bọc React.memo) */}
      <VietQrBankModal
        isOpen={showBankModal}
        bankForm={bankForm}
        onChangeBankForm={setBankForm}
        onClose={() => setShowBankModal(false)}
        onSubmit={async (e) => {
          e.preventDefault()
          try {
            const res = await saasService.saveBankSettings(bankForm)
            const savedBank = res.bank || bankForm
            saveVietQrConfig(savedBank)
            setBankForm((prev) => ({
              ...prev,
              ...savedBank,
              sepayApiKey: savedBank.hasSepayKey ? '********' : '',
              payosChecksumKey: savedBank.hasPayosKey ? '********' : '',
            }))
            toast.success(res.message || 'Đã lưu cấu hình VietQR trên máy chủ!')
            setShowBankModal(false)
          } catch {
            // Interceptor xử lý
          }
        }}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Máy in nhiệt & Két tiền (PrintBridgeModal)">
      <PrintBridgeModal
        isOpen={showPrintModal}
        onClose={() => setShowPrintModal(false)}
        user={user}
        onStatusChange={setBridgeOnline}
      />
      </PosErrorBoundary>

      <PosErrorBoundary section="Hệ sinh thái & Xác nhận (Drawer/Confirm)">
      <EcosystemPosDrawer
        isOpen={showEcosystemDrawer}
        initialTab={ecosystemDrawerTab}
        onClose={() => setShowEcosystemDrawer(false)}
        tables={tables}
        onRefreshPos={loadLiveOperations}
        onCountsChange={setEcoCounts}
      />

      {/* [Wave 3B — P1-02] Modal PIN & Lý do In lại hóa đơn (thay thế hoàn toàn window.prompt) */}
      <ConfirmPinModal
        open={Boolean(reprintPrompt)}
        mode={reprintPrompt?.step === 'pin' ? 'pin' : 'input'}
        showKeypad={reprintPrompt?.step === 'pin'}
        title={reprintPrompt?.step === 'pin' ? '🔒 Yêu cầu PIN Quản lý để In lại Bill' : '📝 Lý do in lại hóa đơn'}
        message={
          reprintPrompt?.step === 'pin'
            ? 'In lại hóa đơn (lần 2+) yêu cầu mã PIN Quản lý / Ca trưởng (4–6 số):'
            : 'Nhập lý do in lại hóa đơn (bắt buộc lưu Audit Log):'
        }
        placeholder={reprintPrompt?.step === 'pin' ? '••••' : 'Khách yêu cầu in lại bill'}
        defaultValue={reprintPrompt?.step === 'reason' ? 'Khách yêu cầu in lại bill' : ''}
        minLength={reprintPrompt?.step === 'pin' ? 4 : 3}
        confirmText={reprintPrompt?.step === 'pin' ? 'Tiếp tục' : 'Xác nhận in lại'}
        onCancel={() => {
          setReprintPrompt(null)
          toast.error('Đã hủy in lại hóa đơn!')
        }}
        onConfirm={async (val) => {
          if (!reprintPrompt) return
          if (reprintPrompt.step === 'pin') {
            setReprintPrompt({ ...reprintPrompt, step: 'reason', pin: val })
            return
          }
          const { hoaDon, extraOpts, pin } = reprintPrompt
          setReprintPrompt(null)
          try {
            const printMeta = await orderService.issuePrintToken(hoaDon.maHoaDon, {
              managerPin: pin,
              lyDo: val || 'In lại bill theo yêu cầu',
            })
            const res = await printReceiptK80(hoaDon, {
              ...printMeta,
              ...extraOpts,
              thuNgan: user?.tenNV || '',
              tenQuan: user?.tenQuan || '',
            })
            if (res?.mode === 'BRIDGE') {
              toast.success(`🖨️ Đã in lại Bill #${hoaDon.maHoaDon} (Silent Print)`, { duration: 2500 })
            }
          } catch (retryErr) {
            toast.error(retryErr?.response?.data?.message || 'PIN Quản lý không hợp lệ — từ chối in lại!')
          }
        }}
      />

      <ConfirmPinModal
        open={Boolean(pinChallenge)}
        mode="pin"
        showKeypad
        title={pinChallenge?.title || '🔒 Yêu cầu PIN Quản lý'}
        message={pinChallenge?.message || ''}
        minLength={4}
        confirmText="Xác nhận"
        onCancel={() => setPinChallenge(null)}
        onConfirm={async (pin) => {
          const action = pinChallenge?.onSubmitPin
          setPinChallenge(null)
          if (!action) return
          try {
            await action(pin)
          } catch (retryErr) {
            if (isConcurrentModifiedErr(retryErr)) {
              await handleConcurrentModified(retryErr, `HĐ #${activeInvoice?.maHoaDon}`)
            } else {
              toast.error(retryErr?.response?.data?.message || 'Xác thực PIN Quản lý thất bại!')
            }
          }
        }}
      />

      {/* [Wave 3B — P1-02] Modal chọn món theo Slot cho Combo */}
      {pickingCombo && (
        <div role="dialog" aria-modal="true" data-pos-modal="true" className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg max-w-md w-full p-5 shadow-md space-y-4">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="text-lg font-bold text-ink-primary">{pickingCombo.tenCombo}</h3>
                <p className="text-xs text-accent font-bold font-mono-num">
                  Giá Combo: {formatVND(pickingCombo.giaBanCombo)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPickingCombo(null)}
                aria-label="Đóng"
                className="min-w-11 min-h-11 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="space-y-3 max-h-80 overflow-y-auto">
              {(pickingCombo.slots || []).map((sl) => {
                const maxPick = Math.max(1, Number(sl.soLuongChon || 1))
                const selectedList = Array.isArray(comboSelections[sl.id])
                  ? comboSelections[sl.id]
                  : comboSelections[sl.id]
                    ? [comboSelections[sl.id]]
                    : []
                return (
                  <div key={sl.id} className="space-y-1.5">
                    <label className="block text-xs font-bold uppercase text-ink-secondary font-mono-num">
                      {sl.tenSlot} (Chọn {selectedList.length}/{maxPick})
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      {(sl.items || []).map((it) => {
                        const pickCount = selectedList.filter((c) => c === it.maMon).length
                        const active = pickCount > 0
                        return (
                          <button
                            key={`${sl.id}-${it.maMon}`}
                            type="button"
                            onClick={() =>
                              setComboSelections((prev) => {
                                const cur = Array.isArray(prev[sl.id])
                                  ? prev[sl.id]
                                  : prev[sl.id]
                                    ? [prev[sl.id]]
                                    : []
                                if (maxPick === 1) {
                                  return { ...prev, [sl.id]: [it.maMon] }
                                }
                                if (cur.length < maxPick) {
                                  return { ...prev, [sl.id]: [...cur, it.maMon] }
                                }
                                // Nếu đã đủ maxPick: bỏ 1 lần nếu đang chọn, hoặc thay thế phần tử đầu
                                const idx = cur.indexOf(it.maMon)
                                if (idx >= 0) {
                                  const next = [...cur]
                                  next.splice(idx, 1)
                                  return { ...prev, [sl.id]: next }
                                }
                                return { ...prev, [sl.id]: [...cur.slice(1), it.maMon] }
                              })
                            }
                            className={`min-h-11 px-3 py-2 rounded-lg text-xs font-bold border text-left cursor-pointer flex items-center justify-between gap-1 ${
                              active
                                ? 'bg-accent text-accent-text border-accent'
                                : 'bg-surface-1 text-ink-primary border-border-strong hover:bg-surface-3'
                            }`}
                          >
                            <span>{it.tenMon || it.maMon} ({it.kichThuocMacDinh || 'M'})</span>
                            {maxPick > 1 && pickCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-black/20 text-[10px] font-mono-num">x{pickCount}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
            <button
              type="button"
              onClick={() => {
                const slots = pickingCombo.slots || []
                const expandedChoices = []
                for (const sl of slots) {
                  const maxPick = Math.max(1, Number(sl.soLuongChon || 1))
                  const rawSel = comboSelections[sl.id]
                  const selList = Array.isArray(rawSel) ? rawSel : rawSel ? [rawSel] : []
                  const effectiveCodes =
                    selList.length > 0
                      ? selList.slice(0, maxPick)
                      : sl.items?.[0]?.maMon
                        ? Array(maxPick).fill(sl.items[0].maMon)
                        : []
                  for (const code of effectiveCodes) {
                    const chosen = (sl.items || []).find((i) => i.maMon === code) || sl.items?.[0]
                    if (chosen) expandedChoices.push({ sl, chosen })
                  }
                }
                const totalEntries = Math.max(1, expandedChoices.length)
                const totalComboPrice = Number(pickingCombo.giaBanCombo || 0)
                const perUnitPrice = Math.round(totalComboPrice / totalEntries)
                const comboInstanceId = `CMB-${pickingCombo.maCombo}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
                expandedChoices.forEach(({ sl, chosen }, idx) => {
                  const price =
                    idx === totalEntries - 1
                      ? Math.max(0, totalComboPrice - perUnitPrice * (totalEntries - 1))
                      : perUnitPrice
                  addToCart({
                    maMon: chosen.maMon,
                    tenMon: `[Combo] ${chosen.tenMon || chosen.maMon}`,
                    kichThuoc: chosen.kichThuocMacDinh || 'M',
                    donGia: price,
                    giaModifiers: 0,
                    modifiers: [],
                    soLuong: 1,
                    ghiChu: `Combo: ${pickingCombo.tenCombo}`,
                    maCombo: pickingCombo.maCombo,
                    tenComboSnapshot: pickingCombo.tenCombo,
                    comboInstanceId,
                    comboSlotId: sl.id,
                    isTakeaway: false,
                    courseNo: 1,
                    fireStatus: 'FIRED',
                    toppings: [],
                  })
                })
                toast.success(`🎁 Đã thêm ${pickingCombo.tenCombo} vào giỏ!`)
                setPickingCombo(null)
              }}
              className="btn btn-primary w-full min-h-12 text-sm font-mono-num"
            >
              + Thêm Combo vào giỏ ({formatVND(pickingCombo.giaBanCombo)})
            </button>
          </div>
        </div>
      )}

      {/* [Wave 3B — P1-02] Mobile Thumb Zone: thanh thao tác nhanh cố định ở đáy màn hình < 768px */}
      <div
        data-testid="mobile-thumb-zone"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-surface-2/95 backdrop-blur border-t border-border-subtle px-3 py-2 flex items-center justify-between gap-2 shadow-md"
      >
        <button
          type="button"
          onClick={() => searchInputRef.current?.focus()}
          className="min-h-11 px-3 rounded-lg bg-surface-1 border border-border-strong text-ink-primary text-xs font-semibold flex-1 cursor-pointer"
        >
          Tìm món
        </button>
        <button
          type="button"
          disabled={cart.length === 0 || submitting}
          onClick={() => void handleSubmitOrder()}
          className="btn btn-primary min-h-11 px-3 text-xs flex-1 font-mono-num"
        >
          Gửi đơn ({cart.reduce((s, i) => s + Number(i.soLuong || 1), 0)})
        </button>
        <button
          type="button"
          disabled={cart.length === 0 || submitting}
          onClick={() => void handleStartVietQrOrder()}
          className="min-h-11 px-3 rounded-lg bg-surface-1 border border-border-strong text-ink-primary text-xs font-semibold flex-1 cursor-pointer disabled:opacity-40"
        >
          VietQR
        </button>
      </div>
      </PosErrorBoundary>
    </div>
  )
}
