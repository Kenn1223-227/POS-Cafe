import { useState, useEffect, useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { platformAuth, platformService } from '../services/platformService'
import { useAuthStore } from '../store/authStore'
import { formatVND, formatDateTime, formatNumber } from '../utils/format'

const FLAG_LIST = [
  { key: 'inventory_bom', label: 'Kho BOM, Sub-Recipes & Ma trận BCG', defaultPlan: 'PRO' },
  { key: 'vietqr_webhook', label: 'VietQR Auto Webhook (SePay / PayOS)', defaultPlan: 'PRO' },
  { key: 'audit_logs', label: 'Nhật ký Kiểm toán Anti-Fraud & Telegram', defaultPlan: 'PRO' },
  { key: 'ai_menu_importer', label: 'AI Menu Importer (Ảnh / Zalo / CSV)', defaultPlan: 'STARTER' },
  { key: 'offline_pwa', label: 'Bán hàng ngoại tuyến (Offline-First PWA)', defaultPlan: 'STARTER' },
  { key: 'multi_branch', label: 'Quản trị Chuỗi đa chi nhánh', defaultPlan: 'CHAIN' },
  { key: 'qr_order', label: 'QR Order tại bàn cho khách', defaultPlan: 'PRO' },
  { key: 'crm_tiers', label: 'CRM Loyalty & Hạng thành viên', defaultPlan: 'PRO' },
  { key: 'aggregator_hub', label: 'Đồng bộ App Giao đồ ăn (Grab/ShopeeFood)', defaultPlan: 'PRO' },
  { key: 'horizontal_fnb', label: 'Mở rộng F&B (Phiên bàn / Combo / Trạm bếp)', defaultPlan: 'PRO' },
  { key: 'ai_forecast_upsell', label: 'Dự báo nguyên liệu & Gợi ý Upsell AI', defaultPlan: 'PRO' },
  { key: 'einvoice', label: 'Hóa đơn điện tử Máy tính tiền (MTT)', defaultPlan: 'PRO' },
  { key: 'receipt_watermark', label: 'Watermark + QR dùng thử chân bill K80 (PLG)', defaultPlan: 'FREE' },
]

const FORBIDDEN_PLATFORM_PASSWORDS = new Set([
  'superadmin@2026',
  'admin123',
  'superadmin123',
  'password123',
  '12345678',
])

const HEALTH_BADGE = {
  GREEN: 'bg-status-success-bg text-status-success border-status-success/40',
  YELLOW: 'bg-status-warning-bg text-status-warning border-status-warning/40',
  RED: 'bg-status-danger-bg text-status-danger border-status-danger/40',
}

const HEALTH_DOT = {
  GREEN: '●',
  YELLOW: '◐',
  RED: '○',
}

const STATUS_BADGE = {
  ACTIVE: 'bg-status-success-bg text-status-success',
  TRIAL: 'bg-status-warning-bg text-status-warning',
  GRACE_PERIOD: 'bg-accent-soft text-accent-soft-text',
  EXPIRED: 'bg-status-danger-bg text-status-danger',
  SUSPENDED: 'bg-surface-3 text-ink-secondary',
}

const STATUS_LABEL = {
  ACTIVE: 'Chính thức',
  TRIAL: 'Dùng thử',
  GRACE_PERIOD: 'Ân hạn 5 ngày',
  EXPIRED: 'Hết hạn',
  SUSPENDED: 'Tạm khóa',
}

export default function SuperAdminPage({ mode = 'console' }) {
  const navigate = useNavigate()
  const { setAuth } = useAuthStore()

  const [admin, setAdmin] = useState(() => platformAuth.getAdmin())
  const [loginForm, setLoginForm] = useState({ username: 'superadmin', password: '' })
  const [loggingIn, setLoggingIn] = useState(false)

  const [tab, setTab] = useState('tenants')
  const [overview, setOverview] = useState(null)
  const [tenants, setTenants] = useState([])
  const [billingOrders, setBillingOrders] = useState([])
  const [expansionRequests, setExpansionRequests] = useState([])
  const [loading, setLoading] = useState(false)

  const PAGE_LIMIT = 20
  const [tenantPage, setTenantPage] = useState(1)
  const [tenantTotal, setTenantTotal] = useState(0)
  const [tenantTotalPages, setTenantTotalPages] = useState(1)
  const [billingPage, setBillingPage] = useState(1)
  const [billingTotal, setBillingTotal] = useState(0)
  const [billingTotalPages, setBillingTotalPages] = useState(1)

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('ALL')
  const [healthFilter, setHealthFilter] = useState('ALL')

  // Modal Link VietQR gia hạn ưu đãi 12 tháng (-20%) từ Churn Radar
  const [renewalOffer, setRenewalOffer] = useState(null)
  const [creatingRenewalId, setCreatingRenewalId] = useState('')

  // Modal chỉnh sửa Quyền & Feature Flags cho Tenant
  const [editingTenant, setEditingTenant] = useState(null)
  const [editForm, setEditForm] = useState({
    goiCuoc: 'PRO',
    trangThai: 'ACTIVE',
    extendDays: 0,
    branchCount: 3,
    lyDo: '',
    featureFlags: {},
  })
  const [savingEdit, setSavingEdit] = useState(false)

  // Modal đối soát & duyệt đơn nâng cấp thủ công
  const [approvingOrder, setApprovingOrder] = useState(null)
  const [bankTxRef, setBankTxRef] = useState('')
  const [approveNote, setApproveNote] = useState('')
  const [approving, setApproving] = useState(false)

  // Modal đổi mật khẩu Super Admin
  const [showPwdModal, setShowPwdModal] = useState(false)
  const [pwdForm, setPwdForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' })
  const [savingPwd, setSavingPwd] = useState(false)

  const loadConsoleData = useCallback(async () => {
    if (!platformAuth.getAdmin()) return
    setLoading(true)
    try {
      const tenantParams = { page: tenantPage, limit: PAGE_LIMIT }
      const trimmedSearch = search.trim()
      if (trimmedSearch) tenantParams.q = trimmedSearch
      if (statusFilter && statusFilter !== 'ALL') tenantParams.status = statusFilter

      const [meRes, ovRes, tnRes, billRes, expRes] = await Promise.all([
        platformService.me(),
        platformService.getOverview(),
        platformService.getTenants(tenantParams),
        platformService.getBillingOrders({ page: billingPage, limit: PAGE_LIMIT }),
        platformService.getExpansionRequests().catch(() => []),
      ])
      if (meRes?.admin) {
        setAdmin(meRes.admin)
      }
      setOverview(ovRes)
      const unwrapPage = (res) => {
        const items = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : [])
        const total = Number(res?.total ?? items.length)
        const limit = Number(res?.limit ?? PAGE_LIMIT) || PAGE_LIMIT
        const totalPages = Math.max(1, Number(res?.totalPages ?? Math.ceil(total / limit)))
        return { items, total, totalPages }
      }
      const tnPageData = unwrapPage(tnRes)
      const billPageData = unwrapPage(billRes)
      setTenants(tnPageData.items)
      setTenantTotal(tnPageData.total)
      setTenantTotalPages(tnPageData.totalPages)
      setBillingOrders(billPageData.items)
      setBillingTotal(billPageData.total)
      setBillingTotalPages(billPageData.totalPages)
      setExpansionRequests(Array.isArray(expRes) ? expRes : [])
    } catch {
      if (!platformAuth.getAdmin()) {
        setAdmin(null)
      }
    } finally {
      setLoading(false)
    }
  }, [tenantPage, billingPage, search, statusFilter])

  useEffect(() => {
    const onPlatformExpired = () => {
      platformAuth.clearSession()
      setAdmin(null)
      setOverview(null)
      setTenants([])
      setBillingOrders([])
    }
    window.addEventListener('platform:auth-expired', onPlatformExpired)
    return () => window.removeEventListener('platform:auth-expired', onPlatformExpired)
  }, [])

  useEffect(() => {
    if (!admin) return undefined
    const t = setTimeout(() => {
      void loadConsoleData()
    }, 0)
    return () => clearTimeout(t)
  }, [admin?.username, loadConsoleData]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleLogin = async (e) => {
    e.preventDefault()
    setLoggingIn(true)
    try {
      const res = await platformService.login(loginForm.username.trim(), loginForm.password)
      platformAuth.setSession(res.token || null, res.admin)
      setAdmin(res.admin)
      setLoginForm((prev) => ({ ...prev, password: '' }))
      toast.success(res.message)
      if (mode === 'login') {
        navigate('/super-admin', { replace: true })
      }
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      setLoggingIn(false)
    }
  }

  const handleLogout = () => {
    void platformService.logout().catch(() => {})
    platformAuth.clearSession()
    setAdmin(null)
    setOverview(null)
    setTenants([])
    setBillingOrders([])
    toast.success('Đã đăng xuất khỏi Platform Super Admin!')
    navigate('/super-admin/login', { replace: true })
  }

  const openEditTenant = (t) => {
    const rawMaxBranches = Number(t.featureFlags?.maxBranches)
    const isUnlimited = rawMaxBranches === -1
    const existingMaxBranches = Number(t.featureFlags?.maxBranches || t.branchCount || 3)
    setEditingTenant(t)
    setEditForm({
      goiCuoc: t.goiCuoc || 'PRO',
      trangThai: t.trangThaiGoc || t.trangThai || 'TRIAL',
      extendDays: 0,
      branchCount: Math.max(3, Number.isFinite(existingMaxBranches) && existingMaxBranches > 0 ? existingMaxBranches : 3),
      unlimitedBranches: isUnlimited,
      branchCountEdited: false,
      lyDo: '',
      featureFlags: { ...(t.featureFlags || {}) },
    })
  }

  const handlePlanChangeInModal = (nextPlan) => {
    const planDefaults = overview?.plans?.[nextPlan]
    const minBranches = Number(planDefaults?.minBranches || 3)
    setEditForm((prev) => {
      const nextFlags = planDefaults
        ? {
            maxOrdersPerMonth: planDefaults.maxOrdersPerMonth,
            maxBranches: planDefaults.maxBranches,
            maxDevices: planDefaults.maxDevices ?? -1,
            reportHistoryDays: planDefaults.reportHistoryDays ?? -1,
          }
        : { ...prev.featureFlags }
      if (planDefaults) {
        for (const f of FLAG_LIST) {
          nextFlags[f.key] = Boolean(planDefaults[f.key])
        }
      }
      return {
        ...prev,
        goiCuoc: nextPlan,
        branchCount:
          nextPlan === 'CHAIN' || nextPlan === 'ENTERPRISE'
            ? Math.max(minBranches, Number(prev.branchCount) || minBranches)
            : prev.branchCount,
        unlimitedBranches: planDefaults?.maxBranches === -1 && !prev.branchCountEdited,
        featureFlags: nextFlags,
      }
    })
  }

  const handleSaveEntitlements = async (e) => {
    e.preventDefault()
    if (!editingTenant) return
    const isChain = editForm.goiCuoc === 'CHAIN' || editForm.goiCuoc === 'ENTERPRISE'
    const preserveUnlimited = Boolean(editForm.unlimitedBranches && !editForm.branchCountEdited)
    const parsedBranchCount = Number(editForm.branchCount)
    if (isChain && !preserveUnlimited && (!Number.isInteger(parsedBranchCount) || parsedBranchCount < 3)) {
      return toast.error(`Gói ${editForm.goiCuoc} yêu cầu tối thiểu 3 chi nhánh!`)
    }
    setSavingEdit(true)
    try {
      const res = await platformService.updateTenantEntitlements(editingTenant.tenantId, {
        goiCuoc: editForm.goiCuoc,
        trangThai: editForm.trangThai,
        extendDays: Number(editForm.extendDays) || 0,
        ...(isChain && !preserveUnlimited ? { branchCount: parsedBranchCount } : {}),
        lyDo: editForm.lyDo,
        featureFlags: editForm.featureFlags,
      })
      toast.success(res.message)
      setEditingTenant(null)
      await loadConsoleData()
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      setSavingEdit(false)
    }
  }

  const handleApproveBilling = async (e) => {
    e.preventDefault()
    if (!approvingOrder) return
    setApproving(true)
    try {
      const res = await platformService.manualApproveBilling({
        maDonThanhToan: approvingOrder.maDonThanhToan,
        bankTxRef: bankTxRef.trim(),
        ghiChu: approveNote.trim(),
      })
      toast.success(res.message)
      setApprovingOrder(null)
      setBankTxRef('')
      setApproveNote('')
      await loadConsoleData()
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      setApproving(false)
    }
  }

  const handleImpersonate = async (t) => {
    try {
      const res = await platformService.impersonateTenant(
        t.tenantId,
        `Hỗ trợ kỹ thuật trực tiếp cho ${t.tenQuan}`
      )
      setAuth(res.token, res.user, res.offlineSyncProof || null)
      toast.success(res.message, { duration: 5000 })
      navigate('/admin/dashboard')
    } catch {
      // Interceptor đã báo lỗi
    }
  }

  const handleCreateRenewalLink = async (t, targetPlan = null) => {
    setCreatingRenewalId(t.tenantId)
    try {
      const res = await platformService.createRenewalLink(t.tenantId, {
        ...(targetPlan ? { goiCuoc: targetPlan } : {}),
        soThang: 12,
      })
      setRenewalOffer(res.offer)
      toast.success(res.message)
      await loadConsoleData()
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      setCreatingRenewalId('')
    }
  }

  const handleChangePassword = async (e) => {
    e.preventDefault()
    const nextPwd = String(pwdForm.newPassword || '')
    if (FORBIDDEN_PLATFORM_PASSWORDS.has(nextPwd.trim().toLowerCase())) {
      return toast.error('Không được sử dụng mật khẩu mặc định bị cấm (SuperAdmin@2026)!')
    }
    if (nextPwd.length < 12 || nextPwd.length > 128) {
      return toast.error('Mật khẩu mới phải dài từ 12 đến 128 ký tự!')
    }
    if (!/[A-Z]/.test(nextPwd) || !/[a-z]/.test(nextPwd) || !/\d/.test(nextPwd) || !/[^A-Za-z0-9]/.test(nextPwd)) {
      return toast.error('Mật khẩu mới phải gồm chữ hoa, chữ thường, chữ số và ký tự đặc biệt!')
    }
    if (nextPwd === pwdForm.currentPassword) {
      return toast.error('Mật khẩu mới phải khác mật khẩu hiện tại!')
    }
    if (nextPwd !== pwdForm.confirmPassword) {
      return toast.error('Xác nhận mật khẩu mới chưa khớp!')
    }
    setSavingPwd(true)
    try {
      const res = await platformService.changePassword({
        currentPassword: pwdForm.currentPassword,
        newPassword: nextPwd,
      })
      if (res?.token) {
        platformAuth.setSession(res.token, platformAuth.getAdmin() || admin)
      }
      toast.success(res.message)
      setShowPwdModal(false)
      setPwdForm({ currentPassword: '', newPassword: '', confirmPassword: '' })
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      setSavingPwd(false)
    }
  }

  // ==================== MÀN HÌNH ĐĂNG NHẬP PLATFORM ADMIN ====================
  if (!admin) {
    return (
      <div data-theme="dark" className="min-h-screen bg-surface-1 text-ink-primary flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-surface-2 border border-border-subtle rounded-lg p-6 shadow-md space-y-5">
          <div className="space-y-1.5 text-center">
            <span className="inline-block px-3 py-1 rounded-full bg-surface-3 border border-border-strong text-ink-secondary font-mono text-[11px] font-semibold tracking-wider uppercase">
              Platform Operations Console
            </span>
            <h1 className="font-display text-2xl font-bold text-ink-primary inline-flex items-center justify-center gap-2 w-full">
              <svg className="w-5 h-5 text-accent shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
              </svg>
              Platform Super Admin
            </h1>
            <p className="text-xs text-ink-secondary">
              Cổng quản trị nền tảng SaaS độc lập — tách biệt hoàn toàn khỏi tài khoản bán hàng của mọi quán (kể cả Tenant <code className="font-mono text-accent">DEFAULT</code>).
            </p>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-ink-primary mb-1.5">Tên đăng nhập Platform</label>
              <input
                type="text"
                required
                value={loginForm.username}
                onChange={(e) => setLoginForm({ ...loginForm, username: e.target.value })}
                className="input bg-surface-1 border border-border-strong text-ink-primary placeholder:text-ink-muted text-sm"
                placeholder="superadmin"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-ink-primary mb-1.5">Mật khẩu</label>
              <input
                type="password"
                required
                value={loginForm.password}
                onChange={(e) => setLoginForm({ ...loginForm, password: e.target.value })}
                className="input bg-surface-1 border border-border-strong text-ink-primary placeholder:text-ink-muted text-sm"
                placeholder="••••••••"
              />
            </div>
            <button
              type="submit"
              disabled={loggingIn}
              className="btn btn-primary w-full min-h-[44px] text-sm gap-2"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              {loggingIn ? 'Đang xác thực...' : 'Đăng nhập Cổng Quản Trị Nền Tảng'}
            </button>
          </form>

          <div className="pt-3 border-t border-border-subtle flex items-center justify-between text-xs text-ink-secondary">
            <Link to="/login" className="hover:text-ink-primary transition">
              ← Đăng nhập quán POS
            </Link>
            <span>Bảng riêng: Platform_Admins</span>
          </div>
        </div>
      </div>
    )
  }

  // ==================== BẢNG ĐIỀU KHIỂN PLATFORM SUPER ADMIN ====================
  const kpi = overview?.kpi || {}
  const healthSummary = overview?.healthSummary || { GREEN: 0, YELLOW: 0, RED: 0, UPSELL: 0 }
  const pendingCount = Number(
    overview?.kpi?.pendingBillingOrders ?? billingOrders.filter((o) => o.trangThai === 'PENDING').length
  )
  const filteredTenants = tenants.filter((t) => {
    const q = search.trim().toLowerCase()
    const matchText =
      !q ||
      t.tenQuan.toLowerCase().includes(q) ||
      t.tenantId.toLowerCase().includes(q) ||
      (t.slug || '').toLowerCase().includes(q) ||
      (t.health?.ownerContact || '').toLowerCase().includes(q)
    const matchStatus = statusFilter === 'ALL' || t.trangThai === statusFilter
    const matchHealth =
      healthFilter === 'ALL'
        ? true
        : healthFilter === 'UPSELL'
        ? Boolean(t.health?.upsellOpportunity)
        : t.health?.healthColor === healthFilter
    return matchText && matchStatus && matchHealth
  })

  return (
    <div className="min-h-screen bg-surface-1 text-ink-primary max-w-full overflow-x-hidden">
      {/* Topbar tách biệt hoàn toàn với POS */}
      <header className="bg-surface-2 border-b border-border-subtle text-ink-primary px-4 sm:px-5 py-3 shadow-sm sticky top-0 z-20 max-w-full overflow-x-hidden">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-10 h-10 rounded-lg bg-accent text-accent-text flex items-center justify-center shrink-0 shadow-tactile">
              <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
              </svg>
            </span>
            <div className="min-w-0">
              <h1 className="font-display text-lg font-bold tracking-tight text-ink-primary truncate">
                Platform Super Admin Console
              </h1>
              <p className="text-[11px] text-ink-secondary truncate">
                Operator: <b className="text-accent">{admin.fullName || admin.username}</b> (@{admin.username}) • Độc lập hoàn toàn với Tenant POS
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => void loadConsoleData()}
              disabled={loading}
              className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-subtle text-ink-primary font-semibold whitespace-nowrap cursor-pointer transition"
            >
              <svg className="w-4 h-4 shrink-0 text-ink-secondary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            <button
              type="button"
              aria-label="🔑 Đổi mật khẩu"
              onClick={() => setShowPwdModal(true)}
              className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-subtle text-ink-primary font-semibold whitespace-nowrap cursor-pointer transition"
            >
              <svg className="w-4 h-4 shrink-0 text-ink-secondary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4" />
                <path d="m21 2-9.6 9.6" />
                <circle cx="7.5" cy="15.5" r="5.5" />
              </svg>
              Đổi mật khẩu
            </button>
            <Link
              to="/login"
              className="min-h-[44px] inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-subtle text-ink-primary font-semibold whitespace-nowrap transition"
            >
              <svg className="w-4 h-4 shrink-0 text-ink-secondary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M17 8h1a4 4 0 1 1 0 8h-1" />
                <path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" />
              </svg>
              Về trang đăng nhập POS
            </Link>
            <button
              type="button"
              onClick={handleLogout}
              className="min-h-[44px] inline-flex items-center px-3 py-2 rounded-lg bg-status-danger-bg hover:bg-status-danger/20 border border-status-danger/40 text-status-danger font-semibold whitespace-nowrap cursor-pointer transition"
            >
              Đăng xuất
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-4 sm:p-5 space-y-5">
        {/* KPI Cards */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="bg-surface-2 p-4 rounded-lg border border-border-subtle shadow-sm">
            <p className="text-[11px] font-bold text-ink-secondary uppercase tracking-wider">Tổng số quán</p>
            <p className="font-mono-num text-2xl font-bold text-ink-primary mt-1">{formatNumber(kpi.totalTenants || 0)}</p>
            <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
              Trả phí: <b className="text-ink-primary">{kpi.activePaid || 0}</b> • FREE:{' '}
              <b className="text-ink-primary">{kpi.activeFree || 0}</b> • Thử: <b className="text-accent">{kpi.activeTrial || 0}</b>
            </p>
          </div>

          <div className="bg-surface-2 p-4 rounded-lg border border-border-subtle shadow-sm">
            <p className="text-[11px] font-bold text-ink-secondary uppercase tracking-wider">MRR Ước tính</p>
            <p className="font-mono-num text-2xl font-bold text-ink-primary mt-1">{formatVND(kpi.mrrEstimate || 0)}</p>
            <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
              Tổng thu gói: <b className="text-ink-primary">{formatVND(kpi.totalBillingRevenue || 0)}</b>
            </p>
          </div>

          <div className="bg-surface-2 p-4 rounded-lg border border-border-subtle shadow-sm">
            <p className="text-[11px] font-bold text-ink-secondary uppercase tracking-wider">Đơn nâng cấp chờ duyệt</p>
            <p className="font-mono-num text-2xl font-bold text-accent mt-1">{formatNumber(kpi.pendingBillingCount || 0)}</p>
            <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
              Giá trị: <b className="text-ink-primary">{formatVND(kpi.pendingBillingAmount || 0)}</b>
            </p>
          </div>

          <div className="bg-surface-2 p-4 rounded-lg border border-border-subtle shadow-sm">
            <p className="text-[11px] font-bold text-ink-secondary uppercase tracking-wider">Đơn POS 7 ngày qua</p>
            <p className="font-mono-num text-2xl font-bold text-ink-primary mt-1">{formatNumber(kpi.totalOrders7d || 0)}</p>
            <p className="text-[11px] text-ink-secondary mt-0.5">Trên toàn bộ hệ thống</p>
          </div>

          <div className="bg-surface-2 p-4 rounded-lg border border-border-subtle shadow-sm">
            <p className="text-[11px] font-bold text-ink-secondary uppercase tracking-wider">Ân hạn / Hết hạn</p>
            <p
              className={`font-mono-num text-2xl font-bold mt-1 ${
                (kpi.gracePeriod || 0) + (kpi.expiredOrSuspended || 0) > 0 ? 'text-status-danger' : 'text-ink-primary'
              }`}
            >
              {(kpi.gracePeriod || 0) + (kpi.expiredOrSuspended || 0)}
            </p>
            <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
              Ân hạn: <b className="text-ink-primary">{kpi.gracePeriod || 0}</b> • Khóa/Hết:{' '}
              <b className="text-ink-primary">{kpi.expiredOrSuspended || 0}</b>
            </p>
          </div>
        </div>

        {/* ==================== HEALTH METRICS & CHURN RADAR 3 MÀU (PHÂN HỆ 9) ==================== */}
        <div className="bg-surface-2 border border-border-subtle rounded-lg p-4 shadow-sm space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-bold text-ink-primary">
                Health Metrics &amp; Churn Radar 3 Màu (Đơn 3N vs TB 14N • Offline FAILED • Last Login • Hạn gói)
              </h2>
              <p className="text-[11px] text-ink-secondary">
                Viral PLG Referrals từ QR hóa đơn:{' '}
                <b className="font-mono-num text-accent">{kpi.viralReferralCount || 0} quán</b> • Bấm vào từng thẻ để lọc nhanh danh sách quán bên dưới
              </p>
            </div>
            {healthFilter !== 'ALL' && (
              <button
                type="button"
                onClick={() => setHealthFilter('ALL')}
                className="min-h-[36px] px-2.5 py-1 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary text-xs font-semibold cursor-pointer"
              >
                Bỏ lọc Radar
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
            <button
              type="button"
              onClick={() => {
                setTab('tenants')
                setHealthFilter((cur) => (cur === 'GREEN' ? 'ALL' : 'GREEN'))
              }}
              className={`p-3.5 rounded-lg border border-l-4 border-l-status-success text-left transition cursor-pointer ${
                healthFilter === 'GREEN'
                  ? 'border-status-success bg-surface-1 shadow-sm'
                  : 'border-border-subtle bg-surface-2 hover:bg-surface-3'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-bold text-ink-primary">
                  <span className="w-2 h-2 rounded-full bg-status-success" aria-hidden="true" />
                  Khỏe mạnh
                </span>
                <span className="font-mono-num text-xl font-bold text-status-success">{healthSummary.GREEN || 0}</span>
              </div>
              <p className="text-[11px] text-ink-secondary mt-1">
                Có đơn đều, không kẹt Offline Queue.
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setTab('tenants')
                setHealthFilter((cur) => (cur === 'UPSELL' ? 'ALL' : 'UPSELL'))
              }}
              className={`p-3.5 rounded-lg border border-l-4 border-l-accent text-left transition cursor-pointer ${
                healthFilter === 'UPSELL'
                  ? 'border-accent bg-surface-1 shadow-sm'
                  : 'border-border-subtle bg-surface-2 hover:bg-surface-3'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-bold text-ink-primary">
                  <span className="w-2 h-2 rounded-full bg-accent" aria-hidden="true" />
                  Cơ hội Upsell
                </span>
                <span className="font-mono-num text-xl font-bold text-accent">{healthSummary.UPSELL || 0}</span>
              </div>
              <p className="text-[11px] text-ink-secondary mt-1">
                Quán FREE/STARTER chạm ≥80% quota hoặc bán khỏe → Gọi nâng PRO!
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setTab('tenants')
                setHealthFilter((cur) => (cur === 'YELLOW' ? 'ALL' : 'YELLOW'))
              }}
              className={`p-3.5 rounded-lg border border-l-4 border-l-status-warning text-left transition cursor-pointer ${
                healthFilter === 'YELLOW'
                  ? 'border-status-warning bg-surface-1 shadow-sm'
                  : 'border-border-subtle bg-surface-2 hover:bg-surface-3'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-bold text-ink-primary">
                  <span className="w-2 h-2 rounded-full bg-status-warning" aria-hidden="true" />
                  Cảnh báo sớm
                </span>
                <span className="font-mono-num text-xl font-bold text-status-warning">{healthSummary.YELLOW || 0}</span>
              </div>
              <p className="text-[11px] text-ink-secondary mt-1">
                3 ngày chưa có đơn, giảm &gt;50% đơn tuần hoặc kẹt Offline FAILED → Gọi CS!
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setTab('tenants')
                setHealthFilter((cur) => (cur === 'RED' ? 'ALL' : 'RED'))
              }}
              className={`p-3.5 rounded-lg border border-l-4 border-l-status-danger text-left transition cursor-pointer ${
                healthFilter === 'RED'
                  ? 'border-status-danger bg-surface-1 shadow-sm'
                  : 'border-border-subtle bg-surface-2 hover:bg-surface-3'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-bold text-ink-primary">
                  <span className="w-2 h-2 rounded-full bg-status-danger" aria-hidden="true" />
                  Sắp hết hạn / Ân hạn
                </span>
                <span className="font-mono-num text-xl font-bold text-status-danger">{healthSummary.RED || 0}</span>
              </div>
              <p className="text-[11px] text-ink-secondary mt-1">
                Còn ≤5 ngày hoặc đang ân hạn → Gửi link VietQR ưu đãi 12T (-20%)!
              </p>
            </button>
          </div>

          {/* Hành động nhanh cho danh sách Churn Risk (Đỏ & Vàng) */}
          {overview?.churnRiskTenants?.length > 0 && (
            <div className="pt-2 border-t border-border-subtle space-y-2">
              <p className="text-xs font-bold text-ink-primary">
                Danh sách ưu tiên xử lý ngay ({overview.churnRiskTenants.length} quán Đỏ / Vàng):
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                {overview.churnRiskTenants.slice(0, 9).map((c) => (
                  <div
                    key={c.tenantId}
                    className={`rounded-lg p-3 text-xs border border-border-subtle border-l-4 bg-surface-1 flex flex-col justify-between gap-2 ${
                      c.healthColor === 'RED' ? 'border-l-status-danger' : 'border-l-status-warning'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-bold text-ink-primary truncate inline-flex items-center gap-1.5">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              c.healthColor === 'RED' ? 'bg-status-danger' : 'bg-status-warning'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="truncate">{c.tenQuan}</span>
                        </p>
                        <span className="font-mono-num text-[10px] font-bold px-1.5 py-0.5 rounded bg-surface-2 border border-border-subtle text-ink-primary shrink-0">
                          {c.healthScore}/100
                        </span>
                      </div>
                      <p className="text-[11px] text-ink-secondary font-mono-num">
                        <b className="text-ink-primary">{c.goiCuoc}</b> • {STATUS_LABEL[c.trangThai] || c.trangThai}
                        {c.soNgayConLai !== null ? ` (còn ${c.soNgayConLai}n)` : ''}
                        {c.ownerContact ? ` • ${c.ownerContact}` : ''}
                      </p>
                      <p className="text-[11px] text-ink-secondary">
                        {(c.healthReasons || []).slice(0, 2).join(' • ')}
                      </p>
                      <p className="text-[10px] font-semibold text-accent">→ {c.recommendedAction}</p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={creatingRenewalId === c.tenantId}
                        onClick={() => void handleCreateRenewalLink(c)}
                        className="flex-1 min-h-[36px] px-2.5 py-1.5 rounded-lg bg-surface-1 hover:bg-accent-soft border border-accent/40 text-accent font-semibold text-[11px] cursor-pointer transition"
                      >
                        {creatingRenewalId === c.tenantId ? 'Đang tạo...' : 'VietQR 12T (-20%)'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleImpersonate(c)}
                        className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer transition"
                      >
                        Hỗ trợ
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex flex-wrap bg-surface-2 border border-border-subtle rounded-lg p-1 gap-1 text-xs">
            <button
              type="button"
              onClick={() => setTab('tenants')}
              className={`min-h-[36px] px-4 py-2 rounded-lg font-bold cursor-pointer transition ${
                tab === 'tenants' ? 'bg-ink-primary text-surface-1' : 'text-ink-secondary hover:bg-surface-3'
              }`}
            >
              Danh Sách Quán &amp; Feature Flags ({tenantTotal})
            </button>
            <button
              type="button"
              onClick={() => setTab('billing')}
              className={`min-h-[36px] px-4 py-2 rounded-lg font-bold cursor-pointer flex items-center gap-1.5 transition ${
                tab === 'billing' ? 'bg-ink-primary text-surface-1' : 'text-ink-secondary hover:bg-surface-3'
              }`}
            >
              Duyệt Đơn Thanh Toán Gói
              {pendingCount > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-accent text-accent-text font-mono-num text-[10px]">
                  {pendingCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setTab('expansion')}
              className={`min-h-[36px] px-4 py-2 rounded-lg font-bold cursor-pointer flex items-center gap-1.5 transition ${
                tab === 'expansion' ? 'bg-ink-primary text-surface-1' : 'text-ink-secondary hover:bg-surface-3'
              }`}
            >
              Phần Cứng / Zalo ZNS / Fintech
              {expansionRequests.length > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-accent text-accent-text font-mono-num text-[10px]">
                  {expansionRequests.length}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* TAB 1: TENANTS & FEATURE FLAGS */}
        {tab === 'tenants' && (
          <div className="bg-surface-2 rounded-lg border border-border-subtle shadow-sm p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <input
                type="text"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value)
                  setTenantPage(1)
                }}
                placeholder="Tìm theo tên quán, TenantId, slug..."
                className="input w-full sm:w-80 min-h-[44px] text-xs"
              />
              <div className="flex flex-wrap gap-1.5 text-xs">
                {['ALL', 'ACTIVE', 'TRIAL', 'GRACE_PERIOD', 'EXPIRED', 'SUSPENDED'].map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => {
                      setStatusFilter(st)
                      setTenantPage(1)
                    }}
                    className={`min-h-[36px] px-3 py-1.5 rounded-lg font-semibold cursor-pointer transition ${
                      statusFilter === st
                        ? 'bg-ink-primary text-surface-1'
                        : 'bg-surface-1 border border-border-subtle text-ink-secondary hover:bg-surface-3'
                    }`}
                  >
                    {st === 'ALL' ? 'Tất cả' : STATUS_LABEL[st]}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 uppercase">
                  <tr>
                    <th className="p-2.5">Quán / TenantId</th>
                    <th className="p-2.5">Health Radar</th>
                    <th className="p-2.5">Trạng thái</th>
                    <th className="p-2.5">Gói &amp; Quota tháng</th>
                    <th className="p-2.5">Feature Flags đang bật</th>
                    <th className="p-2.5 text-right">Đơn 3N / 7N / Tổng</th>
                    <th className="p-2.5 text-right">Doanh thu</th>
                    <th className="p-2.5">Đăng nhập / Bán cuối</th>
                    <th className="p-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredTenants.map((t) => {
                    const flags = t.featureFlags || {}
                    const h = t.health || {}
                    const enabledCount = FLAG_LIST.filter((f) => flags[f.key]).length
                    const limit = Number(flags.maxOrdersPerMonth || -1)
                    return (
                      <tr key={t.tenantId} className="hover:bg-slate-50">
                        <td className="p-2.5">
                          <p className="font-extrabold text-slate-900">{t.tenQuan}</p>
                          <p className="font-mono text-[10px] text-slate-500">
                            {t.tenantId} • {t.soMon} món • {t.soNV} NV
                          </p>
                          {h.ownerContact && (
                            <p className="text-[10px] text-ink-secondary font-semibold font-mono-num">{h.ownerContact}</p>
                          )}
                          {h.referredBy && (
                            <p className="text-[10px] text-accent font-semibold">Ref: {h.referredBy}</p>
                          )}
                        </td>
                        <td className="p-2.5">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-extrabold text-[10px] ${
                              HEALTH_BADGE[h.healthColor] || 'bg-slate-100 text-slate-700'
                            }`}
                            title={(h.healthReasons || []).join(' | ')}
                          >
                            {HEALTH_DOT[h.healthColor] || '🟢'} {h.healthScore ?? 90}/100
                          </span>
                          <p className="text-[10px] text-slate-600 mt-0.5 max-w-[170px] truncate" title={h.recommendedAction}>
                            {h.healthLabel || 'Khỏe mạnh'}
                          </p>
                          {h.upsellOpportunity && (
                            <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-accent-soft text-accent-soft-text text-[9px] font-bold">
                              UPSELL → {h.upsellTargetPlan}
                            </span>
                          )}
                          {Number(h.offlineFailedCount || 0) > 0 && (
                            <p className="text-[10px] text-red-600 font-bold mt-0.5">
                              ⚠️ Offline FAILED: {h.offlineFailedCount}
                            </p>
                          )}
                        </td>
                        <td className="p-2.5">
                          <span
                            className={`px-2 py-0.5 rounded-full font-extrabold text-[10px] ${
                              STATUS_BADGE[t.trangThai] || 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {t.isFreeForever ? 'FREE Vĩnh viễn' : STATUS_LABEL[t.trangThai] || t.trangThai}
                          </span>
                          {t.soNgayConLai !== null && t.tenantId !== 'DEFAULT' && (
                            <p className="text-[10px] text-slate-500 mt-0.5">
                              Còn {t.soNgayConLai} ngày
                            </p>
                          )}
                        </td>
                        <td className="p-2.5">
                          <span className="px-2 py-0.5 rounded bg-accent-soft text-accent-soft-text font-mono text-[11px] font-bold">
                            {t.goiCuoc}
                          </span>
                          <p className="text-[10px] text-ink-muted mt-0.5 font-mono-num">
                            {limit > 0
                              ? `Tháng này: ${t.soDonThangNay}/${limit} (${h.quotaUsagePct || 0}%)`
                              : `Tháng này: ${t.soDonThangNay} đơn (∞)`}
                          </p>
                        </td>
                        <td className="p-2.5">
                          <div className="flex flex-wrap gap-1 max-w-xs">
                            {FLAG_LIST.slice(0, 6).map((f) => (
                              <span
                                key={f.key}
                                title={f.label}
                                className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                  flags[f.key]
                                    ? 'bg-status-success-bg text-status-success border border-status-success/40'
                                    : 'bg-surface-3 text-ink-muted line-through'
                                }`}
                              >
                                {f.key.replace('_importer', '').replace('_webhook', '')}
                              </span>
                            ))}
                          </div>
                          <p className="text-[10px] text-ink-muted mt-0.5 font-mono-num">
                            {enabledCount}/{FLAG_LIST.length} cờ bật{flags.receipt_watermark ? ' • Bill QR' : ''}
                          </p>
                        </td>
                        <td className="p-2.5 text-right font-mono-num">
                          <span className="font-bold text-status-success">{t.soDon3Ngay ?? 0}</span>
                          <span className="text-ink-muted"> / </span>
                          <span className="font-bold text-accent">{t.soDon7Ngay}</span>
                          <span className="text-ink-muted"> / {t.soDon}</span>
                          {h.dailyAvg14d > 0 && (
                            <p className="text-[10px] text-ink-muted">
                              TB 3N: {h.dailyAvg3d} vs 14N: {h.dailyAvg14d}
                            </p>
                          )}
                        </td>
                        <td className="p-2.5 text-right font-mono-num font-bold text-ink-primary">
                          {formatVND(t.tongDoanhThu)}
                        </td>
                        <td className="p-2.5 text-ink-secondary text-[10px] font-mono-num">
                          <p>ĐN: {h.lastLoginAt ? formatDateTime(h.lastLoginAt) : 'Chưa rõ'}</p>
                          <p>Bán: {t.lanBanCuoi ? formatDateTime(t.lanBanCuoi) : 'Chưa có đơn'}</p>
                        </td>
                        <td className="p-2.5 text-right">
                          <div className="flex justify-end flex-wrap gap-1">
                            {t.tenantId !== 'DEFAULT' && (
                              <button
                                type="button"
                                disabled={creatingRenewalId === t.tenantId}
                                onClick={() => void handleCreateRenewalLink(t, h.upsellTargetPlan || null)}
                                className="px-2 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer"
                                title="Tạo mã VietQR gia hạn / nâng cấp 12 tháng (-20%)"
                              >
                                QR -20%
                              </button>
                            )}
                            <button
                              type="button"
                              aria-label="⚙️ Gói"
                              onClick={() => openEditTenant(t)}
                              className="btn btn-primary px-2.5 py-1.5 text-xs"
                            >
                              Gói
                            </button>
                            <button
                              type="button"
                              aria-label="🕵️ 15p"
                              onClick={() => void handleImpersonate(t)}
                              className="px-2 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold cursor-pointer"
                              title="Mở phiên hỗ trợ kỹ thuật 15 phút (ghi Audit Log)"
                            >
                              15p
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                  {filteredTenants.length === 0 && (
                    <tr>
                      <td colSpan={9} className="p-6 text-center text-slate-400">
                        Không có quán nào khớp bộ lọc
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs text-slate-600">
              <span>
                Trang <strong>{tenantPage}</strong>/{tenantTotalPages} • Tổng {tenantTotal} quán
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={tenantPage <= 1 || loading}
                  onClick={() => setTenantPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-border-strong bg-surface-1 hover:bg-surface-3 text-ink-primary disabled:opacity-40 cursor-pointer"
                >
                  ← Trang trước
                </button>
                <button
                  type="button"
                  disabled={tenantPage >= tenantTotalPages || loading}
                  onClick={() => setTenantPage((p) => Math.min(tenantTotalPages, p + 1))}
                  className="px-3 py-1.5 rounded-lg border border-border-strong bg-surface-1 hover:bg-surface-3 text-ink-primary disabled:opacity-40 cursor-pointer"
                >
                  Trang sau →
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: BILLING APPROVAL QUEUE */}
        {tab === 'billing' && (
          <div className="bg-surface-2 rounded-lg border border-border-subtle shadow-sm p-5 space-y-4">
            <div>
              <h2 className="text-base font-extrabold text-slate-900">
                💳 Hàng Đợi Đối Soát & Duyệt Đơn Thanh Toán Gói Cước
              </h2>
              <p className="text-xs text-slate-500">
                Webhook VietQR (SePay/PayOS) sẽ tự kích hoạt nếu khách chuyển đúng cú pháp. Khi cần duyệt thủ công, Operator bắt buộc nhập Mã giao dịch sao kê ngân hàng (bankTxRef) để ghi vào Audit Log bất biến.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 uppercase">
                  <tr>
                    <th className="p-2.5">Mã đơn</th>
                    <th className="p-2.5">Quán</th>
                    <th className="p-2.5">Gói / Chu kỳ</th>
                    <th className="p-2.5 text-right">Số tiền</th>
                    <th className="p-2.5">Trạng thái</th>
                    <th className="p-2.5">Mã sao kê / Thời gian</th>
                    <th className="p-2.5 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {billingOrders.map((o) => (
                    <tr key={o.maDonThanhToan} className="hover:bg-slate-50">
                      <td className="p-2.5 font-mono font-bold text-slate-900">{o.maDonThanhToan}</td>
                      <td className="p-2.5">
                        <p className="font-bold text-slate-900">{o.tenQuan}</p>
                        <p className="font-mono text-[10px] text-slate-400">{o.tenantId}</p>
                      </td>
                      <td className="p-2.5 font-bold">
                        {o.goiCuoc} • {o.soThang} tháng
                      </td>
                      <td className="p-2.5 text-right font-mono-num font-bold text-ink-primary">
                        {formatVND(o.soTien)}
                      </td>
                      <td className="p-2.5">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            o.trangThai === 'PAID'
                              ? 'bg-status-success-bg text-status-success'
                              : 'bg-status-warning-bg text-status-warning'
                          }`}
                        >
                          {o.trangThai === 'PAID' ? 'ĐÃ KÍCH HOẠT' : 'CHỜ ĐỐI SOÁT'}
                        </span>
                      </td>
                      <td className="p-2.5 text-[11px] text-ink-secondary font-mono-num">
                        {o.maGiaoDichNgoai && (
                          <p className="font-mono font-bold text-ink-primary">{o.maGiaoDichNgoai}</p>
                        )}
                        <p>{formatDateTime(o.thoiGianThanhToan || o.thoiGianTao)}</p>
                      </td>
                      <td className="p-2.5 text-right">
                        {o.trangThai === 'PENDING' && (
                          <button
                            type="button"
                            onClick={() => {
                              setApprovingOrder(o)
                              setBankTxRef('')
                              setApproveNote('')
                            }}
                            className="btn btn-primary px-3 py-1.5 text-xs"
                          >
                            Đối soát & Duyệt
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {billingOrders.length === 0 && (
                    <tr>
                      <td colSpan={7} className="p-6 text-center text-slate-400">
                        Chưa có đơn nâng cấp gói cước nào
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 text-xs text-slate-600">
              <span>
                Trang <strong>{billingPage}</strong>/{billingTotalPages} • Tổng {billingTotal} đơn thanh toán
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={billingPage <= 1 || loading}
                  onClick={() => setBillingPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-border-strong bg-surface-1 hover:bg-surface-3 text-ink-primary disabled:opacity-40 cursor-pointer"
                >
                  ← Trang trước
                </button>
                <button
                  type="button"
                  disabled={billingPage >= billingTotalPages || loading}
                  onClick={() => setBillingPage((p) => Math.min(billingTotalPages, p + 1))}
                  className="px-3 py-1.5 rounded-lg border border-border-strong bg-surface-1 hover:bg-surface-3 text-ink-primary disabled:opacity-40 cursor-pointer"
                >
                  Trang sau →
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: YÊU CẦU MỞ RỘNG (HARDWARE BUNDLING / ZALO ZNS / FINTECH SOUNDBOX) */}
        {tab === 'expansion' && (
          <div className="bg-surface-2 rounded-lg border border-border-subtle shadow-sm p-5 space-y-4">
            <div>
              <h2 className="text-base font-extrabold text-slate-900">
                🧩 Yêu Cầu Combo Phần Cứng Cắm-Là-Chạy, Zalo ZNS Credits &amp; Soundbox SePay/PayOS
              </h2>
              <p className="text-xs text-slate-500">
                Danh sách chủ quán đăng ký doanh thu cộng thêm (Expansion Revenue) từ cổng Bản quyền &amp; Gói cước.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 uppercase">
                  <tr>
                    <th className="p-2.5">Quán</th>
                    <th className="p-2.5">Nhóm dịch vụ</th>
                    <th className="p-2.5">Gói quan tâm</th>
                    <th className="p-2.5">Liên hệ</th>
                    <th className="p-2.5">Thời gian</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {expansionRequests.map((r) => (
                    <tr key={r.id} className="hover:bg-slate-50">
                      <td className="p-2.5">
                        <p className="font-bold text-slate-900">{r.tenQuan}</p>
                        <p className="font-mono text-[10px] text-slate-400">{r.tenantId}</p>
                      </td>
                      <td className="p-2.5">
                        <span className="px-2 py-0.5 rounded bg-accent-soft text-accent-soft-text font-bold text-[10px]">
                          {r.loaiDichVu}
                        </span>
                      </td>
                      <td className="p-2.5 font-semibold text-ink-primary">{r.goiQuanTam}</td>
                      <td className="p-2.5 font-mono text-accent font-bold">{r.lienHe || '-'}</td>
                      <td className="p-2.5 text-slate-500">{formatDateTime(r.thoiGianTao)}</td>
                    </tr>
                  ))}
                  {expansionRequests.length === 0 && (
                    <tr>
                      <td colSpan={5} className="p-6 text-center text-slate-400">
                        Chưa có yêu cầu Combo Phần cứng / Zalo ZNS nào
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* ==================== MODAL CHỈNH QUYỀN & FEATURE FLAGS ==================== */}
      {editingTenant && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEntitlements}
            className="bg-surface-2 border border-border-subtle rounded-lg shadow-md w-full max-w-xl max-h-[90vh] overflow-y-auto p-6 space-y-4 text-ink-primary"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-display text-lg font-bold text-ink-primary">
                  Gói Cước &amp; Feature Flags — {editingTenant.tenQuan}
                </h3>
                <p className="text-xs text-slate-500 font-mono">{editingTenant.tenantId}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingTenant(null)}
                className="text-slate-400 hover:text-slate-700 font-bold text-lg cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Gói cước</label>
                <select
                  value={editForm.goiCuoc}
                  onChange={(e) => handlePlanChangeInModal(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold"
                >
                  <option value="FREE">FREE (0đ • 350 đơn/T)</option>
                  <option value="STARTER">STARTER (169k • Không giới hạn)</option>
                  <option value="PRO">PRO / GROWTH (349k)</option>
                  <option value="CHAIN">CHAIN (499k/CN • từ 3 CN)</option>
                  <option value="ENTERPRISE">ENTERPRISE (499k/CN • từ 3 CN)</option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Trạng thái quán</label>
                <select
                  value={editForm.trangThai}
                  disabled={editingTenant.tenantId === 'DEFAULT'}
                  onChange={(e) => setEditForm({ ...editForm, trangThai: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold disabled:bg-slate-100"
                >
                  <option value="TRIAL">TRIAL (Dùng thử)</option>
                  <option value="ACTIVE">ACTIVE (Chính thức)</option>
                  <option value="EXPIRED">EXPIRED (Hết hạn)</option>
                  <option value="SUSPENDED">SUSPENDED (Tạm khóa)</option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Cộng thêm ngày</label>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  value={editForm.extendDays}
                  onChange={(e) => setEditForm({ ...editForm, extendDays: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold"
                  placeholder="0"
                />
                <div className="flex gap-1 mt-1">
                  {[7, 14, 30, 90].map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setEditForm((prev) => ({ ...prev, extendDays: d }))}
                      className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-[10px] font-bold cursor-pointer"
                    >
                      +{d}n
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {(editForm.goiCuoc === 'CHAIN' || editForm.goiCuoc === 'ENTERPRISE') && (
              <div className="text-xs bg-surface-1 border border-border-strong rounded-lg p-3">
                <label htmlFor="chain-branch-count" className="block font-bold text-ink-primary mb-1">
                  Số chi nhánh gói {editForm.goiCuoc} (tối thiểu 3)
                </label>
                <input
                  id="chain-branch-count"
                  type="number"
                  min={3}
                  value={editForm.branchCount}
                  onChange={(e) => setEditForm({ ...editForm, branchCount: e.target.value, branchCountEdited: true })}
                  className="input w-full sm:w-40 font-mono-num font-bold"
                />
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-extrabold text-slate-800 uppercase">
                  Bật / Tắt Feature Flags độc lập (Override theo quán)
                </p>
                <span className="text-[11px] text-slate-500">
                  Hạn mức đơn/tháng:{' '}
                  <b>
                    {Number(editForm.featureFlags?.maxOrdersPerMonth || -1) > 0
                      ? editForm.featureFlags.maxOrdersPerMonth
                      : 'Không giới hạn'}
                  </b>
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {FLAG_LIST.map((f) => {
                  const checked = Boolean(editForm.featureFlags?.[f.key])
                  return (
                    <label
                      key={f.key}
                      className={`p-3 rounded-lg border cursor-pointer flex items-start gap-2.5 text-xs transition ${
                        checked
                          ? 'bg-accent-soft border-accent text-ink-primary'
                          : 'bg-surface-1 border-border-subtle text-ink-secondary'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setEditForm((prev) => ({
                            ...prev,
                            featureFlags: {
                              ...prev.featureFlags,
                              [f.key]: e.target.checked,
                            },
                          }))
                        }
                        className="mt-0.5 accent-emerald-600"
                      />
                      <div>
                        <p className="font-bold">{f.label}</p>
                        <p className="text-[10px] opacity-75">
                          Mã cờ: <code>{f.key}</code> • Mặc định gói {f.defaultPlan}
                        </p>
                      </div>
                    </label>
                  )
                })}
              </div>
            </div>

            <div className="text-xs">
              <label className="block font-bold text-slate-700 mb-1">Lý do thay đổi (ghi Audit Log)</label>
              <input
                type="text"
                value={editForm.lyDo}
                onChange={(e) => setEditForm({ ...editForm, lyDo: e.target.value })}
                placeholder="VD: Mở trải nghiệm BOM 14 ngày cho quán thử nghiệm..."
                className="w-full px-3 py-2 rounded-xl border border-slate-300"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t">
              <button
                type="button"
                onClick={() => setEditingTenant(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="btn btn-primary px-5 py-2 text-xs"
              >
                {savingEdit ? 'Đang lưu...' : 'Lưu & Áp dụng tức thì'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== MODAL DUYỆT ĐƠN THANH TOÁN GÓI ==================== */}
      {approvingOrder && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleApproveBilling}
            className="bg-surface-2 border border-border-subtle rounded-lg shadow-md w-full max-w-md p-6 space-y-4 text-xs text-ink-primary"
          >
            <h3 className="font-display text-base font-bold text-ink-primary">
              Đối Soát Sao Kê &amp; Kích Hoạt #{approvingOrder.maDonThanhToan}
            </h3>
            <div className="bg-surface-1 border border-border-subtle rounded-lg p-3 space-y-1">
              <p>
                Quán: <b>{approvingOrder.tenQuan}</b> ({approvingOrder.tenantId})
              </p>
              <p>
                Gói & Chu kỳ: <b>{approvingOrder.goiCuoc}</b> • <b>{approvingOrder.soThang} tháng</b>
              </p>
              <p>
                Số tiền cần khớp: <b className="font-mono-num text-accent text-sm">{formatVND(approvingOrder.soTien)}</b>
              </p>
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Mã giao dịch sao kê ngân hàng (bankTxRef) *
              </label>
              <input
                type="text"
                required
                minLength={3}
                value={bankTxRef}
                onChange={(e) => setBankTxRef(e.target.value)}
                placeholder="VD: FT26112188991234"
                className="w-full px-3 py-2 rounded-xl border border-slate-300 font-mono"
              />
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">Ghi chú đối soát</label>
              <input
                type="text"
                value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)}
                placeholder="VD: Đã nhận đủ qua MB Bank lúc 14:30"
                className="w-full px-3 py-2 rounded-xl border border-slate-300"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t">
              <button
                type="button"
                onClick={() => setApprovingOrder(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 font-bold cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={approving}
                className="btn btn-primary px-5 py-2 text-xs"
              >
                {approving ? 'Đang kích hoạt...' : 'Xác nhận & Kích hoạt'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== MODAL LINK VIETQR ƯU ĐÃI 12 THÁNG (-20%) TỪ CHURN RADAR ==================== */}
      {renewalOffer && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg shadow-md w-full max-w-lg p-6 space-y-4 text-xs text-ink-primary">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-display text-base font-bold text-ink-primary">
                  Link VietQR Ưu Đãi {renewalOffer.soThang} Tháng (-{renewalOffer.giamGiaPhanTram}%)
                </h3>
                <p className="text-ink-secondary">
                  Quán: <b className="text-ink-primary">{renewalOffer.tenQuan}</b> • Gói <b className="text-ink-primary">{renewalOffer.goiCuoc}</b> • Mã đơn{' '}
                  <code className="font-mono font-bold">{renewalOffer.maDonThanhToan}</code>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRenewalOffer(null)}
                className="text-ink-muted hover:text-ink-primary font-bold text-lg cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col sm:flex-row items-center gap-4 bg-surface-1 p-3.5 rounded-lg border border-border-subtle">
              <img
                src={renewalOffer.vietQrUrl}
                alt="VietQR ưu đãi gia hạn"
                className="w-40 h-40 rounded-lg border border-border-subtle bg-white p-1 object-contain shrink-0"
              />
              <div className="space-y-1.5 flex-1">
                <p>
                  Giá gốc: <span className="line-through text-ink-muted font-mono-num">{formatVND(renewalOffer.soTienGoc)}</span>
                </p>
                <p className="font-mono-num text-base font-bold text-accent">
                  Ưu đãi (-{renewalOffer.giamGiaPhanTram}%): {formatVND(renewalOffer.soTien)}
                </p>
                <p>
                  Nội dung CK: <code className="font-mono font-bold text-ink-primary">{renewalOffer.noiDungCK}</code>
                </p>
                {renewalOffer.ownerContact && (
                  <p className="text-ink-secondary font-semibold font-mono-num">Liên hệ chủ quán: {renewalOffer.ownerContact}</p>
                )}
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Mẫu tin nhắn gửi Zalo / SMS cho chủ quán:
              </label>
              <textarea
                readOnly
                rows={4}
                value={renewalOffer.zaloMessage}
                className="w-full p-2.5 rounded-xl border border-slate-300 bg-slate-50 font-sans text-xs"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(renewalOffer.zaloMessage)
                  toast.success('Đã sao chép tin nhắn ưu đãi VietQR gửi Zalo!')
                }}
                className="btn btn-primary px-4 py-2 text-xs"
              >
                Sao chép tin nhắn Zalo
              </button>
              <button
                type="button"
                onClick={() => setRenewalOffer(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 font-bold cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL ĐỔI MẬT KHẨU SUPER ADMIN ==================== */}
      {showPwdModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleChangePassword}
            className="bg-surface-2 border border-border-subtle rounded-lg shadow-md w-full max-w-sm p-6 space-y-3 text-xs text-ink-primary"
          >
            <h3 className="font-display text-base font-bold text-ink-primary">Đổi Mật Khẩu Platform Super Admin</h3>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Mật khẩu hiện tại</label>
              <input
                type="password"
                required
                value={pwdForm.currentPassword}
                onChange={(e) => setPwdForm({ ...pwdForm, currentPassword: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-300"
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Mật khẩu mới (tối thiểu 12 ký tự)</label>
              <input
                type="password"
                required
                minLength={12}
                value={pwdForm.newPassword}
                onChange={(e) => setPwdForm({ ...pwdForm, newPassword: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-300"
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Nhập lại mật khẩu mới</label>
              <input
                type="password"
                required
                minLength={12}
                value={pwdForm.confirmPassword}
                onChange={(e) => setPwdForm({ ...pwdForm, confirmPassword: e.target.value })}
                className="w-full px-3 py-2 rounded-xl border border-slate-300"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t">
              <button
                type="button"
                onClick={() => setShowPwdModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 font-bold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={savingPwd}
                className="btn btn-primary px-4 py-2 text-xs"
              >
                {savingPwd ? 'Đang lưu...' : 'Cập nhật mật khẩu'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
