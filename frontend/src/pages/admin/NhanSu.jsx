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
      <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
        Quản lý Nhân sự, Tài khoản, Phân ca &amp; Tính lương
      </h1>

      {/* Đường dẫn đăng nhập riêng cho nhân viên quán (Phân hệ 9: tách định danh theo Tenant) */}
      <div className="bg-surface-2 border border-border-subtle rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="space-y-0.5">
          <p className="font-extrabold text-ink-primary">
            Đường dẫn đăng nhập riêng của quán (dành cho Thu ngân / Barista / Phục vụ)
          </p>
          <p className="text-ink-secondary">
            Mã quán: <code className="font-mono-num font-bold bg-surface-1 text-ink-primary px-1.5 py-0.5 rounded border border-border-subtle">{user?.maTienTo || 'DEF'}</code> •{' '}
            Link: <code className="font-mono font-bold text-accent">{shopLoginUrl}</code>
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(shopLoginUrl)
            toast.success('Đã sao chép đường dẫn đăng nhập cho nhân viên!')
          }}
          className="min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer shrink-0"
        >
          Sao chép link đăng nhập quán
        </button>
      </div>

      {/* Quản lý tài khoản nhân sự + Khóa tức thì thu hồi JWT/Socket */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <h3 className="font-display font-bold text-lg text-ink-primary">Danh sách &amp; Tạo Tài khoản Nhân viên</h3>
        <form onSubmit={handleTaoNV} className="grid grid-cols-1 md:grid-cols-6 gap-2.5 text-xs">
          <input
            type="text"
            required
            placeholder="Họ tên nhân viên"
            value={newStaff.tenNV}
            onChange={(e) => setNewStaff({ ...newStaff, tenNV: e.target.value })}
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
          />
          <input
            type="text"
            required
            placeholder="Tên đăng nhập"
            value={newStaff.tenDangNhap}
            onChange={(e) => setNewStaff({ ...newStaff, tenDangNhap: e.target.value.toLowerCase() })}
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono outline-none focus:border-accent"
          />
          <input
            type="password"
            required
            minLength={6}
            placeholder="Mật khẩu (>=6 ký tự)"
            value={newStaff.matKhau}
            onChange={(e) => setNewStaff({ ...newStaff, matKhau: e.target.value })}
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
          />
          <select
            value={newStaff.vaiTro}
            onChange={(e) => setNewStaff({ ...newStaff, vaiTro: Number(e.target.value) })}
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl outline-none focus:border-accent"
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
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl font-mono-num outline-none focus:border-accent"
          />
          <button
            type="submit"
            disabled={creatingNV}
            className="btn btn-primary text-xs font-bold"
          >
            {creatingNV ? 'Đang tạo...' : '+ Thêm nhân viên'}
          </button>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-surface-3 text-ink-secondary uppercase">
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
            <tbody className="divide-y divide-border-subtle">
              {tatCaNV.map((nv) => (
                <tr key={nv.maNV} className="hover:bg-surface-3/60">
                  <td className="p-2.5 font-mono-num text-[11px] text-ink-secondary">{nv.maNV}</td>
                  <td className="p-2.5 font-bold text-ink-primary">{nv.tenNV}</td>
                  <td className="p-2.5 font-mono text-ink-secondary">{nv.tenDangNhap || '—'}</td>
                  <td className="p-2.5">
                    <span className="font-semibold text-ink-primary">{ROLE_LABEL[nv.vaiTro] || nv.vaiTro}</span>
                    {nv.laCaTruong && Number(nv.vaiTro) !== 1 && (
                      <span
                        className="ml-1.5 px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-accent-soft text-accent-soft-text border border-accent/30"
                        title="Ca trưởng: Được duyệt PIN hủy món, hoàn tiền, chi lặt vặt & kiểm kê kho nhưng KHÔNG xem được lãi gộp / bảng lương"
                      >
                        Ca trưởng
                      </span>
                    )}
                  </td>
                  <td className="p-2.5 text-right font-mono-num text-ink-primary">{formatVND(nv.mucLuongTheoGio)}</td>
                  <td className="p-2.5">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${
                        nv.trangThaiLamViec === false
                          ? 'bg-status-danger-bg text-status-danger'
                          : 'bg-status-success-bg text-status-success'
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
                        className={`min-h-[44px] px-3 py-2 rounded-xl font-bold cursor-pointer border ${
                          nv.laCaTruong
                            ? 'bg-accent text-accent-text border-accent'
                            : 'bg-surface-1 hover:bg-surface-3 text-ink-primary border-border-strong'
                        }`}
                        title="Cấp/Gỡ quyền Ca trưởng (Duyệt PIN hủy món, hoàn tiền, chi quỹ >50k & kiểm kê mà không lộ báo cáo tài chính/lương)"
                      >
                        {nv.laCaTruong ? 'Gỡ Ca trưởng' : 'Phong Ca trưởng'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSetManagerPin(nv)}
                      className="min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer"
                      title="Đặt mã PIN 4–6 số để đổi nhân viên nhanh trên POS (Quản lý / Ca trưởng kiêm duyệt hủy món O(1))"
                    >
                      {nv.daDatPin ? 'Đổi PIN' : 'Đặt PIN'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResetPassword(nv)}
                      className="min-h-[44px] px-3 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary font-bold cursor-pointer"
                    >
                      Đổi MK
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleStaff(nv)}
                      className={`min-h-[44px] px-3 py-2 rounded-xl font-bold cursor-pointer border ${
                        nv.trangThaiLamViec === false
                          ? 'bg-status-success-bg hover:bg-surface-3 text-status-success border-status-success/40'
                          : 'bg-status-danger-bg hover:bg-surface-3 text-status-danger border-status-danger/40'
                      }`}
                    >
                      {nv.trangThaiLamViec === false ? 'Mở khóa' : 'Khóa ngay'}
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
      <form onSubmit={handlePhanCa} className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <h3 className="font-display font-bold text-lg text-ink-primary">Xếp lịch Phân ca Nhân viên</h3>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          {/* BƯỚC 3A: Select động cho Nhân viên thay vì <input> gõ tay */}
          <select
            required
            disabled={loadingInit || danhSachNV.length === 0}
            value={phanCaForm.maNV}
            onChange={(e) => setPhanCaForm({ ...phanCaForm, maNV: e.target.value })}
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm disabled:bg-surface-3"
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
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm disabled:bg-surface-3"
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
            className="px-3 py-2.5 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm font-mono-num"
          />

          <button
            type="submit"
            disabled={loadingInit || danhSachNV.length === 0 || danhSachCa.length === 0 || hrBusy === 'phanCa'}
            className="btn btn-primary text-sm font-semibold"
          >
            {hrBusy === 'phanCa' ? 'Đang xếp ca...' : '+ Xếp ca làm việc'}
          </button>
        </div>
      </form>

      {/* Bảng tính lương tự động */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-4">
        <form onSubmit={handleTinhLuong} className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs text-ink-secondary mb-1">Tháng</label>
            <input
              type="number"
              min="1"
              max="12"
              value={luongParams.thang}
              onChange={(e) => setLuongParams({ ...luongParams, thang: e.target.value })}
              className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm w-24 font-mono-num"
            />
          </div>
          <div>
            <label className="block text-xs text-ink-secondary mb-1">Năm</label>
            <input
              type="number"
              value={luongParams.nam}
              onChange={(e) => setLuongParams({ ...luongParams, nam: e.target.value })}
              className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm w-28 font-mono-num"
            />
          </div>
          <div>
            <label className="block text-xs text-ink-secondary mb-1">Đơn giá mặc định / giờ (VND)</label>
            <input
              type="number"
              value={luongParams.donGiaGio}
              onChange={(e) => setLuongParams({ ...luongParams, donGiaGio: e.target.value })}
              className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-sm w-44 font-mono-num"
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary px-5 text-sm font-semibold"
          >
            Tính lương tự động
          </button>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-surface-3 text-xs uppercase text-ink-secondary">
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
            <tbody className="divide-y divide-border-subtle">
              {bangLuong.length === 0 ? (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-ink-muted text-xs">
                    Chọn tháng/năm rồi bấm &ldquo;Tính lương tự động&rdquo; để xem bảng lương
                  </td>
                </tr>
              ) : (
                bangLuong.map((nv) => (
                  <tr key={nv.maNV} className="hover:bg-surface-3/60">
                    <td className="p-3 font-mono-num text-xs text-ink-secondary">{nv.maNV}</td>
                    <td className="p-3 font-bold text-ink-primary">{nv.tenNV}</td>
                    <td className="p-3 text-right font-mono-num text-ink-primary">{nv.soCaHoanThanh} ca</td>
                    <td className="p-3 text-right font-mono-num text-ink-primary">{Number(nv.tongSoGio ?? 0).toFixed(2)} giờ</td>
                    <td className="p-3 text-right font-mono-num text-accent">{formatVND(nv.tongTienOT || 0)}</td>
                    <td className="p-3 text-right font-mono-num text-status-warning">{formatVND(nv.tongTienTip || 0)}</td>
                    <td className="p-3 text-right font-bold font-mono-num text-status-success">
                      {formatVND(nv.tongLuong)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* [Wave 3B — P1-04] Mã QR Chấm Công Động (tự đổi mỗi 30 giây) + Bảng Lịch Phân Ca Tuần (NV × 7 ngày) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-4 bg-surface-2 rounded-2xl border border-border-subtle p-5 flex flex-col items-center text-center space-y-3">
          <div className="w-full flex items-center justify-between">
            <h2 className="font-display text-base font-bold text-ink-primary">Mã QR Chấm Công Động (30s)</h2>
            <span className="px-2 py-0.5 rounded-full bg-accent-soft text-accent-soft-text text-[11px] font-bold font-mono-num">
              Đổi sau {kioskQr.expiresInSec}s
            </span>
          </div>
          {kioskQr.qrDataUrl ? (
            <img
              src={kioskQr.qrDataUrl}
              alt="Kiosk QR Chấm công động 30 giây"
              className="w-44 h-44 rounded-xl border border-border-subtle p-1 bg-surface-1"
            />
          ) : (
            <div className="w-44 h-44 rounded-xl bg-surface-1 border border-border-subtle flex items-center justify-center text-xs text-ink-muted p-3 text-center">
              {kioskQr.blockedReason || 'Đang tạo mã QR...'}
            </div>
          )}
          <p className="text-[11px] text-ink-secondary">
            Chống chụp ảnh gửi nhóm chấm công hộ — tự xoay chữ ký HMAC-SHA256 mỗi 30 giây • Chi nhánh: <b className="font-mono-num text-ink-primary">{kioskQr.branchId}</b>
          </p>
          <button
            type="button"
            onClick={() => void refreshKioskQr()}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary text-xs font-bold cursor-pointer"
          >
            Làm mới QR ngay
          </button>
        </div>

        <div className="lg:col-span-8 bg-surface-2 rounded-2xl border border-border-subtle p-5 space-y-3 overflow-x-auto">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-bold text-ink-primary">Bảng Lịch Phân Ca Tuần (Nhân viên × 7 ngày)</h2>
            <button
              type="button"
              onClick={() => void loadWeeklyShifts()}
              className="min-h-[44px] px-3 text-xs font-bold text-accent hover:underline cursor-pointer"
            >
              Tải lại lịch
            </button>
          </div>
          <table className="w-full text-xs border-collapse min-w-[640px]">
            <thead>
              <tr className="bg-surface-3 text-ink-secondary">
                <th className="p-2 text-left border border-border-subtle">Nhân viên</th>
                {weekDates.map((d) => (
                  <th key={d.iso} className="p-2 text-center border border-border-subtle font-mono-num">
                    {d.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {danhSachNV.map((nv) => (
                <tr key={nv.maNV} className="hover:bg-surface-3/60">
                  <td className="p-2 font-bold text-ink-primary border border-border-subtle">{nv.tenNV}</td>
                  {weekDates.map((d) => {
                    const matched = weeklyShifts.filter(
                      (s) =>
                        String(s.maNV || s.manv) === String(nv.maNV) &&
                        String(s.ngayLam || s.ngaylam || '').slice(0, 10) === d.iso
                    )
                    return (
                      <td key={d.iso} className="p-1.5 text-center border border-border-subtle align-top">
                        {matched.length === 0 ? (
                          <span className="text-ink-muted">—</span>
                        ) : (
                          <div className="space-y-1">
                            {matched.map((m, idx) => (
                              <span
                                key={m.maPhanCa || m.maphanca || idx}
                                className="block px-1.5 py-0.5 rounded bg-accent-soft text-accent-soft-text font-bold text-[10px]"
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
        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
          <div>
            <h3 className="font-display font-bold text-base text-ink-primary">Quỹ Tip Pool &amp; Phân Bổ (Lệch 0đ)</h3>
            <p className="text-xs text-ink-secondary">
              Tự động chia tiền tip theo giờ công / trọng số vai trò / chia đều cho nhân viên trong ca.
            </p>
          </div>
          <form onSubmit={handleCreateTipPool} className="grid grid-cols-2 gap-2 text-xs">
            <input
              type="date"
              value={tipForm.businessDate}
              onChange={(e) => setTipForm({ ...tipForm, businessDate: e.target.value })}
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <select
              value={tipForm.source}
              onChange={(e) => setTipForm({ ...tipForm, source: e.target.value })}
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary"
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
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <select
              value={tipForm.allocationMethod}
              onChange={(e) => setTipForm({ ...tipForm, allocationMethod: e.target.value })}
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary"
            >
              <option value="BY_HOURS">Theo giờ công (BY_HOURS)</option>
              <option value="BY_ROLE_WEIGHT">Theo trọng số vai trò</option>
              <option value="EQUAL">Chia đều (EQUAL)</option>
            </select>
            <div className="col-span-2 rounded-xl border border-border-subtle bg-surface-1 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px] font-bold text-ink-primary">
                <span>
                  Nhân viên tham gia &amp; giờ công (<span className="font-mono-num">{tipParticipants.filter((p) => p.included && Number(p.hoursWorked) > 0).length}</span> người)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const allOn = tipParticipants.every((p) => p.included)
                    setTipParticipants((prev) => prev.map((p) => ({ ...p, included: !allOn })))
                  }}
                  className="text-accent hover:underline cursor-pointer"
                >
                  {tipParticipants.every((p) => p.included) ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
                </button>
              </div>
              {tipParticipants.length === 0 ? (
                <p className="text-[11px] text-ink-muted">Chưa có nhân viên đang làm việc</p>
              ) : (
                <div className="max-h-32 overflow-y-auto space-y-1">
                  {tipParticipants.map((p) => (
                    <div key={p.maNV} className="flex items-center justify-between gap-2 text-[11px] bg-surface-2 px-2 py-1 rounded-lg border border-border-subtle">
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
                          className="accent-accent"
                        />
                        <span className="truncate font-semibold text-ink-primary">{p.tenNV}</span>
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
                          className="w-14 px-1.5 py-0.5 bg-surface-1 border border-border-strong text-ink-primary rounded text-right font-mono-num disabled:bg-surface-3"
                        />
                        <span className="text-ink-muted">h</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <button
              type="submit"
              disabled={hrBusy === 'tipPool'}
              className="btn btn-primary col-span-2 text-xs font-bold"
            >
              {hrBusy === 'tipPool' ? 'Đang phân bổ...' : '+ Tạo & Phân Bổ Tip Pool'}
            </button>
          </form>
          <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
            {tipPools.map((tp) => (
              <div key={tp.id} className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle flex justify-between">
                <div>
                  <p className="font-bold text-ink-primary font-mono-num">
                    {String(tp.business_date || '').slice(0, 10)} • {tp.source} ({tp.status})
                  </p>
                  <p className="text-[10px] text-ink-secondary">
                    {tp.allocation_method} • <span className="font-mono-num">{(tp.distributions || []).length}</span> nhân viên
                  </p>
                </div>
                <span className="font-black text-accent font-mono-num">{formatVND(tp.total_amount)}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
          <div>
            <h3 className="font-display font-bold text-base text-ink-primary">Tăng Ca OT (150% / 200% / 300%) &amp; Ca Đêm</h3>
            <p className="text-xs text-ink-secondary">
              Tính tự động theo Bộ luật Lao động VN: Ngày thường 150%, Cuối tuần 200%, Lễ Tết 300% + phụ cấp đêm 30%.
            </p>
          </div>
          <form onSubmit={handleCreateOtLog} className="grid grid-cols-2 gap-2 text-xs">
            <select
              value={otForm.maNV || danhSachNV[0]?.maNV || ''}
              onChange={(e) => setOtForm({ ...otForm, maNV: e.target.value })}
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary"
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
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary"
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
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <input
              type="number"
              step="0.5"
              min="0"
              value={otForm.nightHours}
              onChange={(e) => setOtForm({ ...otForm, nightHours: e.target.value })}
              placeholder="Số giờ ca đêm"
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <input
              type="date"
              value={otForm.workDate}
              onChange={(e) => setOtForm({ ...otForm, workDate: e.target.value })}
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <input
              type="number"
              min="0"
              value={otForm.baseHourlyRate}
              onChange={(e) => setOtForm({ ...otForm, baseHourlyRate: e.target.value })}
              placeholder="Đơn giá giờ (VNĐ)"
              className="px-3 py-2 rounded-xl bg-surface-1 border border-border-strong text-ink-primary font-mono-num"
            />
            <button
              type="submit"
              disabled={hrBusy === 'otLog'}
              className="btn btn-primary col-span-2 text-xs font-bold"
            >
              {hrBusy === 'otLog' ? 'Đang ghi nhận...' : '+ Ghi Nhận Tăng Ca OT'}
            </button>
          </form>
          <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
            {otLogs.map((ot) => (
              <div key={ot.id} className="p-2.5 rounded-xl bg-surface-1 border border-border-subtle flex justify-between">
                <div>
                  <p className="font-bold text-ink-primary">
                    {ot.ma_nv} • {ot.day_type} (<span className="font-mono-num">{Number(ot.ot_multiplier) * 100}%</span>)
                  </p>
                  <p className="text-[10px] text-ink-secondary font-mono-num">
                    OT: {ot.ot_hours}h • Ca đêm: {ot.night_hours}h • {String(ot.work_date || '').slice(0, 10)}
                  </p>
                </div>
                <span className="font-black text-status-success font-mono-num">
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