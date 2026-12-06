import { useState, useEffect, useMemo, useRef } from 'react'
import { useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ecosystemService } from '../../services/ecosystemService'
import { formatVND } from '../../utils/format'
import { newIdempotencyKey } from '../../utils/idempotency'
import { calcModifiersPriceWithFreeSlots, countGroupSelectedQty } from '../../utils/modifierPricing'

export default function QrOrderPage() {
  const { tenantSlug, tableToken } = useParams()
  const qrOrderKeyRef = useRef(null)
  const [loading, setLoading] = useState(true)
  const [errorState, setErrorState] = useState(null)
  const [data, setData] = useState(null)
  const [activeCat, setActiveCat] = useState('Tất cả')
  const [search, setSearch] = useState('')
  const [picking, setPicking] = useState(null)
  const [pickSize, setPickSize] = useState('M')
  const [pickToppings, setPickToppings] = useState([])
  const [pickModifiers, setPickModifiers] = useState({})
  const [pickNote, setPickNote] = useState('')
  const [cart, setCart] = useState([])
  const [showCheckout, setShowCheckout] = useState(false)
  const [tenKhach, setTenKhach] = useState('')
  const [soDienThoai, setSoDienThoai] = useState('')
  const [ghiChuChung, setGhiChuChung] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submittedOrder, setSubmittedOrder] = useState(null)

  useEffect(() => {
    let mounted = true
    const fetchMenu = async () => {
      setLoading(true)
      setErrorState(null)
      try {
        const res = await ecosystemService.getPublicQrMenu(tenantSlug, tableToken)
        if (mounted) setData(res)
      } catch (err) {
        if (mounted) {
          setErrorState({
            code: err?.response?.data?.code || 'ERROR',
            message:
              err?.response?.data?.message ||
              'Không tải được thực đơn QR. Vui lòng kiểm tra kết nối hoặc liên hệ thu ngân!',
          })
        }
      } finally {
        if (mounted) setLoading(false)
      }
    }
    void fetchMenu()
    return () => {
      mounted = false
    }
  }, [tenantSlug, tableToken])

  const categories = useMemo(() => {
    const items = Array.isArray(data?.menu) ? data.menu : []
    return ['Tất cả', ...new Set(items.filter(Boolean).map((m) => m.nhomMon || 'Khác'))]
  }, [data])

  const filteredMenu = useMemo(() => {
    const items = Array.isArray(data?.menu) ? data.menu : []
    return items.filter((m) => {
      if (!m || typeof m !== 'object') return false
      const okCat = activeCat === 'Tất cả' || (m.nhomMon || 'Khác') === activeCat
      const okSearch = !search.trim() || String(m.tenMon || '').toLowerCase().includes(search.trim().toLowerCase())
      return okCat && okSearch
    })
  }, [data, activeCat, search])

  const cartTotal = useMemo(
    () =>
      cart.reduce((sum, item) => {
        const tpSum = (item.toppings || []).reduce((t, x) => t + x.giaTopping * x.soLuong, 0)
        const modSum = Number(item.giaModifiers || 0)
        return sum + (item.donGia + tpSum + modSum) * item.soLuong
      }, 0),
    [cart]
  )
  const cartCount = useMemo(() => cart.reduce((s, i) => s + i.soLuong, 0), [cart])

  const openPicker = (product) => {
    if (!product || product.tamHet) return
    const sizes = Array.isArray(product.sizes) ? product.sizes : []
    setPicking(product)
    setPickSize(sizes.find((s) => s.kichThuoc === 'M')?.kichThuoc || sizes[0]?.kichThuoc || 'M')
    setPickToppings([])
    const defaultMods = {}
    for (const grp of product.modifierGroups || []) {
      for (const opt of grp.options || []) {
        if (opt.laMacDinh && !opt.tamHet) {
          defaultMods[opt.id] = { ...opt, groupId: grp.id, tenGroup: grp.tenGroup, qty: 1 }
        }
      }
    }
    setPickModifiers(defaultMods)
    setPickNote('')
  }

  const toggleModifierOption = (grp, opt) => {
    if (opt.tamHet) return
    const isSingle = grp.loai === 'SINGLE' || grp.chonToiDa === 1
    const maxGroup = Math.max(1, Number(grp.chonToiDa || 1))
    if (!isSingle && !pickModifiers[opt.id]) {
      const selectedQtyInGroup = countGroupSelectedQty(pickModifiers, grp.id)
      if (selectedQtyInGroup + 1 > maxGroup) {
        toast.error(`Nhóm "${grp.tenGroup}" chỉ được chọn tối đa ${maxGroup} tùy chọn!`)
        return
      }
    }
    setPickModifiers((prev) => {
      const next = { ...prev }
      if (isSingle) {
        for (const o of grp.options || []) {
          delete next[o.id]
        }
        next[opt.id] = { ...opt, groupId: grp.id, tenGroup: grp.tenGroup, qty: 1 }
        return next
      }
      if (next[opt.id]) {
        delete next[opt.id]
        return next
      }
      if (countGroupSelectedQty(next, grp.id) + 1 > maxGroup) {
        return prev
      }
      next[opt.id] = { ...opt, groupId: grp.id, tenGroup: grp.tenGroup, qty: 1 }
      return next
    })
  }

  const adjustModifierQty = (grp, opt, delta) => {
    const cur = pickModifiers[opt.id]
    if (!cur) return
    const curQty = cur.qty || 1
    const maxOpt = Math.max(1, Number(opt.toiDaSoLuong || 1))
    const maxGroup = Math.max(1, Number(grp?.chonToiDa || 1))
    if (delta > 0) {
      if (curQty >= maxOpt) {
        toast.error(`"${opt.tenOption}" chỉ cho phép chọn tối đa ${maxOpt} mỗi ly!`)
        return
      }
      const groupQty = countGroupSelectedQty(pickModifiers, grp?.id ?? cur.groupId)
      if (groupQty + delta > maxGroup) {
        toast.error(`Nhóm "${grp?.tenGroup || cur.tenGroup}" chỉ được chọn tối đa ${maxGroup} tùy chọn!`)
        return
      }
    }
    setPickModifiers((prev) => {
      const curItem = prev[opt.id]
      if (!curItem) return prev
      const nextVal = (curItem.qty || 1) + delta
      const next = { ...prev }
      if (nextVal <= 0) {
        delete next[opt.id]
      } else {
        const gQty = countGroupSelectedQty(prev, grp?.id ?? curItem.groupId)
        if (delta > 0 && gQty + delta > maxGroup) return prev
        next[opt.id] = { ...curItem, qty: Math.min(maxOpt, nextVal) }
      }
      return next
    })
  }

  const quickAddUpsell = (u) => {
    const menuItems = Array.isArray(data?.menu) ? data.menu : []
    const prod = menuItems.find((m) => m.maMon === u.maMon)
    if (!prod || prod.tamHet) return
    const sizes = Array.isArray(prod.sizes) ? prod.sizes : []
    const sz = sizes.find((s) => s.kichThuoc === u.kichThuoc) || sizes[0]
    if (!sz) return
    setCart((prev) => [
      ...prev,
      {
        uid: `${prod.maMon}_${sz.kichThuoc}_${Date.now()}`,
        maMon: prod.maMon,
        tenMon: prod.tenMon,
        kichThuoc: sz.kichThuoc,
        donGia: sz.giaBan,
        soLuong: 1,
        toppings: [],
        ghiChu: '',
      },
    ])
    toast.success(`Đã thêm ${prod.tenMon}!`)
  }

  const confirmAddPick = () => {
    if (!picking) return
    const selectedMods = Object.values(pickModifiers)
    for (const grp of picking.modifierGroups || []) {
      const count = countGroupSelectedQty(pickModifiers, grp.id)
      const minRequired = grp.batBuoc ? Math.max(1, Number(grp.chonToiThieu || 1)) : Number(grp.chonToiThieu || 0)
      if (minRequired > 0 && count < minRequired) {
        toast.error(`Vui lòng chọn ít nhất ${minRequired} tùy chọn cho "${grp.tenGroup}"!`)
        return
      }
      const maxAllowed = Math.max(1, Number(grp.chonToiDa || 1))
      if (count > maxAllowed) {
        toast.error(`Nhóm "${grp.tenGroup}" chỉ được chọn tối đa ${maxAllowed} tùy chọn!`)
        return
      }
    }
    const { giaModifiers } = calcModifiersPriceWithFreeSlots(picking.modifierGroups || [], pickModifiers)
    const sizes = Array.isArray(picking.sizes) ? picking.sizes : []
    const sz = sizes.find((s) => s.kichThuoc === pickSize) || sizes[0] || { kichThuoc: pickSize || 'M', giaBan: 0 }
    setCart((prev) => [
      ...prev,
      {
        uid: `${picking.maMon}_${sz.kichThuoc}_${Date.now()}`,
        maMon: picking.maMon,
        tenMon: picking.tenMon,
        kichThuoc: sz.kichThuoc,
        donGia: sz.giaBan,
        giaModifiers,
        soLuong: 1,
        toppings: pickToppings.map((t) => ({ ...t, soLuong: 1 })),
        modifiers: selectedMods.map((m) => ({
          groupId: m.groupId,
          optionId: m.id,
          tenOption: m.tenOption,
          giaThem: Number(m.giaThem || 0),
          qty: Number(m.qty || 1),
        })),
        ghiChu: pickNote.trim(),
      },
    ])
    toast.success(`Đã thêm ${picking.tenMon} (${sz.kichThuoc})`)
    setPicking(null)
  }

  const updateCartQty = (uid, delta) => {
    setCart((prev) =>
      prev
        .map((it) => (it.uid === uid ? { ...it, soLuong: it.soLuong + delta } : it))
        .filter((it) => it.soLuong > 0)
    )
  }

  const handleSubmitQrOrder = async (e) => {
    e.preventDefault()
    if (cart.length === 0) return
    if (data?.antiSpamPolicy?.canOrderImmediately === false) {
      toast.error(data.antiSpamPolicy.notice || 'Bàn chưa được mở trên POS!')
      return
    }
    setSubmitting(true)
    const body = {
      tenKhach: tenKhach.trim(),
      soDienThoai: soDienThoai.trim(),
      ghiChu: ghiChuChung.trim(),
      danhSachMon: cart.map((c) => ({
        maMon: c.maMon,
        kichThuoc: c.kichThuoc,
        soLuong: c.soLuong,
        ghiChu: c.ghiChu,
        toppings: c.toppings.map((t) => ({ maTopping: t.maTopping, soLuong: t.soLuong })),
        modifiers: (c.modifiers || []).map((m) => ({ optionId: m.optionId, qty: m.qty })),
      })),
    }
    const dauVanTay = JSON.stringify({ tenantSlug, tableToken, ...body })
    if (!qrOrderKeyRef.current || qrOrderKeyRef.current.dauVanTay !== dauVanTay) {
      qrOrderKeyRef.current = { dauVanTay, key: newIdempotencyKey() }
    }
    const idemKey = qrOrderKeyRef.current.key
    try {
      const res = await ecosystemService.submitPublicQrOrder(tenantSlug, tableToken, body, idemKey)
      qrOrderKeyRef.current = null
      setSubmittedOrder(res.order)
      setCart([])
      setShowCheckout(false)
      toast.success(res.message || 'Đã gửi đơn thành công!')
    } catch (err) {
      if (err?.response?.status === 422) {
        qrOrderKeyRef.current = null
      }
      toast.error(err?.response?.data?.message || 'Gửi đơn thất bại, vui lòng thử lại!')
    } finally {
      setSubmitting(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-surface-1 flex flex-col items-center justify-center p-6 text-center">
        <div className="w-12 h-12 rounded-full border-4 border-accent border-t-transparent animate-spin mb-4" />
        <p className="text-sm font-bold text-ink-secondary">Đang tải thực đơn QR tại bàn...</p>
      </div>
    )
  }

  if (errorState) {
    return (
      <div className="min-h-screen bg-surface-1 flex items-center justify-center p-5">
        <div className="card max-w-md w-full p-6 text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-full bg-accent-soft text-accent-soft-text flex items-center justify-center">
            {errorState.code === 'QR_TOKEN_ROTATED' ? (
              <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285Z" />
              </svg>
            ) : (
              <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8Zm4-5v2m4-2v2m4-2v2" />
              </svg>
            )}
          </div>
          <h1 className="font-display text-lg font-bold text-ink-primary">
            {errorState.code === 'QR_TOKEN_ROTATED'
              ? 'Mã QR bàn đã tự động đổi mới'
              : 'Không thể mở thực đơn QR'}
          </h1>
          <p className="text-xs text-ink-secondary leading-relaxed">{errorState.message}</p>
          <p className="text-xs text-accent-soft-text bg-accent-soft border border-border-subtle rounded-xl p-3 font-medium">
            Cơ chế chống phá hoại 3 lớp: Mã QR bàn tự động xoay sau mỗi lượt thanh toán để bảo vệ quán.
          </p>
        </div>
      </div>
    )
  }

  const tenant = data?.tenant || {}
  const table = data?.table || {}
  const antiSpamPolicy = data?.antiSpamPolicy || {}
  const upsells = Array.isArray(data?.upsells) ? data.upsells : []
  const toppings = Array.isArray(data?.toppings) ? data.toppings : []

  return (
    <div className="min-h-screen bg-surface-1 text-ink-primary pb-28 max-w-lg mx-auto border-x border-border-subtle">
      {/* Header Quán & Số bàn */}
      <header className="sticky top-0 z-30 bg-surface-2 border-b border-border-subtle text-ink-primary px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h1 className="font-display font-bold text-base text-ink-primary truncate">{tenant.tenQuan || 'Thực đơn QR'}</h1>
            <p className="text-xs text-ink-secondary">
              QR Order Tại Bàn • <b className="text-ink-primary">{table.tenBan || 'Tại bàn'}</b>{table.khuVuc ? ` (${table.khuVuc})` : ''}
            </p>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full text-xs font-bold shrink-0 inline-flex items-center gap-1.5 ${
              table.daMoBan
                ? 'bg-status-success-bg text-status-success'
                : 'bg-status-warning-bg text-status-warning'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${table.daMoBan ? 'bg-status-success' : 'bg-status-warning'}`}
              aria-hidden="true"
            />
            {table.daMoBan ? 'Bàn đã mở' : 'Chờ duyệt POS'}
          </span>
        </div>
        <div className="mt-2.5 flex items-center gap-2">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm trà sữa, cà phê, bánh ngọt..."
            className="input text-xs"
          />
        </div>
      </header>

      {/* Banner Anti-Spam 3 lớp */}
      <div className="mx-3 mt-3 p-3 rounded-xl bg-accent-soft/60 border border-border-subtle text-xs text-ink-primary font-medium flex items-start gap-2">
        <svg className="w-4 h-4 shrink-0 mt-0.5 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75m-3-7.036A11.959 11.959 0 0 1 3.598 6 11.99 11.99 0 0 0 3 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285Z" />
        </svg>
        <span>{antiSpamPolicy?.notice}</span>
      </div>

      {/* Trạng thái đơn vừa gửi thành công */}
      {submittedOrder && (
        <div className="mx-3 mt-3 p-4 rounded-xl bg-status-success-bg border border-status-success/40 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-sm text-status-success inline-flex items-center gap-1.5 font-mono-num">
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
              </svg>
              Đã gửi đơn #{submittedOrder.maDonQr}
            </span>
            <button
              type="button"
              onClick={() => setSubmittedOrder(null)}
              className="min-h-[44px] px-3 text-xs text-ink-secondary font-bold cursor-pointer"
            >
              Đóng
            </button>
          </div>
          <p className="text-xs text-ink-primary">
            Tổng tạm tính: <b className="font-mono-num">{formatVND(submittedOrder.tongTienTamTinh)}</b> • Trạng thái:{' '}
            <b>
              {submittedOrder.batBuocThanhToanTruoc
                ? 'Chờ quét VietQR xác thực'
                : 'Đang chờ thu ngân duyệt 1 chạm'}
            </b>
          </p>
          {submittedOrder.batBuocThanhToanTruoc && submittedOrder.vietQrUrl && (
            <div className="bg-[#FFFFFF] p-3 rounded-xl border border-border-subtle flex flex-col items-center gap-1.5">
              <img
                src={submittedOrder.vietQrUrl}
                alt="VietQR thanh toán trước"
                className="w-48 h-48 object-contain"
              />
              <p className="text-xs font-mono-num font-bold text-accent">
                Nội dung CK: {submittedOrder.noiDungCK}
              </p>
            </div>
          )}
        </div>
      )}

      {/* AI Smart Upsell Strip */}
      {upsells.length > 0 && (
        <section className="px-3 mt-3 space-y-1.5">
          <p className="text-xs font-bold uppercase tracking-wide text-accent">
            Gợi ý gọi kèm
          </p>
          <div className="flex gap-2 overflow-x-auto pb-1">
            {upsells.map((u) => (
              <button
                key={u.maMon}
                type="button"
                onClick={() => quickAddUpsell(u)}
                className="shrink-0 min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-2 border border-border-strong hover:border-accent text-left active:scale-[0.98] transition cursor-pointer"
              >
                <p className="text-xs font-bold text-ink-primary">{u.badgeText}</p>
                <p className="text-[11px] text-ink-secondary">{u.lyDo}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Danh mục */}
      <div className="px-3 mt-3 flex gap-2 overflow-x-auto pb-1">
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setActiveCat(cat)}
            className={`shrink-0 min-h-[44px] px-4 py-2 rounded-full text-xs font-bold transition cursor-pointer ${
              activeCat === cat
                ? 'bg-accent text-accent-text'
                : 'bg-surface-2 border border-border-subtle text-ink-secondary hover:bg-surface-3'
            }`}
          >
            {cat}
          </button>
        ))}
      </div>

      {/* Danh sách món */}
      <main className="px-3 mt-3 grid grid-cols-1 gap-2.5">
        {filteredMenu.map((item) => {
          const sizes = Array.isArray(item.sizes) ? item.sizes : []
          const minPrice = sizes.length > 0 ? Math.min(...sizes.map((s) => Number(s?.giaBan || 0))) : 0
          const origPrice = sizes.length > 0 ? Math.min(...sizes.map((s) => Number(s?.giaGoc || s?.giaBan || 0))) : 0
          return (
            <button
              key={item.maMon}
              type="button"
              disabled={item.tamHet}
              onClick={() => openPicker(item)}
              className={`card w-full p-3.5 text-left flex items-center justify-between gap-3 transition ${
                item.tamHet
                  ? 'opacity-50 cursor-not-allowed'
                  : 'hover:border-accent active:scale-[0.99] cursor-pointer'
              }`}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold text-sm text-ink-primary">{item.tenMon}</span>
                  {item.bakeryMarkdown && (
                    <span className="px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger text-[11px] font-bold font-mono-num">
                      -{item.bakeryMarkdown.phanTramGiam}% sau {item.bakeryMarkdown.gioGiamGia}h
                    </span>
                  )}
                  {item.tamHet && (
                    <span className="px-1.5 py-0.5 rounded bg-surface-3 text-ink-muted text-[11px] font-bold">
                      Tạm hết
                    </span>
                  )}
                </div>
                <p className="text-xs text-ink-secondary">{item.nhomMon}</p>
                <div className="flex items-center gap-2 font-mono-num">
                  <span className="text-sm font-extrabold text-accent">{formatVND(minPrice)}</span>
                  {origPrice > minPrice && (
                    <span className="text-xs text-ink-muted line-through">{formatVND(origPrice)}</span>
                  )}
                </div>
              </div>
              <span className="w-11 h-11 rounded-xl bg-accent-soft text-accent-soft-text font-bold text-lg flex items-center justify-center shrink-0">
                +
              </span>
            </button>
          )
        })}
      </main>

      {/* Thanh Giỏ hàng dính đáy */}
      {cartCount > 0 && (
        <div className="fixed bottom-0 left-0 right-0 z-40 max-w-lg mx-auto p-3 bg-surface-2/95 backdrop-blur border-t border-border-subtle">
          <button
            type="button"
            onClick={() => setShowCheckout(true)}
            className="btn btn-primary w-full px-4 text-sm font-bold flex items-center justify-between"
          >
            <span>Xem giỏ ({cartCount} món)</span>
            <span className="font-mono-num">{formatVND(cartTotal)} →</span>
          </button>
        </div>
      )}

      {/* Modal chọn Size / Topping */}
      {picking && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center">
          <div className="bg-surface-2 border border-border-subtle w-full max-w-lg rounded-t-2xl sm:rounded-2xl p-5 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display font-bold text-lg text-ink-primary">{picking.tenMon}</h3>
              <button
                type="button"
                onClick={() => setPicking(null)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-3 text-ink-secondary hover:text-ink-primary flex items-center justify-center cursor-pointer"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-bold text-ink-secondary">Chọn Size</p>
              <div className="grid grid-cols-3 gap-2">
                {(Array.isArray(picking.sizes) ? picking.sizes : []).map((s) => (
                  <button
                    key={s.kichThuoc}
                    type="button"
                    onClick={() => setPickSize(s.kichThuoc)}
                    className={`min-h-[44px] p-2.5 rounded-xl border text-xs font-bold cursor-pointer transition ${
                      pickSize === s.kichThuoc
                        ? 'border-accent bg-accent-soft text-accent-soft-text'
                        : 'border-border-subtle bg-surface-1 text-ink-primary hover:bg-surface-3'
                    }`}
                  >
                    <div>Size {s.kichThuoc}</div>
                    <div className="font-mono-num font-extrabold mt-0.5">{formatVND(s.giaBan)}</div>
                  </button>
                ))}
              </div>
            </div>

            {(picking.modifierGroups || []).length > 0 && (
              <div className="space-y-3">
                {picking.modifierGroups.map((grp) => (
                  <div key={grp.id} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-ink-primary">
                        {grp.tenGroup}{' '}
                        {grp.batBuoc && (
                          <span className="px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger text-[11px] font-bold">
                            Bắt buộc
                          </span>
                        )}
                      </span>
                      <span className="text-xs text-ink-muted font-mono-num">
                        {Number(grp.soLuongMienPhi || 0) > 0 ? `Miễn phí ${grp.soLuongMienPhi} đầu • ` : ''}
                        Tối đa {grp.chonToiDa || 1}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {(grp.options || []).map((opt) => {
                        const sel = pickModifiers[opt.id]
                        return (
                          <div key={opt.id} className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={opt.tamHet}
                              onClick={() => toggleModifierOption(grp, opt)}
                              className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-bold transition ${
                                opt.tamHet
                                  ? 'opacity-40 bg-surface-3 border-border-subtle text-ink-muted line-through'
                                  : sel
                                  ? 'bg-accent text-accent-text border-accent cursor-pointer'
                                  : 'bg-surface-1 text-ink-primary border-border-subtle hover:bg-surface-3 cursor-pointer'
                              }`}
                            >
                              {opt.tenOption}
                              {Number(opt.giaThem || 0) > 0 ? (
                                <span className="font-mono-num"> (+{Math.round(opt.giaThem / 1000)}k)</span>
                              ) : (
                                ''
                              )}
                            </button>
                            {sel && Number(opt.toiDaSoLuong || 1) > 1 && (
                              <div className="inline-flex items-center border border-border-strong rounded-xl bg-surface-1 text-xs font-bold">
                                <button
                                  type="button"
                                  onClick={() => adjustModifierQty(grp, opt, -1)}
                                  className="min-w-[44px] min-h-[44px] text-ink-primary cursor-pointer"
                                >
                                  -
                                </button>
                                <span className="px-1.5 font-mono-num text-ink-primary">{sel.qty}</span>
                                <button
                                  type="button"
                                  onClick={() => adjustModifierQty(grp, opt, 1)}
                                  className="min-w-[44px] min-h-[44px] text-ink-primary cursor-pointer"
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
                ))}
              </div>
            )}

            {toppings.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-bold text-ink-secondary">Thêm Topping</p>
                <div className="flex flex-wrap gap-2">
                  {toppings.filter((t) => !t.tamHet).map((tp) => {
                    const selected = pickToppings.some((x) => x.maTopping === tp.maTopping)
                    return (
                      <button
                        key={tp.maTopping}
                        type="button"
                        onClick={() =>
                          setPickToppings((prev) =>
                            selected ? prev.filter((x) => x.maTopping !== tp.maTopping) : [...prev, tp]
                          )
                        }
                        className={`min-h-[44px] px-3.5 py-2 rounded-xl border text-xs font-bold cursor-pointer transition ${
                          selected
                            ? 'bg-accent text-accent-text border-accent'
                            : 'bg-surface-1 text-ink-primary border-border-subtle hover:bg-surface-3'
                        }`}
                      >
                        {tp.tenTopping}{' '}
                        <span className="font-mono-num">(+{Math.round(tp.giaTopping / 1000)}k)</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <input
              type="text"
              value={pickNote}
              onChange={(e) => setPickNote(e.target.value)}
              placeholder="Ghi chú (VD: 50% đường, ít đá)..."
              className="input text-xs"
            />

            <button
              type="button"
              onClick={confirmAddPick}
              className="btn btn-primary w-full text-sm font-bold"
            >
              Thêm vào giỏ
            </button>
          </div>
        </div>
      )}

      {/* Modal Xác nhận Gửi đơn QR */}
      {showCheckout && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center">
          <form
            onSubmit={handleSubmitQrOrder}
            className="bg-surface-2 border border-border-subtle w-full max-w-lg rounded-t-2xl sm:rounded-2xl p-5 space-y-3.5 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display font-bold text-lg text-ink-primary">
                Xác nhận đơn — {table.tenBan}
              </h3>
              <button
                type="button"
                onClick={() => setShowCheckout(false)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-3 text-ink-secondary hover:text-ink-primary flex items-center justify-center cursor-pointer"
              >
                <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="divide-y divide-border-subtle max-h-52 overflow-y-auto">
              {cart.map((c) => (
                <div key={c.uid} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-bold text-ink-primary">
                      {c.tenMon} ({c.kichThuoc})
                    </p>
                    {c.toppings.length > 0 && (
                      <p className="text-xs text-accent-soft-text">
                        + {c.toppings.map((t) => t.tenTopping).join(', ')}
                      </p>
                    )}
                    {c.ghiChu && <p className="text-xs text-ink-secondary italic">{c.ghiChu}</p>}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => updateCartQty(c.uid, -1)}
                      className="min-w-[44px] min-h-[44px] rounded-lg bg-surface-3 border border-border-subtle text-ink-primary font-bold cursor-pointer"
                    >
                      -
                    </button>
                    <span className="font-mono-num font-bold w-6 text-center text-ink-primary">{c.soLuong}</span>
                    <button
                      type="button"
                      onClick={() => updateCartQty(c.uid, 1)}
                      className="min-w-[44px] min-h-[44px] rounded-lg bg-surface-3 border border-border-subtle text-ink-primary font-bold cursor-pointer"
                    >
                      +
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={tenKhach}
                onChange={(e) => setTenKhach(e.target.value)}
                placeholder="Tên của bạn (tùy chọn)"
                className="input text-xs"
              />
              <input
                type="tel"
                value={soDienThoai}
                onChange={(e) => setSoDienThoai(e.target.value)}
                placeholder="SĐT tích điểm (tùy chọn)"
                className="input text-xs"
              />
            </div>

            <input
              type="text"
              value={ghiChuChung}
              onChange={(e) => setGhiChuChung(e.target.value)}
              placeholder="Ghi chú chung cho quán..."
              className="input text-xs"
            />

            <div className="flex items-center justify-between pt-1 text-sm font-bold text-ink-primary">
              <span>Tổng tạm tính:</span>
              <span className="font-mono-num text-accent">{formatVND(cartTotal)}</span>
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="btn btn-primary w-full text-sm font-bold"
            >
              {submitting ? 'Đang gửi đơn...' : 'Gửi đơn tới Quầy Thu ngân'}
            </button>
          </form>
        </div>
      )}
    </div>
  )
}
