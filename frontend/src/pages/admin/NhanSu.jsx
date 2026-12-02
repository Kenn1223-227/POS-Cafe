import { useState, useEffect, useCallback, useRef } from 'react'
import toast from 'react-hot-toast'
import QRCode from 'qrcode'
import { nhanSuService } from '../../services/nhanSuService'
import { useAuthStore, getActiveBranchId } from '../../store/authStore'
import { ROLE_LABEL } from '../../constants/roles'
import { formatVND, getTodayISO } from '../../utils/format'
import ConfirmPinModal from '../../components/ConfirmPinModal'
import axiosClient from '../../api/axiosClient'

// Cắt "07:00:00" thành "07:00" cho gọn
const formatGio = (gio) => (gio ? String(gio).slice(0, 5) : '')

export default function NhanSu() {
  const { user } = useAuthStore()
  const shopCode = user?.slug || user?.tenantSlug || user?.maTienTo || 'default-cafe'
  const shopLoginUrl = `${window.location.origin}/login?shop=${encodeURIComponent(shopCode)}`

  // BƯỚC 1: State chứa danh sách thật tải từ Backend
  const [tatCaNV, setTatCaNV] = useState([])
  const [danhSachNV, setDanhSachNV] = useState([])
  const [danhSachCa, setDanhSachCa] = useState([])
  const [tipParticipants, setTipParticipants] = useState([])
  const [loadingInit, setLoadingInit] = useState(true)
  const [creatingNV, setCreatingNV] = useState(false)
  const [newStaff, setNewStaff] = useState({
    tenNV: '',
    tenDangNhap: '',
    matKhau: '',
    vaiTro: 4,
    mucLuongTheoGio: 28000,
  })

  const [phanCaForm, setPhanCaForm] = useState({
    maNV: '',
    maCa: '',
    ngayLam: getTodayISO(),
  })

  const now = new Date()
  const [luongParams, setLuongParams] = useState({
    thang: now.getMonth() + 1,
    nam: now.getFullYear(),
    donGiaGio: 25000,
  })
  const [bangLuong, setBangLuong] = useState([])

  // BƯỚC 2: Vừa mở trang thì gọi API lấy danh sách Nhân viên và Ca làm việc
  useEffect(() => {
    let active = true

    const loadDanhMuc = async () => {
      try {
        const [nvRes, caRes] = await Promise.all([
          nhanSuService.getNhanVien(),
          nhanSuService.getCaLamViec(),
        ])
        if (!active) return

        const allNv = Array.isArray(nvRes) ? nvRes : []
        // Chỉ giữ nhân viên đang còn làm việc cho form phân ca
        const nvDangLam = allNv.filter((nv) => nv.trangThaiLamViec !== false)
        const caList = Array.isArray(caRes) ? caRes : []

        setTatCaNV(allNv)
        setDanhSachNV(nvDangLam)
        setDanhSachCa(caList)
        setTipParticipants((prev) => {
          const prevMap = new Map(prev.map((p) => [p.maNV, p]))
          return nvDangLam.map((nv) => {
            const existing = prevMap.get(nv.maNV)
            if (existing) return { ...existing, tenNV: nv.tenNV, vaiTro: nv.vaiTro }
            const roleWeight = Number(nv.vaiTro) === 1 ? 1.5 : Number(nv.vaiTro) === 2 ? 1.2 : 1
            return {
              maNV: nv.maNV,
              tenNV: nv.tenNV,
              vaiTro: nv.vaiTro,
              included: true,
              hoursWorked: 8,
              weight: roleWeight,
            }
          })
        })

        // Chọn sẵn dòng đầu tiên cho form phân ca khỏi bị rỗng
        setPhanCaForm((prev) => ({
          ...prev,
          maNV: prev.maNV || nvDangLam[0]?.maNV || '',
          maCa: prev.maCa || caList[0]?.maCa || '',
        }))
      } catch {
        // axiosClient interceptor đã tự hiện toast lỗi
      } finally {
        if (active) setLoadingInit(false)
      }
    }

    loadDanhMuc()
    return () => {
      active = false
    }
  }, [])

  const reloadNhanVien = async () => {
    try {
      const nvRes = await nhanSuService.getNhanVien()
      const allNv = Array.isArray(nvRes) ? nvRes : []
      const nvDangLam = allNv.filter((nv) => nv.trangThaiLamViec !== false)
      setTatCaNV(allNv)
      setDanhSachNV(nvDangLam)
      setTipParticipants((prev) => {
        const prevMap = new Map(prev.map((p) => [p.maNV, p]))
        return nvDangLam.map((nv) => {
          const existing = prevMap.get(nv.maNV)
          if (existing) return { ...existing, tenNV: nv.tenNV, vaiTro: nv.vaiTro }
          const roleWeight = Number(nv.vaiTro) === 1 ? 1.5 : Number(nv.vaiTro) === 2 ? 1.2 : 1
          return {
            maNV: nv.maNV,
            tenNV: nv.tenNV,
            vaiTro: nv.vaiTro,
            included: true,
            hoursWorked: 8,
            weight: roleWeight,
          }
        })
      })
    } catch {
      // Interceptor xử lý
    }
  }

  const handleTaoNV = async (e) => {
    e.preventDefault()
    setCreatingNV(true)
    try {
      const res = await nhanSuService.taoNhanVien({
        ...newStaff,
        vaiTro: Number(newStaff.vaiTro),
        mucLuongTheoGio: Number(newStaff.mucLuongTheoGio),
      })
      toast.success(res.message || 'Tạo nhân viên thành công!')
      setNewStaff({ tenNV: '', tenDangNhap: '', matKhau: '', vaiTro: 4, mucLuongTheoGio: 28000 })
      await reloadNhanVien()
    } catch {
      // Interceptor xử lý
    } finally {
      setCreatingNV(false)
    }
  }

  const [staffDialog, setStaffDialog] = useState(null) // { kind: 'lock'|'resetPassword'|'setPin', nv }
  const [weeklyShifts, setWeeklyShifts] = useState([])
  const activeBranchId = getActiveBranchId(user) || ''
  const [kioskQr, setKioskQr] = useState({
    token: '',
    qrDataUrl: '',
    expiresInSec: 30,
    branchId: activeBranchId,
    blockedReason: '',
  })

  // [Wave 4A — P3-01] Tip Pool & Tăng ca OT (150% / 200% / 300%)
  const [hrBusy, setHrBusy] = useState('')
  const hrLockRef = useRef(false)
  const runHrLocked = async (key, fn) => {
    if (hrLockRef.current) return
    hrLockRef.current = true
    setHrBusy(key)
    try {
      await fn()
    } finally {
      hrLockRef.current = false
      setHrBusy('')
    }
  }

  const [tipPools, setTipPools] = useState([])
  const [otLogs, setOtLogs] = useState([])
  const [tipForm, setTipForm] = useState({
    businessDate: getTodayISO(),
    source: 'CASH_JAR',
    totalAmount: '100000',
    allocationMethod: 'BY_HOURS',
  })
  const [otForm, setOtForm] = useState({
    maNV: '',
    workDate: getTodayISO(),
    dayType: 'WEEKDAY',
    otHours: '2',
    nightHours: '0',
    baseHourlyRate: '30000',
  })

  const loadTipAndOt = useCallback(async () => {
    const [tpRes, otRes] = await Promise.all([
      axiosClient.get('/hr/tip-pools', { silent: true }).catch(() => ({ tipPools: [] })),
      axiosClient.get('/hr/ot-logs', { silent: true }).catch(() => ({ logs: [] })),
    ])
    setTipPools(Array.isArray(tpRes?.tipPools) ? tpRes.tipPools : [])
    setOtLogs(Array.isArray(otRes?.logs) ? otRes.logs : [])
  }, [])

  useEffect(() => {
    void loadTipAndOt()
  }, [loadTipAndOt])

  const handleCreateTipPool = async (e) => {
    e.preventDefault()
    const totalAmount = Number(tipForm.totalAmount || 0)
    if (!Number.isFinite(totalAmount) || totalAmount < 0) {
      toast.error('Tổng tiền tip không được âm.')
      return
    }
    const selectedParticipants = tipParticipants
      .filter((p) => p.included && Number(p.hoursWorked) > 0)
      .map((p) => ({
        maNV: p.maNV,
        hoursWorked: Number(p.hoursWorked),
        weight: Number(p.weight || 1),
      }))
    if (selectedParticipants.length === 0) {
      toast.error('Vui lòng chọn ít nhất 1 nhân viên có số giờ công > 0 để chia Tip Pool!')
      return
    }
    await runHrLocked('tipPool', async () => {
      try {
        await axiosClient.post('/hr/tip-pools', {
          businessDate: tipForm.businessDate,
          source: tipForm.source,
          totalAmount,
          allocationMethod: tipForm.allocationMethod,
          participants: selectedParticipants,
        })
        toast.success('Đã tạo & phân bổ quỹ Tip Pool (lệch 0đ)!')
        await loadTipAndOt()
      } catch {
        // Interceptor
      }
    })
  }

  const handleCreateOtLog = async (e) => {
    e.preventDefault()
    const targetNV = otForm.maNV || danhSachNV[0]?.maNV || ''
    if (!targetNV) {
      toast.error('Chưa có nhân viên để ghi nhận tăng ca OT!')
      return
    }
    const otHours = Number(otForm.otHours || 0)
    const nightHours = Number(otForm.nightHours || 0)
    const baseHourlyRate = Number(otForm.baseHourlyRate || 0)
    if (otHours < 0 || nightHours < 0 || baseHourlyRate < 0) {
      toast.error('Số giờ OT, ca đêm và đơn giá giờ không được âm.')
      return
    }
    await runHrLocked('otLog', async () => {
      try {
        await axiosClient.post('/hr/ot-logs', {
          maNV: targetNV,
          workDate: otForm.workDate,
          dayType: otForm.dayType,
          otHours,
          nightHours,
          baseHourlyRate,
        })
        toast.success('Đã ghi nhận tăng ca OT chuẩn BLLĐ VN!')
        await loadTipAndOt()
      } catch {
        // Interceptor
      }
    })
  }

  const weekDates = (() => {
    const todayIso = getTodayISO()
    const [y, m, dayNum] = todayIso.split('-').map(Number)
    const todayVnUtc = new Date(Date.UTC(y, m - 1, dayNum))
    const dow = todayVnUtc.getUTCDay()
    const diffToMon = dow === 0 ? -6 : 1 - dow
    const mon = new Date(todayVnUtc.getTime() + diffToMon * 86400000)
    const vnDateFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(mon.getTime() + i * 86400000)
      const iso = vnDateFmt.format(d)
      const labels = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN']
      return { iso, label: `${labels[i]} (${iso.slice(8, 10)}/${iso.slice(5, 7)})` }
    })
  })()

  const loadWeeklyShifts = useCallback(async () => {
    try {
      const res = await axiosClient.get('/nhansu/phanca', { silent: true })
      const list = Array.isArray(res?.danhSachPhanCa)
        ? res.danhSachPhanCa
        : Array.isArray(res)
        ? res
        : []
      setWeeklyShifts(list)
    } catch {
      // ignore
    }
  }, [])

  const refreshKioskQr = useCallback(async () => {
    const reqBranch = getActiveBranchId(user) || ''
    try {
      const res = await axiosClient.get('/hr/kiosk-qr-token', {
        params: reqBranch ? { branchId: reqBranch } : undefined,
        silent: true,
      })
      if (res?.token) {
        const qrDataUrl = await QRCode.toDataURL(res.token, { width: 180, margin: 1 })
        setKioskQr({
          token: res.token,
          qrDataUrl,
          expiresInSec: Number(res.expiresInSec || 30),
          branchId: res.branchId || reqBranch,
          blockedReason: '',
        })
      }
    } catch (err) {
      const msg = err?.response?.data?.message || ''
      if (msg) {
        setKioskQr((prev) => ({ ...prev, qrDataUrl: '', token: '', blockedReason: msg }))
      }
    }
  }, [user])

  useEffect(() => {
    void loadWeeklyShifts()
    void refreshKioskQr()
    const qrTimer = setInterval(() => void refreshKioskQr(), 30000)
    const tickTimer = setInterval(() => {
      setKioskQr((prev) => ({ ...prev, expiresInSec: Math.max(0, Number(prev.expiresInSec || 0) - 1) }))
    }, 1000)
    return () => {
      clearInterval(qrTimer)
      clearInterval(tickTimer)
    }
  }, [loadWeeklyShifts, refreshKioskQr])

  const handleToggleStaff = async (nv) => {
    const next = nv.trangThaiLamViec === false
    if (!next) {
      setStaffDialog({ kind: 'lock', nv })
      return
    }
    try {
      const res = await nhanSuService.doiTrangThaiNV(nv.maNV, next)
      toast.success(res.message)
      await reloadNhanVien()
    } catch {
      // Interceptor xử lý
    }
  }

  const handleResetPassword = (nv) => {
    setStaffDialog({ kind: 'resetPassword', nv })
  }

  const handleSetManagerPin = (nv) => {
    setStaffDialog({ kind: 'setPin', nv })
  }

  const handleConfirmStaffDialog = async (val) => {
    if (!staffDialog) return
    const { kind, nv } = staffDialog
    setStaffDialog(null)
    try {
      if (kind === 'lock') {
        const res = await nhanSuService.doiTrangThaiNV(nv.maNV, false)
        toast.success(res.message)
        await reloadNhanVien()
      } else if (kind === 'resetPassword') {
        if (!val || val.length < 6) {
          toast.error('Mật khẩu mới phải từ 6 ký tự trở lên!')
          return
        }
        const res = await nhanSuService.datLaiMatKhauNV(nv.maNV, val)
        toast.success(res.message)
      } else if (kind === 'setPin') {
        if (!/^\d{4,6}$/.test(String(val || '').trim())) {
          toast.error('Mã PIN phải gồm 4 đến 6 chữ số!')
          return
        }
        const res = await nhanSuService.datPinNV(nv.maNV, String(val).trim())
        toast.success(res.message)
        await reloadNhanVien()
      }
    } catch {
      // Interceptor xử lý
    }
  }

  const handleToggleShiftSupervisor = async (nv) => {
    const next = !nv.laCaTruong
    try {
      const res = await nhanSuService.capNhatQuyenNV(nv.maNV, { isShiftSupervisor: next })
      toast.success(res.message)
      await reloadNhanVien()
    } catch {
      // Interceptor xử lý
    }
  }

  const handlePhanCa = async (e) => {
    e.preventDefault()
    if (!phanCaForm.maNV || !phanCaForm.maCa) {
      toast.error('Vui lòng chọn nhân viên và ca làm việc!')
      return
    }
    await runHrLocked('phanCa', async () => {
      try {
        await nhanSuService.phanCa(phanCaForm)
        const nv = danhSachNV.find((n) => n.maNV === phanCaForm.maNV)
        const ca = danhSachCa.find((c) => c.maCa === phanCaForm.maCa)
        toast.success(
          `Đã xếp ${ca?.tenCa || phanCaForm.maCa} cho ${nv?.tenNV || phanCaForm.maNV}`
        )
        await loadWeeklyShifts()
      } catch {
        // Interceptor xử lý
      }
    })
  }

  const handleTinhLuong = async (e) => {
    e.preventDefault()
    const thang = Number(luongParams.thang)
    const nam = Number(luongParams.nam)
    const donGia = Number(luongParams.donGiaGio)

    // Tính ngày đầu tháng và cuối tháng để gửi kèm tuNgay/denNgay cho khớp server.js
    const ngayCuoiThang = new Date(nam, thang, 0).getDate()
    const tuNgay = `${nam}-${String(thang).padStart(2, '0')}-01`
    const denNgay = `${nam}-${String(thang).padStart(2, '0')}-${String(ngayCuoiThang).padStart(2, '0')}`

    try {
      const res = await nhanSuService.tinhLuong({
        thang,
        nam,
        tuNgay,
        denNgay,
        luongTheoGio: donGia,
        donGiaGio: donGia,
      })
      setBangLuong(res.bangLuong || [])
      toast.success('Đã tổng hợp bảng lương theo giờ chấm công')
    } catch {
      // Interceptor xử lý
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-800">
        👥 Quản lý Nhân sự, Tài khoản, Phân ca & Tính lương
      </h1>

      {/* Đường dẫn đăng nhập riêng cho nhân viên quán (Phân hệ 9: tách định danh theo Tenant) */}
      <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="space-y-0.5">
          <p className="font-extrabold text-indigo-950">
            🔗 Đường dẫn đăng nhập riêng của quán (dành cho Thu ngân / Barista / Phục vụ)
          </p>
          <p className="text-indigo-800">
            Mã quán: <code className="font-mono font-bold bg-white px-1.5 py-0.5 rounded border border-indigo-200">{user?.maTienTo || 'DEF'}</code> •{' '}
            Link: <code className="font-mono font-bold text-indigo-900">{shopLoginUrl}</code>
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(shopLoginUrl)
            toast.success('Đã sao chép đường dẫn đăng nhập cho nhân viên!')
          }}
          className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold cursor-pointer shrink-0"
        >
          📋 Sao chép link đăng nhập quán
        </button>
      </div>

      {/* Quản lý tài khoản nhân sự + Khóa tức thì thu hồi JWT/Socket */}
      <div className="bg-white p-5 rounded-2xl shadow-sm space-y-4">
        <h3 className="font-bold text-gray-700">🔐 Danh sách & Tạo Tài khoản Nhân viên</h3>
        <form onSubmit={handleTaoNV} className="grid grid-cols-1 md:grid-cols-6 gap-2.5 text-xs">
          <input
            type="text"
            required
            placeholder="Họ tên nhân viên"
            value={newStaff.tenNV}
            onChange={(e) => setNewStaff({ ...newStaff, tenNV: e.target.value })}
            className="px-3 py-2.5 border rounded-xl"
          />
          <input
            type="text"
            required
            placeholder="Tên đăng nhập"
            value={newStaff.tenDangNhap}
            onChange={(e) => setNewStaff({ ...newStaff, tenDangNhap: e.target.value.toLowerCase() })}
            className="px-3 py-2.5 border rounded-xl font-mono"
          />
          <input
            type="password"
            required
            minLength={6}
            placeholder="Mật khẩu (>=6 ký tự)"
            value={newStaff.matKhau}
            onChange={(e) => setNewStaff({ ...newStaff, matKhau: e.target.value })}
            className="px-3 py-2.5 border rounded-xl"
          />
          <select
            value={newStaff.vaiTro}
            onChange={(e) => setNewStaff({ ...newStaff, vaiTro: Number(e.target.value) })}
            className="px-3 py-2.5 border rounded-xl bg-white"
          >
            <option value={4}>Thu ngân</option>
            <option value={2}>Pha chế (Barista)</option>
            <option value={3}>Phục vụ</option>
            <option value={1}>Quản lý</option>
          </select>
          <input
            type="number"
            min="0"
            step="1000"
            placeholder="Lương/giờ (VNĐ)"
            value={newStaff.mucLuongTheoGio}
            onChange={(e) => setNewStaff({ ...newStaff, mucLuongTheoGio: e.target.value })}
            className="px-3 py-2.5 border rounded-xl"
          />
          <button
            type="submit"
            disabled={creatingNV}
            className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl py-2.5 cursor-pointer"
          >
            {creatingNV ? 'Đang tạo...' : '+ Thêm nhân viên'}
          </button>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-gray-50 text-gray-600 uppercase">
              <tr>
                <th className="p-2.5">Mã NV</th>
                <th className="p-2.5">Họ tên</th>
                <th className="p-2.5">Tài khoản</th>
                <th className="p-2.5">Vai trò</th>
                <th className="p-2.5 text-right">Lương/giờ</th>
                <th className="p-2.5">Trạng thái</th>
                <th className="p-2.5 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {tatCaNV.map((nv) => (
                <tr key={nv.maNV} className="hover:bg-gray-50">
                  <td className="p-2.5 font-mono text-[11px]">{nv.maNV}</td>
                  <td className="p-2.5 font-bold text-gray-800">{nv.tenNV}</td>
                  <td className="p-2.5 font-mono text-gray-600">{nv.tenDangNhap || '—'}</td>
                  <td className="p-2.5">
                    <span className="font-semibold">{ROLE_LABEL[nv.vaiTro] || nv.vaiTro}</span>
                    {nv.laCaTruong && Number(nv.vaiTro) !== 1 && (
                      <span
                        className="ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-indigo-100 text-indigo-800 border border-indigo-300"
                        title="Ca trưởng: Được duyệt PIN hủy món, hoàn tiền, chi lặt vặt & kiểm kê kho nhưng KHÔNG xem được lãi gộp / bảng lương"
                      >
                        🎖️ Ca trưởng
                      </span>
                    )}
                  </td>
                  <td className="p-2.5 text-right">{formatVND(nv.mucLuongTheoGio)}</td>
                  <td className="p-2.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                        nv.trangThaiLamViec === false
                          ? 'bg-red-100 text-red-700'
                          : 'bg-emerald-100 text-emerald-700'
                      }`}
                    >
                      {nv.trangThaiLamViec === false ? 'ĐÃ KHÓA' : 'ĐANG LÀM'}
                    </span>
                  </td>
                  <td className="p-2.5 text-right">
                    <div className="inline-flex flex-wrap justify-end gap-2">
                    {Number(nv.vaiTro) !== 1 && (
                      <button
                        type="button"
                        onClick={() => handleToggleShiftSupervisor(nv)}
                        className={`min-h-11 px-3 py-2 rounded-xl font-bold cursor-pointer ${
                          nv.laCaTruong
                            ? 'bg-indigo-600 hover:bg-indigo-700 text-white'
                            : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200'
                        }`}
                        title="Cấp/Gỡ quyền Ca trưởng (Duyệt PIN hủy món, hoàn tiền, chi quỹ >50k & kiểm kê mà không lộ báo cáo tài chính/lương)"
                      >
                        {nv.laCaTruong ? '🎖️ Gỡ Ca trưởng' : '🎖️ Phong Ca trưởng'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSetManagerPin(nv)}
                      className="min-h-11 px-3 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-900 font-bold cursor-pointer"
                      title="Đặt mã PIN 4–6 số để đổi nhân viên nhanh trên POS (Quản lý / Ca trưởng kiêm duyệt hủy món O(1))"
                    >
                      🔢 {nv.daDatPin ? 'Đổi PIN' : 'Đặt PIN'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResetPassword(nv)}
                      className="min-h-11 px-3 py-2 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 font-bold cursor-pointer"
                    >
                      🔑 Đổi MK
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleStaff(nv)}
                      className={`min-h-11 px-3 py-2 rounded-xl font-bold cursor-pointer ${
                        nv.trangThaiLamViec === false
                          ? 'bg-emerald-100 hover:bg-emerald-200 text-emerald-800'
                          : 'bg-red-100 hover:bg-red-200 text-red-700'
                      }`}
                    >
                      {nv.trangThaiLamViec === false ? '🔓 Mở khóa' : '🔒 Khóa ngay'}
                    </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Form Xếp lịch phân ca */}
      <form onSubmit={handlePhanCa} className="bg-white p-5 rounded-2xl shadow-sm space-y-4">
        <h3 className="font-bold text-gray-700">📅 Xếp lịch Phân ca Nhân viên</h3>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          {/* BƯỚC 3A: Select động cho Nhân viên thay vì <input> gõ tay */}
          <select
            required
            disabled={loadingInit || danhSachNV.length === 0}
            value={phanCaForm.maNV}
            onChange={(e) => setPhanCaForm({ ...phanCaForm, maNV: e.target.value })}
            className="px-3 py-2.5 border rounded-xl text-sm bg-white disabled:bg-gray-100"
          >
            {danhSachNV.length === 0 ? (
              <option value="">
                {loadingInit ? 'Đang tải nhân viên...' : 'Chưa có nhân viên'}
              </option>
            ) : (
              danhSachNV.map((nv) => (
                <option key={nv.maNV} value={nv.maNV}>
                  {nv.maNV} - {nv.tenNV} ({ROLE_LABEL[nv.vaiTro] || `Vai trò ${nv.vaiTro}`})
                </option>
              ))
            )}
          </select>

          {/* BƯỚC 3B: Select động cho Ca làm việc thay vì 3 option hardcode */}
          <select
            required
            disabled={loadingInit || danhSachCa.length === 0}
            value={phanCaForm.maCa}
            onChange={(e) => setPhanCaForm({ ...phanCaForm, maCa: e.target.value })}
            className="px-3 py-2.5 border rounded-xl text-sm bg-white disabled:bg-gray-100"
          >
            {danhSachCa.length === 0 ? (
              <option value="">
                {loadingInit ? 'Đang tải ca làm...' : 'Chưa có ca làm việc'}
              </option>
            ) : (
              danhSachCa.map((ca) => (
                <option key={ca.maCa} value={ca.maCa}>
                  {ca.maCa} - {ca.tenCa} ({formatGio(ca.gioBatDau)}–{formatGio(ca.gioKetThuc)})
                </option>
              ))
            )}
          </select>

          <input
            type="date"
            required
            value={phanCaForm.ngayLam}
            onChange={(e) => setPhanCaForm({ ...phanCaForm, ngayLam: e.target.value })}
            className="px-3 py-2.5 border rounded-xl text-sm"
          />

          <button
            type="submit"
            disabled={loadingInit || danhSachNV.length === 0 || danhSachCa.length === 0 || hrBusy === 'phanCa'}
            className="bg-amber-700 hover:bg-amber-800 disabled:bg-gray-300 text-white font-semibold rounded-xl text-sm py-2.5 cursor-pointer"
          >
            {hrBusy === 'phanCa' ? 'Đang xếp ca...' : '+ Xếp ca làm việc'}
          </button>
        </div>
      </form>

      {/* Bảng tính lương tự động */}
      <div className="bg-white p-5 rounded-2xl shadow-sm space-y-4">
        <form onSubmit={handleTinhLuong} className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs text-gray-500 mb-1">Tháng</label>
            <input
              type="number"
              min="1"
              max="12"
              value={luongParams.thang}
              onChange={(e) => setLuongParams({ ...luongParams, thang: e.target.value })}
              className="px-3 py-2 border rounded-xl text-sm w-24"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">Năm</label>
            <input
              type="number"
              value={luongParams.nam}
              onChange={(e) => setLuongParams({ ...luongParams, nam: e.target.value })}
              className="px-3 py-2 border rounded-xl text-sm w-28"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">Đơn giá mặc định / giờ (VND)</label>
            <input
              type="number"
              value={luongParams.donGiaGio}
              onChange={(e) => setLuongParams({ ...luongParams, donGiaGio: e.target.value })}
              className="px-3 py-2 border rounded-xl text-sm w-44"
            />
          </div>
          <button
            type="submit"
            className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-xl text-sm cursor-pointer"
          >
            Tính lương tự động
          </button>
        </form>

        <table className="w-full text-sm text-left">
          <thead className="bg-gray-50 text-xs uppercase text-gray-600">
            <tr>
              <th className="p-3">Mã NV</th>
              <th className="p-3">Họ tên nhân viên</th>
              <th className="p-3 text-right">Số ca</th>
              <th className="p-3 text-right">Tổng giờ làm</th>
              <th className="p-3 text-right">OT &amp; Đêm</th>
              <th className="p-3 text-right">Tip Pool</th>
              <th className="p-3 text-right">Tổng lương nhận</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {bangLuong.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-6 text-center text-gray-400 text-xs">
                  Chọn tháng/năm rồi bấm &ldquo;Tính lương tự động&rdquo; để xem bảng lương
                </td>
              </tr>
            ) : (
              bangLuong.map((nv) => (
                <tr key={nv.maNV}>
                  <td className="p-3 font-mono text-xs">{nv.maNV}</td>
                  <td className="p-3 font-bold">{nv.tenNV}</td>
                  <td className="p-3 text-right">{nv.soCaHoanThanh} ca</td>
                  <td className="p-3 text-right">{Number(nv.tongSoGio ?? 0).toFixed(2)} giờ</td>
                  <td className="p-3 text-right text-indigo-700">{formatVND(nv.tongTienOT || 0)}</td>
                  <td className="p-3 text-right text-amber-700">{formatVND(nv.tongTienTip || 0)}</td>
                  <td className="p-3 text-right font-bold text-emerald-700">
                    {formatVND(nv.tongLuong)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* [Wave 3B — P1-04] Mã QR Chấm Công Động (tự đổi mỗi 30 giây) + Bảng Lịch Phân Ca Tuần (NV × 7 ngày) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-4 bg-white rounded-2xl border border-amber-200 p-5 shadow-sm flex flex-col items-center text-center space-y-3">
          <div className="w-full flex items-center justify-between">
            <h2 className="text-sm font-extrabold text-amber-900">🔐 Mã QR Chấm Công Động (30s)</h2>
            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[11px] font-bold">
              Đổi sau {kioskQr.expiresInSec}s
            </span>
          </div>
          {kioskQr.qrDataUrl ? (
            <img
              src={kioskQr.qrDataUrl}
              alt="Kiosk QR Chấm công động 30 giây"
              className="w-44 h-44 rounded-xl border border-stone-200 p-1 bg-white"
            />
          ) : (
            <div className="w-44 h-44 rounded-xl bg-stone-100 flex items-center justify-center text-xs text-stone-500 p-3 text-center">
              {kioskQr.blockedReason || 'Đang tạo mã QR...'}
            </div>
          )}
          <p className="text-[11px] text-stone-500">
            Chống chụp ảnh gửi nhóm chấm công hộ — tự xoay chữ ký HMAC-SHA256 mỗi 30 giây • Chi nhánh: <b>{kioskQr.branchId}</b>
          </p>
          <button
            type="button"
            onClick={() => void refreshKioskQr()}
            className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold cursor-pointer"
          >
            🔄 Làm mới QR ngay
          </button>
        </div>

        <div className="lg:col-span-8 bg-white rounded-2xl border border-stone-200 p-5 shadow-sm space-y-3 overflow-x-auto">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-extrabold text-stone-900">📅 Bảng Lịch Phân Ca Tuần (Nhân viên × 7 ngày)</h2>
            <button
              type="button"
              onClick={() => void loadWeeklyShifts()}
              className="text-xs font-bold text-amber-700 hover:underline cursor-pointer"
            >
              ↻ Tải lại lịch
            </button>
          </div>
          <table className="w-full text-xs border-collapse min-w-[640px]">
            <thead>
              <tr className="bg-stone-100 text-stone-700">
                <th className="p-2 text-left border border-stone-200">Nhân viên</th>
                {weekDates.map((d) => (
                  <th key={d.iso} className="p-2 text-center border border-stone-200">
                    {d.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {danhSachNV.map((nv) => (
                <tr key={nv.maNV} className="hover:bg-stone-50">
                  <td className="p-2 font-bold text-stone-800 border border-stone-200">{nv.tenNV}</td>
                  {weekDates.map((d) => {
                    const matched = weeklyShifts.filter(
                      (s) =>
                        String(s.maNV || s.manv) === String(nv.maNV) &&
                        String(s.ngayLam || s.ngaylam || '').slice(0, 10) === d.iso
                    )
                    return (
                      <td key={d.iso} className="p-1.5 text-center border border-stone-200 align-top">
                        {matched.length === 0 ? (
                          <span className="text-stone-300">—</span>
                        ) : (
                          <div className="space-y-1">
                            {matched.map((m, idx) => (
                              <span
                                key={m.maPhanCa || m.maphanca || idx}
                                className="block px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-bold text-[10px]"
                              >
                                {m.tenCa || m.tenca || `Ca #${m.maCa || m.maca}`}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* [Wave 4A — P3-01] Tip Pool & Tăng ca OT 150% / 200% / 300% */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="bg-white p-5 rounded-2xl border border-stone-200 space-y-3">
          <div>
            <h3 className="font-extrabold text-sm text-stone-800">🪙 Quỹ Tip Pool &amp; Phân Bổ (Lệch 0đ)</h3>
            <p className="text-xs text-stone-500">
              Tự động chia tiền tip theo giờ công / trọng số vai trò / chia đều cho nhân viên trong ca.
            </p>
          </div>
          <form onSubmit={handleCreateTipPool} className="grid grid-cols-2 gap-2 text-xs">
            <input
              type="date"
              value={tipForm.businessDate}
              onChange={(e) => setTipForm({ ...tipForm, businessDate: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <select
              value={tipForm.source}
              onChange={(e) => setTipForm({ ...tipForm, source: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            >
              <option value="CASH_JAR">Hũ tiền mặt (CASH_JAR)</option>
              <option value="CARD_TIP">Tip quẹt thẻ (CARD_TIP)</option>
              <option value="VIETQR_TIP">Tip VietQR (VIETQR_TIP)</option>
            </select>
            <input
              type="number"
              min="0"
              value={tipForm.totalAmount}
              onChange={(e) => setTipForm({ ...tipForm, totalAmount: e.target.value })}
              placeholder="Tổng tiền tip (VNĐ)"
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <select
              value={tipForm.allocationMethod}
              onChange={(e) => setTipForm({ ...tipForm, allocationMethod: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            >
              <option value="BY_HOURS">Theo giờ công (BY_HOURS)</option>
              <option value="BY_ROLE_WEIGHT">Theo trọng số vai trò</option>
              <option value="EQUAL">Chia đều (EQUAL)</option>
            </select>
            <div className="col-span-2 rounded-xl border border-stone-200 bg-stone-50 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-bold text-stone-700">
                <span>
                  Nhân viên tham gia &amp; giờ công ({tipParticipants.filter((p) => p.included && Number(p.hoursWorked) > 0).length} người)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const allOn = tipParticipants.every((p) => p.included)
                    setTipParticipants((prev) => prev.map((p) => ({ ...p, included: !allOn })))
                  }}
                  className="text-amber-700 hover:underline cursor-pointer"
                >
                  {tipParticipants.every((p) => p.included) ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
                </button>
              </div>
              {tipParticipants.length === 0 ? (
                <p className="text-[11px] text-stone-400">Chưa có nhân viên đang làm việc</p>
              ) : (
                <div className="max-h-32 overflow-y-auto space-y-1">
                  {tipParticipants.map((p) => (
                    <div key={p.maNV} className="flex items-center justify-between gap-2 text-[11px] bg-white px-2 py-1 rounded-lg border border-stone-200">
                      <label className="flex items-center gap-1.5 cursor-pointer flex-1 min-w-0">
                        <input
                          type="checkbox"
                          checked={p.included}
                          onChange={(e) =>
                            setTipParticipants((prev) =>
                              prev.map((row) =>
                                row.maNV === p.maNV ? { ...row, included: e.target.checked } : row
                              )
                            )
                          }
                        />
                        <span className="truncate font-semibold text-stone-800">{p.tenNV}</span>
                      </label>
                      <div className="flex items-center gap-1 shrink-0">
                        <input
                          type="number"
                          min="0"
                          step="0.5"
                          aria-label={`Giờ công ${p.tenNV}`}
                          disabled={!p.included}
                          value={p.hoursWorked}
                          onChange={(e) =>
                            setTipParticipants((prev) =>
                              prev.map((row) =>
                                row.maNV === p.maNV ? { ...row, hoursWorked: e.target.value } : row
                              )
                            )
                          }
                          className="w-14 px-1.5 py-0.5 border border-stone-300 rounded text-right disabled:bg-stone-100"
                        />
                        <span className="text-stone-400">h</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <button
              type="submit"
              disabled={hrBusy === 'tipPool'}
              className="col-span-2 py-2 rounded-xl bg-amber-700 hover:bg-amber-800 disabled:bg-stone-300 text-white font-bold cursor-pointer"
            >
              {hrBusy === 'tipPool' ? 'Đang phân bổ...' : '+ Tạo & Phân Bổ Tip Pool'}
            </button>
          </form>
          <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
            {tipPools.map((tp) => (
              <div key={tp.id} className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 flex justify-between">
                <div>
                  <p className="font-bold text-amber-950">
                    {String(tp.business_date || '').slice(0, 10)} • {tp.source} ({tp.status})
                  </p>
                  <p className="text-[10px] text-amber-700">
                    {tp.allocation_method} • {(tp.distributions || []).length} nhân viên
                  </p>
                </div>
                <span className="font-black text-amber-900">{formatVND(tp.total_amount)}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white p-5 rounded-2xl border border-stone-200 space-y-3">
          <div>
            <h3 className="font-extrabold text-sm text-stone-800">⚡ Tăng Ca OT (150% / 200% / 300%) &amp; Ca Đêm</h3>
            <p className="text-xs text-stone-500">
              Tính tự động theo Bộ luật Lao động VN: Ngày thường 150%, Cuối tuần 200%, Lễ Tết 300% + phụ cấp đêm 30%.
            </p>
          </div>
          <form onSubmit={handleCreateOtLog} className="grid grid-cols-2 gap-2 text-xs">
            <select
              value={otForm.maNV || danhSachNV[0]?.maNV || ''}
              onChange={(e) => setOtForm({ ...otForm, maNV: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            >
              {danhSachNV.map((nv) => (
                <option key={nv.maNV} value={nv.maNV}>
                  {nv.tenNV} ({nv.maNV})
                </option>
              ))}
            </select>
            <select
              value={otForm.dayType}
              onChange={(e) => setOtForm({ ...otForm, dayType: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            >
              <option value="WEEKDAY">Ngày thường (150%)</option>
              <option value="WEEKEND">Cuối tuần (200%)</option>
              <option value="HOLIDAY">Ngày lễ / Tết (300%)</option>
            </select>
            <input
              type="number"
              step="0.5"
              min="0"
              value={otForm.otHours}
              onChange={(e) => setOtForm({ ...otForm, otHours: e.target.value })}
              placeholder="Số giờ OT"
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <input
              type="number"
              step="0.5"
              min="0"
              value={otForm.nightHours}
              onChange={(e) => setOtForm({ ...otForm, nightHours: e.target.value })}
              placeholder="Số giờ ca đêm"
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <input
              type="date"
              value={otForm.workDate}
              onChange={(e) => setOtForm({ ...otForm, workDate: e.target.value })}
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <input
              type="number"
              min="0"
              value={otForm.baseHourlyRate}
              onChange={(e) => setOtForm({ ...otForm, baseHourlyRate: e.target.value })}
              placeholder="Đơn giá giờ (VNĐ)"
              className="px-3 py-2 rounded-xl border border-stone-300"
            />
            <button
              type="submit"
              disabled={hrBusy === 'otLog'}
              className="col-span-2 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:bg-stone-300 text-white font-bold cursor-pointer"
            >
              {hrBusy === 'otLog' ? 'Đang ghi nhận...' : '+ Ghi Nhận Tăng Ca OT'}
            </button>
          </form>
          <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
            {otLogs.map((ot) => (
              <div key={ot.id} className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 flex justify-between">
                <div>
                  <p className="font-bold text-emerald-950">
                    {ot.ma_nv} • {ot.day_type} ({Number(ot.ot_multiplier) * 100}%)
                  </p>
                  <p className="text-[10px] text-emerald-700">
                    OT: {ot.ot_hours}h • Ca đêm: {ot.night_hours}h • {String(ot.work_date || '').slice(0, 10)}
                  </p>
                </div>
                <span className="font-black text-emerald-900">
                  {formatVND(Number(ot.ot_pay || 0) + Number(ot.night_allowance || 0))}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <ConfirmPinModal
        open={Boolean(staffDialog)}
        mode={staffDialog?.kind === 'lock' ? 'confirm' : 'pin'}
        showKeypad={staffDialog?.kind === 'setPin'}
        danger={staffDialog?.kind === 'lock'}
        title={
          staffDialog?.kind === 'lock'
            ? `Khóa tài khoản "${staffDialog.nv.tenNV}"`
            : staffDialog?.kind === 'resetPassword'
            ? `Đặt lại mật khẩu cho ${staffDialog.nv.tenNV}`
            : staffDialog
            ? `Đặt mã PIN (4–6 số) cho ${staffDialog.nv.tenNV}`
            : ''
        }
        message={
          staffDialog?.kind === 'lock'
            ? `Khóa ngay tài khoản "${staffDialog.nv.tenNV}"? Nhân viên này sẽ bị đăng xuất & ngắt Socket.IO lập tức.`
            : staffDialog?.kind === 'resetPassword'
            ? 'Nhập mật khẩu mới (tối thiểu 6 ký tự):'
            : 'Nhập mã PIN gồm 4–6 chữ số (được che ••••):'
        }
        minLength={staffDialog?.kind === 'resetPassword' ? 6 : staffDialog?.kind === 'setPin' ? 4 : 0}
        confirmText={staffDialog?.kind === 'lock' ? 'Khóa ngay' : 'Lưu thay đổi'}
        onConfirm={handleConfirmStaffDialog}
        onCancel={() => setStaffDialog(null)}
      />
    </div>
  )
}