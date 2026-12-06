import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'

cleanupOutdatedCaches()
precacheAndRoute(self.__WB_MANIFEST)

// Điều hướng SPA fallback cho các route frontend, loại trừ /api/ và /socket.io/
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [/^\/api\//, /^\/socket\.io\//],
  })
)

const OFFLINE_DB_NAME = 'CafePosOfflineDB'
const OFFLINE_DB_VERSION = 2
const OUTBOX_STORE = 'outbox_queue'

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION)
    req.onupgradeneeded = (e) => {
      const db = e.target.result
      if (!db.objectStoreNames.contains('catalog_cache')) {
        db.createObjectStore('catalog_cache', { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
        const store = db.createObjectStore(OUTBOX_STORE, { keyPath: 'id' })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
      if (!db.objectStoreNames.contains('print_jobs')) {
        db.createObjectStore('print_jobs', { keyPath: 'id' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function readPendingOutboxJobs(db) {
  if (!db) return []
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readonly')
    const store = tx.objectStore(OUTBOX_STORE)
    const req = store.getAll()
    req.onsuccess = () => {
      const all = Array.isArray(req.result) ? req.result : []
      resolve(
        all
          .filter((j) => j && j.status === 'PENDING' && j.endpoint && j.payload)
          .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      )
    }
    req.onerror = () => reject(req.error)
  })
}

async function removeOutboxJob(db, id) {
  if (!db || !id) return
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readwrite')
    tx.objectStore(OUTBOX_STORE).delete(id)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

async function markOutboxJobFailed(db, job, errorMessage) {
  if (!db || !job?.id) return
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readwrite')
    tx.objectStore(OUTBOX_STORE).put({
      ...job,
      status: 'FAILED',
      retryCount: (Number(job.retryCount) || 0) + 1,
      lastError: String(errorMessage || 'Lỗi nghiệp vụ khi đồng bộ đơn Offline'),
    })
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

function resolveJobTargetUrl(job) {
  const endpoint = String(job?.endpoint || '').trim()
  const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`
  const rawBase = String(job?.apiBaseUrl || '').trim().replace(/\/+$/, '')
  if (rawBase) {
    if (rawBase.startsWith('/') && !rawBase.startsWith('//')) {
      if (rawBase === '/api' && normalizedEndpoint.startsWith('/api/')) {
        return normalizedEndpoint
      }
      return `${rawBase}${normalizedEndpoint}`
    }
    try {
      const parsed = new URL(rawBase)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        if (rawBase.endsWith('/api') && normalizedEndpoint.startsWith('/api/')) {
          return `${rawBase}${normalizedEndpoint.slice(4)}`
        }
        return `${rawBase}${normalizedEndpoint}`
      }
    } catch {
      // Fallback sang relative /api path nếu apiBaseUrl không hợp lệ
    }
  }
  return normalizedEndpoint.startsWith('/api') ? normalizedEndpoint : `/api${normalizedEndpoint}`
}

export async function handlePosOutboxBackgroundSync(tag = 'pos-outbox-sync') {
  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  })

  if (windowClients.length > 0) {
    for (const client of windowClients) {
      client.postMessage({ type: 'TRIGGER_OUTBOX_SYNC', tag })
    }
    return { mode: 'CLIENT_NOTIFIED', clients: windowClients.length }
  }

  // Fallback chạy nền trực tiếp từ Service Worker khi tab POS đã đóng
  const db = await openOfflineDb()
  if (!db) return { mode: 'NO_IDB', synced: 0 }

  try {
    const pending = await readPendingOutboxJobs(db)
    let synced = 0
    for (const job of pending) {
      const targetUrl = resolveJobTargetUrl(job)
      const res = await fetch(targetUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(job.idempotencyKey ? { 'Idempotency-Key': job.idempotencyKey } : {}),
          'X-Offline-Sync': '1',
          ...(job.offlineSyncProof ? { 'X-Offline-Proof': job.offlineSyncProof } : {}),
          ...(job.deviceId ? { 'X-Device-Id': job.deviceId } : {}),
          ...(job.branchId ? { 'X-Branch-Id': job.branchId } : {}),
        },
        body: JSON.stringify(job.payload),
      })

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase()
      if (contentType.includes('text/html')) {
        throw new Error(`Unexpected HTML response (${res.status}) for ${targetUrl}`)
      }

      if (res.ok) {
        await removeOutboxJob(db, job.id)
        synced += 1
        continue
      }

      let errBody = null
      if (typeof res.json === 'function') {
        errBody = await res.json().catch(() => null)
      }
      const maLoi = String(errBody?.maLoi || errBody?.code || '').trim().toUpperCase()
      const errMsg = String(errBody?.message || `HTTP ${res.status}`)

      const isRetryable =
        res.status === 401 ||
        (res.status === 403 && (maLoi === 'TOKEN_EXPIRED' || maLoi === 'INVALID_TOKEN' || /^Token/i.test(errMsg))) ||
        res.status >= 500 ||
        (res.status === 409 && (maLoi === 'SHIFT_NOT_OPEN_FOR_SYNC' || maLoi === 'CHUA_MO_CA'))

      if (isRetryable) {
        // Giữ nguyên PENDING để thử lại hoặc đồng bộ khi người dùng mở POS
        throw new Error(`Retryable background sync status: ${res.status}`)
      }

      if (res.status >= 400 && res.status < 500) {
        await markOutboxJobFailed(db, job, errMsg)
      }
    }
    return { mode: 'SW_DIRECT_SYNC', synced }
  } finally {
    db.close()
  }
}

// Tuân thủ registerType: 'prompt' — chỉ skipWaiting() khi người dùng chủ động kích hoạt cập nhật
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

// Background Sync thực thụ cho Outbox POS Offline
self.addEventListener('sync', (event) => {
  if (event.tag === 'pos-outbox-sync') {
    event.waitUntil(handlePosOutboxBackgroundSync(event.tag))
  }
})
