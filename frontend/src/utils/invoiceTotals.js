const lam2 = (x) => Math.round(Number(x || 0) * 100) / 100

export function calcCartLineTotal(item) {
  const tpPerCup = (item?.toppings || []).reduce(
    (s, t) => s + Number(t?.donGia || 0) * Number(t?.soLuongMoiLy ?? t?.soLuong ?? 1),
    0
  )
  const base = Number(item?.donGiaTuyChinh ?? item?.donGia ?? 0)
  const modPerCup = Number(item?.giaModifiers || 0)
  return lam2((base + modPerCup + tpPerCup) * Math.max(1, Number(item?.soLuong || 1)))
}

/**
 * Phản chiếu chính xác `tinhTongKeToanHoaDon` của backend (orderHelpers / fohEngineService).
 */
export function tinhTongKeToanFrontend({
  tamTinhMon = 0,
  tienGiamKM = 0,
  tienGiamDiem = 0,
  loaiDonHang = 'TAI_QUAN',
  phiPhucVuPhanTram = 0,
  phiDongGoi = 0,
  cachTinhThue = 'INCLUDED',
  thueVATPhanTram = 0,
  buocLamTron = 0,
} = {}) {
  const tamTinh = lam2(Math.max(0, Number(tamTinhMon || 0)))
  const tongGiamGia = lam2(Math.max(0, Number(tienGiamKM || 0)) + Math.max(0, Number(tienGiamDiem || 0)))
  const sauGiamGia = lam2(Math.max(0, tamTinh - tongGiamGia))

  const pvcPct = String(loaiDonHang || 'TAI_QUAN').toUpperCase() === 'TAI_QUAN'
    ? Math.max(0, Number(phiPhucVuPhanTram || 0))
    : 0
  const tienPhiPhucVu = Math.round((sauGiamGia * pvcPct) / 100)
  const phiDongGoiClean = Math.max(0, Number(phiDongGoi || 0))

  const coSoTinhThue = lam2(sauGiamGia + tienPhiPhucVu + phiDongGoiClean)
  const vatPct = Math.max(0, Number(thueVATPhanTram || 0))
  const mode = String(cachTinhThue || 'INCLUDED').toUpperCase()

  let tienThueVAT = 0
  let tongTruocLamTron = coSoTinhThue
  if (mode === 'EXCLUDED' && vatPct > 0) {
    tienThueVAT = Math.round((coSoTinhThue * vatPct) / 100)
    tongTruocLamTron = lam2(coSoTinhThue + tienThueVAT)
  } else if (mode === 'INCLUDED' && vatPct > 0) {
    tienThueVAT = Math.round((coSoTinhThue * vatPct) / (100 + vatPct))
    tongTruocLamTron = coSoTinhThue
  }

  let tienLamTron = 0
  let tongPhaiTra = tongTruocLamTron
  const step = Number(buocLamTron || 0)
  if (step > 0 && tongTruocLamTron > 0) {
    const rounded = Math.round(tongTruocLamTron / step) * step
    tienLamTron = lam2(rounded - tongTruocLamTron)
    tongPhaiTra = lam2(rounded)
  }

  return {
    tamTinhMon: tamTinh,
    tongGiamGia,
    sauGiamGia,
    phiPhucVuPhanTram: pvcPct,
    tienPhiPhucVu,
    phiDongGoi: phiDongGoiClean,
    coSoTinhThue,
    cachTinhThue: mode,
    thueVATPhanTram: vatPct,
    tienThueVAT,
    tienLamTron,
    tongPhaiTra,
  }
}

/**
 * Tổng hợp chuẩn nhất cho cả Cart & CFD từ `activeInvoice` (nếu có) hoặc `cart` + `feeConfig`.
 */
export function computeFrontendInvoiceTotals({
  activeInvoice = null,
  cart = [],
  orderType = 'MANG_DI',
  selectedTable = null,
  promoPreview = null,
  feeConfig = {},
} = {}) {
  if (activeInvoice) {
    const daThanhToan = Number(activeInvoice.daThanhToan || 0)
    const tamTinhMon = Number(activeInvoice.tongTamTinh || 0)
    const invGiamGia = Number(activeInvoice.tongGiamGia || 0)
    const hasUnappliedPromoPreview =
      invGiamGia === 0 && promoPreview && Number(promoPreview.tongGiamGia || 0) > 0

    const loaiDon = String(activeInvoice.loaiDonHang || (selectedTable ? 'TAI_QUAN' : orderType || 'MANG_DI')).toUpperCase()
    const pvcPct = Number(activeInvoice.phiPhucVuPhanTram ?? feeConfig?.phiPhucVuPhanTram ?? 0)
    const phiDongGoi = Number(activeInvoice.phiDongGoi ?? 0)
    const cachTinhThue = String(activeInvoice.cachTinhThue || feeConfig?.cachTinhThue || 'INCLUDED').toUpperCase()
    const vatPct = Number(activeInvoice.thueVATPhanTram ?? feeConfig?.thueVATPhanTram ?? 0)

    if (hasUnappliedPromoPreview) {
      const kt = tinhTongKeToanFrontend({
        tamTinhMon,
        tienGiamKM: Number(promoPreview.tienGiamKM ?? promoPreview.tongGiamGia ?? 0),
        tienGiamDiem: Number(promoPreview.tienGiamDiem || 0),
        loaiDonHang: loaiDon,
        phiPhucVuPhanTram: pvcPct,
        phiDongGoi,
        cachTinhThue,
        thueVATPhanTram: vatPct,
      })
      const conLaiCanThu = activeInvoice.trangThaiTT === 1 || activeInvoice.trangThaiTT === 3
        ? 0
        : Math.max(0, lam2(kt.tongPhaiTra - daThanhToan))
      return {
        ...kt,
        daThanhToan,
        conLaiCanThu,
      }
    }

    const tienPhiPhucVu =
      activeInvoice.tienPhiPhucVu !== undefined
        ? Number(activeInvoice.tienPhiPhucVu || 0)
        : Math.round((Math.max(0, tamTinhMon - invGiamGia) * (loaiDon === 'TAI_QUAN' ? pvcPct : 0)) / 100)
    const sauGiamGia = Number(activeInvoice.tongSauGiam ?? Math.max(0, tamTinhMon - invGiamGia))
    const coSoTinhThue = lam2(sauGiamGia + tienPhiPhucVu + phiDongGoi)
    const tienThueVAT =
      activeInvoice.tienThueVAT !== undefined
        ? Number(activeInvoice.tienThueVAT || 0)
        : cachTinhThue === 'EXCLUDED' && vatPct > 0
          ? Math.round((coSoTinhThue * vatPct) / 100)
          : cachTinhThue === 'INCLUDED' && vatPct > 0
            ? Math.round((coSoTinhThue * vatPct) / (100 + vatPct))
            : 0
    const tienLamTron = Number(activeInvoice.tienLamTron || 0)
    const tongPhaiTra =
      activeInvoice.tongPhaiTra !== undefined
        ? Number(activeInvoice.tongPhaiTra)
        : lam2(coSoTinhThue + (cachTinhThue === 'EXCLUDED' ? tienThueVAT : 0) + tienLamTron)
    const conLaiCanThu =
      activeInvoice.conLaiCanThu !== undefined
        ? Number(activeInvoice.conLaiCanThu)
        : Math.max(0, lam2(tongPhaiTra - daThanhToan))

    return {
      tamTinhMon,
      tongGiamGia: invGiamGia,
      sauGiamGia,
      phiPhucVuPhanTram: loaiDon === 'TAI_QUAN' ? pvcPct : 0,
      tienPhiPhucVu,
      phiDongGoi,
      coSoTinhThue,
      cachTinhThue,
      thueVATPhanTram: vatPct,
      tienThueVAT,
      tienLamTron,
      tongPhaiTra,
      daThanhToan,
      conLaiCanThu,
    }
  }

  // Giỏ hàng chưa gửi xuống server
  const loaiDon = String(selectedTable ? 'TAI_QUAN' : orderType || 'MANG_DI').toUpperCase()
  const tamTinhMon = lam2((Array.isArray(cart) ? cart : []).reduce((s, item) => s + calcCartLineTotal(item), 0))
  const isAllTakeawayChannel = loaiDon !== 'TAI_QUAN'
  const takeawayCups = (Array.isArray(cart) ? cart : []).reduce(
    (s, item) => s + ((isAllTakeawayChannel || item?.isTakeaway) ? Math.max(1, Number(item?.soLuong || 1)) : 0),
    0
  )
  const phiDongGoi =
    feeConfig?.phiDongGoi !== undefined && feeConfig?.phiDongGoi !== null
      ? Math.max(0, Number(feeConfig.phiDongGoi))
      : Math.max(0, Number(feeConfig?.phiDongGoiMoiLy || 0)) * takeawayCups

  const kt = tinhTongKeToanFrontend({
    tamTinhMon,
    tienGiamKM: Number(promoPreview?.tienGiamKM ?? promoPreview?.tongGiamGia ?? 0),
    tienGiamDiem: Number(promoPreview?.tienGiamDiem || 0),
    loaiDonHang: loaiDon,
    phiPhucVuPhanTram: Number(feeConfig?.phiPhucVuPhanTram || 0),
    phiDongGoi,
    cachTinhThue: feeConfig?.cachTinhThue || 'INCLUDED',
    thueVATPhanTram: Number(feeConfig?.thueVATPhanTram || 0),
    buocLamTron: Number(feeConfig?.buocLamTron || 0),
  })

  return {
    ...kt,
    daThanhToan: 0,
    conLaiCanThu: kt.tongPhaiTra,
  }
}
