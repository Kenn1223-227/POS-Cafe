import { useState, useEffect, useCallback, useRef } from 'react'
import toast from 'react-hot-toast'
import { orderService } from '../../../services/orderService'
import { sanPhamService } from '../../../services/sanPhamService'
import { authService } from '../../../services/authService'
import { formatVND, formatDateTime, getTodayISO } from '../../../utils/format'
import { parseStaffQuickList } from '../../../utils/staffQuickList'
import { newIdempotencyKey } from '../../../utils/idempotency'
import ConfirmPinModal from '../../../components/ConfirmPinModal'

const REFUND_METHODS = [
  { value: 'TIEN_MAT', label: 'Tiền mặt (cộng/trừ quỹ két)' },
  { value: 'CHUYEN_KHOAN', label: 'Chuyển khoản' },
  { value: 'THE', label: 'Quẹt Thẻ' },
]

export default function PaidOrdersRefundModal({ isOpen, onClose, isManager, onRefundSuccess }) {
  const [ngay, setNgay] = useState(() => getTodayISO())
  const [orders, setOrders] = useState([])
  const [loading, setLoading] = useState(false)

  const [selectedOrder, setSelectedOrder] = useState(null)
  const [refundOrderDetail, setRefundOrderDetail] = useState(null)
  const [refundSelectedIds, setRefundSelectedIds] = useState([])
  const [lyDo, setLyDo] = useState('')
  const [phuongThucHoan, setPhuongThucHoan] = useState('TIEN_MAT')
  const [hoanKho, setHoanKho] = useState(false)
  const [managerPin, setManagerPin] = useState('')
  const [approvers, setApprovers] = useState([])
  const [maNVDuyet, setMaNVDuyet] = useState('')
  const [refundIdemKey, setRefundIdemKey] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // Chế độ Đổi món sau thanh toán (Swap Item — không cần hủy cả hóa đơn nếu món chưa pha!)
  const [swapOrderDetail, setSwapOrderDetail] = useState(null)
  const [menuList, setMenuList] = useState([])
  const [toppingList, setToppingList] = useState([])
  const [selectedSwapCTHD, setSelectedSwapCTHD] = useState('')
  const [maMonMoi, setMaMonMoi] = useState('')
  const [kichThuocMoi, setKichThuocMoi] = useState('M')
  const [soLuongMoi, setSoLuongMoi] = useState(1)
  const [ghiChuMoi, setGhiChuMoi] = useState('')
  const [swapToppings, setSwapToppings] = useState([])
  const [swapModifiers, setSwapModifiers] = useState([])
  const [ptttChenhLech, setPtttChenhLech] = useState('TIEN_MAT')
  const [lyDoDoi, setLyDoDoi] = useState('Khách xin đổi món ngay tại quầy')
  const [loadingSwapDetail, setLoadingSwapDetail] = useState(false)
  const [pinChallenge, setPinChallenge] = useState(null)
  const historySeqRef = useRef(0)

  const loadHistory = useCallback(async () => {
    const reqId = ++historySeqRef.current
    setLoading(true)
    try {
      const list = await orderService.getLichSuHomNay(ngay)
      if (reqId !== historySeqRef.current) return
      setOrders(Array.isArray(list) ? list : [])
    } catch {
      if (reqId === historySeqRef.current) setOrders([])
    } finally {
      if (reqId === historySeqRef.current) setLoading(false)
    }
  }, [ngay])

  useEffect(() => {
    if (!isOpen) return undefined
    const t = setTimeout(() => {
      void loadHistory()
      authService
        .getStaffQuickList()
        .then((res) => {
          const list = parseStaffQuickList(res).filter((s) => s.coQuyenDuyetPin && s.daDatPin)
          setApprovers(list)
          if (list.length > 0) setMaNVDuyet((prev) => prev || list[0].maNV)
        })
        .catch(() => {})
    }, 0)
    return () => clearTimeout(t)
  }, [isOpen, loadHistory])

  if (!isOpen) return null

  const openRefundForm = async (order) => {
    setSwapOrderDetail(null)
    setSelectedOrder(order)
    setRefundOrderDetail(null)
    setRefundSelectedIds([])
    setLyDo('')
    setPhuongThucHoan(
      ['TIEN_MAT', 'CHUYEN_KHOAN', 'THE'].includes(order.phuongThucTT)
        ? order.phuongThucTT
        : 'TIEN_MAT'
    )
    setHoanKho(false)
    setManagerPin('')
    setRefundIdemKey(newIdempotencyKey())
    try {
      const detail = await orderService.getById(order.maHoaDon)
      setRefundOrderDetail(detail)
      const activeIds = (detail?.danhSachMon || [])
        .filter((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy')
        .map((m) => m.maCTHD)
      setRefundSelectedIds(activeIds)
    } catch {
      // fallback full refund if detail fails
    }
  }

  const openSwapForm = async (order) => {
    setSelectedOrder(null)
    setLoadingSwapDetail(true)
    try {
      const [detail, menus, tops] = await Promise.all([
        orderService.getById(order.maHoaDon),
        menuList.length > 0 ? Promise.resolve(menuList) : sanPhamService.getMenu(),
        toppingList.length > 0 ? Promise.resolve(toppingList) : orderService.getToppings().catch(() => []),
      ])
      const validMenus = Array.isArray(menus) ? menus.filter((m) => !m.tamHet) : []
      setMenuList(validMenus)
      setToppingList(Array.isArray(tops) ? tops.filter((t) => !t.tamHet) : [])
      const swappable = (detail?.danhSachMon || []).filter(
        (m) => !m.daHuy && ['ChoPhaChe', 'ChoPha', 'DangLam', 'DaXong', 'DaPhucVu'].includes(m.trangThaiPhaChe)
      )
      if (swappable.length === 0) {
        toast.error(
          'Tất cả các món trong đơn này đã được phục vụ hoặc đã hủy, không thể đổi món!'
        )
        return
      }
      const firstItem = swappable[0]
      const defaultNewMon = validMenus.find((m) => m.maMon !== firstItem.maMon) || validMenus[0]
      setSwapOrderDetail(detail)
      setSelectedSwapCTHD(String(firstItem.maCTHD))
      setMaMonMoi(defaultNewMon?.maMon || '')
      setKichThuocMoi(defaultNewMon?.sizes?.[0]?.kichThuoc || 'M')
      setSoLuongMoi(Number(firstItem.soLuong || 1))
      setGhiChuMoi(firstItem.ghiChu || '')
      setSwapToppings([])
      setSwapModifiers([])
      setPtttChenhLech(
        ['TIEN_MAT', 'CHUYEN_KHOAN', 'THE'].includes(order.phuongThucTT)
          ? order.phuongThucTT
          : 'TIEN_MAT'
      )
      setLyDoDoi('Khách xin đổi món ngay tại quầy')
    } catch {
      toast.error('Không tải được chi tiết hóa đơn để đổi món!')
    } finally {
      setLoadingSwapDetail(false)
    }
  }

  const handleSubmitSwap = async (e) => {
    e.preventDefault()
    if (!swapOrderDetail || !selectedSwapCTHD || !maMonMoi) return
    const targetOldItem = (swapOrderDetail.danhSachMon || []).find(
      (m) => String(m.maCTHD) === String(selectedSwapCTHD)
    )
    const isInProgressOrDone = ['DangLam', 'DaXong', 'DaPhucVu'].includes(targetOldItem?.trangThaiPhaChe)
    const requiresPrebillPin = Boolean(swapOrderDetail?.daInTamTinh)
    const requiresPin = (isInProgressOrDone || requiresPrebillPin) && !isManager
    if (requiresPin && !/^\d{4,6}$/.test(managerPin.trim())) {
      return toast.error(
        requiresPrebillPin
          ? 'Hóa đơn đã in tạm tính — đổi món yêu cầu mã PIN Quản lý (4–6 số)!'
          : 'Đổi món đang pha / đã xong / đã phục vụ yêu cầu mã PIN Quản lý (4–6 số) để xác nhận hao hụt!'
      )
    }
    const swapPayload = {
      maCTHD: Number(selectedSwapCTHD),
      newItem: {
        maMon: maMonMoi,
        kichThuoc: kichThuocMoi,
        soLuong: Number(soLuongMoi || 1),
        ghiChu: ghiChuMoi.trim() || null,
        toppings: swapToppings.map((t) => ({ maTopping: t.maTopping, soLuongMoiLy: Number(t.soLuong || 1) })),
        modifiers: swapModifiers.map((m) => ({ optionId: m.optionId, groupId: m.groupId, qty: Number(m.qty || 1) })),
      },
      phuongThucBuHoan: ptttChenhLech,
      lyDo: lyDoDoi.trim() || 'Khách xin đổi món tại quầy',
      forceWasteIfInProgress: isInProgressOrDone,
      managerPin: (isInProgressOrDone || requiresPrebillPin) && managerPin.trim() ? managerPin.trim() : null,
      maNVDuyet: (isInProgressOrDone || requiresPrebillPin) && !isManager && maNVDuyet ? maNVDuyet : null,
    }
    setSubmitting(true)
    try {
      const res = await orderService.swapOrderItem(swapPayload)
      toast.success(res.message, { duration: 5000 })
      setSwapOrderDetail(null)
      setManagerPin('')
      await loadHistory()
      if (typeof onRefundSuccess === 'function') {
        onRefundSuccess(res)
      }
    } catch (err) {
      const status = err?.response?.status
      const maLoi = String(err?.response?.data?.maLoi || '').toUpperCase()
      const code = String(err?.response?.data?.code || '').toUpperCase()
      if (status === 403 && (maLoi === 'CAN_PIN_QUAN_LY' || code === 'PREBILL_SWAP_FORBIDDEN' || code === 'CAN_PIN_QUAN_LY')) {
        setPinChallenge({
          title: '🔒 Yêu cầu PIN Quản lý để Đổi món',
          message: err.response?.data?.message || 'Thao tác đổi món yêu cầu mã PIN Quản lý (4–6 số):',
          onSubmitPin: async (pin) => {
            const res = await orderService.swapOrderItem({
              ...swapPayload,
              forceWasteIfInProgress: true,
              managerPin: pin,
            })
            toast.success(res.message, { duration: 5000 })
            setSwapOrderDetail(null)
            setManagerPin('')
            await loadHistory()
            if (typeof onRefundSuccess === 'function') onRefundSuccess(res)
          },
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitRefund = async (e) => {
    e.preventDefault()
    if (!selectedOrder) return
    if (lyDo.trim().length < 3) {
      return toast.error('Vui lòng nhập lý do hoàn tiền tối thiểu 3 ký tự!')
    }
    if (!isManager && !/^\d{4,6}$/.test(managerPin.trim())) {
      return toast.error('Hoàn tiền sau thanh toán yêu cầu mã PIN Quản lý (4–6 số)!')
    }
    const activeItems = (refundOrderDetail?.danhSachMon || []).filter(
      (m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy'
    )
    if (activeItems.length > 0 && refundSelectedIds.length === 0) {
      return toast.error('Vui lòng chọn ít nhất 1 món cần hoàn tiền!')
    }
    const selectedActiveItems = activeItems.filter((m) => refundSelectedIds.includes(m.maCTHD))
    if (selectedActiveItems.length > 0 && selectedActiveItems.every((m) => m.laMonTang)) {
      return toast.error('Không thể hoàn tiền mặt/ví cho món tặng miễn phí (0đ)!')
    }
    const isPartial =
      activeItems.length > 1 &&
      refundSelectedIds.length > 0 &&
      refundSelectedIds.length < activeItems.length

    const idemKey = refundIdemKey || newIdempotencyKey()
    if (!refundIdemKey) setRefundIdemKey(idemKey)
    const refundPayload = {
      maHoaDon: selectedOrder.maHoaDon,
      lyDo: lyDo.trim(),
      phuongThucHoan,
      hoanKho,
      managerPin: managerPin.trim() || null,
      maNVDuyet: !isManager && maNVDuyet ? maNVDuyet : null,
      dsMaCTHDHoan: isPartial ? refundSelectedIds : null,
      idempotencyKey: idemKey,
    }
    setSubmitting(true)
    try {
      const res = await orderService.hoanTienSauTT(refundPayload)
      toast.success(res.message)
      setSelectedOrder(null)
      setRefundOrderDetail(null)
      setRefundIdemKey('')
      await loadHistory()
      if (typeof onRefundSuccess === 'function') {
        onRefundSuccess(res)
      }
    } catch (err) {
      const status = err?.response?.status
      const maLoi = String(err?.response?.data?.maLoi || '').toUpperCase()
      const code = String(err?.response?.data?.code || '').toUpperCase()
      if (status === 403 && (maLoi === 'CAN_PIN_QUAN_LY' || code === 'CAN_PIN_QUAN_LY')) {
        setPinChallenge({
          title: '🔒 Yêu cầu PIN Quản lý để Hoàn tiền',
          message: err.response?.data?.message || 'Hoàn tiền sau thanh toán yêu cầu mã PIN Quản lý (4–6 số):',
          onSubmitPin: async (pin) => {
            const res = await orderService.hoanTienSauTT({
              ...refundPayload,
              managerPin: pin,
              idempotencyKey: newIdempotencyKey(),
            })
            toast.success(res.message)
            setSelectedOrder(null)
            setRefundOrderDetail(null)
            setRefundIdemKey('')
            await loadHistory()
            if (typeof onRefundSuccess === 'function') onRefundSuccess(res)
          },
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-surface-1 text-ink-primary border border-border-subtle rounded-2xl max-w-2xl w-full p-5 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
          <div>
            <h3 className="font-display font-semibold text-lg text-ink-primary flex items-center gap-2">
              <svg className="w-5 h-5 text-accent shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3" />
              </svg>
              <span>Đơn Đã Thanh Toán &amp; Hoàn Tiền Sau Thu (Post-Payment Refund)</span>
            </h3>
            <p className="text-[11px] text-ink-secondary">
              Phục vụ đổi món / hoàn tiền đơn đã thu tiền • Bắt buộc có Quản lý hoặc PIN Quản lý &amp; ghi Audit Log bất biến
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="date"
              value={ngay}
              onChange={(e) => setNgay(e.target.value)}
              className="min-h-[44px] px-2.5 py-1.5 border border-border-strong bg-surface-1 text-ink-primary rounded-lg text-xs font-bold font-mono-num"
            />
            <button
              type="button"
              onClick={onClose}
              className="min-w-[44px] min-h-[44px] rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-subtle font-bold text-ink-primary cursor-pointer transition-colors"
            >
              ✕
            </button>
          </div>
        </div>

        {swapOrderDetail ? (
          (() => {
            const swappableItems = (swapOrderDetail.danhSachMon || []).filter(
              (m) => !m.daHuy && ['ChoPhaChe', 'ChoPha', 'DangLam', 'DaXong', 'DaPhucVu'].includes(m.trangThaiPhaChe)
            )
            const currentOldItem = swappableItems.find(
              (m) => String(m.maCTHD) === String(selectedSwapCTHD)
            )
            const isInProgressOrDone = ['DangLam', 'DaXong', 'DaPhucVu'].includes(currentOldItem?.trangThaiPhaChe)
            const requiresPrebillPin = Boolean(swapOrderDetail?.daInTamTinh)
            const newProduct = menuList.find((m) => m.maMon === maMonMoi)
            const newSizeObj =
              newProduct?.sizes?.find((s) => s.kichThuoc === kichThuocMoi) ||
              newProduct?.sizes?.[0]
            const donGiaMoi = Number(newSizeObj?.giaBan || 0)
            const swapModPerCup = swapModifiers.reduce((s, m) => s + Number(m.giaThem || 0) * Number(m.qty || 1), 0)
            const swapTpPerCup = swapToppings.reduce((s, t) => s + Number(t.giaTopping || 0) * Number(t.soLuong || 1), 0)
            const thanhTienCu = Number(currentOldItem?.thanhTien || 0)
            const thanhTienMoi = (donGiaMoi + swapModPerCup + swapTpPerCup) * Number(soLuongMoi || 1)
            const chenhLech = thanhTienMoi - thanhTienCu

            return (
              <form
                onSubmit={handleSubmitSwap}
                className="space-y-3 bg-surface-2 p-4 rounded-xl border border-border-subtle"
              >
                <div className="flex items-center justify-between">
                  <h4 className="font-extrabold text-sm text-ink-primary">
                    Đổi món nhanh trên Hóa đơn <span className="font-mono-num">#{swapOrderDetail.maHoaDon}</span> (chưa pha chế)
                  </h4>
                  <button
                    type="button"
                    onClick={() => setSwapOrderDetail(null)}
                    className="min-h-[36px] text-xs font-bold text-ink-secondary hover:text-ink-primary cursor-pointer"
                  >
                    ← Quay lại danh sách
                  </button>
                </div>

                <div>
                  <label className="block font-bold text-ink-secondary mb-1">
                    1. Chọn món cần đổi (hỗ trợ cả món đang pha / đã xong kèm PIN duyệt hao hụt):
                  </label>
                  <select
                    value={selectedSwapCTHD}
                    onChange={(e) => {
                      const val = e.target.value
                      setSelectedSwapCTHD(val)
                      const found = swappableItems.find((m) => String(m.maCTHD) === String(val))
                      if (found) {
                        const altMon = menuList.find((m) => m.maMon !== found.maMon) || menuList[0]
                        if (altMon) {
                          setMaMonMoi(altMon.maMon)
                          setKichThuocMoi(altMon.sizes?.[0]?.kichThuoc || 'M')
                        }
                        setSoLuongMoi(Number(found.soLuong || 1))
                        setGhiChuMoi(found.ghiChu || '')
                        setSwapToppings([])
                        setSwapModifiers([])
                      }
                    }}
                    className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                  >
                    {swappableItems.map((m) => (
                      <option key={m.maCTHD} value={m.maCTHD}>
                        {m.tenMon} (Size {m.kichThuoc}) ×{m.soLuong} [{m.trangThaiPhaChe}] — {formatVND(m.thanhTien)}
                      </option>
                    ))}
                  </select>
                </div>

                {(isInProgressOrDone || requiresPrebillPin) && (
                  <div className="p-3 rounded-xl bg-status-warning-bg border border-border-strong space-y-2">
                    <p className="font-bold text-status-warning">
                      {isInProgressOrDone
                        ? `Món đã sang trạng thái ${currentOldItem?.trangThaiPhaChe} — đổi món sẽ ghi nhận Hao hụt (Waste)!`
                        : 'Hóa đơn đã in tạm tính (Pre-bill) — đổi món bắt buộc xác thực PIN Quản lý!'}
                    </p>
                    {!isManager && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {approvers.length > 0 && (
                          <select
                            value={maNVDuyet}
                            onChange={(e) => setMaNVDuyet(e.target.value)}
                            className="min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                          >
                            {approvers.map((ap) => (
                              <option key={ap.maNV} value={ap.maNV}>
                                {ap.laCaTruong && Number(ap.vaiTro) !== 1 ? 'Ca trưởng: ' : 'Quản lý: '}
                                {ap.tenNV} ({ap.maNV})
                              </option>
                            ))}
                          </select>
                        )}
                        <input
                          type="password"
                          required
                          value={managerPin}
                          onChange={(e) => setManagerPin(e.target.value)}
                          placeholder="Nhập PIN Quản lý 4–6 số..."
                          className="min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-mono-num text-sm tracking-widest"
                        />
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div className="sm:col-span-2">
                    <label className="block font-bold text-ink-secondary mb-1">2. Đổi sang món mới:</label>
                    <select
                      value={maMonMoi}
                      onChange={(e) => {
                        const nextMa = e.target.value
                        setMaMonMoi(nextMa)
                        setSwapToppings([])
                        setSwapModifiers([])
                        const sp = menuList.find((m) => m.maMon === nextMa)
                        if (sp?.sizes?.length && !sp.sizes.some((s) => s.kichThuoc === kichThuocMoi)) {
                          setKichThuocMoi(sp.sizes[0].kichThuoc)
                        }
                      }}
                      className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                    >
                      {menuList.map((m) => (
                        <option key={m.maMon} value={m.maMon}>
                          {m.tenMon} ({m.nhomMon})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-ink-secondary mb-1">Size &amp; Số lượng:</label>
                    <div className="flex gap-1.5">
                      <select
                        value={kichThuocMoi}
                        onChange={(e) => setKichThuocMoi(e.target.value)}
                        className="flex-1 min-h-[44px] px-2 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                      >
                        {(newProduct?.sizes || []).map((s) => (
                          <option key={s.kichThuoc} value={s.kichThuoc}>
                            {s.kichThuoc} ({formatVND(s.giaBan)})
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={soLuongMoi}
                        onChange={(e) => setSoLuongMoi(Math.max(1, Number(e.target.value || 1)))}
                        className="w-14 min-h-[44px] px-2 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary text-center font-bold font-mono-num"
                      />
                    </div>
                  </div>
                </div>

                {/* Bộ chọn Modifier & Topping đi kèm món đổi (FS-099) */}
                {(Array.isArray(newProduct?.modifierGroups) && newProduct.modifierGroups.length > 0) && (
                  <div className="bg-surface-1 rounded-xl p-2.5 border border-border-subtle space-y-1.5">
                    <p className="text-[11px] font-bold text-ink-secondary">Tùy chọn (Modifiers):</p>
                    <div className="flex flex-wrap gap-1.5">
                      {newProduct.modifierGroups.flatMap((grp) =>
                        (grp.options || []).filter((opt) => !opt.tamHet).map((opt) => {
                          const selected = swapModifiers.some((m) => Number(m.optionId) === Number(opt.id))
                          return (
                            <button
                              key={`${grp.id}-${opt.id}`}
                              type="button"
                              onClick={() =>
                                setSwapModifiers((prev) =>
                                  selected
                                    ? prev.filter((m) => Number(m.optionId) !== Number(opt.id))
                                    : [
                                        ...prev,
                                        {
                                          groupId: grp.id,
                                          optionId: opt.id,
                                          tenOption: opt.tenOption,
                                          giaThem: Number(opt.giaThem || 0),
                                          qty: 1,
                                        },
                                      ]
                                )
                              }
                              className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors ${
                                selected
                                  ? 'bg-accent text-accent-text border-accent'
                                  : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
                              }`}
                            >
                              {opt.tenOption}
                              {Number(opt.giaThem || 0) > 0 ? ` (+${formatVND(opt.giaThem)})` : ''}
                            </button>
                          )
                        })
                      )}
                    </div>
                  </div>
                )}

                {toppingList.length > 0 && (
                  <div className="bg-surface-1 rounded-xl p-2.5 border border-border-subtle space-y-1.5">
                    <p className="text-[11px] font-bold text-ink-secondary">Topping thêm cho món mới:</p>
                    <div className="flex flex-wrap gap-1.5">
                      {toppingList.map((tp) => {
                        const selected = swapToppings.some((t) => t.maTopping === tp.maTopping)
                        return (
                          <button
                            key={tp.maTopping}
                            type="button"
                            onClick={() =>
                              setSwapToppings((prev) =>
                                selected
                                  ? prev.filter((t) => t.maTopping !== tp.maTopping)
                                  : [
                                      ...prev,
                                      {
                                        maTopping: tp.maTopping,
                                        tenTopping: tp.tenTopping,
                                        giaTopping: Number(tp.giaTopping || 0),
                                        soLuong: 1,
                                      },
                                    ]
                              )
                            }
                            className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors ${
                              selected
                                ? 'bg-accent text-accent-text border-accent'
                                : 'bg-surface-2 hover:bg-surface-3 text-ink-primary border-border-subtle'
                            }`}
                          >
                            + {tp.tenTopping} (<span className="font-mono-num">{formatVND(tp.giaTopping)}</span>)
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block font-bold text-ink-secondary mb-1">Ghi chú pha chế mới:</label>
                    <input
                      type="text"
                      value={ghiChuMoi}
                      onChange={(e) => setGhiChuMoi(e.target.value)}
                      placeholder="VD: Ít ngọt, 50% đá..."
                      className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-ink-secondary mb-1">
                      Phương thức thu bù / hoàn chênh lệch:
                    </label>
                    <select
                      value={ptttChenhLech}
                      onChange={(e) => setPtttChenhLech(e.target.value)}
                      className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                    >
                      {REFUND_METHODS.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-surface-1 border border-border-subtle flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-ink-secondary">
                      Món cũ: <b className="font-mono-num text-ink-primary">{formatVND(thanhTienCu)}</b> → Món mới: <b className="font-mono-num text-ink-primary">{formatVND(thanhTienMoi)}</b>
                    </p>
                  </div>
                  <div
                    className={`px-3 py-1 rounded-lg font-extrabold font-mono-num text-xs ${
                      chenhLech > 0
                        ? 'bg-status-warning-bg text-status-warning'
                        : chenhLech < 0
                        ? 'bg-status-success-bg text-status-success'
                        : 'bg-surface-2 text-ink-secondary'
                    }`}
                  >
                    {chenhLech > 0
                      ? `Thu thêm khách: +${formatVND(chenhLech)}`
                      : chenhLech < 0
                      ? `Hoàn lại khách: -${formatVND(Math.abs(chenhLech))}`
                      : 'Ngang giá (0đ)'}
                  </div>
                </div>

                <div className="flex justify-end gap-2 pt-2 border-t border-border-subtle">
                  <button
                    type="button"
                    onClick={() => setSwapOrderDetail(null)}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="min-h-[44px] px-5 py-2 rounded-xl btn btn-primary font-extrabold"
                  >
                    {submitting ? 'Đang đổi món...' : 'Xác nhận đổi món & cập nhật KDS'}
                  </button>
                </div>
              </form>
            )
          })()
        ) : selectedOrder ? (
          <form onSubmit={handleSubmitRefund} className="space-y-3 bg-status-danger-bg p-4 rounded-xl border border-border-strong">
            <div className="flex items-center justify-between">
              <h4 className="font-extrabold text-sm text-status-danger">
                Xác nhận Hoàn tiền Hóa đơn <span className="font-mono-num">#{selectedOrder.maHoaDon}</span>
              </h4>
              <button
                type="button"
                onClick={() => setSelectedOrder(null)}
                className="min-h-[36px] text-xs font-bold text-ink-secondary hover:text-ink-primary cursor-pointer"
              >
                ← Chọn hóa đơn khác
              </button>
            </div>

            <div className="bg-surface-1 rounded-xl p-3 border border-border-subtle grid grid-cols-2 gap-2 text-ink-primary">
              <p>Bàn / Loại: <b>{selectedOrder.tenBan || 'Mang đi'}</b></p>
              <p>Tổng đã thu: <b className="text-status-danger font-mono-num text-sm">{formatVND(selectedOrder.tongTienThanhToan)}</b></p>
              <p>PTTT gốc: <b>{selectedOrder.phuongThucTT || 'TIEN_MAT'}</b></p>
              <p>Thu lúc: <b className="font-mono-num">{formatDateTime(selectedOrder.thoiGianThanhToan)}</b></p>
            </div>

            {/* Chọn món cần hoàn (hỗ trợ Hoàn tiền 1 phần từng món hoặc Hoàn toàn bộ hóa đơn) */}
            {refundOrderDetail?.danhSachMon?.length > 0 && (
              <div className="bg-surface-1 rounded-xl p-3 border border-border-subtle space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-ink-primary">
                    Chọn món hoàn tiền (bỏ tích các món khách vẫn giữ để Hoàn tiền 1 phần):
                  </span>
                </div>
                <div className="divide-y divide-border-subtle max-h-40 overflow-y-auto">
                  {refundOrderDetail.danhSachMon
                    .filter((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy')
                    .map((m) => {
                      const checked = refundSelectedIds.includes(m.maCTHD)
                      return (
                        <label
                          key={m.maCTHD}
                          className="py-1.5 px-1 flex items-center justify-between gap-2 cursor-pointer hover:bg-surface-2 rounded min-h-[40px]"
                        >
                          <span className="flex items-center gap-2 font-semibold text-ink-primary">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setRefundIdemKey(newIdempotencyKey())
                                setRefundSelectedIds((prev) =>
                                  checked
                                    ? prev.filter((id) => id !== m.maCTHD)
                                    : [...prev, m.maCTHD]
                                )
                              }}
                              className="w-4 h-4 accent-[var(--status-danger)]"
                            />
                            {m.tenMon} (Size {m.kichThuoc}) <span className="font-mono-num">×{m.soLuong}</span>
                            {m.laMonTang && (
                              <span className="px-1.5 py-0.5 rounded bg-accent-soft text-accent-soft-text text-[10px] font-bold">
                                Món tặng (0đ)
                              </span>
                            )}
                          </span>
                          <b className="text-ink-primary font-mono-num">{formatVND(m.thanhTien)}</b>
                        </label>
                      )
                    })}
                </div>
              </div>
            )}

            <div>
              <label className="block font-bold text-ink-primary mb-1">Phương thức hoàn tiền cho khách</label>
              <select
                value={phuongThucHoan}
                onChange={(e) => setPhuongThucHoan(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
              >
                {REFUND_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-bold text-ink-primary mb-1">Lý do hoàn tiền / đổi món *</label>
              <input
                type="text"
                required
                minLength={3}
                value={lyDo}
                onChange={(e) => setLyDo(e.target.value)}
                placeholder="VD: Khách đổi sang Trà Vải size L / Lỡ nhập sai món..."
                className="w-full min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary"
              />
            </div>

            <label className="flex items-start gap-2 p-2.5 rounded-xl bg-surface-1 border border-border-subtle cursor-pointer">
              <input
                type="checkbox"
                checked={hoanKho}
                onChange={(e) => setHoanKho(e.target.checked)}
                className="mt-0.5 accent-[var(--accent-primary)]"
              />
              <span className="text-ink-primary">
                <b>Hoàn trả nguyên liệu về kho</b> (chỉ tích nếu Barista <b>CHƯA</b> pha chế; nếu đã pha xong sẽ mặc định ghi nhận Hao hụt).
              </span>
            </label>

            {!isManager && (
              <div className="p-3 rounded-xl bg-surface-1 border border-border-strong space-y-2">
                <label className="block font-bold text-status-danger">
                  Phê duyệt Quản lý / Ca trưởng (xác thực PIN O(1)) *
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {approvers.length > 0 && (
                    <select
                      value={maNVDuyet}
                      onChange={(e) => setMaNVDuyet(e.target.value)}
                      className="min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-bold"
                    >
                      {approvers.map((ap) => (
                        <option key={ap.maNV} value={ap.maNV}>
                          {ap.laCaTruong && Number(ap.vaiTro) !== 1 ? 'Ca trưởng: ' : 'Quản lý: '}
                          {ap.tenNV} ({ap.maNV})
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="password"
                    required
                    value={managerPin}
                    onChange={(e) => setManagerPin(e.target.value)}
                    placeholder="Nhập PIN 4–6 số..."
                    className="min-h-[44px] px-3 py-2 border border-border-strong rounded-xl bg-surface-1 text-ink-primary font-mono-num text-sm tracking-widest"
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-border-subtle">
              <button
                type="button"
                onClick={() => setSelectedOrder(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={submitting || ((refundOrderDetail?.danhSachMon || []).some((m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy') && refundSelectedIds.length === 0)}
                className="min-h-[44px] px-5 py-2 rounded-xl bg-status-danger hover:opacity-90 text-white font-extrabold font-mono-num cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {(() => {
                  if (submitting) return 'Đang xử lý...'
                  const activeItems = (refundOrderDetail?.danhSachMon || []).filter(
                    (m) => !m.daHuy && m.trangThaiPhaChe !== 'DaHuy'
                  )
                  const isPartial =
                    activeItems.length > 0 &&
                    refundSelectedIds.length > 0 &&
                    refundSelectedIds.length < activeItems.length
                  const paidTotal = Number(selectedOrder.tongTienThanhToan || 0)
                  if (activeItems.length > 0 && refundSelectedIds.length === 0) {
                    return `Xác nhận hoàn ${formatVND(0)}`
                  }
                  if (isPartial) {
                    const selectedSum = activeItems
                      .filter((m) => refundSelectedIds.includes(m.maCTHD))
                      .reduce((s, m) => s + Number(m.thanhTien || 0), 0)
                    const totalItemsSum = activeItems.reduce((s, m) => s + Number(m.thanhTien || 0), 0)
                    const estRefund =
                      totalItemsSum > 0 && paidTotal > 0 && Math.abs(totalItemsSum - paidTotal) > 1
                        ? Math.round((selectedSum / totalItemsSum) * paidTotal)
                        : selectedSum
                    return `Xác nhận hoàn ${formatVND(estRefund)}`
                  }
                  return `Xác nhận hoàn ${formatVND(paidTotal)}`
                })()}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {loading ? (
              <p className="text-center py-8 text-ink-muted">Đang tải danh sách hóa đơn...</p>
            ) : orders.length === 0 ? (
              <p className="text-center py-8 text-ink-muted italic">
                Chưa có hóa đơn đã thanh toán nào trong ngày <span className="font-mono-num">{ngay}</span>
              </p>
            ) : (
              orders.map((o) => (
                <div
                  key={o.maHoaDon}
                  className={`p-3 rounded-xl border border-border-subtle flex flex-wrap items-center justify-between gap-2 ${
                    o.daHoanTien ? 'bg-surface-3 opacity-75' : 'bg-surface-2'
                  }`}
                >
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {Number(o.soThuTuNgay) > 0 && (
                        <span className="px-2 py-0.5 rounded bg-surface-1 border border-border-strong text-accent font-black font-mono-num text-[11px]">
                          SỐ #{String(o.soThuTuNgay).padStart(2, '0')}
                        </span>
                      )}
                      <span className="font-mono-num font-extrabold text-ink-primary">#{o.maHoaDon}</span>
                      <span className="px-2 py-0.5 rounded bg-accent-soft text-accent-soft-text font-bold text-[10px]">
                        {o.tenBan || 'Mang đi'}
                      </span>
                      {o.daHoanTien ? (
                        <span className="px-2 py-0.5 rounded-full bg-status-danger-bg text-status-danger font-extrabold text-[10px]">
                          ĐÃ HOÀN TIỀN
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-status-success-bg text-status-success font-extrabold text-[10px]">
                          {o.phuongThucTT || 'TIEN_MAT'}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-ink-secondary mt-0.5">
                      <span className="font-mono-num">{o.tongLy}</span> ly • Thu lúc <span className="font-mono-num">{formatDateTime(o.thoiGianThanhToan)}</span>
                      {o.tenKH ? ` • KH: ${o.tenKH}` : ''}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <span className="font-black font-mono-num text-sm text-status-success">
                      {formatVND(o.tongTienThanhToan)}
                    </span>
                    {!o.daHoanTien && (
                      <>
                        <button
                          type="button"
                          disabled={loadingSwapDetail}
                          onClick={() => openSwapForm(o)}
                          className="min-h-[44px] px-3 py-1.5 rounded-lg bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer transition-colors"
                          title="Đổi sang món khác (nếu Barista chưa pha) và chỉ thu/hoàn phần tiền chênh lệch"
                        >
                          Đổi món
                        </button>
                        <button
                          type="button"
                          onClick={() => openRefundForm(o)}
                          className="min-h-[44px] px-3 py-1.5 rounded-lg bg-status-danger hover:opacity-90 text-white font-bold cursor-pointer"
                        >
                          Hoàn tiền
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
      <ConfirmPinModal
        open={Boolean(pinChallenge)}
        mode="pin"
        showKeypad
        title={pinChallenge?.title || 'Yêu cầu PIN Quản lý'}
        message={pinChallenge?.message || ''}
        minLength={4}
        confirmText="Xác nhận"
        onCancel={() => setPinChallenge(null)}
        onConfirm={async (pin) => {
          const action = pinChallenge?.onSubmitPin
          setPinChallenge(null)
          if (!action) return
          setSubmitting(true)
          try {
            await action(pin)
          } catch {
            // Interceptor xử lý
          } finally {
            setSubmitting(false)
          }
        }}
      />
    </div>
  )
}
