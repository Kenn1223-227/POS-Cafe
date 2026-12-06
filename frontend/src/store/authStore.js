import { create } from 'zustand'
import { usePosStore } from './posStore'

function notifyAuthCleared() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('pos:auth-cleared'))
  }
}

const VIETQR_CONFIG_KEY = 'pos_vietqr_config'

const LEGACY_TOKEN_KEY = 'pos_token'
const LEGACY_SESSION_TOKEN_KEY = 'pos_access_token'
const USER_KEY = 'pos_user'
const OFFLINE_PROOF_KEY = 'pos_offline_proof'
const OFFLINE_SYNC_PROOF_KEY = 'pos_offline_sync_proof'
const OFFLINE_MAX_TTL_MS = 12 * 60 * 60 * 1000

export function getOfflineSyncProof() {
  try {
    return sessionStorage.getItem(OFFLINE_SYNC_PROOF_KEY) || localStorage.getItem(OFFLINE_SYNC_PROOF_KEY) || ''
  } catch {
    return ''
  }
}

// Salt phiên cục bộ (chỉ cấp sau khi đăng nhập/refresh online thành công)
const CLIENT_PROOF_PEPPER = 'CafePOS_Offline_Proof_v1'

export function getActiveBranchId(user) {
  if (!user) return ''
  const tid = String(user.tenantId || '').trim()
  if (!tid) return ''
  const explicit = String(user.branchId || '').trim()
  return explicit || `${tid}_MAIN`
}

function computeClientProofSignature(payload) {
  const raw = `${CLIENT_PROOF_PEPPER}|${payload.maNV}|${payload.vaiTro}|${payload.tenantId}|${payload.branchId}|${payload.expiresAt}|${payload.nonce}`
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`
}

function createOfflineProof(user) {
  if (!user?.maNV || !user?.tenantId) return null
  const expiresAt = Date.now() + OFFLINE_MAX_TTL_MS
  const nonce = Math.random().toString(36).slice(2, 10)
  const payload = {
    maNV: String(user.maNV),
    vaiTro: Number(user.vaiTro),
    tenantId: String(user.tenantId),
    branchId: getActiveBranchId(user),
    expiresAt,
    nonce,
  }
  return {
    ...payload,
    sig: computeClientProofSignature(payload),
  }
}

export function verifyOfflineSession(user) {
  if (!user?.maNV || !user?.tenantId) return false
  try {
    const raw = sessionStorage.getItem(OFFLINE_PROOF_KEY)
    if (!raw) return false
    const proof = JSON.parse(raw)
    if (!proof || !proof.sig || !proof.expiresAt || Number(proof.expiresAt) <= Date.now()) {
      return false
    }
    if (
      String(proof.maNV) !== String(user.maNV) ||
      Number(proof.vaiTro) !== Number(user.vaiTro) ||
      String(proof.tenantId) !== String(user.tenantId) ||
      String(proof.branchId) !== getActiveBranchId(user)
    ) {
      return false
    }
    return proof.sig === computeClientProofSignature(proof)
  } catch {
    return false
  }
}

// Dọn sạch token legacy khỏi localStorage/sessionStorage (Access Token chỉ giữ trong RAM)
const clearLegacyTokenStorage = () => {
  try {
    sessionStorage.removeItem(LEGACY_SESSION_TOKEN_KEY)
    localStorage.removeItem(LEGACY_TOKEN_KEY)
  } catch {
    // ignore private mode
  }
}
clearLegacyTokenStorage()

const docUserTuStorage = () => {
  try {
    const raw = localStorage.getItem(USER_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function clearAuthAndPosSessionStorage(clearVietQr = true) {
  clearLegacyTokenStorage()
  try {
    sessionStorage.removeItem(OFFLINE_PROOF_KEY)
    sessionStorage.removeItem(OFFLINE_SYNC_PROOF_KEY)
    localStorage.removeItem(OFFLINE_SYNC_PROOF_KEY)
    localStorage.removeItem(USER_KEY)
    if (clearVietQr) {
      localStorage.removeItem(VIETQR_CONFIG_KEY)
    }
  } catch {
    // ignore
  }
  try {
    usePosStore.getState().resetSessionState()
  } catch {
    // ignore
  }
}

export const useAuthStore = create((set, get) => ({
  token: null, // Access Token chỉ giữ trong bộ nhớ RAM (FS-040)
  user: docUserTuStorage(), // { maNV, tenNV, vaiTro, tenantId, branchId, ... }
  authBootstrapped: false,

  setAuthBootstrapped: (val) => set({ authBootstrapped: Boolean(val) }),

  setAuth: (token, user, offlineSyncProof = null) => {
    const prevUser = get().user
    const switchedStaffOrTenant =
      prevUser &&
      user &&
      (String(prevUser.maNV || '') !== String(user.maNV || '') ||
        String(prevUser.tenantId || '') !== String(user.tenantId || '') ||
        String(prevUser.branchId || '') !== String(user.branchId || ''))
    if (switchedStaffOrTenant) {
      const changedTenantOrBranch =
        String(prevUser.tenantId || '') !== String(user.tenantId || '') ||
        String(prevUser.branchId || '') !== String(user.branchId || '')
      try {
        if (changedTenantOrBranch) localStorage.removeItem(VIETQR_CONFIG_KEY)
        usePosStore.getState().resetSessionState()
      } catch {
        // ignore
      }
    }
    clearLegacyTokenStorage()
    try {
      localStorage.setItem(USER_KEY, JSON.stringify(user))
      const proof = token ? createOfflineProof(user) : null
      if (proof) {
        sessionStorage.setItem(OFFLINE_PROOF_KEY, JSON.stringify(proof))
      } else {
        sessionStorage.removeItem(OFFLINE_PROOF_KEY)
      }
      if (offlineSyncProof) {
        sessionStorage.setItem(OFFLINE_SYNC_PROOF_KEY, String(offlineSyncProof))
        localStorage.setItem(OFFLINE_SYNC_PROOF_KEY, String(offlineSyncProof))
      } else {
        sessionStorage.removeItem(OFFLINE_SYNC_PROOF_KEY)
        localStorage.removeItem(OFFLINE_SYNC_PROOF_KEY)
      }
    } catch {
      // ignore
    }
    set({ token, user, authBootstrapped: true })
  },

  clearLocalAuth: () => {
    clearAuthAndPosSessionStorage(true)
    set({ token: null, user: null, authBootstrapped: true })
    notifyAuthCleared()
  },

  logout: () => {
    const apiBase = (import.meta.env.VITE_API_URL || 'http://localhost:3000/api').replace(/\/+$/, '')
    if (typeof fetch === 'function') {
      fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => {})
    }
    useAuthStore.getState().clearLocalAuth()
  },
}))

export default useAuthStore
