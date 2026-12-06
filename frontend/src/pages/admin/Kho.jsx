import { useState, useEffect, useCallback } from 'react'
import toast from 'react-hot-toast'
import { khoService } from '../../services/khoService'
import { useAuthStore } from '../../store/authStore'
import { useBarcodeScanner } from '../../hooks/useBarcodeScanner'
import FeatureLockedCard from '../../components/FeatureLockedCard'
import { hasFeatureFlag } from '../../utils/featureFlags'
import { formatVND, formatNumber, getTodayISO } from '../../utils/format'
import axiosClient from '../../api/axiosClient'

const WASTAGE_OPTIONS = [
  { code: 'BARISTA_SPILL', label: 'Đổ vỡ / đánh sữa hỏng trong quầy' },
  { code: 'MACHINE_CALIBRATION', label: 'Hiệu chỉnh cối xay / test shot đầu ca' },
  { code: 'EXPIRED_BATCH', label: 'Hủy bán thành phẩm / nguyên liệu quá HSD' },
  { code: 'CUSTOMER_REMAKE', label: 'Pha lại do khách phàn nàn / đổi món' },
  { code: 'DAMAGED_DELIVERY', label: 'Hỏng vận chuyển / lỗi nhà cung cấp' },
  { code: 'STAFF_DRINK', label: 'Đồ uống nội bộ nhân viên trong ca' },
]

export default function Kho() {
  const { user } = useAuthStore()
  const allowInventoryBom = hasFeatureFlag(user, 'inventory_bom')
  const isManager = Number(user?.vaiTro) === 1
  const [nguyenLieuList, setNguyenLieuList] = useState([])
  const [canhBaoList, setCanhBaoList] = useState([])
  const [canDoiList, setCanDoiList] = useState([])
  const [quyDoiList, setQuyDoiList] = useState([])
  const [loTonKho, setLoTonKho] = useState([])
  const [expiringLots, setExpiringLots] = useState([])
  const [periodLocks, setPeriodLocks] = useState([])
  const [shiftAvt, setShiftAvt] = useState(null)

  const [tuNgay, setTuNgay] = useState(() => getTodayISO().slice(0, 8) + '01')
  const [denNgay, setDenNgay] = useState(() => getTodayISO())

  const [mode, setMode] = useState('NHAP') // 'NHAP' | 'HUY' | 'KIEMKE'
  const [ghiChu, setGhiChu] = useState('')
  const [chiPhiVanChuyen, setChiPhiVanChuyen] = useState('')
  const [giamGiaNCC, setGiamGiaNCC] = useState('')
  const [ngayChungTu, setNgayChungTu] = useState(() => getTodayISO())
  const [maLyDoHuy, setMaLyDoHuy] = useState('BARISTA_SPILL')
  const [priceSpikeAlerts, setPriceSpikeAlerts] = useState([])
  const [blindSession, setBlindSession] = useState(null) // { sessionId, thoiDiemBatDau, recountItems }
  const [items, setItems] = useState([
    { maNL: '', soLuong: '', donGiaNhap: '', donViNhap: '', heSoQuyDoi: 1, hanSuDung: '', compoundQtys: {}, tinhTrang: 'Tốt' },
  ])
  const [submitting, setSubmitting] = useState(false)

  // Modal tạo nguyên liệu mới & Modal Quy đổi Đơn vị tính (Thùng -> Hộp -> ml/g + Mã vạch)
  const [showAddNL, setShowAddNL] = useState(false)
  const [newNL, setNewNL] = useState({ maNL: '', tenNL: '', donViTinh: 'ml', hanMucCanhBao: 500, giaVonDonVi: 0 })
  const [showUomModal, setShowUomModal] = useState(false)
  const [uomForm, setUomForm] = useState({ maNL: '', tenDonVi: 'Thùng', heSoQuyDoi: 12000, maVachDonVi: '' })

  // Bán thành phẩm / Sơ chế mẻ linh hoạt (Flexible soMe + Yield % thực thu)
  const [banThanhPhamList, setBanThanhPhamList] = useState([])
  const [showSubRecipeModal, setShowSubRecipeModal] = useState(false)
  const [subRecipeForm, setSubRecipeForm] = useState({
    maNLThanhPham: '',
    sanLuongMeMacDinh: 2000,
    hanSuDungGio: 4,
    dinhMuc: [{ maNLThanhPhan: '', khoiLuongTieuHao: 500 }],
  })
  const [producingNL, setProducingNL] = useState(null)
  const [batchDraftByNL, setBatchDraftByNL] = useState({})
  const [lockDateInput, setLockDateInput] = useState(() => getTodayISO())

  // [Wave 3B — P1-02] Vật tư Đóng gói theo Kênh (cauhinh_vattu_mangdi: /api/kho/vattu-mangdi)
  const [packagingRules, setPackagingRules] = useState([])
  const [packagingForm, setPackagingForm] = useState({
    loaiDonHang: 'MANG_DI',
    kichThuoc: 'ALL',
    maNL: '',
    soLuongMoiLy: 1,
  })
  const [savingPackaging, setSavingPackaging] = useState(false)

  const loadPackagingRules = useCallback(async () => {
    try {
      const res = await axiosClient.get('/kho/vattu-mangdi', { silent: true })
      setPackagingRules(Array.isArray(res?.danhSach) ? res.danhSach : Array.isArray(res) ? res : [])
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    void loadPackagingRules()
  }, [loadPackagingRules])

  const handleSavePackagingRule = async (e) => {
    e.preventDefault()
    if (!packagingForm.maNL) {
      toast.error('Vui lòng chọn vật tư/bao bì (ly nhựa, nắp, ống hút, túi...)!')
      return
    }
    setSavingPackaging(true)
    try {
      await axiosClient.post('/kho/vattu-mangdi', {
        loaiDonHang: packagingForm.loaiDonHang,
        kichThuoc: packagingForm.kichThuoc,
        maNL: packagingForm.maNL,
        soLuongMoiLy: Number(packagingForm.soLuongMoiLy || 1),
      })
      toast.success('📦 Đã lưu định mức vật tư đóng gói theo kênh!')
      await loadPackagingRules()
    } catch {
      // Interceptor xử lý
    } finally {
      setSavingPackaging(false)
    }
  }
  const [autoPoOrders, setAutoPoOrders] = useState([])

  const loadKhoData = useCallback(async () => {
    try {
      const [nlAll, cb, cd, qd, btp, lotsRes, locksRes, avtRes] = await Promise.all([
        khoService.getAllNguyenLieu(),
        khoService.canhBao(),
        khoService.canDoi(tuNgay, denNgay),
        khoService.getQuyDoi().catch(() => []),
        khoService.getBanThanhPham().catch(() => []),
        khoService.getLoTonKho({ onlyActive: true }).catch(() => ({ lots: [], expiringAlerts: [] })),
        isManager ? khoService.getPeriodLocks().catch(() => []) : Promise.resolve([]),
        isManager ? khoService.getShiftAvt({ dispatchAlerts: false }).catch(() => null) : Promise.resolve(null),
      ])
      setNguyenLieuList(nlAll)
      setCanhBaoList(cb)
      setCanDoiList(cd)
      setQuyDoiList(Array.isArray(qd) ? qd : [])
      setBanThanhPhamList(Array.isArray(btp) ? btp : [])
      setLoTonKho(Array.isArray(lotsRes?.lots) ? lotsRes.lots : [])
      setExpiringLots(Array.isArray(lotsRes?.expiringAlerts) ? lotsRes.expiringAlerts : [])
      setPeriodLocks(Array.isArray(locksRes) ? locksRes : [])
      setShiftAvt(avtRes)

      if (nlAll.length > 0) {
        setItems((prev) =>
          prev.map((row, idx) => (idx === 0 && !row.maNL ? { ...row, maNL: nlAll[0].maNL } : row))
        )
        setUomForm((prev) => (prev.maNL ? prev : { ...prev, maNL: nlAll[0].maNL }))
        setSubRecipeForm((prev) =>
          prev.maNLThanhPham
            ? prev
            : {
                ...prev,
                maNLThanhPham: nlAll[0].maNL,
                dinhMuc: [{ maNLThanhPhan: nlAll[1]?.maNL || nlAll[0].maNL, khoiLuongTieuHao: 500 }],
              }
        )
      }
    } catch {
      // Interceptor xử lý
    }
  }, [tuNgay, denNgay, isManager])

  // Tích hợp súng quét mã vạch (Barcode Scanner) tự động nhận MaNL + đơn vị Thùng/Hộp và cộng +1!
  useBarcodeScanner({
    enabled: !showAddNL && !showUomModal && !showSubRecipeModal,
    onScan: async (code) => {
      try {
        const hit = await khoService.lookupBarcode(code)
        if (!hit?.maNL) return
        setItems((prev) => {
          const idx = prev.findIndex(
            (r) => r.maNL === hit.maNL && Number(r.heSoQuyDoi || 1) === Number(hit.heSoQuyDoi)
          )
          if (idx >= 0) {
            return prev.map((r, i) =>
              i === idx ? { ...r, soLuong: String(Number(r.soLuong || 0) + 1) } : r
            )
          }
          return [
            ...prev.filter((r) => r.maNL && r.soLuong !== ''),
            {
              maNL: hit.maNL,
              soLuong: '1',
              donGiaNhap: '',
              donViNhap: hit.tenDonVi,
              heSoQuyDoi: Number(hit.heSoQuyDoi),
              hanSuDung: '',
              compoundQtys: {},
              tinhTrang: mode === 'HUY' ? 'Hủy do hư hỏng' : 'Tốt',
            },
          ]
        })
        toast.success(`🔫 Quét thành công: +1 ${hit.tenDonVi} ${hit.tenNL} (×${formatNumber(hit.heSoQuyDoi)} ${hit.donViGoc})`)
      } catch {
        toast.error(`Không nhận diện được mã vạch kho: ${code}`)
      }
    },
  })

  useEffect(() => {
    const t = setTimeout(() => {
      void loadKhoData()
    }, 0)
    return () => clearTimeout(t)
  }, [loadKhoData])

  const handleChangeMode = (nextMode) => {
    setMode(nextMode)
    setItems((prev) =>
      prev.map((r) => ({
        ...r,
        tinhTrang: nextMode === 'HUY' ? 'Hủy do hư hỏng' : 'Tốt',
      }))
    )
  }

  const handleAddRow = () => {
    setItems((prev) => [
      ...prev,
      {
        maNL: nguyenLieuList[0]?.maNL || '',
        soLuong: '',
        donGiaNhap: '',
        donViNhap: '',
        heSoQuyDoi: 1,
        tinhTrang: mode === 'HUY' ? 'Hủy do hư hỏng' : 'Tốt',
      },
    ])
  }

  const handleChangeRow = (idx, field, value) => {
    setItems((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r
        if (field === 'maNL') {
          return { ...r, maNL: value, donViNhap: '', heSoQuyDoi: 1 }
        }
        return { ...r, [field]: value }
      })
    )
  }

  const handleChangeRowUnit = (idx, unitKey, nl) => {
    if (!unitKey || unitKey === '__BASE__') {
      setItems((prev) =>
        prev.map((r, i) => (i === idx ? { ...r, donViNhap: nl?.donViTinh || '', heSoQuyDoi: 1 } : r))
      )
      return
    }
    const found = quyDoiList.find((q) => String(q.id) === String(unitKey))
    if (!found) return
    setItems((prev) =>
      prev.map((r, i) =>
        i === idx ? { ...r, donViNhap: found.tenDonVi, heSoQuyDoi: Number(found.heSoQuyDoi) } : r
      )
    )
  }

  const handleSaveUom = async (e) => {
    e.preventDefault()
    try {
      const res = await khoService.saveQuyDoi({
        maNL: uomForm.maNL,
        tenDonVi: uomForm.tenDonVi,
        heSoQuyDoi: Number(uomForm.heSoQuyDoi),
        maVachDonVi: uomForm.maVachDonVi?.trim() || null,
      })
      toast.success(res.message)
      setUomForm((prev) => ({ ...prev, maVachDonVi: '' }))
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleDeleteUom = async (id) => {
    try {
      await khoService.deleteQuyDoi(id)
      toast.success('Đã xóa đơn vị quy đổi')
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleRemoveRow = (idx) => {
    if (items.length <= 1) return
    setItems((prev) => prev.filter((_, i) => i !== idx))
  }

  // [Phân hệ 4] Kiểm kho mù 60 giây cuối ca (Start phiên -> ghi mốc thời gian bù trừ bán hàng giữa chừng!)
  const handleLoadQuick60sStocktake = async () => {
    setMode('KIEMKE')
    try {
      const session = await khoService.startBlindStocktake({ keyOnly: true, forceBlind: true })
      const targetList = session.items || []
      if (targetList.length === 0) {
        toast.error('Chưa có nguyên liệu nào trong kho!')
        return
      }
      setBlindSession({
        sessionId: session.sessionId,
        thoiDiemBatDau: session.thoiDiemBatDau,
        recountItems: null,
      })
      setGhiChu('Kiểm kho mù 60s cuối ca (Tự động bù trừ bán hàng giữa chừng)')
      setItems(
        targetList.map((n) => ({
          maNL: n.maNL,
          soLuong: '',
          donGiaNhap: '',
          donViNhap: '',
          heSoQuyDoi: 1,
          hanSuDung: '',
          compoundQtys: {},
          tinhTrang: 'Kiểm kho mù 60s',
        }))
      )
      toast.success(`🕵️ Đã mở phiên kiểm kho mù #${session.sessionId} (${targetList.length} Key Items)!`)
    } catch {
      const keyItems = nguyenLieuList.filter((n) => n.isKeyItem)
      const targetList = keyItems.length > 0 ? keyItems : nguyenLieuList.slice(0, 6)
      setItems(
        targetList.map((n) => ({
          maNL: n.maNL,
          soLuong: '',
          donGiaNhap: '',
          donViNhap: '',
          heSoQuyDoi: 1,
          hanSuDung: '',
          compoundQtys: {},
          tinhTrang: 'Kiểm kho mù 60s',
        }))
      )
    }
  }

  const handleChangeCompoundUnit = (idx, unitKey, qtyVal, uomsForRow) => {
    setItems((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r
        const nextMap = { ...(r.compoundQtys || {}), [unitKey]: qtyVal }
        let totalBase = Number(nextMap.__BASE__ || 0)
        for (const u of uomsForRow) {
          totalBase += Number(nextMap[String(u.id)] || 0) * Number(u.heSoQuyDoi || 1)
        }
        return {
          ...r,
          compoundQtys: nextMap,
          soLuong: totalBase > 0 || Object.values(nextMap).some((v) => v !== '') ? String(Math.round(totalBase * 1000) / 1000) : '',
          heSoQuyDoi: 1,
          donViNhap: '',
        }
      })
    )
  }

  const handleDisposeLot = async (lot) => {
    try {
      const res = await khoService.disposeLoTonKho(lot.id, { ghiChu: `Hủy mẻ hết HSD ${lot.maLo}` })
      toast.success(res.message)
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleAutoGeneratePO = async () => {
    try {
      const res = await khoService.autoGeneratePO({ daysCover: 5 })
      setAutoPoOrders(res.orders || [])
      toast.success(res.message)
    } catch {
      // Interceptor xử lý
    }
  }

  const handleLockPeriod = async () => {
    if (!lockDateInput) return
    try {
      const res = await khoService.lockPeriod({ ngayKhoaSoDen: lockDateInput })
      toast.success(res.message)
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleToggleKeyItem = async (nl) => {
    try {
      const next = !nl.isKeyItem
      const res = await khoService.capNhatThuocTinh(nl.maNL, { isKeyItem: next })
      toast.success(res.message)
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleSaveSubRecipeBom = async (e) => {
    e.preventDefault()
    if (!subRecipeForm.maNLThanhPham) return
    try {
      const res = await khoService.luuCongThucBanThanhPham(subRecipeForm.maNLThanhPham, {
        sanLuongMeMacDinh: Number(subRecipeForm.sanLuongMeMacDinh || 1000),
        hanSuDungGio: subRecipeForm.hanSuDungGio ? Number(subRecipeForm.hanSuDungGio) : null,
        dinhMuc: subRecipeForm.dinhMuc
          .filter((d) => d.maNLThanhPhan && Number(d.khoiLuongTieuHao) > 0)
          .map((d) => ({
            maNLThanhPhan: d.maNLThanhPhan,
            khoiLuongTieuHao: Number(d.khoiLuongTieuHao),
          })),
      })
      toast.success(res.message)
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleProduceBatch = async (btp) => {
    setProducingNL(btp.maNL)
    const draft = batchDraftByNL[btp.maNL] || {}
    const soMe = Number(draft.soMe || 1)
    const sanLuongThucTe = draft.sanLuongThucTe ? Number(draft.sanLuongThucTe) : null
    try {
      const res = await khoService.sanXuatMe({
        maNLThanhPham: btp.maNL,
        soMe,
        ...(sanLuongThucTe > 0 ? { sanLuongThucTe } : {}),
      })
      toast.success(
        `${res.message}${res.highPrepLoss ? ` • ⚠️ Hao hụt sơ chế ${res.prepLossPct}%!` : ''}`,
        { duration: 6000 }
      )
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    } finally {
      setProducingNL(null)
    }
  }

  const handleCreateNL = async (e) => {
    e.preventDefault()
    try {
      const res = await khoService.taoNguyenLieu(newNL)
      toast.success(res.message)
      setShowAddNL(false)
      setNewNL({ maNL: '', tenNL: '', donViTinh: 'ml', hanMucCanhBao: 500, giaVonDonVi: 0 })
      await loadKhoData()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleSubmitPhieu = async (e) => {
    e.preventDefault()
    const validRows = items.filter((r) => {
      if (!r.maNL || r.soLuong === '') return false
      const sl = Number(r.soLuong)
      if (Number.isNaN(sl)) return false
      return mode === 'KIEMKE' ? sl >= 0 : sl > 0
    })

    if (validRows.length === 0) {
      toast.error(
        mode === 'KIEMKE'
          ? 'Vui lòng nhập ít nhất 1 dòng nguyên liệu với tồn thực tế >= 0'
          : 'Vui lòng nhập ít nhất 1 dòng nguyên liệu với số lượng > 0'
      )
      return
    }

    setSubmitting(true)
    try {
      if (mode === 'NHAP') {
        const res = await khoService.nhap({
          ghiChu: ghiChu.trim() || 'Nhập kho nguyên liệu',
          ngayChungTu: ngayChungTu || undefined,
          chiPhiVanChuyen: Number(chiPhiVanChuyen || 0),
          giamGiaNCC: Number(giamGiaNCC || 0),
          danhSachNguyenLieu: validRows.map((r) => ({
            maNL: r.maNL,
            soLuong: Number(r.soLuong),
            donGiaNhap: Number(r.donGiaNhap || 0),
            donViNhap: r.donViNhap || null,
            heSoQuyDoi: Number(r.heSoQuyDoi) > 0 ? Number(r.heSoQuyDoi) : 1,
            hanSuDung: r.hanSuDung || null,
            tinhTrang: r.tinhTrang || 'Tốt',
          })),
        })
        setPriceSpikeAlerts(res.priceSpikeAlerts || [])
        toast.success(
          `Đã nhập kho & cập nhật Safe WAC${
            res.cogsAdjustment ? ` (Bù COGS âm kho: ${formatVND(res.cogsAdjustment)})` : ''
          }!`
        )
      } else if (mode === 'KIEMKE' && blindSession?.sessionId) {
        try {
          const res = await khoService.submitBlindStocktake({
            sessionId: blindSession.sessionId,
            ngayChungTu: ngayChungTu || undefined,
            ghiChu: ghiChu.trim() || 'Kiểm kho mù 60s cuối ca',
            recountConfirmed: Boolean(blindSession.recountItems),
            danhSachNguyenLieu: validRows.map((r) => {
              const nl = nguyenLieuList.find((x) => x.maNL === r.maNL)
              const uomsForRow = quyDoiList.filter((q) => q.maNL === r.maNL)
              const chiTietDonVi = []
              for (const u of uomsForRow.slice(0, 2)) {
                const q = Number(r.compoundQtys?.[String(u.id)] || 0)
                if (q > 0) {
                  chiTietDonVi.push({
                    tenDonVi: u.tenDonVi,
                    soLuong: q,
                    heSoQuyDoi: Number(u.heSoQuyDoi || 1),
                  })
                }
              }
              const baseVal = Number(r.compoundQtys?.__BASE__ || 0)
              if (chiTietDonVi.length > 0 && baseVal > 0) {
                chiTietDonVi.push({
                  tenDonVi: nl?.donViTinh || r.donViNhap || 'ĐVT',
                  soLuong: baseVal,
                  heSoQuyDoi: 1,
                })
              }
              return chiTietDonVi.length > 0
                ? { maNL: r.maNL, chiTietDonVi }
                : {
                    maNL: r.maNL,
                    soLuong: Number(r.soLuong),
                    donViNhap: r.donViNhap || null,
                    heSoQuyDoi: Number(r.heSoQuyDoi) > 0 ? Number(r.heSoQuyDoi) : 1,
                  }
            }),
          })
          if (res?.trangThaiDuyet === 'PENDING_APPROVAL') {
            toast(res.message || '⏳ Phiếu kiểm kê đang chờ Quản lý duyệt!', { icon: '⏳' })
          } else {
            toast.success(res.message)
          }
          setBlindSession(null)
        } catch (err) {
          const data = err?.response?.data
          if (err?.response?.status === 422 && data?.code === 'BLIND_STOCK_RECOUNT') {
            setBlindSession((prev) => ({ ...prev, recountItems: data.recountItems || [] }))
            toast.error('⚠️ Một số mã lệch lớn — vui lòng cân/đếm lại lần 2 rồi bấm Xác nhận lần 2!', {
              duration: 6000,
            })
            return
          }
          throw err
        }
      } else {
        await khoService.kiemKe({
          loaiGD: mode === 'HUY' ? 2 : 3,
          ngayChungTu: ngayChungTu || undefined,
          maLyDoHuy: mode === 'HUY' ? maLyDoHuy : null,
          ghiChu:
            ghiChu.trim() || (mode === 'HUY' ? 'Xuất hủy nguyên liệu' : 'Kiểm kê kho định kỳ'),
          danhSachNguyenLieu: validRows.map((r) => ({
            maNL: r.maNL,
            soLuong: Number(r.soLuong),
            donViNhap: r.donViNhap || null,
            heSoQuyDoi: Number(r.heSoQuyDoi) > 0 ? Number(r.heSoQuyDoi) : 1,
            tinhTrang: r.tinhTrang,
          })),
        })
        toast.success(
          mode === 'HUY'
            ? 'Đã lập phiếu xuất hủy theo mã nguyên nhân!'
            : 'Đã cập nhật kiểm kê tồn kho thực tế!'
        )
      }

      setGhiChu('')
      setChiPhiVanChuyen('')
      setGiamGiaNCC('')
      setItems([
        {
          maNL: nguyenLieuList[0]?.maNL || '',
          soLuong: '',
          donGiaNhap: '',
          donViNhap: '',
          heSoQuyDoi: 1,
          hanSuDung: '',
          compoundQtys: {},
          tinhTrang: mode === 'HUY' ? 'Hủy do hư hỏng' : 'Tốt',
        },
      ])
      await loadKhoData()
    } catch {
      // Interceptor đã xử lý
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
          Quản Lý Kho Bãi, Giá Vốn (WAC) &amp; Cân Đối Tồn
        </h1>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleLoadQuick60sStocktake}
            className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
          >
            Kiểm kê nhanh 60s (<span className="font-mono-num">{nguyenLieuList.filter((n) => n.isKeyItem).length}</span> Key Items)
          </button>
          <button
            type="button"
            onClick={() => setShowSubRecipeModal(true)}
            className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
          >
            Sơ chế Bán thành phẩm (<span className="font-mono-num">{banThanhPhamList.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => setShowUomModal(true)}
            className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
          >
            Quy đổi Đơn vị (<span className="font-mono-num">{quyDoiList.length}</span>)
          </button>
          <button
            type="button"
            onClick={() => setShowAddNL(true)}
            className="btn btn-primary px-4 text-xs font-bold"
          >
            + Thêm nguyên liệu mới
          </button>
        </div>
      </div>

      {/* 1. Bảng cảnh báo tồn kho thấp */}
      <div
        className={`p-4 rounded-2xl border ${
          canhBaoList.length > 0
            ? 'bg-status-danger-bg border-status-danger/40'
            : 'bg-status-success-bg border-status-success/40'
        }`}
      >
        <h3
          className={`text-sm font-extrabold mb-2 ${
            canhBaoList.length > 0 ? 'text-status-danger' : 'text-status-success'
          }`}
        >
          {canhBaoList.length > 0
            ? `Cảnh báo: Có ${canhBaoList.length} nguyên liệu chạm/dưới định mức tối thiểu!`
            : 'Tất cả nguyên liệu đều trên mức cảnh báo tồn kho'}
        </h3>

        {canhBaoList.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {canhBaoList.map((nl) => {
              const showSystemStock = isManager && mode !== 'KIEMKE'
              return (
                <div
                  key={nl.maNL}
                  className="bg-surface-1 p-3 rounded-xl border border-status-danger/30 flex items-center justify-between text-xs"
                >
                  <div>
                    <p className="font-bold text-ink-primary">
                      {nl.tenNL} (<span className="font-mono-num">{nl.maNL}</span>)
                    </p>
                    <p className="text-ink-secondary">
                      {showSystemStock && nl.tonKho !== null
                        ? `Định mức tối thiểu: ${formatNumber(nl.hanMuc)} ${nl.donViTinh}`
                        : `Đơn vị: ${nl.donViTinh}`}
                    </p>
                  </div>
                  <span className="px-2.5 py-1 rounded-lg bg-status-danger-bg text-status-danger font-extrabold font-mono-num">
                    {showSystemStock && nl.tonKho !== null ? `Còn ${formatNumber(nl.tonKho)} ${nl.donViTinh}` : 'Dưới định mức'}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 2. Form lập phiếu Nhập kho / Xuất hủy / Kiểm kê */}
      <form
        onSubmit={handleSubmitPhieu}
        className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
          <div className="flex flex-wrap gap-2">
            {[
              { id: 'NHAP', label: 'Nhập kho (Tự tính WAC)' },
              { id: 'HUY', label: 'Xuất hủy (Hao hụt)' },
              { id: 'KIEMKE', label: 'Kiểm kê thực tế' },
            ].map((t) => (
              <button
                type="button"
                key={t.id}
                onClick={() => handleChangeMode(t.id)}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold transition cursor-pointer ${
                  mode === t.id
                    ? 'bg-accent text-accent-text'
                    : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleAddRow}
            className="min-h-[44px] px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
          >
            + Thêm dòng nguyên liệu
          </button>
        </div>

        {priceSpikeAlerts.length > 0 && (
          <div className="p-3.5 rounded-xl bg-status-warning-bg border border-status-warning/40 text-xs space-y-1.5">
            <p className="font-extrabold text-status-warning">
              Cảnh báo Tăng giá nhập (&ge; +5%) &amp; Xói mòn Biên lợi nhuận:
            </p>
            {priceSpikeAlerts.map((al, i) => (
              <div key={i} className="text-ink-primary">
                <span className="font-bold">• {al.message}</span>
                {al.affectedItems?.length > 0 && (
                  <span className="ml-1 text-status-danger font-semibold font-mono-num">
                    → Ảnh hưởng:{' '}
                    {al.affectedItems
                      .slice(0, 3)
                      .map((m) => `${m.tenMon} (${m.kichThuoc}: ${m.oldMarginPct}% → ${m.newMarginPct}%)`)
                      .join(', ')}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        {mode === 'KIEMKE' && blindSession && (
          <div className="p-3 rounded-xl bg-accent-soft border border-accent/30 text-xs flex flex-wrap items-center justify-between gap-2">
            <span className="font-bold text-ink-primary">
              Chế độ Kiểm Kho Mù 60s (<span className="font-mono-num">#{blindSession.sessionId}</span>) — Đã ẩn tồn hệ thống &amp; tự bù trừ tiêu hao bán hàng phát sinh trong lúc đếm!
            </span>
            {blindSession.recountItems && (
              <span className="px-2.5 py-1 rounded-lg bg-status-danger text-accent-text font-extrabold">
                Cần đếm lại lần 2 ({blindSession.recountItems.map((x) => x.tenNL).join(', ')})
              </span>
            )}
          </div>
        )}

        {mode === 'HUY' && (
          <div className="flex flex-wrap items-center gap-2 bg-status-danger-bg p-2.5 rounded-xl border border-status-danger/30 text-xs">
            <span className="font-bold text-status-danger">Phân loại nguyên nhân hao hụt (Wastage Taxonomy):</span>
            <select
              value={maLyDoHuy}
              onChange={(e) => setMaLyDoHuy(e.target.value)}
              className="px-3 py-1.5 bg-surface-1 border border-border-strong rounded-xl font-bold text-ink-primary"
            >
              {WASTAGE_OPTIONS.map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {opt.code} — {opt.label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="space-y-2.5">
          {items.map((row, idx) => {
            const nl = nguyenLieuList.find((x) => x.maNL === row.maNL)
            const uomsForRow = quyDoiList.filter((q) => q.maNL === row.maNL)
            const heSo = Number(row.heSoQuyDoi || 1)
            const slNum = Number(row.soLuong || 0)
            const giaNum = Number(row.donGiaNhap || 0)
            const baseQtyPreview = heSo !== 1 && slNum > 0 ? Math.round(slNum * heSo * 1000) / 1000 : null
            const baseCostPreview = heSo !== 1 && giaNum > 0 ? Math.round((giaNum / heSo) * 100) / 100 : null

            return (
              <div key={idx} className="bg-surface-1 border border-border-subtle p-2.5 rounded-xl space-y-2">
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
                  <select
                    value={row.maNL}
                    onChange={(e) => handleChangeRow(idx, 'maNL', e.target.value)}
                    className="md:col-span-4 px-3 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs font-medium"
                  >
                    {nguyenLieuList.map((n) => (
                      <option key={n.maNL} value={n.maNL}>
                        {isManager && mode !== 'KIEMKE'
                          ? `${n.maNL} - ${n.tenNL} (Tồn: ${formatNumber(n.tonKho)} ${n.donViTinh} • Vốn: ${formatVND(n.giaVonDonVi)})`
                          : `${n.maNL} - ${n.tenNL} (${n.donViTinh})`}
                      </option>
                    ))}
                  </select>

                  <input
                    type="number"
                    step="any"
                    min={mode === 'KIEMKE' ? '0' : '0.001'}
                    required
                    placeholder={mode === 'KIEMKE' ? 'Tồn thực tế...' : 'Số lượng...'}
                    value={row.soLuong}
                    onChange={(e) => handleChangeRow(idx, 'soLuong', e.target.value)}
                    className="md:col-span-2 px-3 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
                  />

                  <select
                    value={
                      heSo === 1
                        ? '__BASE__'
                        : String(
                            uomsForRow.find(
                              (q) => q.tenDonVi === row.donViNhap && Number(q.heSoQuyDoi) === heSo
                            )?.id || '__BASE__'
                          )
                    }
                    onChange={(e) => handleChangeRowUnit(idx, e.target.value, nl)}
                    className="md:col-span-2 px-2.5 py-2 bg-surface-2 border border-border-strong rounded-xl text-xs font-bold text-ink-primary"
                    title="Chọn đơn vị (Thùng / Hộp / Kg) áp dụng cho cả Nhập, Hủy & Kiểm kê"
                  >
                    <option value="__BASE__">{nl?.donViTinh || 'ĐVT gốc'} (×1)</option>
                    {uomsForRow.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.tenDonVi} (×{formatNumber(u.heSoQuyDoi)} {nl?.donViTinh})
                      </option>
                    ))}
                  </select>

                  {mode === 'NHAP' ? (
                    <div className="md:col-span-3 grid grid-cols-2 gap-1.5">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        required
                        placeholder={`Giá / ${heSo === 1 ? nl?.donViTinh || 'ĐVT' : row.donViNhap}`}
                        value={row.donGiaNhap}
                        onChange={(e) => handleChangeRow(idx, 'donGiaNhap', e.target.value)}
                        className="px-2.5 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
                      />
                      <input
                        type="date"
                        title="Hạn sử dụng lô FEFO (tùy chọn)"
                        value={row.hanSuDung || ''}
                        onChange={(e) => handleChangeRow(idx, 'hanSuDung', e.target.value)}
                        className="px-2 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-[11px] font-mono-num"
                      />
                    </div>
                  ) : (
                    <input
                      type="text"
                      placeholder="Tình trạng / Lý do..."
                      value={row.tinhTrang}
                      onChange={(e) => handleChangeRow(idx, 'tinhTrang', e.target.value)}
                      className="md:col-span-3 px-3 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl text-xs"
                    />
                  )}

                  <div className="md:col-span-1 flex justify-end">
                    <button
                      type="button"
                      disabled={items.length <= 1}
                      onClick={() => handleRemoveRow(idx)}
                      className="min-h-[44px] min-w-[44px] px-2 py-2 text-xs font-bold text-status-danger disabled:text-ink-muted cursor-pointer inline-flex items-center justify-center"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                </div>

                {/* Nhập Tổ hợp Đa đơn vị (Compound UoM: Thùng + Hộp + ml lẻ) cho cả Kiểm kê & Xuất hủy */}
                {uomsForRow.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pl-1 text-[11px]">
                    <span className="font-bold text-ink-secondary">Đếm tổ hợp:</span>
                    {uomsForRow.slice(0, 2).map((u) => (
                      <label key={u.id} className="inline-flex items-center gap-1 bg-surface-2 px-2 py-1 rounded-lg border border-border-subtle">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          placeholder="0"
                          value={row.compoundQtys?.[String(u.id)] ?? ''}
                          onChange={(e) => handleChangeCompoundUnit(idx, String(u.id), e.target.value, uomsForRow)}
                          className="w-12 text-center font-bold font-mono-num text-ink-primary bg-transparent outline-none"
                        />
                        <span className="text-ink-secondary font-semibold">{u.tenDonVi}</span>
                      </label>
                    ))}
                    <label className="inline-flex items-center gap-1 bg-surface-2 px-2 py-1 rounded-lg border border-border-subtle">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        placeholder="0"
                        value={row.compoundQtys?.__BASE__ ?? ''}
                        onChange={(e) => handleChangeCompoundUnit(idx, '__BASE__', e.target.value, uomsForRow)}
                        className="w-14 text-center font-bold font-mono-num text-ink-primary bg-transparent outline-none"
                      />
                      <span className="text-ink-secondary font-semibold">{nl?.donViTinh} lẻ</span>
                    </label>
                    {slNum > 0 && (
                      <span className="font-extrabold text-status-success font-mono-num">
                        = {formatNumber(heSo !== 1 ? baseQtyPreview : slNum)} {nl?.donViTinh}
                      </span>
                    )}
                  </div>
                )}

                {mode === 'NHAP' && baseQtyPreview !== null && (
                  <p className="text-[11px] font-bold text-ink-secondary pl-1 font-mono-num">
                    Quy đổi tự động: {slNum} {row.donViNhap} ={' '}
                    <span className="text-status-success">
                      {formatNumber(baseQtyPreview)} {nl?.donViTinh}
                    </span>
                    {baseCostPreview !== null && (
                      <>
                        {' '}
                        • Đơn giá gốc:{' '}
                        <span className="text-accent">
                          {formatNumber(baseCostPreview)}đ/{nl?.donViTinh}
                        </span>
                      </>
                    )}
                  </p>
                )}
              </div>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2">
          <input
            type="date"
            value={ngayChungTu}
            onChange={(e) => setNgayChungTu(e.target.value)}
            title="Ngày chứng từ (Kiểm tra khóa sổ kỳ kế toán)"
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-semibold font-mono-num"
          />
          {mode === 'NHAP' && (
            <>
              <input
                type="number"
                min="0"
                step="1000"
                value={chiPhiVanChuyen}
                onChange={(e) => setChiPhiVanChuyen(e.target.value)}
                placeholder="Phí ship / xe lạnh (Landed Cost)..."
                className="w-48 px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
              />
              <input
                type="number"
                min="0"
                step="1000"
                value={giamGiaNCC}
                onChange={(e) => setGiamGiaNCC(e.target.value)}
                placeholder="Giảm giá NCC..."
                className="w-36 px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
              />
            </>
          )}
          <input
            type="text"
            value={ghiChu}
            onChange={(e) => setGhiChu(e.target.value)}
            placeholder="Ghi chú chung cho phiếu kho này..."
            className="flex-1 min-w-[200px] px-3.5 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs"
          />
          <button
            type="submit"
            disabled={submitting}
            className="btn btn-primary px-6 text-xs font-bold"
          >
            {submitting
              ? 'Đang lưu phiếu...'
              : blindSession?.recountItems
              ? 'Xác nhận Kiểm đếm Lần 2'
              : 'Xác nhận Lưu Phiếu Kho'}
          </button>
        </div>
      </form>

      {/* 3. Bảng Báo cáo Cân đối kho định kỳ */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display font-bold text-ink-primary text-lg">
              Báo Cáo Cân Đối Xuất - Nhập - Tồn &amp; Giá Vốn (WAC)
            </h3>
            <p className="text-xs text-ink-secondary">
              Chuẩn múi giờ VN • Gồm nhập kho, tiêu hao bán hàng, hoàn kho hủy món, xuất hủy &amp; kiểm kê
            </p>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="date"
              value={tuNgay}
              onChange={(e) => setTuNgay(e.target.value)}
              className="px-2.5 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
            />
            <span className="text-ink-muted">→</span>
            <input
              type="date"
              value={denNgay}
              onChange={(e) => setDenNgay(e.target.value)}
              className="px-2.5 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-mono-num"
            />
            <button
              onClick={loadKhoData}
              className="min-h-[44px] px-3.5 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
            >
              Xem cân đối
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          {isManager && mode !== 'KIEMKE' ? (
            <table className="w-full text-xs text-left">
              <thead className="bg-surface-3 text-ink-secondary uppercase">
                <tr>
                  <th className="p-3">Nguyên liệu</th>
                  <th className="p-3 text-right">Giá vốn (WAC)</th>
                  <th className="p-3 text-right">Tồn hiện tại</th>
                  <th className="p-3 text-right">Nhập (+1)</th>
                  <th className="p-3 text-right">Tiêu hao (-6)</th>
                  <th className="p-3 text-right">Hoàn hủy (+7)</th>
                  <th className="p-3 text-right">Xuất hủy (-2)</th>
                  <th className="p-3 text-right">Lệch kiểm kê (±3)</th>
                  <th className="p-3 text-right">Thất thoát (VNĐ / %)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {canDoiList.map((r) => {
                  const isKey = nguyenLieuList.find((x) => x.maNL === r.maNL)?.isKeyItem
                  return (
                    <tr key={r.maNL} className="hover:bg-surface-3/60">
                      <td className="p-3">
                        <button
                          type="button"
                          onClick={() => {
                            const found = nguyenLieuList.find((x) => x.maNL === r.maNL) || r
                            void handleToggleKeyItem(found)
                          }}
                          title="Đánh dấu mặt hàng nhạy cảm thất thoát cao để Kiểm kê nhanh 60s cuối ca"
                          className="mr-1.5 cursor-pointer inline-flex items-center align-middle"
                        >
                          <svg
                            className={`w-4 h-4 ${isKey ? 'text-accent fill-accent' : 'text-ink-muted'}`}
                            viewBox="0 0 24 24"
                            fill={isKey ? 'currentColor' : 'none'}
                            stroke="currentColor"
                            strokeWidth={1.5}
                            aria-hidden="true"
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z" />
                          </svg>
                        </button>
                        <span className="font-bold text-ink-primary">{r.tenNL}</span>
                        <span className="ml-1.5 font-mono-num text-[10px] text-ink-muted">
                          ({r.maNL} • {r.donViTinh})
                        </span>
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-ink-primary">
                        {formatVND(r.giaVonDonVi)}
                      </td>
                      <td
                        className={`p-3 text-right font-extrabold font-mono-num ${
                          r.tonKho < 0 ? 'text-status-danger' : 'text-accent'
                        }`}
                      >
                        {formatNumber(r.tonKho)}
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-status-success">
                        +{formatNumber(r.tongNhap)}
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-ink-primary">
                        -{formatNumber(r.tongTieuHaoBanHang)}
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-status-success">
                        +{formatNumber(r.tongHoanKhoHuyMon)}
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-status-danger">
                        -{formatNumber(r.tongXuatHuy)}
                      </td>
                      <td className="p-3 text-right font-semibold font-mono-num text-ink-primary">
                        {r.chenhLechKiemKe > 0
                          ? `+${formatNumber(r.chenhLechKiemKe)}`
                          : formatNumber(r.chenhLechKiemKe)}
                      </td>
                      <td className="p-3 text-right font-mono-num">
                        {r.giaTriThatThoat > 0 ? (
                          <span className="font-extrabold text-status-danger">
                            {formatVND(r.giaTriThatThoat)}{' '}
                            <span className="text-[10px] font-bold">({r.tyLeThatThoatPct}%)</span>
                          </span>
                        ) : (
                          <span className="text-status-success font-semibold">0đ</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          ) : (
            <div className="p-5 bg-surface-1 border border-dashed border-border-strong rounded-xl text-center text-xs text-ink-secondary">
              Bảng tồn kho hệ thống &amp; giá vốn WAC đang được ẩn để bảo mật quy trình kiểm kho mù / phân quyền nhân sự.
            </div>
          )}
        </div>
      </div>

      {/* Modal Sơ chế Bán thành phẩm theo mẻ (Sub-Recipe / Batch Production) */}
      {showSubRecipeModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-2xl w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-display font-bold text-lg text-ink-primary">
                  Sơ Chế Bán Thành Phẩm Theo Mẻ (Sub-Recipes / Batch Prep)
                </h3>
                <p className="text-ink-secondary">
                  VD: Ủ 1 mẻ 10.000ml Cốt trà Ô Long hoặc nấu 2.000g Trân châu đường đen (HSD 4 giờ) → tự trừ nguyên liệu thô &amp; tính lại Giá vốn WAC
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSubRecipeModal(false)}
                className="min-h-[44px] min-w-[44px] rounded-full bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer inline-flex items-center justify-center"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <form
              onSubmit={handleSaveSubRecipeBom}
              className="space-y-3 bg-surface-1 p-4 rounded-xl border border-border-subtle"
            >
              <p className="font-extrabold text-ink-primary">
                1. Thiết lập công thức sơ chế cho 1 mẻ Bán thành phẩm:
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Bán thành phẩm đích:</label>
                  <select
                    value={subRecipeForm.maNLThanhPham}
                    onChange={(e) =>
                      setSubRecipeForm({ ...subRecipeForm, maNLThanhPham: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-bold"
                  >
                    {nguyenLieuList.map((n) => (
                      <option key={n.maNL} value={n.maNL}>
                        {n.tenNL} ({n.donViTinh})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Sản lượng thu được / 1 mẻ:</label>
                  <input
                    type="number"
                    min="1"
                    step="any"
                    required
                    value={subRecipeForm.sanLuongMeMacDinh}
                    onChange={(e) =>
                      setSubRecipeForm({ ...subRecipeForm, sanLuongMeMacDinh: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-bold font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Hạn sử dụng sau nấu (Giờ):</label>
                  <input
                    type="number"
                    min="1"
                    placeholder="VD: 4 giờ"
                    value={subRecipeForm.hanSuDungGio}
                    onChange={(e) =>
                      setSubRecipeForm({ ...subRecipeForm, hanSuDungGio: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-bold font-mono-num"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-ink-secondary">Nguyên liệu thô tiêu hao cho 1 mẻ:</span>
                  <button
                    type="button"
                    onClick={() =>
                      setSubRecipeForm((prev) => ({
                        ...prev,
                        dinhMuc: [
                          ...prev.dinhMuc,
                          { maNLThanhPhan: nguyenLieuList[0]?.maNL || '', khoiLuongTieuHao: 100 },
                        ],
                      }))
                    }
                    className="text-accent font-bold hover:underline cursor-pointer"
                  >
                    + Thêm thành phần thô
                  </button>
                </div>
                {subRecipeForm.dinhMuc.map((row, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <select
                      value={row.maNLThanhPhan}
                      onChange={(e) =>
                        setSubRecipeForm((prev) => ({
                          ...prev,
                          dinhMuc: prev.dinhMuc.map((r, i) =>
                            i === idx ? { ...r, maNLThanhPhan: e.target.value } : r
                          ),
                        }))
                      }
                      className="flex-1 px-3 py-1.5 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-semibold"
                    >
                      {nguyenLieuList
                        .filter((n) => n.maNL !== subRecipeForm.maNLThanhPham)
                        .map((n) => (
                          <option key={n.maNL} value={n.maNL}>
                            {n.tenNL} ({n.donViTinh} • Vốn: {formatVND(n.giaVonDonVi)})
                          </option>
                        ))}
                    </select>
                    <input
                      type="number"
                      min="0.001"
                      step="any"
                      value={row.khoiLuongTieuHao}
                      onChange={(e) =>
                        setSubRecipeForm((prev) => ({
                          ...prev,
                          dinhMuc: prev.dinhMuc.map((r, i) =>
                            i === idx ? { ...r, khoiLuongTieuHao: e.target.value } : r
                          ),
                        }))
                      }
                      className="w-28 px-3 py-1.5 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-bold font-mono-num"
                    />
                    {subRecipeForm.dinhMuc.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setSubRecipeForm((prev) => ({
                            ...prev,
                            dinhMuc: prev.dinhMuc.filter((_, i) => i !== idx),
                          }))
                        }
                        className="min-h-[44px] min-w-[44px] text-status-danger font-bold px-2 cursor-pointer inline-flex items-center justify-center"
                      >
                        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="btn btn-primary px-4 text-xs font-bold"
                >
                  Lưu công thức Bán thành phẩm
                </button>
              </div>
            </form>

            <div className="space-y-2">
              <p className="font-extrabold text-ink-primary">
                2. Danh sách Bán thành phẩm sẵn sàng nấu / ủ theo mẻ (<span className="font-mono-num">{banThanhPhamList.length}</span>):
              </p>
              {banThanhPhamList.length === 0 ? (
                <p className="p-4 text-center text-ink-muted italic border border-border-subtle rounded-xl bg-surface-1">
                  Chưa có Bán thành phẩm nào được thiết lập công thức ở trên.
                </p>
              ) : (
                <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl bg-surface-1">
                  {banThanhPhamList.map((btp) => (
                    <div
                      key={btp.maNL}
                      className="p-3 flex flex-wrap items-center justify-between gap-2"
                    >
                      <div>
                        <p className="font-extrabold text-ink-primary">
                          {btp.tenNL}{' '}
                          <span className="text-accent font-mono-num">
                            (1 mẻ = {formatNumber(btp.sanLuongMeMacDinh)} {btp.donViTinh}
                            {btp.hanSuDungGio ? ` • HSD ${btp.hanSuDungGio}h` : ''})
                          </span>
                        </p>
                        <p className="text-[11px] text-ink-secondary">
                          Thành phần:{' '}
                          {btp.dinhMuc
                            .map(
                              (c) =>
                                `${c.tenNLThanhPhan} (${formatNumber(c.khoiLuongTieuHao)}${c.donViTinh})`
                            )
                            .join(' + ')}
                        </p>
                        <p className="text-[11px] text-status-success font-bold mt-0.5 font-mono-num">
                          Tồn hiện tại: {formatNumber(btp.soLuongTon)} {btp.donViTinh} • Giá vốn mẻ dự kiến:{' '}
                          {formatVND(btp.giaVonMeDuKien)} ({btp.giaVonDonViDuKien}đ/{btp.donViTinh})
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="number"
                          step="0.5"
                          min="0.1"
                          value={batchDraftByNL[btp.maNL]?.soMe ?? '1'}
                          onChange={(e) =>
                            setBatchDraftByNL((prev) => ({
                              ...prev,
                              [btp.maNL]: { ...(prev[btp.maNL] || {}), soMe: e.target.value },
                            }))
                          }
                          title="Số mẻ linh hoạt (VD: 0.5, 1.5, 2)"
                          className="w-16 px-2 py-1.5 bg-surface-2 border border-border-strong text-ink-primary rounded-lg text-center font-bold font-mono-num"
                        />
                        <span className="text-ink-secondary">mẻ</span>
                        <input
                          type="number"
                          step="any"
                          min="1"
                          placeholder={`Thực thu (${btp.donViTinh})`}
                          value={batchDraftByNL[btp.maNL]?.sanLuongThucTe ?? ''}
                          onChange={(e) =>
                            setBatchDraftByNL((prev) => ({
                              ...prev,
                              [btp.maNL]: { ...(prev[btp.maNL] || {}), sanLuongThucTe: e.target.value },
                            }))
                          }
                          title="Sản lượng thực thu sau lọc bã (để tính đúng Yield % & Giá vốn)"
                          className="w-28 px-2 py-1.5 bg-surface-2 border border-border-strong text-ink-primary rounded-lg font-semibold font-mono-num"
                        />
                        <button
                          type="button"
                          disabled={producingNL === btp.maNL}
                          onClick={() => handleProduceBatch(btp)}
                          className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-extrabold cursor-pointer disabled:opacity-50"
                        >
                          {producingNL === btp.maNL
                            ? 'Đang nấu...'
                            : `Nấu ${batchDraftByNL[btp.maNL]?.soMe || 1} mẻ`}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 4. [Phân hệ 4] Lô FEFO Sắp Hết Hạn, AvT Theo Ca, Auto-PO & Khóa Sổ Kho */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-surface-2 p-4 rounded-2xl border border-border-subtle space-y-2.5 text-xs">
          <div className="flex items-center justify-between">
            <h3 className="font-display font-bold text-base text-ink-primary">
              Lô Tồn Kho FEFO &amp; Cảnh Báo Hết Hạn (<span className="font-mono-num">{loTonKho.length}</span> lô đang mở)
            </h3>
            {expiringLots.length > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-status-danger-bg text-status-danger font-extrabold font-mono-num">
                {expiringLots.length} lô sắp/đã hết HSD
              </span>
            )}
          </div>
          {loTonKho.length === 0 ? (
            <p className="text-ink-muted italic">Chưa có lô FEFO / Bán thành phẩm nào đang theo dõi hạn dùng.</p>
          ) : (
            <div className="divide-y divide-border-subtle max-h-52 overflow-y-auto">
              {loTonKho.slice(0, 8).map((lot) => (
                <div key={lot.id} className="py-2 flex items-center justify-between gap-2">
                  <div>
                    <p className="font-bold text-ink-primary">
                      {lot.tenNL} <span className="text-accent font-mono-num">({lot.maLo})</span>
                    </p>
                    <p className="text-[11px] text-ink-secondary font-mono-num">
                      {isManager && mode !== 'KIEMKE'
                        ? `Còn: ${formatNumber(lot.soLuongConLai)} ${lot.donViTinh} • Vốn lô: ${formatNumber(lot.giaVonLo)}đ`
                        : `ĐVT: ${lot.donViTinh}`}
                      {lot.thoiGianHetHan ? ` • HSD: ${new Date(lot.thoiGianHetHan).toLocaleString('vi-VN')}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDisposeLot(lot)}
                    className="min-h-[44px] px-3 py-1.5 rounded-xl bg-status-danger-bg hover:bg-surface-3 border border-status-danger/40 text-status-danger font-bold cursor-pointer"
                  >
                    Hủy lô
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {isManager && (
          <div className="bg-surface-2 p-4 rounded-2xl border border-border-subtle space-y-3 text-xs">
            <h3 className="font-display font-bold text-base text-ink-primary">
              Kiểm Soát Chuỗi Cung Ứng (AvT Theo Ca • Auto-PO • Khóa Sổ Kho)
            </h3>
            {shiftAvt && (
              <div className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-bold text-ink-primary">
                    AvT Ca hiện tại ({shiftAvt.tenNV}): <span className="font-mono-num">{shiftAvt.items?.length || 0}</span> Key Items đã chốt
                  </p>
                  <p className="text-[11px] text-ink-secondary">
                    Thất thoát vô danh:{' '}
                    <span className={`font-mono-num ${shiftAvt.flaggedItems?.length ? 'text-status-danger font-extrabold' : 'text-status-success font-bold'}`}>
                      {formatVND(shiftAvt.totalUnexplainedValue || 0)} ({shiftAvt.flaggedItems?.length || 0} cảnh báo)
                    </span>
                  </p>
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleAutoGeneratePO}
                className="btn btn-primary px-3.5 text-xs font-bold"
              >
                Tạo Auto-PO từ AI 60 ngày
              </button>
              <input
                type="date"
                value={lockDateInput}
                onChange={(e) => setLockDateInput(e.target.value)}
                className="px-2.5 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
              />
              <button
                type="button"
                onClick={handleLockPeriod}
                className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer"
              >
                Khóa sổ kho
              </button>
            </div>
            {periodLocks.length > 0 && (
              <p className="text-[11px] text-status-warning font-semibold">
                Đã khóa sổ đến hết ngày: <strong className="font-mono-num">{periodLocks[0].ngayKhoaSoDen}</strong> (bởi {periodLocks[0].nguoiDongSo})
              </p>
            )}
            {autoPoOrders.length > 0 && (
              <div className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle space-y-1">
                {autoPoOrders.map((po) => (
                  <p key={po.maPO} className="text-[11px] text-ink-primary font-semibold font-mono-num">
                    {po.maPO} ({po.items.length} dòng • Dự kiến {formatVND(po.tongDuKien)} • Giao {po.etaDate})
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Modal Quản lý Quy đổi Đơn vị tính Kho (Thùng -> Lon -> ml/g) */}
      {showUomModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-xl w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-display font-bold text-lg text-ink-primary">
                  Quy Đổi Đơn Vị Tính Nhập Kho (UoM Conversion)
                </h3>
                <p className="text-ink-secondary">
                  VD: Mua theo Thùng / Hộp / Kg → hệ thống tự nhân hệ số quy đổi về ml/g &amp; tính đúng giá vốn WAC
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowUomModal(false)}
                className="min-h-[44px] min-w-[44px] rounded-full bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer inline-flex items-center justify-center"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {!allowInventoryBom ? (
              <FeatureLockedCard
                title="Quy đổi Đơn vị tính Kho (Thùng → Lon → ml/g)"
                description="Tự động quy đổi đơn vị nhập mua (Thùng, Hộp, Kg) sang đơn vị xuất kho (ml, g) và tính giá vốn WAC thuộc gói PRO."
                requiredPlan="PRO"
                currentPlan={user?.goiCuoc || 'STARTER'}
              />
            ) : (
            <form onSubmit={handleSaveUom} className="space-y-3 bg-surface-1 p-3.5 rounded-xl border border-border-subtle">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <select
                  required
                  value={uomForm.maNL}
                  onChange={(e) => setUomForm({ ...uomForm, maNL: e.target.value })}
                  className="px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-semibold"
                >
                  {nguyenLieuList.map((n) => (
                    <option key={n.maNL} value={n.maNL}>
                      {n.tenNL} ({n.donViTinh})
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  required
                  placeholder="Tên đơn vị (Thùng, Hộp, Kg...)"
                  value={uomForm.tenDonVi}
                  onChange={(e) => setUomForm({ ...uomForm, tenDonVi: e.target.value })}
                  className="px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary"
                />
                <input
                  type="number"
                  step="any"
                  min="0.001"
                  required
                  placeholder="Hệ số ra ĐVT gốc"
                  value={uomForm.heSoQuyDoi}
                  onChange={(e) => setUomForm({ ...uomForm, heSoQuyDoi: e.target.value })}
                  className="px-3 py-2 border border-border-strong rounded-xl bg-surface-2 text-ink-primary font-bold font-mono-num"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: '1 Kg = 1000g', tenDonVi: 'Kg', heSoQuyDoi: 1000 },
                    { label: '1 Hộp = 1000ml', tenDonVi: 'Hộp', heSoQuyDoi: 1000 },
                    { label: '1 Thùng 12H = 12000ml', tenDonVi: 'Thùng', heSoQuyDoi: 12000 },
                    { label: '1 Thùng 48 Lon = 18240ml', tenDonVi: 'Thùng 48 lon', heSoQuyDoi: 18240 },
                  ].map((p) => (
                    <button
                      type="button"
                      key={p.label}
                      onClick={() => setUomForm((prev) => ({ ...prev, tenDonVi: p.tenDonVi, heSoQuyDoi: p.heSoQuyDoi }))}
                      className="px-2 py-1 rounded-lg bg-surface-2 hover:bg-surface-3 border border-border-strong text-ink-primary font-semibold font-mono-num cursor-pointer"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <button
                  type="submit"
                  className="btn btn-primary px-4 text-xs font-bold"
                >
                  + Lưu quy đổi
                </button>
              </div>
            </form>
            )}

            <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl bg-surface-1">
              {quyDoiList.length === 0 ? (
                <p className="p-4 text-center text-ink-muted italic">
                  Chưa có quy đổi đơn vị nào — chọn nguyên liệu và bấm gợi ý nhanh ở trên!
                </p>
              ) : (
                quyDoiList.map((q) => (
                  <div key={q.id} className="p-3 flex items-center justify-between gap-2">
                    <div>
                      <span className="font-bold text-ink-primary">{q.tenNL}</span>
                      <span className="ml-2 px-2 py-0.5 rounded bg-accent-soft text-accent-soft-text font-extrabold font-mono-num">
                        1 {q.tenDonVi} = {formatNumber(q.heSoQuyDoi)} {q.donViGoc}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteUom(q.id)}
                      className="min-h-[44px] px-2 text-status-danger font-bold hover:underline cursor-pointer"
                    >
                      Xóa
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal Thêm nguyên liệu mới */}
      {showAddNL && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-sm w-full p-6 space-y-4">
            <h3 className="font-display font-bold text-lg text-ink-primary">Thêm Nguyên Liệu Mới</h3>
            <form onSubmit={handleCreateNL} className="space-y-3 text-xs">
              <div>
                <label className="block font-bold text-ink-secondary mb-1">Mã NL (VD: NL_SUA)</label>
                <input
                  type="text"
                  required
                  value={newNL.maNL}
                  onChange={(e) => setNewNL({ ...newNL, maNL: e.target.value })}
                  className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
                />
              </div>
              <div>
                <label className="block font-bold text-ink-secondary mb-1">Tên nguyên liệu</label>
                <input
                  type="text"
                  required
                  value={newNL.tenNL}
                  onChange={(e) => setNewNL({ ...newNL, tenNL: e.target.value })}
                  className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Đơn vị tính (ml, g, cái)</label>
                  <input
                    type="text"
                    required
                    value={newNL.donViTinh}
                    onChange={(e) => setNewNL({ ...newNL, donViTinh: e.target.value })}
                    className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl"
                  />
                </div>
                <div>
                  <label className="block font-bold text-ink-secondary mb-1">Hạn mức cảnh báo</label>
                  <input
                    type="number"
                    min="0"
                    value={newNL.hanMucCanhBao}
                    onChange={(e) => setNewNL({ ...newNL, hanMucCanhBao: e.target.value })}
                    className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
                  />
                </div>
              </div>
              <div>
                <label className="block font-bold text-ink-secondary mb-1">Giá vốn ban đầu / 1 ĐVT (VND)</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={newNL.giaVonDonVi}
                  onChange={(e) => setNewNL({ ...newNL, giaVonDonVi: e.target.value })}
                  className="w-full px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
                />
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddNL(false)}
                  className="flex-1 min-h-[44px] py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="btn btn-primary flex-1 text-xs font-bold"
                >
                  Tạo nguyên liệu
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* [Wave 3B — P1-02] Tab / Panel Vật tư Đóng gói theo Kênh (cauhinh_vattu_mangdi) */}
      <div className="bg-surface-2 rounded-2xl border border-border-subtle p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-display text-lg font-bold text-ink-primary">
              Vật tư Đóng gói theo Kênh (Bao bì động Mang đi / Giao hàng)
            </h2>
            <p className="text-xs text-ink-secondary">
              Tự động trừ ly nhựa, nắp cầu, ống hút, túi chữ T theo kênh bán (ALL / MANG_DI / GIAO_HANG / APP_SAN / TAI_QUAN) vào COGS
            </p>
          </div>
          <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-accent-soft text-accent-soft-text font-mono-num">
            {packagingRules.length} cấu hình
          </span>
        </div>
        <form onSubmit={handleSavePackagingRule} className="grid grid-cols-1 sm:grid-cols-5 gap-2.5">
          <select
            value={packagingForm.loaiDonHang}
            onChange={(e) => setPackagingForm((p) => ({ ...p, loaiDonHang: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold"
          >
            <option value="ALL">Mọi kênh mang đi (ALL)</option>
            <option value="MANG_DI">Mang đi (MANG_DI)</option>
            <option value="GIAO_HANG">Giao hàng (GIAO_HANG)</option>
            <option value="APP_SAN">App Delivery (APP_SAN)</option>
            <option value="TAI_QUAN">Tại quán (TAI_QUAN)</option>
          </select>
          <select
            value={packagingForm.kichThuoc}
            onChange={(e) => setPackagingForm((p) => ({ ...p, kichThuoc: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold"
          >
            <option value="ALL">Mọi Size (ALL)</option>
            <option value="S">Size S</option>
            <option value="M">Size M</option>
            <option value="L">Size L</option>
          </select>
          <select
            value={packagingForm.maNL}
            onChange={(e) => setPackagingForm((p) => ({ ...p, maNL: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold"
          >
            <option value="">-- Chọn vật tư bao bì --</option>
            {nguyenLieuList.map((nl) => (
              <option key={nl.maNL} value={nl.maNL}>
                {nl.tenNL} ({nl.donViTinh})
              </option>
            ))}
          </select>
          <input
            type="number"
            min="0.1"
            step="0.1"
            value={packagingForm.soLuongMoiLy}
            onChange={(e) => setPackagingForm((p) => ({ ...p, soLuongMoiLy: e.target.value }))}
            placeholder="SL mỗi ly"
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold font-mono-num"
          />
          <button
            type="submit"
            disabled={savingPackaging}
            className="btn btn-primary text-xs font-extrabold px-4"
          >
            {savingPackaging ? 'Đang lưu...' : 'Lưu bao bì'}
          </button>
        </form>
        {packagingRules.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {packagingRules.map((r, idx) => (
              <div key={`${r.kenhDung || r.loaiDonHang || 'ALL'}_${r.kichThuoc}_${r.maNL}_${idx}`} className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle text-xs flex justify-between">
                <span className="font-bold text-ink-primary">
                  {r.kenhDung || r.loaiDonHang || r.loaidonhang || 'ALL'} • Size {r.kichThuoc || r.kichthuoc}
                </span>
                <span className="text-accent font-extrabold font-mono-num">
                  {r.tenNL || r.manl} × {r.soLuongMoiLy ?? r.soLuongTieuHao ?? r.soluongmoily}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
