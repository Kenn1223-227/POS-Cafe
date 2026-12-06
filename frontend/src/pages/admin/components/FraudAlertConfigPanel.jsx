import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import { caService } from '../../../services/caService'
import FeatureLockedCard from '../../../components/FeatureLockedCard'
import { formatDateTime } from '../../../utils/format'

const DEFAULT_EVENTS_META = [
  { key: 'DRAWER_NO_SALE_KICK', label: 'Mở két tiền không bán hàng (No-Sale RJ11)', severity: 'HIGH' },
  { key: 'RECEIPT_REPRINT', label: 'In lại hóa đơn (Reprint lần 2+)', severity: 'MEDIUM' },
  { key: 'ITEM_VOID_WASTE', label: 'Hủy món đã pha chế (Hao hụt kho)', severity: 'HIGH' },
  { key: 'MANUAL_TRANSFER_CONFIRMED', label: 'Xác nhận chuyển khoản thủ công tại quầy', severity: 'HIGH' },
  { key: 'SHIFT_CLOSE_DIFF', label: 'Chốt ca lệch quỹ tiền mặt', severity: 'CRITICAL' },
  { key: 'ORDER_POST_PAYMENT_REFUND', label: 'Hoàn tiền / Hủy đơn sau thanh toán', severity: 'CRITICAL' },
  { key: 'CASH_SAFE_DROP', label: 'Rút két an toàn (Safe Drop)', severity: 'INFO' },
  { key: 'LOYALTY_HARVESTING_SUSPECTED', label: 'Nghi vấn tích điểm khống (1 SĐT >= 4 đơn tiền mặt/ca)', severity: 'HIGH' },
  { key: 'DISCOUNT_VELOCITY_ABUSE', label: 'Bất thường tỷ lệ đơn giảm giá (>2x trung bình quán)', severity: 'HIGH' },
]

export default function FraudAlertConfigPanel({ allowAuditLogs, user }) {
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [eventMeta, setEventMeta] = useState(DEFAULT_EVENTS_META)
  const [recentDeliveries, setRecentDeliveries] = useState([])
  const [testResult, setTestResult] = useState(null)

  const [form, setForm] = useState({
    enabled: false,
    telegramBotToken: '',
    hasTelegramBotToken: false,
    telegramBotTokenMasked: '',
    clearTelegramToken: false,
    telegramChatId: '',
    webhookUrl: '',
    webhookSecret: '',
    hasWebhookSecret: false,
    webhookSecretMasked: '',
    clearWebhookSecret: false,
    shiftDiffThresholdVnd: 1000,
    events: Object.fromEntries(DEFAULT_EVENTS_META.map((e) => [e.key, true])),
  })

  const loadConfig = useCallback(async () => {
    if (!allowAuditLogs) return
    setLoading(true)
    try {
      const data = await caService.getAlertConfig()
      if (Array.isArray(data.eventMeta) && data.eventMeta.length > 0) {
        setEventMeta(data.eventMeta)
      }
      if (data.config) {
        setForm({
          enabled: Boolean(data.config.enabled),
          telegramBotToken: '',
          hasTelegramBotToken: Boolean(data.config.hasTelegramBotToken),
          telegramBotTokenMasked: data.config.telegramBotTokenMasked || '',
          clearTelegramToken: false,
          telegramChatId: data.config.telegramChatId || '',
          webhookUrl: data.config.webhookUrl || '',
          webhookSecret: '',
          hasWebhookSecret: Boolean(data.config.hasWebhookSecret),
          webhookSecretMasked: data.config.webhookSecretMasked || '',
          clearWebhookSecret: false,
          shiftDiffThresholdVnd: Number(data.config.shiftDiffThresholdVnd ?? 1000),
          events: data.config.events || Object.fromEntries(DEFAULT_EVENTS_META.map((e) => [e.key, true])),
        })
      }
      setRecentDeliveries(Array.isArray(data.recentDeliveries) ? data.recentDeliveries : [])
    } catch {
      // Interceptor đã xử lý
    } finally {
      setLoading(false)
    }
  }, [allowAuditLogs])

  useEffect(() => {
    if (!allowAuditLogs) return undefined
    const t = setTimeout(() => {
      void loadConfig()
    }, 0)
    return () => clearTimeout(t)
  }, [allowAuditLogs, loadConfig])

  const handleToggleEvent = (key) => {
    setForm((prev) => ({
      ...prev,
      events: { ...prev.events, [key]: !prev.events[key] },
    }))
  }

  const handleSave = async (e) => {
    e.preventDefault()
    setSaving(true)
    setTestResult(null)
    try {
      const res = await caService.saveAlertConfig({
        enabled: form.enabled,
        telegramBotToken: form.telegramBotToken || undefined,
        clearTelegramToken: form.clearTelegramToken,
        telegramChatId: form.telegramChatId,
        webhookUrl: form.webhookUrl,
        webhookSecret: form.webhookSecret || undefined,
        clearWebhookSecret: form.clearWebhookSecret,
        shiftDiffThresholdVnd: Number(form.shiftDiffThresholdVnd || 0),
        events: form.events,
      })
      toast.success(res.message || 'Đã lưu cấu hình cảnh báo gian lận!')
      if (res.config) {
        setForm((prev) => ({
          ...prev,
          enabled: Boolean(res.config.enabled),
          telegramBotToken: '',
          hasTelegramBotToken: Boolean(res.config.hasTelegramBotToken),
          telegramBotTokenMasked: res.config.telegramBotTokenMasked || '',
          clearTelegramToken: false,
          telegramChatId: res.config.telegramChatId || '',
          webhookUrl: res.config.webhookUrl || '',
          webhookSecret: '',
          hasWebhookSecret: Boolean(res.config.hasWebhookSecret),
          webhookSecretMasked: res.config.webhookSecretMasked || '',
          clearWebhookSecret: false,
          shiftDiffThresholdVnd: Number(res.config.shiftDiffThresholdVnd ?? 1000),
          events: res.config.events || prev.events,
        }))
      }
    } catch {
      // Interceptor đã xử lý
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await caService.testAlertConfig({
        telegramBotToken: form.telegramBotToken || undefined,
        telegramChatId: form.telegramChatId || undefined,
        webhookUrl: form.webhookUrl || undefined,
        webhookSecret: form.webhookSecret || undefined,
      })
      setTestResult(res)
      if (Array.isArray(res.recentDeliveries)) {
        setRecentDeliveries(res.recentDeliveries)
      }
      if (res.ok) toast.success(res.message)
      else toast.error(res.message)
    } catch {
      // Interceptor đã xử lý
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display font-bold text-lg text-ink-primary flex items-center gap-2">
            <svg className="w-5 h-5 text-accent shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
            </svg>
            Cảnh Báo Gian Lận Tức Thời về Telegram / Webhook Chủ Quán
          </h3>
          <p className="text-xs text-ink-secondary">
            Tự động đẩy tin nhắn ngay lập tức về điện thoại chủ quán khi có thao tác rủi ro (No-Sale, Reprint, Hủy hao hụt, CK tay, Lệch ca)
          </p>
        </div>
        {allowAuditLogs && (
          <label className="inline-flex items-center gap-2 min-h-[44px] px-3 py-1.5 rounded-xl border border-border-strong bg-surface-1 cursor-pointer text-xs font-extrabold">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm((prev) => ({ ...prev, enabled: e.target.checked }))}
              className="w-4 h-4 accent-accent"
            />
            <span className={form.enabled ? 'text-status-success' : 'text-ink-muted'}>
              {form.enabled ? 'Đang BẬT cảnh báo' : 'Đang TẮT'}
            </span>
          </label>
        )}
      </div>

      {!allowAuditLogs ? (
        <FeatureLockedCard
          title="Cảnh báo Gian lận Tức thời (Telegram / Webhook)"
          description="Đẩy thông báo tức thì về Telegram, Slack, Discord hoặc n8n/Zalo Bridge khi có No-Sale mở két, in lại bill, hủy hao hụt, xác nhận CK tay hoặc lệch quỹ chốt ca."
          requiredPlan="PRO"
          currentPlan={user?.goiCuoc || 'STARTER'}
        />
      ) : loading ? (
        <p className="text-xs text-ink-muted py-4">Đang tải cấu hình cảnh báo...</p>
      ) : (
        <form onSubmit={handleSave} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Kênh 1: Telegram Bot */}
            <div className="p-4 rounded-xl bg-surface-1 border border-border-subtle space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="font-extrabold text-ink-primary text-sm flex items-center gap-1.5">
                  <svg className="w-4 h-4 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
                  </svg>
                  Kênh Telegram Bot
                </h4>
                {form.hasTelegramBotToken && !form.clearTelegramToken && (
                  <span className="px-2 py-0.5 rounded-full bg-status-success-bg text-status-success font-bold text-[10px] font-mono-num">
                    Đã lưu Token ({form.telegramBotTokenMasked})
                  </span>
                )}
              </div>

              <div>
                <label className="block font-bold text-ink-secondary mb-1">
                  Telegram Bot Token {form.hasTelegramBotToken ? '(để trống nếu giữ nguyên token cũ)' : ''}
                </label>
                <div className="flex gap-2">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={form.telegramBotToken}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, telegramBotToken: e.target.value, clearTelegramToken: false }))
                    }
                    placeholder="VD: 7123456789:AAH..."
                    className="flex-1 px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
                  />
                  {form.hasTelegramBotToken && (
                    <button
                      type="button"
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          telegramBotToken: '',
                          clearTelegramToken: !prev.clearTelegramToken,
                        }))
                      }
                      className={`min-h-[44px] px-3 py-1.5 rounded-xl font-bold border cursor-pointer ${
                        form.clearTelegramToken
                          ? 'bg-status-danger text-accent-text border-status-danger'
                          : 'bg-surface-1 hover:bg-surface-3 text-status-danger border-border-strong'
                      }`}
                    >
                      {form.clearTelegramToken ? 'Sẽ xóa' : 'Xóa token'}
                    </button>
                  )}
                </div>
              </div>

              <div>
                <label className="block font-bold text-ink-secondary mb-1">Telegram Chat ID / Group ID</label>
                <input
                  type="text"
                  value={form.telegramChatId}
                  onChange={(e) => setForm((prev) => ({ ...prev, telegramChatId: e.target.value }))}
                  placeholder="VD: 512345678 hoặc -1001987654321"
                  className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent font-mono-num"
                />
              </div>

              <p className="text-[11px] text-ink-secondary">
                Tạo bot miễn phí qua <b>@BotFather</b> để lấy Token; nhắn <b>@userinfobot</b> (hoặc thêm bot vào nhóm quản lý) để lấy Chat ID.
              </p>
            </div>

            {/* Kênh 2: Custom Webhook */}
            <div className="p-4 rounded-xl bg-surface-1 border border-border-subtle space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="font-extrabold text-ink-primary text-sm flex items-center gap-1.5">
                  <svg className="w-4 h-4 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244" />
                  </svg>
                  Kênh Webhook (Slack / Discord / Zalo / n8n)
                </h4>
                {form.hasWebhookSecret && !form.clearWebhookSecret && (
                  <span className="px-2 py-0.5 rounded-full bg-status-success-bg text-status-success font-bold text-[10px]">
                    Có chữ ký HMAC
                  </span>
                )}
              </div>

              <div>
                <label className="block font-bold text-ink-secondary mb-1">Webhook Endpoint URL (HTTPS)</label>
                <input
                  type="url"
                  value={form.webhookUrl}
                  onChange={(e) => setForm((prev) => ({ ...prev, webhookUrl: e.target.value }))}
                  placeholder="https://hooks.slack.com/services/... hoặc URL n8n / Zalo Bridge"
                  className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Webhook Secret HMAC (tùy chọn)</label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={form.webhookSecret}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, webhookSecret: e.target.value, clearWebhookSecret: false }))
                    }
                    placeholder={form.hasWebhookSecret ? 'Để trống để giữ secret cũ' : 'Khóa ký X-POS-Alert-Signature'}
                    className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
                  />
                </div>
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Ngưỡng báo lệch ca (VND)</label>
                  <input
                    type="number"
                    min="0"
                    step="1000"
                    value={form.shiftDiffThresholdVnd}
                    onChange={(e) => setForm((prev) => ({ ...prev, shiftDiffThresholdVnd: e.target.value }))}
                    className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-bold font-mono-num outline-none focus:border-accent"
                  />
                </div>
              </div>

              <p className="text-[11px] text-ink-secondary">
                Payload JSON tự tương thích <b>Slack</b> (<code className="bg-surface-2 px-1 rounded border border-border-subtle">text</code>), <b>Discord</b> (<code className="bg-surface-2 px-1 rounded border border-border-subtle">content</code>) &amp; <b>n8n/Zalo OA</b>; có chặn SSRF bảo mật.
              </p>
            </div>
          </div>

          {/* Danh sách sự kiện kích hoạt cảnh báo */}
          <div className="p-4 rounded-xl bg-surface-1 border border-border-subtle space-y-2.5">
            <h4 className="font-bold text-ink-secondary uppercase text-[11px]">
              Chọn các sự kiện rủi ro cần đẩy cảnh báo tức thời
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
              {eventMeta.map((ev) => (
                <label
                  key={ev.key}
                  className={`flex items-center gap-2 p-2.5 rounded-xl border cursor-pointer transition ${
                    form.events[ev.key]
                      ? 'bg-surface-2 border-accent text-ink-primary'
                      : 'bg-surface-3/60 border-border-subtle text-ink-muted'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(form.events[ev.key])}
                    onChange={() => handleToggleEvent(ev.key)}
                    className="w-4 h-4 accent-accent shrink-0"
                  />
                  <span className="font-semibold leading-tight">{ev.label}</span>
                </label>
              ))}
            </div>
          </div>

          {testResult && (
            <div
              className={`p-3 rounded-xl border text-xs space-y-1 ${
                testResult.ok
                  ? 'bg-status-success-bg border-status-success/40 text-status-success'
                  : 'bg-status-danger-bg border-status-danger/40 text-status-danger'
              }`}
            >
              <p className="font-extrabold">{testResult.message}</p>
              <div className="flex flex-wrap gap-3">
                {testResult.channels?.telegram && (
                  <span>
                    Telegram:{' '}
                    <b>
                      {testResult.channels.telegram.ok
                        ? 'Gửi thành công'
                        : testResult.channels.telegram.error}
                    </b>
                  </span>
                )}
                {testResult.channels?.webhook && (
                  <span>
                    Webhook:{' '}
                    <b>
                      {testResult.channels.webhook.ok
                        ? `HTTP ${testResult.channels.webhook.status}`
                        : testResult.channels.webhook.error}
                    </b>
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={saving}
              className="btn btn-primary px-4 text-xs font-extrabold"
            >
              {saving ? 'Đang lưu...' : 'Lưu cấu hình cảnh báo'}
            </button>
            <button
              type="button"
              disabled={testing}
              onClick={handleTest}
              className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-extrabold rounded-xl cursor-pointer disabled:opacity-50"
            >
              {testing ? 'Đang gửi thử...' : 'Gửi thử cảnh báo ngay'}
            </button>
          </div>

          {recentDeliveries.length > 0 && (
            <div className="border-t border-border-subtle pt-3 space-y-1.5">
              <p className="font-bold text-[11px] uppercase text-ink-muted">
                Lịch sử đẩy cảnh báo gần nhất (<span className="font-mono-num">{recentDeliveries.length}</span>)
              </p>
              <div className="space-y-1 max-h-32 overflow-y-auto pr-1">
                {recentDeliveries.slice(0, 5).map((d, idx) => (
                  <div
                    key={`${d.at}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-surface-1 border border-border-subtle text-[11px]"
                  >
                    <span className="text-ink-muted font-mono-num">{formatDateTime(d.at)}</span>
                    <span className="font-bold text-ink-primary">{d.eventKey}</span>
                    <div className="flex items-center gap-1.5">
                      {d.channels?.telegram && (
                        <span
                          className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                            d.channels.telegram.ok
                              ? 'bg-status-success-bg text-status-success'
                              : 'bg-status-danger-bg text-status-danger'
                          }`}
                        >
                          TG: {d.channels.telegram.ok ? 'OK' : d.channels.telegram.error}
                        </span>
                      )}
                      {d.channels?.webhook && (
                        <span
                          className={`px-2 py-0.5 rounded-full font-bold text-[10px] ${
                            d.channels.webhook.ok
                              ? 'bg-status-success-bg text-status-success'
                              : 'bg-status-danger-bg text-status-danger'
                          }`}
                        >
                          WH: {d.channels.webhook.ok ? 'OK' : d.channels.webhook.error}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </form>
      )}
    </div>
  )
}
