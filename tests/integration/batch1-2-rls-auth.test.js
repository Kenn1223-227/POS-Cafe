'use strict';

/**
 * Batch 1.2 — Integration Test Suite (app_runtime NOBYPASSRLS + platformPool + Express)
 *
 * Bao phủ 8 mã lỗi:
 *   - FS-001 (A1-001): REVOKE DML của app_runtime trên Platform_Admins, Tenants, schema_migrations
 *   - FS-003 (A1-003): pool.on('error') trên cả 3 Pool (primary, report, platform)
 *   - FS-004 (A1-004): Fail-Closed withTenant / chayTruyVanBaoCao / layTenantId (cấm fallback 'DEFAULT')
 *   - FS-005 (A1-005) & FS-018 (A2-013): Chặn giả mạo x-branch-id & IDOR chéo chi nhánh (403)
 *   - FS-006 (A1-006): JWT có branchId + tokenVersion; đổi MK / logout / khóa Tenant -> 401/403
 *   - FS-011 (A4-001): Không dùng SuperAdmin@2026 & brute-force /api/platform/auth/login bị chặn 429
 *   - FS-012 (A4-002): Impersonate ghi rõ impersonatedBy vào Audit_Logs; đổi MK Admin thu hồi JWT cũ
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

if (!RUNTIME_DB_URL) throw new Error('[Batch1.2] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch1.2] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.PLATFORM_ADMIN_USERNAME = 'superadmin_b12';
process.env.PLATFORM_ADMIN_PASSWORD = 'RealStrongPlatformPass!2026';
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch1_2_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const dbMod = require('../../db');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B12_${RUN_TAG}`;
const BRANCH_A = `${TENANT_ID}_MAIN`;
const BRANCH_B = `${TENANT_ID}_CN02`;
const ADMIN_USER = `b12_admin_${RUN_TAG.toLowerCase()}`;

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

describe('Batch 1.2 RLS, Isolation & Auth Hardening Suite', () => {
    let migPool;
    let baseUrl;
    const mgrUser = `mgr_${RUN_TAG.toLowerCase()}`;
    const staffUser = `stf_${RUN_TAG.toLowerCase()}`;
    const staffPass = 'StaffPass@123';
    const maBanB = `BAN_B_${RUN_TAG}`;
    const maHdB = `HD_B_${RUN_TAG}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        migPool = createMigrationPool();

        // Seed Platform Admin riêng cho test FS-011/012
        const adminHash = await hashPassword('AdminPass!2026');
        await migPool.query(
            `INSERT INTO public.platform_admins (username, fullname, passwordhash, role, isactive)
             VALUES ($1, 'Batch 1.2 Admin', $2, 'SUPER_ADMIN', TRUE)
             ON CONFLICT (username) DO UPDATE SET passwordhash = EXCLUDED.passwordhash, isactive = TRUE`,
            [ADMIN_USER, adminHash]
        );

        // Seed Tenant + 2 ChiNhanh + NhanVien (Mgr ở CN_A, Staff ở CN_A) + HoaDon ở CN_B
        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES ($1, $2, 'Quán Batch 1.2', $3, 'PRO', 'ACTIVE', now() + interval '30 days', '{}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_ID, `B12${RUN_TAG.slice(0, 4)}`, `slug-b12-${RUN_TAG.toLowerCase()}`]
        );
        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong)
             VALUES
               ($1, $3, 'CN01', 'CN A', 'DEFAULT', TRUE),
               ($2, $3, 'CN02', 'CN B', 'DEFAULT', FALSE)
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A, BRANCH_B, TENANT_ID]
        );

        const stfHash = await hashPassword(staffPass);
        await migPool.query(
            `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
             VALUES
               ($1, 'Mgr B12', $3, $5, 1, TRUE, $6, $7),
               ($2, 'Staff B12', $4, $5, 4, TRUE, $6, $7)
             ON CONFLICT (manv) DO NOTHING`,
            [`MGR_B12_${RUN_TAG}`, `STF_B12_${RUN_TAG}`, mgrUser, staffUser, stfHash, TENANT_ID, BRANCH_A]
        );

        await migPool.query(
            `INSERT INTO public.ban (maban, tenban, khuvuc, trangthai, daxoa, tenantid, branchid)
             VALUES ($1, 'Bàn CN B', 'Tầng 1', 1, FALSE, $2, $3)
             ON CONFLICT (maban) DO NOTHING`,
            [maBanB, TENANT_ID, BRANCH_B]
        );
        await migPool.query(
            `INSERT INTO public.hoadon (mahoadon, manv, trangthaitt, lifecycle_status, tenantid, branchid)
             VALUES ($1, $2, 0, 'OPEN', $3, $4)
             ON CONFLICT (mahoadon) DO NOTHING`,
            [maHdB, `MGR_B12_${RUN_TAG}`, TENANT_ID, BRANCH_B]
        );
    });

    after(async () => {
        if (migPool) {
            await migPool.query(`DELETE FROM public.audit_logs WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.sanpham WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.hoadon WHERE mahoadon = $1`, [maHdB]).catch(() => {});
            await migPool.query(`DELETE FROM public.ban WHERE maban = $1`, [maBanB]).catch(() => {});
            await migPool.query(`DELETE FROM public.refresh_tokens WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.nhanvien WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.platform_admins WHERE username = $1`, [ADMIN_USER]).catch(() => {});
            await migPool.end();
        }
        io?.close();
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        await pool.end();
    });

    it('[FS-001] app_runtime bị từ chối (42501 permission denied) khi truy vấn Platform_Admins, Tenants & schema_migrations', async () => {
        await assert.rejects(
            () => pool.query('SELECT * FROM public.platform_admins LIMIT 1'),
            (err) => err.code === '42501'
        );
        await assert.rejects(
            () => pool.query('SELECT * FROM public.tenants LIMIT 1'),
            (err) => err.code === '42501'
        );
        await assert.rejects(
            () => pool.query('UPDATE public.tenants SET trangthai = $1 WHERE tenantid = $2', ['ACTIVE', TENANT_ID]),
            (err) => err.code === '42501'
        );
        await assert.rejects(
            () => pool.query('SELECT * FROM public.schema_migrations LIMIT 1'),
            (err) => err.code === '42501'
        );
    });

    it('[FS-003 & FS-004] Các pg.Pool có listener error & Fail-Closed khi thiếu tenantId (cấm fallback DEFAULT)', async () => {
        assert.ok(pool.listenerCount('error') >= 1, 'Primary pool phải có error listener');
        if (dbMod.platformPool) {
            assert.ok(dbMod.platformPool.listenerCount('error') >= 1, 'Platform pool phải có error listener');
        }
        await assert.rejects(() => pool.withTenant('', async () => 1), /MISSING_TENANT_CONTEXT/);
        await assert.rejects(() => dbMod.chayTruyVanBaoCao(null, async () => 1), /MISSING_TENANT_CONTEXT/);
    });

    it('[FS-005 & FS-018] Thu ngân CN_A giả mạo x-branch-id: CN_B hoặc đọc hóa đơn CN_B bị chặn HTTP 403', async () => {
        const loginRes = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: `${staffUser}@slug-b12-${RUN_TAG.toLowerCase()}`,
            matKhau: staffPass,
        });
        assert.equal(loginRes.status, 200, JSON.stringify(loginRes.json));
        const staffToken = loginRes.json.token;

        // Giả header x-branch-id sang CN_B
        const spoofHeader = await api(baseUrl, 'GET', '/api/ca/hientai', staffToken, undefined, {
            'x-branch-id': BRANCH_B,
        });
        assert.equal(spoofHeader.status, 403, JSON.stringify(spoofHeader.json));

        // Giả query branchId trên KDS sync
        const spoofKds = await api(baseUrl, 'GET', `/api/kds/sync?branchId=${BRANCH_B}`, staffToken);
        assert.equal(spoofKds.status, 403, JSON.stringify(spoofKds.json));

        // Đọc trực tiếp hóa đơn của CN_B
        const crossInv = await api(baseUrl, 'GET', `/api/hoadon/${maHdB}`, staffToken);
        assert.equal(crossInv.status, 403, JSON.stringify(crossInv.json));
    });

    it('[FS-006] Đổi mật khẩu, Logout & Khóa Tenant (SUSPENDED) thu hồi ngay JWT cũ (401) và chặn login (403)', async () => {
        const mgrLogin = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: `${mgrUser}@slug-b12-${RUN_TAG.toLowerCase()}`,
            matKhau: staffPass,
        });
        assert.equal(mgrLogin.status, 200);
        const mgrToken = mgrLogin.json.token;

        const stfLogin1 = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: `${staffUser}@slug-b12-${RUN_TAG.toLowerCase()}`,
            matKhau: staffPass,
        });
        assert.equal(stfLogin1.status, 200);
        const stfToken1 = stfLogin1.json.token;

        // 1. Đổi mật khẩu nhân viên -> token cũ trả 401
        const resetRes = await api(baseUrl, 'PUT', `/api/nhansu/nhanvien/STF_B12_${RUN_TAG}/matkhau`, mgrToken, {
            matKhauMoi: 'NewStaffPass@456',
        });
        assert.equal(resetRes.status, 200, JSON.stringify(resetRes.json));

        const afterReset = await api(baseUrl, 'GET', '/api/ca/hientai', stfToken1);
        assert.equal(afterReset.status, 401, JSON.stringify(afterReset.json));

        // 2. Đăng nhập mật khẩu mới rồi Logout -> token vừa cấp trả 401
        const stfLogin2 = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: `${staffUser}@slug-b12-${RUN_TAG.toLowerCase()}`,
            matKhau: 'NewStaffPass@456',
        });
        assert.equal(stfLogin2.status, 200);
        const stfToken2 = stfLogin2.json.token;

        const logoutRes = await api(baseUrl, 'POST', '/api/auth/logout', stfToken2);
        assert.equal(logoutRes.status, 200);

        const afterLogout = await api(baseUrl, 'GET', '/api/ca/hientai', stfToken2);
        assert.equal(afterLogout.status, 401, JSON.stringify(afterLogout.json));

        // 3. Khóa Tenant SUSPENDED qua Platform Admin -> token quản lý trả 401 & login mới trả 403
        const adminLogin = await api(baseUrl, 'POST', '/api/platform/auth/login', null, {
            username: ADMIN_USER,
            password: 'AdminPass!2026',
        });
        assert.equal(adminLogin.status, 200, JSON.stringify(adminLogin.json));
        const adminToken = adminLogin.json.token;

        const suspendRes = await api(baseUrl, 'PUT', `/api/platform/tenants/${TENANT_ID}/entitlements`, adminToken, {
            trangThai: 'SUSPENDED',
            lyDo: 'Test khóa tenant Batch 1.2',
        });
        assert.equal(suspendRes.status, 200, JSON.stringify(suspendRes.json));

        const afterSuspend = await api(baseUrl, 'GET', '/api/ca/hientai', mgrToken);
        assert.equal(afterSuspend.status, 401, JSON.stringify(afterSuspend.json));

        const loginSuspended = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: `${mgrUser}@slug-b12-${RUN_TAG.toLowerCase()}`,
            matKhau: staffPass,
        });
        assert.equal(loginSuspended.status, 403, JSON.stringify(loginSuspended.json));

        // Mở lại ACTIVE cho test kế tiếp
        await api(baseUrl, 'PUT', `/api/platform/tenants/${TENANT_ID}/entitlements`, adminToken, {
            trangThai: 'ACTIVE',
            lyDo: 'Mở lại sau test FS-006',
        });
    });

    it('[FS-011] Platform Admin từ chối SuperAdmin@2026 & chặn brute-force sau 5 lần sai bằng HTTP 429', async () => {
        const defaultPassAttempt = await api(baseUrl, 'POST', '/api/platform/auth/login', null, {
            username: ADMIN_USER,
            password: 'SuperAdmin@2026',
        });
        assert.equal(defaultPassAttempt.status, 401);

        // 4 lần sai tiếp theo (tổng 5 lần sai) -> lần thứ 6 phải trả 429
        for (let i = 0; i < 4; i++) {
            const failAttempt = await api(baseUrl, 'POST', '/api/platform/auth/login', null, {
                username: ADMIN_USER,
                password: `WrongPass_${i}`,
            });
            assert.equal(failAttempt.status, 401);
        }
        const blocked = await api(baseUrl, 'POST', '/api/platform/auth/login', null, {
            username: ADMIN_USER,
            password: 'AdminPass!2026',
        });
        assert.equal(blocked.status, 429, JSON.stringify(blocked.json));
    });

    it('[FS-012] Impersonate ghi rõ impersonatedBy vào Audit_Logs & đổi MK Platform Admin thu hồi token cũ', async () => {
        // Dùng 1 tài khoản admin thứ 2 không bị rate limit để test impersonate + đổi MK
        const admin2 = `${ADMIN_USER}_2`;
        const hash2 = await hashPassword('Admin2Pass!2026');
        await migPool.query(
            `INSERT INTO public.platform_admins (username, fullname, passwordhash, role, isactive)
             VALUES ($1, 'Batch 1.2 Admin 2', $2, 'SUPER_ADMIN', TRUE)
             ON CONFLICT (username) DO UPDATE SET passwordhash = EXCLUDED.passwordhash, isactive = TRUE`,
            [admin2, hash2]
        );

        const login2 = await api(baseUrl, 'POST', '/api/platform/auth/login', null, {
            username: admin2,
            password: 'Admin2Pass!2026',
        });
        assert.equal(login2.status, 200, JSON.stringify(login2.json));
        const adminToken2 = login2.json.token;

        const impRes = await api(baseUrl, 'POST', `/api/platform/tenants/${TENANT_ID}/impersonate`, adminToken2, {
            lyDo: 'Kiểm tra Audit Log impersonate',
        });
        assert.equal(impRes.status, 200, JSON.stringify(impRes.json));
        assert.equal(impRes.json.user.impersonatedBy, admin2);
        const impToken = impRes.json.token;

        // Thực hiện thao tác có ghi Audit_Logs dưới phiên impersonate
        const spRes = await api(baseUrl, 'POST', '/api/sanpham', impToken, {
            maMon: `MON_IMP_${RUN_TAG}`,
            tenMon: 'Món Impersonate Test',
            nhomMon: 'Cà phê',
            giaGoc: 20000,
            sizes: [{ kichThuoc: 'M', giaBan: 25000 }],
        });
        assert.ok([200, 201].includes(spRes.status), JSON.stringify(spRes.json));

        const createdMaMon = spRes.json?.maMon || `MON_IMP_${RUN_TAG}`;
        const toggleRes = await api(baseUrl, 'PUT', `/api/sanpham/${encodeURIComponent(createdMaMon)}/tamhet`, impToken, {
            tamHet: true,
        });
        assert.equal(toggleRes.status, 200, JSON.stringify(toggleRes.json));

        const auditCheck = await migPool.query(
            `SELECT nguoiduyet, giatrimoi
               FROM public.audit_logs
              WHERE tenantid = $1 AND hanhdong = 'MENU_86_TOGGLE'
              ORDER BY thoigiantao DESC LIMIT 1`,
            [TENANT_ID]
        );
        assert.equal(auditCheck.rows.length, 1, 'Phải ghi bản ghi Audit_Logs cho thao tác dưới phiên impersonate');
        assert.match(String(auditCheck.rows[0].nguoiduyet || ''), new RegExp(`IMPERSONATE:${admin2}`));
        assert.equal(auditCheck.rows[0].giatrimoi?._impersonatedBy, admin2);

        // Đổi MK Platform Admin -> token cũ trả 401
        const chgRes = await api(baseUrl, 'PUT', '/api/platform/auth/password', adminToken2, {
            currentPassword: 'Admin2Pass!2026',
            newPassword: 'Admin2NewPass!2026',
        });
        assert.equal(chgRes.status, 200, JSON.stringify(chgRes.json));

        const meAfterChg = await api(baseUrl, 'GET', '/api/platform/me', adminToken2);
        assert.equal(meAfterChg.status, 401, JSON.stringify(meAfterChg.json));

        await migPool.query(`DELETE FROM public.platform_admins WHERE username = $1`, [admin2]);
    });
});
