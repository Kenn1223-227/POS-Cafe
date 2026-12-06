import axiosClient from '../api/axiosClient'

export const nhanSuService = {
  // --- Dành cho Nhân viên / Thu ngân ---
  phanCaCuaToi: async (ngayLam) => {
    try {
      const d = await axiosClient.get('/nhansu/phancacuatoi', { params: { ngayLam }, silent: true })
      const list = Array.isArray(d?.danhSachPhanCa)
        ? d.danhSachPhanCa
        : Array.isArray(d)
        ? d
        : []
      return list.filter((r) => r && typeof r === 'object').map((r) => ({
        maPhanCa: r.maphanca ?? r.maPhanCa,
        maCa: r.maca ?? r.maCa,
        tenCa: r.tenca ?? r.tenCa,
        gioBatDau: r.giobatdau ?? r.gioBatDau,
        gioKetThuc: r.gioketthuc ?? r.gioKetThuc,
        ngayLam: r.ngaylam ?? r.ngayLam,
        trangThai: r.trangthai ?? r.trangThai,
      }))
    } catch (e) { if (e.response?.status === 404) return []; throw e }
  },

  checkIn: (maPhanCa, meta = {}) =>
    axiosClient.post('/nhansu/chamcong', { maPhanCa, ...meta }),

  checkOut: (maPhanCa, meta = {}) =>
    axiosClient.put('/nhansu/chamcong', { maPhanCa, ...meta }),

  // --- Dành cho Quản lý (Admin) ---
  getNhanVien: () => axiosClient.get('/nhansu/nhanvien'),

  taoNhanVien: (body) => axiosClient.post('/nhansu/nhanvien', body),

  doiTrangThaiNV: (maNV, trangThaiLamViec) =>
    axiosClient.put(`/nhansu/nhanvien/${encodeURIComponent(maNV)}/trangthai`, { trangThaiLamViec }),

  datLaiMatKhauNV: (maNV, matKhauMoi) =>
    axiosClient.put(`/nhansu/nhanvien/${encodeURIComponent(maNV)}/matkhau`, { matKhauMoi }),

  datPinNV: (maNV, pin) =>
    axiosClient.put(`/nhansu/nhanvien/${encodeURIComponent(maNV)}/pin`, { pin }),

  capNhatQuyenNV: (maNV, body) =>
    axiosClient.put(`/nhansu/nhanvien/${encodeURIComponent(maNV)}/quyen`, body),

  getCaLamViec: () => axiosClient.get('/nhansu/ca'),

  getPhanCa: (tuNgay, denNgay) =>
    axiosClient.get('/nhansu/phanca', { params: { tuNgay, denNgay } }),

  phanCa: (body) => axiosClient.post('/nhansu/phanca', body),

  tinhLuong: async (params) => {
    const res = await axiosClient.get('/nhansu/tinhluong', { params })
    const safeRes = res && typeof res === 'object' ? res : {}
    const list = Array.isArray(safeRes.bangLuong)
      ? safeRes.bangLuong
      : Array.isArray(safeRes.danhSachLuong)
      ? safeRes.danhSachLuong
      : Array.isArray(res)
      ? res
      : []
    return {
      ...safeRes,
      bangLuong: list.filter((r) => r && typeof r === 'object').map((r) => ({
        maNV: r.manv ?? r.maNV,
        tenNV: r.tennv ?? r.tenNV,
        soCaHoanThanh: Number(r.socahoanthanh ?? r.soCaHoanThanh ?? 0),
        tongSoGio: Number(r.tongsogio ?? r.tongSoGio ?? 0),
        tongLuong: Number(r.tongluong ?? r.tongLuong ?? 0),
      })),
    }
  },
}