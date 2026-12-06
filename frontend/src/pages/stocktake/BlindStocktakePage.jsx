import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import toast from 'react-hot-toast'
import { khoService } from '../../services/khoService'
import { useAuthStore } from '../../store/authStore'
import { ROLES, ROLE_LABEL, ROLE_HOME } from '../../constants/roles'
import { useBarcodeScanner } from '../../hooks/useBarcodeScanner'

export default function BlindStocktakePage() {
  const { user, logout } = useAuthStore()
  const navigate = useNavigate()
  const userRole = Number(user?.vaiTro)

  const [keyOnly, setKeyOnly] = useState(true)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [session, setSession] = useState(null) // { sessionId, thoiDiemBatDau, branchId, recountItems }
  const [rows, setRows] = useState([])
  const [ghiChu, setGhiChu] = useState('Kiểm kho mù 60s cuối ca')
  const [lastResult, setLastResult] = useState(null)

  const startSession = useCallback(
    async (useKeyOnly = keyOnly) => {
      setLoading(true)
      setLastResult(null)
      try {
        const res = await khoService.startBlindStocktake({
          keyOnly: useKeyOnly,
          forceBlind: true,
        })
        const items = Array.isArray(res?.items) ? res.items : []
        setSession({
          sessionId: res.sessionId,
          branchId: res.branchId,
          thoiDiemBatDau: res.thoiDiemBatDau,
          recountItems: null,
        })
        setRows(
          items.map((it) => ({
            maNL: it.maNL,
            tenNL: it.tenNL,
            donViTinh: it.donViTinh,
            isKeyItem: Boolean(it.isKeyItem),
            donViQuyDoi: Array.isArray(it.donViQuyDoi) ? it.donViQuyDoi : [],
            compoundQtys: {},
            soLuong: '',
          }))
        )
        toast.success(`🕵️ Đã mở phiên kiểm kê mù #${res.sessionId} (${items.length} nguyên liệu)!`)
      } catch {
        // axiosClient interceptor thông báo lỗi
      } finally {
        setLoading(false)
      }
    },
    [keyOnly]
  )

  useEffect(() => {
    void startSession(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useBarcodeScanner({
    enabled: Boolean(session?.sessionId) && !submitting,
    onScan: async (code) => {
      try {
        const hit = await khoService.lookupBarcode(code)
        if (!hit?.maNL) return
        setRows((prev) =>
          prev.map((r) => {
            if (r.maNL !== hit.maNL) return r
            const matchedUom = (r.donViQuyDoi || []).find(
              (u) => Number(u.heSoQuyDoi) === Number(hit.heSoQuyDoi)
            )
            const unitKey = matchedUom ? String(matchedUom.id) : '__BASE__'
            const nextMap = {
              ...(r.compoundQtys || {}),
              [unitKey]: String(Number(r.compoundQtys?.[unitKey] || 0) + 1),
            }
            let totalBase = Number(nextMap.__BASE__ || 0)
            for (const u of r.donViQuyDoi || []) {
              totalBase += Number(nextMap[String(u.id)] || 0) * Number(u.heSoQuyDoi || 1)
            }
            return {
              ...r,
              compoundQtys: nextMap,
              soLuong: String(Math.round(totalBase * 1000) / 1000),
            }
          })
        )
        toast.success(`📷 Đã cộng +1 ${hit.tenDonVi || ''} (${hit.tenNL || hit.maNL})`)
      } catch {
        // ignore unknown barcode
      }
    },
  })

  const updateCompoundUnit = (idx, unitKey, val) => {
    setRows((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r
        const nextMap = { ...(r.compoundQtys || {}), [unitKey]: val }
        let totalBase = Number(nextMap.__BASE__ || 0)
        for (const u of r.donViQuyDoi || []) {
          totalBase += Number(nextMap[String(u.id)] || 0) * Number(u.heSoQuyDoi || 1)
        }
        const hasAny = Object.values(nextMap).some((v) => v !== '' && v !== undefined && v !== null)
        return {
          ...r,
          compoundQtys: nextMap,
          soLuong: hasAny ? String(Math.round(totalBase * 1000) / 1000) : '',
        }
      })
    )
  }

  const updateDirectBaseQty = (idx, val) => {
    setRows((prev) =>
      prev.map((r, i) =>
        i === idx
          ? {
              ...r,
              compoundQtys: { ...(r.compoundQtys || {}), __BASE__: val },
              soLuong: val,
            }
          : r
      )
    )
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!session?.sessionId) {
      toast.error('Chưa mở phiên kiểm kê mù!')
      return
    }
    const validRows = rows.filter((r) => r.soLuong !== '' && !Number.isNaN(Number(r.soLuong)) && Number(r.soLuong) >= 0)
    if (validRows.length === 0) {
      toast.error('Vui lòng nhập số lượng đếm thực tế cho ít nhất 1 nguyên liệu!')
      return
    }
    setSubmitting(true)
    try {
      const res = await khoService.submitBlindStocktake({
        sessionId: session.sessionId,
        ghiChu: ghiChu.trim() || 'Kiểm kho mù 60s cuối ca',
        recountConfirmed: Boolean(session.recountItems),
        danhSachNguyenLieu: validRows.map((r) => {
          const uoms = r.donViQuyDoi || []
          const chiTietDonVi = []
          for (const u of uoms) {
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
            chiTietDonVi.push({ tenDonVi: r.donViTinh, soLuong: baseVal, heSoQuyDoi: 1 })
          }
          return chiTietDonVi.length > 0
            ? { maNL: r.maNL, chiTietDonVi }
            : { maNL: r.maNL, soLuong: Number(r.soLuong), heSoQuyDoi: 1 }
        }),
      })
      toast[res?.trangThaiDuyet === 'PENDING_APPROVAL' ? 'error' : 'success'](
        res.message || 'Đã nộp phiếu kiểm kê mù!'
      )
      setLastResult(res)
      setSession(null)
    } catch (err) {
      const data = err?.response?.data
      if (err?.response?.status === 422 && data?.code === 'BLIND_STOCK_RECOUNT') {
        setSession((prev) => ({ ...prev, recountItems: data.recountItems || [] }))
        toast.error('⚠️ Một số nguyên liệu có sai lệch lớn — vui lòng cân/đếm lại lần 2 rồi bấm Xác nhận lần 2!', {
          duration: 6000,
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const recountSet = new Set((session?.recountItems || []).map((x) => x.maNL))

  return (
    <div className="min-h-screen bg-surface-1 text-ink-primary flex flex-col">
      <header className="sticky top-0 z-30 bg-surface-2 border-b border-border-subtle text-ink-primary px-4 py-3.5 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="font-display text-base sm:text-lg font-bold text-ink-primary truncate">
            Kiểm Kê Kho Mù 60s (Cuối Ca)
          </h1>
          <p className="text-xs text-ink-secondary truncate">
            {user?.tenNV} • {ROLE_LABEL[userRole] || 'Nhân viên ca'} • Đã ẩn tồn hệ thống &amp; giá vốn
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {[ROLES.QUAN_LY, ROLES.THU_NGAN].includes(userRole) && (
            <button
              type="button"
              onClick={() => navigate('/pos')}
              className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3 text-xs gap-1.5"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 17.25v1.007a3 3 0 0 1-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0 1 15 18.257V17.25m6-12V15a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 15V5.25m18 0A2.25 2.25 0 0 0 18.75 3H5.25A2.25 2.25 0 0 0 3 5.25m18 0V12a2.25 2.25 0 0 1-2.25 2.25H5.25A2.25 2.25 0 0 1 3 12V5.25" />
              </svg>
              POS
            </button>
          )}
          {[ROLES.QUAN_LY, ROLES.BARISTA].includes(userRole) && (
            <button
              type="button"
              onClick={() => navigate('/barista')}
              className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3 text-xs gap-1.5"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8Zm4-5v2m4-2v2m4-2v2" />
              </svg>
              KDS Bar
            </button>
          )}
          {userRole === ROLES.QUAN_LY && (
            <button
              type="button"
              onClick={() => navigate('/admin/kho')}
              className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-3 text-xs gap-1.5"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="m21 7.5-9-5.25L3 7.5m18 0-9 5.25m9-5.25v9l-9 5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9" />
              </svg>
              Quản trị Kho
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              logout()
              navigate('/login', { replace: true })
            }}
            className="btn bg-status-danger-bg hover:bg-status-danger text-status-danger hover:text-white border border-status-danger/30 px-3 text-xs"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-4xl w-full mx-auto p-3 sm:p-5 space-y-4">
        <div className="card p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-xs font-bold text-ink-primary">
              {session?.sessionId ? (
                <>
                  Phiên đang mở: <span className="font-mono-num">#{session.sessionId}</span> • Chi nhánh:{' '}
                  <span className="font-mono-num">{session.branchId}</span>
                </>
              ) : (
                'Chưa có phiên kiểm kê đang mở'
              )}
            </p>
            <p className="text-xs text-ink-secondary">
              Hệ thống tự động bù trừ tiêu hao bán hàng phát sinh trong lúc bạn đang cân đếm.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setKeyOnly(true)
                void startSession(true)
              }}
              className={`min-h-[44px] px-3.5 rounded-xl text-xs font-bold cursor-pointer transition ${
                keyOnly
                  ? 'bg-accent text-accent-text'
                  : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
              }`}
            >
              Key Items (60s)
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setKeyOnly(false)
                void startSession(false)
              }}
              className={`min-h-[44px] px-3.5 rounded-xl text-xs font-bold cursor-pointer transition ${
                !keyOnly
                  ? 'bg-accent text-accent-text'
                  : 'bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary'
              }`}
            >
              Tất cả nguyên liệu
            </button>
          </div>
        </div>

        {session?.recountItems && session.recountItems.length > 0 && (
          <div className="bg-status-warning-bg border border-status-warning/50 rounded-2xl p-4 text-ink-primary space-y-1">
            <p className="text-sm font-bold text-status-warning flex items-center gap-1.5">
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
              </svg>
              Yêu cầu cân/đếm lại lần 2 (Không hiển thị tồn lý thuyết)
            </p>
            <p className="text-xs text-ink-secondary">
              Vui lòng kiểm tra lại chính xác số lượng thực tế các mã sau:{' '}
              <strong className="text-ink-primary">{session.recountItems.map((x) => x.tenNL).join(', ')}</strong>, sau đó bấm{' '}
              <strong className="text-ink-primary">Xác nhận kiểm đếm lần 2</strong>.
            </p>
          </div>
        )}

        {lastResult && (
          <div
            className={`border rounded-2xl p-4 space-y-2 ${
              lastResult.trangThaiDuyet === 'PENDING_APPROVAL'
                ? 'bg-status-warning-bg border-status-warning/50'
                : 'bg-status-success-bg border-status-success/40'
            }`}
          >
            <p
              className={`text-sm font-bold ${
                lastResult.trangThaiDuyet === 'PENDING_APPROVAL' ? 'text-status-warning' : 'text-status-success'
              }`}
            >
              {lastResult.message || `Đã ghi nhận phiếu kiểm kê #${lastResult.maGiaoDich}`}
            </p>
            <p className="text-xs text-ink-primary">
              Trạng thái: <strong>{lastResult.trangThaiDuyet}</strong> • Mã phiếu:{' '}
              <strong className="font-mono-num">#{lastResult.maGiaoDich}</strong>
              {lastResult.trangThaiDuyet === 'PENDING_APPROVAL' &&
                ' • Đang chờ Quản lý duyệt trước khi cập nhật tồn kho.'}
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => void startSession(keyOnly)}
                className="btn btn-primary px-4 text-xs gap-1.5"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" />
                </svg>
                Mở phiên kiểm mới
              </button>
              <button
                type="button"
                onClick={() => navigate(ROLE_HOME[userRole] || '/pos')}
                className="btn bg-surface-1 hover:bg-surface-3 border border-border-strong text-ink-primary px-4 text-xs"
              >
                Quay lại màn hình làm việc
              </button>
            </div>
          </div>
        )}

        {session && (
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="space-y-2.5">
              {rows.map((r, idx) => {
                const needRecount = recountSet.has(r.maNL)
                return (
                  <div
                    key={r.maNL}
                    className={`card p-4 space-y-3 ${
                      needRecount ? 'border-status-warning ring-2 ring-status-warning/30' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-bold text-ink-primary">
                          {r.tenNL}{' '}
                          {r.isKeyItem && (
                            <span className="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-accent-soft text-accent-soft-text font-bold">
                              KEY
                            </span>
                          )}
                          {needRecount && (
                            <span className="ml-1 text-[10px] px-1.5 py-0.5 rounded bg-status-danger-bg text-status-danger font-bold">
                              ĐẾM LẠI LẦN 2
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-ink-secondary">
                          Mã: <span className="font-mono-num">{r.maNL}</span> • Đơn vị gốc: <strong>{r.donViTinh}</strong>
                        </p>
                      </div>
                      <div className="text-right">
                        <span className="text-[11px] text-ink-muted block">Tổng quy đổi</span>
                        <span className="font-mono-num text-sm font-extrabold text-status-success">
                          {r.soLuong !== '' ? `${r.soLuong} ${r.donViTinh}` : '—'}
                        </span>
                      </div>
                    </div>

                    {r.donViQuyDoi.length > 0 ? (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {r.donViQuyDoi.map((u) => (
                          <label key={u.id} className="block text-xs">
                            <span className="text-xs font-semibold text-ink-secondary block mb-1">
                              {u.tenDonVi} (<span className="font-mono-num">×{u.heSoQuyDoi}</span> {r.donViTinh})
                            </span>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              inputMode="decimal"
                              value={r.compoundQtys?.[String(u.id)] ?? ''}
                              onChange={(e) => updateCompoundUnit(idx, String(u.id), e.target.value)}
                              placeholder="0"
                              className="input font-mono-num text-sm font-bold"
                            />
                          </label>
                        ))}
                        <label className="block text-xs">
                          <span className="text-xs font-semibold text-ink-secondary block mb-1">
                            Lẻ ({r.donViTinh})
                          </span>
                          <input
                            type="number"
                            min="0"
                            step="any"
                            inputMode="decimal"
                            value={r.compoundQtys?.__BASE__ ?? ''}
                            onChange={(e) => updateCompoundUnit(idx, '__BASE__', e.target.value)}
                            placeholder="0"
                            className="input font-mono-num text-sm font-bold"
                          />
                        </label>
                      </div>
                    ) : (
                      <label className="block text-xs">
                        <span className="text-xs font-semibold text-ink-secondary block mb-1">
                          Số lượng thực tế ({r.donViTinh})
                        </span>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          inputMode="decimal"
                          value={r.soLuong}
                          onChange={(e) => updateDirectBaseQty(idx, e.target.value)}
                          placeholder={`Nhập số ${r.donViTinh} thực tế đếm được...`}
                          className="input font-mono-num text-sm font-bold"
                        />
                      </label>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="card p-4 flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
              <input
                type="text"
                value={ghiChu}
                onChange={(e) => setGhiChu(e.target.value)}
                placeholder="Ghi chú kiểm kê cuối ca..."
                className="input flex-1 text-xs font-medium"
              />
              <button
                type="submit"
                disabled={submitting || loading}
                className="btn btn-primary px-6 text-sm font-bold"
              >
                {submitting
                  ? 'Đang nộp phiếu...'
                  : session?.recountItems
                  ? 'Xác nhận Kiểm đếm Lần 2'
                  : 'Nộp Phiếu Kiểm Kê Mù'}
              </button>
            </div>
          </form>
        )}
      </main>
    </div>
  )
}
