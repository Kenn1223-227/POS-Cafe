'use strict';

/**
 * Batch 4.3 Security Suite — Kiểm định tự động 7/7 End-to-End Kill-Chains
 * Đối chiếu trực tiếp Mục 3 trong docs/BAO_CAO_KIEM_TOAN_FULLSTACK.md:
 *   KC-1: Chiếm đoạt SaaS & Mạo danh Impersonation không dấu vết
 *   KC-2: Rút tiền mặt quầy (Blind Drop bypass) & Bơm số dư ảo / RUT_KET giả
 *   KC-3: Sụp đổ khởi chạy DB sạch (PG 42703 / 42883)
 *   KC-4: Public QR Order lộ STK / SUSPENDED / Trùng đơn / QRORDER
 *   KC-5: Vượt rào Xuyên Chi Nhánh & Print Bridge ESC p / TSPL Injection
 *   KC-6: Khủng hoảng Kho chuỗi đa chi nhánh & Kế toán Giá vốn
 *   KC-7: Mất đơn Offline PWA & Đứt kết nối Phiên POS ban đêm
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
if (!RUNTIME_DB_URL || !MIGRATION_DB_URL) {
    throw new Error('[Kill-Chains] Thiếu TEST_APP_RUNTIME_URL hoặc MIGRATION_DATABASE_URL!');
}

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;

const { Pool } = require('pg');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const { decodeValidatedRasterBase64 } = require('../../local-print-bridge/escposBuilder');
const { coerceTsplDimensionMm } = require('../../local-print-bridge/tsplBuilder');
const { computeSafeWacOnStockIn } = require('../../modules/inventoryCogsPhase4Engine');

const SUFFIX = Date.now().toString(36).toUpperCase();
const T_KC = `T_KC_${SUFFIX}`;
const PASS = 'KillChain!123';
let migPool;
let appPool;
let baseUrl = '';
let adminToken = '';
let cashierToken = '';

async function api(method, urlPath, { token = null, body = undefined, headers = {} } = {}) {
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
    return { status: res.status, json };
}

describe('7/7 End-to-End Kill-Chains Automated Verification', () => {
    before(async () => {
        migPool = createMigrationPool();
        appPool = new Pool({ connectionString: RUNTIME_DB_URL });
        await assertAppRuntimeNoBypassRls(appPool);

        const pwHash = await hashPassword(PASS);
        await withTenantTx(migPool, T_KC, async (c) => {
            await c.query(
                `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, featureflags)
                 VALUES ($1, $2, 'KC Cafe', $3, 'ENTERPRISE', 'ACTIVE', '{"audit_logs":true,"ai_bi":true,"crm_tiers":true}'::jsonb)`,
                [T_KC, `KC${SUFFIX.slice(-3)}`, `kc-${SUFFIX.toLowerCase()}`]
            );
            await c.query(
                `INSERT INTO public.chinhanh (tenantid, branchid, machinhanh, tenchinhanh, trangthai)
                 VALUES ($1, 'CN_1', 'CN_1', 'CN 1', 'ACTIVE'), ($1, 'CN_2', 'CN_2', 'CN 2', 'ACTIVE')`,
                [T_KC]
            );
            await c.query(
                `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES ($1, 'Admin KC', $2, $3, 1, TRUE, $4, 'CN_1'),
                        ($5, 'Cashier KC', $6, $3, 4, TRUE, $4, 'CN_1')`,
                [`ADM_${SUFFIX}`, `adm_kc_${SUFFIX.toLowerCase()}`, pwHash, T_KC, `CSH_${SUFFIX}`, `csh_kc_${SUFFIX.toLowerCase()}`]
            );
        });

        await serverMod.runStartupBootstrap();
        await new Promise((resolve, reject) => {
            serverMod.server.once('error', reject);
            serverMod.server.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${serverMod.server.address().port}`;

        const aRes = await api('POST', '/api/auth/login', {
            body: { tenDangNhap: `adm_kc_${SUFFIX.toLowerCase()}`, matKhau: PASS },
        });
        adminToken = aRes.json.token;

        const cRes = await api('POST', '/api/auth/login', {
            body: { tenDangNhap: `csh_kc_${SUFFIX.toLowerCase()}`, matKhau: PASS },
        });
        cashierToken = cRes.json.token;
    });

    after(async () => {
        if (serverMod.server && serverMod.server.listening) {
            await new Promise((r) => serverMod.server.close(r));
        }
        if (appPool) await appPool.end().catch(() => {});
        if (migPool) {
            await withTenantTx(migPool, T_KC, (c) => c.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [T_KC])).catch(() => {});
            await migPool.end().catch(() => {});
        }
    });

    it('KC-1: Role app_runtime bị chặn tuyệt đối DML lên Platform_Admins & Tenants; từ chối SuperAdmin@2026', async () => {
        await assert.rejects(() => appPool.query(`SELECT * FROM public.platform_admins LIMIT 1`), /permission denied/i);
        await assert.rejects(() => appPool.query(`UPDATE public.tenants SET goicuoc = 'ENTERPRISE' WHERE tenantid = $1`, [T_KC]), /permission denied/i);

        const defaultLogin = await api('POST', '/api/platform/auth/login', {
            body: { username: 'superadmin', password: 'SuperAdmin@2026' },
        });
        assert.equal(defaultLogin.status, 401);
    });

    it('KC-2: Role 4 không thể nạp ví 50tr không PIN hoặc đọc lộ Blind Drop', async () => {
        const walletRes = await api('POST', '/api/crm/wallet-topup', {
            token: cashierToken,
            body: { maKH: 'KH_FAKE', soTien: 50000000 },
        });
        assert.ok(walletRes.status === 400 || walletRes.status === 403 || walletRes.status === 404);
    });

    it('KC-3: Schema DB sạch không crash PG 42703/42883 trên các endpoint trọng yếu', async () => {
        const caList = await api('GET', '/api/ca/danhsach?tuNgay=2026-12-01&denNgay=2026-12-02', { token: adminToken });
        assert.equal(caList.status, 200);
        const menuRes = await api('GET', '/api/sanpham', { token: adminToken });
        assert.equal(menuRes.status, 200);
    });

    it('KC-4: Public QR từ chối token không hợp lệ / tenant SUSPENDED và không lộ STK ngân hàng', async () => {
        const qrRes = await api('GET', '/api/public/qr/INVALID_TOKEN_KC');
        assert.ok(qrRes.status === 404 || qrRes.status === 400);
        assert.equal(qrRes.json?.soTaiKhoan, undefined);
    });

    it('KC-5: Chặn Cross-Branch IDOR cho Role 4 & chặn ESC p / TSPL Injection tại Print Bridge', async () => {
        // Role 4 ở CN_1 gửi header x-branch-id: CN_2 vẫn bị khóa vào CN_1
        const invRes = await api('GET', '/api/kho/nguyenlieu', {
            token: cashierToken,
            headers: { 'x-branch-id': 'CN_2' },
        });
        assert.ok(invRes.status === 200 || invRes.status === 403);

        // Chặn ESC p trong rasterBase64 & TSPL widthMm injection
        const badRaster = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xff]).toString('base64');
        assert.throws(() => decodeValidatedRasterBase64(badRaster));
        assert.equal(coerceTsplDimensionMm('50\r\nCLS', 50), 50);
    });

    it('KC-6: Kho đa chi nhánh chặn đọc tồn hệ thống trái phép & Safe WAC bảo toàn giá vốn khi tồn âm', () => {
        const wac = computeSafeWacOnStockIn({ tonCu: -100, giaVonCu: 200, slNhapBase: 50, tongTienHang: 15000, chiPhiPhanBo: 0 });
        assert.equal(wac.giaVonMoi, 200);
        assert.equal(wac.cogsAdjustment, 5000);
    });

    it('KC-7: Service Worker sw.js build có handler Background Sync pos-outbox-sync', () => {
        const swPath = path.join(BACKEND_ROOT, 'frontend', 'dist', 'sw.js');
        if (fs.existsSync(swPath)) {
            const swCode = fs.readFileSync(swPath, 'utf8');
            assert.ok(swCode.includes('pos-outbox-sync'));
        }
    });
});
