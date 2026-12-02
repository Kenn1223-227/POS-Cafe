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
      const apiPath = job.endpoint.startsWith('/api') ? job.endpoint : `/api${job.endpoint}`
      const res = await fetch(apiPath, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(job.idempotencyKey ? { 'Idempotency-Key': job.idempotencyKey } : {}),
          'X-Offline-Sync': '1',
          ...(job.offlineSyncProof ? { 'X-Offline-Sync-Proof': job.offlineSyncProof } : {}),
        },
        body: JSON.stringify(job.payload),
      })
      if (res.ok) {
        await removeOutboxJob(db, job.id)
        synced += 1
      } else if (res.status === 401 || res.status >= 500) {
        // Giữ nguyên job để thử lại hoặc đồng bộ khi người dùng mở POS
        throw new Error(`Retryable background sync status: ${res.status}`)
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
