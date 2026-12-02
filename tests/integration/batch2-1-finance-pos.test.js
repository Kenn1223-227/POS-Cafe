'use strict';

/**
 * Batch 2.1 — Kill-Chain #2 Integration Test Suite (app_runtime NOBYPASSRLS + Clean PG + Express)
 *
 * Bao phủ 8 mã lỗi P0:
 *   - FS-014 (A2-002): Chặn hoàn tiền mặt/ví cho món tặng (LaMonTang=TRUE) & khấu trừ ChietKhauMon
 *   - FS-015 (A2-003): Phiếu RUT_KET PENDING_RECEIPT không được trừ vào tiền mặt lý thuyết khi chốt ca
 *   - FS-016 (A2-004): POST /api/vietqr/resolve-overpayment bắt buộc PIN Quản lý (CASH_RETURNED / WALLET_CREDITED)
 *   - FS-017 (A2-006): Chặn giả mạo nguonXacNhan='SEPAY_WEBHOOK' & lạm dụng X-Offline-Sync: 1 vượt 86'ing
 *   - FS-019 (A2-015): Khóa Idempotency 2 pha + payload fingerprint ở thanhtoan & hoan-tien (trùng/khác payload)
 *   - FS-022 (A4-005): Ví khách (/wallet-topup) bắt buộc PIN, giới hạn hạn mức, hạch toán sổ quỹ ca & Race quà sinh nhật
 *   - FS-031 (A3-014): performDualPinShiftHandover tự tính expectedCash từ DB & rate-limit chống brute-force PIN
 *   - FS-032 (A3-015): Công nợ B2B (house_accounts) hạch toán sổ quỹ ca & chặn dư nợ âm
 */

const fs = require('fs');
const path = require('path');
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
if (!RUNTIME_DB_URL) throw new Error('[Batch2.1] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch2.1] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch2_1_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B21_${RUN_TAG}`;
const BRANCH_ID = `${TENANT_ID}_MAIN`;
const MGR_USER = `b21_mgr_${RUN_TAG.toLowerCase()}`;
const CASHIER_USER = `b21_csh_${RUN_TAG.toLowerCase()}`;
const STAFF_IN_USER = `b21_in_${RUN_TAG.toLowerCase()}`;
const STAFF_PASS = 'StaffPass@2026';
const MGR_PIN = '135790';
const CASHIER_PIN = '246810';
const STAFF_IN_PIN = '778899';

async function api(baseUrl, method, urlPath, token, body = undefined, extraHeaders = {}) {
    const headers = { 'Content-Type': 'application/json', ...extraHeaders };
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
    return { status: res.status, json, headers: res.headers };
}

describe('Batch 2.1 — Kill-Chain #2 Finance & POS Security Suite', () => {
    let migPool;
    let baseUrl;
    let mgrToken;
    let cashierToken;
    let cashierOfflineProof;
    let mgrMaNV;
    let cashierMaNV;
    let staffInMaNV;

    const maMonPaid = `MON_P_${RUN_TAG}`;
    const maMonCheap = `MON_C_${RUN_TAG}`;
    const maMon86 = `MON_86_${RUN_TAG}`;
    const maKH = `KH_B21_${RUN_TAG}`;
    const maKH_Bday = `KH_BDAY_${RUN_TAG}`;
    const maBan1 = `BAN1_${RUN_TAG}`;
    const maBan2 = `BAN2_${RUN_TAG}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        migPool = createMigrationPool();
        // Xác nhận Migration 047 đã áp dụng (dùng migPool vì app_runtime đã bị thu hồi quyền trên schema_migrations ở FS-001)
        const migCheck = await migPool.query(`SELECT version FROM public.schema_migrations WHERE version = '047'`);
        assert.equal(migCheck.rows.length, 1, 'Migration 047 phải đã chạy trên DB sạch!');

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        const slug = `slug-b21-${RUN_TAG.toLowerCase()}`;
        const prefix = `B21${RUN_TAG.slice(0, 4)}`;
        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES ($1, $2, 'Quán Batch 2.1', $3, 'PRO', 'ACTIVE', now() + interval '30 days', '{"crm_tiers":true,"vietqr_webhook":true}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_ID, prefix, slug]
        );
        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong)
             VALUES ($1, $2, 'MAIN', 'Chi nhánh chính', 'DEFAULT', TRUE)
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_ID, TENANT_ID]
        );

        mgrMaNV = `NV_MGR_${RUN_TAG.slice(0, 8)}`;
        cashierMaNV = `NV_CSH_${RUN_TAG.slice(0, 8)}`;
        staffInMaNV = `NV_IN_${RUN_TAG.slice(0, 8)}`;

        const [pwHash, mgrPinHash, cshPinHash, inPinHash] = await Promise.all([
            hashPassword(STAFF_PASS),
            hashPassword(MGR_PIN),
            hashPassword(CASHIER_PIN),
            hashPassword(STAFF_IN_PIN),
        ]);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, pinhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'Quản lý B21', $2, $3, $4, 1, TRUE, $10, $11),
                    ($5, 'Thu ngân B21', $6, $3, $7, 4, TRUE, $10, $11),
                    ($8, 'Thu ngân Nhận ca', $9, $3, $12, 4, TRUE, $10, $11)
                 ON CONFLICT (manv) DO NOTHING`,
                [
                    mgrMaNV, MGR_USER, pwHash, mgrPinHash,
                    cashierMaNV, CASHIER_USER, cshPinHash,
                    staffInMaNV, STAFF_IN_USER,
                    TENANT_ID, BRANCH_ID, inPinHash,
                ]
            );

            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid)
                 VALUES
                    ($1, 'Cà phê Sữa B21', 'Cà phê', TRUE, FALSE, $4),
                    ($2, 'Trà Đá B21', 'Trà', TRUE, FALSE, $4),
                    ($3, 'Món Tạm Hết 86', 'Cà phê', TRUE, TRUE, $4)
                 ON CONFLICT (mamon) DO NOTHING`,
                [maMonPaid, maMonCheap, maMon86, TENANT_ID]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 50000), ($2, 'M', 30000), ($3, 'M', 45000)
                 ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
                [maMonPaid, maMonCheap, maMon86]
            );

            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, trangthai, daxoa, tenantid, branchid)
                 VALUES
                    ($1, 'Bàn 1 B21', 'Tầng 1', 1, FALSE, $3, $4),
                    ($2, 'Bàn 2 B21', 'Tầng 1', 1, FALSE, $3, $4)
                 ON CONFLICT (maban) DO NOTHING`,
                [maBan1, maBan2, TENANT_ID, BRANCH_ID]
            );

            // Sinh nhật trong tháng hiện tại (theo giờ VN) cho test Race quà sinh nhật
            const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
            const curMonth = String(vnNow.getUTCMonth() + 1).padStart(2, '0');
            const bdayStr = `1995-${curMonth}-15`;

            await client.query(
                `INSERT INTO public.khachhang (makh, hoten, sodienthoai, soduvi, diemtichluy, ngaysinh, zalooptin, marketingoptin, tenantid)
                 VALUES
                    ($1, 'Khách Ví B21', '0901112233', 10000, 0, NULL, FALSE, FALSE, $3),
                    ($2, 'Khách Sinh Nhật B21', '0904445566', 0, 0, $4::date, TRUE, TRUE, $3)
                 ON CONFLICT (makh) DO NOTHING`,
                [maKH, maKH_Bday, TENANT_ID, bdayStr]
            );
        });

        const [loginMgr, loginCsh] = await Promise.all([
            api(baseUrl, 'POST', '/api/auth/login', null, {
                tenDangNhap: MGR_USER,
                matKhau: STAFF_PASS,
                maQuan: slug,
            }),
            api(baseUrl, 'POST', '/api/auth/login', null, {
                tenDangNhap: CASHIER_USER,
                matKhau: STAFF_PASS,
                maQuan: slug,
            }),
        ]);
        assert.equal(loginMgr.status, 200, `Login manager lỗi: ${JSON.stringify(loginMgr.json)}`);
        assert.equal(loginCsh.status, 200, `Login cashier lỗi: ${JSON.stringify(loginCsh.json)}`);
        mgrToken = loginMgr.json.token;
        cashierToken = loginCsh.json.token;
        cashierOfflineProof = loginCsh.json.offlineSyncProof;
        assert.ok(cashierOfflineProof, 'Login phải cấp offlineSyncProof cho sync offline hợp lệ');

        // Mở ca thu ngân đầu ca = 500.000đ
        const openRes = await api(baseUrl, 'POST', '/api/ca/mo', cashierToken, {
            tienMatDauCa: 500000,
            branchId: BRANCH_ID,
        });
        assert.equal(openRes.status, 201, `Mở ca lỗi: ${JSON.stringify(openRes.json)}`);
    });

    after(async () => {
        if (io) io.close();
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        if (migPool) {
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.end();
        }
        await pool.end();
    });

    it('[FS-014 / A2-002] Kill-Chain: Chặn hoàn tiền mặt/ví từ món tặng (LaMonTang=TRUE) & khấu trừ ChietKhauMon khi hoàn tiền / đổi món', async () => {
        // 1. Tạo đơn có 1 món trả tiền (50k - 10k chiết khấu = 40k) + 1 món tặng (50k, LaMonTang = TRUE -> 0đ)
        const createRes = await api(baseUrl, 'POST', '/api/order', mgrToken, {
            loaiDonHang: 'MANG_DI',
            maKH,
            danhSachMon: [
                { maMon: maMonPaid, kichThuoc: 'M', soLuong: 1, chietKhauMon: 10000, lyDoTang: 'Giảm 10k' },
                { maMon: maMonPaid, kichThuoc: 'M', soLuong: 1, laMonTang: true, lyDoTang: 'Món tặng VIP' },
            ],
        });
        assert.equal(createRes.status, 201, `Tạo đơn lỗi: ${JSON.stringify(createRes.json)}`);
        const maHoaDon1 = createRes.json.maHoaDon;
        const paidItem = createRes.json.hoaDon.danhSachMon.find((m) => !m.laMonTang);
        const giftItem = createRes.json.hoaDon.danhSachMon.find((m) => m.laMonTang);
        assert.ok(paidItem && giftItem);
        assert.equal(Number(createRes.json.hoaDon.conLaiCanThu), 40000);

        const pay1 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, {
            maHoaDon: maHoaDon1,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 40000,
            expectedVersion: createRes.json.hoaDon.version,
        });
        assert.equal(pay1.status, 200, `Thanh toán lỗi: ${JSON.stringify(pay1.json)}`);

        // 2. Kill-Chain: Hoàn tiền riêng món tặng vào ví -> BỊ CHẶN 400 GIFT_ITEM_NOT_REFUNDABLE
        const refundGiftOnly = await api(baseUrl, 'POST', `/api/order/${maHoaDon1}/hoan-tien`, cashierToken, {
            lyDo: 'Cố tình hoàn tiền từ món tặng',
            phuongThucHoan: 'VI_KHACH',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
            dsMaCTHDHoan: [giftItem.maCTHD],
        });
        assert.equal(refundGiftOnly.status, 400);
        assert.equal(refundGiftOnly.json.code, 'GIFT_ITEM_NOT_REFUNDABLE');

        // 3. Kill-Chain: Đổi món trên đơn có ChietKhauMon & LaMonTang (tạo đơn 2)
        const createRes2 = await api(baseUrl, 'POST', '/api/order', mgrToken, {
            loaiDonHang: 'MANG_DI',
            danhSachMon: [
                { maMon: maMonPaid, kichThuoc: 'M', soLuong: 1, chietKhauMon: 10000, lyDoTang: 'Giảm 10k' },
                { maMon: maMonPaid, kichThuoc: 'M', soLuong: 1, laMonTang: true, lyDoTang: 'Tặng 0đ' },
            ],
        });
        assert.equal(createRes2.status, 201);
        const maHoaDon2 = createRes2.json.maHoaDon;
        const paidItem2 = createRes2.json.hoaDon.danhSachMon.find((m) => !m.laMonTang);
        const giftItem2 = createRes2.json.hoaDon.danhSachMon.find((m) => m.laMonTang);

        const pay2 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, {
            maHoaDon: maHoaDon2,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 40000,
            expectedVersion: createRes2.json.hoaDon.version,
        });
        assert.equal(pay2.status, 200);

        // Đổi món paidItem2 (thực trả 40k sau chiết khấu 10k) sang món 30k -> chỉ hoàn chênh lệch 10.000đ (KHÔNG phải 20.000đ!)
        const swapPaid = await api(baseUrl, 'POST', '/api/order/item-swap', mgrToken, {
            maCTHD: paidItem2.maCTHD,
            newItem: { maMon: maMonCheap, kichThuoc: 'M', soLuong: 1 },
            phuongThucBuHoan: 'TIEN_MAT',
            lyDo: 'Đổi sang món 30k',
        });
        assert.equal(swapPaid.status, 200, `Swap paid item lỗi: ${JSON.stringify(swapPaid.json)}`);
        assert.equal(swapPaid.json.chenhLech, -10000, 'Đổi từ món 50k giảm 10k (40k) sang 30k phải hoàn đúng 10.000đ!');

        // Đổi món tặng giftItem2 (0đ) sang món 30k -> giaCu = 0đ -> phải thu thêm 30k (COLLECT_EXTRA), không hoàn tiền
        const swapGift = await api(baseUrl, 'POST', '/api/order/item-swap', mgrToken, {
            maCTHD: giftItem2.maCTHD,
            newItem: { maMon: maMonCheap, kichThuoc: 'M', soLuong: 1 },
            phuongThucBuHoan: 'TIEN_MAT',
            lyDo: 'Đổi món tặng sang món bán 30k',
        });
        assert.equal(swapGift.status, 200);
        assert.equal(swapGift.json.financialAction, 'COLLECT_EXTRA');
        assert.equal(swapGift.json.chenhLech, 30000);

        // 4. Hoàn toàn bộ đơn 1 -> chỉ hoàn đúng 40.000đ (không tính 50k của món tặng)
        const refundFull = await api(baseUrl, 'POST', `/api/order/${maHoaDon1}/hoan-tien`, cashierToken, {
            lyDo: 'Hoàn toàn bộ hóa đơn 1',
            phuongThucHoan: 'TIEN_MAT',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        });
        assert.equal(refundFull.status, 200);
        assert.equal(Number(refundFull.json.tongHoan), 40000);
    });

    it('[FS-017 / A2-006 & FS-019 / A2-015] Kill-Chain: Chặn SEPAY_WEBHOOK giả + X-Offline-Sync giả + Idempotency 2 pha trùng/khác payload ở thanhtoan & hoan-tien', async () => {
        // 1. Tạo 2 hóa đơn mở
        const [ordA, ordB] = await Promise.all([
            api(baseUrl, 'POST', '/api/order', cashierToken, {
                loaiDonHang: 'MANG_DI',
                danhSachMon: [{ maMon: maMonPaid, kichThuoc: 'M', soLuong: 1 }],
            }),
            api(baseUrl, 'POST', '/api/order', cashierToken, {
                loaiDonHang: 'MANG_DI',
                danhSachMon: [{ maMon: maMonCheap, kichThuoc: 'M', soLuong: 1 }],
            }),
        ]);
        assert.equal(ordA.status, 201);
        assert.equal(ordB.status, 201);
        const hdA = ordA.json.maHoaDon;
        const hdB = ordB.json.maHoaDon;

        // 2. [FS-017] Chặn client giả mạo nguonXacNhan: 'SEPAY_WEBHOOK'
        const spoofWebhook1 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, {
            maHoaDon: hdA,
            phuongThucTT: 'CHUYEN_KHOAN',
            nguonXacNhan: 'SEPAY_WEBHOOK',
        });
        assert.equal(spoofWebhook1.status, 403);
        assert.equal(spoofWebhook1.json.code, 'FORBIDDEN_CONFIRMATION_SOURCE');

        const spoofWebhook2 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, {
            maHoaDon: hdA,
            thanhToan: [{ phuongThucTT: 'CHUYEN_KHOAN', soTien: 50000, nguonXacNhan: 'PAYOS_WEBHOOK' }],
        });
        assert.equal(spoofWebhook2.status, 403);
        assert.equal(spoofWebhook2.json.code, 'FORBIDDEN_CONFIRMATION_SOURCE');

        // 3. [FS-017] Chặn lạm dụng X-Offline-Sync: 1 không có X-Offline-Proof để vượt 86'ing
        const fakeOffline = await api(
            baseUrl,
            'POST',
            '/api/order',
            cashierToken,
            { loaiDonHang: 'MANG_DI', danhSachMon: [{ maMon: maMon86, kichThuoc: 'M', soLuong: 1 }] },
            { 'X-Offline-Sync': '1' }
        );
        assert.equal(fakeOffline.status, 403);
        assert.equal(fakeOffline.json.code, 'INVALID_OFFLINE_SYNC_PROOF');

        // Kiểm chứng offline thật có X-Offline-Proof hợp lệ vẫn chạy
        const realOffline = await api(
            baseUrl,
            'POST',
            '/api/order',
            cashierToken,
            {
                loaiDonHang: 'MANG_DI',
                offlineClientId: `OFF-DEV1-${RUN_TAG}`,
                offlineCreatedAt: new Date(Date.now() - 10000).toISOString(),
                danhSachMon: [{ maMon: maMon86, kichThuoc: 'M', soLuong: 1 }],
            },
            {
                'X-Offline-Sync': '1',
                'X-Offline-Proof': cashierOfflineProof,
            }
        );
        assert.equal(realOffline.status, 201, `Offline sync hợp lệ phải thành công: ${JSON.stringify(realOffline.json)}`);

        // 4. [FS-019] Double-submit đồng thời POST /api/order/thanhtoan với payload trùng & dùng lại key cho payload khác
        const payKey = `PAY_${RUN_TAG}_01`;
        const payPayload = {
            maHoaDon: hdA,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 50000,
            expectedVersion: ordA.json.hoaDon.version,
        };
        const [p1, p2] = await Promise.all([
            api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, payPayload, { 'Idempotency-Key': payKey }),
            api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, payPayload, { 'Idempotency-Key': payKey }),
        ]);
        const payStatuses = [p1.status, p2.status].sort();
        assert.ok(
            (payStatuses[0] === 200 && (payStatuses[1] === 200 || payStatuses[1] === 409)),
            `Double-submit thanh toán phải chỉ có tối đa 1 xử lý thật, nhận: ${payStatuses.join(',')}`
        );

        // Retry tuần tự cùng key + cùng payload -> 200 trungLap: true
        const pRetry = await api(baseUrl, 'POST', '/api/order/thanhtoan', cashierToken, payPayload, {
            'Idempotency-Key': payKey,
        });
        assert.equal(pRetry.status, 200);
        assert.equal(pRetry.json.trungLap, true);

        // Dùng lại key đó cho hóa đơn khác (hdB) -> 422 IDEMPOTENCY_KEY_REUSED
        const pReuse = await api(
            baseUrl,
            'POST',
            '/api/order/thanhtoan',
            cashierToken,
            { maHoaDon: hdB, phuongThucTT: 'TIEN_MAT', tienKhachDua: 30000, expectedVersion: ordB.json.hoaDon.version },
            { 'Idempotency-Key': payKey }
        );
        assert.equal(pReuse.status, 422);
        assert.equal(pReuse.json.maLoi, 'IDEMPOTENCY_KEY_REUSED');

        // Verify chỉ có đúng 1 dòng Order_Payments cho hdA
        const opCount = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(
                `SELECT COUNT(*)::int AS cnt FROM public.order_payments WHERE mahoadon = $1 AND trangthai = 'PAID'`,
                [hdA]
            );
            return r.rows[0].cnt;
        });
        assert.equal(opCount, 1, 'Chỉ được ghi đúng 1 dòng Order_Payments dù double-submit!');

        // 5. [FS-019] Double-submit đồng thời POST /api/order/:maHoaDon/hoan-tien với payload trùng & khác
        const refKey = `REF_${RUN_TAG}_01`;
        const refPayload = {
            lyDo: 'Khách đổi ý hoàn tiền',
            phuongThucHoan: 'TIEN_MAT',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        };
        const [r1, r2] = await Promise.all([
            api(baseUrl, 'POST', `/api/order/${hdA}/hoan-tien`, cashierToken, refPayload, { 'Idempotency-Key': refKey }),
            api(baseUrl, 'POST', `/api/order/${hdA}/hoan-tien`, cashierToken, refPayload, { 'Idempotency-Key': refKey }),
        ]);
        const refStatuses = [r1.status, r2.status].sort();
        assert.ok(
            refStatuses[0] === 200 && (refStatuses[1] === 200 || refStatuses[1] === 409),
            `Double-submit hoàn tiền nhận status bất thường: ${refStatuses.join(',')}`
        );

        const rRetry = await api(baseUrl, 'POST', `/api/order/${hdA}/hoan-tien`, cashierToken, refPayload, {
            'Idempotency-Key': refKey,
        });
        assert.equal(rRetry.status, 200);
        assert.equal(rRetry.json.trungLap, true);

        const rReuse = await api(
            baseUrl,
            'POST',
            `/api/order/${hdB}/hoan-tien`,
            cashierToken,
            refPayload,
            { 'Idempotency-Key': refKey }
        );
        assert.equal(rReuse.status, 422);
        assert.equal(rReuse.json.maLoi, 'IDEMPOTENCY_KEY_REUSED');

        const orCount = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.order_refunds WHERE mahoadon = $1`, [hdA]);
            return r.rows[0].cnt;
        });
        assert.equal(orCount, 1, 'Chỉ được ghi đúng 1 dòng order_refunds dù double-submit!');
    });

    it('[FS-016 / A2-004] Kill-Chain: VietQR resolve-overpayment bắt buộc PIN Quản lý cho CASH_RETURNED & WALLET_CREDITED', async () => {
        const evIds = await migPool.query(
            `INSERT INTO public.vietqr_webhook_events
                (nhacungcap, sotaikhoannhan, magiaodichngoai, sotien, sotienconlai, trangthaixuly, trangthaixulydu, tenantid, branchid, noidungck)
             VALUES
                ('SEPAY_WEBHOOK', '123456', $1, 200000, 150000, 'ALREADY_PAID', 'PENDING_ACTION', $3, $4, 'Chuyen du 150k'),
                ('SEPAY_WEBHOOK', '123456', $2, 100000, 100000, 'ALREADY_PAID', 'PENDING_ACTION', $3, $4, 'Chuyen du 100k')
             RETURNING id`,
            [`VQR_EXT_1_${RUN_TAG}`, `VQR_EXT_2_${RUN_TAG}`, TENANT_ID, BRANCH_ID]
        );
        const ev1Id = evIds.rows[0].id;
        const ev2Id = evIds.rows[1].id;

        // Thu ngân gọi không PIN -> 403 CAN_PIN_QUAN_LY
        const noPinCash = await api(baseUrl, 'POST', '/api/vietqr/resolve-overpayment', cashierToken, {
            webhookEventId: ev1Id,
            action: 'CASH_RETURNED',
        });
        assert.equal(noPinCash.status, 403);
        assert.equal(noPinCash.json.code, 'CAN_PIN_QUAN_LY');

        const noPinWallet = await api(baseUrl, 'POST', '/api/vietqr/resolve-overpayment', cashierToken, {
            webhookEventId: ev2Id,
            action: 'WALLET_CREDITED',
            maKH,
        });
        assert.equal(noPinWallet.status, 403);
        assert.equal(noPinWallet.json.code, 'CAN_PIN_QUAN_LY');

        // Thu ngân có PIN Quản lý -> thành công + ghi Audit_Logs có nguoiDuyet
        const okCash = await api(baseUrl, 'POST', '/api/vietqr/resolve-overpayment', cashierToken, {
            webhookEventId: ev1Id,
            action: 'CASH_RETURNED',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        });
        assert.equal(okCash.status, 200, `Resolve CASH_RETURNED lỗi: ${JSON.stringify(okCash.json)}`);
        assert.ok(okCash.json.maPhieuTC);

        const okWallet = await api(baseUrl, 'POST', '/api/vietqr/resolve-overpayment', cashierToken, {
            webhookEventId: ev2Id,
            action: 'WALLET_CREDITED',
            maKH,
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        });
        assert.equal(okWallet.status, 200, `Resolve WALLET_CREDITED lỗi: ${JSON.stringify(okWallet.json)}`);
        assert.equal(Number(okWallet.json.soDuViMoi), 110000);
    });

    it('[FS-022 / A4-005] Kill-Chain: Nạp ví không PIN, vượt hạn mức, hạch toán sổ quỹ ca & Race Condition quà sinh nhật', async () => {
        // 1. Nạp ví không PIN -> 403 CAN_PIN_QUAN_LY
        const noPin = await api(baseUrl, 'POST', `/api/crm/customers/${maKH}/wallet-topup`, cashierToken, {
            soTien: 100000,
            loaiGD: 'TOPUP',
        });
        assert.equal(noPin.status, 403);
        assert.equal(noPin.json.code, 'CAN_PIN_QUAN_LY');

        // 2. Vượt hạn mức > 10.000.000đ -> 400 WALLET_LIMIT_EXCEEDED
        const overLimit = await api(baseUrl, 'POST', `/api/crm/customers/${maKH}/wallet-topup`, cashierToken, {
            soTien: 15000000,
            loaiGD: 'TOPUP',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        });
        assert.equal(overLimit.status, 400);
        assert.equal(overLimit.json.code, 'WALLET_LIMIT_EXCEEDED');

        // 3. Nạp ví hợp lệ có PIN Quản lý -> cộng ví + ghi PhieuThuChiLatVat LoaiPhieu=1 + ghi Audit_Logs
        const dsBefore = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(dsBefore.status, 200);
        const lyThuyetBefore = Number(dsBefore.json.doiSoat.tienMatLyThuyet);
        assert.ok(Number.isFinite(lyThuyetBefore), 'tienMatLyThuyet phải là số hợp lệ');

        const okTopup = await api(baseUrl, 'POST', `/api/crm/customers/${maKH}/wallet-topup`, cashierToken, {
            soTien: 500000,
            loaiGD: 'TOPUP',
            phuongThucTT: 'TIEN_MAT',
            managerPin: MGR_PIN,
            maNVDuyet: mgrMaNV,
        });
        assert.equal(okTopup.status, 200, `Topup lỗi: ${JSON.stringify(okTopup.json)}`);
        assert.ok(okTopup.json.maPhieuTC, 'Nạp ví tiền mặt bắt buộc tạo phiếu THU vào sổ quỹ ca');

        const dsAfter = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(Number(dsAfter.json.doiSoat.tienMatLyThuyet), lyThuyetBefore + 500000, 'Tiền mặt lý thuyết phải tăng đúng 500k');

        // 4. Race Condition quà sinh nhật: bắn song song 5 request -> chỉ tặng ĐÚNG 1 lần 30.000đ
        const bdayCalls = Array.from({ length: 5 }, () =>
            api(baseUrl, 'POST', '/api/crm/zns/trigger-birthday', mgrToken, { tangCashback: 30000 })
        );
        await Promise.all(bdayCalls);

        const bdayCheck = await withTenantTx(pool, TENANT_ID, async (client) => {
            const [khR, znsR] = await Promise.all([
                client.query(`SELECT soduvi FROM public.khachhang WHERE makh = $1`, [maKH_Bday]),
                client.query(
                    `SELECT COUNT(*)::int AS cnt FROM public.zalo_zns_outbox WHERE makh = $1 AND loaitin = 'BIRTHDAY'`,
                    [maKH_Bday]
                ),
            ]);
            return { soduvi: Number(khR.rows[0].soduvi), znsCnt: znsR.rows[0].cnt };
        });
        assert.equal(bdayCheck.soduvi, 30000, 'Race quà sinh nhật chỉ được cộng đúng 1 lần 30.000đ!');
        assert.equal(bdayCheck.znsCnt, 1, 'Zalo_ZNS_Outbox chỉ được ghi đúng 1 dòng BIRTHDAY trong tháng!');
    });

    it('[FS-032 / A3-015] Kill-Chain: Công nợ B2B (house_accounts) chặn dư nợ âm & hạch toán tiền vào sổ quỹ ca đang mở', async () => {
        const acctRes = await api(baseUrl, 'POST', '/api/finance/house-accounts', mgrToken, {
            accountCode: `B2B_${RUN_TAG.slice(-5)}`,
            companyName: 'Công ty B2B Test',
            creditLimit: 500000,
        });
        assert.equal(acctRes.status, 201);
        const acctId = acctRes.json.account.id;

        const chRes = await api(baseUrl, 'POST', `/api/finance/house-accounts/${acctId}/charge`, cashierToken, {
            amount: 300000,
            maHoaDon: 'HD_B2B_B21',
            note: 'Ghi nợ cà phê sáng',
        });
        assert.equal(chRes.status, 201);
        assert.equal(Number(chRes.json.account.current_balance), 300000);

        // Kill-Chain: trả vượt dư nợ (400k > 300k) để ép dư nợ âm -> CHẶN 409 OVERPAYMENT_NOT_ALLOWED
        const overRepay = await api(baseUrl, 'POST', `/api/finance/house-accounts/${acctId}/repayment`, cashierToken, {
            amount: 400000,
            paymentMethod: 'TIEN_MAT',
        });
        assert.equal(overRepay.status, 409);
        assert.equal(overRepay.json.code, 'OVERPAYMENT_NOT_ALLOWED');

        // Trả nợ hợp lệ 200.000đ tiền mặt -> số dư còn 100.000đ + tiền mặt lý thuyết ca tăng thêm 200.000đ + Audit_Logs
        const dsBefore = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        const lyThuyetBefore = Number(dsBefore.json.doiSoat.tienMatLyThuyet);
        assert.ok(Number.isFinite(lyThuyetBefore), 'tienMatLyThuyet phải là số hợp lệ');

        const okRepay = await api(baseUrl, 'POST', `/api/finance/house-accounts/${acctId}/repayment`, cashierToken, {
            amount: 200000,
            paymentMethod: 'TIEN_MAT',
            note: 'Thu nợ tiền mặt đợt 1',
        });
        assert.equal(okRepay.status, 201, `Repayment lỗi: ${JSON.stringify(okRepay.json)}`);
        assert.equal(Number(okRepay.json.account.current_balance), 100000);
        assert.ok(okRepay.json.maPhieuTC, 'Thu nợ B2B tiền mặt phải tạo PhieuThuChiLatVat');

        const dsAfter = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(Number(dsAfter.json.doiSoat.tienMatLyThuyet), lyThuyetBefore + 200000);
    });

    it('[FS-031 / A3-014 & FS-015 / A2-003] Kill-Chain: Bàn giao ca gửi expectedCash giả + Brute-Force PIN 429 + Rút két PENDING_RECEIPT khi chốt ca', async () => {
        const dsNow = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(dsNow.status, 200);
        const maCa = dsNow.json.doiSoat.maCaThuNgan;
        const serverExpectedCash = Number(dsNow.json.doiSoat.tienMatLyThuyet);
        assert.ok(Number.isFinite(serverExpectedCash) && serverExpectedCash > 0);

        // 1. [FS-031] Bàn giao ca gửi expectedCash giả = 100.000đ khớp countedCash = 100.000đ
        // Server PHẢI bỏ qua expectedCash client, tự tính từ DB và ghi variance = 100000 - serverExpectedCash
        const handoverFake = await api(baseUrl, 'POST', `/api/shifts/${maCa}/handover`, cashierToken, {
            outgoingStaffId: cashierMaNV,
            outgoingPin: CASHIER_PIN,
            incomingStaffId: staffInMaNV,
            incomingPin: STAFF_IN_PIN,
            expectedCash: 100000,
            countedCash: 100000,
            note: 'Cố tình gửi expectedCash giả',
        });
        assert.equal(handoverFake.status, 201, `Handover lỗi: ${JSON.stringify(handoverFake.json)}`);
        assert.equal(Number(handoverFake.json.handover.expected_cash), serverExpectedCash);
        assert.equal(Number(handoverFake.json.handover.variance_amount), 100000 - serverExpectedCash);

        // 2. [FS-031] Brute-Force PIN trên bàn giao ca -> 5 lần sai bị 403, lần thứ 6 bị khóa 429 PIN_RATE_LIMITED
        for (let i = 0; i < 5; i += 1) {
            const bad = await api(baseUrl, 'POST', `/api/shifts/${maCa}/handover`, cashierToken, {
                outgoingStaffId: cashierMaNV,
                outgoingPin: CASHIER_PIN,
                incomingStaffId: staffInMaNV,
                incomingPin: `00000${i}`,
                countedCash: serverExpectedCash,
            });
            assert.equal(bad.status, 403);
        }
        const blocked = await api(baseUrl, 'POST', `/api/shifts/${maCa}/handover`, cashierToken, {
            outgoingStaffId: cashierMaNV,
            outgoingPin: CASHIER_PIN,
            incomingStaffId: staffInMaNV,
            incomingPin: STAFF_IN_PIN, // Kể cả nhập đúng PIN lúc này vẫn phải bị chặn 429!
            countedCash: serverExpectedCash,
        });
        assert.equal(blocked.status, 429);
        assert.equal(blocked.json.code, 'PIN_RATE_LIMITED');

        // 3. [FS-015] Rút két giả PENDING_RECEIPT không được trừ khi chốt ca
        const fakeSafeDropAmount = 400000;
        const safeDropRes = await api(baseUrl, 'POST', '/api/ca/thuchi', cashierToken, {
            loaiThuChi: 'RUT_KET',
            soTien: fakeSafeDropAmount,
            lyDo: 'Thu ngân tạo phiếu rút két chưa được Chủ quán nhận',
        });
        assert.equal(safeDropRes.status, 201);
        assert.equal(safeDropRes.json.trangThaiXacNhan, 'PENDING_RECEIPT');
        const maPhieuRutKet = safeDropRes.json.maPhieuTC;

        // X-Report vẫn giữ nguyên serverExpectedCash (không trừ 400k PENDING_RECEIPT)
        const dsWithPending = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(Number(dsWithPending.json.doiSoat.rutKet), 0);
        assert.equal(Number(dsWithPending.json.doiSoat.rutKetChoXacNhan), fakeSafeDropAmount);
        assert.equal(Number(dsWithPending.json.doiSoat.tienMatLyThuyet), serverExpectedCash);

        // Chốt ca gửi tienMatThucTe = serverExpectedCash - fakeSafeDropAmount (tin rằng phiếu rút két đã trừ) -> BỊ CHẶN 422 BLIND_RECOUNT_REQUIRED!
        const closeFail = await api(baseUrl, 'POST', '/api/ca/dong', cashierToken, {
            tienMatThucTe: serverExpectedCash - fakeSafeDropAmount,
        });
        assert.equal(closeFail.status, 422);
        assert.equal(closeFail.json.code, 'BLIND_RECOUNT_REQUIRED');

        // Quản lý xác nhận CONFIRMED phiếu rút két -> bây giờ mới trừ đúng 400.000đ -> chốt ca khớp 0đ thành công!
        const confirmRes = await api(baseUrl, 'POST', `/api/ca/safe-drop/${maPhieuRutKet}/confirm`, mgrToken, {
            status: 'CONFIRMED',
        });
        assert.equal(confirmRes.status, 200);

        const dsAfterConfirm = await api(baseUrl, 'GET', '/api/ca/doisoat', mgrToken);
        assert.equal(Number(dsAfterConfirm.json.doiSoat.rutKet), fakeSafeDropAmount);
        assert.equal(Number(dsAfterConfirm.json.doiSoat.tienMatLyThuyet), serverExpectedCash - fakeSafeDropAmount);

        const closeOk = await api(baseUrl, 'POST', '/api/ca/dong', cashierToken, {
            tienMatThucTe: serverExpectedCash - fakeSafeDropAmount,
            confirmRecount: true,
        });
        assert.equal(closeOk.status, 200, `Chốt ca sau confirm lỗi: ${JSON.stringify(closeOk.json)}`);
        assert.equal(Number(closeOk.json.doiSoat.chenhLech), 0);
    });
});
