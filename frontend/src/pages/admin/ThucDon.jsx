import { useState, useEffect, useRef } from 'react'
import toast from 'react-hot-toast'
import { sanPhamService } from '../../services/sanPhamService'
import { khoService } from '../../services/khoService'
import { useAuthStore } from '../../store/authStore'
import FeatureLockedCard from '../../components/FeatureLockedCard'
import { hasFeatureFlag } from '../../utils/featureFlags'
import { formatVND } from '../../utils/format'
import AiMenuImporterModal from './components/AiMenuImporterModal'
import ConfirmPinModal from '../../components/ConfirmPinModal'
import axiosClient from '../../api/axiosClient'

const TRAM_KDS_OPTIONS = [
  { value: 'BAR_CHINH', label: 'Bar Chính (Espresso / Cà phê)' },
  { value: 'BAR_LANH', label: 'Bar Lạnh (Trà / Đá xay)' },
  { value: 'BEP_BANH', label: 'Bếp & Bánh ngọt' },
]

const TRAM_KDS_BADGE = {
  BAR_CHINH: { text: 'Bar Chính', cls: 'bg-accent-soft text-accent-soft-text' },
  BAR_LANH: { text: 'Bar Lạnh', cls: 'bg-surface-3 text-ink-primary' },
  BEP_BANH: { text: 'Bếp Bánh', cls: 'bg-status-warning-bg text-status-warning' },
}

const DEFAULT_FORM = {
  maMon: '',
  tenMon: '',
  nhomMon: 'Cà phê',
  tramCheBien: 'BAR_CHINH',
  giaGoc: 25000,
  giaS: 25000,
  giaM: 30000,
  giaL: 35000,
}

export default function ThucDon() {
  const { user } = useAuthStore()
  const allowInventoryBom = hasFeatureFlag(user, 'inventory_bom')
  const allowAiMenu = hasFeatureFlag(user, 'ai_menu_importer')
  const [menu, setMenu] = useState([])
  const [nguyenLieuList, setNguyenLieuList] = useState([])
  const [toppingList, setToppingList] = useState([])
  const [editing, setEditing] = useState(null)
  const [form, setForm] = useState(DEFAULT_FORM)
  const [savingMenu, setSavingMenu] = useState(false)
  const saveMenuLockRef = useRef(false)

  // Modal Định lượng Công thức (BOM) theo Size S/M/L
  const [bomProduct, setBomProduct] = useState(null)
  const [bomSize, setBomSize] = useState('M')
  const [bomBySize, setBomBySize] = useState({ S: [], M: [], L: [] })
  const [savingBom, setSavingBom] = useState(false)
  const [showAiImporter, setShowAiImporter] = useState(false)

  // Quản lý Topping & Định lượng BOM Topping đa nguyên liệu
  const [newTpForm, setNewTpForm] = useState({ maTopping: '', tenTopping: '', giaTopping: 10000 })
  const [bomTopping, setBomTopping] = useState(null)
  const [tpBomRows, setTpBomRows] = useState([])
  const [savingTpBom, setSavingTpBom] = useState(false)

  const loadMenu = async () => {
    try {
      const [ds, nl, tps] = await Promise.all([
        sanPhamService.getQuanLy(),
        khoService.getAllNguyenLieu().catch(() => []),
        sanPhamService.getToppingQuanLy().catch(() => []),
      ])
      setMenu(ds)
      setNguyenLieuList(nl)
      setToppingList(Array.isArray(tps) ? tps : [])
    } catch {
      // Interceptor xử lý
    }
  }

  useEffect(() => {
    const t = setTimeout(() => {
      void loadMenu()
    }, 0)
    return () => clearTimeout(t)
  }, [])

  const handleSave = async (e) => {
    e.preventDefault()
    if (saveMenuLockRef.current) return
    const giaGoc = Number(form.giaGoc)
    const giaS = Number(form.giaS)
    const giaM = Number(form.giaM)
    const giaL = Number(form.giaL)
    if ([giaGoc, giaS, giaM, giaL].some((v) => !Number.isFinite(v) || v < 0)) {
      toast.error('Giá bán và giá gốc không được âm!')
      return
    }
    const payload = {
      maMon: form.maMon.trim(),
      tenMon: form.tenMon.trim(),
      nhomMon: form.nhomMon.trim(),
      tramCheBien: form.tramCheBien || 'BAR_CHINH',
      giaGoc,
      sizes: [
        { kichThuoc: 'S', giaBan: giaS },
        { kichThuoc: 'M', giaBan: giaM },
        { kichThuoc: 'L', giaBan: giaL },
      ],
    }

    saveMenuLockRef.current = true
    setSavingMenu(true)
    try {
      if (editing) {
        await sanPhamService.update(editing, payload)
        toast.success('Đã cập nhật món (và mở kinh doanh) thành công')
      } else {
        await sanPhamService.create(payload)
        toast.success('Đã thêm món mới thành công')
      }
      setEditing(null)
      setForm(DEFAULT_FORM)
      loadMenu()
    } catch {
      // Interceptor xử lý
    } finally {
      saveMenuLockRef.current = false
      setSavingMenu(false)
    }
  }

  const handleEditClick = (item) => {
    setEditing(item.maMon)
    const findPrice = (sz) => item.sizes?.find((s) => s.kichThuoc === sz)?.giaBan || 0
    setForm({
      maMon: item.maMon,
      tenMon: item.tenMon,
      nhomMon: item.nhomMon || 'Cà phê',
      tramCheBien: item.tramCheBien || 'BAR_CHINH',
      giaGoc: item.giaGoc ?? findPrice('S') ?? 25000,
      giaS: findPrice('S'),
      giaM: findPrice('M'),
      giaL: findPrice('L'),
    })
  }

  const [deleteTargetMon, setDeleteTargetMon] = useState(null)
  const [combos, setCombos] = useState([])
  const [comboForm, setComboForm] = useState({ maCombo: '', tenCombo: '', giaBanCombo: 59000, slotName: 'Chọn đồ uống', maMons: '' })
  const [savingCombo, setSavingCombo] = useState(false)

  const loadCombos = async () => {
    try {
      const res = await axiosClient.get('/combos', { silent: true })
      setCombos(Array.isArray(res?.danhSachCombo) ? res.danhSachCombo : Array.isArray(res) ? res : [])
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    loadCombos()
  }, [])

  const handleCreateCombo = async (e) => {
    e.preventDefault()
    const maMons = String(comboForm.maMons || '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
    if (!comboForm.maCombo.trim() || !comboForm.tenCombo.trim() || maMons.length === 0) {
      toast.error('Nhập đủ Mã Combo, Tên Combo và ít nhất 1 Mã món!')
      return
    }
    setSavingCombo(true)
    try {
      await axiosClient.post('/combos', {
        maCombo: comboForm.maCombo.trim().toUpperCase(),
        tenCombo: comboForm.tenCombo.trim(),
        giaBanCombo: Number(comboForm.giaBanCombo || 0),
        slots: [
          {
            tenSlot: comboForm.slotName || 'Chọn món',
            soLuongChon: 1,
            items: maMons.map((m) => ({ maMon: m, kichThuocMacDinh: 'M', phuThu: 0 })),
          },
        ],
      })
      toast.success(`🎁 Đã lưu Combo "${comboForm.tenCombo}"!`)
      setComboForm({ maCombo: '', tenCombo: '', giaBanCombo: 59000, slotName: 'Chọn đồ uống', maMons: '' })
      await loadCombos()
    } catch {
      // Interceptor xử lý
    } finally {
      setSavingCombo(false)
    }
  }

  const handleDelete = (maMon) => {
    setDeleteTargetMon(maMon)
  }

  const executeDelete = async () => {
    if (!deleteTargetMon) return
    const maMon = deleteTargetMon
    setDeleteTargetMon(null)
    try {
      await sanPhamService.remove(maMon)
      toast.success('Đã chuyển trạng thái ngừng kinh doanh')
      loadMenu()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleToggle86 = async (item) => {
    try {
      const res = await sanPhamService.setTamHet(item.maMon, !item.tamHet)
      toast.success(res.message)
      loadMenu()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleCreateTopping = async (e) => {
    e.preventDefault()
    try {
      const res = await sanPhamService.createTopping({
        maTopping: newTpForm.maTopping.trim(),
        tenTopping: newTpForm.tenTopping.trim(),
        giaTopping: Number(newTpForm.giaTopping || 0),
      })
      toast.success(res.message)
      setNewTpForm({ maTopping: '', tenTopping: '', giaTopping: 10000 })
      loadMenu()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleToggleTopping86 = async (tp) => {
    try {
      const res = await sanPhamService.setToppingTamHet(tp.maTopping, !tp.tamHet)
      toast.success(res.message)
      loadMenu()
    } catch {
      // Interceptor xử lý
    }
  }

  const openToppingBomModal = (tp) => {
    setBomTopping(tp)
    setTpBomRows(tp.congThuc?.length ? tp.congThuc.map((c) => ({ ...c })) : [])
  }

  const addTpBomRow = () => {
    const firstNL = nguyenLieuList[0]
    if (!firstNL) {
      toast.error('Kho chưa có nguyên liệu nào! Hãy tạo nguyên liệu trong trang Kho trước.')
      return
    }
    setTpBomRows((prev) => [
      ...prev,
      {
        maNL: firstNL.maNL,
        tenNL: firstNL.tenNL,
        donViTinh: firstNL.donViTinh,
        khoiLuongTieuHao: 20,
        giaVonDonVi: firstNL.giaVonDonVi || 0,
      },
    ])
  }

  const handleSaveToppingBom = async () => {
    if (!bomTopping) return
    setSavingTpBom(true)
    try {
      const res = await sanPhamService.saveToppingCongThuc(
        bomTopping.maTopping,
        tpBomRows
          .filter((r) => r.maNL && Number(r.khoiLuongTieuHao) > 0)
          .map((r) => ({ maNL: r.maNL, khoiLuongTieuHao: Number(r.khoiLuongTieuHao) }))
      )
      toast.success(res.message)
      setBomTopping(null)
      loadMenu()
    } catch {
      // Interceptor xử lý
    } finally {
      setSavingTpBom(false)
    }
  }

  // Mở Modal Định lượng Công thức (BOM)
  const openBomModal = async (item) => {
    setBomProduct(item)
    setBomSize('M')
    try {
      const res = await sanPhamService.getCongThuc(item.maMon)
      setBomBySize(res.congThuc || { S: [], M: [], L: [] })
    } catch {
      setBomBySize({ S: [], M: [], L: [] })
    }
  }

  const currentBomRows = bomBySize[bomSize] || []

  const addBomRow = () => {
    const firstNL = nguyenLieuList[0]
    if (!firstNL) {
      toast.error('Kho chưa có nguyên liệu nào! Hãy tạo nguyên liệu trong trang Kho trước.')
      return
    }
    setBomBySize((prev) => ({
      ...prev,
      [bomSize]: [
        ...(prev[bomSize] || []),
        {
          maNL: firstNL.maNL,
          tenNL: firstNL.tenNL,
          donViTinh: firstNL.donViTinh,
          khoiLuongTieuHao: 10,
          giaVonDonVi: firstNL.giaVonDonVi || 0,
        },
      ],
    }))
  }

  const updateBomRow = (idx, field, val) => {
    setBomBySize((prev) => ({
      ...prev,
      [bomSize]: (prev[bomSize] || []).map((r, i) => {
        if (i !== idx) return r
        if (field === 'maNL') {
          const nl = nguyenLieuList.find((x) => x.maNL === val)
          return {
            ...r,
            maNL: val,
            tenNL: nl?.tenNL || val,
            donViTinh: nl?.donViTinh || '',
            giaVonDonVi: nl?.giaVonDonVi || 0,
          }
        }
        return { ...r, [field]: val }
      }),
    }))
  }

  const removeBomRow = (idx) => {
    setBomBySize((prev) => ({
      ...prev,
      [bomSize]: (prev[bomSize] || []).filter((_, i) => i !== idx),
    }))
  }

  const saveBomForCurrentSize = async () => {
    if (!bomProduct) return
    const valid = currentBomRows.filter((r) => r.maNL && Number(r.khoiLuongTieuHao) > 0)
    if (valid.length === 0) {
      toast.error('Cần ít nhất 1 nguyên liệu có định lượng > 0!')
      return
    }
    setSavingBom(true)
    try {
      await sanPhamService.saveCongThuc({
        maMon: bomProduct.maMon,
        kichThuoc: bomSize,
        dinhMuc: valid.map((r) => ({
          maNL: r.maNL,
          khoiLuongTieuHao: Number(r.khoiLuongTieuHao),
        })),
      })
      toast.success(`Đã lưu định lượng ${bomProduct.tenMon} (Size ${bomSize})!`)
    } catch {
      // Interceptor xử lý
    } finally {
      setSavingBom(false)
    }
  }

  const giaBanSizeDangChon =
    bomProduct?.sizes?.find((s) => s.kichThuoc === bomSize)?.giaBan || 0
  const giaVonDuKien = currentBomRows.reduce(
    (s, r) => s + Number(r.khoiLuongTieuHao || 0) * Number(r.giaVonDonVi || 0),
    0
  )
  const bienLaiGop =
    giaBanSizeDangChon > 0
      ? Math.round(((giaBanSizeDangChon - giaVonDuKien) / giaBanSizeDangChon) * 1000) / 10
      : 0

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
          Quản lý Thực đơn, Bảng giá Size &amp; Định lượng BOM
        </h1>
        <button
          type="button"
          onClick={() => {
            if (!allowAiMenu) {
              toast.error('Tính năng AI Menu Importer đang bị tắt ở gói hiện tại!')
              return
            }
            setShowAiImporter(true)
          }}
          className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-extrabold cursor-pointer inline-flex items-center gap-1.5 border ${
            allowAiMenu
              ? 'bg-surface-1 hover:bg-surface-3 border-border-strong text-ink-primary'
              : 'bg-surface-3 border-border-subtle text-ink-muted'
          }`}
        >
          {allowAiMenu ? 'AI Menu Importer (Ảnh / Zalo / CSV)' : 'AI Menu Importer (Đang khóa)'}
        </button>
      </div>

      {!allowInventoryBom && (
        <FeatureLockedCard
          compact
          title="Chỉnh sửa Định lượng BOM Món & BOM Topping"
          description="Gói hiện tại đang khóa cấu hình công thức trừ kho định lượng (BOM). Nâng cấp lên gói PRO để thiết lập định lượng & giá vốn WAC."
          requiredPlan="PRO"
          currentPlan={user?.goiCuoc || 'STARTER'}
        />
      )}

      <form onSubmit={handleSave} className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <h3 className="font-display font-bold text-lg text-ink-primary">
          {editing ? `Đang sửa món: ${editing}` : 'Thêm món mới vào thực đơn'}
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
          <input
            type="text"
            required
            disabled={Boolean(editing)}
            placeholder="Mã món (VD: CF01)"
            value={form.maMon}
            onChange={(e) => setForm({ ...form, maMon: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm font-mono-num disabled:bg-surface-3"
          />
          <input
            type="text"
            required
            placeholder="Tên món..."
            value={form.tenMon}
            onChange={(e) => setForm({ ...form, tenMon: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm md:col-span-2"
          />
          <input
            type="text"
            placeholder="Nhóm món (Cà phê, Trà...)"
            value={form.nhomMon}
            onChange={(e) => setForm({ ...form, nhomMon: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm"
          />
          <input
            type="number"
            min={0}
            placeholder="Giá Size S"
            value={form.giaS}
            onChange={(e) => setForm({ ...form, giaS: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm font-mono-num"
          />
          <input
            type="number"
            min={0}
            placeholder="Giá Size M"
            value={form.giaM}
            onChange={(e) => setForm({ ...form, giaM: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm font-mono-num"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-ink-secondary">Giá Size L:</label>
              <input
                type="number"
                min={0}
                value={form.giaL}
                onChange={(e) => setForm({ ...form, giaL: e.target.value })}
                className="px-3 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm w-28 font-mono-num"
              />
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-ink-secondary">Giá gốc:</label>
              <input
                type="number"
                min={0}
                value={form.giaGoc}
                onChange={(e) => setForm({ ...form, giaGoc: e.target.value })}
                className="px-3 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm w-28 font-mono-num"
              />
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-semibold text-ink-secondary">Trạm KDS:</label>
              <select
                value={form.tramCheBien || 'BAR_CHINH'}
                onChange={(e) => setForm({ ...form, tramCheBien: e.target.value })}
                className="px-3 py-1.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-bold"
              >
                {TRAM_KDS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex gap-2">
            {editing && (
              <button
                type="button"
                onClick={() => {
                  setEditing(null)
                  setForm(DEFAULT_FORM)
                }}
                className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-sm font-bold cursor-pointer"
              >
                Hủy sửa
              </button>
            )}
            <button
              type="submit"
              disabled={savingMenu}
              className="btn btn-primary px-5 text-sm font-semibold"
            >
              {savingMenu ? 'Đang lưu...' : editing ? 'Cập nhật món' : '+ Thêm món'}
            </button>
          </div>
        </div>
      </form>

      <div className="bg-surface-2 border border-border-subtle rounded-2xl overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="bg-surface-3 text-xs uppercase text-ink-secondary">
            <tr>
              <th className="p-3">Mã</th>
              <th className="p-3">Tên món</th>
              <th className="p-3">Trạng thái</th>
              <th className="p-3">Bảng giá theo Size</th>
              <th className="p-3 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {menu.map((item) => (
              <tr key={item.maMon} className={`hover:bg-surface-3/60 ${!item.dangKinhDoanh ? 'opacity-60' : ''}`}>
                <td className="p-3 font-mono-num text-xs text-ink-secondary">{item.maMon}</td>
                <td className="p-3">
                  <p className="font-bold text-ink-primary">{item.tenMon}</p>
                  <p className="text-xs text-ink-muted flex items-center gap-1.5 mt-0.5">
                    <span>{item.nhomMon}</span>
                    {TRAM_KDS_BADGE[item.tramCheBien] && (
                      <span
                        className={`px-1.5 py-0.5 rounded font-bold text-[10px] ${
                          TRAM_KDS_BADGE[item.tramCheBien].cls
                        }`}
                      >
                        {TRAM_KDS_BADGE[item.tramCheBien].text}
                      </span>
                    )}
                  </p>
                </td>
                <td className="p-3 text-xs space-x-1">
                  {!item.dangKinhDoanh ? (
                    <span className="px-2 py-0.5 rounded-full bg-surface-3 text-ink-muted font-bold">
                      Ngừng bán
                    </span>
                  ) : item.tamHet ? (
                    <span className="px-2 py-0.5 rounded-full bg-status-danger-bg text-status-danger font-bold">
                      Tạm hết (86)
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full bg-status-success-bg text-status-success font-bold">
                      Đang bán
                    </span>
                  )}
                </td>
                <td className="p-3 space-x-1.5">
                  {item.sizes?.map((s) => (
                    <span
                      key={s.kichThuoc}
                      className="inline-block px-2 py-1 bg-surface-1 border border-border-subtle text-ink-primary rounded-lg text-xs font-semibold font-mono-num"
                    >
                      {s.kichThuoc}: {formatVND(s.giaBan)}
                    </span>
                  ))}
                </td>
                <td className="p-3 text-right space-x-1.5 whitespace-nowrap">
                  <button
                    onClick={() => openBomModal(item)}
                    className="min-h-[44px] px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
                  >
                    Định lượng
                  </button>
                  {item.dangKinhDoanh && (
                    <button
                      onClick={() => handleToggle86(item)}
                      className="min-h-[44px] px-3.5 py-2 bg-status-warning-bg hover:bg-surface-3 border border-status-warning/40 text-status-warning rounded-xl text-xs font-bold cursor-pointer"
                    >
                      {item.tamHet ? 'Mở lại' : 'Báo hết'}
                    </button>
                  )}
                  <button
                    onClick={() => handleEditClick(item)}
                    className="min-h-[44px] px-3.5 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
                  >
                    {item.dangKinhDoanh ? 'Sửa' : 'Mở bán lại'}
                  </button>
                  {item.dangKinhDoanh && (
                    <button
                      onClick={() => handleDelete(item.maMon)}
                      className="min-h-[44px] px-3.5 py-2 bg-status-danger-bg hover:bg-surface-3 border border-status-danger/40 text-status-danger rounded-xl text-xs font-bold cursor-pointer"
                    >
                      Ngừng bán
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Khu vực Quản lý Topping & Định lượng Công thức đa nguyên liệu (Topping_CongThuc) */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <div>
          <h3 className="font-display font-bold text-lg text-ink-primary">
            Quản Lý Topping &amp; Định Lượng BOM Topping (Trà Sữa / Cafe)
          </h3>
          <p className="text-xs text-ink-secondary">
            Khai báo nhiều nguyên liệu cho mỗi phần Topping (VD: Kem Cheese = Kem béo + Sữa tươi + Muối) để tự trừ kho &amp; tính đúng giá vốn COGS
          </p>
        </div>

        <form onSubmit={handleCreateTopping} className="grid grid-cols-1 md:grid-cols-4 gap-2.5 text-xs">
          <input
            type="text"
            required
            placeholder="Mã Topping (VD: TP_KEMCHEESE)"
            value={newTpForm.maTopping}
            onChange={(e) => setNewTpForm({ ...newTpForm, maTopping: e.target.value.toUpperCase() })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num"
          />
          <input
            type="text"
            required
            placeholder="Tên Topping (VD: Kem Cheese Muối Biển)"
            value={newTpForm.tenTopping}
            onChange={(e) => setNewTpForm({ ...newTpForm, tenTopping: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl"
          />
          <input
            type="number"
            min="0"
            step="1000"
            required
            placeholder="Giá bán (VNĐ)"
            value={newTpForm.giaTopping}
            onChange={(e) => setNewTpForm({ ...newTpForm, giaTopping: e.target.value })}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-bold font-mono-num"
          />
          <button
            type="submit"
            className="btn btn-primary text-xs font-bold"
          >
            + Thêm Topping mới
          </button>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-surface-3 text-ink-secondary uppercase">
              <tr>
                <th className="p-2.5">Topping</th>
                <th className="p-2.5">Trạng thái</th>
                <th className="p-2.5 text-right">Giá bán</th>
                <th className="p-2.5 text-right">Giá vốn BOM</th>
                <th className="p-2.5 text-right">Lãi gộp</th>
                <th className="p-2.5">Công thức trừ kho</th>
                <th className="p-2.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {toppingList.map((tp) => (
                <tr key={tp.maTopping} className="hover:bg-surface-3/60">
                  <td className="p-2.5">
                    <p className="font-bold text-ink-primary">{tp.tenTopping}</p>
                    <p className="font-mono-num text-[10px] text-ink-muted">{tp.maTopping}</p>
                  </td>
                  <td className="p-2.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        tp.tamHet ? 'bg-status-danger-bg text-status-danger' : 'bg-status-success-bg text-status-success'
                      }`}
                    >
                      {tp.tamHet ? 'Tạm hết (86)' : 'Đang bán'}
                    </span>
                  </td>
                  <td className="p-2.5 text-right font-bold text-accent font-mono-num">{formatVND(tp.giaTopping)}</td>
                  <td className="p-2.5 text-right font-semibold text-ink-primary font-mono-num">{formatVND(tp.giaVon)}</td>
                  <td className="p-2.5 text-right font-bold text-status-success font-mono-num">{tp.tySuatLoiNhuan}%</td>
                  <td className="p-2.5 text-ink-secondary">
                    {tp.congThuc?.length ? (
                      tp.congThuc.map((c) => `${c.tenNL}: ${c.khoiLuongTieuHao}${c.donViTinh}`).join(', ')
                    ) : (
                      <span className="text-status-warning italic">Chưa khai báo BOM</span>
                    )}
                  </td>
                  <td className="p-2.5 text-right space-x-1.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => openToppingBomModal(tp)}
                      className="min-h-[44px] px-3 py-1.5 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer"
                    >
                      BOM Topping
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleTopping86(tp)}
                      className="min-h-[44px] px-3 py-1.5 bg-status-warning-bg hover:bg-surface-3 border border-status-warning/40 text-status-warning rounded-xl font-semibold cursor-pointer"
                    >
                      {tp.tamHet ? 'Mở lại' : 'Báo hết'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal Định lượng Công thức BOM cho Topping */}
      {bomTopping && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-xl w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-display font-bold text-lg text-ink-primary">
                  Định lượng BOM Topping: {bomTopping.tenTopping}
                </h3>
                <p className="text-ink-secondary">
                  Giá bán: <b className="font-mono-num text-ink-primary">{formatVND(bomTopping.giaTopping)}</b> • Giá vốn dự kiến:{' '}
                  <b className="text-accent font-mono-num">
                    {formatVND(
                      Math.round(
                        tpBomRows.reduce(
                          (s, r) => s + Number(r.khoiLuongTieuHao || 0) * Number(r.giaVonDonVi || 0),
                          0
                        )
                      )
                    )}
                  </b>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBomTopping(null)}
                className="min-h-[44px] min-w-[44px] rounded-full bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer inline-flex items-center justify-center"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={addTpBomRow}
                className="min-h-[44px] px-3 py-1.5 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong font-bold text-ink-primary cursor-pointer"
              >
                + Thêm nguyên liệu
              </button>
            </div>

            <div className="space-y-2">
              {tpBomRows.length === 0 ? (
                <p className="py-6 text-center text-ink-muted italic border border-border-subtle rounded-xl bg-surface-1">
                  Chưa có nguyên liệu nào cho topping này — bấm &ldquo;+ Thêm nguyên liệu&rdquo; ở trên.
                </p>
              ) : (
                tpBomRows.map((row, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center bg-surface-1 border border-border-subtle p-2 rounded-xl">
                    <select
                      value={row.maNL}
                      onChange={(e) => {
                        const nl = nguyenLieuList.find((x) => x.maNL === e.target.value)
                        setTpBomRows((prev) =>
                          prev.map((r, i) =>
                            i === idx
                              ? {
                                  ...r,
                                  maNL: e.target.value,
                                  tenNL: nl?.tenNL || e.target.value,
                                  donViTinh: nl?.donViTinh || '',
                                  giaVonDonVi: nl?.giaVonDonVi || 0,
                                }
                              : r
                          )
                        )
                      }}
                      className="col-span-6 px-2.5 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl font-semibold"
                    >
                      {nguyenLieuList.map((nl) => (
                        <option key={nl.maNL} value={nl.maNL}>
                          {nl.tenNL} ({nl.donViTinh})
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      step="any"
                      min="0.01"
                      value={row.khoiLuongTieuHao}
                      onChange={(e) =>
                        setTpBomRows((prev) =>
                          prev.map((r, i) => (i === idx ? { ...r, khoiLuongTieuHao: e.target.value } : r))
                        )
                      }
                      className="col-span-3 px-2.5 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-xl font-bold font-mono-num"
                    />
                    <span className="col-span-2 text-ink-secondary font-semibold">{row.donViTinh}</span>
                    <button
                      type="button"
                      onClick={() => setTpBomRows((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 min-h-[44px] text-status-danger font-bold cursor-pointer inline-flex items-center justify-center"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="flex gap-2 pt-2 border-t border-border-subtle">
              <button
                type="button"
                onClick={() => setBomTopping(null)}
                className="flex-1 min-h-[44px] py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl font-bold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={savingTpBom}
                onClick={handleSaveToppingBom}
                className="btn btn-primary flex-1 text-xs font-extrabold"
              >
                {savingTpBom ? 'Đang lưu...' : 'Lưu BOM Topping'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Thiết lập Công thức Định lượng (BOM) theo Size */}
      {bomProduct && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-surface-2 text-ink-primary border border-border-subtle rounded-2xl max-w-2xl w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-border-subtle pb-3">
              <div>
                <h3 className="font-display font-bold text-lg text-ink-primary">
                  Định lượng Công thức (BOM): {bomProduct.tenMon}
                </h3>
                <p className="text-xs text-ink-secondary">
                  Tự động trừ kho &amp; tính Giá vốn (COGS) chính xác cho từng ly bán ra
                </p>
              </div>
              <button
                onClick={() => setBomProduct(null)}
                className="min-h-[44px] min-w-[44px] rounded-full bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer inline-flex items-center justify-center"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-2">
                {['S', 'M', 'L'].map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setBomSize(sz)}
                    className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold cursor-pointer font-mono-num ${
                      bomSize === sz
                        ? 'bg-accent text-accent-text'
                        : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
                    }`}
                  >
                    Size {sz} ({bomBySize[sz]?.length || 0} NL)
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={addBomRow}
                className="min-h-[44px] px-3.5 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
              >
                + Thêm nguyên liệu
              </button>
            </div>

            <div className="space-y-2">
              {currentBomRows.length === 0 ? (
                <p className="text-center text-xs text-ink-muted py-6 border border-dashed border-border-strong rounded-xl bg-surface-1">
                  Chưa có công thức cho Size {bomSize}. Bấm &ldquo;+ Thêm nguyên liệu&rdquo; để thiết lập.
                </p>
              ) : (
                currentBomRows.map((row, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-12 gap-2 items-center bg-surface-1 border border-border-subtle p-2.5 rounded-xl text-xs"
                  >
                    <select
                      value={row.maNL}
                      onChange={(e) => updateBomRow(idx, 'maNL', e.target.value)}
                      className="col-span-5 px-2.5 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-lg font-medium"
                    >
                      {nguyenLieuList.map((nl) => (
                        <option key={nl.maNL} value={nl.maNL}>
                          {nl.tenNL} ({nl.donViTinh}) — {formatVND(nl.giaVonDonVi)}/{nl.donViTinh}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={row.khoiLuongTieuHao}
                      onChange={(e) => updateBomRow(idx, 'khoiLuongTieuHao', e.target.value)}
                      className="col-span-3 px-2.5 py-2 bg-surface-2 border border-border-strong text-ink-primary rounded-lg font-bold font-mono-num"
                      placeholder="Định lượng..."
                    />
                    <span className="col-span-3 text-right font-bold text-accent font-mono-num">
                      {formatVND(Number(row.khoiLuongTieuHao || 0) * Number(row.giaVonDonVi || 0))}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeBomRow(idx)}
                      className="col-span-1 min-h-[44px] text-status-danger font-bold cursor-pointer inline-flex items-center justify-center"
                    >
                      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))
              )}
            </div>

            {/* Bảng phân tích Giá vốn & Lãi gộp ngay lập tức */}
            <div className="bg-accent-soft border border-accent/30 rounded-xl p-3.5 grid grid-cols-3 gap-3 text-xs">
              <div>
                <p className="text-ink-secondary">Giá bán Size {bomSize}</p>
                <p className="font-extrabold text-sm text-ink-primary font-mono-num">{formatVND(giaBanSizeDangChon)}</p>
              </div>
              <div>
                <p className="text-ink-secondary">Giá vốn ước tính (WAC)</p>
                <p className="font-extrabold text-sm text-accent font-mono-num">{formatVND(giaVonDuKien)}</p>
              </div>
              <div>
                <p className="text-ink-secondary">Tỷ suất lãi gộp</p>
                <p
                  className={`font-extrabold text-sm font-mono-num ${
                    bienLaiGop >= 60 ? 'text-status-success' : 'text-status-danger'
                  }`}
                >
                  {bienLaiGop}%
                </p>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBomProduct(null)}
                className="min-h-[44px] px-4 py-2 bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary rounded-xl text-xs font-bold cursor-pointer"
              >
                Đóng
              </button>
              <button
                type="button"
                disabled={savingBom}
                onClick={saveBomForCurrentSize}
                className="btn btn-primary px-5 text-xs font-bold"
              >
                {savingBom ? 'Đang lưu...' : `Lưu Công thức Size ${bomSize}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* [Wave 3B — P1-02] Quản lý Combo theo Slot */}
      <div className="bg-surface-2 rounded-2xl border border-border-subtle p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-display text-lg font-bold text-ink-primary">Quản lý Combo theo Slot</h2>
            <p className="text-xs text-ink-secondary">Tạo gói Combo cố định giá (phân bổ Pro-rata 0đ sai số) hiện trực tiếp trên POS</p>
          </div>
          <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-accent-soft text-accent-soft-text font-mono-num">
            {combos.length} Combo
          </span>
        </div>
        <form onSubmit={handleCreateCombo} className="grid grid-cols-1 sm:grid-cols-5 gap-2.5">
          <input
            type="text"
            placeholder="Mã Combo (VD: CB_SANG)"
            value={comboForm.maCombo}
            onChange={(e) => setComboForm((p) => ({ ...p, maCombo: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold font-mono-num"
          />
          <input
            type="text"
            placeholder="Tên Combo (VD: Combo Bữa Sáng)"
            value={comboForm.tenCombo}
            onChange={(e) => setComboForm((p) => ({ ...p, tenCombo: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold"
          />
          <input
            type="number"
            min="0"
            placeholder="Giá Combo (VNĐ)"
            value={comboForm.giaBanCombo}
            onChange={(e) => setComboForm((p) => ({ ...p, giaBanCombo: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold font-mono-num"
          />
          <input
            type="text"
            placeholder="Mã món trong Slot (VD: CF01,BX01)"
            value={comboForm.maMons}
            onChange={(e) => setComboForm((p) => ({ ...p, maMons: e.target.value }))}
            className="rounded-xl bg-surface-1 border border-border-strong text-ink-primary px-3 py-2 text-xs font-semibold font-mono-num"
          />
          <button
            type="submit"
            disabled={savingCombo}
            className="btn btn-primary text-xs font-extrabold px-4"
          >
            {savingCombo ? 'Đang lưu...' : '+ Tạo / Cập nhật Combo'}
          </button>
        </form>
        {combos.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {combos.map((c) => (
              <div key={c.maCombo} className="p-3 rounded-xl bg-surface-1 border border-border-subtle flex items-center justify-between">
                <div>
                  <p className="text-xs font-extrabold text-ink-primary">{c.tenCombo} (<span className="font-mono-num">{c.maCombo}</span>)</p>
                  <p className="text-[11px] text-ink-secondary font-mono-num">{(c.slots || []).length} slot • {formatVND(c.giaBanCombo)}</p>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <AiMenuImporterModal
        isOpen={showAiImporter}
        onClose={() => setShowAiImporter(false)}
        onImported={loadMenu}
      />
      <ConfirmPinModal
        open={Boolean(deleteTargetMon)}
        mode="confirm"
        danger
        title="Ngừng kinh doanh món"
        message={deleteTargetMon ? `Ngừng kinh doanh món ${deleteTargetMon}?` : ''}
        confirmText="Ngừng kinh doanh"
        onConfirm={executeDelete}
        onCancel={() => setDeleteTargetMon(null)}
      />
    </div>
  )
}
