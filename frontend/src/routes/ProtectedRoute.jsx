import { Navigate } from 'react-router-dom'
import { getActiveBranchId, useAuthStore, verifyOfflineSession } from '../store/authStore'
import { ROLE_HOME, ROLES } from '../constants/roles'
import { hasFeatureFlag } from '../utils/featureFlags'
import TrialBanner from '../components/TrialBanner'

export default function ProtectedRoute({
  allowedRoles = [],
  requiredPermission = null,
  requiredFeature = null,
  allowedPlans = [],
  requireBranch = true,
  children,
}) {
  const token = useAuthStore((s) => s.token)
  const user = useAuthStore((s) => s.user)
  const authBootstrapped = useAuthStore((s) => s.authBootstrapped)

  // Chờ silent refresh từ HttpOnly Cookie hoàn tất nếu trình duyệt vừa mở lại tab với user cũ
  if (!token && user && !authBootstrapped && typeof navigator !== 'undefined' && navigator.onLine) {
    return (
      <div className="min-h-full flex items-center justify-center bg-amber-50 text-amber-900 font-bold text-sm">
        🔄 Đang khôi phục phiên thiết bị POS...
      </div>
    )
  }

  // Chặn tuyệt đối offline bypass bằng localStorage.pos_user giả mạo (FS-040):
  // Chỉ cho phép phiên offline cho màn hình vận hành khi có offlineProof hợp lệ đã ký sau đăng nhập thật.
  const isAdminOnlyRoute =
    allowedRoles.length === 1 && Number(allowedRoles[0]) === ROLES.QUAN_LY
  const isOffline = typeof navigator !== 'undefined' && !navigator.onLine
  const allowVerifiedOffline =
    !token && user && isOffline && !isAdminOnlyRoute && verifyOfflineSession(user)

  if ((!token && !allowVerifiedOffline) || !user) {
    return <Navigate to="/login" replace />
  }

  // Chặn nếu tài khoản/tenant bị khóa (SUSPENDED)
  const tenantStatus = String(user.trangThai || user.subscription?.status || '').toUpperCase()
  if (tenantStatus === 'SUSPENDED' || tenantStatus === 'LOCKED') {
    return <Navigate to="/login" replace />
  }

  // Fail-closed khi thiếu ngữ cảnh chi nhánh hợp lệ
  if (requireBranch && !getActiveBranchId(user)) {
    return <Navigate to="/login" replace />
  }

  const userRole = Number(user.vaiTro)
  const homePath = ROLE_HOME[userRole] || '/login'

  if (allowedRoles.length > 0 && !allowedRoles.includes(userRole)) {
    return <Navigate to={homePath} replace />
  }

  if (requiredPermission) {
    const overrides = user.permissionsOverride && typeof user.permissionsOverride === 'object' ? user.permissionsOverride : {}
    const explicitlyAllowed = overrides[requiredPermission] === true
    const explicitlyDenied = overrides[requiredPermission] === false
    if (explicitlyDenied || (userRole !== ROLES.QUAN_LY && !explicitlyAllowed)) {
      return <Navigate to={homePath} replace />
    }
  }

  if (requiredFeature && !hasFeatureFlag(user, requiredFeature)) {
    return <Navigate to={homePath} replace />
  }

  if (allowedPlans.length > 0) {
    const currentPlan = String(user.goiCuoc || '').toUpperCase()
    if (!allowedPlans.map((p) => String(p).toUpperCase()).includes(currentPlan)) {
      return <Navigate to={homePath} replace />
    }
  }

  return (
    <>
      <TrialBanner />
      {children}
    </>
  )
}
