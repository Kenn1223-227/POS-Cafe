import { io } from 'socket.io-client'
import { useAuthStore, getActiveBranchId } from '../store/authStore'

let socket = null
let lastKdsSeq = 0

export const getLastKdsSeq = () => lastKdsSeq
export const updateLastKdsSeq = (seq) => {
  const n = Number(seq)
  if (Number.isFinite(n) && n > lastKdsSeq) lastKdsSeq = n
  return lastKdsSeq
}
export const resetLastKdsSeq = () => {
  lastKdsSeq = 0
}

const DEFAULT_ROLE_BY_VAITRO = { 1: 'POS', 2: 'KDS', 3: 'WAITER', 4: 'POS' }

export const emitRoomSubscribe = (opts = {}) => {
  if (!socket) return false
  const user = useAuthStore.getState().user
  const branchId = opts.branchId || getActiveBranchId(user)
  if (!branchId) return false
  const role = opts.role || DEFAULT_ROLE_BY_VAITRO[Number(user?.vaiTro)] || undefined
  const payload = {
    branchId,
    ...(role ? { role } : {}),
    ...(opts.station ? { station: opts.station } : {}),
    lastSeq: Number.isFinite(Number(opts.lastSeq)) ? Number(opts.lastSeq) : lastKdsSeq,
  }
  socket.emit('room:subscribe', payload)
  return true
}

export const getSocket = () => {
  if (!socket) {
    const socketUrl = String(import.meta.env.VITE_SOCKET_URL || 'http://localhost:3000').trim().replace(/\/+$/, '') || 'http://localhost:3000'
    socket = io(socketUrl, {
      autoConnect: false,
      transports: ['websocket', 'polling'], // Fallback polling nếu mạng quán chặn WebSocket upgrade
      auth: (cb) => cb({ token: useAuthStore.getState().token }),
      reconnectionDelay: 1000,
    })
  }
  return socket
}

export const disconnectSocket = () => {
  if (socket) {
    socket.disconnect()
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pos:auth-cleared', () => {
    disconnectSocket()
    resetLastKdsSeq()
  })
}
