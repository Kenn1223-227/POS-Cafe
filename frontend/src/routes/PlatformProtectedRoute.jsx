import { useEffect, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { platformAuth, platformService } from '../services/platformService'

export default function PlatformProtectedRoute({ children }) {
  const cachedAdmin = platformAuth.getAdmin()
  const [status, setStatus] = useState(cachedAdmin ? 'authenticated' : 'checking')

  useEffect(() => {
    let active = true
    if (cachedAdmin) return undefined

    platformService
      .me()
      .then((res) => {
        if (!active) return
        if (res?.admin) {
          platformAuth.setSession(null, res.admin)
          setStatus('authenticated')
        } else {
          platformAuth.clearSession()
          setStatus('unauthenticated')
        }
      })
      .catch(() => {
        if (!active) return
        platformAuth.clearSession()
        setStatus('unauthenticated')
      })

    return () => {
      active = false
    }
  }, [cachedAdmin])

  if (status === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-200 font-bold text-sm">
        🔐 Đang xác thực phiên Platform Super Admin...
      </div>
    )
  }

  if (status === 'unauthenticated') {
    return <Navigate to="/super-admin/login" replace />
  }

  return children
}
