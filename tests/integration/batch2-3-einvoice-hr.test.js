'use strict';

/**
 * Batch 2.3 — E-Invoice Tenant Isolation / Outbox & HR 3-Layer / Overnight Shift Suite
 *
 * Chạy trên PostgreSQL sạch (app_runtime NOBYPASSRLS + FORCE RLS) + Express Server thật:
 *   - FS-029 (A3-009): Tách MST/Token HĐĐT hoàn toàn theo TenantId; mô hình Outbox 2 pha
 *     loại bỏ HTTP khỏi DB Transaction giữ FOR UPDATE.
 *   - FS-030 (A3-010): Bắn 5 request xuất HĐĐT đồng thời -> chỉ sinh đúng 1 HĐĐT;
 *     chặn đơn chưa thanh toán / đã hủy; cấm override provider; Rate Limit cổng công khai 429.
 *   - FS-034 (A3-024): Check-out HR bắt buộc 3 lớp (Kiosk QR <= 60s + GPS/IP), chặn lấy QR từ xa,
 *     chặn tự check-out ca treo 72h (MISSED_CLOCK_OUT), và chuẩn hóa logic ca qua đêm 22:00-06:00.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const dotenv = require('dotenv');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const envTestPath = path.join(BACKEND_ROOT, '.env.test');
if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath, override: true, quiet: true });
} else {
    dotenv.config({ quiet: true });
}

const RUNTIME_DB_URL = String(process.env.TEST_APP_RUNTIME_URL || process.env.APP_RUNTIME_DATABASE_URL || '').trim();
const MIGRATION_DB_URL = String(process.env.MIGRATION_DATABASE_URL || '').trim();
if (!RUNTIME_DB_URL) throw new Error('[Batch2.3] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch2.3] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
// Cố tình gán biến môi trường toàn cục để chứng minh Tenant khác không được dùng ké!
process.env.MISA_EINVOICE_TAX_CODE = '0311111111_GLOBAL_LEAK';
process.env.MISA_EINVOICE_TOKEN = 'GLOBAL_TOKEN_DO_NOT_USE';
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch2_3_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const {
    generateKioskQrToken,
    isShiftDatetimeOverlapping,
    calculateLateMinutes,
} = require('../../modules/hrAntiFraudService');
const { todayDateVN } = require('../../modules/inventoryCogsPhase4Engine');
const serverMod = require('../../server');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_A = `T_B23A_${RUN_TAG}`;
const TENANT_B = `T_B23B_${RUN_TAG}`;
const BRANCH_A = `${TENANT_A}_MAIN`;
const BRANCH_A2 = `${TENANT_A}_CN02`;
const BRANCH_B = `${TENANT_B}_MAIN`;

const MGR_A_USER = `b23_mgra_${RUN_TAG.toLowerCase()}`;
const CSH_A_USER = `b23_csha_${RUN_TAG.toLowerCase()}`;
const MGR_B_USER = `b23_mgrb_${RUN_TAG.toLowerCase()}`;
const STAFF_PASS = 'StaffPass@2026';

async function api(baseUrl, method, urlPath, token, body = undefined) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { status: res.status, json, text, headers: res.headers };
}

describe('Batch 2.3 — E-Invoice Outbox Isolation & HR 3-Layer Overnight Suite', () => {
    let migPool;
    let baseUrl;
    let mockMisaServer;
    let mockMisaUrl;
    const misaCalls = [];

    let mgrAToken;
    let cshAToken;
    let mgrBToken;
    let mgrAMaNV;
    let cshAMaNV;
    let mgrBMaNV;

    const KIOSK_SECRET_A = `kiosk_secret_${RUN_TAG}`;
    const MON_A = `MON_B23_${RUN_TAG}`;
    const MON_B = `MON_B23B_${RUN_TAG}`;
    const CA_NGAY = `CAN_${RUN_TAG.slice(-6)}`;
    const CA_LIVE = `CAL_${RUN_TAG.slice(-6)}`;
    const CA_DEM = `CAD_${RUN_TAG.slice(-6)}`;
    const CA_SANG_SOM = `CAS_${RUN_TAG.slice(-6)}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        migPool = createMigrationPool();
        const migCheck = await migPool.query(`SELECT version FROM public.schema_migrations WHERE version = '049'`);
        assert.equal(migCheck.rows.length, 1, 'Migration 049 phải đã chạy trên DB test sạch!');

        // Dựng Mock MISA HTTP server cục bộ có độ trễ 150ms để chứng minh HTTP chạy ngoài DB Transaction
        mockMisaServer = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (chunk) => { raw += chunk; });
            req.on('end', () => {
                let parsed = {};
                try { parsed = JSON.parse(raw || '{}'); } catch {}
                misaCalls.push({
                    url: req.url,
                    auth: req.headers.authorization || '',
                    body: parsed,
                });
                setTimeout(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        InvSeries: parsed.InvSeries || '1C26MTT',
                        InvNo: String(1000 + misaCalls.length).padStart(7, '0'),
                        TransactionID: `MISA-TX-${misaCalls.length}-${RUN_TAG}`,
                    }));
                }, 150);
            });
        });
        await new Promise((resolve) => mockMisaServer.listen(0, '127.0.0.1', resolve));
        mockMisaUrl = `http://127.0.0.1:${mockMisaServer.address().port}`;

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        const slugA = `slug-b23a-${RUN_TAG.toLowerCase()}`;
        const slugB = `slug-b23b-${RUN_TAG.toLowerCase()}`;
        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES
                ($1, $2, 'Quán Batch 2.3 A', $3, 'ENTERPRISE', 'ACTIVE', now() + interval '30 days', '{"einvoice":true,"hr":true}'::jsonb),
                ($4, $5, 'Quán Batch 2.3 B', $6, 'ENTERPRISE', 'ACTIVE', now() + interval '30 days', '{"einvoice":true,"hr":true}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_A, `B3A${RUN_TAG.slice(0, 3)}`, slugA, TENANT_B, `B3B${RUN_TAG.slice(0, 3)}`, slugB]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh
                (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai,
                 kiosk_hmac_secret, geo_lat, geo_lng, geofence_radius_m, allowed_public_ips)
             VALUES
                ($1, $4, 'CN01', 'CN Chính A', 'DEFAULT', TRUE, 'ACTIVE', $5, 10.7769, 106.7008, 50, '{}'::text[]),
                ($2, $4, 'CN02', 'CN Từ Xa A2', 'DEFAULT', FALSE, 'ACTIVE', $5, 10.7769, 106.7008, 50, ARRAY['203.0.113.10']),
                ($3, $6, 'CN01', 'CN Chính B', 'DEFAULT', TRUE, 'ACTIVE', NULL, NULL, NULL, 50, '{}'::text[])
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A, BRANCH_A2, BRANCH_B, TENANT_A, KIOSK_SECRET_A, TENANT_B]
        );

        mgrAMaNV = `NVM_A_${RUN_TAG.slice(0, 8)}`;
        cshAMaNV = `NVC_A_${RUN_TAG.slice(0, 8)}`;
        mgrBMaNV = `NVM_B_${RUN_TAG.slice(0, 8)}`;
        const pwHash = await hashPassword(STAFF_PASS);

        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, vaitro, mucluonggio, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'Quản lý A', $2, $3, 1, 50000, TRUE, $6, $7),
                    ($4, 'Thu ngân A', $5, $3, 4, 30000, TRUE, $6, $7)
                 ON CONFLICT (manv) DO NOTHING`,
                [mgrAMaNV, MGR_A_USER, pwHash, cshAMaNV, CSH_A_USER, TENANT_A, BRANCH_A]
            );
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid)
                 VALUES ($1, 'Espresso B23', 'Cà phê', TRUE, FALSE, $2)
                 ON CONFLICT (mamon) DO NOTHING`,
                [MON_A, TENANT_A]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban) VALUES ($1, 'M', 50000)
                 ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
                [MON_A]
            );
            const vnNowDate = new Date(Date.now() + 7 * 3600_000);
            const curH = vnNowDate.getUTCHours();
            const liveStartH = Math.max(0, curH - 1);
            const liveEndH = Math.min(23, curH + 3);
            const liveStartStr = `${String(liveStartH).padStart(2, '0')}:00`;
            const liveEndStr = liveEndH > liveStartH ? `${String(liveEndH).padStart(2, '0')}:59` : '23:59';

            await client.query(
                `INSERT INTO public.calamviec (maca, tenca, giobatdau, gioketthuc, tenantid)
                 VALUES
                    ($1, 'Ca Ngày Test', '08:00', '16:00', $4),
                    ($2, 'Ca Đêm Qua Đêm', '22:00', '06:00', $4),
                    ($3, 'Ca Sáng Sớm', '04:00', '08:00', $4),
                    ($5, 'Ca Đang Chạy Test', $6, $7, $4)
                 ON CONFLICT DO NOTHING`,
                [CA_NGAY, CA_DEM, CA_SANG_SOM, TENANT_A, CA_LIVE, liveStartStr, liveEndStr]
            );
        });

        await withTenantTx(pool, TENANT_B, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES ($1, 'Quản lý B', $2, $3, 1, TRUE, $4, $5)
                 ON CONFLICT (manv) DO NOTHING`,
                [mgrBMaNV, MGR_B_USER, pwHash, TENANT_B, BRANCH_B]
            );
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid)
                 VALUES ($1, 'Trà Đào B23', 'Trà', TRUE, FALSE, $2)
                 ON CONFLICT (mamon) DO NOTHING`,
                [MON_B, TENANT_B]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban) VALUES ($1, 'M', 40000)
                 ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
                [MON_B]
            );
        });

        const [lMgrA, lCshA, lMgrB] = await Promise.all([
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: MGR_A_USER, matKhau: STAFF_PASS, maQuan: slugA }),
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: CSH_A_USER, matKhau: STAFF_PASS, maQuan: slugA }),
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: MGR_B_USER, matKhau: STAFF_PASS, maQuan: slugB }),
        ]);
        assert.equal(lMgrA.status, 200);
        assert.equal(lCshA.status, 200);
        assert.equal(lMgrB.status, 200);
        mgrAToken = lMgrA.json.token;
        cshAToken = lCshA.json.token;
        mgrBToken = lMgrB.json.token;

        await Promise.all([
            api(baseUrl, 'POST', '/api/ca/mo', mgrAToken, { tienMatDauCa: 500000, branchId: BRANCH_A }),
            api(baseUrl, 'POST', '/api/ca/mo', mgrBToken, { tienMatDauCa: 500000, branchId: BRANCH_B }),
        ]);
    });

    after(async () => {
        if (io) io.close();
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        if (mockMisaServer?.listening) await new Promise((resolve) => mockMisaServer.close(resolve));
        if (migPool) {
            for (const tid of [TENANT_A, TENANT_B]) {
                await withTenantTx(migPool, tid, async (client) => {
                    await client.query(`DELETE FROM public.einvoices WHERE tenant_id = $1`, [tid]);
                    await client.query(`DELETE FROM public.tenant_einvoice_configs WHERE tenant_id = $1`, [tid]);
                    await client.query(`DELETE FROM public.chamcong WHERE maphanca IN (SELECT maphanca FROM public.phanca WHERE tenantid = $1)`, [tid]);
                    await client.query(`DELETE FROM public.phanca WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.calamviec WHERE tenantid = $1`, [tid]);
                }).catch(() => {});
            }
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = ANY($1::text[])`, [[TENANT_A, TENANT_B]]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = ANY($1::text[])`, [[TENANT_A, TENANT_B]]).catch(() => {});
            await migPool.end();
        }
        await pool.end();
    });

    it('[FS-029 / A3-009] Tách MST/Token HĐĐT riêng theo Tenant & gọi HTTP ngoài DB Transaction (không giữ khóa FOR UPDATE)', async () => {
        // 1. Lưu cấu hình MISA riêng cho Tenant A -> token được mã hóa AES-256-GCM và che khi GET
        const saveCfgA = await api(baseUrl, 'PUT', '/api/einvoices/config', mgrAToken, {
            provider: 'MISA',
            taxCode: '0300001111',
            invoiceSeries: '1C26TNA',
            apiBaseUrl: mockMisaUrl,
            appId: 'APP_TENANT_A_ONLY',
            token: 'SECRET_TOKEN_TENANT_A_9999',
        });
        assert.equal(saveCfgA.status, 200, `Lưu config HĐĐT A lỗi: ${saveCfgA.text}`);
        assert.equal(saveCfgA.json.config.hasToken, true);
        assert.equal(saveCfgA.json.config.tokenHint, '••••9999');

        const getCfgA = await api(baseUrl, 'GET', '/api/einvoices/config', mgrAToken);
        assert.equal(getCfgA.status, 200);
        assert.equal(getCfgA.json.config.taxCode, '0300001111');
        assert.equal(getCfgA.json.config.token, undefined, 'Không được trả plaintext token qua GET /config');

        // 2. Tạo & thanh toán đơn trên Tenant A
        const ordA = await api(baseUrl, 'POST', '/api/order', mgrAToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: MON_A, kichThuoc: 'M', soLuong: 2 }],
        });
        assert.equal(ordA.status, 201);
        const payA = await api(baseUrl, 'POST', '/api/order/thanhtoan', mgrAToken, {
            maHoaDon: ordA.json.maHoaDon,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 100000,
            expectedVersion: ordA.json.hoaDon.version,
        });
        assert.equal(payA.status, 200);

        // 3. Phát hành HĐĐT trên Tenant A (HTTP mất 150ms) đồng thời kiểm tra HoaDon KHÔNG bị giữ lock!
        const callsBefore = misaCalls.length;
        const issuePromise = api(baseUrl, 'POST', `/api/einvoices/${ordA.json.maHoaDon}/issue`, mgrAToken, {
            buyerTaxCode: '0109998887',
            buyerCompanyName: 'Cty Đối Tác A',
            immediate: true,
        });

        await new Promise((r) => setTimeout(r, 35));
        // Nếu HTTP bị bọc trong Tx giữ FOR UPDATE trên HoaDon, câu SELECT FOR UPDATE NOWAIT sẽ bị lỗi ngay!
        const nonBlockedCheck = await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(`SET LOCAL lock_timeout = '50ms'`);
            const r = await client.query(
                `SELECT mahoadon FROM public.hoadon WHERE mahoadon = $1 AND tenantid = $2 FOR UPDATE`,
                [ordA.json.maHoaDon, TENANT_A]
            );
            return r.rows.length;
        });
        assert.equal(nonBlockedCheck, 1, 'HoaDon phải không bị khóa FOR UPDATE trong lúc HTTP nhà cung cấp HĐĐT đang chạy!');

        const issueRes = await issuePromise;
        assert.equal(issueRes.status, 200, `Phát hành HĐĐT A lỗi: ${issueRes.text}`);
        assert.equal(issueRes.json.einvoice.status, 'ISSUED');
        assert.equal(misaCalls.length, callsBefore + 1);
        const lastMisa = misaCalls[misaCalls.length - 1];
        assert.equal(lastMisa.auth, 'Bearer SECRET_TOKEN_TENANT_A_9999');
        assert.equal(lastMisa.body.TaxCode, '0300001111');
        assert.equal(lastMisa.body.AppID, 'APP_TENANT_A_ONLY');

        // 4. Tenant B cấu hình provider MISA nhưng KHÔNG nạp token riêng -> TUYỆT ĐỐI KHÔNG dùng ké global env hay token của Tenant A!
        await migPool.query(
            `UPDATE public.tenants SET einvoice_provider = 'MISA' WHERE tenantid = $1`,
            [TENANT_B]
        );
        const ordB = await api(baseUrl, 'POST', '/api/order', mgrBToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: MON_B, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ordB.status, 201);
        const payB = await api(baseUrl, 'POST', '/api/order/thanhtoan', mgrBToken, {
            maHoaDon: ordB.json.maHoaDon,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 50000,
            expectedVersion: ordB.json.hoaDon.version,
        });
        assert.equal(payB.status, 200);

        const issueB = await api(baseUrl, 'POST', `/api/einvoices/${ordB.json.maHoaDon}/issue`, mgrBToken, {
            buyerCompanyName: 'Cty Test B',
            immediate: true,
        });
        assert.equal(issueB.status, 200, `Tenant B issue lỗi: ${issueB.text}`);
        assert.equal(issueB.json.einvoice.status, 'FAILED', 'Tenant B chưa có MST/Token riêng phải FAILED, không được mượn env global!');
        assert.match(String(issueB.json.einvoice.last_error || ''), /chưa cấu hình đủ MISA/i);
    });

    it('[FS-030 / A3-010] Race 5 request xuất HĐĐT đồng thời -> 1 tờ duy nhất, chặn đơn chưa trả/VOIDED, cấm override provider & Rate Limit 429', async () => {
        // 1. Chặn đơn CHƯA THANH TOÁN (TrangThaiTT = 0)
        const ordUnpaid = await api(baseUrl, 'POST', '/api/order', mgrAToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: MON_A, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ordUnpaid.status, 201);
        const issueUnpaid = await api(baseUrl, 'POST', `/api/einvoices/${ordUnpaid.json.maHoaDon}/issue`, mgrAToken, {
            buyerCompanyName: 'Cty Chưa Trả',
        });
        assert.equal(issueUnpaid.status, 409, `Đơn chưa trả phải bị chặn 409: ${issueUnpaid.text}`);
        assert.equal(issueUnpaid.json.code, 'ORDER_NOT_PAID_OR_VOIDED');

        // 2. Chặn đơn ĐÃ HỦY (VOIDED)
        const ordVoid = await api(baseUrl, 'POST', '/api/order', mgrAToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: MON_A, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ordVoid.status, 201);
        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `UPDATE public.hoadon SET trangthaitt = 1, lifecycle_status = 'VOIDED' WHERE mahoadon = $1 AND tenantid = $2`,
                [ordVoid.json.maHoaDon, TENANT_A]
            );
        });
        const issueVoid = await api(baseUrl, 'POST', `/api/einvoices/${ordVoid.json.maHoaDon}/issue`, mgrAToken, {
            buyerCompanyName: 'Cty Đã Hủy',
        });
        assert.equal(issueVoid.status, 409);
        assert.equal(issueVoid.json.code, 'ORDER_NOT_PAID_OR_VOIDED');

        // 3. Cấm client truyền provider='MOCK' để hạ cấp nhà cung cấp
        const ordPaid = await api(baseUrl, 'POST', '/api/order', mgrAToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: MON_A, kichThuoc: 'M', soLuong: 3 }],
        });
        assert.equal(ordPaid.status, 201);
        const payPaid = await api(baseUrl, 'POST', '/api/order/thanhtoan', mgrAToken, {
            maHoaDon: ordPaid.json.maHoaDon,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 150000,
            expectedVersion: ordPaid.json.hoaDon.version,
        });
        assert.equal(payPaid.status, 200);

        const spoofProvider = await api(baseUrl, 'POST', `/api/einvoices/${ordPaid.json.maHoaDon}/issue`, mgrAToken, {
            provider: 'MOCK',
            buyerCompanyName: 'Kẻ gian hạ cấp MOCK',
        });
        assert.equal(spoofProvider.status, 403);
        assert.equal(spoofProvider.json.code, 'PROVIDER_OVERRIDE_FORBIDDEN');

        // 4. Bắn 5 request đồng thời xuất HĐĐT cho CÙNG 1 hóa đơn -> đúng 1 bản ghi DB & đúng 1 HTTP call sang MISA!
        const callsBeforeRace = misaCalls.length;
        const raceResults = await Promise.all(
            Array.from({ length: 5 }, (_, idx) =>
                api(baseUrl, 'POST', `/api/einvoices/${ordPaid.json.maHoaDon}/issue`, mgrAToken, {
                    buyerTaxCode: '0305556667',
                    buyerCompanyName: `Cty Race #${idx + 1}`,
                    immediate: true,
                })
            )
        );

        const freshCount = raceResults.filter(
            (r) => r.status === 200 && r.json?.einvoice?.status === 'ISSUED' && r.json?.alreadyIssued !== true
        ).length;
        const idempotentOrConflictCount = raceResults.filter(
            (r) =>
                (r.status === 200 && r.json?.alreadyIssued === true && r.json?.einvoice?.status === 'ISSUED') ||
                (r.status === 409 && r.json?.code === 'EINVOICE_ISSUING_IN_PROGRESS')
        ).length;
        assert.equal(freshCount, 1, `Đúng 1 luồng phát hành mới thành công, kết quả: ${JSON.stringify(raceResults.map((x) => ({ s: x.status, a: x.json?.alreadyIssued, c: x.json?.code })))}`);
        assert.equal(idempotentOrConflictCount, 4, '4 luồng đồng thời còn lại phải nhận 409 ISSUING hoặc 200 alreadyIssued');
        assert.equal(misaCalls.length, callsBeforeRace + 1, 'MISA chỉ được gọi ĐÚNG 1 lần!');

        const dbCountRes = await withTenantTx(pool, TENANT_A, async (client) => {
            return client.query(
                `SELECT COUNT(*)::int AS cnt, MIN(lookup_code) AS lookup_code
                   FROM public.einvoices
                  WHERE tenant_id = $1 AND ma_hoa_don = $2 AND invoice_type = 'ORIGINAL' AND status <> 'CANCELLED'`,
                [TENANT_A, ordPaid.json.maHoaDon]
            );
        });
        assert.equal(dbCountRes.rows[0].cnt, 1, 'DB chỉ được chứa ĐÚNG 1 tờ HĐĐT ORIGINAL');

        // 5. Rate limit chặt cổng công khai /api/public/einvoice/* -> 429 PUBLIC_EINVOICE_RATE_LIMITED
        const lookupCode = dbCountRes.rows[0].lookup_code;
        let hit429Req = null;
        for (let i = 1; i <= 7; i++) {
            const r = await api(baseUrl, 'POST', '/api/public/einvoice/request', null, {
                lookupCode,
                buyerCompanyName: `Spam ${i}`,
            });
            if (r.status === 429) {
                hit429Req = r;
                break;
            }
        }
        assert.ok(hit429Req, 'Spam /api/public/einvoice/request quá ngưỡng 5/phút/mã phải bị chặn 429');
        assert.equal(hit429Req.json.code, 'PUBLIC_EINVOICE_RATE_LIMITED');
        assert.ok(Number(hit429Req.headers.get('retry-after')) >= 1);

        let hit429Get = null;
        for (let i = 1; i <= 35; i++) {
            const r = await api(baseUrl, 'GET', `/api/public/einvoice/${lookupCode}`, null);
            if (r.status === 429) {
                hit429Get = r;
                break;
            }
        }
        assert.ok(hit429Get, 'Spam GET /api/public/einvoice/:lookupCode quá 30/phút phải bị chặn 429');
        assert.equal(hit429Get.json.code, 'PUBLIC_EINVOICE_RATE_LIMITED');
    });

    it('[FS-034 / A3-024] Check-out HR 3 lớp chống giả vị trí/QR hết hạn, khóa lấy QR từ xa, chặn 72h & Ca qua đêm 22:00-06:00', async () => {
        const today = todayDateVN();

        // 1. Chặn lấy Kiosk QR từ xa: Thu ngân A đòi QR chi nhánh B -> 403; sai IP Wi-Fi ở BRANCH_A2 -> 403 KIOSK_IP_NOT_ALLOWED
        const wrongBrQr = await api(baseUrl, 'GET', `/api/hr/kiosk-qr-token?branchId=${encodeURIComponent(BRANCH_A2)}`, cshAToken);
        assert.equal(wrongBrQr.status, 403);
        assert.ok(['CROSS_BRANCH_FORBIDDEN', 'KIOSK_BRANCH_FORBIDDEN'].includes(wrongBrQr.json.code));

        const remoteIpQr = await api(baseUrl, 'GET', `/api/hr/kiosk-qr-token?branchId=${encodeURIComponent(BRANCH_A2)}`, mgrAToken);
        assert.equal(remoteIpQr.status, 403);
        assert.equal(remoteIpQr.json.code, 'KIOSK_IP_NOT_ALLOWED');

        // 2. Phân ca đang hoạt động + Check-in hợp lệ -> thử Check-out với QR hết hạn & GPS cách >2km -> bị chặn 403 + Audit_Logs
        const pcDay = await api(baseUrl, 'POST', '/api/nhansu/phanca', mgrAToken, {
            maNV: cshAMaNV,
            maCa: CA_LIVE,
            ngayLam: today,
        });
        assert.equal(pcDay.status, 200, `Phân ca ngày lỗi: ${pcDay.text}`);

        const liveQrRes = await api(baseUrl, 'GET', `/api/hr/kiosk-qr-token?branchId=${encodeURIComponent(BRANCH_A)}`, cshAToken);
        assert.equal(liveQrRes.status, 200);
        const liveQr = liveQrRes.json.token;

        const inOk = await api(baseUrl, 'POST', '/api/nhansu/chamcong', cshAToken, {
            maPhanCa: pcDay.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkinLat: 10.777,
            checkinLng: 106.7008,
        });
        assert.equal(inOk.status, 201, `Check-in lỗi: ${inOk.text}`);

        const expiredQr = generateKioskQrToken(TENANT_A, BRANCH_A, KIOSK_SECRET_A, Date.now() - 95_000);
        const outExpiredQr = await api(baseUrl, 'PUT', '/api/nhansu/chamcong', cshAToken, {
            maPhanCa: pcDay.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: expiredQr,
            checkoutLat: 10.777,
            checkoutLng: 106.7008,
        });
        assert.equal(outExpiredQr.status, 403);
        assert.equal(outExpiredQr.json.code, 'INVALID_KIOSK_QR');

        const outFakeGps = await api(baseUrl, 'PUT', '/api/nhansu/chamcong', cshAToken, {
            maPhanCa: pcDay.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkoutLat: 10.7968, // Cách > 2km
            checkoutLng: 106.7008,
        });
        assert.equal(outFakeGps.status, 403);
        assert.equal(outFakeGps.json.code, 'OUT_OF_GEOFENCE');

        // Check-out đúng vị trí + QR mới -> 200 & lưu verify_method_out
        const outOk = await api(baseUrl, 'PUT', '/api/nhansu/chamcong', cshAToken, {
            maPhanCa: pcDay.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkoutLat: 10.777,
            checkoutLng: 106.7008,
        });
        assert.equal(outOk.status, 200, `Check-out hợp lệ lỗi: ${outOk.text}`);
        assert.equal(outOk.json.chamCong.verify_method_out, 'QR+GPS_GEOFENCE');

        // 3. Chặn tự Check-out ca treo 72 giờ -> 409 SHIFT_CHECKOUT_EXPIRED_MISSED & loại khỏi bảng lương tự động
        let stalePhanCaId;
        await withTenantTx(pool, TENANT_A, async (client) => {
            const pcStale = await client.query(
                `INSERT INTO public.phanca (manv, maca, ngaylam, trangthai, tenantid)
                 VALUES ($1, $2, (CURRENT_DATE - 3), 1, $3)
                 RETURNING maphanca`,
                [mgrAMaNV, CA_NGAY, TENANT_A]
            );
            stalePhanCaId = pcStale.rows[0].maphanca;
            await client.query(
                `INSERT INTO public.chamcong (maphanca, thoigiancheckin, ghichu, verify_method)
                 VALUES ($1, now() - interval '72 hours', 'Ca treo 72h', 'QR+GPS_GEOFENCE')`,
                [stalePhanCaId]
            );
        });

        const out72h = await api(baseUrl, 'PUT', '/api/nhansu/chamcong', mgrAToken, {
            maPhanCa: stalePhanCaId,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkoutLat: 10.777,
            checkoutLng: 106.7008,
        });
        assert.equal(out72h.status, 409, `Tự check-out ca 72h phải bị chặn 409: ${out72h.text}`);
        assert.equal(out72h.json.code, 'SHIFT_CHECKOUT_EXPIRED_MISSED');

        // 4. Logic Ca qua đêm (22:00 - 06:00): overlap ngày D <-> D+1, tính phút trễ sau 00:00, không gắn nhầm MISSED_CLOCK_OUT, và tính chuẩn 8h công!
        assert.equal(
            isShiftDatetimeOverlapping('2026-12-01', '22:00', '06:00', '2026-12-02', '04:00', '08:00'),
            true,
            'Ca đêm 22:00-06:00 ngày D phải phát hiện chồng lấn với ca 04:00-08:00 ngày D+1'
        );
        assert.equal(calculateLateMinutes('22:00', '00:15', 5, '06:00'), 130, 'Check-in lúc 00:15 của ca 22:00-06:00 phải trễ 130 phút');

        const overnightDay = new Date(Date.parse(`${today}T00:00:00+07:00`) + 5 * 86400_000).toISOString().slice(0, 10);
        const overnightNext = new Date(Date.parse(`${today}T00:00:00+07:00`) + 6 * 86400_000).toISOString().slice(0, 10);

        const pcNight = await api(baseUrl, 'POST', '/api/nhansu/phanca', mgrAToken, {
            maNV: cshAMaNV,
            maCa: CA_DEM,
            ngayLam: overnightDay,
        });
        assert.equal(pcNight.status, 200, `Phân ca đêm lỗi: ${pcNight.text}`);

        const pcMorningOverlap = await api(baseUrl, 'POST', '/api/nhansu/phanca', mgrAToken, {
            maNV: cshAMaNV,
            maCa: CA_SANG_SOM,
            ngayLam: overnightNext,
        });
        assert.equal(pcMorningOverlap.status, 409, `Phân ca 04:00-08:00 D+1 chồng ca đêm D phải bị chặn 409: ${pcMorningOverlap.text}`);
        assert.equal(pcMorningOverlap.json.code, 'SHIFT_OVERLAP_CONFLICT');

        // Seed 1 ca qua đêm ngày today -> tomorrow (22:00 -> 06:00) đã check-in 8h hoàn tất cho mgrAMaNV để kiểm tra không dính MISSED_CLOCK_OUT sớm & tính chuẩn 8.00 giờ lương!
        const pcNightWork = await api(baseUrl, 'POST', '/api/nhansu/phanca', mgrAToken, {
            maNV: mgrAMaNV,
            maCa: CA_DEM,
            ngayLam: today,
        });
        assert.equal(pcNightWork.status, 200);

        // Giả lập nhân viên mới check-in ca đêm hôm nay: ganCoMissedClockOut (kích hoạt trong /api/nhansu/chamcong khác) KHÔNG được gắn nhầm MISSED_CLOCK_OUT vì mốc kết thúc là ngày mai 06:00 VN!
        const nightIn = await api(baseUrl, 'POST', '/api/nhansu/chamcong', mgrAToken, {
            maPhanCa: pcNightWork.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkinLat: 10.777,
            checkinLng: 106.7008,
        });
        assert.equal(nightIn.status, 201);

        // Chạy check-out trên ca khác hoặc kiểm tra DB: trạng thái ca đêm vừa check-in vẫn là NORMAL, và khi check-out sớm lúc hiện tại (trước 06:00 sáng mai) báo đúng '- Về sớm'!
        const nightOut = await api(baseUrl, 'PUT', '/api/nhansu/chamcong', mgrAToken, {
            maPhanCa: pcNightWork.json.maPhanCa,
            branchId: BRANCH_A,
            kioskQrToken: liveQr,
            checkoutLat: 10.777,
            checkoutLng: 106.7008,
        });
        assert.equal(nightOut.status, 200, `Check-out ca đêm lỗi: ${nightOut.text}`);
        assert.match(String(nightOut.json.chamCong.ghichu || ''), /Về sớm/i, 'Check-out ca đêm trước 06:00 sáng mai phải ghi nhận Về sớm');

        // Cập nhật timestamp check-in = 22:00 today, check-out = 06:00 tomorrow (đúng 8h) để kiểm tra tinhluong trả đúng 8.00 giờ và KHÔNG cộng ca 72h!
        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `UPDATE public.chamcong
                    SET thoigiancheckin = ($2::date + TIME '22:00:00')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh',
                        thoigiancheckout = (($2::date + 1) + TIME '06:00:00')::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh',
                        trangthai_chamcong = 'NORMAL'
                  WHERE maphanca = $1`,
                [pcNightWork.json.maPhanCa, today]
            );
        });

        const payroll = await api(
            baseUrl,
            'GET',
            `/api/nhansu/tinhluong?tuNgay=${encodeURIComponent(today)}&denNgay=${encodeURIComponent(today)}`,
            mgrAToken
        );
        assert.equal(payroll.status, 200);
        const mgrRow = payroll.json.bangLuong.find((r) => r.maNV === mgrAMaNV);
        assert.ok(mgrRow);
        assert.equal(mgrRow.tongSoGio, 8, `Ca đêm 22:00-06:00 phải tính chuẩn 8.00 giờ (không bị lẫn ca 72h), thực tế ${mgrRow.tongSoGio}`);
    });
});
