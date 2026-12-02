const lam2 = (x) => Math.round(Number(x || 0) * 100) / 100

/**
 * Đếm tổng số lượng tùy chọn đã chọn trong một nhóm modifier.
 */
export function countGroupSelectedQty(pickModifiersMap = {}, groupId) {
  let total = 0
  for (const item of Object.values(pickModifiersMap || {})) {
    if (Number(item?.groupId) === Number(groupId)) {
      total += Math.max(1, Math.floor(Number(item?.qty ?? item?.soLuong ?? 1)))
    }
  }
  return total
}

/**
 * Tính tổng phụ thu modifiers khớp 100% logic backend `danhGiaModifiersChoMon`:
 * hỗ trợ `soLuongMienPhi` (miễn phí K đơn vị giá thấp nhất trước trong từng nhóm).
 */
export function calcModifiersPriceWithFreeSlots(modifierGroups = [], selectedModifiersInput = {}) {
  const rawList = Array.isArray(selectedModifiersInput)
    ? selectedModifiersInput
    : Object.values(selectedModifiersInput || {})

  if (rawList.length === 0) {
    return { giaModifiers: 0, breakdown: [] }
  }

  const groupMap = new Map()
  const optionLookup = new Map()
  for (const grp of Array.isArray(modifierGroups) ? modifierGroups : []) {
    const gId = Number(grp.id)
    groupMap.set(gId, grp)
    for (const opt of grp.options || []) {
      optionLookup.set(Number(opt.id), { ...opt, groupId: gId })
    }
  }

  const byGroup = new Map()
  for (const sel of rawList) {
    const oId = Number(sel?.optionId ?? sel?.id)
    if (!Number.isInteger(oId) || oId <= 0) continue
    const ref = optionLookup.get(oId)
    const gId = Number(sel?.groupId ?? ref?.groupId ?? 0)
    const unitPrice = Math.max(0, Number(sel?.giaThem ?? sel?.giaCongThem ?? ref?.giaThem ?? ref?.giaCongThem ?? 0))
    const qty = Math.max(1, Math.floor(Number(sel?.qty ?? sel?.soLuong ?? 1)))
    if (!byGroup.has(gId)) byGroup.set(gId, [])
    const existing = byGroup.get(gId).find((x) => x.optionId === oId)
    if (existing) {
      existing.qty += qty
    } else {
      byGroup.get(gId).push({ optionId: oId, unitPrice, qty })
    }
  }

  let giaModifiers = 0
  const breakdown = []

  for (const [gId, entries] of byGroup.entries()) {
    const grp = groupMap.get(gId)
    const freeSlots = Math.max(0, Number(grp?.soLuongMienPhi || 0))
    const expandedUnits = []
    for (const item of entries) {
      for (let i = 0; i < item.qty; i += 1) {
        expandedUnits.push({ optionId: item.optionId, gia: item.unitPrice })
      }
    }
    expandedUnits.sort((a, b) => a.gia - b.gia)

    let freeRemaining = freeSlots
    const freeCountByOption = new Map()
    for (const u of expandedUnits) {
      if (freeRemaining > 0 && u.gia > 0) {
        freeCountByOption.set(u.optionId, (freeCountByOption.get(u.optionId) || 0) + 1)
        freeRemaining -= 1
      }
    }

    for (const item of entries) {
      const freeQty = freeCountByOption.get(item.optionId) || 0
      const billedQty = Math.max(0, item.qty - freeQty)
      const thanhTien = lam2(item.unitPrice * billedQty)
      giaModifiers = lam2(giaModifiers + thanhTien)
      breakdown.push({
        groupId: gId,
        optionId: item.optionId,
        qty: item.qty,
        freeQty,
        billedQty,
        giaThem: item.unitPrice,
        thanhTien,
      })
    }
  }

  return { giaModifiers, breakdown }
}
