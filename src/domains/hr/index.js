'use strict';

const crypto = require('crypto');
const {
    TEN_VAI_TRO,
    SHIFT_SUPERVISOR_PERMS,
    VN_TZ,
    ngayHomNayVN,
    LoiNghiepVu,
    guiLoi,
    choPhepVaiTro,
    layTenantId,
} = require('../../core/auditAndSecurity');
const {
    createKioskQrPayload,
    verifyKioskQrToken,
    isIpAllowed,
    verifyLocationOrIp,
    isShiftDatetimeOverlapping,
    calculateLateMinutes,
} = require('../../../modules/hrAntiFraudService');
const {
    normalizeBranchId,
} = require('../../../modules/kdsPhase2Engine');
const { isValidIsoDate, parseOptionalIsoDate } = require('../../core/dateValidation');
const {
    todayDateVN,
} = require('../../../modules/inventoryCogsPhase4Engine');

function registerHrDomain(app, deps) {
    const {
        pool,
        io,
        chayGiaoDich,
        qTenant,
        kiemTraToken,
        hashPassword,
        xoaCacheTrangThaiNV,
        layEntitlementTenant,
        ghiAuditLog,
    } = deps;

app.post('/api/nhansu/phanca', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    if (!req.body) return res.status(400).json({ message: 'Dữ liệu gửi lên không được để trống!' });
    const tenantId = layTenantId(req);

    const { maNV, maCa, ngayLam } = req.body;
    if (!maNV || !maCa || !ngayLam) return res.status(400).json({ message: 'Vui lòng cung cấp đủ maNV, maCa và ngayLam!' });
    if (!isValidIsoDate(String(ngayLam))) {
        return res.status(400).json({ message: 'ngayLam phải đúng định dạng ngày YYYY-MM-DD hợp lệ!' });
    }

    try {
        const resultObj = await pool.withTenant(tenantId, async (client) => {
            // Khóa dòng Nhân viên để tránh race condition xếp ca chồng lấn đồng thời
            const [ownNV, ownCa] = await Promise.all([
                client.query("SELECT 1 FROM NhanVien WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $2 FOR UPDATE", [maNV, tenantId]),
                client.query("SELECT MaCa, TenCa, GioBatDau, GioKetThuc FROM CaLamViec WHERE MaCa = $1 AND COALESCE(TenantId, 'DEFAULT') = $2", [maCa, tenantId]),
            ]);
            if (ownNV.rows.length === 0 || ownCa.rows.length === 0) return { notFound: true };

            const targetCa = ownCa.rows[0];
            // Kiểm tra trùng khung giờ ca trong cửa sổ ngayLam - 1 .. ngayLam + 1 (bao phủ cả ca qua đêm 22:00-06:00)
            const existingShifts = await client.query(
                `SELECT pc.MaPhanCa, pc.MaCa, TO_CHAR(pc.NgayLam, 'YYYY-MM-DD') AS NgayLam,
                        clv.TenCa, clv.GioBatDau, clv.GioKetThuc
                   FROM PhanCa pc
                   JOIN CaLamViec clv ON pc.MaCa = clv.MaCa
                  WHERE pc.MaNV = $1
                    AND pc.NgayLam BETWEEN ($2::date - 1) AND ($2::date + 1)
                    AND COALESCE(pc.TenantId, 'DEFAULT') = $3`,
                [maNV, ngayLam, tenantId]
            );
            for (const row of existingShifts.rows) {
                if (
                    isShiftDatetimeOverlapping(
                        ngayLam,
                        targetCa.giobatdau,
                        targetCa.gioketthuc,
                        row.ngaylam,
                        row.giobatdau,
                        row.gioketthuc
                    )
                ) {
                    return {
                        overlap: {
                            maPhanCa: row.maphanca,
                            maCa: row.maca,
                            tenCa: row.tenca,
                            ngayLam: row.ngaylam,
                            gioBatDau: row.giobatdau,
                            gioKetThuc: row.gioketthuc,
                        },
                    };
                }
            }

            const result = await client.query(
                'INSERT INTO PhanCa (MaNV, MaCa, NgayLam, TrangThai, TenantId) VALUES ($1, $2, $3, 1, $4) RETURNING MaPhanCa',
                [maNV, maCa, ngayLam, tenantId]
            );
            return { maPhanCa: result.rows[0].maphanca };
        });
        if (resultObj.notFound) {
            return res.status(404).json({ message: 'Nhân viên hoặc ca làm việc không thuộc quán hiện tại!' });
        }
        if (resultObj.overlap) {
            return res.status(409).json({
                code: 'SHIFT_OVERLAP_CONFLICT',
                maLoi: 'SHIFT_OVERLAP_CONFLICT',
                message: `Nhân viên đã có ca "${resultObj.overlap.tenCa}" (${resultObj.overlap.gioBatDau} - ${resultObj.overlap.gioKetThuc}) trùng khung giờ trong ngày ${ngayLam}!`,
                conflictShift: resultObj.overlap,
            });
        }
        res.json({ message: 'Xếp lịch phân ca thành công!', maPhanCa: resultObj.maPhanCa });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Phân ca:');
    }
});

// [Wave 3B — P1-04] Lấy hoặc tự sinh bí mật HMAC Kiosk QR cho chi nhánh
async function resolveBranchKioskConfig(client, tenantId, requestedBranchId) {
    const branchId = normalizeBranchId(requestedBranchId || 'DEFAULT');
    let res = await client.query(
        `SELECT branchid, machinhanh, kiosk_hmac_secret, geo_lat, geo_lng, geofence_radius_m, allowed_public_ips
           FROM public.chinhanh
          WHERE tenantid = $1 AND (branchid = $2 OR machinhanh = $2)
          LIMIT 1`,
        [tenantId, branchId]
    );
    if (res.rows.length === 0) {
        res = await client.query(
            `SELECT branchid, machinhanh, kiosk_hmac_secret, geo_lat, geo_lng, geofence_radius_m, allowed_public_ips
               FROM public.chinhanh
              WHERE tenantid = $1
              ORDER BY CASE WHEN trangthai = 'ACTIVE' THEN 0 ELSE 1 END, branchid ASC
              LIMIT 1`,
            [tenantId]
        );
    }
    const row = res.rows[0] || null;
    const resolvedBranchId = row ? row.branchid || row.machinhanh : branchId;
    const fallbackSecret = crypto
        .createHmac('sha256', String(process.env.JWT_SECRET || 'cafe-pos-kiosk-secret'))
        .update(`kiosk:${tenantId}:${resolvedBranchId}`)
        .digest('hex');
    return {
        branchRow: row,
        branchId: resolvedBranchId,
        kioskSecret: row?.kiosk_hmac_secret || null,
        effectiveSecret: row?.kiosk_hmac_secret || fallbackSecret,
        geoLat: row?.geo_lat ?? null,
        geoLng: row?.geo_lng ?? null,
        geofenceRadiusM: Number(row?.geofence_radius_m || 50),
        allowedPublicIps: Array.isArray(row?.allowed_public_ips) ? row.allowed_public_ips : [],
    };
}

// [Wave 3B — P1-04 + Batch 2.3 FS-034] Endpoint sinh mã QR chấm công động đổi mỗi 30 giây cho màn hình Kiosk quầy
// Khóa chống lấy mã QR từ xa (IP ngoài cửa hàng hoặc sai chi nhánh đối với non-manager)
app.get('/api/hr/kiosk-qr-token', kiemTraToken, choPhepVaiTro(1, 4), async (req, res) => {
    const tenantId = layTenantId(req);
    const staffBranch = req.user.branchId || req.user.maChiNhanh || null;
    const reqBranchId = req.query.branchId || staffBranch || `${tenantId}_MAIN`;
    const clientIp = String(req.ip || req.socket?.remoteAddress || '').trim();
    const isManager = Number(req.user.vaiTro) === 1;

    try {
        const outcome = await pool.withTenant(tenantId, async (client) => {
            const cfg = await resolveBranchKioskConfig(client, tenantId, reqBranchId);

            if (!isManager && staffBranch && normalizeBranchId(staffBranch) !== cfg.branchId && reqBranchId !== staffBranch) {
                await ghiAuditLog(client, {
                    tenantId,
                    maNV: req.user.maNV,
                    vaiTro: req.user.vaiTro,
                    hanhDong: 'HR_KIOSK_QR_DENIED_BRANCH',
                    doiTuong: 'CHAMCONG',
                    maDoiTuong: cfg.branchId,
                    giaTriMoi: { staffBranch, requestedBranchId: req.query.branchId || null },
                    lyDo: `Nhân viên thu ngân yêu cầu Kiosk QR của chi nhánh khác (${cfg.branchId})`,
                    ip: req.ip,
                    batBuoc: true,
                });
                return {
                    forbidden: {
                        code: 'KIOSK_BRANCH_FORBIDDEN',
                        message: 'Bạn không có quyền lấy mã QR Kiosk cho chi nhánh khác!',
                    },
                };
            }

            if (cfg.allowedPublicIps.length > 0 && !isIpAllowed(clientIp, cfg.allowedPublicIps)) {
                await ghiAuditLog(client, {
                    tenantId,
                    maNV: req.user.maNV,
                    vaiTro: req.user.vaiTro,
                    hanhDong: 'HR_KIOSK_QR_DENIED_IP',
                    doiTuong: 'CHAMCONG',
                    maDoiTuong: cfg.branchId,
                    giaTriMoi: { clientIp, branchId: cfg.branchId },
                    lyDo: `Từ chối cấp mã Kiosk QR từ xa ngoài mạng Wi-Fi cửa hàng (IP: ${clientIp})`,
                    ip: req.ip,
                    batBuoc: true,
                });
                return {
                    forbidden: {
                        code: 'KIOSK_IP_NOT_ALLOWED',
                        message: 'Chỉ được phép lấy mã QR chấm công Kiosk từ mạng nội bộ / Wi-Fi cửa hàng!',
                    },
                };
            }

            let secret = cfg.kioskSecret;
            if (!secret && cfg.branchRow) {
                secret = crypto.randomBytes(24).toString('hex');
                await client.query(
                    `UPDATE public.chinhanh
                        SET kiosk_hmac_secret = $1
                      WHERE tenantid = $2 AND branchid = $3`,
                    [secret, tenantId, cfg.branchId]
                );
            }
            return { payload: createKioskQrPayload(tenantId, cfg.branchId, secret || cfg.effectiveSecret, Date.now()) };
        });

        if (outcome.forbidden) {
            return res.status(403).json(outcome.forbidden);
        }
        res.json(outcome.payload);
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Kiosk QR Token:');
    }
});

// [Wave 1 — P0-07 + Batch 2.3 FS-034] Phát hiện MISSED_CLOCK_OUT sau giờ kết thúc thực tế + 2 giờ (hỗ trợ ca qua đêm +1 day)
async function ganCoMissedClockOutChoTenant(client, tenantId) {
    await client.query('SAVEPOINT sp_missed_clockout');
    try {
        const res = await client.query(
            `UPDATE ChamCong cc
                SET trangthai_chamcong = 'MISSED_CLOCK_OUT',
                    auto_flagged_at = now(),
                    GhiChu = COALESCE(cc.GhiChu, '') || ' [MISSED_CLOCK_OUT]'
               FROM PhanCa pc
               JOIN CaLamViec clv ON pc.MaCa = clv.MaCa
              WHERE cc.MaPhanCa = pc.MaPhanCa
                AND COALESCE(pc.TenantId, 'DEFAULT') = $1
                AND cc.ThoiGianCheckOut IS NULL
                AND COALESCE(cc.trangthai_chamcong, 'NORMAL') = 'NORMAL'
                AND (((pc.NgayLam + (CASE WHEN clv.GioKetThuc <= clv.GioBatDau THEN 1 ELSE 0 END)) + clv.GioKetThuc)::timestamp AT TIME ZONE '${VN_TZ}') + interval '2 hours' < now()
              RETURNING cc.MaChamCong, cc.MaPhanCa`,
            [tenantId]
        );
        await client.query('RELEASE SAVEPOINT sp_missed_clockout');
        return res.rows;
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_missed_clockout').catch(() => {});
        return [];
    }
}

async function verifyAttendanceSecurityLayers(
    client,
    { tenantId, maNV, vaiTro, branchId, maPhanCa, kioskQrToken, lat, lng, clientIp, actionType = 'CHECKIN', reqIp }
) {
    const kioskCfg = await resolveBranchKioskConfig(client, tenantId, branchId);
    const requireQr =
        Boolean(kioskCfg.kioskSecret) ||
        (kioskQrToken !== undefined && kioskQrToken !== null && String(kioskQrToken).trim() !== '');
    let verifyMethod = 'MANUAL';
    const isCheckout = actionType === 'CHECKOUT';

    if (requireQr) {
        const qrCheck = verifyKioskQrToken(kioskQrToken, tenantId, kioskCfg.branchId, kioskCfg.effectiveSecret, Date.now());
        if (!qrCheck.valid) {
            await ghiAuditLog(client, {
                tenantId,
                maNV,
                vaiTro,
                hanhDong: isCheckout ? 'HR_CHECKOUT_REJECTED_QR' : 'HR_CHECKIN_REJECTED_QR',
                doiTuong: 'CHAMCONG',
                maDoiTuong: String(maPhanCa),
                giaTriMoi: { branchId: kioskCfg.branchId, reason: qrCheck.reason },
                lyDo: `Chấm công (${actionType}) bị chặn do mã Kiosk QR không hợp lệ/hết hạn (${qrCheck.reason})`,
                ip: reqIp,
                batBuoc: true,
            });
            return {
                forbidden: {
                    code: 'INVALID_KIOSK_QR',
                    message: 'Mã QR chấm công không hợp lệ hoặc đã hết hạn (> 60 giây)! Vui lòng quét lại mã mới tại quầy.',
                    reason: qrCheck.reason,
                },
            };
        }
        verifyMethod = 'KIOSK_QR';
    }

    const locCheck = verifyLocationOrIp({
        branchGeoLat: kioskCfg.geoLat,
        branchGeoLng: kioskCfg.geoLng,
        geofenceRadiusM: kioskCfg.geofenceRadiusM,
        allowedPublicIps: kioskCfg.allowedPublicIps,
        checkinLat: lat,
        checkinLng: lng,
        clientIp,
    });
    if (!locCheck.ok) {
        await ghiAuditLog(client, {
            tenantId,
            maNV,
            vaiTro,
            hanhDong: isCheckout ? 'HR_CHECKOUT_REJECTED_LOCATION' : 'HR_CHECKIN_REJECTED_LOCATION',
            doiTuong: 'CHAMCONG',
            maDoiTuong: String(maPhanCa),
            giaTriMoi: {
                branchId: kioskCfg.branchId,
                reason: locCheck.reason,
                distanceMeters: locCheck.distanceMeters,
                radiusMeters: kioskCfg.geofenceRadiusM,
                lat: lat ?? null,
                lng: lng ?? null,
            },
            lyDo: `Chấm công (${actionType}) bị chặn do ngoài phạm vi chi nhánh (${locCheck.reason}${locCheck.distanceMeters != null ? `, cách ${locCheck.distanceMeters}m` : ''})`,
            ip: reqIp,
            batBuoc: true,
        });
        return {
            forbidden: {
                code: 'OUT_OF_GEOFENCE',
                message: `Bạn đang đứng ngoài bán kính cho phép (${kioskCfg.geofenceRadiusM}m) hoặc không dùng mạng Wi-Fi cửa hàng!`,
                reason: locCheck.reason,
                distanceMeters: locCheck.distanceMeters,
            },
        };
    }

    if (locCheck.method === 'GPS_GEOFENCE' || locCheck.method === 'STATIC_IP') {
        verifyMethod = requireQr ? `QR+${locCheck.method}` : locCheck.method;
    }

    const parsedLat = lat !== undefined && lat !== null && lat !== '' && Number.isFinite(Number(lat)) ? Number(lat) : null;
    const parsedLng = lng !== undefined && lng !== null && lng !== '' && Number.isFinite(Number(lng)) ? Number(lng) : null;

    return { ok: true, verifyMethod, parsedLat, parsedLng, kioskCfg };
}

app.post('/api/nhansu/chamcong', kiemTraToken, async (req, res) => {
    if (!req.body) return res.status(400).json({ message: 'Dữ liệu gửi lên không được để trống!' });
    const { maPhanCa, kioskQrToken, checkinLat, checkinLng, branchId } = req.body;
    const maNV = req.user.maNV;
    const tenantId = layTenantId(req);
    if (!maPhanCa) return res.status(400).json({ message: 'Thiếu mã phân ca (maPhanCa)!' });

    try {
        const todayVN = todayDateVN();
        const clientIp = String(req.ip || req.socket?.remoteAddress || '').trim();
        const outcome = await pool.withTenant(tenantId, async (client) => {
            await ganCoMissedClockOutChoTenant(client, tenantId);

            const sec = await verifyAttendanceSecurityLayers(client, {
                tenantId,
                maNV,
                vaiTro: req.user.vaiTro,
                branchId: branchId || req.user.branchId || req.user.maChiNhanh,
                maPhanCa,
                kioskQrToken,
                lat: checkinLat,
                lng: checkinLng,
                clientIp,
                actionType: 'CHECKIN',
                reqIp: req.ip,
            });
            if (sec.forbidden) return { forbidden: sec.forbidden };

            // Hỗ trợ ca ngày hôm nay HOẶC ca qua đêm (22:00-06:00) bắt đầu hôm qua và đang trong khung giờ ca
            const caResult = await client.query(`
                SELECT pc.MaPhanCa, pc.NgayLam, clv.GioBatDau, clv.GioKetThuc,
                       to_char((CURRENT_TIMESTAMP AT TIME ZONE '${VN_TZ}')::time, 'HH24:MI:SS') AS GioHienTaiVN
                FROM PhanCa pc
                JOIN CaLamViec clv ON pc.MaCa = clv.MaCa
                WHERE pc.MaPhanCa = $1
                  AND pc.MaNV = $2
                  AND COALESCE(pc.TenantId, 'DEFAULT') = $3
                  AND (
                      pc.NgayLam = $4::date
                      OR (
                          pc.NgayLam = ($4::date - 1)
                          AND clv.GioKetThuc <= clv.GioBatDau
                          AND CURRENT_TIMESTAMP <= (((pc.NgayLam + 1) + clv.GioKetThuc)::timestamp AT TIME ZONE '${VN_TZ}')
                      )
                  )
            `, [maPhanCa, maNV, tenantId, todayVN]);

            if (caResult.rows.length === 0) return { notFound: true };

            const caRow = caResult.rows[0];
            const lateMinutes = calculateLateMinutes(caRow.giobatdau, caRow.giohientaivn, 5, caRow.gioketthuc);
            const ghiChu = lateMinutes > 0 ? `Đi trễ ${lateMinutes} phút` : 'Đúng giờ';

            const checkInResult = await client.query(
                `INSERT INTO ChamCong (MaPhanCa, ThoiGianCheckIn, GhiChu, verify_method, checkin_lat, checkin_lng, late_minutes)
                 VALUES ($1, CURRENT_TIMESTAMP, $2, $3, $4, $5, $6)
                 RETURNING MaChamCong, ThoiGianCheckIn, GhiChu, verify_method, checkin_lat, checkin_lng, late_minutes`,
                [maPhanCa, ghiChu, sec.verifyMethod, sec.parsedLat, sec.parsedLng, lateMinutes]
            );
            return { chamCong: checkInResult.rows[0] };
        });

        if (outcome.forbidden) {
            return res.status(403).json(outcome.forbidden);
        }
        if (outcome.notFound) {
            return res.status(404).json({ message: 'Không tìm thấy lịch phân ca hợp lệ của bạn trong ngày hôm nay!' });
        }
        res.status(201).json({ message: 'Check-in vào ca thành công!', chamCong: outcome.chamCong });
    } catch (error) {
        if (error && error.code === '23505') {
            return res.status(409).json({
                message: 'Bạn đã chấm công vào ca này rồi (không thể check-in trùng)!',
                maLoi: 'ALREADY_CLOCKED_IN',
                code: 'ALREADY_CLOCKED_IN',
            });
        }
        console.error('Lỗi API Check-in:', error);
        res.status(500).json({ message: 'Lỗi máy chủ khi Check-in' });
    }
});

app.put('/api/nhansu/chamcong', kiemTraToken, async (req, res) => {
    if (!req.body) return res.status(400).json({ message: 'Dữ liệu gửi lên không được để trống!' });
    const {
        maPhanCa,
        kioskQrToken,
        checkoutLat,
        checkoutLng,
        checkinLat,
        checkinLng,
        branchId,
    } = req.body;
    const maNV = req.user.maNV;
    const tenantId = layTenantId(req);
    if (!maPhanCa) return res.status(400).json({ message: 'Thiếu mã phân ca (maPhanCa)!' });

    try {
        const clientIp = String(req.ip || req.socket?.remoteAddress || '').trim();
        const lat = checkoutLat ?? checkinLat ?? null;
        const lng = checkoutLng ?? checkinLng ?? null;

        const outcome = await pool.withTenant(tenantId, async (client) => {
            // 1. Áp dụng đủ xác thực 3 lớp (Kiosk QR 60s + GPS Geofencing / Wi-Fi IP cửa hàng) cho cả Check-out
            const sec = await verifyAttendanceSecurityLayers(client, {
                tenantId,
                maNV,
                vaiTro: req.user.vaiTro,
                branchId: branchId || req.user.branchId || req.user.maChiNhanh,
                maPhanCa,
                kioskQrToken,
                lat,
                lng,
                clientIp,
                actionType: 'CHECKOUT',
                reqIp: req.ip,
            });
            if (sec.forbidden) return { forbidden: sec.forbidden };

            // 2. Khóa ca + chấm công, tính giờ kết thúc ca qua đêm (+1 day nếu GioKetThuc <= GioBatDau)
            const caResult = await client.query(`
                SELECT pc.MaPhanCa, cc.MaChamCong, cc.ThoiGianCheckIn, cc.ThoiGianCheckOut,
                       COALESCE(cc.trangthai_chamcong, 'NORMAL') AS trangthai_chamcong,
                       clv.GioBatDau, clv.GioKetThuc,
                       CASE WHEN CURRENT_TIMESTAMP < (((pc.NgayLam + (CASE WHEN clv.GioKetThuc <= clv.GioBatDau THEN 1 ELSE 0 END)) + clv.GioKetThuc)::timestamp AT TIME ZONE '${VN_TZ}')
                            THEN ' - Về sớm' ELSE ' - Đủ giờ' END AS TinhTrangRa,
                       (CURRENT_TIMESTAMP > ((((pc.NgayLam + (CASE WHEN clv.GioKetThuc <= clv.GioBatDau THEN 1 ELSE 0 END)) + clv.GioKetThuc)::timestamp AT TIME ZONE '${VN_TZ}') + interval '4 hours')) AS is_expired_checkout,
                       (EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - cc.ThoiGianCheckIn)) / 3600.0) AS elapsed_hours
                  FROM PhanCa pc
                  JOIN CaLamViec clv ON pc.MaCa = clv.MaCa
                  LEFT JOIN ChamCong cc ON cc.MaPhanCa = pc.MaPhanCa
                 WHERE pc.MaPhanCa = $1
                   AND pc.MaNV = $2
                   AND COALESCE(pc.TenantId, 'DEFAULT') = $3
                 FOR UPDATE OF pc
            `, [maPhanCa, maNV, tenantId]);

            if (caResult.rows.length === 0) return { notFound: true };
            const row = caResult.rows[0];
            if (!row.machamcong || row.thoigiancheckout) {
                return { badRequest: 'Chưa Check-in hoặc ca này đã được Check-out từ trước!' };
            }

            // 3. Chặn tự check-out các ca quên check-out kéo dài quá 4h sau tan ca / 16h làm việc (chặn tự tính 72h!)
            if (
                row.trangthai_chamcong === 'MISSED_CLOCK_OUT' ||
                row.is_expired_checkout ||
                Number(row.elapsed_hours || 0) > 16
            ) {
                await client.query(
                    `UPDATE ChamCong
                        SET trangthai_chamcong = 'MISSED_CLOCK_OUT',
                            auto_flagged_at = COALESCE(auto_flagged_at, now()),
                            GhiChu = CASE WHEN COALESCE(GhiChu, '') LIKE '%MISSED_CLOCK_OUT%' THEN GhiChu ELSE COALESCE(GhiChu, '') || ' [MISSED_CLOCK_OUT]' END
                      WHERE MaChamCong = $1 AND ThoiGianCheckOut IS NULL`,
                    [row.machamcong]
                );
                await ghiAuditLog(client, {
                    tenantId,
                    maNV,
                    vaiTro: req.user.vaiTro,
                    hanhDong: 'HR_CHECKOUT_BLOCKED_EXPIRED',
                    doiTuong: 'CHAMCONG',
                    maDoiTuong: String(maPhanCa),
                    giaTriMoi: { elapsedHours: Math.round(Number(row.elapsed_hours || 0) * 100) / 100 },
                    lyDo: 'Từ chối tự Check-out ca quá hạn / treo dài bất thường (MISSED_CLOCK_OUT)',
                    ip: req.ip,
                    batBuoc: true,
                });
                return {
                    conflict: {
                        code: 'SHIFT_CHECKOUT_EXPIRED_MISSED',
                        message: 'Ca làm việc đã quá hạn tự check-out (> 4 giờ sau khi tan ca hoặc vượt 16 giờ). Vui lòng báo Quản lý chốt công thủ công!',
                    },
                };
            }

            const updateChamCong = await client.query(`
                UPDATE ChamCong
                SET ThoiGianCheckOut = CURRENT_TIMESTAMP,
                    GhiChu = COALESCE(GhiChu, '') || $1,
                    verify_method_out = $3,
                    checkout_lat = $4,
                    checkout_lng = $5
                WHERE MaChamCong = $2 AND ThoiGianCheckOut IS NULL
                RETURNING MaChamCong, ThoiGianCheckIn, ThoiGianCheckOut, GhiChu, verify_method_out, checkout_lat, checkout_lng,
                          ROUND((EXTRACT(EPOCH FROM (ThoiGianCheckOut - ThoiGianCheckIn)) / 3600.0)::numeric, 2) AS worked_hours
            `, [row.tinhtrangra, row.machamcong, sec.verifyMethod, sec.parsedLat, sec.parsedLng]);

            if (updateChamCong.rows.length === 0) {
                return { badRequest: 'Chưa Check-in hoặc ca này đã được Check-out từ trước!' };
            }

            await client.query('UPDATE PhanCa SET TrangThai = 2 WHERE MaPhanCa = $1', [maPhanCa]);
            return { chamCong: updateChamCong.rows[0] };
        });

        if (outcome.forbidden) return res.status(403).json(outcome.forbidden);
        if (outcome.notFound) return res.status(404).json({ message: 'Không tìm thấy ca làm việc hợp lệ!' });
        if (outcome.badRequest) return res.status(400).json({ message: outcome.badRequest });
        if (outcome.conflict) return res.status(409).json(outcome.conflict);

        res.json({ message: 'Check-out tan ca thành công!', chamCong: outcome.chamCong });
    } catch (error) {
        if (error instanceof LoiNghiepVu) {
            return res.status(error.status).json({ message: error.message });
        }
        console.error('Lỗi API Check-out:', error);
        res.status(400).json({ message: error.message || 'Lỗi máy chủ khi Check-out' });
    }
});

app.get('/api/nhansu/tinhluong', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    let { tuNgay, denNgay, thang, nam, luongTheoGio, donGiaGio, branchId = null } = req.query;
    const donGiaMacDinh = parseFloat(luongTheoGio ?? donGiaGio) || 25000;

    if ((!tuNgay || !denNgay) && thang && nam) {
        const y = Number(nam), m = Number(thang);
        const lastDay = new Date(y, m, 0).getDate();
        tuNgay = `${y}-${String(m).padStart(2, '0')}-01`;
        denNgay = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    }
    if (!tuNgay || !denNgay) {
        return res.status(400).json({ message: 'Vui lòng cung cấp tuNgay/denNgay hoặc thang/nam!' });
    }
    if (!isValidIsoDate(String(tuNgay)) || !isValidIsoDate(String(denNgay))) {
        return res.status(400).json({ message: 'tuNgay và denNgay phải đúng định dạng ngày YYYY-MM-DD hợp lệ!' });
    }
    const cleanBranch = branchId ? String(branchId).trim() : null;

    try {
        const result = await qTenant(req, `
            WITH ot_agg AS (
                SELECT ot.ma_nv,
                       COALESCE(SUM(ot.ot_hours), 0)::numeric AS tong_gio_ot,
                       COALESCE(SUM(ot.ot_pay + ot.night_allowance), 0)::numeric AS tong_tien_ot
                  FROM public.payroll_ot_logs ot
                 WHERE ot.tenant_id = $4
                   AND ot.work_date BETWEEN $1::date AND $2::date
                   AND ($5::text IS NULL OR COALESCE(ot.branch_id, 'DEFAULT') = $5)
                 GROUP BY ot.ma_nv
            ),
            tip_agg AS (
                SELECT d.ma_nv,
                       COALESCE(SUM(d.allocated_amount), 0)::numeric AS tong_tien_tip
                  FROM public.tip_pool_distributions d
                  JOIN public.tip_pool_entries e
                    ON e.id = d.tip_pool_id
                   AND e.tenant_id = d.tenant_id
                 WHERE d.tenant_id = $4
                   AND e.status = 'DISTRIBUTED'
                   AND e.business_date BETWEEN $1::date AND $2::date
                   AND ($5::text IS NULL OR COALESCE(e.branch_id, 'DEFAULT') = $5)
                 GROUP BY d.ma_nv
            )
            SELECT nv.MaNV, nv.TenNV, nv.VaiTro,
                   COALESCE(
                       NULLIF((to_jsonb(nv)->>'mucluongtheogio')::numeric, 0),
                       NULLIF((to_jsonb(nv)->>'mucluonggio')::numeric, 0),
                       $3
                   ) AS MucLuongApDung,
                   COUNT(cc.MaChamCong) AS SoCaHoanThanh,
                   ROUND(COALESCE(SUM(
                       LEAST(16, GREATEST(0, EXTRACT(EPOCH FROM (cc.ThoiGianCheckOut - cc.ThoiGianCheckIn)) / 3600))
                   ), 0)::numeric, 2) AS TongSoGio,
                   COALESCE(MAX(ot.tong_gio_ot), 0) AS TongGioOT,
                   COALESCE(MAX(ot.tong_tien_ot), 0) AS TongTienOT,
                   COALESCE(MAX(tp.tong_tien_tip), 0) AS TongTienTip
            FROM NhanVien nv
            LEFT JOIN PhanCa pc ON nv.MaNV = pc.MaNV
                 AND pc.NgayLam BETWEEN $1 AND $2
                 AND COALESCE(pc.TenantId, 'DEFAULT') = $4
            LEFT JOIN ChamCong cc ON pc.MaPhanCa = cc.MaPhanCa
                 AND cc.ThoiGianCheckIn IS NOT NULL AND cc.ThoiGianCheckOut IS NOT NULL
                 AND cc.ThoiGianCheckOut >= cc.ThoiGianCheckIn
                 AND COALESCE(cc.trangthai_chamcong, 'NORMAL') IN ('NORMAL', 'MANUAL_ADJUSTED')
            LEFT JOIN ot_agg ot ON ot.ma_nv = nv.MaNV
            LEFT JOIN tip_agg tp ON tp.ma_nv = nv.MaNV
            WHERE COALESCE(nv.TenantId, 'DEFAULT') = $4
              AND ($5::text IS NULL OR COALESCE(NULLIF(to_jsonb(nv)->>'branchid', ''), 'DEFAULT') = $5)
              AND (
                  nv.TrangThaiLamViec = TRUE
                  OR EXISTS (
                      SELECT 1 FROM PhanCa pc2
                       WHERE pc2.MaNV = nv.MaNV
                         AND pc2.NgayLam BETWEEN $1 AND $2
                         AND COALESCE(pc2.TenantId, 'DEFAULT') = $4
                  )
                  OR ot.ma_nv IS NOT NULL
                  OR tp.ma_nv IS NOT NULL
              )
            GROUP BY nv.MaNV, nv.TenNV, nv.VaiTro, (to_jsonb(nv)->>'mucluongtheogio'), (to_jsonb(nv)->>'mucluonggio'), ot.ma_nv, tp.ma_nv
            ORDER BY nv.MaNV ASC
        `, [tuNgay, denNgay, donGiaMacDinh, tenantId, cleanBranch]);

        const bangLuong = result.rows.map((row) => {
            const tongGio = parseFloat(row.tongsogio || 0);
            const mucLuong = parseFloat(row.mucluongapdung || 0);
            const luongCoBan = Math.round(tongGio * mucLuong);
            const tongGioOT = parseFloat(row.tonggioot || 0);
            const tongTienOT = Math.round(Number(row.tongtienot || 0));
            const tongTienTip = Math.round(Number(row.tongtientip || 0));
            const tongLuong = luongCoBan + tongTienOT + tongTienTip;
            return {
                maNV: row.manv,
                tenNV: row.tennv,
                vaiTro: row.vaitro,
                soCaHoanThanh: parseInt(row.socahoanthanh, 10),
                tongSoGio: tongGio,
                luongTheoGio: mucLuong,
                luongCoBan,
                tongGioOT,
                tongTienOT,
                tongTienTip,
                tongLuong,
            };
        });
        res.json({ tuNgay, denNgay, branchId: cleanBranch, bangLuong });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Tính lương:');
    }
});

app.get('/api/nhansu/phancacuatoi', kiemTraToken, async (req, res) => {
    const maNV = req.user.maNV;
    const tenantId = layTenantId(req);
    const { ngayLam } = req.query;
    try {
        const ngayTruyVan = parseOptionalIsoDate(ngayLam, 'ngayLam', LoiNghiepVu) || ngayHomNayVN();
        const result = await qTenant(req, `
            SELECT pc.MaPhanCa, pc.MaCa, clv.TenCa, clv.GioBatDau, clv.GioKetThuc, TO_CHAR(pc.NgayLam, 'YYYY-MM-DD') AS NgayLam, pc.TrangThai
            FROM PhanCa pc
            JOIN CaLamViec clv ON pc.MaCa = clv.MaCa
            LEFT JOIN ChamCong cc ON cc.MaPhanCa = pc.MaPhanCa
            WHERE pc.MaNV = $1
              AND COALESCE(pc.TenantId, 'DEFAULT') = $3
              AND (
                  pc.NgayLam = $2::date
                  OR (
                      $4::boolean = TRUE
                      AND pc.NgayLam = ($2::date - 1)
                      AND clv.GioKetThuc <= clv.GioBatDau
                      AND (
                          (cc.MaChamCong IS NOT NULL AND cc.ThoiGianCheckOut IS NULL AND COALESCE(cc.trangthai_chamcong, 'NORMAL') = 'NORMAL')
                          OR CURRENT_TIMESTAMP <= (((pc.NgayLam + 1) + clv.GioKetThuc)::timestamp AT TIME ZONE '${VN_TZ}')
                      )
                  )
              )
            ORDER BY pc.NgayLam DESC, clv.GioBatDau ASC
        `, [maNV, ngayTruyVan, tenantId, !ngayLam]);

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Không tìm thấy lịch phân ca nào cho nhân viên ${maNV} vào ngày ${ngayTruyVan}` });
        }
        res.json({ ngayLam: ngayTruyVan, danhSachPhanCa: result.rows });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Tra cứu phân ca:');
    }
});


// ==========================================
// [v2] DANH MỤC CHO TRANG QUẢN TRỊ
// ==========================================
app.get('/api/nhansu/nhanvien', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    try {
        const r = await qTenant(
            req,
            `SELECT MaNV, TenNV, TenDangNhap, VaiTro,
                    COALESCE((to_jsonb(NhanVien)->>'mucluongtheogio')::numeric, (to_jsonb(NhanVien)->>'mucluonggio')::numeric, 0) AS MucLuongTheoGio,
                    TrangThaiLamViec,
                    (PinHash IS NOT NULL AND PinHash <> '') AS DaDatPin,
                    to_jsonb(NhanVien)->>'email' AS Email,
                    to_jsonb(NhanVien)->>'sodienthoai' AS SoDienThoai,
                    to_jsonb(NhanVien)->>'lastloginat' AS LastLoginAt,
                    COALESCE((to_jsonb(NhanVien)->'permissionsoverride')::jsonb, '{}'::jsonb) AS PermissionsOverride
               FROM NhanVien WHERE COALESCE(TenantId, 'DEFAULT') = $1 ORDER BY MaNV`,
            [tenantId]
        );
        res.json(r.rows.map((n) => {
            const perms = n.permissionsoverride && typeof n.permissionsoverride === 'object' ? n.permissionsoverride : {};
            return {
                maNV: n.manv,
                tenNV: n.tennv,
                tenDangNhap: n.tendangnhap,
                email: n.email || null,
                soDienThoai: n.sodienthoai || null,
                lastLoginAt: n.lastloginat || null,
                vaiTro: n.vaitro,
                mucLuongTheoGio: Number(n.mucluongtheogio),
                trangThaiLamViec: n.trangthailamviec,
                daDatPin: Boolean(n.dadatpin),
                laCaTruong: Boolean(perms.isShiftSupervisor),
                permissionsOverride: perms,
            };
        }));
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Danh sách nhân viên:');
    }
});

// [P1 - Granular RBAC & Shift Supervisor] Phong/Gỡ Ca trưởng hoặc tinh chỉnh quyền hạn chi tiết (PermissionsOverride)
const ALLOWED_OVERRIDE_PERM_KEYS = new Set([
    'isShiftSupervisor',
    'order.item.void_approve',
    'order.refund.approve',
    'order.discount.apply',
    'order.reprint_receipt',
    'shift.cash_payout.approve',
    'shift.view_x_report',
    'inventory.stocktake',
    'inventory.stock.read',
    'inventory.view_system_stock',
    'report.view_profit',
    'staff.manage_payroll',
]);

app.put('/api/nhansu/nhanvien/:maNV/quyen', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    const { maNV } = req.params;
    const { isShiftSupervisor, permissionsOverride = {} } = req.body || {};

    if (permissionsOverride !== null && typeof permissionsOverride !== 'object') {
        return res.status(400).json({ message: 'permissionsOverride phải là object hợp lệ!' });
    }
    if (Array.isArray(permissionsOverride)) {
        return res.status(400).json({ message: 'permissionsOverride không được là mảng!' });
    }

    const sanitizedOverrides = {};
    for (const [k, v] of Object.entries(permissionsOverride || {})) {
        if (!ALLOWED_OVERRIDE_PERM_KEYS.has(k)) {
            return res.status(400).json({
                code: 'INVALID_PERMISSION_KEY',
                message: `Khóa phân quyền "${k}" không nằm trong danh sách cho phép!`,
            });
        }
        if (typeof v !== 'boolean') {
            return res.status(400).json({
                code: 'INVALID_PERMISSION_VALUE',
                message: `Giá trị của quyền "${k}" phải là boolean (true/false)!`,
            });
        }
        sanitizedOverrides[k] = v;
    }

    try {
        const updated = await pool.withTenant(tenantId, async (client) => {
            const curRes = await client.query(
                `SELECT MaNV, TenNV, VaiTro,
                        COALESCE((to_jsonb(NhanVien)->'permissionsoverride')::jsonb, '{}'::jsonb) AS PermissionsOverride
                   FROM NhanVien
                  WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $2
                  FOR UPDATE`,
                [maNV, tenantId]
            );
            if (curRes.rows.length === 0) return null;
            const cur = curRes.rows[0];
            const prevPerms = cur.permissionsoverride && typeof cur.permissionsoverride === 'object' ? cur.permissionsoverride : {};

            let nextPerms = {
                ...prevPerms,
                ...sanitizedOverrides,
            };
            if (isShiftSupervisor !== undefined) {
                const flag = Boolean(isShiftSupervisor);
                nextPerms = {
                    ...nextPerms,
                    isShiftSupervisor: flag,
                    'order.item.void_approve': flag,
                    'order.refund.approve': flag,
                    'shift.cash_payout.approve': flag,
                    'inventory.stocktake': flag,
                    'report.view_profit': false,
                    'staff.manage_payroll': false,
                };
            }

            const wasDowngraded = Object.keys(prevPerms).some(
                (k) => prevPerms[k] === true && nextPerms[k] !== true
            );

            await client.query(
                `UPDATE NhanVien
                    SET PermissionsOverride = $2::jsonb
                  WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $3`,
                [maNV, JSON.stringify(nextPerms), tenantId]
            );

            await ghiAuditLog(client, {
                tenantId,
                maNV: req.user.maNV,
                vaiTro: req.user.vaiTro,
                hanhDong: 'STAFF_PERMISSIONS_UPDATED',
                doiTuong: 'NHANVIEN',
                maDoiTuong: maNV,
                giaTriCu: prevPerms,
                giaTriMoi: nextPerms,
                lyDo: nextPerms.isShiftSupervisor
                    ? `Phong Ca trưởng (Shift Supervisor) cho ${cur.tennv}`
                    : `Cập nhật quyền chi tiết cho ${cur.tennv}`,
                ip: req.ip,
                batBuoc: true,
            });

            return {
                maNV: cur.manv,
                tenNV: cur.tennv,
                vaiTro: Number(cur.vaitro),
                laCaTruong: Boolean(nextPerms.isShiftSupervisor),
                permissionsOverride: nextPerms,
                wasDowngraded,
            };
        });
        if (!updated) return res.status(404).json({ message: 'Không tìm thấy nhân viên thuộc quán này!' });

        // Thu hồi ngay toàn bộ phiên JWT, Refresh Token, Redis Cache và WebSocket khi hạ/tước quyền
        if (updated.wasDowngraded) {
            await pool.query('SELECT public.fn_bump_staff_token_version($1, $2)', [tenantId, maNV]).catch(() => {});
            await pool.query('SELECT public.fn_revoke_staff_refresh_tokens($1, $2)', [tenantId, maNV]).catch(() => {});
            if (typeof xoaCacheTrangThaiNV === 'function') {
                await Promise.resolve(xoaCacheTrangThaiNV(maNV, tenantId)).catch(() => {});
            }
            if (io) {
                io.in(`t:${tenantId}:user:${maNV}`).disconnectSockets(true);
            }
        }

        const { wasDowngraded: _ignored, ...payload } = updated;
        res.json({
            message: updated.laCaTruong
                ? `🎖️ Đã phong Ca trưởng (Shift Supervisor) cho "${updated.tenNV}" (được duyệt PIN hủy món/hoàn tiền/chi >50k, ẩn báo cáo lãi lỗ)!`
                : `Đã cập nhật phân quyền chi tiết cho "${updated.tenNV}"!`,
            ...payload,
        });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Cập nhật quyền nhân viên:');
    }
});

// [P0] Tạo nhân viên mới thuộc Tenant hiện tại (hỗ trợ username riêng theo từng quán + Email/SĐT tùy chọn)
app.post('/api/nhansu/nhanvien', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    const { tenNV, tenDangNhap, matKhau, vaiTro = 4, mucLuongTheoGio = 28000, email = '', soDienThoai = '' } = req.body || {};
    const cleanName = String(tenNV || '').trim();
    const cleanUser = String(tenDangNhap || '').trim().toLowerCase();
    const cleanPass = String(matKhau || '');
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = String(soDienThoai || '').replace(/[^0-9+]/g, '').trim();
    const cleanPhoneDigits = cleanPhone.replace(/[^0-9]/g, '');
    const roleNum = Number(vaiTro);

    if (cleanName.length < 2) return res.status(400).json({ message: 'Vui lòng nhập họ tên nhân viên!' });
    if (!/^[a-z0-9_.-]{3,32}$/.test(cleanUser)) {
        return res.status(400).json({ message: 'Tên đăng nhập dài 3–32 ký tự (chỉ chữ thường, số, ., _, -)!' });
    }
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
        return res.status(400).json({ message: 'Email không đúng định dạng!' });
    }
    if (cleanPhone && (cleanPhoneDigits.length < 9 || cleanPhoneDigits.length > 15)) {
        return res.status(400).json({ message: 'Số điện thoại phải gồm 9–15 chữ số!' });
    }
    if (cleanPass.length < 6 || cleanPass.length > 128) {
        return res.status(400).json({ message: 'Mật khẩu nhân viên phải từ 6 ký tự trở lên!' });
    }
    if (![1, 2, 3, 4].includes(roleNum)) {
        return res.status(400).json({ message: 'Vai trò không hợp lệ (1 Quản lý | 2 Pha chế | 3 Phục vụ | 4 Thu ngân)!' });
    }

    try {
        // [Phân hệ 7/9] Kiểm tra trùng username theo PHẠM VI TỪNG TENANT (Quán A và Quán B đều tạo được "thungan1")
        let usernameDup = false;
        try {
            const fnDup = await pool.query('SELECT public.fn_tenant_username_exists($1, $2) AS exists', [tenantId, cleanUser]);
            usernameDup = fnDup.rows[0]?.exists === true;
        } catch {
            try {
                const fnDup2 = await pool.query('SELECT public.fn_username_exists($1, $2) AS exists', [cleanUser, tenantId]);
                usernameDup = fnDup2.rows[0]?.exists === true;
            } catch {
                const dup = await pool.queryTenant(
                    tenantId,
                    `SELECT 1 FROM NhanVien WHERE COALESCE(TenantId, 'DEFAULT') = $2 AND LOWER(TenDangNhap) = $1 LIMIT 1`,
                    [cleanUser, tenantId]
                );
                usernameDup = dup.rows.length > 0;
            }
        }
        if (usernameDup) {
            return res.status(409).json({ message: `Tên đăng nhập "${cleanUser}" đã tồn tại trong quán này!` });
        }

        if (cleanEmail || cleanPhoneDigits.length >= 9) {
            try {
                const cRes = await pool.query(
                    'SELECT email_exists, phone_exists FROM public.fn_contact_exists($1, $2, $3)',
                    [cleanEmail || null, cleanPhoneDigits || null, tenantId]
                );
                if (cRes.rows[0]?.email_exists) {
                    return res.status(409).json({ message: `Email "${cleanEmail}" đã được sử dụng!` });
                }
                if (cRes.rows[0]?.phone_exists) {
                    return res.status(409).json({ message: `Số điện thoại "${cleanPhone}" đã được sử dụng!` });
                }
            } catch {
                // ignore if Migration 020 not yet applied
            }
        }

        const prefix = req.user.maTienTo && tenantId !== 'DEFAULT' ? `${req.user.maTienTo}_` : '';
        const maNV = `${prefix}NV${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const hashed = await hashPassword(cleanPass);

        await pool.withTenant(tenantId, async (client) => {
            await client.query('SAVEPOINT sp_create_staff_ext');
            try {
                await client.query(
                    `INSERT INTO NhanVien (MaNV, TenNV, VaiTro, TenDangNhap, Email, SoDienThoai, MatKhauHash, MucLuongTheoGio, TrangThaiLamViec, TenantId)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)`,
                    [maNV, cleanName, roleNum, cleanUser, cleanEmail || null, cleanPhone || null, hashed, Math.max(0, Number(mucLuongTheoGio) || 0), tenantId]
                );
                await client.query('RELEASE SAVEPOINT sp_create_staff_ext');
            } catch (insErr) {
                await client.query('ROLLBACK TO SAVEPOINT sp_create_staff_ext');
                if (insErr.code === '23505') throw insErr;
                await client.query(
                    `INSERT INTO NhanVien (MaNV, TenNV, VaiTro, TenDangNhap, Email, SoDienThoai, MatKhauHash, MucLuongGio, TrangThaiLamViec, TenantId)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)`,
                    [maNV, cleanName, roleNum, cleanUser, cleanEmail || null, cleanPhone || null, hashed, Math.max(0, Number(mucLuongTheoGio) || 0), tenantId]
                );
            }
            await ghiAuditLog(client, {
                tenantId,
                maNV: req.user.maNV,
                vaiTro: req.user.vaiTro,
                hanhDong: 'STAFF_CREATED',
                doiTuong: 'NHANVIEN',
                maDoiTuong: maNV,
                giaTriMoi: { tenNV: cleanName, tenDangNhap: cleanUser, email: cleanEmail || null, soDienThoai: cleanPhone || null, vaiTro: roleNum },
                ip: req.ip,
                batBuoc: true,
            });
        });
        res.status(201).json({ message: `Đã tạo tài khoản nhân viên "${cleanName}" thành công!`, maNV });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ message: `Tên đăng nhập, Email hoặc SĐT đã tồn tại!` });
        guiLoi(res, error, 'Lỗi API Tạo nhân viên:');
    }
});

// [P0] Khóa / Mở khóa nhân viên — thu hồi hiệu lực JWT ngay lập tức!
app.put('/api/nhansu/nhanvien/:maNV/trangthai', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    const { maNV } = req.params;
    const trangThaiLamViec = Boolean(req.body?.trangThaiLamViec);

    if (String(maNV) === String(req.user.maNV) && !trangThaiLamViec) {
        return res.status(400).json({ message: 'Không thể tự khóa tài khoản Quản lý đang đăng nhập!' });
    }
    try {
        const nvRow = await pool.withTenant(tenantId, async (client) => {
            const r = await client.query(
                `UPDATE NhanVien
                    SET TrangThaiLamViec = $2
                  WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $3
                  RETURNING MaNV, TenNV, TrangThaiLamViec`,
                [maNV, trangThaiLamViec, tenantId]
            );
            if (r.rows.length === 0) return null;
            await ghiAuditLog(client, {
                tenantId,
                maNV: req.user.maNV,
                vaiTro: req.user.vaiTro,
                hanhDong: 'STAFF_STATUS_CHANGED',
                doiTuong: 'NHANVIEN',
                maDoiTuong: maNV,
                giaTriMoi: { tenNV: r.rows[0].tennv, trangThaiLamViec },
                ip: req.ip,
                batBuoc: true,
            });
            return r.rows[0];
        });
        if (!nvRow) return res.status(404).json({ message: 'Không tìm thấy nhân viên thuộc quán này!' });

        xoaCacheTrangThaiNV(maNV, tenantId); // Thu hồi ngay phiên JWT đang hoạt động (không chờ hết hạn)
        if (!trangThaiLamViec) {
            // Tăng token_version + Thu hồi toàn bộ Refresh Token của nhân viên bị khóa ngay lập tức
            await pool.query('SELECT public.fn_bump_staff_token_version($1, $2)', [tenantId, maNV]).catch(() => {});
            await pool.query('SELECT public.fn_revoke_staff_refresh_tokens($1, $2)', [tenantId, maNV]).catch(() => {});
            // [Wave 3A — P1-03] Đẩy ngay kết nối Socket.IO đúng tenant (t:{tenantId}:user:{maNV})
            io.in(`t:${tenantId}:user:${maNV}`).disconnectSockets(true);
        }
        res.json({
            message: trangThaiLamViec ? `Đã mở khóa tài khoản ${nvRow.tennv}!` : `Đã khóa ngay tài khoản ${nvRow.tennv}!`,
            maNV,
            trangThaiLamViec,
        });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Khóa/Mở nhân viên:');
    }
});

// [P0] Đặt lại mật khẩu nhân viên (Quản lý)
app.put('/api/nhansu/nhanvien/:maNV/matkhau', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    const { maNV } = req.params;
    const matKhauMoi = String(req.body?.matKhauMoi || '');
    if (matKhauMoi.length < 6 || matKhauMoi.length > 128) {
        return res.status(400).json({ message: 'Mật khẩu mới phải từ 6 đến 128 ký tự!' });
    }
    try {
        const hashed = await hashPassword(matKhauMoi);
        const nvRow = await pool.withTenant(tenantId, async (client) => {
            const r = await client.query(
                "UPDATE NhanVien SET MatKhauHash = $2 WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $3 RETURNING MaNV, TenNV",
                [maNV, hashed, tenantId]
            );
            if (r.rows.length === 0) return null;
            await ghiAuditLog(client, {
                tenantId,
                maNV: req.user.maNV,
                vaiTro: req.user.vaiTro,
                hanhDong: 'STAFF_PASSWORD_RESET',
                doiTuong: 'NHANVIEN',
                maDoiTuong: maNV,
                ip: req.ip,
                batBuoc: true,
            });
            return r.rows[0];
        });
        if (!nvRow) return res.status(404).json({ message: 'Không tìm thấy nhân viên!' });
        await pool.query('SELECT public.fn_bump_staff_token_version($1, $2)', [tenantId, maNV]).catch(() => {});
        await pool.query('SELECT public.fn_revoke_staff_refresh_tokens($1, $2)', [tenantId, maNV]).catch(() => {});
        xoaCacheTrangThaiNV(maNV, tenantId);
        io.in(`t:${tenantId}:user:${maNV}`).disconnectSockets(true);
        res.json({ message: `Đã đặt lại mật khẩu cho ${nvRow.tennv}!` });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Đặt lại mật khẩu:');
    }
});

// [P0] Đặt mã PIN duyệt nhanh (4-6 chữ số) cho Quản lý để duyệt hủy món sau in tạm tính / hao hụt ngay tại quầy POS
app.put('/api/nhansu/nhanvien/:maNV/pin', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    const { maNV } = req.params;
    const pin = String(req.body?.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
        return res.status(400).json({ message: 'Mã PIN Quản lý phải gồm từ 4 đến 6 chữ số!' });
    }
    try {
        const hashed = await hashPassword(pin);
        const nvRow = await pool.withTenant(tenantId, async (client) => {
            const r = await client.query(
                "UPDATE NhanVien SET PinHash = $2 WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $3 RETURNING MaNV, TenNV",
                [maNV, hashed, tenantId]
            );
            if (r.rows.length === 0) return null;
            await ghiAuditLog(client, {
                tenantId,
                maNV: req.user.maNV,
                vaiTro: req.user.vaiTro,
                hanhDong: 'MANAGER_PIN_UPDATED',
                doiTuong: 'NHANVIEN',
                maDoiTuong: maNV,
                ip: req.ip,
                batBuoc: true,
            });
            return r.rows[0];
        });
        if (!nvRow) return res.status(404).json({ message: 'Không tìm thấy nhân viên!' });
        res.json({ message: `Đã thiết lập mã PIN duyệt nhanh cho ${nvRow.tennv}!` });
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Đặt mã PIN Quản lý:');
    }
});

app.get('/api/nhansu/ca', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const tenantId = layTenantId(req);
    try {
        const r = await qTenant(
            req,
            "SELECT MaCa, TenCa, GioBatDau, GioKetThuc FROM CaLamViec WHERE COALESCE(TenantId, 'DEFAULT') = $1 ORDER BY GioBatDau, MaCa",
            [tenantId]
        );
        res.json(r.rows.map((c) => ({ maCa: c.maca, tenCa: c.tenca, gioBatDau: c.giobatdau, gioKetThuc: c.gioketthuc })));
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Danh sách ca làm việc:');
    }
});

// Lịch phân ca + trạng thái chấm công: ?tuNgay=YYYY-MM-DD&denNgay=YYYY-MM-DD (cô lập TenantId)
app.get('/api/nhansu/phanca', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
    const { tuNgay, denNgay } = req.query;
    const tenantId = layTenantId(req);
    if (!tuNgay || !denNgay) return res.status(400).json({ message: 'Vui lòng cung cấp tham số tuNgay và denNgay (YYYY-MM-DD)!' });
    if (!isValidIsoDate(String(tuNgay)) || !isValidIsoDate(String(denNgay))) {
        return res.status(400).json({ message: 'tuNgay và denNgay phải đúng định dạng ngày YYYY-MM-DD hợp lệ!' });
    }
    try {
        const r = await qTenant(
            req,
            `SELECT pc.MaPhanCa, pc.MaNV, nv.TenNV, nv.VaiTro, pc.MaCa, clv.TenCa, clv.GioBatDau, clv.GioKetThuc,
                    TO_CHAR(pc.NgayLam, 'YYYY-MM-DD') AS NgayLam, pc.TrangThai, cc.ThoiGianCheckIn, cc.ThoiGianCheckOut
               FROM PhanCa pc
               JOIN NhanVien nv ON nv.MaNV = pc.MaNV
               JOIN CaLamViec clv ON clv.MaCa = pc.MaCa
               LEFT JOIN ChamCong cc ON cc.MaPhanCa = pc.MaPhanCa
              WHERE pc.NgayLam BETWEEN $1 AND $2
                AND COALESCE(nv.TenantId, 'DEFAULT') = $3
              ORDER BY pc.NgayLam, clv.GioBatDau, nv.TenNV`,
            [tuNgay, denNgay, tenantId]
        );
        res.json(r.rows.map((p) => ({
            maPhanCa: p.maphanca,
            maNV: p.manv,
            tenNV: p.tennv,
            vaiTro: p.vaitro,
            maCa: p.maca,
            tenCa: p.tenca,
            gioBatDau: p.giobatdau,
            gioKetThuc: p.gioketthuc,
            ngayLam: p.ngaylam,
            trangThai: p.trangthai, // 1 đã xếp, 2 hoàn thành, 3 vắng
            checkIn: p.thoigiancheckin,
            checkOut: p.thoigiancheckout,
        })));
    } catch (error) {
        guiLoi(res, error, 'Lỗi API Lịch phân ca:');
    }
});


    return {
        resolveBranchKioskConfig,
        ganCoMissedClockOutChoTenant,
    };
}

module.exports = { registerHrDomain };
