import { useEffect, useRef } from 'react'
import toast from 'react-hot-toast'
import { getSocket, emitRoomSubscribe, getLastKdsSeq, updateLastKdsSeq } from './socketClient'
import { useAuthStore, getActiveBranchId } from '../store/authStore'
import { silentRefreshAccessToken } from '../api/axiosClient'

// Đếm số lượng subscriber đang mount để tránh 1 component unmount làm ngắt socket của component khác
let activeSubscribers = 0

const FATAL_SOCKET_ERR_RE = /bị khóa|ngừng làm việc|SUSPENDED|LOCKED|DISABLED|REVOKED/i
const TOKEN_SOCKET_ERR_RE = /Token|Unauthorized|jwt|expired/i

export function useSocketEvents(handlers, options = {}) {
  const ref = useRef(handlers)
  const optionsRef = useRef(options)
  const refreshLockRef = useRef(false)
  const user = useAuthStore((s) => s.user)
  const token = useAuthStore((s) => s.token)
  const activeBranchId = getActiveBranchId(user)
  const subRole = options?.subscribe?.role
  const subStation = options?.subscribe?.station
  const subBranch = options?.subscribe?.branchId || activeBranchId
  const disableAutoSubscribe = options?.subscribe === false

  useEffect(() => {
    ref.current = handlers
    optionsRef.current = options
  })

  // Đồng bộ lại room:subscribe khi chi nhánh, vai trò hoặc trạm thay đổi trong lúc socket đang mở (FS-096)
  useEffect(() => {
    if (disableAutoSubscribe) return
    const socket = getSocket()
    if (socket?.connected && (subBranch || subRole || subStation)) {
      emitRoomSubscribe({
        branchId: subBranch,
        role: subRole,
        station: subStation,
        lastSeq: getLastKdsSeq(),
      })
    }
  }, [disableAutoSubscribe, subBranch, subRole, subStation])

  const eventKeysSig = Object.keys(handlers || {}).sort().join('|')

  // Bind/unbind các event listener động mỗi khi danh sách key sự kiện thay đổi (không làm rớt kết nối socket)
  useEffect(() => {
    const socket = getSocket()
    const bound = Object.keys(ref.current || {}).map((evt) => {
      const fn = (...args) => {
        if (args[0] && typeof args[0] === 'object' && args[0].seq !== undefined) {
          updateLastKdsSeq(args[0].seq)
        }
        ref.current?.[evt]?.(...args)
      }
      socket.on(evt, fn)
      return [evt, fn]
    })
    return () => {
      bound.forEach(([e, f]) => socket.off(e, f))
    }
  }, [eventKeysSig])

  useEffect(() => {
    const socket = getSocket()
    let wasDown = false
    activeSubscribers += 1

    let disconnectAlertTimer = null

    const onConnect = () => {
      if (disconnectAlertTimer) {
        clearTimeout(disconnectAlertTimer)
        disconnectAlertTimer = null
      }
      if (optionsRef.current?.subscribe !== false) {
        const subOpts = typeof optionsRef.current?.subscribe === 'object' ? optionsRef.current.subscribe : {}
        emitRoomSubscribe({
          ...subOpts,
          branchId: subOpts.branchId || getActiveBranchId(useAuthStore.getState().user),
          lastSeq: getLastKdsSeq(),
        })
      }
      ref.current.CONNECTION_STATE?.({ connected: true, disconnectedOver5s: false })
      if (wasDown) {
        toast.success(
          socket.recovered
            ? 'Đã kết nối lại real-time (đã khôi phục gói tin)'
            : 'Đã kết nối lại real-time — đang đồng bộ lại dữ liệu'
        )
        ref.current.RECONNECTED?.({ recovered: Boolean(socket.recovered), lastSeq: getLastKdsSeq() })
      }
      wasDown = false
    }
    const onDisconnect = (reason) => {
      if (reason === 'io client disconnect') return
      wasDown = true
      ref.current.CONNECTION_STATE?.({ connected: false, disconnectedOver5s: false })
      toast.error('Mất kết nối real-time, đang thử lại...')
      if (!disconnectAlertTimer) {
        disconnectAlertTimer = setTimeout(() => {
          ref.current.CONNECTION_STATE?.({ connected: false, disconnectedOver5s: true })
        }, 5000)
      }
    }
    const expireSessionAndNotify = async (message) => {
      if (message) toast.error(message)
      await useAuthStore.getState().logout()
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('pos:auth-expired'))
      }
    }

    const onError = async (err) => {
      const errMsg = String(err?.message || '')
      const isFatal = FATAL_SOCKET_ERR_RE.test(errMsg)
      const isTokenErr = TOKEN_SOCKET_ERR_RE.test(errMsg)
      if (!isFatal && !isTokenErr) return
      socket.disconnect()
      if (isFatal) {
        await expireSessionAndNotify(errMsg || 'Tài khoản hoặc cửa hàng đã bị khóa')
        return
      }
      if (refreshLockRef.current) return
      refreshLockRef.current = true
      try {
        // [FS-095] Silent refresh trước khi đăng xuất để tránh mất phiên khi token vừa hết hạn
        const nextToken = await silentRefreshAccessToken()
        if (nextToken) {
          if (!socket.connected) socket.connect()
          return
        }
        await expireSessionAndNotify('Phiên đăng nhập đã hết hạn')
      } finally {
        refreshLockRef.current = false
      }
    }

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('connect_error', onError)

    return () => {
      if (disconnectAlertTimer) clearTimeout(disconnectAlertTimer)
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('connect_error', onError)
      activeSubscribers = Math.max(0, activeSubscribers - 1)
      if (activeSubscribers === 0) socket.disconnect()
    }
  }, [])

  // Chỉ kết nối socket sau khi đã có access token hợp lệ (chờ bootstrap/login hoàn tất)
  useEffect(() => {
    const socket = getSocket()
    if (token) {
      if (!socket.connected) socket.connect()
    } else if (socket.connected) {
      socket.disconnect()
    }
  }, [token])
}
