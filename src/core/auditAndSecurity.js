'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createRateLimitStore } = require('../../modules/redisCluster');
const auditContextStorage = new AsyncLocalStorage();

// [v2] TIỆN ÍCH DÙNG CHUNG & MA TRẬN PHÂN QUYỀN CHI TIẾT (GRANULAR RBAC)
// ==========================================
const TEN_VAI_TRO = { 1: 'Quản lý', 2: 'Pha chế', 3: 'Phục vụ', 4: 'Thu ngân' };
const SHIFT_SUPERVISOR_PERMS = [
    'order.item.void_approve',
    'order.refund.approve',
    'shift.cash_payout.approve',
    'inventory.stocktake',
];

function coQuyenHan(user, permissionKey) {
    if (!user) return false;
    const perms =
        user.permissionsOverride && typeof user.permissionsOverride === 'object'
            ? user.permissionsOverride
            : {};
    if (perms[permissionKey] !== undefined) {
        return Boolean(perms[permissionKey]);
    }
    if (Number(user.vaiTro) === 1) return true;
    if (Boolean(perms.isShiftSupervisor) && SHIFT_SUPERVISOR_PERMS.includes(permissionKey)) {
        return true;
    }
    return false;
}
const SIZE_HOP_LE = ['S', 'M', 'L'];
const TRAM_CHE_BIEN_HOP_LE = ['BAR_CHINH', 'BAR_LANH', 'BEP_BANH'];

function suyLuanTramCheBien({ tramCheBien, nhomMon = '', tenMon = '' } = {}) {
    const clean = String(tramCheBien || '').trim().toUpperCase();
    // [Wave 3A — P1-03] Tôn trọng mọi trạm hợp lệ đã cấu hình rõ (bao gồm cả 'BAR_CHINH'), không ép nhảy trạm bằng regex!
    if (TRAM_CHE_BIEN_HOP_LE.includes(clean)) {
        return clean;
    }
    const text = `${nhomMon || ''} ${tenMon || ''}`.toLowerCase();
    if (/(bánh|bếp|snack|ăn vặt|đồ ăn|croissant|tiramisu|toast|mousse|cookie)/i.test(text)) {
        return 'BEP_BANH';
    }
    if (/(trà|đá xay|sinh tố|nước ép|matcha|freeze|soda|yogurt)/i.test(text)) {
        return 'BAR_LANH';
    }
    return 'BAR_CHINH';
}
const PHUONG_THUC_TT = ['TIEN_MAT', 'CHUYEN_KHOAN', 'THE', 'VOUCHER', 'VI_KHACH', 'VI_DIEN_TU', 'SAN_GIAO_HANG'];
const PHUONG_THUC_LEGACY = ['TIEN_MAT', 'CHUYEN_KHOAN', 'THE'];
const LOAI_GD_TIEU_HAO = 6; // PhieuGiaoDichKho.LoaiGD = 6: tiêu hao nguyên liệu do bán hàng
const LOAI_GD_HOAN_KHO = 7; // PhieuGiaoDichKho.LoaiGD = 7: hoàn kho do hủy món chưa pha chế
const LOAI_GD_HAO_HUT_HUY_MON = 8; // PhieuGiaoDichKho.LoaiGD = 8: hao hụt do hủy món đã pha (không cộng dồn trùng với LoaiGD=6)
const VN_TZ = 'Asia/Ho_Chi_Minh';
const ALLOW_NEGATIVE_STOCK = process.env.ALLOW_NEGATIVE_STOCK !== 'false'; // Mặc định cho phép bán khi chưa kịp nhập kho, kèm cảnh báo
const DIEM_MOI_VND = 10000; // 10.000đ = 1 điểm tích lũy
const CASH_PAYOUT_LIMIT_VND = Math.max(0, Number(process.env.CASH_PAYOUT_LIMIT_VND || 50000)); // Ngưỡng phiếu chi Thu ngân tự lập (vượt ngưỡng cần Quản lý)

const ngayHomNayVN = () => new Intl.DateTimeFormat('en-CA', { timeZone: VN_TZ }).format(new Date());

// Lỗi nghiệp vụ: ném ra trong handler/transaction, guiLoi() sẽ trả về đúng status
class LoiNghiepVu extends Error {
    constructor(status, message, chiTiet = {}) {
        super(message);
        this.status = status;
        this.chiTiet = chiTiet;
    }
}

function guiLoi(res, error, tieuDe) {
    if (error instanceof LoiNghiepVu) {
        return res.status(error.status).json({ message: error.message, ...error.chiTiet });
    }
    console.error(tieuDe, error);
    return res.status(500).json({ message: 'Lỗi máy chủ nội bộ' });
}

// Dùng sau kiemTraToken: choPhepVaiTro(1, 4)
const choPhepVaiTro = (...dsVaiTro) => (req, res, next) => {
    if (dsVaiTro.includes(req.user.vaiTro)) return next();
    const ten = dsVaiTro.map((v) => TEN_VAI_TRO[v]).join(', ');
    return res.status(403).json({ message: `Từ chối truy cập! Chức năng này chỉ dành cho: ${ten}.` });
};

const layTenantId = (req) => {
    const tid = String(req?.user?.tenantId || '').trim();
    if (!tid) {
        throw new LoiNghiepVu(401, 'MISSING_TENANT_CONTEXT: Thiếu ngữ cảnh quán (TenantId)!');
    }
    return tid;
};
const roomTen = (tenantId, role) => {
    const tid = String(tenantId || '').trim();
    if (!tid) throw new Error('MISSING_TENANT_CONTEXT: roomTen yêu cầu tenantId hợp lệ');
    return `t:${tid}:${role}`;
};


const lam3 = (x) => Math.round(x * 1000) / 1000; // khớp NUMERIC(18,3) của kho

// ---- Idempotency cho POST /api/order --------------------------------------------
// Client gửi header Idempotency-Key (UUID). Gửi lại cùng key + cùng nội dung => trả lại kết quả cũ,
// KHÔNG tạo thêm dòng món / không trừ kho lần nữa.
const IDEM_REGEX = /^[A-Za-z0-9_-]{8,64}$/;

// null = client không gửi key | false = key sai định dạng | string = key hợp lệ
function docKhoaIdempotency(req) {
    const raw = req.get('Idempotency-Key');
    if (raw === undefined) return null;
    return IDEM_REGEX.test(raw) ? raw : false;
}


// [Wave 3B — P1-02] Kiểm tra độ lệch đồng hồ thiết bị Offline (> 10 phút) chống gian lận Happy Hour
const OFFLINE_CLOCK_DRIFT_LIMIT_MS = 10 * 60 * 1000;
function detectOfflineClockDrift(offlineCreatedAt, nowMs = Date.now()) {
    if (!offlineCreatedAt) return { tampered: false, driftMs: 0, offlineCreatedAtMs: null };
    const offlineMs = Date.parse(String(offlineCreatedAt));
    if (!Number.isFinite(offlineMs)) return { tampered: false, driftMs: 0, offlineCreatedAtMs: null };
    const driftMs = Math.abs(nowMs - offlineMs);
    return {
        tampered: driftMs > OFFLINE_CLOCK_DRIFT_LIMIT_MS,
        driftMs,
        driftMinutes: Math.round((driftMs / 60000) * 10) / 10,
        offlineCreatedAtMs: offlineMs,
    };
}

// [Batch 2.1 — FS-017] Chứng thực HMAC cho đồng bộ Offline (`X-Offline-Sync: 1`) chống client giả header vượt 86'ing
function getOfflineSyncSecret() {
    const secret = String(process.env.OFFLINE_SYNC_SECRET || process.env.JWT_SECRET || '').trim();
    if (!secret) {
        throw new Error('MISSING_OFFLINE_SYNC_SECRET: Thiếu JWT_SECRET hoặc OFFLINE_SYNC_SECRET');
    }
    return secret;
}

function taoOfflineSyncProof({ maNV, tenantId, branchId = null, ttlSeconds = 12 * 3600 } = {}) {
    const cleanMaNV = String(maNV || '').trim();
    const cleanTenantId = String(tenantId || '').trim();
    if (!cleanMaNV || !cleanTenantId) return null;
    const cleanBranchId = String(branchId || `${cleanTenantId}_MAIN`).trim();
    const exp = Math.floor(Date.now() / 1000) + Math.max(60, Number(ttlSeconds || 43200));
    const nonce = crypto.randomBytes(8).toString('hex');
    const payload = Buffer.from(
        JSON.stringify({ maNV: cleanMaNV, tenantId: cleanTenantId, branchId: cleanBranchId, exp, nonce }),
        'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', getOfflineSyncSecret()).update(payload).digest('base64url');
    return `${payload}.${sig}`;
}

function xacThucOfflineSyncProof(proofToken, { maNV, tenantId, branchId = null } = {}) {
    const raw = String(proofToken || '').trim();
    if (!raw || !raw.includes('.')) return { ok: false, reason: 'MISSING_OR_MALFORMED_PROOF' };
    const [payloadB64, sigB64] = raw.split('.', 2);
    if (!payloadB64 || !sigB64) return { ok: false, reason: 'MALFORMED_PROOF' };
    try {
        const expectedSig = crypto.createHmac('sha256', getOfflineSyncSecret()).update(payloadB64).digest('base64url');
        const sigBuf = Buffer.from(sigB64, 'utf8');
        const expBuf = Buffer.from(expectedSig, 'utf8');
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
            return { ok: false, reason: 'INVALID_SIGNATURE' };
        }
        const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
        if (!parsed || Number(parsed.exp || 0) <= Math.floor(Date.now() / 1000)) {
            return { ok: false, reason: 'PROOF_EXPIRED' };
        }
        if (String(parsed.maNV || '') !== String(maNV || '') || String(parsed.tenantId || '') !== String(tenantId || '')) {
            return { ok: false, reason: 'PROOF_SUBJECT_MISMATCH' };
        }
        if (branchId && parsed.branchId && String(parsed.branchId) !== String(branchId)) {
            return { ok: false, reason: 'PROOF_BRANCH_MISMATCH' };
        }
        return { ok: true, payload: parsed };
    } catch {
        return { ok: false, reason: 'PROOF_PARSE_ERROR' };
    }
}

// Chống brute-force mã PIN (4-6 chữ số): tối đa 5 lần nhập sai / 5 phút trên mỗi (tenant + scopeKey)
// Dùng Redis phân tán (khi có REDIS_URL) + fallback LRU RAM có giới hạn & cleanup TTL (FS-045)
const PIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const PIN_MAX_FAILS = 5;
const pinFailStore = createRateLimitStore('pin_fail', { maxEntries: 5000 });
setInterval(() => {
    pinFailStore.cleanup();
}, 5 * 60 * 1000).unref();

async function kiemTraGioiHanPin(tenantId, ip) {
    const key = `${tenantId}|${ip || 'unknown'}`;
    const entry = await pinFailStore.get(key);
    if (!entry) return null;
    if (entry.dem >= PIN_MAX_FAILS) {
        const secs = Math.max(1, Math.ceil((entry.hetHan - Date.now()) / 1000));
        return `Nhập sai mã PIN quá ${PIN_MAX_FAILS} lần! Vui lòng thử lại sau ${Math.ceil(secs / 60)} phút.`;
    }
    return null;
}

async function ghiNhanPinSai(tenantId, ip) {
    const key = `${tenantId}|${ip || 'unknown'}`;
    await pinFailStore.increment(key, PIN_FAIL_WINDOW_MS);
}

async function xoaDemPinSai(tenantId, ip) {
    await pinFailStore.reset(`${tenantId}|${ip || 'unknown'}`);
}

// [v3 - Phân hệ 1 100/100] Tạo order / gọi thêm món (hỗ trợ Modifiers, Combo, Course Firing, Takeaway, Optimistic Locking)

function createCoreRuntime(deps) {
    const {
        pool,
        shouldRunAutoDdl,
        dispatchFraudAlertFromAudit,
        kiemTraCanhBaoTanSuatGianLan,
        verifyPassword,
        logger,
    } = deps;

    const runtimeFlags = {
        idemSanSang: false,
        auditSanSang: false,
        paymentsSanSang: false,
        vietQrLogSanSang: false,
    };

    const qTenant = (req, sql, params = []) => pool.queryTenant(layTenantId(req), sql, params);

    async function chayGiaoDich(fn, tenantId = null) {
        const client = await pool.connect();
        const rawClientQuery =
            typeof pool.instrumentClientQuery === 'function'
                ? pool.instrumentClientQuery(client, tenantId ? String(tenantId) : null, 'tx')
                : client.query.bind(client);
        const postCommitCallbacks = [];
        client._postCommitCallbacks = postCommitCallbacks;
        try {
            await rawClientQuery('BEGIN');
            if (tenantId) {
                await rawClientQuery(`SELECT set_config('app.current_tenant_id', $1, true)`, [String(tenantId)]);
            }
            const ketQua = await fn(client);
            await rawClientQuery('COMMIT');
            for (const cb of postCommitCallbacks) {
                try {
                    cb();
                } catch {
                    // non-blocking post-commit hook
                }
            }
            return ketQua;
        } catch (error) {
            postCommitCallbacks.length = 0;
            await rawClientQuery('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            delete client._postCommitCallbacks;
            client.query = rawClientQuery;
            client.release();
        }
    }

async function kiemTraBangTonTai(tableName) {
    try {
        const r = await pool.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${String(tableName).toLowerCase()}`]);
        return r.rows[0]?.ok === true;
    } catch {
        return false;
    }
}

async function khoiTaoIdempotency() {
    // Auto-DDL di sản đã bị vô hiệu hóa (FS-053): mọi bảng được quản lý chuẩn hóa qua db/schema_base.sql + db/migrations/*
    runtimeFlags.idemSanSang = await kiemTraBangTonTai('donhang_idempotency');
    if (!runtimeFlags.idemSanSang) {
        console.warn('⚠️ Bảng DonHang_Idempotency chưa tồn tại — vui lòng chạy `npm run migrate`!');
    }
}

async function khoiTaoMoRongSchema() {
    // Auto-DDL di sản đã bị vô hiệu hóa (FS-053): chỉ kiểm tra sự tồn tại của các bảng từ migration
    [runtimeFlags.auditSanSang, runtimeFlags.paymentsSanSang, runtimeFlags.vietQrLogSanSang] = await Promise.all([
        kiemTraBangTonTai('audit_logs'),
        kiemTraBangTonTai('order_payments'),
        kiemTraBangTonTai('vietqr_webhook_events'),
    ]);
    if (!runtimeFlags.auditSanSang || !runtimeFlags.paymentsSanSang || !runtimeFlags.vietQrLogSanSang) {
        console.warn('⚠️ Thiếu bảng mở rộng (Audit_Logs / Order_Payments / VietQR_Webhook_Events) — vui lòng chạy `npm run migrate`!');
    }
}

async function ghiAuditLog(
    db,
    {
        tenantId,
        branchId = null,
        maNV,
        vaiTro = null,
        nguoiDuyet = null,
        impersonatedBy = null,
        impersonatedByAdminId = null,
        hanhDong,
        doiTuong,
        maDoiTuong = null,
        giaTriCu = null,
        giaTriMoi = null,
        lyDo = null,
        ip = null,
        batBuoc = false,
    }
) {
    if (!runtimeFlags.auditSanSang) {
        if (batBuoc) {
            throw new Error('AUDIT_LOGS_NOT_READY: Bảng Audit_Logs chưa sẵn sàng!');
        }
        return;
    }
    const cleanTenant = String(tenantId || '').trim();
    if (!cleanTenant) {
        throw new Error('MISSING_TENANT_CONTEXT: ghiAuditLog yêu cầu tenantId hợp lệ');
    }
    const ctx = auditContextStorage.getStore() || {};
    const effImpBy = impersonatedBy || ctx.impersonatedBy || null;
    const effImpAdminId = impersonatedByAdminId || ctx.impersonatedByAdminId || null;
    const effectiveApprover = effImpBy
        ? `IMPERSONATE:${effImpBy}${effImpAdminId ? `#${effImpAdminId}` : ''}`
        : nguoiDuyet
        ? String(nguoiDuyet)
        : null;
    const enrichedNewValue = effImpBy
        ? {
              ...(giaTriMoi && typeof giaTriMoi === 'object' ? giaTriMoi : { value: giaTriMoi }),
              _impersonatedBy: effImpBy,
              _impersonatedByAdminId: effImpAdminId || null,
          }
        : giaTriMoi;
    const rawBranch =
        branchId ||
        ctx.branchId ||
        (giaTriMoi && typeof giaTriMoi === 'object' ? giaTriMoi.branchId : null) ||
        (giaTriCu && typeof giaTriCu === 'object' ? giaTriCu.branchId : null) ||
        null;
    const cleanBranch = rawBranch ? String(rawBranch).trim().slice(0, 64) : null;
    try {
        await db.query(
            `INSERT INTO Audit_Logs (TenantId, BranchId, MaNV, VaiTro, NguoiDuyet, HanhDong, DoiTuong, MaDoiTuong, GiaTriCu, GiaTriMoi, LyDo, DiaChiIP)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
            [
                cleanTenant,
                cleanBranch,
                String(maNV || 'SYSTEM'),
                vaiTro !== null ? Number(vaiTro) : null,
                effectiveApprover,
                hanhDong,
                doiTuong,
                maDoiTuong !== null ? String(maDoiTuong) : null,
                giaTriCu !== null ? JSON.stringify(giaTriCu) : null,
                enrichedNewValue !== null ? JSON.stringify(enrichedNewValue) : null,
                lyDo ? String(lyDo).slice(0, 500) : null,
                ip ? String(ip).slice(0, 64) : null,
            ]
        );
        // [P1 Anti-Fraud / FS-045] Chỉ bắn cảnh báo Telegram / Webhook SAU KHI giao dịch COMMIT thành công (tránh cảnh báo giả khi ROLLBACK)
        const scheduleFraudAlert = () => {
            setImmediate(() => {
                void dispatchFraudAlertFromAudit(pool, {
                    tenantId: cleanTenant,
                    maNV: String(maNV || 'SYSTEM'),
                    vaiTro: vaiTro !== null ? Number(vaiTro) : null,
                    nguoiDuyet: effectiveApprover,
                    hanhDong,
                    doiTuong,
                    maDoiTuong: maDoiTuong !== null ? String(maDoiTuong) : null,
                    giaTriCu,
                    giaTriMoi: enrichedNewValue,
                    lyDo: lyDo ? String(lyDo).slice(0, 500) : null,
                    ip: ip ? String(ip).slice(0, 64) : null,
                });
            });
        };
        if (Array.isArray(db?._postCommitCallbacks)) {
            db._postCommitCallbacks.push(scheduleFraudAlert);
        } else {
            scheduleFraudAlert();
        }
    } catch (error) {
        console.warn('⚠️ Không ghi được Audit_Logs:', error.message);
        if (batBuoc) throw error;
    }
}

async function donDepIdempotency() {
    try {
        try {
            // [P0 FIX NOBYPASSRLS] Dùng hàm SECURITY DEFINER để dọn rác DonHang_Idempotency dưới Fail-Closed RLS
            await pool.query(`SELECT public.fn_cleanup_old_idempotency()`);
        } catch {
            await pool.query(`DELETE FROM DonHang_Idempotency WHERE ThoiGianTao < now() - interval '2 days'`);
        }
    } catch (error) {
        console.error('Lỗi dọn bảng DonHang_Idempotency:', error.message);
    }
}


// Helper xác thực Manager / Shift Supervisor Override PIN (4-6 chữ số) — lọc theo chi nhánh & không giới hạn LIMIT 3 (FS-045)
async function xacThucPinQuanLy(
    db,
    tenantId,
    rawPin,
    ip = null,
    maNVDuyet = null,
    requiredPerm = 'order.item.void_approve',
    branchId = null
) {
    const cleanTenant = String(tenantId || '').trim();
    if (!cleanTenant) {
        throw new Error('MISSING_TENANT_CONTEXT: xacThucPinQuanLy yêu cầu tenantId hợp lệ');
    }
    const targetMaNV = typeof maNVDuyet === 'string' && maNVDuyet.trim() ? maNVDuyet.trim() : null;
    const rawBranch = typeof branchId === 'string' ? branchId.trim() : '';
    const cleanBranch =
        rawBranch && !['DEFAULT', 'ALL'].includes(rawBranch.toUpperCase()) ? rawBranch : null;

    const blockedMsg =
        (await kiemTraGioiHanPin(cleanTenant, ip)) ||
        (targetMaNV ? await kiemTraGioiHanPin(cleanTenant, `staff:${targetMaNV}`) : null);
    if (blockedMsg) {
        throw new LoiNghiepVu(429, blockedMsg, { maLoi: 'PIN_RATE_LIMITED', code: 'PIN_RATE_LIMITED' });
    }
    const pin = String(rawPin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
        await ghiNhanPinSai(cleanTenant, ip);
        if (targetMaNV) await ghiNhanPinSai(cleanTenant, `staff:${targetMaNV}`);
        return null;
    }
    try {
        const limitClause = targetMaNV ? 'LIMIT 1' : '';
        const managers = await db.query(
            `SELECT MaNV, TenNV, VaiTro, PinHash,
                    COALESCE((to_jsonb(NhanVien)->'permissionsoverride')::jsonb, '{}'::jsonb) AS PermissionsOverride
               FROM NhanVien
              WHERE TrangThaiLamViec = TRUE
                AND COALESCE(TenantId, 'DEFAULT') = $1
                AND PinHash IS NOT NULL
                AND ($2::text IS NULL OR MaNV = $2)
                AND (
                    $4::text IS NULL
                    OR NULLIF(TRIM(COALESCE(to_jsonb(NhanVien)->>'branchid', '')), '') = $4
                    OR (
                        VaiTro = 1
                        AND UPPER(COALESCE(NULLIF(TRIM(COALESCE(to_jsonb(NhanVien)->>'branchid', '')), ''), 'ALL')) IN ('ALL', 'DEFAULT')
                    )
                )
                AND (
                    VaiTro = 1
                    OR COALESCE((to_jsonb(NhanVien)->'permissionsoverride'->>'isShiftSupervisor')::boolean, FALSE) = TRUE
                    OR COALESCE((to_jsonb(NhanVien)->'permissionsoverride'->>$3)::boolean, FALSE) = TRUE
                )
              ORDER BY VaiTro ASC, MaNV ASC
              ${limitClause}`,
            [cleanTenant, targetMaNV, requiredPerm, cleanBranch]
        );
        for (const mgr of managers.rows) {
            const { ok } = await verifyPassword(pin, mgr.pinhash);
            if (ok) {
                await xoaDemPinSai(cleanTenant, ip);
                if (targetMaNV) await xoaDemPinSai(cleanTenant, `staff:${targetMaNV}`);
                return { maNV: mgr.manv, tenNV: mgr.tennv, vaiTro: Number(mgr.vaitro) };
            }
        }
    } catch {
        return null;
    }
    await ghiNhanPinSai(cleanTenant, ip);
    if (targetMaNV) await ghiNhanPinSai(cleanTenant, `staff:${targetMaNV}`);
    return null;
}


    return {
        runtimeFlags,
        qTenant,
        chayGiaoDich,
        kiemTraBangTonTai,
        khoiTaoIdempotency,
        khoiTaoMoRongSchema,
        ghiAuditLog,
        donDepIdempotency,
        kiemTraGioiHanPin,
        ghiNhanPinSai,
        xoaDemPinSai,
        xacThucPinQuanLy,
    };
}

module.exports = {
    TEN_VAI_TRO,
    SHIFT_SUPERVISOR_PERMS,
    SIZE_HOP_LE,
    TRAM_CHE_BIEN_HOP_LE,
    PHUONG_THUC_TT,
    PHUONG_THUC_LEGACY,
    LOAI_GD_TIEU_HAO,
    LOAI_GD_HOAN_KHO,
    LOAI_GD_HAO_HUT_HUY_MON,
    VN_TZ,
    ALLOW_NEGATIVE_STOCK,
    DIEM_MOI_VND,
    CASH_PAYOUT_LIMIT_VND,
    IDEM_REGEX,
    OFFLINE_CLOCK_DRIFT_LIMIT_MS,
    coQuyenHan,
    suyLuanTramCheBien,
    ngayHomNayVN,
    LoiNghiepVu,
    guiLoi,
    choPhepVaiTro,
    layTenantId,
    roomTen,
    lam3,
    docKhoaIdempotency,
    detectOfflineClockDrift,
    taoOfflineSyncProof,
    xacThucOfflineSyncProof,
    kiemTraGioiHanPin,
    ghiNhanPinSai,
    xoaDemPinSai,
    createCoreRuntime,
    auditContextStorage,
};
