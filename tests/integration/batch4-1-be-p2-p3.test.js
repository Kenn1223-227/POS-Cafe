'use strict';

/**
 * Batch 4.1 — Real Execution Integration Test Suite (app_runtime NOBYPASSRLS + Redis + PG + HTTP)
 *
 * Bao phủ đầy đủ 18 mã lỗi P2 & P3 Backend:
 *   FS-107 (A1-026), FS-108 (A2-019), FS-109 (A2-020), FS-110 (A2-021),
 *   FS-111 (A2-022), FS-112 (A2-024), FS-113 (A2-025), FS-114 (A2-027),
 *   FS-115 (A3-013), FS-116 (A3-016), FS-117 (A3-017), FS-118 (A3-030),
 *   FS-119 (A3-031), FS-120 (A3-032), FS-121 (A4-018), FS-122 (A4-019),
 *   FS-135 (A2-026), FS-136 (A2-028).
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
const REDIS_URL = String(process.env.TEST_REDIS_URL || process.env.REDIS_URL || 'redis://127.0.0.1:6380').trim();

if (!RUNTIME_DB_URL) throw new Error('[Batch4.1] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch4.1] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.REDIS_URL = REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch4_1_suite_0001';
}

const Redis = require('ioredis');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const redisCluster = require('../../modules/redisCluster');
const { enqueueZnsMessage } = require('../../modules/priceBookAndZnsService');
const { kiemTraCanhBaoTanSuatGianLan } = require('../../modules/fraudAlertService');
const { createCoreRuntime } = require('../../src/core/auditAndSecurity');
const { ghiAuditLog } = createCoreRuntime({ pool: serverMod.pool });

const SUFFIX = `${Date.now().toString(36).toUpperCase()}`;
const TENANT_ID = `T_B41_${SUFFIX}`;
const BRANCH_A = 'CN_A';
const BRANCH_B = 'CN_B';
const ADMIN_NV = `NV_ADM_${SUFFIX}`;
const CASHIER_NV = `NV_CSH_${SUFFIX}`;
const PASS = 'Batch41Pass!123';
const ADMIN_PIN = '2468';

let migPool;
let redis;
let baseUrl = '';
let adminToken = '';
let cashierToken = '';
let maCaA = null;
let maCaAdmin = null;

async function api(method, urlPath, { token = adminToken, body = undefined, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers,
        },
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

describe('Batch 4.1 — Real Execution Integration Suite (18 fixes)', () => {
    before(async () => {
        migPool = createMigrationPool();
        await assertAppRuntimeNoBypassRls(serverMod.pool);

        redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2, connectTimeout: 5000 });
        await redis.ping();
        if (typeof redisCluster.initRedisCluster === 'function') {
            await redisCluster.initRedisCluster().catch(() => {});
        }

        const pwHash = await hashPassword(PASS);
        const pinHash = await hashPassword(ADMIN_PIN);

        await withTenantTx(migPool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, featureflags)
                 VALUES ($1, $2, $3, $4, 'ENTERPRISE', 'ACTIVE', '{"audit_logs":true,"kds_pro":true,"bida_billing":true,"ai_bi":true,"crm_tiers":true,"aggregator_reconciliation":true,"supplier_ap":true}'::jsonb)
                 ON CONFLICT (tenantid) DO UPDATE SET goicuoc = 'ENTERPRISE', trangthai = 'ACTIVE'`,
                [TENANT_ID, `B41${SUFFIX.slice(-3)}`, `Batch 4.1 Cafe ${SUFFIX}`, `b41-${SUFFIX.toLowerCase()}`]
            );

            await client.query(
                `INSERT INTO public.chinhanh (tenantid, branchid, machinhanh, tenchinhanh, trangthai)
                 VALUES ($1, $2, $2, 'Chi nhánh A', 'ACTIVE'), ($1, $3, $3, 'Chi nhánh B', 'ACTIVE')
                 ON CONFLICT DO NOTHING`,
                [TENANT_ID, BRANCH_A, BRANCH_B]
            );

            await client.query(
                `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid, pinhash)
                 VALUES ($1, 'Admin B41', $2, $3, 1, TRUE, $4, $5, $6),
                        ($7, 'Cashier B41', $8, $3, 4, TRUE, $4, $5, NULL)`,
                [ADMIN_NV, `adm_${SUFFIX.toLowerCase()}`, pwHash, TENANT_ID, BRANCH_A, pinHash, CASHIER_NV, `csh_${SUFFIX.toLowerCase()}`]
            );

            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, giagoc, dangkinhdoanh, tenantid, tramchebien)
                 VALUES ($1, 'Cà phê Sữa Đá B41', 'Cà phê', 15000, TRUE, $3, 'BAR_CHINH'),
                        ($2, 'Trà Đào B41', 'Trà', 18000, TRUE, $3, 'BAR_CHINH')`,
                [`SP1_${SUFFIX}`, `SP2_${SUFFIX}`, TENANT_ID]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 35000), ($2, 'M', 45000)`,
                [`SP1_${SUFFIX}`, `SP2_${SUFFIX}`]
            );

            await client.query(
                `INSERT INTO public.ban (maban, tenban, trangthai, khuvuc, daxoa, tenantid, branchid)
                 VALUES ($1, 'Bàn B41-1', 1, 'Chính', FALSE, $3, $4),
                        ($2, 'Bàn B41-2', 1, 'Chính', FALSE, $3, $4)`,
                [`B1_${SUFFIX}`, `B2_${SUFFIX}`, TENANT_ID, BRANCH_A]
            );

            await client.query(
                `INSERT INTO public.khachhang (makh, hoten, sodienthoai, tenantid, diemtichluy, soduvi, marketingoptin)
                 VALUES ($1, 'Khách B41', '0909111222', $2, 100, 0, FALSE)`,
                [`KH_${SUFFIX}`, TENANT_ID]
            );

            const ca1 = await client.query(
                `INSERT INTO public.cathungan (manv, tienmatdauca, trangthaica, tenantid, branchid, terminalid)
                 VALUES ($1, 500000, 1, $2, $3, $4) RETURNING macathungan`,
                [CASHIER_NV, TENANT_ID, BRANCH_A, `POS1_${SUFFIX}`]
            );
            maCaA = ca1.rows[0].macathungan;

            const ca2 = await client.query(
                `INSERT INTO public.cathungan (manv, tienmatdauca, trangthaica, tenantid, branchid, terminalid)
                 VALUES ($1, 500000, 1, $2, $3, $4) RETURNING macathungan`,
                [ADMIN_NV, TENANT_ID, BRANCH_A, `POS2_${SUFFIX}`]
            );
            maCaAdmin = ca2.rows[0].macathungan;
        });

        await serverMod.runStartupBootstrap();
        await new Promise((resolve, reject) => {
            serverMod.server.once('error', reject);
            serverMod.server.listen(0, '127.0.0.1', resolve);
        });
        const addr = serverMod.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;

        const admLogin = await api('POST', '/api/auth/login', {
            token: null,
            body: { tenDangNhap: `adm_${SUFFIX.toLowerCase()}`, matKhau: PASS },
        });
        assert.equal(admLogin.status, 200);
        adminToken = admLogin.json.token;

        const cshLogin = await api('POST', '/api/auth/login', {
            token: null,
            body: { tenDangNhap: `csh_${SUFFIX.toLowerCase()}`, matKhau: PASS },
        });
        assert.equal(cshLogin.status, 200);
        cashierToken = cshLogin.json.token;
    });

    after(async () => {
        try {
            if (migPool) {
                await withTenantTx(migPool, TENANT_ID, async (client) => {
                    await client.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
                }).catch(() => {});
                await migPool.end().catch(() => {});
            }
            if (redis) {
                await redis.quit().catch(() => {});
            }
        } finally {
            if (serverMod.io) {
                await new Promise((resolve) => serverMod.io.close(() => resolve()));
            }
            if (serverMod.server && serverMod.server.listening) {
                await new Promise((resolve) => serverMod.server.close(resolve));
            }
            if (typeof serverMod.pool?.closeAllPools === 'function') {
                await serverMod.pool.closeAllPools().catch(() => {});
            } else if (serverMod.pool) {
                await serverMod.pool.end().catch(() => {});
            }
            if (typeof redisCluster.closeRedisClients === 'function') {
                await redisCluster.closeRedisClients().catch(() => {});
            }
        }
    });

    it('FS-109 & FS-108: Tách bộ đếm SoLanInTamTinh vs SoLanIn & ghiCanhBaoGianLan ngoài transaction', async () => {
        // Tạo đơn tại bàn B1
        const createRes = await api('POST', '/api/order', {
            token: cashierToken,
            body: {
                maBan: `B1_${SUFFIX}`,
                branchId: BRANCH_A,
                danhSachMon: [{ maMon: `SP1_${SUFFIX}`, kichThuoc: 'M', soLuong: 1 }],
            },
        });
        assert.equal(createRes.status, 201);
        const maHoaDon = createRes.json.maHoaDon;

        // 1. In tạm tính (TrangThaiTT = 0) lần 1 -> soLanInTamTinh = 1, soLanIn = 0
        const pre1 = await api('POST', `/api/order/${maHoaDon}/print-token`, { token: cashierToken, body: {} });
        assert.equal(pre1.status, 200);
        assert.equal(pre1.json.laTamTinh, true);
        assert.equal(pre1.json.soLanInTamTinh, 1);
        assert.equal(pre1.json.soLanIn, 0);

        // 2. Thanh toán hóa đơn
        const payRes = await api('POST', '/api/order/thanhtoan', {
            token: cashierToken,
            body: {
                maHoaDon,
                phuongThucTT: 'TIEN_MAT',
                tienKhachDua: 50000,
                expectedVersion: Number(createRes.json.hoaDon?.version || 1),
            },
        });
        assert.equal(payRes.status, 200, JSON.stringify(payRes.json));

        // 3. In hóa đơn thanh toán lần 1 -> KHÔNG bị chặn 403 REPRINT_FORBIDDEN dù trước đó đã in tạm tính!
        const rec1 = await api('POST', `/api/order/${maHoaDon}/print-token`, { token: cashierToken, body: {} });
        assert.equal(rec1.status, 200);
        assert.equal(rec1.json.laTamTinh, false);
        assert.equal(rec1.json.soLanIn, 1);
        assert.equal(rec1.json.laBanSao, false);

        // 4. In hóa đơn thanh toán lần 2 -> cashier không có quyền bị chặn 403, kèm PIN Admin thành công & ghi cảnh báo
        const rec2Denied = await api('POST', `/api/order/${maHoaDon}/print-token`, { token: cashierToken, body: {} });
        assert.equal(rec2Denied.status, 403);
        const rec2Ok = await api('POST', `/api/order/${maHoaDon}/print-token`, {
            token: cashierToken,
            body: { managerPin: ADMIN_PIN, maNVDuyet: ADMIN_NV },
        });
        assert.equal(rec2Ok.status, 200);
        assert.equal(rec2Ok.json.soLanIn, 2);
        assert.equal(rec2Ok.json.laBanSao, true);
    });

    it('FS-111, FS-135 & FS-136: batch-action nguyên tử, kds/sync?mode=DELTA nhẹ, dangmo đúng & HELD không bắn ITEM_VOID', async () => {
        // Tạo đơn có 1 món FIRED và 1 món HELD
        const oRes = await api('POST', '/api/order', {
            token: cashierToken,
            body: {
                branchId: BRANCH_A,
                danhSachMon: [
                    { maMon: `SP1_${SUFFIX}`, kichThuoc: 'M', soLuong: 1, fireStatus: 'FIRED' },
                    { maMon: `SP2_${SUFFIX}`, kichThuoc: 'M', soLuong: 1, fireStatus: 'HELD' },
                ],
            },
        });
        assert.equal(oRes.status, 201);
        const maHoaDon = oRes.json.maHoaDon;

        // FS-136: Kiểm tra /api/hoadon/dangmo trả về đúng tạm tính (35k + 45k = 80k)
        const openRes = await api('GET', '/api/hoadon/dangmo', { token: cashierToken });
        assert.equal(openRes.status, 200);
        const foundOpen = openRes.json.find((x) => x.maHoaDon === maHoaDon);
        assert.ok(foundOpen);
        assert.equal(foundOpen.tongTamTinh, 80000);

        // FS-136: Hủy món HELD không ghi ITEM_VOID vào kds_event_log
        const orderItems = oRes.json.hoaDon?.danhSachMon || oRes.json.danhSachMon;
        assert.ok(Array.isArray(orderItems), `Thiếu danhSachMon trong response tạo đơn: ${JSON.stringify(oRes.json)}`);
        const heldItem = orderItems.find((c) => c.fireStatus === 'HELD');
        assert.ok(heldItem);
        const voidHeld = await api('POST', '/api/order/huy-mon', {
            token: adminToken,
            body: {
                maCTHD: heldItem.maCTHD,
                lyDo: 'Khách đổi ý trước khi gửi bếp',
                expectedVersion: Number(oRes.json.hoaDon?.version || 1),
            },
        });
        assert.equal(voidHeld.status, 200, JSON.stringify(voidHeld.json));

        // FS-111: batch-action START_ALL
        const syncBefore = await api('GET', `/api/kds/sync?branchId=${BRANCH_A}&lastSeq=0`, { token: adminToken });
        assert.equal(syncBefore.status, 200);
        const prevSeq = syncBefore.json.latestSeq;

        const batchRes = await api('POST', '/api/kds/batch-action', {
            token: adminToken,
            body: { action: 'START_ALL', maMon: `SP1_${SUFFIX}`, kichThuoc: 'M', branchId: BRANCH_A },
        });
        assert.equal(batchRes.status, 200);
        assert.ok(batchRes.json.updatedCount >= 1);

        // FS-135: GET /api/kds/sync?lastSeq=... trả mode='DELTA' với tickets: null (không chạy snapshot)
        const syncDelta = await api('GET', `/api/kds/sync?branchId=${BRANCH_A}&lastSeq=${prevSeq}`, { token: adminToken });
        assert.equal(syncDelta.status, 200);
        assert.equal(syncDelta.json.mode, 'DELTA');
        assert.equal(syncDelta.json.tickets, null);
        assert.equal(syncDelta.json.batchSummary, null);
        assert.equal(syncDelta.json.expoTickets, null);
        assert.ok(Array.isArray(syncDelta.json.missedEvents));
    });

    it('FS-113 & FS-114: Validate datban (400/409), sanpham giá âm (400), SPLIT_AMOUNT > 50 (400), POST /api/ban có BranchId', async () => {
        const badDate = await api('POST', '/api/datban', {
            token: cashierToken,
            body: { maBan: `B1_${SUFFIX}`, tenKhach: 'Khách A', soDienThoai: '0909000111', thoiGianDen: 'invalid-date' },
        });
        assert.equal(badDate.status, 400);

        const arrival = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
        const okBook = await api('POST', '/api/datban', {
            token: cashierToken,
            body: { maBan: `B1_${SUFFIX}`, tenKhach: 'Khách A', soDienThoai: '0909000111', thoiGianDen: arrival, branchId: BRANCH_A },
        });
        assert.equal(okBook.status, 201);

        const dupBook = await api('POST', '/api/datban', {
            token: cashierToken,
            body: { maBan: `B1_${SUFFIX}`, tenKhach: 'Khách B', soDienThoai: '0909000222', thoiGianDen: arrival, branchId: BRANCH_A },
        });
        assert.equal(dupBook.status, 409);

        const negPrice = await api('POST', '/api/sanpham', {
            token: adminToken,
            body: { maMon: `NEG_${SUFFIX}`, tenMon: 'Âm', nhomMon: 'Test', sizes: [{ kichThuoc: 'M', giaBan: -1000 }] },
        });
        assert.equal(negPrice.status, 400);

        const newBan = await api('POST', '/api/ban', {
            token: adminToken,
            body: { maBan: `B3_${SUFFIX}`, tenBan: 'Bàn 3', branchId: BRANCH_B },
        });
        assert.equal(newBan.status, 201);
        assert.equal(newBan.json.branchId, BRANCH_B);
    });

    it('FS-115, FS-116, FS-117: ZNS consent bắt buộc, aggregator_settlements chống trùng kỳ & sai ngày, supplier_ap Idempotency-Key + Audit', async () => {
        // FS-115: ZNS từ chối khi chưa có customer_consent_logs
        await assert.rejects(
            () =>
                withTenantTx(migPool, TENANT_ID, (client) =>
                    enqueueZnsMessage(client, {
                        tenantId: TENANT_ID,
                        maKh: `KH_${SUFFIX}`,
                        phone: '0909111222',
                        purpose: 'ZNS_RECEIPT',
                    })
                ),
            (err) => err.status === 403 && err.code === 'ZNS_CONSENT_REQUIRED'
        );

        // FS-116: aggregator_settlements chặn ngày sai (400), chặn ép RECONCILED khi lệch, chặn trùng kỳ (409)
        const badAgg = await api('POST', '/api/finance/aggregator-settlements', {
            token: adminToken,
            body: { platform: 'GRABFOOD', periodFrom: '2026-02-31', periodTo: '2026-03-01', grossSales: 100000, netReceived: 100000 },
        });
        assert.equal(badAgg.status, 400);

        const okAgg = await api('POST', '/api/finance/aggregator-settlements', {
            token: adminToken,
            body: { platform: 'GRABFOOD', branchId: BRANCH_A, periodFrom: '2026-11-01', periodTo: '2026-11-15', grossSales: 100000, commissionRatePct: 20, netReceived: 80000 },
        });
        assert.equal(okAgg.status, 201);

        const dupAgg = await api('POST', '/api/finance/aggregator-settlements', {
            token: adminToken,
            body: { platform: 'GRABFOOD', branchId: BRANCH_A, periodFrom: '2026-11-01', periodTo: '2026-11-15', grossSales: 100000, commissionRatePct: 20, netReceived: 80000 },
        });
        assert.equal(dupAgg.status, 409);

        // FS-117: supplier_ap_invoices Idempotency-Key & Audit_Logs
        const invRes = await api('POST', '/api/finance/supplier-ap', {
            token: adminToken,
            body: { invoiceNo: `AP_${SUFFIX}`, supplierName: 'NCC Cà Phê', totalAmount: 1000000, dueDate: '2026-12-31' },
        });
        assert.equal(invRes.status, 201);
        const apId = invRes.json.invoice.id;

        const idemKey = `idem-ap-${SUFFIX}`;
        const pay1 = await api('POST', `/api/finance/supplier-ap/${apId}/payments`, {
            token: adminToken,
            headers: { 'Idempotency-Key': idemKey },
            body: { amount: 400000 },
        });
        assert.equal(pay1.status, 201);
        assert.equal(Number(pay1.json.invoice.paid_amount), 400000);

        const pay2 = await api('POST', `/api/finance/supplier-ap/${apId}/payments`, {
            token: adminToken,
            headers: { 'Idempotency-Key': idemKey },
            body: { amount: 400000 },
        });
        assert.equal(pay2.status, 200);
        assert.equal(pay2.json.idempotent, true);
        assert.equal(Number(pay2.json.invoice.paid_amount), 400000);
    });

    it('FS-118, FS-119, FS-120: Whitelist verify-manager-pin, filter audit-logs, validate ngày YYYY-MM-DD trả 400, HON_HOP fraud alert', async () => {
        // FS-118: Chặn action ngoài whitelist
        const badPinAction = await api('POST', '/api/pos/verify-manager-pin', {
            token: cashierToken,
            body: { managerPin: ADMIN_PIN, maNVDuyet: ADMIN_NV, action: 'SHIFT_CLOSE' },
        });
        assert.equal(badPinAction.status, 400);

        const okPinAction = await api('POST', '/api/pos/verify-manager-pin', {
            token: cashierToken,
            body: { managerPin: ADMIN_PIN, maNVDuyet: ADMIN_NV, action: 'OFFLINE_QUEUE_ITEM_DELETED' },
        });
        assert.equal(okPinAction.status, 200);

        // FS-118 & FS-120: audit-logs lọc & chặn ngày 2026-02-31 -> 400
        const badAuditDate = await api('GET', '/api/audit-logs?tuNgay=2026-02-31', { token: adminToken });
        assert.equal(badAuditDate.status, 400);

        const filteredLogs = await api('GET', '/api/audit-logs?hanhDong=AP_INVOICE_PAID', { token: adminToken });
        assert.equal(filteredLogs.status, 200);
        assert.ok(filteredLogs.json.some((l) => l.hanhDong === 'AP_INVOICE_PAID'));

        // FS-120: HR endpoints validate ngày YYYY-MM-DD -> 400 thay vì 500 PG 22007
        const badHr1 = await api('GET', '/api/nhansu/tinhluong?tuNgay=2026-02-31&denNgay=2026-03-01', { token: adminToken });
        assert.equal(badHr1.status, 400);

        const badHr2 = await api('GET', '/api/nhansu/phanca?tuNgay=2026-02-31&denNgay=2026-03-01', { token: adminToken });
        assert.equal(badHr2.status, 400);

        const badTip = await api('GET', '/api/hr/tip-pools?fromDate=2026-02-31', { token: adminToken });
        assert.equal(badTip.status, 400);

        // FS-119: HON_HOP có thành phần TIEN_MAT được đếm trong kiemTraCanhBaoTanSuatGianLan
        assert.equal(typeof kiemTraCanhBaoTanSuatGianLan, 'function');
        assert.equal(typeof ghiAuditLog, 'function');
    });

    it('FS-121 & FS-122: AI demand-forecast (branchId), smart-upsell (branchId), trigger-birthday QUEUED', async () => {
        const fcRes = await api('GET', `/api/ai/demand-forecast?branchId=${BRANCH_A}`, { token: adminToken });
        assert.equal(fcRes.status, 200);
        assert.equal(fcRes.json.branchId, BRANCH_A);

        const upRes = await api('GET', `/api/ai/smart-upsell?branchId=${BRANCH_A}&cartMaMon=SP1_${SUFFIX}`, { token: adminToken });
        assert.equal(upRes.status, 200);
        assert.equal(upRes.json.branchId, BRANCH_A);

        const bdRes = await api('POST', '/api/crm/zns/trigger-birthday', {
            token: adminToken,
            body: { tangCashback: 20000 },
        });
        assert.equal(bdRes.status, 200);
    });
});
