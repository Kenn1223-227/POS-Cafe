import { useState, useEffect, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { baoCaoService } from '../../services/baoCaoService'
import { useAuthStore } from '../../store/authStore'
import FeatureLockedCard from '../../components/FeatureLockedCard'
import HourlySalesLaborChart from '../../components/HourlySalesLaborChart'
import { hasFeatureFlag } from '../../utils/featureFlags'
import { formatVND, formatDate, getTodayISO } from '../../utils/format'

const PTTT_LABEL = {
  TIEN_MAT: '💵 Tiền mặt',
  CHUYEN_KHOAN: '📱 Chuyển khoản / VietQR',
  THE: '💳 Quẹt thẻ',
  VOUCHER: '🎟️ Voucher / Điểm',
}

const EMPTY_REPORT = {
  tongSoDon: 0,
  tongDoanhThu: 0,
  tongGiaVon: 0,
  loiNhuanGop: 0,
  tySuatLoiNhuan: 0,
  tongChiPhiNhapKho: 0,
  loiNhuanTamTinh: 0,
  bieuDoDoanhThu: [],
  doanhThuTheoPhuongThuc: [],
  topMonBanChay: [],
}

export default function Dashboard() {
  const { user } = useAuthStore()
  const allowBomBcg = hasFeatureFlag(user, 'inventory_bom')
  const [tuNgay, setTuNgay] = useState(() => getTodayISO().slice(0, 8) + '01')
  const [denNgay, setDenNgay] = useState(() => getTodayISO())
  const [loading, setLoading] = useState(false)
  const [report, setReport] = useState(EMPTY_REPORT)
  const [bcg, setBcg] = useState({ summary: null, items: [] })
  const fetchSeqRef = useRef(0)

  const fetchReport = useCallback(async () => {
    const reqId = ++fetchSeqRef.current
    setLoading(true)
    try {
      const [res, bcgRes] = await Promise.all([
        baoCaoService.dashboard({ tuNgay, denNgay }),
        allowBomBcg
          ? baoCaoService.menuEngineering({ tuNgay, denNgay }).catch(() => ({ summary: null, items: [] }))
          : Promise.resolve({ summary: null, items: [] }),
      ])
      if (reqId !== fetchSeqRef.current) return
      const safeRes = res && typeof res === 'object' ? res : {}
      setReport({
        ...EMPTY_REPORT,
        ...safeRes,
        tongSoDon: Number(safeRes.tongSoDon || 0),
        tongDoanhThu: Number(safeRes.tongDoanhThu || 0),
        tongGiaVon: Number(safeRes.tongGiaVon || 0),
        loiNhuanGop: Number(safeRes.loiNhuanGop || 0),
        tySuatLoiNhuan: Number(safeRes.tySuatLoiNhuan || 0),
        tongChiPhiNhapKho: Number(safeRes.tongChiPhiNhapKho || 0),
        loiNhuanTamTinh: Number(safeRes.loiNhuanTamTinh || 0),
        bieuDoDoanhThu: Array.isArray(safeRes.bieuDoDoanhThu) ? safeRes.bieuDoDoanhThu : [],
        doanhThuTheoPhuongThuc: Array.isArray(safeRes.doanhThuTheoPhuongThuc) ? safeRes.doanhThuTheoPhuongThuc : [],
        topMonBanChay: Array.isArray(safeRes.topMonBanChay) ? safeRes.topMonBanChay : [],
      })
      const safeBcg = bcgRes && typeof bcgRes === 'object' ? bcgRes : {}
      setBcg({
        summary: safeBcg.summary || null,
        items: Array.isArray(safeBcg.items) ? safeBcg.items : [],
      })
    } catch {
      // Interceptor đã báo lỗi
    } finally {
      if (reqId === fetchSeqRef.current) setLoading(false)
    }
  }, [tuNgay, denNgay, allowBomBcg])

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchReport()
    }, 0)
    return () => clearTimeout(t)
  }, [fetchReport])

  const bieuDoDoanhThu = Array.isArray(report?.bieuDoDoanhThu) ? report.bieuDoDoanhThu : []
  const doanhThuTheoPhuongThuc = Array.isArray(report?.doanhThuTheoPhuongThuc) ? report.doanhThuTheoPhuongThuc : []
  const topMonBanChay = Array.isArray(report?.topMonBanChay) ? report.topMonBanChay : []
  const maxRevenue = Math.max(...bieuDoDoanhThu.map((d) => Number(d?.doanhThu || 0)), 1)

  return (
    <div className="space-y-6">
      {/* Bộ lọc ngày */}
      <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-ink-primary tracking-tight">
            Báo Cáo Kinh Doanh &amp; Giá Vốn (COGS)
          </h1>
          <p className="text-xs text-ink-secondary mt-0.5">
            Chuẩn múi giờ Việt Nam (UTC+7) • Tính Lợi nhuận gộp theo giá vốn định lượng thực tế (WAC)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="date"
            value={tuNgay}
            onChange={(e) => setTuNgay(e.target.value)}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-medium font-mono-num"
          />
          <span className="text-ink-muted font-bold">→</span>
          <input
            type="date"
            value={denNgay}
            onChange={(e) => setDenNgay(e.target.value)}
            className="px-3 py-2 bg-surface-1 border border-border-strong text-ink-primary rounded-xl text-xs font-medium font-mono-num"
          />
          <button
            onClick={fetchReport}
            disabled={loading}
            className="btn btn-primary px-4 text-xs font-bold"
          >
            {loading ? 'Đang tải...' : 'Lọc dữ liệu'}
          </button>
        </div>
      </div>

      {/* Cảnh báo giới hạn lịch sử báo cáo 7 ngày trên gói FREE */}
      {Number(report.reportLimitDays) > 0 && (
        <div className="p-3.5 rounded-2xl bg-status-warning-bg border border-status-warning/40 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-ink-primary font-semibold">
            Gói <b>{report.currentPlan || 'FREE'}</b> chỉ xem được lịch sử báo cáo{' '}
            <b className="font-mono-num">{report.reportLimitDays} ngày gần nhất</b>
            {report.wasClamped && report.kyBaoCao?.tuNgay
              ? ` (đã tự động giới hạn từ ngày ${formatDate(report.kyBaoCao.tuNgay)}).`
              : '.'}{' '}
            Nâng cấp gói STARTER (chỉ 169.000đ/tháng) để xem toàn bộ lịch sử &amp; không giới hạn đơn!
          </span>
          <Link
            to="/admin/saas"
            className="btn btn-primary px-3.5 text-xs font-extrabold shrink-0"
          >
            Nâng cấp STARTER / PRO
          </Link>
        </div>
      )}

      {/* 5 Thẻ KPI chuẩn kế toán F&B */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle border-l-4 border-l-status-success">
          <span className="text-xs font-bold uppercase text-ink-muted">Tổng Doanh Thu</span>
          <p className="text-xl font-extrabold text-status-success mt-2 font-mono-num">
            {formatVND(report.tongDoanhThu)}
          </p>
          <p className="text-[11px] text-ink-secondary mt-1 font-mono-num">{report.tongSoDon} hóa đơn đã thu</p>
        </div>

        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle border-l-4 border-l-accent">
          <span className="text-xs font-bold uppercase text-ink-muted">Giá Vốn (COGS)</span>
          <p className="text-xl font-extrabold text-accent mt-2 font-mono-num">
            {formatVND(report.tongGiaVon)}
          </p>
          <p className="text-[11px] text-ink-secondary mt-1">Theo định lượng BOM lúc bán</p>
        </div>

        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle border-l-4 border-l-border-strong">
          <span className="text-xs font-bold uppercase text-ink-muted">Lợi Nhuận Gộp</span>
          <p className="text-xl font-extrabold text-ink-primary mt-2 font-mono-num">
            {formatVND(report.loiNhuanGop)}
          </p>
          <p className="text-[11px] font-bold text-status-success mt-1 font-mono-num">
            Biên lãi gộp: {report.tySuatLoiNhuan}%
          </p>
        </div>

        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle border-l-4 border-l-status-warning">
          <span className="text-xs font-bold uppercase text-ink-muted">Chi Nhập Kho Kỳ Này</span>
          <p className="text-xl font-extrabold text-status-warning mt-2 font-mono-num">
            {formatVND(report.tongChiPhiNhapKho)}
          </p>
          <p className="text-[11px] text-ink-secondary mt-1">Dòng tiền chi mua NVL</p>
        </div>

        <div className="bg-surface-2 p-5 rounded-2xl border border-border-subtle border-l-4 border-l-ink-secondary">
          <span className="text-xs font-bold uppercase text-ink-muted">Dòng Tiền Ròng</span>
          <p
            className={`text-xl font-extrabold mt-2 font-mono-num ${
              report.loiNhuanTamTinh >= 0 ? 'text-ink-primary' : 'text-status-danger'
            }`}
          >
            {formatVND(report.loiNhuanTamTinh)}
          </p>
          <p className="text-[11px] text-ink-secondary mt-1">Doanh thu - Chi nhập kho</p>
        </div>
      </div>

      {/* Doanh thu theo PTTT & Top món bán chạy */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-5 bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
          <h3 className="font-display font-bold text-ink-primary text-lg">Cơ cấu Phương thức Thanh toán</h3>
          {doanhThuTheoPhuongThuc.length === 0 ? (
            <p className="text-xs text-ink-muted py-6 text-center">Chưa có giao dịch trong kỳ</p>
          ) : (
            <div className="space-y-2.5">
              {doanhThuTheoPhuongThuc.map((p) => {
                const pct =
                  report.tongDoanhThu > 0 ? Math.round((p.tongTien / report.tongDoanhThu) * 100) : 0
                return (
                  <div key={p.phuongThucTT} className="space-y-1 text-xs">
                    <div className="flex justify-between font-semibold">
                      <span className="text-ink-primary">{PTTT_LABEL[p.phuongThucTT] || p.phuongThucTT}</span>
                      <span className="font-mono-num text-ink-secondary">
                        <b className="text-ink-primary">{formatVND(p.tongTien)}</b> ({p.soDon} đơn • {pct}%)
                      </span>
                    </div>
                    <div className="h-2.5 bg-surface-3 rounded-full overflow-hidden">
                      <div className="h-full bg-accent rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="lg:col-span-7 bg-surface-2 p-5 rounded-2xl border border-border-subtle space-y-3">
          <h3 className="font-display font-bold text-ink-primary text-lg">Top Món Bán Chạy &amp; Biên Lãi</h3>
          {topMonBanChay.length === 0 ? (
            <p className="text-xs text-ink-muted py-6 text-center">Chưa có dữ liệu món bán</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-surface-3 text-ink-secondary uppercase">
                  <tr>
                    <th className="p-2.5">Món</th>
                    <th className="p-2.5 text-right">SL bán</th>
                    <th className="p-2.5 text-right">Doanh thu</th>
                    <th className="p-2.5 text-right">Lãi gộp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {topMonBanChay.map((m) => (
                    <tr key={m.maMon} className="hover:bg-surface-3/60">
                      <td className="p-2.5 font-bold text-ink-primary">{m.tenMon}</td>
                      <td className="p-2.5 text-right font-bold font-mono-num text-ink-primary">{m.tongLy} ly</td>
                      <td className="p-2.5 text-right text-status-success font-semibold font-mono-num">
                        {formatVND(m.doanhThu)}
                      </td>
                      <td className="p-2.5 text-right text-accent font-bold font-mono-num">
                        {formatVND(m.loiNhuanGop)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Biểu đồ cột Doanh thu theo ngày */}
      <div className="bg-surface-2 p-6 rounded-2xl border border-border-subtle space-y-4">
        <h3 className="font-display font-bold text-ink-primary text-lg">
          Biểu đồ Doanh thu &amp; Lãi gộp theo ngày
        </h3>

        {bieuDoDoanhThu.length === 0 ? (
          <div className="py-12 text-center text-ink-muted text-sm">
            Chưa có dữ liệu hóa đơn thanh toán trong khoảng thời gian này
          </div>
        ) : (
          <>
            <div className="h-64 flex items-end gap-3 pt-8 pb-2 px-2 overflow-x-auto border-b border-border-subtle">
              {bieuDoDoanhThu.map((item) => {
                const heightPct = Math.max(8, Math.round((Number(item.doanhThu || 0) / maxRevenue) * 100))
                return (
                  <div
                    key={item.ngay}
                    className="flex flex-col items-center flex-1 min-w-[68px] h-full justify-end group"
                  >
                    <span className="text-[10px] font-bold text-accent mb-1 opacity-90 font-mono-num">
                      {formatVND(item.doanhThu)}
                    </span>
                    <div
                      style={{ height: `${heightPct}%` }}
                      className="w-10 bg-accent group-hover:bg-accent-hover rounded-t-xl transition-all"
                      title={`${item.ngay}: DT ${formatVND(item.doanhThu)} | Lãi gộp ${formatVND(item.loiNhuanGop)}`}
                    />
                    <span className="text-[11px] font-semibold text-ink-secondary mt-2 font-mono-num">
                      {String(item.ngay || '').slice(5)}
                    </span>
                    <span className="text-[10px] text-ink-muted font-mono-num">{item.soDon} đơn</span>
                  </div>
                )
              })}
            </div>

            <div className="overflow-x-auto pt-2">
              <table className="w-full text-xs text-left">
                <thead className="bg-surface-3 text-ink-secondary uppercase">
                  <tr>
                    <th className="p-3">Ngày</th>
                    <th className="p-3 text-right">Số hóa đơn</th>
                    <th className="p-3 text-right">Doanh thu</th>
                    <th className="p-3 text-right">Giá vốn (COGS)</th>
                    <th className="p-3 text-right">Lợi nhuận gộp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {bieuDoDoanhThu.map((r) => (
                    <tr key={r.ngay} className="hover:bg-surface-3/60">
                      <td className="p-3 font-semibold font-mono-num text-ink-primary">{formatDate(r.ngay)}</td>
                      <td className="p-3 text-right font-mono-num text-ink-secondary">{r.soDon} đơn</td>
                      <td className="p-3 text-right font-bold text-status-success font-mono-num">
                        {formatVND(r.doanhThu)}
                      </td>
                      <td className="p-3 text-right font-semibold text-accent font-mono-num">
                        {formatVND(r.giaVon)}
                      </td>
                      <td className="p-3 text-right font-bold text-ink-primary font-mono-num">
                        {formatVND(r.loiNhuanGop)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* [P1 - BCG Matrix] Ma trận Kỹ thuật Thực đơn (Menu Engineering) */}
      <div className="bg-surface-2 p-6 rounded-2xl border border-border-subtle space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display font-bold text-ink-primary text-lg">
              Ma Trận Kỹ Thuật Thực Đơn (Menu Engineering — BCG)
            </h3>
            <p className="text-xs text-ink-secondary">
              Phân loại món theo Độ phổ biến (số ly bán) × Biên lợi nhuận gộp từ giá vốn định lượng (WAC)
            </p>
          </div>
          {bcg.summary && (
            <div className="flex flex-wrap gap-2 text-xs font-bold font-mono-num">
              <span className="px-2.5 py-1 rounded-full bg-status-success-bg text-status-success">Ngôi sao: {bcg.summary.STAR}</span>
              <span className="px-2.5 py-1 rounded-full bg-accent-soft text-accent-soft-text">Bò sữa: {bcg.summary.PLOWHORSE}</span>
              <span className="px-2.5 py-1 rounded-full bg-status-warning-bg text-status-warning">Câu đố: {bcg.summary.PUZZLE}</span>
              <span className="px-2.5 py-1 rounded-full bg-status-danger-bg text-status-danger">Chó mực: {bcg.summary.DOG}</span>
            </div>
          )}
        </div>

        {!allowBomBcg ? (
          <FeatureLockedCard
            title="Ma trận Kỹ thuật Thực đơn (BCG Matrix & Giá vốn BOM)"
            description="Phân tích tự động món Ngôi sao / Bò sữa / Câu đố / Chó mực theo giá vốn định lượng WAC chỉ có từ gói PRO trở lên."
            requiredPlan="PRO"
            currentPlan={user?.goiCuoc || 'STARTER'}
          />
        ) : !bcg.items || bcg.items.length === 0 ? (
          <div className="py-8 text-center text-ink-muted text-sm">
            Chưa đủ dữ liệu bán hàng trong kỳ để phân tích ma trận BCG
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-surface-3 text-ink-secondary uppercase">
                <tr>
                  <th className="p-2.5">Món</th>
                  <th className="p-2.5">Phân nhóm BCG</th>
                  <th className="p-2.5 text-right">Đã bán</th>
                  <th className="p-2.5 text-right">Lãi gộp / ly</th>
                  <th className="p-2.5 text-right">Biên LN</th>
                  <th className="p-2.5">Gợi ý tối ưu</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {bcg.items.map((it) => (
                  <tr key={it.maMon} className="hover:bg-surface-3/60">
                    <td className="p-2.5 font-bold text-ink-primary">
                      {it.tenMon}
                      <span className="block text-[10px] font-normal text-ink-muted">{it.nhomMon}</span>
                    </td>
                    <td className="p-2.5">
                      <span
                        className={`px-2 py-0.5 rounded-full font-extrabold text-[10px] ${
                          it.category === 'STAR'
                            ? 'bg-status-success-bg text-status-success'
                            : it.category === 'PLOWHORSE'
                            ? 'bg-accent-soft text-accent-soft-text'
                            : it.category === 'PUZZLE'
                            ? 'bg-status-warning-bg text-status-warning'
                            : 'bg-status-danger-bg text-status-danger'
                        }`}
                      >
                        {it.categoryLabel}
                      </span>
                    </td>
                    <td className="p-2.5 text-right font-bold font-mono-num text-ink-primary">{it.soLyBan} ly</td>
                    <td className="p-2.5 text-right font-bold text-status-success font-mono-num">{formatVND(it.laiGopMoiLy)}</td>
                    <td className="p-2.5 text-right font-semibold font-mono-num text-ink-primary">{it.bienLoiNhuanPct}%</td>
                    <td className="p-2.5 text-ink-secondary">{it.advice}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {/* Biểu đồ Doanh thu theo giờ vs. Labor Cost % (Wave 4A — P3-01) */}
      <HourlySalesLaborChart tuNgay={tuNgay} denNgay={denNgay} />
    </div>
  )
}
