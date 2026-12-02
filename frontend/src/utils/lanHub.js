// [Phân hệ 7] Local-LAN POS Hub Client (Wi-Fi nội bộ quán khi đứt cáp quang Internet)
// Kết nối trực tiếp tới Local Print Bridge & POS LAN Hub (mặc định http://127.0.0.1:9100 hoặc IP LAN máy Thu ngân)
import { getBridgeClientSettings } from './printBridge'

const LAN_HUB_SETTINGS_KEY = 'pos_lan_hub_settings'

export function getLanHubSettings() {
  try {
    const raw = localStorage.getItem(LAN_HUB_SETTINGS_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    const bridgeCfg = getBridgeClientSettings()
    return {
      enabled: parsed.enabled !== false,
      url: String(parsed.url || bridgeCfg.url || 'http://127.0.0.1:9100').replace(/\/+$/, ''),
      token: String(parsed.token || bridgeCfg.token || '').trim(),
    }
  } catch {
    return { enabled: true, url: 'http://127.0.0.1:9100', token: '' }
  }
}

export function saveLanHubSettings(patch = {}) {
  const prev = getLanHubSettings()
  const next = {
    ...prev,
    ...patch,
    url: String(patch.url || prev.url || 'http://127.0.0.1:9100').replace(/\/+$/, ''),
    token: String(patch.token !== undefined ? patch.token : prev.token || '').trim(),
  }
  try {
    localStorage.setItem(LAN_HUB_SETTINGS_KEY, JSON.stringify(next))
  } catch {
    // ignore
  }
  return next
}

async function lanFetch(path, { method = 'GET', body = null, tenantId = '', timeoutMs = 1800 } = {}) {
  const cfg = getLanHubSettings()
  if (!cfg.enabled || !cfg.url) return null
  const cleanTenant = String(tenantId || body?.tenantId || '').trim()
  if (!cleanTenant) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers = { 'X-Tenant-Id': cleanTenant }
    if (body) headers['Content-Type'] = 'application/json'
    if (cfg.token) {
      headers['X-Lan-Hub-Token'] = cfg.token
      headers['X-Print-Bridge-Token'] = cfg.token
    }
    const res = await fetch(`${cfg.url}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    if (!res.ok) return null
    return await res.json().catch(() => null)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function pushOrderToLanHub(job) {
  if (!job || job.type === 'INVOICE_PAY' || !job.tenantId) return null
  return lanFetch('/lan/orders', {
    method: 'POST',
    tenantId: job.tenantId,
    body: {
      tenantId: job.tenantId,
      offlineClientId: job.payload?.offlineClientId || job.localInvoice?.maHoaDon,
      clientOrderUid: job.clientOrderUid || job.idempotencyKey || job.payload?.clientOrderUid || null,
      idempotencyKey: job.idempotencyKey || null,
      tableName: job.tableName,
      type: job.type,
      totalAmount: job.totalAmount,
      localInvoice: job.localInvoice,
      createdAt: job.createdAt,
    },
  })
}

export async function markLanOrderSynced(offlineClientId, tenantId) {
  const cleanTenant = String(tenantId || '').trim()
  if (!offlineClientId || !cleanTenant) return null
  return lanFetch(`/lan/orders/${encodeURIComponent(offlineClientId)}/synced`, {
    method: 'POST',
    tenantId: cleanTenant,
    body: { tenantId: cleanTenant },
  })
}

export async function fetchLanOrders(tenantId) {
  const cleanTenant = String(tenantId || '').trim()
  if (!cleanTenant) return []
  const data = await lanFetch(`/lan/orders?tenantId=${encodeURIComponent(cleanTenant)}`, {
    tenantId: cleanTenant,
  })
  return Array.isArray(data?.orders) ? data.orders : []
}

export async function updateLanItemStatus(orderId, itemId, trangThaiPhaChe, tenantId) {
  const cleanTenant = String(tenantId || '').trim()
  if (!orderId || !itemId || !cleanTenant) return null
  return lanFetch(
    `/lan/orders/${encodeURIComponent(orderId)}/items/${encodeURIComponent(itemId)}/status`,
    {
      method: 'PUT',
      tenantId: cleanTenant,
      body: { trangThaiPhaChe, tenantId: cleanTenant },
    }
  )
}

export function subscribeLanEvents(tenantId, handlers = {}) {
  const cleanTenant = String(tenantId || '').trim()
  if (typeof fetch !== 'function' || !cleanTenant) return () => {}
  const cfg = getLanHubSettings()
  if (!cfg.enabled || !cfg.url) return () => {}

  // Không truyền token qua URL query string (tránh lộ token trong access log / history); gửi qua Header bằng fetch streaming SSE
  const params = new URLSearchParams({ tenantId: cleanTenant })
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  let closed = false

  const dispatchEvent = (eventName, dataStr) => {
    let parsed = null
    try {
      parsed = JSON.parse(dataStr)
    } catch {
      return
    }
    if (eventName === 'LAN_SNAPSHOT') handlers.onSnapshot?.(parsed)
    else if (eventName === 'LAN_ORDER_CREATED') handlers.onOrderCreated?.(parsed)
    else if (eventName === 'LAN_ITEM_UPDATED') handlers.onItemUpdated?.(parsed)
    else if (eventName === 'LAN_ORDER_SYNCED') handlers.onOrderSynced?.(parsed)
  }

  ;(async () => {
    try {
      const headers = { Accept: 'text/event-stream' }
      if (cfg.token) {
        headers.Authorization = `Bearer ${cfg.token}`
        headers['X-Bridge-Token'] = cfg.token
      }
      const res = await fetch(`${cfg.url}/lan/events?${params.toString()}`, {
        method: 'GET',
        headers,
        signal: ctrl?.signal,
      })
      if (!res.ok || !res.body) {
        handlers.onError?.()
        return
      }
      handlers.onConnected?.()
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentEvent = 'message'
      let currentData = ''

      while (!closed) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (line === '') {
            if (currentData) dispatchEvent(currentEvent, currentData)
            currentEvent = 'message'
            currentData = ''
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            currentData += (currentData ? '\n' : '') + line.slice(5).trim()
          }
        }
      }
    } catch {
      if (!closed) handlers.onError?.()
    }
  })()

  return () => {
    closed = true
    try {
      ctrl?.abort()
    } catch {
      // ignore
    }
  }
}
