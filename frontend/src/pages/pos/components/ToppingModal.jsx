import { useState, useMemo } from 'react'
import SizePicker from './SizePicker'
import { formatVND } from '../../../utils/format'

const ICE_OPTIONS = ['100% Đá', '70% Đá', '50% Đá', '30% Đá', 'Không đá', 'Đá riêng']
const SUGAR_OPTIONS = ['100% Đường', '70% Đường', '50% Đường', '30% Đường', 'Không đường']
const EXTRA_NOTES = ['Nhiều sữa', 'Ít sữa', 'Nóng', 'Ít trà', 'Đậm trà']

function calcTieredToppingPrice(tp, soLuongMoiLy) {
  const qty = Math.max(1, Number(soLuongMoiLy || 1))
  const base = Number(tp?.giaTopping || 0)
  const tiers = Array.isArray(tp?.giaBacThang)
    ? [...tp.giaBacThang].sort((a, b) => Number(a.tu || 1) - Number(b.tu || 1))
    : []
  if (tiers.length === 0) return base * qty
  let sum = 0
  for (let u = 1; u <= qty; u += 1) {
    let p = base
    for (const t of tiers) {
      if (u >= Number(t.tu || 1)) p = Number(t.gia ?? base)
      else break
    }
    sum += p
  }
  return sum
}

export default function ToppingModal({
  product,
  initialCartItem = null,
  availableToppings = [],
  isOpen,
  onClose,
  onConfirm,
}) {
  const [selectedSize, setSelectedSize] = useState(() => {
    if (initialCartItem) {
      return (
        product?.sizes?.find((s) => s.kichThuoc === initialCartItem.kichThuoc) ||
        product?.sizes?.[0] || { kichThuoc: initialCartItem.kichThuoc || 'M', giaBan: initialCartItem.donGia || 0 }
      )
    }
    return product?.sizes?.find((s) => s.kichThuoc === 'M') || product?.sizes?.[0] || { kichThuoc: 'M', giaBan: 0 }
  })
  const [soLuong, setSoLuong] = useState(() => Number(initialCartItem?.soLuong || 1))
  const [iceLevel, setIceLevel] = useState('100% Đá')
  const [sugarLevel, setSugarLevel] = useState('100% Đường')
  const [ghiChuThem, setGhiChuThem] = useState(() => initialCartItem?.ghiChu || '')
  const [isTakeaway, setIsTakeaway] = useState(() => Boolean(initialCartItem?.isTakeaway))
  const [holdCourse2, setHoldCourse2] = useState(() => initialCartItem?.fireStatus === 'HELD')
  const isWeightedItem = ['GRAM', 'KG'].includes(String(product?.donViBanHang || '').toUpperCase())
  const isMarketPriceItem = Boolean(product?.laMonThoiGia)
  const [trongLuongGram, setTrongLuongGram] = useState(() =>
    Number(initialCartItem?.trongLuongGram || (String(product?.donViBanHang || '').toUpperCase() === 'KG' ? 1000 : 100))
  )
  const [giaThoiGiaInput, setGiaThoiGiaInput] = useState(() =>
    String(initialCartItem?.donGia ?? product?.sizes?.[0]?.giaBan ?? '')
  )
  const [selectedToppings, setSelectedToppings] = useState(() => {
    const map = {}
    for (const t of initialCartItem?.toppings || []) {
      map[t.maTopping] = Number(t.soLuongMoiLy ?? t.soLuong ?? 1)
    }
    return map
  })

  // Structured Modifiers state: { [groupId]: { [optionId]: qty } }
  const modifierGroups = useMemo(() => product?.modifierGroups || [], [product?.modifierGroups])
  const [selectedMods, setSelectedMods] = useState(() => {
    const init = {}
    if (initialCartItem?.modifiers?.length) {
      for (const m of initialCartItem.modifiers) {
        if (!init[m.groupId]) init[m.groupId] = {}
        init[m.groupId][m.optionId] = Number(m.qty || 1)
      }
      return init
    }
    // Smart Defaults: tự điền sẵn các tùy chọn mặc định
    for (const grp of product?.modifierGroups || []) {
      const defaults = (grp.options || []).filter((o) => o.laMacDinh && !o.tamHet)
      if (defaults.length > 0) {
        init[grp.id] = {}
        const take = grp.loai === 'SINGLE' ? defaults.slice(0, 1) : defaults.slice(0, grp.chonToiDa || 1)
        for (const opt of take) init[grp.id][opt.id] = 1
      }
    }
    return init
  })

  if (!isOpen || !product) return null

  const toggleModifierOption = (grp, opt) => {
    if (opt.tamHet) return
    setSelectedMods((prev) => {
      const grpSel = { ...(prev[grp.id] || {}) }
      if (grp.loai === 'SINGLE') {
        if (grpSel[opt.id] && !grp.batBuoc) {
          delete grpSel[opt.id]
        } else {
          return { ...prev, [grp.id]: { [opt.id]: 1 } }
        }
      } else {
        const curQty = grpSel[opt.id] || 0
        const totalInGrp = Object.values(grpSel).reduce((s, q) => s + q, 0)
        if (curQty > 0) {
          delete grpSel[opt.id]
        } else if (totalInGrp < Number(grp.chonToiDa || 99)) {
          grpSel[opt.id] = 1
        }
      }
      return { ...prev, [grp.id]: grpSel }
    })
  }

  const changeModifierQty = (grp, opt, delta) => {
    if (opt.tamHet) return
    const maxPerOpt = Math.max(1, Number(opt.toiDaSoLuong || 1))
    const maxGrpTotal = Math.max(1, Number(grp.chonToiDa || 99))
    setSelectedMods((prev) => {
      const grpSel = { ...(prev[grp.id] || {}) }
      const cur = Number(grpSel[opt.id] || 0)
      const totalInGrp = Object.values(grpSel).reduce((s, q) => s + Number(q || 0), 0)
      const next = cur + delta
      if (next <= 0) {
        delete grpSel[opt.id]
      } else if (next <= maxPerOpt && totalInGrp - cur + next <= maxGrpTotal) {
        grpSel[opt.id] = next
      }
      return { ...prev, [grp.id]: grpSel }
    })
  }

  const toggleTopping = (tp) => {
    if (tp.tamHet) return
    setSelectedToppings((prev) => {
      const next = { ...prev }
      if (next[tp.maTopping]) delete next[tp.maTopping]
      else next[tp.maTopping] = 1
      return next
    })
  }

  const changeToppingQty = (tp, delta) => {
    const maxPerCup = Math.max(1, Number(tp.toiDaMoiLy || 3))
    setSelectedToppings((prev) => {
      const nextQty = (prev[tp.maTopping] || 1) + delta
      if (nextQty <= 0) {
        const copy = { ...prev }
        delete copy[tp.maTopping]
        return copy
      }
      return { ...prev, [tp.maTopping]: Math.min(maxPerCup, nextQty) }
    })
  }

  // Tính giá Modifiers (có hỗ trợ soluongmienphi — miễn phí K lựa chọn đầu theo giá ASC)
  const { modifiersArray, modifiersCostPerCup, missingRequiredGroup } = (() => {
    const list = []
    let totalCost = 0
    let missingGroup = null

    for (const grp of modifierGroups) {
      const grpSel = selectedMods[grp.id] || {}
      const entries = Object.entries(grpSel)
        .map(([oid, qty]) => {
          const opt = (grp.options || []).find((o) => Number(o.id) === Number(oid))
          return opt ? { opt, qty: Number(qty || 1) } : null
        })
        .filter(Boolean)

      const count = entries.reduce((s, e) => s + e.qty, 0)
      const minReq = grp.batBuoc ? Math.max(1, Number(grp.chonToiThieu || 1)) : Number(grp.chonToiThieu || 0)
      if (count < minReq && !missingGroup) {
        missingGroup = grp.tenGroup
      }

      const units = []
      for (const e of entries) {
        for (let i = 0; i < e.qty; i += 1) {
          units.push({ id: e.opt.id, gia: Number(e.opt.giaCongThem || 0) })
        }
      }
      units.sort((a, b) => a.gia - b.gia)
      let freeLeft = Math.max(0, Number(grp.soLuongMienPhi || 0))
      const freeById = {}
      for (const u of units) {
        if (freeLeft > 0 && u.gia > 0) {
          freeById[u.id] = (freeById[u.id] || 0) + 1
          freeLeft -= 1
        }
      }

      for (const { opt, qty } of entries) {
        const freeQty = freeById[opt.id] || 0
        const billedQty = Math.max(0, qty - freeQty)
        totalCost += Number(opt.giaCongThem || 0) * billedQty
        list.push({
          groupId: grp.id,
          tenGroup: grp.tenGroup,
          optionId: opt.id,
          tenOption: opt.tenOption,
          tenInNgan: opt.tenInNgan || opt.tenOption,
          qty,
          freeQty,
          giaCongThem: Number(opt.giaCongThem || 0),
        })
      }
    }
    return { modifiersArray: list, modifiersCostPerCup: totalCost, missingRequiredGroup: missingGroup }
  })()

  const toppingsArray = Object.entries(selectedToppings).map(([maTopping, sl]) => {
    const info = availableToppings.find((t) => t.maTopping === maTopping)
    const tieredTotal = calcTieredToppingPrice(info, sl)
    return {
      maTopping,
      tenTopping: info?.tenTopping || maTopping,
      donGia: Math.round((tieredTotal / sl) * 100) / 100,
      soLuongMoiLy: sl,
      soLuong: sl,
    }
  })

  const toppingCostPerCup = toppingsArray.reduce((sum, t) => sum + t.donGia * t.soLuongMoiLy, 0)
  const baseItemPrice = isMarketPriceItem
    ? Math.max(0, Number(giaThoiGiaInput || 0))
    : isWeightedItem
    ? Math.round(
        Number(selectedSize?.giaBan || 0) *
          (String(product?.donViBanHang || '').toUpperCase() === 'KG'
            ? Math.max(1, Number(trongLuongGram || 0)) / 1000
            : Math.max(1, Number(trongLuongGram || 0)))
      )
    : Number(selectedSize?.giaBan || 0)
  const unitPrice = baseItemPrice + modifiersCostPerCup + toppingCostPerCup
  const lineTotal = unitPrice * soLuong

  const buildStructuredNote = () => {
    if (modifierGroups.length > 0) return ghiChuThem.trim()
    const parts = []
    if (iceLevel !== '100% Đá') parts.push(iceLevel)
    if (sugarLevel !== '100% Đường') parts.push(sugarLevel)
    if (ghiChuThem.trim()) parts.push(ghiChuThem.trim())
    return parts.join(' • ')
  }

  const handleSubmit = (e) => {
    e.preventDefault()
    if (!selectedSize || missingRequiredGroup) return
    onConfirm({
      maMon: product.maMon,
      tenMon: product.tenMon,
      kichThuoc: selectedSize.kichThuoc,
      donGia: baseItemPrice,
      giaModifiers: modifiersCostPerCup,
      modifiers: modifiersArray,
      soLuong: Number(soLuong),
      ghiChu: buildStructuredNote(),
      isTakeaway,
      courseNo: holdCourse2 ? 2 : 1,
      fireStatus: holdCourse2 ? 'HELD' : 'FIRED',
      ...(isWeightedItem ? { trongLuongGram: Math.max(1, Number(trongLuongGram || 0)) } : {}),
      ...(isMarketPriceItem ? { donGiaTuyChinh: baseItemPrice } : {}),
      toppings: toppingsArray,
    })
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-lg w-full p-5 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display text-lg font-semibold text-ink-primary">
              {initialCartItem ? `Tùy chỉnh: ${product.tenMon}` : product.tenMon}
            </h3>
            <p className="text-xs text-ink-secondary">
              Mã: <span className="font-mono-num">{product.maMon}</span> • Nhóm: {product.nhomMon}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-11 h-11 rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <SizePicker
            sizes={product.sizes || []}
            selectedSize={selectedSize}
            onSelectSize={setSelectedSize}
          />

          {/* [Wave 3B — P1-02] Món Cân Ký (GRAM/KG) & Món Thời Giá */}
          {isWeightedItem && (
            <div className="p-3 rounded-xl bg-status-warning-bg border border-border-subtle space-y-1.5">
              <label className="block text-xs font-extrabold text-status-warning">
                Trọng lượng cân thực tế (gram) — Đơn vị: {product.donViBanHang}
              </label>
              <input
                type="number"
                min="1"
                step="1"
                value={trongLuongGram}
                onChange={(e) => setTrongLuongGram(Math.max(1, Number(e.target.value || 0)))}
                className="w-full min-h-[44px] rounded-xl border border-border-strong bg-surface-1 px-3 py-2 text-sm font-bold font-mono-num text-ink-primary"
              />
            </div>
          )}

          {isMarketPriceItem && (
            <div className="p-3 rounded-xl bg-status-success-bg border border-border-subtle space-y-1.5">
              <label className="block text-xs font-extrabold text-status-success">
                Giá bán thời giá (VNĐ)
              </label>
              <input
                type="number"
                min="0"
                step="1000"
                value={giaThoiGiaInput}
                onChange={(e) => setGiaThoiGiaInput(e.target.value)}
                placeholder="Nhập giá bán..."
                className="w-full min-h-[44px] rounded-xl border border-border-strong bg-surface-1 px-3 py-2 text-sm font-bold font-mono-num text-ink-primary"
              />
            </div>
          )}

          {/* Structured Modifiers từ DB (Forced Modifiers + Smart Defaults + Free K + qty > 1 + 86'ing) */}
          {modifierGroups.length > 0 ? (
            <div className="space-y-3">
              {modifierGroups.map((grp) => {
                const grpSel = selectedMods[grp.id] || {}
                return (
                  <div key={grp.id} className="space-y-1.5">
                    <label className="flex items-center justify-between text-xs font-bold uppercase text-ink-secondary">
                      <span>
                        {grp.tenGroup}{' '}
                        {grp.batBuoc && (
                          <span className="ml-1 px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger text-[10px]">
                            BẮT BUỘC
                          </span>
                        )}
                      </span>
                      <span className="text-[11px] font-normal text-ink-muted normal-case">
                        {grp.loai === 'SINGLE' ? 'Chọn 1' : `Tối đa ${grp.chonToiDa}`}
                        {grp.soLuongMienPhi > 0 ? ` • Miễn phí ${grp.soLuongMienPhi} đầu` : ''}
                      </span>
                    </label>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {(grp.options || []).map((opt) => {
                        const qty = Number(grpSel[opt.id] || 0)
                        const active = qty > 0
                        const isOut = Boolean(opt.tamHet)
                        const maxQty = Math.max(1, Number(opt.toiDaSoLuong || 1))
                        return (
                          <div
                            key={opt.id}
                            className={`min-h-11 px-2.5 py-2 rounded-xl text-xs font-bold border text-left transition flex flex-col justify-between ${
                              isOut
                                ? 'bg-surface-3 text-ink-muted border-border-subtle cursor-not-allowed line-through'
                                : active
                                ? 'bg-accent text-accent-text border-accent shadow-sm'
                                : 'bg-surface-2 text-ink-primary border-border-subtle hover:bg-surface-3'
                            }`}
                          >
                            <button
                              type="button"
                              disabled={isOut}
                              onClick={() => toggleModifierOption(grp, opt)}
                              className="w-full text-left cursor-pointer disabled:cursor-not-allowed"
                            >
                              <div className="truncate">{opt.tenOption}</div>
                              {Number(opt.giaCongThem) > 0 && (
                                <div className={`text-[10px] font-mono-num ${active ? 'opacity-90' : 'text-accent'}`}>
                                  +{formatVND(opt.giaCongThem)}
                                </div>
                              )}
                              {isOut && <div className="text-[9px] text-status-danger font-extrabold no-underline">HẾT (86)</div>}
                            </button>
                            {!isOut && maxQty > 1 && active && (
                              <div className="mt-1.5 flex items-center justify-between gap-1 bg-black/15 rounded-lg px-1.5 py-0.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    changeModifierQty(grp, opt, -1)
                                  }}
                                  className="w-11 h-11 rounded bg-white/20 hover:bg-white/30 font-extrabold text-white cursor-pointer"
                                >
                                  −
                                </button>
                                <span className="text-xs font-extrabold font-mono-num">×{qty}</span>
                                <button
                                  type="button"
                                  disabled={qty >= maxQty}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    changeModifierQty(grp, opt, 1)
                                  }}
                                  className="w-11 h-11 rounded bg-white/20 hover:bg-white/30 font-extrabold text-white cursor-pointer disabled:opacity-40"
                                >
                                  +
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <>
              {/* Fallback Mức Đá */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold uppercase text-ink-secondary">
                  Mức đá <span className="text-ink-muted font-normal">(Mặc định 100%)</span>
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {ICE_OPTIONS.map((opt) => (
                    <button
                      type="button"
                      key={opt}
                      onClick={() => setIceLevel(opt)}
                      className={`min-h-11 px-2 py-2 rounded-xl text-xs font-bold border transition cursor-pointer ${
                        iceLevel === opt
                          ? 'bg-accent text-accent-text border-accent shadow-sm'
                          : 'bg-surface-2 text-ink-primary border-border-subtle hover:bg-surface-3'
                      }`}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              </div>

              {/* Fallback Mức Đường */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold uppercase text-ink-secondary">
                  Mức đường <span className="text-ink-muted font-normal">(Mặc định 100%)</span>
                </label>
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                  {SUGAR_OPTIONS.map((opt) => (
                    <button
                      type="button"
                      key={opt}
                      onClick={() => setSugarLevel(opt)}
                      className={`min-h-11 px-2 py-2 rounded-xl text-xs font-bold border transition cursor-pointer ${
                        sugarLevel === opt
                          ? 'bg-accent text-accent-text border-accent shadow-sm'
                          : 'bg-surface-2 text-ink-primary border-border-subtle hover:bg-surface-3'
                      }`}
                    >
                      {opt.replace(' Đường', '')}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* Danh sách Topping (Topping-per-Cup + Giá bậc thang + Giới hạn tối đa/ly) */}
          <div className="space-y-2">
            <label className="block text-xs font-bold uppercase text-ink-secondary">
              Topping kèm theo (định lượng trên mỗi ly)
            </label>
            {availableToppings.length === 0 ? (
              <p className="text-xs text-ink-muted italic">Không có topping đang kinh doanh</p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto pr-1">
                {availableToppings.map((tp) => {
                  const qty = selectedToppings[tp.maTopping] || 0
                  const isOut = Boolean(tp.tamHet)
                  const maxPerCup = Number(tp.toiDaMoiLy || 3)
                  return (
                    <div
                      key={tp.maTopping}
                      onClick={() => toggleTopping(tp)}
                      className={`p-2.5 min-h-12 rounded-xl border flex items-center justify-between transition ${
                        isOut
                          ? 'border-border-subtle bg-surface-3 opacity-55 cursor-not-allowed'
                          : qty > 0
                          ? 'border-accent bg-accent-soft cursor-pointer'
                          : 'border-border-subtle bg-surface-2 hover:bg-surface-3 cursor-pointer'
                      }`}
                    >
                      <div className="text-xs">
                        <p className="font-bold text-ink-primary">
                          {tp.tenTopping}{' '}
                          {isOut && (
                            <span className="ml-1 px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger text-[10px] font-extrabold">
                              TẠM HẾT
                            </span>
                          )}
                        </p>
                        <p className="text-accent font-semibold font-mono-num">
                          +{formatVND(tp.giaTopping)}{' '}
                          <span className="text-[10px] text-ink-muted font-normal">(tối đa {maxPerCup}/ly)</span>
                        </p>
                      </div>
                      {qty > 0 && (
                        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => changeToppingQty(tp, -1)}
                            className="w-11 h-11 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold text-sm cursor-pointer"
                          >
                            -
                          </button>
                          <span className="text-xs font-bold font-mono-num w-5 text-center text-ink-primary">{qty}</span>
                          <button
                            type="button"
                            disabled={qty >= maxPerCup}
                            onClick={() => changeToppingQty(tp, 1)}
                            className="w-11 h-11 rounded-lg bg-accent disabled:opacity-40 text-accent-text font-bold text-sm cursor-pointer"
                          >
                            +
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Tùy chọn Ly Mang Về & Hẹn giờ ra món (Course Firing) */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setIsTakeaway((v) => !v)}
              className={`min-h-11 px-3 py-2 rounded-xl border text-xs font-extrabold cursor-pointer transition ${
                isTakeaway
                  ? 'bg-accent text-accent-text border-accent'
                  : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
              }`}
            >
              {isTakeaway ? 'ĐÓNG GÓI MANG VỀ' : 'Uống tại quán'}
            </button>
            <button
              type="button"
              onClick={() => setHoldCourse2((v) => !v)}
              className={`min-h-11 px-3 py-2 rounded-xl border text-xs font-extrabold cursor-pointer transition ${
                holdCourse2
                  ? 'bg-status-warning text-white border-status-warning'
                  : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
              }`}
            >
              {holdCourse2 ? 'Course 2 (Chờ báo bếp)' : 'Ra ngay (Course 1)'}
            </button>
          </div>

          {/* Số lượng ly */}
          <div className="flex items-center justify-between bg-surface-2 border border-border-subtle p-3 rounded-xl">
            <span className="text-xs font-bold uppercase text-ink-secondary">Số lượng ly:</span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setSoLuong((q) => Math.max(1, q - 1))}
                className="w-12 h-12 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-extrabold text-lg cursor-pointer"
              >
                -
              </button>
              <span className="w-8 text-center font-extrabold font-mono-num text-lg text-ink-primary">{soLuong}</span>
              <button
                type="button"
                onClick={() => setSoLuong((q) => q + 1)}
                className="w-12 h-12 rounded-xl bg-accent text-accent-text font-extrabold text-lg cursor-pointer"
              >
                +
              </button>
            </div>
          </div>

          {/* Ghi chú thêm */}
          <div>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {EXTRA_NOTES.map((note) => (
                <button
                  type="button"
                  key={note}
                  onClick={() =>
                    setGhiChuThem((prev) =>
                      prev.includes(note) ? prev : prev ? `${prev}, ${note}` : note
                    )
                  }
                  className="min-h-[36px] px-3 py-1.5 text-xs bg-surface-2 hover:bg-surface-3 border border-border-subtle text-ink-primary rounded-lg font-medium cursor-pointer transition-colors"
                >
                  + {note}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={ghiChuThem}
              onChange={(e) => setGhiChuThem(e.target.value)}
              placeholder="Ghi chú riêng thêm (VD: ít bọt, ly giấy...)"
              className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-border-strong bg-surface-1 text-ink-primary text-xs outline-none focus:border-accent"
            />
          </div>

          {missingRequiredGroup && (
            <p className="text-xs font-bold text-status-danger bg-status-danger-bg border border-border-strong rounded-xl px-3 py-2">
              Vui lòng chọn đầy đủ tùy chọn bắt buộc cho nhóm "{missingRequiredGroup}"!
            </p>
          )}

          <div className="flex gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 min-h-12 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-xs text-ink-primary cursor-pointer transition-colors"
            >
              Đóng (ESC)
            </button>
            <button
              type="submit"
              disabled={Boolean(missingRequiredGroup)}
              className="flex-2 min-h-12 px-4 rounded-xl btn btn-primary font-extrabold text-sm font-mono-num"
            >
              {initialCartItem ? 'Lưu tùy chỉnh' : 'Thêm vào giỏ'} • {formatVND(lineTotal)}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
