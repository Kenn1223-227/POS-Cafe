import { useState, useEffect, useRef } from 'react'
import { formatVND } from '../../utils/format'
import { computeFrontendInvoiceTotals } from '../../utils/invoiceTotals'

// [P1] Customer Facing Display (Màn hình phụ khách hàng — tự hiển thị số tiền còn lại & xác nhận VietQR tự động)
export default function CfdPage() {
  const [state, setState] = useState({
    tableName: 'Xin chào Quý khách!',
    customer: null,
    cart: [],
    activeInvoice: null,
    total: 0,
    paidAmount: 0,
    remainingAmount: 0,
    vietQrUrl: null,
    transferMemo: '',
  })
  const [celebration, setCelebration] = useState(null) // { amount, message }
  const timerRef = useRef(null)

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('pos_cfd_channel')
    channel.onmessage = (event) => {
      if (event.data?.type === 'CFD_UPDATE') {
        setState(event.data)
      } else if (event.data?.type === 'CFD_PAID_SUCCESS') {
        setCelebration({
          amount: event.data.amount,
          message: event.data.message || 'Thanh toán thành công!',
        })
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => setCelebration(null), 6000)
      }
    }
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      channel.close()
    }
  }, [])

  const items = state.activeInvoice
    ? (state.activeInvoice.danhSachMon || []).filter((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy')
    : state.cart || []

  const computedTotals = computeFrontendInvoiceTotals({
    activeInvoice: state.activeInvoice,
    cart: state.cart,
    orderType: state.orderType,
    promoPreview: state.promoPreview,
    feeConfig: state.feeConfig,
  })
  const subtotal = state.subtotal ?? computedTotals.tamTinhMon
  const discountAmount = Number(state.discountAmount ?? state.promoPreview?.tongGiamGia ?? computedTotals.tongGiamGia ?? 0)
  const phiPhucVuPhanTram = Number(state.phiPhucVuPhanTram ?? computedTotals.phiPhucVuPhanTram ?? 0)
  const tienPhiPhucVu = Number(state.tienPhiPhucVu ?? computedTotals.tienPhiPhucVu ?? 0)
  const phiDongGoi = Number(state.phiDongGoi ?? computedTotals.phiDongGoi ?? 0)
  const cachTinhThue = String(state.cachTinhThue ?? computedTotals.cachTinhThue ?? 'INCLUDED').toUpperCase()
  const thueVATPhanTram = Number(state.thueVATPhanTram ?? computedTotals.thueVATPhanTram ?? 0)
  const tienThueVAT = Number(state.tienThueVAT ?? computedTotals.tienThueVAT ?? 0)
  const tienLamTron = Number(state.tienLamTron ?? computedTotals.tienLamTron ?? 0)
  const totalAmount = state.total !== undefined && state.total !== null ? Number(state.total) : computedTotals.tongPhaiTra
  const paidAmount = Number(state.paidAmount ?? computedTotals.daThanhToan ?? 0)
  const amountDue =
    state.remainingAmount !== undefined && state.remainingAmount !== null
      ? Number(state.remainingAmount)
      : totalAmount

  return (
    <div data-theme="dark" className="min-h-screen bg-surface-1 text-ink-primary flex flex-col relative">
      {/* Banner chúc mừng khi VietQR / Thu ngân thanh toán hoàn tất */}
      {celebration && (
        <div className="fixed inset-0 z-50 bg-surface-1/95 backdrop-blur-sm flex flex-col items-center justify-center text-center p-8 space-y-4">
          <div className="w-24 h-24 rounded-full bg-status-success-bg border-2 border-status-success text-status-success flex items-center justify-center shadow-lg">
            <svg className="w-12 h-12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
            </svg>
          </div>
          <h2 className="font-display text-4xl font-bold text-status-success">ĐÃ NHẬN THANH TOÁN!</h2>
          <p className="font-mono-num text-3xl font-extrabold text-ink-primary">{formatVND(celebration.amount)}</p>
          <p className="text-lg text-ink-primary">{celebration.message}</p>
          <p className="text-sm text-ink-secondary pt-4">Cảm ơn Quý khách! Đồ uống đang được pha chế...</p>
        </div>
      )}

      <header className="px-8 py-5 bg-surface-2 border-b border-border-subtle flex items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-ink-primary">QUÁN CÀ PHÊ POS</h1>
          <p className="text-sm text-ink-secondary">{state.tableName}</p>
        </div>
        {state.customer && (
          <div className="bg-accent-soft border border-border-strong px-4 py-2 rounded-xl text-right">
            <p className="text-sm font-bold text-accent-soft-text">Xin chào, {state.customer.tenKH}</p>
            <p className="text-xs text-ink-primary font-mono-num inline-flex items-center gap-1 justify-end">
              <svg className="w-3.5 h-3.5 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" />
              </svg>
              {state.customer.diemTichLuy || 0} điểm tích lũy
            </p>
          </div>
        )}
      </header>

      <main className="flex-1 grid grid-cols-1 md:grid-cols-12 gap-6 p-8">
        <div className="md:col-span-7 bg-surface-2 rounded-2xl p-6 border border-border-subtle flex flex-col">
          <h2 className="font-display text-lg font-bold text-accent-soft-text border-b border-border-subtle pb-3 mb-4 flex items-center gap-2">
            <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 0 0 2.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 0 0-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75 2.25 2.25 0 0 0-.1-.664m-5.8 0A2.251 2.251 0 0 1 13.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25Z" />
            </svg>
            Chi tiết đơn hàng của bạn
          </h2>
          {items.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-ink-muted space-y-3 py-12">
              <svg className="w-14 h-14 text-ink-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8Zm4-5v2m4-2v2m4-2v2" />
              </svg>
              <p className="font-display text-xl font-bold text-ink-primary">Chúc Quý khách một ngày tuyệt vời!</p>
              <p className="text-sm text-ink-secondary">Mời Quý khách chọn đồ uống tại quầy</p>
            </div>
          ) : (
            <div className="flex-1 overflow-y-auto divide-y divide-border-subtle">
              {items.map((m, idx) => (
                <div key={m.maCTHD || m.cartKey || idx} className="py-3 flex justify-between items-center gap-4">
                  <div>
                    <p className="text-base font-bold text-ink-primary">
                      {m.tenMon} ({m.kichThuoc}) <span className="font-mono-num">× {m.soLuong}</span>
                    </p>
                    {(m.modifiersSnapshot?.length > 0 || m.modifiers?.length > 0) && (
                      <p className="text-xs text-ink-secondary">
                        •{' '}
                        {(m.modifiersSnapshot || m.modifiers)
                          .map((mod) => {
                            const lbl = mod.tenInNgan || mod.tenOption || ''
                            const mQty = Number(mod.qty ?? mod.soLuong ?? 1)
                            return lbl ? (mQty > 1 ? `${lbl} x${mQty}` : lbl) : ''
                          })
                          .filter(Boolean)
                          .join(', ')}
                      </p>
                    )}
                    {m.toppings?.length > 0 && (
                      <p className="text-xs text-accent-soft-text">
                        + {m.toppings.map((t) => t.tenTopping).join(', ')}
                      </p>
                    )}
                    {m.ghiChu && <p className="text-xs text-ink-muted italic">{m.ghiChu}</p>}
                  </div>
                  <span className="font-mono-num text-base font-extrabold text-status-success shrink-0">
                    {formatVND(
                      m.thanhTien ??
                        (Number(m.donGia) +
                          Number(m.giaModifiers || 0) +
                          (m.toppings || []).reduce(
                            (s, t) => s + Number(t.donGia) * Number(t.soLuongMoiLy ?? t.soLuong ?? 1),
                            0
                          )) *
                          Number(m.soLuong)
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="border-t border-border-subtle pt-4 mt-4 space-y-1.5">
            {items.length > 0 && (tienPhiPhucVu > 0 || phiDongGoi > 0 || tienThueVAT > 0 || discountAmount > 0) && (
              <div className="flex justify-between text-sm text-ink-secondary">
                <span>Tạm tính:</span>
                <span className="font-mono-num">{formatVND(subtotal)}</span>
              </div>
            )}
            {discountAmount > 0 && (
              <div className="flex justify-between text-sm text-accent-soft-text font-bold">
                <span>Giảm giá khuyến mãi / điểm:</span>
                <span className="font-mono-num">-{formatVND(discountAmount)}</span>
              </div>
            )}
            {tienPhiPhucVu > 0 && (
              <div className="flex justify-between text-sm text-ink-secondary">
                <span>Phí phục vụ ({phiPhucVuPhanTram}%):</span>
                <span className="font-mono-num">+{formatVND(tienPhiPhucVu)}</span>
              </div>
            )}
            {phiDongGoi > 0 && (
              <div className="flex justify-between text-sm text-ink-secondary">
                <span>Phí đóng gói:</span>
                <span className="font-mono-num">+{formatVND(phiDongGoi)}</span>
              </div>
            )}
            {tienThueVAT > 0 && (
              <div className="flex justify-between text-sm text-ink-secondary">
                <span>
                  Thuế VAT ({thueVATPhanTram}% • {cachTinhThue === 'EXCLUDED' ? '+VAT' : 'Đã gồm VAT'}):
                </span>
                <span className="font-mono-num">
                  {cachTinhThue === 'EXCLUDED' ? `+${formatVND(tienThueVAT)}` : formatVND(tienThueVAT)}
                </span>
              </div>
            )}
            {tienLamTron !== 0 && (
              <div className="flex justify-between text-sm text-ink-muted">
                <span>Làm tròn:</span>
                <span className="font-mono-num">
                  {tienLamTron > 0 ? `+${formatVND(tienLamTron)}` : formatVND(tienLamTron)}
                </span>
              </div>
            )}
            {paidAmount > 0 && (
              <>
                <div className="flex justify-between text-sm text-ink-secondary">
                  <span>Tổng hóa đơn:</span>
                  <span className="font-mono-num">{formatVND(totalAmount)}</span>
                </div>
                <div className="flex justify-between text-sm text-status-success font-bold">
                  <span>Đã thanh toán trước:</span>
                  <span className="font-mono-num">-{formatVND(paidAmount)}</span>
                </div>
              </>
            )}
            <div className="flex items-center justify-between pt-2">
              <span className="text-lg font-bold text-ink-primary">
                {paidAmount > 0 ? 'CÒN LẠI CẦN THANH TOÁN' : 'TỔNG THANH TOÁN'}
              </span>
              <span className="font-mono-num text-3xl font-black text-accent" data-testid="cfd-amount-due">
                {formatVND(amountDue)}
              </span>
            </div>
          </div>
        </div>

        <div className="md:col-span-5 bg-surface-2 rounded-2xl p-6 border border-border-subtle flex flex-col items-center justify-center text-center space-y-4">
          {state.vietQrUrl && state.activeInvoice?.maHoaDon && amountDue > 0 ? (
            <>
              <span className="px-4 py-1.5 rounded-full bg-status-success-bg text-status-success font-bold text-xs inline-flex items-center gap-1.5">
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 4.875c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5A1.125 1.125 0 0 1 3.75 9.375v-4.5ZM3.75 14.625c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5a1.125 1.125 0 0 1-1.125-1.125v-4.5ZM13.5 4.875c0-.621.504-1.125 1.125-1.125h4.5c.621 0 1.125.504 1.125 1.125v4.5c0 .621-.504 1.125-1.125 1.125h-4.5A1.125 1.125 0 0 1 13.5 9.375v-4.5Z" />
                </svg>
                QUÉT MÃ VIETQR — TỰ ĐỘNG XÁC NHẬN
              </span>
              <div className="bg-[#FFFFFF] p-4 rounded-2xl shadow-md">
                <img src={state.vietQrUrl} alt="VietQR" className="w-64 h-64 object-contain" />
              </div>
              <p className="font-mono-num text-2xl font-black text-ink-primary">{formatVND(amountDue)}</p>
              {state.transferMemo && (
                <p className="text-xs text-ink-secondary">
                  Nội dung CK: <b className="text-accent-soft-text font-mono-num">{state.transferMemo}</b>
                </p>
              )}
            </>
          ) : (
            <div className="space-y-3 text-ink-secondary flex flex-col items-center">
              <svg className="w-12 h-12 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 0 1 1.04 0l2.125 5.111a.563.563 0 0 0 .475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 0 0-.182.557l1.285 5.385a.562.562 0 0 1-.84.61l-4.725-2.885a.562.562 0 0 0-.586 0L6.982 20.54a.562.562 0 0 1-.84-.61l1.285-5.386a.562.562 0 0 0-.182-.557l-4.204-3.602a.562.562 0 0 1 .321-.988l5.518-.442a.563.563 0 0 0 .475-.345L11.48 3.5Z" />
              </svg>
              <h3 className="font-display text-xl font-bold text-accent-soft-text">Tích điểm thành viên</h3>
              <p className="text-sm max-w-xs text-ink-secondary">
                Đọc 4 số cuối số điện thoại cho thu ngân để tích ngay 1 điểm cho mỗi 10.000đ chi tiêu!
              </p>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
