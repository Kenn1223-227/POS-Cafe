import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import ConfirmPinModal from '../../../components/ConfirmPinModal'
import {
  getBridgeClientSettings,
  saveBridgeClientSettings,
  checkBridgeHealth,
  saveBridgePrinterConfig,
  getBridgeJobs,
  retryBridgeJob,
  bridgePrintReceipt,
  bridgePrintLabels,
  bridgeKickDrawer,
  isWebSerialSupported,
  isWebUsbSupported,
  isWebBluetoothSupported,
  connectWebSerialPrinter,
  connectWebUsbPrinter,
  connectWebBluetoothPrinter,
} from '../../../utils/printBridge'
import { buildReceiptRasterPayload, retryPersistentPrintJob } from '../../../utils/printHelper'
import {
  getAllPersistentPrintJobs,
  deletePersistentPrintJob,
  clearDonePersistentPrintJobs,
} from '../../../offline/offlineDb'
import { orderService } from '../../../services/orderService'
import { formatDateTime } from '../../../utils/format'

const SAMPLE_TEST_INVOICE = {
  maHoaDon: 'TEST-K80',
  thoiGianTao: new Date().toISOString(),
  ban: [{ tenBan: 'Quầy Test' }],
  tongTamTinh: 64000,
  tongTienThanhToan: 64000,
  danhSachMon: [
    {
      tenMon: 'Cà phê Sữa đá',
      kichThuoc: 'M',
      soLuong: 1,
      thanhTien: 29000,
      ghiChu: '50% Đá • 70% Đường',
      toppings: [],
    },
    {
      tenMon: 'Trà Đào Cam Sả',
      kichThuoc: 'L',
      soLuong: 1,
      thanhTien: 35000,
      ghiChu: 'Ít đá',
      toppings: [{ tenTopping: 'Kem Cheese', soLuong: 1 }],
    },
  ],
}

export default function PrintBridgeModal({ isOpen, onClose, user, onStatusChange }) {
  const [clientCfg, setClientCfg] = useState(() => getBridgeClientSettings())
  const [online, setOnline] = useState(false)
  const [printerCfg, setPrinterCfg] = useState(null)
  const [jobs, setJobs] = useState([])
  const [persistentJobs, setPersistentJobs] = useState([])
  const [expandedJobId, setExpandedJobId] = useState(null)
  const [loading, setLoading] = useState(false)
  const [noSaleModalOpen, setNoSaleModalOpen] = useState(false)

  const currentTenantId = String(user?.tenantId || '').trim()

  const refreshPersistentQueue = useCallback(async () => {
    if (!currentTenantId) {
      setPersistentJobs([])
      return
    }
    const list = await getAllPersistentPrintJobs(currentTenantId)
    setPersistentJobs(list)
  }, [currentTenantId])

  const refreshBridge = useCallback(async () => {
    await refreshPersistentQueue()
    const h = await checkBridgeHealth()
    setOnline(h.online)
    if (onStatusChange) onStatusChange(h.online)
    if (h.online) {
      if (h.config) setPrinterCfg(h.config)
      const list = await getBridgeJobs().catch(() => [])
      setJobs(list)
    } else {
      setJobs([])
    }
  }, [onStatusChange, refreshPersistentQueue])

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      void refreshBridge()
    }, 0)
    const onQueueChanged = () => void refreshPersistentQueue()
    window.addEventListener('pos:print-queue-changed', onQueueChanged)
    return () => {
      clearTimeout(t)
      window.removeEventListener('pos:print-queue-changed', onQueueChanged)
    }
  }, [isOpen, refreshBridge, refreshPersistentQueue])

  if (!isOpen) return null

  const handleSaveClient = async () => {
    saveBridgeClientSettings(clientCfg)
    toast.success('Đã lưu chế độ kết nối phần cứng máy in!')
    await refreshBridge()
  }

  const handleConnectWebSerial = async () => {
    try {
      await connectWebSerialPrinter()
      const next = saveBridgeClientSettings({ ...clientCfg, enabled: true, transportMode: 'WEB_SERIAL' })
      setClientCfg(next)
      toast.success('🔌 Đã kết nối trực tiếp máy in nhiệt qua cổng WebSerial (USB/COM)!')
    } catch (err) {
      toast.error(err.message || 'Không thể kết nối máy in WebSerial')
    }
  }

  const handleConnectWebUsb = async () => {
    try {
      const res = await connectWebUsbPrinter()
      const next = saveBridgeClientSettings({ ...clientCfg, enabled: true, transportMode: 'WEB_USB' })
      setClientCfg(next)
      toast.success(`🔌 Đã kết nối trực tiếp máy in WebUSB (${res.productName})!`)
    } catch (err) {
      toast.error(err.message || 'Không thể kết nối máy in WebUSB')
    }
  }

  const handleConnectWebBluetooth = async () => {
    try {
      const res = await connectWebBluetoothPrinter()
      const next = saveBridgeClientSettings({
        ...clientCfg,
        enabled: true,
        transportMode: 'WEB_BLUETOOTH',
      })
      setClientCfg(next)
      toast.success(`📶 Đã ghép nối máy in Bluetooth (${res.deviceName})!`)
    } catch (err) {
      toast.error(err.message || 'Không thể ghép nối máy in WebBluetooth')
    }
  }

  const handleRetryPersistent = async (job, useBrowserFallback = false) => {
    setLoading(true)
    try {
      const res = await retryPersistentPrintJob(job, { useBrowserFallback })
      if (res.ok) {
        toast.success(`✅ Đã in lại thành công: ${job.label}`)
      } else {
        toast.error(`❌ In lại thất bại: ${res.error}`)
      }
      await refreshPersistentQueue()
    } finally {
      setLoading(false)
    }
  }

  const handleRetryAllFailed = async () => {
    const failed = persistentJobs.filter((j) => j.status === 'FAILED')
    if (failed.length === 0) return
    setLoading(true)
    let okCount = 0
    try {
      for (const j of failed) {
        const res = await retryPersistentPrintJob(j, { useBrowserFallback: false })
        if (res.ok) okCount += 1
      }
      if (okCount === failed.length) {
        toast.success(`✅ Đã in lại thành công toàn bộ ${okCount} lệnh lỗi!`)
      } else if (okCount > 0) {
        toast.success(`Đã in lại ${okCount}/${failed.length} lệnh — còn ${failed.length - okCount} lệnh cần kiểm tra dây/giấy!`)
      } else {
        toast.error('Máy in vẫn chưa phản hồi! Hãy kiểm tra dây LAN/USB hoặc bấm "In trình duyệt".')
      }
      await refreshPersistentQueue()
    } finally {
      setLoading(false)
    }
  }

  const handleSavePrinters = async (e) => {
    e.preventDefault()
    if (!printerCfg) return
    setLoading(true)
    try {
      const res = await saveBridgePrinterConfig(printerCfg)
      toast.success(res.message || 'Đã lưu cấu hình máy in!')
      await refreshBridge()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleTestReceipt = async () => {
    setLoading(true)
    try {
      const testPayload = buildReceiptRasterPayload(
        {
          hoaDon: SAMPLE_TEST_INVOICE,
          tenQuan: user?.tenQuan || 'QUÁN CÀ PHÊ POS',
          thuNgan: user?.tenNV || 'Thu ngân',
          isCashPayment: true,
        },
        {
          vietnameseRaster: clientCfg.vietnameseRaster !== false,
          paperWidth: clientCfg.paperWidth || 'K80',
        }
      )
      await bridgePrintReceipt(testPayload)
      toast.success(
        `🖨️ Đã gửi lệnh in thử Bill ${clientCfg.paperWidth || 'K80'}${
          testPayload.rasterBase64 ? ' (Tiếng Việt Raster GS v 0)' : ' (ESC/POS ASCII)'
        }!`
      )
      await refreshBridge()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleTestLabels = async () => {
    setLoading(true)
    try {
      await bridgePrintLabels({ hoaDon: SAMPLE_TEST_INVOICE })
      toast.success('🏷️ Đã gửi lệnh in thử 2 Tem 50×30mm (TSPL2)!')
      await refreshBridge()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleNoSaleKick = () => {
    setNoSaleModalOpen(true)
  }

  const executeNoSaleKick = async (lyDo) => {
    setNoSaleModalOpen(false)
    if (!lyDo || lyDo.trim().length < 3) {
      toast.error('Lý do mở két phải từ 3 ký tự trở lên!')
      return
    }
    setLoading(true)
    try {
      // Ghi Audit Log bất biến lên server TRƯỚC rồi mới bắn xung RJ11 mở két!
      await orderService.ghiNhanMoKetKhongBan(lyDo.trim())
      await bridgeKickDrawer({ reason: lyDo.trim(), actor: user?.tenNV || user?.maNV })
      toast.success('💰 Đã kích mở két tiền RJ11 & ghi Audit Log!')
      await refreshBridge()
    } catch (err) {
      if (err?.message) toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleRetryJob = async (jobId) => {
    setLoading(true)
    try {
      await retryBridgeJob(jobId)
      toast.success(`↻ Đã in lại lệnh #${jobId}!`)
      await refreshBridge()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-3xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="p-4 border-b border-border-subtle flex items-center justify-between bg-surface-2">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5zm-3 0h.008v.008H15V10.5z" />
              </svg>
              <span>Local Print Bridge — In Không Hộp Thoại &amp; Két Tiền RJ11</span>
            </h3>
            <p className="text-xs text-ink-secondary">
              Trạng thái:{' '}
              {online ? (
                <span className="text-status-success font-bold">Bridge Online (<span className="font-mono-num">{clientCfg.url}</span>)</span>
              ) : (
                <span className="text-status-warning font-bold">
                  Chưa kết nối Bridge — đang tự fallback sang in trình duyệt
                </span>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {/* [PHÂN HỆ 6] Hàng đợi Lệnh In Bền Vững (Persistent Print Queue - IndexedDB) khi lỏng dây LAN / hết giấy */}
          {persistentJobs.length > 0 && (
            <div className="p-4 rounded-xl bg-status-danger-bg border border-border-strong space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="font-extrabold text-sm text-status-danger">
                    Hàng đợi Lệnh In Lỗi Bền Vững (<span className="font-mono-num">{persistentJobs.filter((j) => j.status === 'FAILED').length}</span> lỗi / <span className="font-mono-num">{persistentJobs.length}</span> lưu)
                  </h4>
                  <p className="text-[11px] text-ink-primary">
                    Lưu tự động trong IndexedDB khi lỏng dây LAN hoặc hết giấy — không bao giờ mất bill!
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {persistentJobs.some((j) => j.status === 'FAILED') && (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={handleRetryAllFailed}
                      className="min-h-11 px-3.5 rounded-xl bg-status-danger hover:opacity-90 text-white font-extrabold cursor-pointer"
                    >
                      In lại tất cả (<span className="font-mono-num">{persistentJobs.filter((j) => j.status === 'FAILED').length}</span>)
                    </button>
                  )}
                  {persistentJobs.some((j) => j.status === 'DONE') && (
                    <button
                      type="button"
                      onClick={() => {
                        if (currentTenantId) void clearDonePersistentPrintJobs(currentTenantId).then(refreshPersistentQueue)
                      }}
                      className="min-h-11 px-3 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                    >
                      Dọn lệnh đã xong
                    </button>
                  )}
                </div>
              </div>

              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {persistentJobs.map((pj) => (
                  <div
                    key={pj.id}
                    className={`p-3 rounded-xl border border-border-subtle flex flex-wrap items-center justify-between gap-2 ${
                      pj.status === 'DONE' ? 'bg-status-success-bg' : 'bg-surface-1'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="font-bold text-ink-primary flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                            pj.status === 'DONE' ? 'bg-status-success-bg text-status-success' : 'bg-status-danger-bg text-status-danger'
                          }`}
                        >
                          {pj.status === 'DONE' ? 'ĐÃ IN LẠI' : `LỖI (${pj.attempts} lần)`}
                        </span>
                        <span>{pj.label}</span>
                      </p>
                      <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
                        {formatDateTime(pj.createdAt)}
                        {pj.error ? ` • ${pj.error}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {pj.status !== 'DONE' && (
                        <>
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => handleRetryPersistent(pj, false)}
                            className="min-h-[44px] px-3 rounded-xl bg-accent hover:bg-accent-hover text-accent-text font-bold cursor-pointer"
                          >
                            In lại
                          </button>
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => handleRetryPersistent(pj, true)}
                            className="min-h-[44px] px-3 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                          >
                            In trình duyệt
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => void deletePersistentPrintJob(pj.id).then(refreshPersistentQueue)}
                        className="min-h-[44px] min-w-[44px] rounded-xl bg-status-danger-bg hover:opacity-90 text-status-danger font-bold cursor-pointer"
                        title="Xóa khỏi hàng đợi"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Kết nối Đa tầng: Local Print Bridge / Cloud Relay (iPad & Android HTTPS) / WebSerial / WebUSB / WebBluetooth / RawBT */}
          <div className="p-3.5 rounded-xl bg-surface-2 border border-border-subtle space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-2 font-bold text-ink-primary cursor-pointer min-h-[44px]">
                  <input
                    type="checkbox"
                    checked={clientCfg.enabled}
                    onChange={(e) => setClientCfg({ ...clientCfg, enabled: e.target.checked })}
                    className="w-4 h-4 accent-[var(--accent-primary)]"
                  />
                  Bật In Không Hộp Thoại (Silent Print)
                </label>
                <select
                  value={clientCfg.transportMode || 'AUTO'}
                  onChange={(e) => setClientCfg({ ...clientCfg, transportMode: e.target.value })}
                  className="min-h-11 px-3 py-1.5 border border-border-strong rounded-xl font-bold bg-surface-1 text-ink-primary"
                >
                  <option value="AUTO">Tự động (Local Bridge → Cloud Relay)</option>
                  <option value="LOCAL_BRIDGE">Local Print Bridge (PC Windows / macOS / Raspberry Pi LAN)</option>
                  <option value="CLOUD_RELAY">Cloud Print Relay (iPad / Android Tablet chạy HTTPS)</option>
                  <option value="WEB_BLUETOOTH">WebBluetooth Trực tiếp (Máy in nhiệt Bluetooth trên Chrome Android/PC)</option>
                  <option value="WEB_SERIAL">WebSerial Trực tiếp (Cáp USB/COM trên Chrome — 0 cài đặt)</option>
                  <option value="WEB_USB">WebUSB Trực tiếp (Cáp USB trên Chrome — 0 cài đặt)</option>
                  <option value="ANDROID_RAWBT">Android RawBT / Sunmi POS Intent (Bluetooth/USB)</option>
                </select>
                {(clientCfg.transportMode === 'AUTO' || clientCfg.transportMode === 'LOCAL_BRIDGE') && (
                  <>
                    <input
                      type="text"
                      value={clientCfg.url}
                      onChange={(e) => setClientCfg({ ...clientCfg, url: e.target.value })}
                      className="min-h-11 px-3 py-1.5 border border-border-strong rounded-xl font-mono-num w-48 bg-surface-1 text-ink-primary"
                      placeholder="http://127.0.0.1:9100"
                    />
                    <input
                      type="password"
                      value={clientCfg.token || ''}
                      onChange={(e) => setClientCfg({ ...clientCfg, token: e.target.value })}
                      className="min-h-11 px-3 py-1.5 border border-border-strong rounded-xl font-mono-num w-44 bg-surface-1 text-ink-primary"
                      placeholder="Bridge Auth Token"
                      title="Token xác thực hiển thị khi khởi chạy Local Print Bridge (X-Print-Bridge-Token)"
                    />
                  </>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleSaveClient}
                  className="min-h-11 px-4 py-1.5 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                >
                  Lưu &amp; Kiểm tra
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle">
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-2 font-semibold text-ink-primary cursor-pointer min-h-[44px]">
                  <input
                    type="checkbox"
                    checked={clientCfg.vietnameseRaster !== false}
                    onChange={(e) =>
                      setClientCfg({ ...clientCfg, vietnameseRaster: e.target.checked })
                    }
                    className="w-4 h-4 accent-[var(--accent-primary)]"
                  />
                  <span>
                    In tiếng Việt có dấu (<b>Raster ESC/POS GS v 0</b>)
                  </span>
                </label>
                <select
                  value={clientCfg.paperWidth || 'K80'}
                  onChange={(e) => setClientCfg({ ...clientCfg, paperWidth: e.target.value })}
                  className="min-h-11 px-2.5 py-1 border border-border-strong rounded-xl font-bold bg-surface-1 text-ink-primary"
                  title="Chọn khổ giấy máy in hóa đơn (K80: 576px / K58: 384px)"
                >
                  <option value="K80">Khổ giấy K80 (80mm • 576px)</option>
                  <option value="K58">Khổ giấy K58 (58mm • 384px)</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-subtle">
              <label className="inline-flex items-center gap-2 font-semibold text-ink-primary cursor-pointer min-h-[44px]">
                <input
                  type="checkbox"
                  checked={Boolean(clientCfg.cloudRelayFallback)}
                  onChange={(e) =>
                    setClientCfg({ ...clientCfg, cloudRelayFallback: e.target.checked })
                  }
                  className="w-4 h-4 accent-[var(--accent-primary)]"
                />
                <span>
                  Tự động chuyển tiếp qua <b>Cloud Print Relay (HTTPS)</b> khi dùng iPad / Android Tablet (không lo chặn Mixed Content!)
                </span>
              </label>

              <div className="flex flex-wrap gap-2">
                {isWebBluetoothSupported() && (
                  <button
                    type="button"
                    onClick={handleConnectWebBluetooth}
                    className="min-h-11 px-3 py-1 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    Ghép máy in Bluetooth (BLE)
                  </button>
                )}
                {isWebSerialSupported() && (
                  <button
                    type="button"
                    onClick={handleConnectWebSerial}
                    className="min-h-11 px-3 py-1 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    Ghép máy in WebSerial (COM/USB)
                  </button>
                )}
                {isWebUsbSupported() && (
                  <button
                    type="button"
                    onClick={handleConnectWebUsb}
                    className="min-h-11 px-3 py-1 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    Ghép máy in WebUSB
                  </button>
                )}
              </div>
            </div>
          </div>

          {!online && (
            <div className="p-4 rounded-xl bg-status-warning-bg border border-border-subtle text-ink-primary space-y-2">
              <p className="font-extrabold text-status-warning">Giải pháp Print Hub đa nền tảng (Windows / macOS / Raspberry Pi / iPad / Android):</p>
              <ul className="list-disc pl-5 space-y-1 text-ink-primary">
                <li>
                  <b>PC Windows:</b> Nhấp đúp <code className="bg-surface-1 px-1.5 py-0.5 rounded border border-border-subtle font-mono-num">local-print-bridge/start-bridge.bat</code> (hoặc <code className="font-mono-num">install-windows-autorun.bat</code> để tự chạy ngầm khi mở máy).
                </li>
                <li>
                  <b>iPad / Android Tablet (LAN Print Hub):</b> Đặt 1 máy tính quầy hoặc <b>Raspberry Pi</b> chạy <code className="bg-surface-1 px-1.5 py-0.5 rounded border border-border-subtle font-mono-num">bash local-print-bridge/start-bridge.sh</code> (kèm <code className="font-mono-num">CLOUD_RELAY_URL</code>) rồi chọn chế độ <b>Cloud Print Relay</b> trên mọi iPad/điện thoại phục vụ.
                </li>
                <li>
                  <b>Android / Chrome không cần PC Hub:</b> Chọn <b>WebBluetooth</b>, <b>WebUSB</b> hoặc <b>Android RawBT</b> ngay phía trên!
                </li>
              </ul>
            </div>
          )}

          {/* Cấu hình 2 máy in độc lập khi Bridge Online */}
          {online && printerCfg && (
            <form onSubmit={handleSavePrinters} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Máy in Bill K80 */}
                <div className="p-4 rounded-xl border border-border-subtle space-y-2.5 bg-surface-2">
                  <h4 className="font-extrabold text-sm text-ink-primary">Máy in Bill K80 (ESC/POS + RJ11)</h4>
                  <div>
                    <label className="block font-bold text-ink-secondary mb-1">Chế độ kết nối</label>
                    <select
                      value={printerCfg.receiptPrinter.mode}
                      onChange={(e) =>
                        setPrinterCfg({
                          ...printerCfg,
                          receiptPrinter: { ...printerCfg.receiptPrinter, mode: e.target.value },
                        })
                      }
                      className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-lg bg-surface-1 text-ink-primary font-semibold"
                    >
                      <option value="SIMULATOR">Simulator (Test không cần máy in thật)</option>
                      <option value="LAN_TCP">Máy in mạng LAN (TCP Raw Port 9100)</option>
                      <option value="WINDOWS_SHARE">Máy in USB chia sẻ Windows (\\localhost\Share)</option>
                    </select>
                  </div>
                  {printerCfg.receiptPrinter.mode === 'LAN_TCP' && (
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="IP máy in (VD 192.168.1.200)"
                        value={printerCfg.receiptPrinter.host || ''}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            receiptPrinter: { ...printerCfg.receiptPrinter, host: e.target.value },
                          })
                        }
                        className="col-span-2 min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                      />
                      <input
                        type="number"
                        value={printerCfg.receiptPrinter.port || 9100}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            receiptPrinter: { ...printerCfg.receiptPrinter, port: Number(e.target.value) },
                          })
                        }
                        className="min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                      />
                    </div>
                  )}
                  {printerCfg.receiptPrinter.mode === 'WINDOWS_SHARE' && (
                    <input
                      type="text"
                      placeholder="Tên Share Windows (VD: XP-80C)"
                      value={printerCfg.receiptPrinter.shareName || ''}
                      onChange={(e) =>
                        setPrinterCfg({
                          ...printerCfg,
                          receiptPrinter: { ...printerCfg.receiptPrinter, shareName: e.target.value },
                        })
                      }
                      className="w-full min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                    />
                  )}
                  <div className="flex flex-col gap-1.5 pt-1">
                    <label className="inline-flex items-center gap-2 font-semibold text-ink-primary cursor-pointer min-h-[36px]">
                      <input
                        type="checkbox"
                        checked={printerCfg.receiptPrinter.autoCut !== false}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            receiptPrinter: { ...printerCfg.receiptPrinter, autoCut: e.target.checked },
                          })
                        }
                        className="accent-[var(--accent-primary)]"
                      />
                      Tự động cắt giấy sau khi in (GS V 66)
                    </label>
                    <label className="inline-flex items-center gap-2 font-semibold text-ink-primary cursor-pointer min-h-[36px]">
                      <input
                        type="checkbox"
                        checked={printerCfg.receiptPrinter.kickDrawerOnCash !== false}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            receiptPrinter: { ...printerCfg.receiptPrinter, kickDrawerOnCash: e.target.checked },
                          })
                        }
                        className="accent-[var(--accent-primary)]"
                      />
                      Tự động mở két tiền RJ11 khi thu Tiền mặt
                    </label>
                  </div>
                </div>

                {/* Máy in Tem 50x30mm */}
                <div className="p-4 rounded-xl border border-border-subtle space-y-2.5 bg-surface-2">
                  <h4 className="font-extrabold text-sm text-ink-primary">Máy in Tem Cốc 50×30mm (TSPL2)</h4>
                  <div>
                    <label className="block font-bold text-ink-secondary mb-1">Chế độ kết nối</label>
                    <select
                      value={printerCfg.labelPrinter.mode}
                      onChange={(e) =>
                        setPrinterCfg({
                          ...printerCfg,
                          labelPrinter: { ...printerCfg.labelPrinter, mode: e.target.value },
                        })
                      }
                      className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-lg bg-surface-1 text-ink-primary font-semibold"
                    >
                      <option value="SIMULATOR">Simulator (Test không cần máy in thật)</option>
                      <option value="LAN_TCP">Máy in tem mạng LAN (TCP Port 9100)</option>
                      <option value="WINDOWS_SHARE">Máy in tem USB chia sẻ Windows (\\localhost\Share)</option>
                    </select>
                  </div>
                  {printerCfg.labelPrinter.mode === 'LAN_TCP' && (
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="IP máy in tem"
                        value={printerCfg.labelPrinter.host || ''}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            labelPrinter: { ...printerCfg.labelPrinter, host: e.target.value },
                          })
                        }
                        className="col-span-2 min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                      />
                      <input
                        type="number"
                        value={printerCfg.labelPrinter.port || 9100}
                        onChange={(e) =>
                          setPrinterCfg({
                            ...printerCfg,
                            labelPrinter: { ...printerCfg.labelPrinter, port: Number(e.target.value) },
                          })
                        }
                        className="min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                      />
                    </div>
                  )}
                  {printerCfg.labelPrinter.mode === 'WINDOWS_SHARE' && (
                    <input
                      type="text"
                      placeholder="Tên Share Windows (VD: XP-350B)"
                      value={printerCfg.labelPrinter.shareName || ''}
                      onChange={(e) =>
                        setPrinterCfg({
                          ...printerCfg,
                          labelPrinter: { ...printerCfg.labelPrinter, shareName: e.target.value },
                        })
                      }
                      className="w-full min-h-[44px] px-2.5 py-2 border border-border-strong bg-surface-1 text-ink-primary rounded-lg font-mono-num"
                    />
                  )}
                  <p className="text-[11px] text-ink-secondary">
                    Hỗ trợ tách 1 đơn N ly thành N tem độc lập (Xprinter XP-350B / XP-365B / Gprinter / HPRT).
                  </p>
                </div>
              </div>

              <div className="p-3.5 rounded-xl border border-border-subtle bg-surface-2 space-y-1.5">
                <label className="block font-extrabold text-xs text-ink-primary">
                  Danh sách Origin HTTPS được phép kết nối CORS (phân tách bằng dấu phẩy)
                </label>
                <input
                  type="text"
                  value={(printerCfg.security?.allowedOrigins || []).join(', ')}
                  onChange={(e) =>
                    setPrinterCfg({
                      ...printerCfg,
                      security: {
                        ...(printerCfg.security || {}),
                        allowedOrigins: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      },
                    })
                  }
                  placeholder="https://*.vercel.app, https://pos.tenquancuaban.vn"
                  className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-lg font-mono-num text-xs bg-surface-1 text-ink-primary"
                />
                <p className="text-[11px] text-ink-secondary">
                  Localhost / 127.0.0.1 luôn tự động được phép. Mọi domain lạ ngoài danh sách sẽ bị chặn 403.
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleTestReceipt}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    In thử Bill K80
                  </button>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleTestLabels}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    In thử Tem 50×30
                  </button>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={handleNoSaleKick}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    Mở két (No-Sale • Có Log)
                  </button>
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="min-h-[44px] px-5 py-2 rounded-xl btn btn-primary font-extrabold"
                >
                  Lưu cấu hình máy in
                </button>
              </div>
            </form>
          )}

          {/* Hàng đợi lệnh in gần đây & In lại khi kẹt giấy */}
          {online && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="font-extrabold text-sm text-ink-primary">
                  Hàng đợi lệnh in gần đây (<span className="font-mono-num">{jobs.length}</span>)
                </h4>
                <button
                  type="button"
                  onClick={() => void refreshBridge()}
                  className="min-h-[36px] text-accent font-bold hover:underline cursor-pointer"
                >
                  Làm mới
                </button>
              </div>
              {jobs.length === 0 ? (
                <p className="text-ink-muted italic py-4 text-center border border-border-subtle rounded-xl bg-surface-2">
                  Chưa có lệnh in nào trong phiên này — bấm &ldquo;In thử Bill K80&rdquo; để kiểm tra!
                </p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {jobs.map((j) => (
                    <div key={j.id} className="p-3 rounded-xl border border-border-subtle bg-surface-2 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                              j.status === 'DONE'
                                ? 'bg-status-success-bg text-status-success'
                                : 'bg-status-danger-bg text-status-danger'
                            }`}
                          >
                            {j.status}
                          </span>
                          <span className="font-bold text-ink-primary">
                            <span className="font-mono-num">#{j.id}</span> • {j.label}
                          </span>
                          <span className="text-[10px] text-ink-muted font-mono-num">
                            {j.transport} ({j.bytes || 0}B)
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setExpandedJobId(expandedJobId === j.id ? null : j.id)}
                            className="min-h-[36px] px-2.5 py-1 rounded bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer"
                          >
                            {expandedJobId === j.id ? 'Ẩn' : 'Xem lệnh'}
                          </button>
                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => handleRetryJob(j.id)}
                            className="min-h-[36px] px-2.5 py-1 rounded bg-accent hover:bg-accent-hover text-accent-text font-bold cursor-pointer"
                          >
                            In lại
                          </button>
                        </div>
                      </div>
                      {j.error && <p className="text-status-danger font-semibold">Lỗi: {j.error}</p>}
                      {expandedJobId === j.id && j.previewText && (
                        <pre className="p-2.5 rounded-lg bg-surface-3 text-ink-primary border border-border-subtle font-mono-num text-[11px] overflow-x-auto whitespace-pre-wrap">
                          {j.previewText}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <ConfirmPinModal
        open={noSaleModalOpen}
        mode="input"
        title="Mở két tiền không bán hàng (No-Sale RJ11)"
        message="Nhập lý do mở két tiền không bán hàng (bắt buộc ghi Audit Log):"
        placeholder="VD: Đổi tiền lẻ đầu ca..."
        minLength={3}
        confirmText="Mở két & Ghi Log"
        onConfirm={executeNoSaleKick}
        onCancel={() => setNoSaleModalOpen(false)}
      />
    </div>
  )
}
