import { useState, useMemo, useRef, memo } from 'react'
import { formatVND } from '../../../utils/format'
import { normalizeViSearch } from '../../../utils/viSearch'

const MenuGrid = memo(function MenuGrid({
  menu,
  combos = [],
  onPickProduct,
  onQuickAdd,
  onPickCombo,
  searchInputRef,
}) {
  const groups = useMemo(() => {
    const base = ['Tất cả', ...new Set(menu.map((m) => m.nhomMon || 'Khác'))]
    if (Array.isArray(combos) && combos.length > 0) base.push('Combo')
    return base
  }, [menu, combos])
  const [activeGroup, setActiveGroup] = useState('Tất cả')
  const [search, setSearch] = useState('')
  const longPressTimerRef = useRef(null)
  const longPressedRef = useRef(false)

  const filtered = useMemo(() => {
    const q = normalizeViSearch(search)
    return menu.filter((item) => {
      const matchGroup = activeGroup === 'Tất cả' || (item.nhomMon || 'Khác') === activeGroup
      const matchSearch =
        !q ||
        normalizeViSearch(item.tenMon).includes(q) ||
        normalizeViSearch(item.maMon).includes(q)
      return matchGroup && matchSearch
    })
  }, [menu, activeGroup, search])

  const filteredCombos = useMemo(() => {
    const q = normalizeViSearch(search)
    return (combos || []).filter(
      (c) =>
        !q ||
        normalizeViSearch(c.tenCombo).includes(q) ||
        normalizeViSearch(c.maCombo).includes(q)
    )
  }, [combos, search])

  const triggerSmartDefaultAdd = (item) => {
    const defaultSize =
      item.sizes?.find((s) => s.kichThuoc === 'M') ||
      item.sizes?.[0] || { kichThuoc: 'M', giaBan: 0 }

    // Smart Defaults: tự động điền sẵn tất cả Forced Modifiers (laMacDinh = true) để bấm 1 chạm vào giỏ không bị pop-up chặn đường!
    const defaultMods = []
    let giaModifiers = 0
    for (const grp of item.modifierGroups || []) {
      const defaults = (grp.options || []).filter((o) => o.laMacDinh && !o.tamHet)
      if (defaults.length > 0) {
        const take = grp.loai === 'SINGLE' ? defaults.slice(0, 1) : defaults.slice(0, grp.chonToiDa || 1)
        const freeK = Number(grp.soLuongMienPhi || 0)
        take.forEach((opt, idx) => {
          const gia = idx < freeK ? 0 : Number(opt.giaCongThem || 0)
          giaModifiers += gia
          defaultMods.push({
            groupId: grp.id,
            tenGroup: grp.tenGroup,
            optionId: opt.id,
            tenOption: opt.tenOption,
            tenInNgan: opt.tenInNgan || opt.tenOption,
            qty: 1,
            giaCongThem: Number(opt.giaCongThem || 0),
          })
        })
      }
    }

    if (onQuickAdd) {
      onQuickAdd({
        maMon: item.maMon,
        tenMon: item.tenMon,
        kichThuoc: defaultSize.kichThuoc,
        donGia: Number(defaultSize.giaBan),
        giaModifiers,
        modifiers: defaultMods,
        soLuong: 1,
        ghiChu: '',
        isTakeaway: false,
        courseNo: 1,
        fireStatus: 'FIRED',
        toppings: [],
      })
    } else if (onPickProduct) {
      onPickProduct(item)
    }
  }

  return (
    <div className="bg-surface-2 rounded-lg shadow-sm p-4 border border-border-subtle flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2.5 mb-3">
        <div className="flex flex-wrap gap-2">
          {groups.map((g) => (
            <button
              type="button"
              key={g}
              onClick={() => setActiveGroup(g)}
              className={`min-h-12 px-4 py-2 rounded-lg text-xs font-bold transition cursor-pointer border ${
                activeGroup === g
                  ? 'bg-accent text-accent-text border-accent'
                  : 'bg-surface-1 hover:bg-surface-3 border-border-strong text-ink-primary'
              }`}
            >
              {g}
            </button>
          ))}
        </div>

        <div className="relative flex items-center">
          <input
            ref={searchInputRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm món / Quét mã..."
            className="min-h-12 pl-3.5 pr-12 py-2 rounded-lg bg-surface-1 text-ink-primary border border-border-strong text-xs focus:border-accent outline-none w-56 font-semibold"
          />
          <kbd className="absolute right-2.5 px-1.5 py-0.5 rounded bg-surface-2 border border-border-subtle text-[10px] font-mono-num font-bold text-ink-secondary pointer-events-none">
            [F1]
          </kbd>
        </div>
      </div>

      <p className="text-[11px] text-ink-secondary mb-2.5">
        <b>Chạm thẳng thẻ món</b> để cộng nhanh +1 (Smart Default Size M • 100% Đá/Đường — chốt đơn trong 2 chạm) • Nhấn giữ hoặc bấm <b>Tùy</b> để tùy chỉnh Size/Topping
      </p>

      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2.5 overflow-y-auto max-h-[480px] pr-1">
        {(activeGroup === 'Combo' || activeGroup === 'Tất cả') &&
          filteredCombos.map((cmb) => (
            <button
              type="button"
              key={`combo-${cmb.maCombo}`}
              disabled={Boolean(cmb.tamHet)}
              onClick={() => onPickCombo?.(cmb)}
              className={`p-3.5 rounded-lg border text-left flex flex-col justify-between transition min-h-[132px] ${
                cmb.tamHet
                  ? 'bg-surface-3 border-border-subtle opacity-60 cursor-not-allowed'
                  : 'border-border-strong bg-surface-1 hover:border-accent cursor-pointer'
              }`}
            >
              <div>
                <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-accent-soft text-accent-soft-text">
                  COMBO
                </span>
                <p className="mt-1.5 font-bold text-sm text-ink-primary line-clamp-2">{cmb.tenCombo}</p>
                <p className="text-[11px] text-ink-secondary mt-0.5 font-mono-num">
                  {(cmb.slots || []).length} nhóm chọn món
                </p>
              </div>
              <div className="mt-2 flex items-center justify-between">
                <span className="font-bold font-mono-num text-sm text-accent">{formatVND(cmb.giaBanCombo)}</span>
                <span className="text-[10px] font-bold text-ink-secondary">Chọn slot →</span>
              </div>
            </button>
          ))}
        {activeGroup !== 'Combo' && filtered.map((item) => {
          const defaultSize =
            item.sizes?.find((s) => s.kichThuoc === 'M') ||
            item.sizes?.[0] || { kichThuoc: 'M', giaBan: 0 }
          const minPrice = item.sizes?.length
            ? Math.min(...item.sizes.map((s) => Number(s.giaBan)))
            : 0
          const isSoldOut = Boolean(item.tamHet)

          return (
            <div
              key={item.maMon}
              onPointerDown={() => {
                if (isSoldOut) return
                longPressedRef.current = false
                clearTimeout(longPressTimerRef.current)
                longPressTimerRef.current = setTimeout(() => {
                  longPressedRef.current = true
                  onPickProduct?.(item)
                }, 420)
              }}
              onPointerUp={() => clearTimeout(longPressTimerRef.current)}
              onPointerLeave={() => clearTimeout(longPressTimerRef.current)}
              onClick={() => {
                if (isSoldOut) return
                if (longPressedRef.current) {
                  longPressedRef.current = false
                  return
                }
                triggerSmartDefaultAdd(item)
              }}
              className={`p-3.5 rounded-lg border text-left flex flex-col justify-between transition min-h-[132px] relative select-none ${
                isSoldOut
                  ? 'bg-surface-3 border-border-subtle opacity-60 cursor-not-allowed'
                  : 'border-border-subtle hover:border-accent active:translate-y-[1px] bg-surface-1 cursor-pointer group'
              }`}
              title={
                isSoldOut
                  ? 'Món đang tạm hết (86)'
                  : `Chạm để +1 nhanh Size ${defaultSize.kichThuoc} (${formatVND(defaultSize.giaBan)}) • Nhấn giữ để đổi Size/Topping`
              }
            >
              <div>
                <div className="flex items-center justify-between gap-1 mb-1">
                  <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-surface-2 border border-border-subtle text-ink-secondary">
                    {item.nhomMon || 'Đồ uống'}
                  </span>
                  {isSoldOut ? (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-status-danger-bg text-status-danger border border-status-danger/30">
                      TẠM HẾT (86)
                    </span>
                  ) : (
                    <span className="text-[10px] font-mono-num text-ink-muted">{item.maMon}</span>
                  )}
                </div>
                <h4 className="font-bold text-ink-primary text-sm group-hover:text-accent leading-snug">
                  {item.tenMon}
                </h4>
              </div>

              <div className="mt-3 pt-2 border-t border-border-subtle flex items-center justify-between gap-2">
                <div>
                  <span className="text-sm font-bold font-mono-num text-accent block">
                    {formatVND(minPrice)}
                  </span>
                  <div className="flex gap-1 mt-0.5">
                    {item.sizes?.map((s) => (
                      <span
                        key={s.kichThuoc}
                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${
                          s.kichThuoc === defaultSize.kichThuoc
                            ? 'bg-accent-soft border-accent/40 text-accent-soft-text'
                            : 'bg-surface-2 border-border-subtle text-ink-secondary'
                        }`}
                      >
                        {s.kichThuoc}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Nút Tùy chọn Size / Đá / Đường / Topping chuẩn cảm ứng 48x48px+ */}
                {!isSoldOut && (
                  <button
                    type="button"
                    title="Đổi Size / Đường / Đá / Topping"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      onPickProduct?.(item)
                    }}
                    className="min-w-12 min-h-12 px-2.5 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold text-xs flex items-center justify-center gap-1 shrink-0 cursor-pointer active:translate-y-[1px]"
                  >
                    <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 1 1-3 0m3 0a1.5 1.5 0 1 0-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m-9.75 0h9.75" />
                    </svg>
                    <span>Tùy</span>
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
})

export default MenuGrid
