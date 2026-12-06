import { useState } from 'react'
import toast from 'react-hot-toast'
import { formatDateTime, formatVND } from '../../../utils/format'
import { printCupLabels50x30, printReceiptK80 } from '../../../utils/printHelper'
import { getOrCreatePosDeviceId } from '../../../offline/offlineDb'
import { orderService } from '../../../services/orderService'
import ConfirmPinModal from '../../../components/ConfirmPinModal'

const STATUS_BADGE = {
  PENDING: { text: 'Chờ mạng', cls: 'bg-status-warning-bg text-status-warning border border-border-subtle' },
  SYNCING: { text: 'Đang đẩy...', cls: 'bg-accent-soft text-accent-soft-text border border-border-subtle' },
  FAILED: { text: 'Lỗi xung đột', cls: 'bg-status-danger-bg text-status-danger border border-border-subtle' },
}

const JOB_TYPE_LABEL = {
  QUICK_CHECKOUT: 'Thu nhanh',
  ORDER_CREATE: 'Order bàn',
  INVOICE_PAY: 'Thanh toán bàn',
}

export default function OfflineQueueModal({
  isOpen,
  onClose,
  isOnline,
  jobs = [],
  syncing = false,
  cacheUpdatedAt,
  onSyncNow,
  onDeleteJob,
  thuNgan = '',
}) {
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [verifyingPin, setVerifyingPin] = useState(false)
  if (!isOpen) return null

  const handleConfirmDeleteWithPin = async (pin) => {
    if (!deleteTarget || verifyingPin) return
    if (!isOnline) {
      toast.error('Cần có kết nối mạng để xác thực mã PIN Quản lý & ghi Audit Log trước khi xóa đơn Offline!')
      return
    }
    setVerifyingPin(true)
    try {
      const refCode = deleteTarget.payload?.offlineClientId || deleteTarget.localInvoice?.maHoaDon || String(deleteTarget.id)
      const res = await orderService.verifyManagerPin({
        managerPin: pin,
        action: 'OFFLINE_QUEUE_ITEM_DELETED',
        lyDo: `Xóa đơn Offline ${refCode} (${formatVND(deleteTarget.totalAmount)}) khỏi hàng đợi`,
        details: {
          jobId: deleteTarget.id,
          offlineClientId: refCode,
          jobType: deleteTarget.type,
          totalAmount: Number(deleteTarget.totalAmount || 0),
          deviceId: getOrCreatePosDeviceId(),
        },
      })
      if (!res?.ok) {
        toast.error('Mã PIN Quản lý không hợp lệ!')
        return
      }
      await onDeleteJob(deleteTarget.id)
      setDeleteTarget(null)
    } catch {
      // Interceptor hiển thị thông báo lỗi PIN sai / bị khóa rate-limit
    } finally {
      setVerifyingPin(false)
    }
  }

  const totalQueuedAmount = jobs.reduce((s, j) => s + Number(j.totalAmount || 0), 0)
  const deviceId = getOrCreatePosDeviceId()

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-2xl w-full p-5 shadow-2xl space-y-4 max-h-[88vh] flex flex-col">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M8.288 15.038a5.25 5.25 0 017.424 0M5.106 11.856c3.807-3.808 9.98-3.808 13.788 0M1.924 8.674c5.565-5.565 14.587-5.565 20.152 0M12.53 18.22l-.53.53-.53-.53a.75.75 0 011.06 0z" />
              </svg>
              <span>Hàng Đợi Offline Outbox (IndexedDB)</span>
            </h3>
            <p className="text-xs text-ink-secondary">
              Trạng thái: {isOnline ? <b className="text-status-success">Đã có mạng</b> : <b className="text-status-danger">Đang mất mạng</b>}
              {' • '}Mã máy POS: <code className="font-bold font-mono-num text-ink-primary">{deviceId}</code>
              {cacheUpdatedAt && <> • Cache Menu/KM/KH lúc: <span className="font-mono-num">{formatDateTime(cacheUpdatedAt)}</span></>}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle text-ink-primary font-bold cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        <div className="bg-surface-2 border border-border-subtle rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div>
            <p className="font-bold text-ink-primary">
              Đang chờ đồng bộ: <b className="font-mono-num">{jobs.length} đơn</b> • Tổng giá trị: <b className="text-accent font-mono-num">{formatVND(totalQueuedAmount)}</b>
            </p>
            <p className="text-[11px] text-ink-secondary">
              Mọi đơn đều gắn <code>Idempotency-Key</code> &amp; mã <code className="font-mono-num">OFF-{deviceId}-YYYYMMDD-ULID</code> duy nhất — chống trùng 100% giữa nhiều máy POS.
            </p>
          </div>
          <button
            type="button"
            disabled={!isOnline || syncing || jobs.length === 0}
            onClick={() => onSyncNow(true)}
            className="min-h-[44px] px-4 btn btn-primary font-extrabold rounded-xl"
          >
            {syncing ? 'Đang đồng bộ...' : 'Đồng bộ tất cả ngay'}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
          {jobs.length === 0 ? (
            <div className="py-12 text-center text-ink-muted text-xs space-y-2">
              <svg className="w-8 h-8 mx-auto text-status-success" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <p className="font-semibold text-ink-secondary">Toàn bộ đơn hàng đã được đồng bộ lên máy chủ!</p>
            </div>
          ) : (
            jobs.map((job) => {
              const badge = STATUS_BADGE[job.status] || STATUS_BADGE.PENDING
              return (
                <div
                  key={job.id}
                  className="p-3.5 rounded-xl border border-border-subtle bg-surface-2 space-y-2 text-xs shadow-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-extrabold text-sm text-ink-primary">
                        <span className="font-mono-num">{job.payload?.offlineClientId || job.localInvoice?.maHoaDon}</span> • {job.tableName}{' '}
                        <span className="text-xs font-semibold text-ink-secondary">
                          ({JOB_TYPE_LABEL[job.type] || 'Đơn Offline'})
                        </span>
                      </p>
                      <p className="text-[11px] text-ink-secondary">
                        Tạo lúc: <span className="font-mono-num">{formatDateTime(job.createdAt)}</span> •{' '}
                        <span className="font-mono-num">{job.localInvoice?.danhSachMon?.reduce((s, m) => s + Number(m.soLuong), 0) || 0}</span> ly
                        {job.payload?.maCaThuNganGoc && <> • Ca gốc <span className="font-mono-num">#{job.payload.maCaThuNganGoc}</span></>}
                      </p>
                    </div>
                    <div className="text-right space-y-1">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-extrabold ${badge.cls}`}>
                        {badge.text}
                      </span>
                      <p className="font-black font-mono-num text-accent text-sm">{formatVND(job.totalAmount)}</p>
                    </div>
                  </div>

                  {job.lastError && (
                    <div className="p-2 rounded-lg bg-status-danger-bg border border-border-strong text-status-danger font-semibold text-[11px]">
                      {job.lastError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1 border-t border-border-subtle">
                    <button
                      type="button"
                      onClick={() =>
                        printReceiptK80(job.localInvoice, { laDonOffline: true, thuNgan })
                      }
                      className="min-h-[44px] px-3 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer transition-colors"
                    >
                      In Bill
                    </button>
                    {job.type !== 'INVOICE_PAY' && (
                      <button
                        type="button"
                        onClick={() => printCupLabels50x30(job.localInvoice)}
                        className="min-h-[44px] px-3 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer transition-colors"
                      >
                        In Tem
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(job)}
                      className="min-h-[44px] px-3 py-1.5 rounded-lg bg-status-danger-bg hover:opacity-90 font-bold text-status-danger cursor-pointer transition-opacity"
                    >
                      Xóa
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
      <ConfirmPinModal
        open={Boolean(deleteTarget)}
        mode="pin"
        showKeypad
        minLength={4}
        danger
        title="Xác thực PIN Quản lý — Xóa đơn Offline"
        message={
          deleteTarget
            ? `Nhập mã PIN Quản lý / Ca trưởng để xóa đơn offline ${deleteTarget.payload?.offlineClientId || deleteTarget.localInvoice?.maHoaDon} (${formatVND(deleteTarget.totalAmount)}) khỏi hàng đợi.\nThao tác sẽ được ghi vào Nhật ký Kiểm toán (Audit Log).`
            : ''
        }
        placeholder="Nhập PIN Quản lý (4–6 số)"
        confirmText={verifyingPin ? 'Đang xác thực PIN...' : 'Xác nhận PIN & Xóa'}
        onConfirm={handleConfirmDeleteWithPin}
        onCancel={() => {
          if (!verifyingPin) setDeleteTarget(null)
        }}
      />
    </div>
  )
}
