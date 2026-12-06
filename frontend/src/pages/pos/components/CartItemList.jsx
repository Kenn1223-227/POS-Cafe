import { memo } from 'react'
import { formatVND } from '../../../utils/format'

function calcCartItemTotal(item) {
  const tpPerCup = (item.toppings || []).reduce(
    (s, t) => s + Number(t.donGia) * Number(t.soLuongMoiLy ?? t.soLuong ?? 1),
    0
  )
  const modPerCup = Number(item.giaModifiers || 0)
  return (Number(item.donGia) + modPerCup + tpPerCup) * Number(item.soLuong)
}

const CartItemList = memo(function CartItemList({
  cart,
  onUpdateQty,
  onUpdateNote,
  onSplitItem,
  onCloneItem,
  onEditItem,
  onToggleTakeaway,
  onToggleHoldCourse,
  onRemoveItem,
}) {
  return (
    <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 max-h-[290px]">
      {cart.length === 0 ? (
        <div className="text-center py-7 text-ink-muted text-xs">
          Chạm thẳng thẻ món để thêm nhanh 1 chạm (Smart Default), hoặc bấm <b>Tùy</b> để chọn Đường/Đá/Sữa/Topping
        </div>
      ) : (
        cart.map((item, idx) => (
          <div
            key={item.cartKey || idx}
            className="p-3 rounded-lg bg-surface-1 border border-border-subtle space-y-2 text-xs"
          >
            <div className="flex justify-between items-start gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-bold text-ink-primary text-sm">
                    {item.tenMon}{' '}
                    <span className="text-accent font-bold">({item.kichThuoc})</span>
                  </span>
                  {item.isTakeaway && (
                    <span className="px-1.5 py-0.5 rounded bg-accent-soft text-accent-soft-text text-[10px] font-bold">
                      MANG VỀ
                    </span>
                  )}
                  {item.fireStatus === 'HELD' && (
                    <span className="px-1.5 py-0.5 rounded bg-status-warning-bg text-status-warning text-[10px] font-bold font-mono-num">
                      COURSE {item.courseNo || 2}
                    </span>
                  )}
                </div>
                {item.modifiers?.length > 0 && (
                  <p className="text-[11px] text-ink-secondary font-medium">
                    {item.modifiers.map((m) => `${m.tenInNgan || m.tenOption}${m.qty > 1 ? ` x${m.qty}` : ''}`).join(' • ')}
                  </p>
                )}
                {item.toppings?.length > 0 && (
                  <p className="text-[11px] text-accent font-medium">
                    + {item.toppings.map((t) => `${t.tenTopping} x${t.soLuongMoiLy ?? t.soLuong ?? 1}/ly`).join(', ')}
                  </p>
                )}
              </div>
              <span className="font-bold font-mono-num text-ink-primary shrink-0 text-sm">
                {formatVND(calcCartItemTotal(item))}
              </span>
            </div>

            {/* Thanh thao tác nhanh 1 chạm: Tùy chỉnh / Tách 1 / +1 giống / Mang về / Chờ ra sau */}
            <div className="flex flex-wrap items-center gap-1.5">
              {onEditItem && (
                <button
                  type="button"
                  onClick={() => onEditItem(idx, item)}
                  className="min-h-11 px-2.5 py-1.5 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer inline-flex items-center gap-1"
                >
                  <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-9.75 0h9.75" />
                  </svg>
                  <span>Tùy chỉnh</span>
                </button>
              )}
              {item.soLuong >= 2 && onSplitItem && (
                <button
                  type="button"
                  onClick={() => onSplitItem(idx)}
                  className="min-h-11 px-2.5 py-1.5 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer inline-flex items-center gap-1"
                  title="Tách 1 ly ra thành dòng riêng và mở bảng tùy chỉnh Đường/Đá/Topping"
                >
                  <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M7.5 3.75H6A2.25 2.25 0 0 0 3.75 6v1.5M16.5 3.75H18A2.25 2.25 0 0 1 20.25 6v1.5m0 9V18A2.25 2.25 0 0 1 18 20.25h-1.5m-9 0H6A2.25 2.25 0 0 1 3.75 18v-1.5M12 7.5v9m-4.5-4.5h9" />
                  </svg>
                  <span>Tách 1</span>
                </button>
              )}
              {onCloneItem && (
                <button
                  type="button"
                  onClick={() => onCloneItem(idx)}
                  className="min-h-11 px-2.5 py-1.5 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-[11px] cursor-pointer inline-flex items-center gap-1"
                  title="Nhân bản nguyên Size + Modifiers + Toppings sang dòng mới để đổi nhanh 1 thuộc tính"
                >
                  <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75" />
                  </svg>
                  <span>+1 giống</span>
                </button>
              )}
              {onToggleTakeaway && (
                <button
                  type="button"
                  onClick={() => onToggleTakeaway(idx)}
                  className={`min-h-11 px-2.5 py-1.5 rounded-lg font-semibold text-[11px] cursor-pointer border inline-flex items-center gap-1 ${
                    item.isTakeaway
                      ? 'bg-accent text-accent-text border-accent'
                      : 'bg-surface-2 hover:bg-surface-3 border-border-strong text-ink-primary'
                  }`}
                  title="Đánh dấu ly mang về (tự cộng phí đóng gói & trừ vật tư ly/nắp/ống hút)"
                >
                  <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 10.5V6a3.75 3.75 0 1 0-7.5 0v4.5m11.356-1.993 1.263 12c.07.665-.45 1.243-1.119 1.243H4.25a1.125 1.125 0 0 1-1.12-1.243l1.264-12A1.125 1.125 0 0 1 5.513 7.5h12.974c.576 0 1.059.435 1.119 1.007Z" />
                  </svg>
                  <span>Mang về</span>
                </button>
              )}
              {onToggleHoldCourse && (
                <button
                  type="button"
                  onClick={() => onToggleHoldCourse(idx)}
                  className={`min-h-11 px-2.5 py-1.5 rounded-lg font-semibold text-[11px] cursor-pointer border inline-flex items-center gap-1 ${
                    item.fireStatus === 'HELD'
                      ? 'bg-status-warning-bg text-status-warning border-status-warning'
                      : 'bg-surface-2 hover:bg-surface-3 border-border-strong text-ink-primary'
                  }`}
                  title="Hẹn giờ ra món (Course 2 — chờ báo bếp)"
                >
                  <span>C2</span>
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              <input
                type="text"
                value={item.ghiChu || ''}
                onChange={(e) => onUpdateNote(idx, e.target.value)}
                placeholder="Ghi chú (Đá / Đường...)"
                className="flex-1 min-h-[44px] px-3 py-1.5 bg-surface-2 text-ink-primary border border-border-strong rounded-lg text-xs outline-none focus:border-accent"
              />
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => onUpdateQty(idx, item.soLuong - 1)}
                  className="min-w-[44px] min-h-[44px] rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-base cursor-pointer active:translate-y-[1px]"
                >
                  −
                </button>
                <span className="w-7 text-center font-bold font-mono-num text-sm text-ink-primary">
                  {item.soLuong}
                </span>
                <button
                  type="button"
                  onClick={() => onUpdateQty(idx, item.soLuong + 1)}
                  className="min-w-[44px] min-h-[44px] rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-base cursor-pointer active:translate-y-[1px]"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveItem(idx)}
                  aria-label="Xóa món"
                  className="min-w-[44px] min-h-[44px] rounded-lg bg-status-danger-bg hover:bg-status-danger/20 text-status-danger font-bold cursor-pointer inline-flex items-center justify-center active:translate-y-[1px]"
                >
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  )
})

export default CartItemList
