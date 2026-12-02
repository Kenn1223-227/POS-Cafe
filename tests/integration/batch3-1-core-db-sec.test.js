'use strict';

/**
 * Batch 3.1 — Real Execution Integration Test Suite (app_runtime NOBYPASSRLS + Redis + Express + Socket.IO + Print Bridge)
 *
 * Bao phủ đầy đủ 13 mã lỗi:
 *   - FS-043 (A1-011): Gỡ fallback platformPool -> MIGRATION_DATABASE_URL & xóa rejectUnauthorized: false
 *   - FS-044 (A1-012): Chống bypass brute-force khoảng trắng, staffStatusCache trên Redis & kiểm Tenants.TrangThai
 *   - FS-045 (A1-013): pinFailMap trên Redis, xacThucPinQuanLy lọc chi nhánh & bỏ LIMIT 3, ghiAuditLog sau COMMIT
 *   - FS-046 (A1-014): Sửa lệch khóa staffStatusCache socket, Soft-Lock Redis + branchId, gỡ CHON_TRAM_KDS
 *   - FS-047 (A1-015): Không nuốt lỗi subClient.connect() & LRU cap cho localMap fallback
 *   - FS-048 (A1-016): Kiểm Magic Bytes, AbortController timeout mạng & path.sep ở storageAdapter.js
 *   - FS-049 (A1-017): Ẩn SQL chậm & tenantId khỏi /api/health công khai; trả 403 cho lỗi CORS
 *   - FS-050 (A1-018): Lọc query string nhạy cảm khỏi log & sanitize X-Request-Id
 *   - FS-051 (A1-019): Bổ sung pg_temp vào SET search_path toàn bộ SECURITY DEFINER & 4 hàm Trigger
 *   - FS-052 (A1-020): Vá fn_resolve_qr_table (ẩn bí mật NH + khóa Tenant) & fn_public_request_einvoice (cấm sửa ISSUED)
 *   - FS-055 (A1-023): Sửa DEFAULT CURRENT_DATE -> Asia/Ho_Chi_Minh & timeZone trong Print Bridge
 *   - FS-056 (A1-024): Tối ưu RPC Super Admin (029) & chuyển UNIQUE Email/SĐT thành phạm vi theo Tenant
 *   - FS-057 (A1-025): Loại bỏ oracle lộ tài khoản ở /api/auth/shop/:shopCode và 409 AMBIGUOUS_TENANT_LOGIN
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { describe, it, before, after } = require('node:test');
const dotenv = require('dotenv');
const { io: ioClient } = require('../../frontend/node_modules/socket.io-client');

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

if (!RUNTIME_DB_URL) throw new Error('[Batch3.1] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch3.1] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.REDIS_URL = REDIS_URL;
process.env.FRONTEND_URL = 'https://allowed-pos.example.com';
process.env.LOG_FORMAT = 'json';
process.env.LOG_LEVEL = 'info';
delete process.env.REPORT_DATABASE_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch3_1_suite_0001';
}

const Redis = require('ioredis');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword, verifyPassword } = require('../../password');
const serverMod = require('../../server');
const redisCluster = require('../../modules/redisCluster');
const storageAdapter = require('../../modules/storageAdapter');
const { createCoreRuntime } = require('../../src/core/auditAndSecurity');
const { buildCupLabelsTspl } = require('../../local-print-bridge/tsplBuilder');
const { buildReceiptK80, buildZReportK80 } = require('../../local-print-bridge/escposBuilder');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_A = `T_B31A_${RUN_TAG}`;
const TENANT_B = `T_B31B_${RUN_TAG}`;
const TENANT_SUSP = `T_B31S_${RUN_TAG}`;
const BRANCH_A1 = `${TENANT_A}_MAIN`;
const BRANCH_A2 = `${TENANT_A}_CN02`;
const BRANCH_B1 = `${TENANT_B}_MAIN`;
const SLUG_A = `slug-b31a-${RUN_TAG.toLowerCase()}`;
const SLUG_B = `slug-b31b-${RUN_TAG.toLowerCase()}`;
const SLUG_SUSP = `slug-b31s-${RUN_TAG.toLowerCase()}`;
const PASS_COMMON = 'StaffPass@B31!';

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
    return { status: res.status, json, headers: res.headers, text };
}

function connectSocket(baseUrl, token) {
    return new Promise((resolve, reject) => {
        const s = ioClient(baseUrl, {
            transports: ['websocket'],
            auth: { token },
            reconnection: false,
            timeout: 5000,
        });
        const timer = setTimeout(() => {
            s.close();
            reject(new Error('Socket connect timeout'));
        }, 5000);
        s.once('connect', () => {
            clearTimeout(timer);
            resolve(s);
        });
        s.once('connect_error', (err) => {
            clearTimeout(timer);
            s.close();
            reject(err);
        });
    });
}

describe('Batch 3.1 — Core, DB/RLS, Redis, Storage, Observability, Socket & Auth Hardening', () => {
    let migPool;
    let redisProbe;
    let baseUrl;

    const mgrA1User = `mgra1_${RUN_TAG.toLowerCase()}`;
    const cshA1User = `csha1_${RUN_TAG.toLowerCase()}`;
    const cshA1_2User = `csha1b_${RUN_TAG.toLowerCase()}`;
    const cshA2User = `csha2_${RUN_TAG.toLowerCase()}`;
    const brsA1User = `brsa1_${RUN_TAG.toLowerCase()}`;
    const mgrB1User = `mgrb1_${RUN_TAG.toLowerCase()}`;
    const sharedUser = `shared_${RUN_TAG.toLowerCase()}`;
    const sharedSamePassUser = `shared2_${RUN_TAG.toLowerCase()}`;

    const mgrA1Id = `MGRA1_${RUN_TAG}`;
    const cshA1Id = `CSHA1_${RUN_TAG}`;
    const cshA1_2Id = `CSHA1B_${RUN_TAG}`;
    const cshA2Id = `CSHA2_${RUN_TAG}`;
    const brsA1Id = `BRSA1_${RUN_TAG}`;
    const mgrB1Id = `MGRB1_${RUN_TAG}`;

    const maMonA = `MON_B31_${RUN_TAG}`;
    const maBanA1 = `BAN_A1_${RUN_TAG}`;
    const maBanA2 = `BAN_A2_${RUN_TAG}`;
    const maBanSusp = `BAN_S_${RUN_TAG}`;
    const tokA1 = `toka1_${RUN_TAG.toLowerCase()}`;
    const tokSusp = `toks_${RUN_TAG.toLowerCase()}`;

    let mgrA1Token;
    let cshA1Token;
    let cshA1_2Token;
    let cshA2Token;
    let brsA1Token;
    let mgrB1Token;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        redisProbe = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
        await redisProbe.connect();
        assert.equal(await redisProbe.ping(), 'PONG', 'Redis test container phải đang chạy!');
        for (const pattern of ['shop_lookup:*', 'pin_fail:*', 'login_fail:*']) {
            const keys = await redisProbe.keys(pattern);
            if (keys.length > 0) await redisProbe.del(...keys);
        }

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        migPool = createMigrationPool();

        const pwHash = await hashPassword(PASS_COMMON);
        const pwHashB = await hashPassword('OtherShopPass@99!');
        const pinHash1 = await hashPassword('1111');
        const pinHash2 = await hashPassword('2222');
        const pinHash3 = await hashPassword('3333');
        const pinHash4 = await hashPassword('4444');
        const pinHashB = await hashPassword('5555');

        await migPool.query(
            `INSERT INTO public.tenants
                (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags, thongtinnganhang)
             VALUES
                ($1, $2, 'Quán B31 A', $3, 'PRO', 'ACTIVE', now() + interval '30 days', '{"qr_order":true}'::jsonb, $10::jsonb),
                ($4, $5, 'Quán B31 B', $6, 'PRO', 'ACTIVE', now() + interval '30 days', '{"qr_order":true}'::jsonb, '{}'::jsonb),
                ($7, $8, 'Quán B31 Suspended', $9, 'PRO', 'SUSPENDED', now() + interval '30 days', '{"qr_order":true}'::jsonb, $10::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [
                TENANT_A,
                `B3A${RUN_TAG.slice(0, 4)}`,
                SLUG_A,
                TENANT_B,
                `B3B${RUN_TAG.slice(0, 4)}`,
                SLUG_B,
                TENANT_SUSP,
                `B3S${RUN_TAG.slice(0, 4)}`,
                SLUG_SUSP,
                JSON.stringify({
                    bankId: 'MB',
                    accountNo: '999988887777',
                    accountName: 'QUAN CAFE B31',
                    webhookSecret: 'SUPER_SECRET_WEBHOOK_DO_NOT_LEAK',
                    apiKey: 'SECRET_API_KEY_12345',
                }),
            ]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai)
             VALUES
                ($1, $4, 'CN01', 'CN A1', 'DEFAULT', TRUE, 'ACTIVE'),
                ($2, $4, 'CN02', 'CN A2', 'DEFAULT', FALSE, 'ACTIVE'),
                ($3, $5, 'CN01', 'CN B1', 'DEFAULT', TRUE, 'ACTIVE')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A1, BRANCH_A2, BRANCH_B1, TENANT_A, TENANT_B]
        );

        // Seed 4 managers ở BRANCH_A1 (PIN 1111..4444) + 1 manager ở BRANCH_A2 (PIN 5555) để test FS-045 (bỏ LIMIT 3 + lọc chi nhánh)
        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, pinhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'QL A1 #1', $2, $3, $4, 1, TRUE, $5, $6),
                    ($7, 'QL A1 #2', $8, $3, $9, 1, TRUE, $5, $6),
                    ($10, 'QL A1 #3', $11, $3, $12, 1, TRUE, $5, $6),
                    ($13, 'QL A1 #4', $14, $3, $15, 1, TRUE, $5, $6),
                    ($16, 'QL A2 Riêng', $17, $3, $18, 1, TRUE, $5, $19),
                    ($20, 'Thu Ngân A1', $21, $3, NULL, 4, TRUE, $5, $6),
                    ($22, 'Thu Ngân A1 #2', $23, $3, NULL, 4, TRUE, $5, $6),
                    ($24, 'Thu Ngân A2', $25, $3, NULL, 4, TRUE, $5, $19),
                    ($26, 'Barista A1', $27, $3, NULL, 2, TRUE, $5, $6)
                 ON CONFLICT (manv) DO NOTHING`,
                [
                    mgrA1Id, mgrA1User, pwHash, pinHash1, TENANT_A, BRANCH_A1,
                    `MGRA1_2_${RUN_TAG}`, `mgra1_2_${RUN_TAG.toLowerCase()}`, pinHash2,
                    `MGRA1_3_${RUN_TAG}`, `mgra1_3_${RUN_TAG.toLowerCase()}`, pinHash3,
                    `MGRA1_4_${RUN_TAG}`, `mgra1_4_${RUN_TAG.toLowerCase()}`, pinHash4,
                    `MGRA2_${RUN_TAG}`, `mgra2_${RUN_TAG.toLowerCase()}`, pinHashB, BRANCH_A2,
                    cshA1Id, cshA1User,
                    cshA1_2Id, cshA1_2User,
                    cshA2Id, cshA2User,
                    brsA1Id, brsA1User,
                ]
            );

            // Seed shared usernames ở Tenant A
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'Shared A', $2, $3, 4, TRUE, $4, $5),
                    ($6, 'Shared2 A', $7, $3, 4, TRUE, $4, $5)
                 ON CONFLICT (manv) DO NOTHING`,
                [`SHRA_${RUN_TAG}`, sharedUser, pwHash, TENANT_A, BRANCH_A1, `SHR2A_${RUN_TAG}`, sharedSamePassUser]
            );

            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, qrtoken, daxoa, tenantid, branchid)
                 VALUES
                    ($1, 'Bàn 01 A1', 'T1', 4, 1, $2, FALSE, $3, $4),
                    ($5, 'Bàn 01 A2', 'T1', 4, 1, $6, FALSE, $3, $7)
                 ON CONFLICT (maban) DO NOTHING`,
                [maBanA1, tokA1, TENANT_A, BRANCH_A1, maBanA2, `toka2_${RUN_TAG.toLowerCase()}`, BRANCH_A2]
            );

            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid)
                 VALUES ($1, 'Latte B31', 'Cà phê', TRUE, FALSE, $2)
                 ON CONFLICT (mamon) DO NOTHING`,
                [maMonA, TENANT_A]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 50000)
                 ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
                [maMonA]
            );
        });

        await withTenantTx(pool, TENANT_B, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'QL B1', $2, $3, 1, TRUE, $4, $5),
                    ($6, 'Shared B', $7, $8, 4, TRUE, $4, $5),
                    ($9, 'Shared2 B', $10, $3, 4, TRUE, $4, $5)
                 ON CONFLICT (manv) DO NOTHING`,
                [
                    mgrB1Id, mgrB1User, pwHash, TENANT_B, BRANCH_B1,
                    `SHRB_${RUN_TAG}`, sharedUser, pwHashB,
                    `SHR2B_${RUN_TAG}`, sharedSamePassUser,
                ]
            );
        });

        await withTenantTx(pool, TENANT_SUSP, async (client) => {
            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, qrtoken, daxoa, tenantid, branchid)
                 VALUES ($1, 'Bàn Susp', 'T1', 4, 1, $2, FALSE, $3, $4)
                 ON CONFLICT (maban) DO NOTHING`,
                [maBanSusp, tokSusp, TENANT_SUSP, `${TENANT_SUSP}_MAIN`]
            );
        });

        const loginReq = (u, slug) => api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: u, matKhau: PASS_COMMON, maQuan: slug });
        const [lMgrA1, lCshA1, lCshA1_2, lCshA2, lBrsA1, lMgrB1] = await Promise.all([
            loginReq(mgrA1User, SLUG_A),
            loginReq(cshA1User, SLUG_A),
            loginReq(cshA1_2User, SLUG_A),
            loginReq(cshA2User, SLUG_A),
            loginReq(brsA1User, SLUG_A),
            loginReq(mgrB1User, SLUG_B),
        ]);
        assert.equal(lMgrA1.status, 200);
        assert.equal(lCshA1.status, 200);
        assert.equal(lCshA1_2.status, 200);
        assert.equal(lCshA2.status, 200);
        assert.equal(lBrsA1.status, 200);
        assert.equal(lMgrB1.status, 200);

        mgrA1Token = lMgrA1.json.token;
        cshA1Token = lCshA1.json.token;
        cshA1_2Token = lCshA1_2.json.token;
        cshA2Token = lCshA2.json.token;
        brsA1Token = lBrsA1.json.token;
        mgrB1Token = lMgrB1.json.token;
    });

    after(async () => {
        if (io) {
            io.disconnectSockets?.(true);
            await new Promise((resolve) => {
                try {
                    io.close(() => resolve());
                } catch {
                    resolve();
                }
            });
        }
        server.closeAllConnections?.();
        if (server?.listening) {
            await new Promise((resolve) => server.close(() => resolve()));
        }
        if (redisProbe) {
            try {
                redisProbe.disconnect();
            } catch {
                // ignore
            }
        }
        if (migPool) {
            for (const tid of [TENANT_A, TENANT_B, TENANT_SUSP]) {
                await withTenantTx(migPool, tid, async (client) => {
                    await client.query(`DELETE FROM public.einvoices WHERE tenant_id = $1`, [tid]);
                    await client.query(`DELETE FROM public.order_payments WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.chitiethoadon WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [tid]);
                    await client.query(`DELETE FROM public.hoadon_ban WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [tid]);
                    await client.query(`DELETE FROM public.hoadon WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.sanpham_size WHERE mamon = $1`, [maMonA]);
                    await client.query(`DELETE FROM public.sanpham WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.ban WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.audit_logs WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.refresh_tokens WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.nhanvien WHERE tenantid = $1`, [tid]);
                }).catch(() => {});
            }
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = ANY($1::text[])`, [[TENANT_A, TENANT_B, TENANT_SUSP]]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = ANY($1::text[])`, [[TENANT_A, TENANT_B, TENANT_SUSP]]).catch(() => {});
            await migPool.end();
        }
        await serverMod.pool.closeAllPools().catch(() => {});
        await redisCluster.closeRedisClients().catch(() => {});
    });

    it('[FS-043 / A1-011] db.js không fallback platformPool sang MIGRATION_DATABASE_URL & không đặt rejectUnauthorized: false', () => {
        const probeScript = `
            const db = require('./db');
            console.log(JSON.stringify({
                isPlatformPoolConfigured: db.isPlatformPoolConfigured,
                hasPlatformPool: db.platformPool !== null,
                primarySsl: db.options && db.options.ssl
            }));
            process.exit(0);
        `;
        const cleanEnv = { ...process.env, DATABASE_URL: 'postgres://u:p@remote.db.example.com:5432/appdb' };
        delete cleanEnv.PLATFORM_DATABASE_URL;
        delete cleanEnv.DB_SSL_CA;
        cleanEnv.MIGRATION_DATABASE_URL = MIGRATION_DB_URL;

        const out = execFileSync(process.execPath, ['-e', probeScript], {
            cwd: BACKEND_ROOT,
            env: cleanEnv,
            encoding: 'utf8',
        });
        const line = out.trim().split('\n').pop();
        const parsed = JSON.parse(line);
        assert.equal(parsed.isPlatformPoolConfigured, false);
        assert.equal(parsed.hasPlatformPool, false);
        assert.deepEqual(parsed.primarySsl, { rejectUnauthorized: true });
    });

    it('[FS-044 / A1-012] Chuẩn hóa .trim().toLowerCase() chống bypass brute-force, staffStatusCache Redis & chặn Tenant khóa', async () => {
        const bruteUser = `bf_${RUN_TAG.toLowerCase()}`;
        // Thử 5 lần sai xen kẽ khoảng trắng đầu/cuối & chữ hoa -> phải gom vào cùng 1 khóa rate-limit
        const variants = [`  ${bruteUser}  `, bruteUser.toUpperCase(), ` ${bruteUser}`, `${bruteUser}   `, `  ${bruteUser.toUpperCase()} `];
        for (const v of variants) {
            const r = await api(baseUrl, 'POST', '/api/auth/login', null, {
                tenDangNhap: v,
                matKhau: 'WrongPass123!',
                maQuan: SLUG_A,
            });
            assert.equal(r.status, 401);
        }
        const blocked = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: bruteUser,
            matKhau: 'WrongPass123!',
            maQuan: SLUG_A,
        });
        assert.equal(blocked.status, 429, `Lần 6 phải bị 429 bất chấp khoảng trắng: ${blocked.text}`);

        // Gọi API với token hợp lệ -> staffStatusCache ghi vào Redis
        const okBefore = await api(baseUrl, 'GET', '/api/ca/hientai', cshA1Token);
        assert.equal(okBefore.status, 200);
        const cachedRaw = await redisProbe.get(`staff_status:${TENANT_A}:${cshA1Id}`);
        assert.ok(cachedRaw, 'staffStatusCache phải được lưu trên Redis với key kèm tenantId');

        // Khóa Tenant thành SUSPENDED và xóa cache Redis -> request kế bị chặn 401 TENANT_SUSPENDED
        await migPool.query(`UPDATE public.tenants SET trangthai = 'SUSPENDED' WHERE tenantid = $1`, [TENANT_A]);
        await redisProbe.del(`staff_status:${TENANT_A}:${cshA1Id}`);

        const afterSusp = await api(baseUrl, 'GET', '/api/ca/hientai', cshA1Token);
        assert.equal(afterSusp.status, 401);
        assert.equal(afterSusp.json.code, 'TENANT_SUSPENDED');

        // Khôi phục ACTIVE
        await migPool.query(`UPDATE public.tenants SET trangthai = 'ACTIVE' WHERE tenantid = $1`, [TENANT_A]);
        await redisProbe.del(`staff_status:${TENANT_A}:${cshA1Id}`);
    });

    it('[FS-045 / A1-013] xacThucPinQuanLy lọc theo chi nhánh & bỏ LIMIT 3, pinFailMap trên Redis & ghiAuditLog chỉ bắn alert sau COMMIT', async () => {
        // Mở ca & tạo đơn pre-bill trên BRANCH_A1
        const moCa = await api(baseUrl, 'POST', '/api/ca/mo', mgrA1Token, { tienMatDauCa: 200000, branchId: BRANCH_A1 });
        assert.ok([200, 201].includes(moCa.status), moCa.text);

        const ord = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            loaiDonHang: 'MANG_DI',
            branchId: BRANCH_A1,
            danhSachMon: [{ maMon: maMonA, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ord.status, 201, ord.text);
        const maHD = ord.json.maHoaDon;

        // Đánh dấu DaInTamTinh = TRUE để buộc /api/hoadon/ap-uudai kiểm tra xacThucPinQuanLy
        await withTenantTx(pool, TENANT_A, (client) =>
            client.query(`UPDATE public.hoadon SET daintamtinh = TRUE WHERE mahoadon = $1`, [maHD])
        );

        // 1. Dùng PIN quản lý riêng của BRANCH_A2 ('5555') để duyệt đơn BRANCH_A1 -> BỊ CHẶN 403!
        const crossBranchPin = await api(baseUrl, 'POST', `/api/order/${maHD}/ap-uu-dai`, cshA1Token, {
            goBo: true,
            managerPin: '5555',
        });
        assert.equal(crossBranchPin.status, 403, `PIN của quản lý CN khác phải bị từ chối: ${crossBranchPin.text}`);

        // 2. Dùng PIN quản lý thứ 4 của BRANCH_A1 ('4444') không truyền maNVDuyet -> THÀNH CÔNG 200 (chứng minh bỏ LIMIT 3)!
        const fourthMgrPin = await api(baseUrl, 'POST', `/api/order/${maHD}/ap-uu-dai`, cshA1Token, {
            goBo: true,
            managerPin: '4444',
        });
        assert.equal(fourthMgrPin.status, 200, `PIN của quản lý thứ 4 cùng chi nhánh phải hợp lệ: ${fourthMgrPin.text}`);

        // 3. Nhập sai PIN 5 lần -> lần 6 trả 429 PIN_RATE_LIMITED & kiểm tra key pin_fail trên Redis
        for (let i = 0; i < 5; i++) {
            const bad = await api(baseUrl, 'POST', `/api/order/${maHD}/ap-uu-dai`, cshA1Token, {
                goBo: true,
                managerPin: '9999',
            });
            assert.equal(bad.status, 403);
        }
        const pinLimited = await api(baseUrl, 'POST', `/api/order/${maHD}/ap-uu-dai`, cshA1Token, {
            goBo: true,
            managerPin: '4444',
        });
        assert.equal(pinLimited.status, 429, `Phải khóa PIN sau 5 lần sai: ${pinLimited.text}`);
        assert.equal(pinLimited.json.code, 'PIN_RATE_LIMITED');
        const pinRedisKeys = await redisProbe.keys(`pin_fail:${TENANT_A}|*`);
        assert.ok(pinRedisKeys.length > 0, 'Bộ đếm sai PIN phải lưu trên Redis');

        // 4. Test ghiAuditLog không bắn cảnh báo trước COMMIT khi transaction ROLLBACK
        const dispatchedAlerts = [];
        const testRt = createCoreRuntime({
            pool,
            shouldRunAutoDdl: () => false,
            dispatchFraudAlertFromAudit: async (_pool, entry) => {
                dispatchedAlerts.push(entry);
            },
            kiemTraCanhBaoTanSuatGianLan: async () => {},
            verifyPassword,
            logger: console,
        });
        testRt.runtimeFlags.auditSanSang = true;

        await assert.rejects(
            () =>
                testRt.chayGiaoDich(async (client) => {
                    await testRt.ghiAuditLog(client, {
                        tenantId: TENANT_A,
                        maNV: cshA1Id,
                        vaiTro: 4,
                        hanhDong: 'TEST_ROLLBACK_ALERT',
                        doiTuong: 'HOADON',
                        maDoiTuong: maHD,
                    });
                    throw new Error('FORCE_ROLLBACK');
                }, TENANT_A),
            /FORCE_ROLLBACK/
        );
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(dispatchedAlerts.length, 0, 'ROLLBACK tuyệt đối không được bắn cảnh báo gian lận');

        await testRt.chayGiaoDich(async (client) => {
            await testRt.ghiAuditLog(client, {
                tenantId: TENANT_A,
                maNV: cshA1Id,
                vaiTro: 4,
                hanhDong: 'TEST_COMMIT_ALERT',
                doiTuong: 'HOADON',
                maDoiTuong: maHD,
            });
        }, TENANT_A);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(dispatchedAlerts.length, 1, 'Sau COMMIT mới được phép bắn cảnh báo gian lận');
        assert.equal(dispatchedAlerts[0].hanhDong, 'TEST_COMMIT_ALERT');
    });

    it('[FS-046 / A1-014] Socket: sửa lệch khóa staffStatusCache, Soft-Lock phân tách branchId trên Redis & gỡ CHON_TRAM_KDS', async () => {
        const sA1_1 = await connectSocket(baseUrl, cshA1Token);
        const sA1_2 = await connectSocket(baseUrl, cshA1_2Token);
        const sA2 = await connectSocket(baseUrl, cshA2Token);
        const sBrs = await connectSocket(baseUrl, brsA1Token);

        try {
            // Đăng ký phòng chuẩn theo branch
            await Promise.all([
                new Promise((res) => sA1_1.emit('room:subscribe', { role: 'POS', branchId: BRANCH_A1 }, res)),
                new Promise((res) => sA1_2.emit('room:subscribe', { role: 'POS', branchId: BRANCH_A1 }, res)),
                new Promise((res) => sA2.emit('room:subscribe', { role: 'POS', branchId: BRANCH_A2 }, res)),
                new Promise((res) => sBrs.emit('room:subscribe', { role: 'KDS', branchId: BRANCH_A1, station: 'BAR_LANH' }, res)),
            ]);

            // 1. Soft-Lock cùng mã bàn "B_SAME" ở BRANCH_A1 và BRANCH_A2 -> KHÔNG đụng độ chéo chi nhánh
            const lock1 = await new Promise((res) => sA1_1.emit('table:checkout_lock', { maBan: 'B_SAME' }, res));
            assert.equal(lock1.ok, true);

            const lock1Dup = await new Promise((res) => sA1_2.emit('table:checkout_lock', { maBan: 'B_SAME' }, res));
            assert.equal(lock1Dup.ok, false);
            assert.equal(lock1Dup.code, 'TABLE_CHECKOUT_LOCKED');

            const lockOtherBranch = await new Promise((res) => sA2.emit('table:checkout_lock', { maBan: 'B_SAME' }, res));
            assert.equal(lockOtherBranch.ok, true, 'Khóa bàn cùng mã ở chi nhánh khác không được xung đột!');

            // Xác nhận Soft-Lock đang nằm trên Redis
            const redisLocks = await redisProbe.hgetall(`table_checkout_lock:${TENANT_A}:${BRANCH_A1}`);
            assert.ok(redisLocks.B_SAME, 'Soft-Lock phải được lưu trong Redis Hash theo tenant + branchId');

            // 2. Gỡ bỏ kênh legacy CHON_TRAM_KDS -> emit không được join t:{tenantId}:station:BEP_BANH
            sBrs.emit('CHON_TRAM_KDS', 'BEP_BANH');
            await new Promise((r) => setTimeout(r, 80));
            const brsRoomSet = io.sockets.adapter.rooms.get(`t:${TENANT_A}:station:BEP_BANH`);
            assert.ok(!brsRoomSet || !brsRoomSet.has(sBrs.id), 'Legacy CHON_TRAM_KDS phải bị gỡ bỏ');
        } finally {
            sA1_1.close();
            sA1_2.close();
            sA2.close();
            sBrs.close();
        }
    });

    it('[FS-047 / A1-015] Không nuốt lỗi subClient.connect() & giới hạn LRU cho localMap fallback', async () => {
        // 1. Giả lập subClient.connect() thất bại -> attachSocketIoRedisAdapter phải trả enabled: false, mode: 'memory'
        const fakePub = {
            status: 'ready',
            duplicate: () => ({
                on: () => {},
                connect: async () => {
                    throw new Error('SIMULATED_SUBCLIENT_FAIL');
                },
                disconnect: () => {},
            }),
        };
        const res = await redisCluster.attachSocketIoRedisAdapter(
            { adapter: () => {} },
            { pubClient: fakePub, createAdapter: () => ({}) }
        );
        assert.equal(res.enabled, false);
        assert.equal(res.mode, 'memory');
        assert.match(String(res.error || ''), /SIMULATED_SUBCLIENT_FAIL/);

        // 2. Kiểm tra LRU cap cho localMap khi không có Redis (chạy process con không đặt REDIS_URL)
        const lruScript = `
            const { createRateLimitStore } = require('./modules/redisCluster');
            (async () => {
                const store = createRateLimitStore('lru_probe', { maxEntries: 10 });
                for (let i = 1; i <= 15; i++) {
                    await store.increment('k' + i, 60000);
                }
                const oldest = await store.get('k1');
                const newest = await store.get('k15');
                console.log(JSON.stringify({ size: store.size(), hasOldest: Boolean(oldest), hasNewest: Boolean(newest) }));
            })();
        `;
        const noRedisEnv = { ...process.env };
        delete noRedisEnv.REDIS_URL;
        const out = execFileSync(process.execPath, ['-e', lruScript], {
            cwd: BACKEND_ROOT,
            env: noRedisEnv,
            encoding: 'utf8',
        });
        const lruRes = JSON.parse(out.trim().split('\n').pop());
        assert.equal(lruRes.size, 10);
        assert.equal(lruRes.hasOldest, false, 'Entry cũ nhất phải bị đẩy theo LRU');
        assert.equal(lruRes.hasNewest, true);
    });

    it('[FS-048 / A1-016] storageAdapter: kiểm Magic Bytes, path.sep chống thư mục anh em & AbortController timeout', async () => {
        // 1. Giả mạo payload text gắn header data:image/png -> từ chối
        const fakePng = `data:image/png;base64,${Buffer.from('<html>evil payload</html>').toString('base64')}`;
        await assert.rejects(
            () => storageAdapter.uploadReceiptPhoto({ tenantId: TENANT_A, idChungTu: 'RCP_FAKE', dataUrl: fakePng }),
            /INVALID_IMAGE_MAGIC_BYTES/
        );

        // 2. Magic bytes PNG nhưng khai báo JPEG -> MIME_MAGIC_MISMATCH
        const tinyPngBytes = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            'base64'
        );
        const mismatchUrl = `data:image/jpeg;base64,${tinyPngBytes.toString('base64')}`;
        await assert.rejects(
            () => storageAdapter.uploadReceiptPhoto({ tenantId: TENANT_A, idChungTu: 'RCP_MISMATCH', dataUrl: mismatchUrl }),
            /MIME_MAGIC_MISMATCH/
        );

        // 3. Thư mục anh em có tiền tố giống nhau (receipts vs receipts_backup) -> phải bị chặn
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'b31_stor_'));
        const rootDir = path.join(tmpBase, 'receipts');
        const siblingDir = path.join(tmpBase, 'receipts_backup');
        fs.mkdirSync(rootDir, { recursive: true });
        fs.mkdirSync(siblingDir, { recursive: true });
        fs.writeFileSync(path.join(siblingDir, 'leak.png'), tinyPngBytes);

        const siblingRead = await storageAdapter.readLocalReceiptPhoto('../receipts_backup/leak.png', rootDir);
        assert.equal(siblingRead, null, 'Không được đọc vượt ra thư mục anh em có tiền tố tên giống nhau');
        fs.rmSync(tmpBase, { recursive: true, force: true });

        // 4. Timeout mạng với AbortController khi upload lên remote Supabase treo
        const hangServer = http.createServer((_req, _res) => {
            // cố tình không trả lời để kích hoạt AbortController timeout
        });
        await new Promise((r) => hangServer.listen(0, '127.0.0.1', r));
        const prevProvider = process.env.STORAGE_PROVIDER;
        const prevSupaUrl = process.env.SUPABASE_URL;
        const prevSupaKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        try {
            process.env.STORAGE_PROVIDER = 'supabase';
            process.env.SUPABASE_URL = `http://127.0.0.1:${hangServer.address().port}`;
            process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
            await assert.rejects(
                () =>
                    storageAdapter.uploadReceiptPhoto({
                        tenantId: TENANT_A,
                        idChungTu: 'RCP_TIMEOUT',
                        dataUrl: `data:image/png;base64,${tinyPngBytes.toString('base64')}`,
                        timeoutMs: 1200,
                    }),
                /TIMEOUT|abort/i
            );
        } finally {
            process.env.STORAGE_PROVIDER = prevProvider;
            process.env.SUPABASE_URL = prevSupaUrl;
            process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaKey;
            hangServer.closeAllConnections?.();
            await new Promise((r) => hangServer.close(r));
        }
    });

    it('[FS-049 & FS-050 / A1-017 & A1-018] /api/health ẩn SQL & tenantId, CORS trả 403, log lọc query string & sanitize X-Request-Id', async () => {
        // 1. /api/health công khai không chứa observability / SQL / tenantId
        const health = await api(baseUrl, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.json.observability, undefined);
        const healthText = JSON.stringify(health.json);
        assert.ok(!healthText.includes('recentSlowSamples'));
        assert.ok(!healthText.includes(TENANT_A));

        // 2. Origin không hợp lệ -> HTTP 403 (không phải 500)
        const corsRejected = await api(baseUrl, 'GET', '/api/health', null, undefined, {
            Origin: 'https://evil-attacker.example.com',
        });
        assert.equal(corsRejected.status, 403, `CORS từ chối phải trả 403, nhận được ${corsRejected.status}`);
        assert.equal(corsRejected.json.code, 'CORS_ORIGIN_FORBIDDEN');

        // 3. X-Request-Id bẩn bị thay bằng UUID sạch + query string nhạy cảm bị lọc khỏi access log
        const capturedLines = [];
        const origWrite = process.stdout.write.bind(process.stdout);
        process.stdout.write = (chunk, encoding, cb) => {
            capturedLines.push(String(chunk));
            return origWrite(chunk, encoding, cb);
        };
        try {
            const res = await api(baseUrl, 'GET', '/api/ca/hientai?token=SECRET_Q_999&phone=0909888777', cshA1Token, undefined, {
                'X-Request-Id': 'bad value <script>',
            });
            assert.equal(res.status, 200);
            const echoedId = res.headers.get('x-request-id');
            assert.match(echoedId, /^[0-9a-f-]{36}$/i, `X-Request-Id bẩn phải bị thay bằng UUID sạch, nhận ${echoedId}`);
        } finally {
            process.stdout.write = origWrite;
        }
        const joinedLogs = capturedLines.join('\n');
        assert.ok(joinedLogs.includes('/api/ca/hientai'), 'Log phải ghi lại pathname request');
        assert.ok(!joinedLogs.includes('SECRET_Q_999'), 'Log tuyệt đối không được chứa token query string');
        assert.ok(!joinedLogs.includes('0909888777'), 'Log tuyệt đối không được chứa SĐT query string');
    });

    it('[FS-051 / A1-019] Toàn bộ hàm SECURITY DEFINER và 4 hàm Trigger đều có pg_temp trong SET search_path', async () => {
        const missing = await migPool.query(
            `SELECT p.proname, p.prosecdef, p.proconfig
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public'
                AND (
                    p.prosecdef = TRUE
                    OR p.prorettype = 'pg_catalog.trigger'::regtype
                    OR p.proname IN (
                        'audit_no_mutation',
                        'order_refunds_no_mutation',
                        'fn_guard_hoadon_fsm',
                        'fn_sync_zalo_zns_outbox_columns'
                    )
                )
                AND NOT EXISTS (
                    SELECT 1
                      FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
                     WHERE cfg ILIKE 'search_path=%'
                       AND cfg ILIKE '%pg_temp%'
                )`
        );
        assert.equal(
            missing.rows.length,
            0,
            `Còn hàm SECURITY DEFINER/Trigger thiếu pg_temp: ${JSON.stringify(missing.rows)}`
        );
    });

    it('[FS-052 / A1-020] fn_resolve_qr_table ẩn secret NH & khóa Tenant; fn_public_request_einvoice chặn sửa khi ISSUED', async () => {
        // 1. fn_resolve_qr_table trên Tenant ACTIVE: không lộ webhookSecret / apiKey
        const qrActive = await pool.query('SELECT * FROM public.fn_resolve_qr_table($1, $2)', [SLUG_A, tokA1]);
        assert.equal(qrActive.rows.length, 1);
        const bank = qrActive.rows[0].thongtinnganhang || {};
        assert.equal(bank.accountNo, '999988887777');
        assert.equal(bank.webhookSecret, undefined, 'Tuyệt đối ẩn webhookSecret khỏi fn_resolve_qr_table');
        assert.equal(bank.apiKey, undefined, 'Tuyệt đối ẩn apiKey khỏi fn_resolve_qr_table');

        // 2. fn_resolve_qr_table trên Tenant SUSPENDED: ẩn ngân hàng & tokenhople = false
        const qrSusp = await pool.query('SELECT * FROM public.fn_resolve_qr_table($1, $2)', [SLUG_SUSP, tokSusp]);
        assert.equal(qrSusp.rows.length, 1);
        assert.deepEqual(qrSusp.rows[0].thongtinnganhang, {});
        assert.equal(qrSusp.rows[0].tokenhople, false);
        assert.equal(qrSusp.rows[0].maban, null);

        // 3. fn_public_request_einvoice không cho sửa buyer_email / buyer_address khi đã ISSUED
        const lookupCode = `EINV_B31_${RUN_TAG}`;
        const maHdIssued = `HD_ISS_${RUN_TAG}`;
        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.hoadon
                    (mahoadon, manv, trangthaitt, lifecycle_status, tongtienthanhtoan, tienthuevat, einvoice_lookup_code, tenantid, branchid)
                 VALUES ($1, $2, 1, 'PAID', 108000, 8000, $3, $4, $5)`,
                [maHdIssued, cshA1Id, lookupCode, TENANT_A, BRANCH_A1]
            );
            await client.query(
                `INSERT INTO public.einvoices
                    (tenant_id, branch_id, ma_hoa_don, lookup_code, provider, invoice_type, buyer_tax_code, buyer_company_name, buyer_address, buyer_email, total_before_tax, total_tax, total_amount, status)
                 VALUES ($1, $2, $3, $4, 'MOCK', 'ORIGINAL', '0301112223', 'Cty Gốc B31', '123 Đường Gốc', 'orig@b31.vn', 100000, 8000, 108000, 'ISSUED')`,
                [TENANT_A, BRANCH_A1, maHdIssued, lookupCode]
            );
        });

        const reqRes = await pool.query(
            `SELECT * FROM public.fn_public_request_einvoice($1, $2, $3, $4, $5)`,
            [lookupCode, '0309999999', 'Cty Giả Mạo', '999 Đường Hack', 'hacker@evil.vn']
        );
        assert.equal(reqRes.rows.length, 1);
        assert.equal(reqRes.rows[0].already_issued, true);
        assert.equal(reqRes.rows[0].buyer_email, 'orig@b31.vn');
        assert.equal(reqRes.rows[0].buyer_address, '123 Đường Gốc');

        const dbCheck = await withTenantTx(pool, TENANT_A, (client) =>
            client.query(`SELECT buyer_email, buyer_address, buyer_company_name FROM public.einvoices WHERE lookup_code = $1`, [lookupCode])
        );
        assert.equal(dbCheck.rows[0].buyer_email, 'orig@b31.vn');
        assert.equal(dbCheck.rows[0].buyer_address, '123 Đường Gốc');
        assert.equal(dbCheck.rows[0].buyer_company_name, 'Cty Gốc B31');
    });

    it('[FS-055 / A1-023] DEFAULT ngày theo Asia/Ho_Chi_Minh & Print Bridge giữ múi giờ VN khi TZ=UTC', async () => {
        const defRes = await migPool.query(
            `SELECT c.relname, a.attname, pg_get_expr(d.adbin, d.adrelid) AS default_expr
               FROM pg_attrdef d
               JOIN pg_class c ON c.oid = d.adrelid
               JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
              WHERE (c.relname = 'lobanhngay' AND a.attname = 'ngaysanxuat')
                 OR (c.relname = 'tax_categories' AND a.attname = 'effective_from')`
        );
        assert.equal(defRes.rows.length, 2);
        for (const r of defRes.rows) {
            assert.match(String(r.default_expr), /Asia\/Ho_Chi_Minh/i, `${r.relname}.${r.attname} phải dùng Asia/Ho_Chi_Minh`);
        }

        // Test Print Bridge under TZ=UTC
        const prevTz = process.env.TZ;
        process.env.TZ = 'UTC';
        try {
            // 2026-12-01T18:30:00Z = 01:30:00 ngày 2/12/2026 tại Việt Nam (UTC+7)
            const utcIso = '2026-12-01T18:30:00.000Z';
            const receipt = buildReceiptK80({
                hoaDon: {
                    maHoaDon: 'HD_TZ_01',
                    thoiGianTao: utcIso,
                    tongTienThanhToan: 50000,
                    danhSachMon: [{ tenMon: 'Latte', kichThuoc: 'M', soLuong: 1, thanhTien: 50000 }],
                },
            });
            assert.match(receipt.previewText, /01:30.*2\/12\/2026|2\/12\/2026.*01:30/, `Giờ bill phải là giờ VN (01:30 2/12/2026), thực tế:\n${receipt.previewText}`);

            const zrep = buildZReportK80({
                doiSoat: {
                    maCaThuNgan: 1,
                    thoiGianMoCa: utcIso,
                    thoiGianDongCa: utcIso,
                    doanhThu: { tienMat: 50000, chuyenKhoan: 0, soHoaDon: 1 },
                },
            });
            assert.match(zrep.previewText, /Mo ca:.*01:30.*2\/12\/2026|Mo ca:.*2\/12\/2026/);

            const label = buildCupLabelsTspl({
                hoaDon: {
                    maHoaDon: 'HD_TZ_01',
                    danhSachMon: [{ maMon: 'M1', tenMon: 'Latte', kichThuoc: 'M', soLuong: 1 }],
                },
            });
            assert.equal(label.cupCount, 1);
        } finally {
            if (prevTz === undefined) delete process.env.TZ;
            else process.env.TZ = prevTz;
        }
    });

    it('[FS-056 / A1-024] Tối ưu RPC Super Admin (029) & cho phép trùng Email/SĐT giữa các Tenant khác nhau nhưng duy nhất trong 1 Tenant', async () => {
        // 1. RPC Super Admin trả đúng dữ liệu & vẫn chặn app_runtime
        const [ovRes, lsRes] = await Promise.all([
            migPool.query('SELECT * FROM public.fn_platform_overview_tenants()'),
            migPool.query('SELECT * FROM public.fn_platform_list_tenants(NULL, 50, 0)'),
        ]);
        const ovA = ovRes.rows.find((r) => r.tenantid === TENANT_A);
        const lsA = lsRes.rows.find((r) => r.tenantid === TENANT_A);
        assert.ok(ovA, 'fn_platform_overview_tenants phải trả Tenant A');
        assert.ok(lsA, 'fn_platform_list_tenants phải trả Tenant A');
        assert.ok(Number(lsA.so_nv) >= 9);
        assert.ok(Number(lsA.so_mon) >= 1);

        await assert.rejects(
            () => pool.query('SELECT * FROM public.fn_platform_overview_tenants()'),
            (err) => err.code === '42501'
        );

        // 2. Tạo nhân viên có cùng Email và SĐT ở 2 Tenant khác nhau -> THÀNH CÔNG; trùng trong cùng Tenant -> 409!
        const sharedEmail = `multi_${RUN_TAG.toLowerCase()}@example.com`;
        const sharedPhone = `0987${String(Date.now()).slice(-6)}`;

        const crA = await api(baseUrl, 'POST', '/api/nhansu/nhanvien', mgrA1Token, {
            tenNV: 'NV Multi A',
            tenDangNhap: `nvma_${RUN_TAG.toLowerCase()}`,
            matKhau: PASS_COMMON,
            vaiTro: 4,
            email: sharedEmail,
            soDienThoai: sharedPhone,
        });
        assert.equal(crA.status, 201, `Tạo NV với email/SĐT ở Tenant A lỗi: ${crA.text}`);

        const crB = await api(baseUrl, 'POST', '/api/nhansu/nhanvien', mgrB1Token, {
            tenNV: 'NV Multi B',
            tenDangNhap: `nvmb_${RUN_TAG.toLowerCase()}`,
            matKhau: PASS_COMMON,
            vaiTro: 4,
            email: sharedEmail,
            soDienThoai: sharedPhone,
        });
        assert.equal(crB.status, 201, `Cùng Email/SĐT ở Tenant B phải được phép: ${crB.text}`);

        const crADup = await api(baseUrl, 'POST', '/api/nhansu/nhanvien', mgrA1Token, {
            tenNV: 'NV Multi A Dup',
            tenDangNhap: `nvma2_${RUN_TAG.toLowerCase()}`,
            matKhau: PASS_COMMON,
            vaiTro: 4,
            email: sharedEmail,
        });
        assert.equal(crADup.status, 409, `Trùng Email trong cùng Tenant A phải bị chặn 409: ${crADup.text}`);
    });

    it('[FS-057 / A1-025] Loại bỏ oracle lộ thông tin quán & tài khoản ở /api/auth/shop/:shopCode và /api/auth/login', async () => {
        // 1. /api/auth/shop/:shopCode ẩn tenantId, goiCuoc, trangThai và có rate limit 429
        const shopInfo = await api(baseUrl, 'GET', `/api/auth/shop/${SLUG_A}`);
        assert.equal(shopInfo.status, 200);
        assert.equal(shopInfo.json.tenQuan, 'Quán B31 A');
        assert.equal(shopInfo.json.tenantId, undefined);
        assert.equal(shopInfo.json.goiCuoc, undefined);
        assert.equal(shopInfo.json.trangThai, undefined);

        const shopSusp = await api(baseUrl, 'GET', `/api/auth/shop/${SLUG_SUSP}`);
        assert.equal(shopSusp.status, 404);

        let hit429 = false;
        for (let i = 0; i < 22; i++) {
            const r = await api(baseUrl, 'GET', `/api/auth/shop/${SLUG_A}`);
            if (r.status === 429) {
                hit429 = true;
                break;
            }
        }
        assert.equal(hit429, true, 'GET /api/auth/shop/:shopCode phải áp dụng rate limit 429');

        // 2. /api/auth/login không trả 409 AMBIGUOUS_TENANT_LOGIN khi sai mật khẩu
        const wrongPassShared = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: sharedUser,
            matKhau: 'DefinitelyWrongPass!1',
        });
        assert.equal(wrongPassShared.status, 401, `Sai MK tuyệt đối không được lộ 409: ${wrongPassShared.text}`);
        assert.notEqual(wrongPassShared.json?.code, 'AMBIGUOUS_TENANT_LOGIN');

        // Khớp đúng 1 quán bằng mật khẩu -> đăng nhập thẳng 200
        const matchUniquePass = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: sharedUser,
            matKhau: PASS_COMMON,
        });
        assert.equal(matchUniquePass.status, 200);
        assert.equal(matchUniquePass.json.user.tenantId, TENANT_A);

        // Khớp cả 2 quán cùng username & cùng mật khẩu -> mới yêu cầu 409 AMBIGUOUS_TENANT_LOGIN
        const matchBoth = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: sharedSamePassUser,
            matKhau: PASS_COMMON,
        });
        assert.equal(matchBoth.status, 409);
        assert.equal(matchBoth.json.code, 'AMBIGUOUS_TENANT_LOGIN');
    });
});
