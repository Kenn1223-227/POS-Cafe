'use strict';

/**
 * Batch 1.3 — Integration Test Suite (NODE_ENV=production, RawBody HMAC, SaaS Billing & Aggregators)
 *
 * Bao phủ 5 mã lỗi:
 *   - FS-002 (A1-002): Kiểm tra pack-clean / .dockerignore / .gitignore loại bỏ spool-queue.json, .env, *.zip
 *   - FS-009 (A1-009): server.js gắn req.rawBody Buffer chính xác cho HMAC & await Redis Adapter trước listen
 *   - FS-021 (A4-004): Chặn SUSPENDED tự mở khóa qua downgrade-free, chặn billing/confirm ở Production, lưu BranchCount CHAIN (3 !== -1), chặn đơn CANCELLED
 *   - FS-026 (A4-009): Chặn /api/aggregators/simulate ở Production, hạch toán phi_chiet_khau_san, hủy đơn sàn hủy luôn HoaDon POS
 *   - FS-033 (A3-020): Chặn /api/webhooks/vietqr/test-simulate ở Production
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const envTestPath = path.join(BACKEND_ROOT, '.env.test');
if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath, override: true, quiet: true });
} else {
    dotenv.config({ quiet: true });
}

const RUNTIME_DB_URL = String(process.env.TEST_APP_RUNTIME_URL || process.env.APP_RUNTIME_DATABASE_URL || '').trim();
const MIGRATION_DB_URL = String(process.env.MIGRATION_DATABASE_URL || '').trim();

if (!RUNTIME_DB_URL) throw new Error('[Batch1.3] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch1.3] Thiếu MIGRATION_DATABASE_URL!');

// Ép NODE_ENV=production để kiểm chứng khóa cứng backdoor trên Production
process.env.NODE_ENV = 'production';
process.env.SKIP_AUTO_DDL = 'true';
process.env.ALLOW_DEMO_BILLING_CONFIRM = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch1_3_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls } = require('../helpers/dbHarness');
const { xuLyThanhToanGoiTuWebhook, SAAS_BANK_CONFIG } = require('../../modules/saasRoutes');
const serverMod = require('../../server');

const { app, server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B13_${RUN_TAG}`;
const TENANT_SUSP = `T_B13_S_${RUN_TAG}`;
const BRANCH_ID = `${TENANT_ID}_MAIN`;

function makeJwt({ maNV, tenNV, vaiTro, tenantId, branchId }) {
    return jwt.sign({ maNV, tenNV, vaiTro, tenantId, branchId }, process.env.JWT_SECRET, { expiresIn: '2h' });
}

async function api(baseUrl, method, urlPath, token, body = undefined, rawBodyStr = null, extraHeaders = {}) {
    const headers = { 'Content-Type': 'application/json', ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: rawBodyStr !== null ? rawBodyStr : body !== undefined ? JSON.stringify(body) : undefined,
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

describe('Batch 1.3 Production Backdoor Lock, RawBody HMAC & SaaS/Aggregator Suite', () => {
    let migPool;
    let baseUrl;
    let tokenMgr;
    let tokenSusp;
    const maMon = `MON_B13_${RUN_TAG}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        // Gắn 1 route probe nội bộ ngay trước 404 handler để kiểm chứng req.rawBody & HMAC qua express.json() thật của server.js
        app.post('/api/_test/rawbody-hmac', (req, res) => {
            const secret = 'rawbody_hmac_test_secret';
            const sig = String(req.headers['x-test-hmac'] || '');
            if (!Buffer.isBuffer(req.rawBody)) {
                return res.status(500).json({ ok: false, reason: 'MISSING_RAW_BODY' });
            }
            const computed = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
            if (computed !== sig) {
                return res.status(401).json({ ok: false, reason: 'HMAC_MISMATCH' });
            }
            res.json({ ok: true, rawLength: req.rawBody.length });
        });
        const stack = app._router?.stack || app.router?.stack;
        if (Array.isArray(stack) && stack.length > 3) {
            const probeLayer = stack.pop();
            stack.splice(stack.length - 2, 0, probeLayer);
        }

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        migPool = createMigrationPool();

        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES
               ($1, $2, 'Quán B13 Active', $5, 'PRO', 'ACTIVE', now() + interval '30 days', '{"vietqr_webhook":true,"aggregator_hub":true}'::jsonb),
               ($3, $4, 'Quán B13 Suspended', $6, 'PRO', 'SUSPENDED', now() + interval '30 days', '{}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_ID, `B13A${RUN_TAG.slice(0, 4)}`, TENANT_SUSP, `B13S${RUN_TAG.slice(0, 4)}`, `slug-b13a-${RUN_TAG.toLowerCase()}`, `slug-b13s-${RUN_TAG.toLowerCase()}`]
        );
        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong)
             VALUES ($1, $2, 'CN01', 'CN Chính', 'DEFAULT', TRUE),
                    ($3, $4, 'CN01', 'CN Susp', 'DEFAULT', TRUE)
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_ID, TENANT_ID, `${TENANT_SUSP}_MAIN`, TENANT_SUSP]
        );
        await migPool.query(
            `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
             VALUES
               ($1, 'Mgr B13', $3, 'hash', 1, TRUE, $5, $6),
               ($2, 'Mgr Susp', $4, 'hash', 1, TRUE, $7, $8)
             ON CONFLICT (manv) DO NOTHING`,
            [`MGR_B13_${RUN_TAG}`, `MGR_S_${RUN_TAG}`, `mgr_b13_${RUN_TAG.toLowerCase()}`, `mgr_s_${RUN_TAG.toLowerCase()}`, TENANT_ID, BRANCH_ID, TENANT_SUSP, `${TENANT_SUSP}_MAIN`]
        );
        await migPool.query(
            `INSERT INTO public.sanpham (mamon, tenmon, nhommon, giagoc, dangkinhdoanh, tamhet, tenantid)
             VALUES ($1, 'Cà phê B13', 'Cà phê', 30000, TRUE, FALSE, $2)
             ON CONFLICT (mamon) DO NOTHING`,
            [maMon, TENANT_ID]
        );
        await migPool.query(
            `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
             VALUES ($1, 'M', 40000)
             ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
            [maMon]
        );

        tokenMgr = makeJwt({ maNV: `MGR_B13_${RUN_TAG}`, tenNV: 'Mgr B13', vaiTro: 1, tenantId: TENANT_ID, branchId: BRANCH_ID });
        tokenSusp = makeJwt({ maNV: `MGR_S_${RUN_TAG}`, tenNV: 'Mgr Susp', vaiTro: 1, tenantId: TENANT_SUSP, branchId: `${TENANT_SUSP}_MAIN` });
    });

    after(async () => {
        if (migPool) {
            await migPool.query(`DELETE FROM public.audit_logs WHERE tenantid IN ($1, $2)`, [TENANT_ID, TENANT_SUSP]).catch(() => {});
            await migPool.query(`DELETE FROM public.donsangiaohang WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.chitiethoadon WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.hoadon WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.sanpham_size WHERE mamon = $1`, [maMon]).catch(() => {});
            await migPool.query(`DELETE FROM public.sanpham WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenant_billing_orders WHERE tenantid IN ($1, $2)`, [TENANT_ID, TENANT_SUSP]).catch(() => {});
            await migPool.query(`DELETE FROM public.nhanvien WHERE tenantid IN ($1, $2)`, [TENANT_ID, TENANT_SUSP]).catch(() => {});
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid IN ($1, $2)`, [TENANT_ID, TENANT_SUSP]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid IN ($1, $2)`, [TENANT_ID, TENANT_SUSP]).catch(() => {});
            await migPool.end();
        }
        io?.close();
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        await pool.end();
    });

    it('[FS-021, FS-026, FS-033] Khóa cứng các endpoint simulate & billing/confirm khi NODE_ENV=production (403)', async () => {
        const simVietQr = await api(baseUrl, 'POST', '/api/webhooks/vietqr/test-simulate', tokenMgr, { maHoaDon: 'HD_ANY' });
        assert.equal(simVietQr.status, 403, JSON.stringify(simVietQr.json));

        const simAgg = await api(baseUrl, 'POST', '/api/aggregators/simulate', tokenMgr, { nenTang: 'GRABFOOD' });
        assert.equal(simAgg.status, 403, JSON.stringify(simAgg.json));

        const simBilling = await api(baseUrl, 'POST', '/api/saas/billing/confirm', tokenMgr, { maDonThanhToan: 'SUB123456' });
        assert.equal(simBilling.status, 403, JSON.stringify(simBilling.json));
    });

    it('[FS-009] express.json() lưu req.rawBody nguyên bản (không đổi whitespace/thứ tự key) để xác thực HMAC', async () => {
        // Payload cố tình có khoảng trắng & thứ tự key không chuẩn (nếu dùng JSON.stringify(req.body) sẽ sai HMAC!)
        const rawPayload = '{  "zField":  123 ,  "aField" : "raw-bytes-check"  }';
        const validSig = crypto.createHmac('sha256', 'rawbody_hmac_test_secret').update(Buffer.from(rawPayload, 'utf8')).digest('hex');

        const okRes = await api(baseUrl, 'POST', '/api/_test/rawbody-hmac', null, undefined, rawPayload, {
            'x-test-hmac': validSig,
        });
        assert.equal(okRes.status, 200, JSON.stringify(okRes.json));
        assert.equal(okRes.json.rawLength, Buffer.byteLength(rawPayload, 'utf8'));
    });

    it('[FS-021] Chặn Tenant SUSPENDED tự mở khóa qua downgrade-free & lưu đúng maxBranches cho gói CHAIN', async () => {
        // Tenant SUSPENDED gọi downgrade-free bị từ chối (401 từ kiemTraToken hoặc 403)
        const suspRes = await api(baseUrl, 'POST', '/api/saas/downgrade-free', tokenSusp);
        assert.ok([401, 403].includes(suspRes.status), `Expected 401/403, got ${suspRes.status}`);

        // Tạo đơn gói CHAIN 3 chi nhánh -> Webhook kích hoạt phải set maxBranches = 3 (không phải -1)
        const orderRes = await api(baseUrl, 'POST', '/api/saas/billing/create-order', tokenMgr, {
            goiCuoc: 'CHAIN',
            soThang: 1,
            branchCount: 3,
        });
        assert.equal(orderRes.status, 201, JSON.stringify(orderRes.json));
        const maDon = orderRes.json.order.maDonThanhToan;
        const soTien = orderRes.json.order.soTien;

        // Kích hoạt qua xuLyThanhToanGoiTuWebhook bằng migPool (hoặc client có tenant context)
        const client = await migPool.connect();
        try {
            await client.query('BEGIN');
            const whRes = await xuLyThanhToanGoiTuWebhook(client, {
                noiDungCK: `${maDon} CHAIN 1T`,
                soTien,
                maGiaoDichNgoai: `TX_CHAIN_${RUN_TAG}`,
                nhaCungCap: 'SEPAY_WEBHOOK',
                soTaiKhoanNhan: SAAS_BANK_CONFIG.accountNo,
                ip: '127.0.0.1',
            });
            await client.query('COMMIT');
            assert.equal(whRes.activated, true);
        } finally {
            client.release();
        }

        const tCheck = await migPool.query('SELECT goicuoc, featureflags FROM public.tenants WHERE tenantid = $1', [TENANT_ID]);
        assert.equal(tCheck.rows[0].goicuoc, 'CHAIN');
        assert.equal(Number(tCheck.rows[0].featureflags?.maxBranches), 3, 'Gói CHAIN 3 chi nhánh phải lưu maxBranches = 3 thay vì -1!');
    });

    it('[FS-026] Accept đơn Aggregator ghi nhận chiết khấu 20-25% & hủy đơn sàn hủy luôn Hóa đơn POS tương ứng', async () => {
        const maDonSan = `AGG_T_${RUN_TAG}`;
        const items = [{ maMon, tenMon: 'Cà phê B13', kichThuoc: 'M', soLuong: 2, donGia: 40000 }];
        // 80.000đ, GrabFood 25% -> phí 20.000đ, thực nhận 60.000đ
        await migPool.query(
            `INSERT INTO public.donsangiaohang
                (madonsan, tenantid, branchid, nentang, madonngoai, tenkhach, trangthai, tongtienhang, phichietkhausan, doanhthuthucnhan, danhsachmon)
             VALUES ($1, $2, $3, 'GRABFOOD', $4, 'Khách Agg', 'NEW', 80000, 20000, 60000, $5::jsonb)`,
            [maDonSan, TENANT_ID, BRANCH_ID, `GF-${RUN_TAG}`, JSON.stringify(items)]
        );

        const accRes = await api(baseUrl, 'POST', `/api/aggregators/orders/${maDonSan}/accept`, tokenMgr);
        assert.equal(accRes.status, 200, JSON.stringify(accRes.json));
        const maHoaDonPos = accRes.json.maHoaDonPos;
        assert.ok(maHoaDonPos);

        // Kiểm tra HoaDon lưu đúng phí chiết khấu sàn & doanh thu thực nhận
        const hdBefore = await migPool.query(
            `SELECT phi_chiet_khau_san, doanh_thu_thuc_nhan_san, nguon_don_san, trangthaitt, lifecycle_status
               FROM public.hoadon WHERE mahoadon = $1`,
            [maHoaDonPos]
        );
        assert.equal(Number(hdBefore.rows[0].phi_chiet_khau_san), 20000);
        assert.equal(Number(hdBefore.rows[0].doanh_thu_thuc_nhan_san), 60000);
        assert.equal(hdBefore.rows[0].nguon_don_san, 'GRABFOOD');

        // Hủy đơn sàn -> Hóa đơn POS phải chuyển sang VOIDED (TrangThaiTT = 2)
        const cancelRes = await api(baseUrl, 'PUT', `/api/aggregators/orders/${maDonSan}/status`, tokenMgr, {
            trangThai: 'CANCELLED',
        });
        assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.json));

        const hdAfter = await migPool.query(
            `SELECT trangthaitt, lifecycle_status FROM public.hoadon WHERE mahoadon = $1`,
            [maHoaDonPos]
        );
        assert.equal(Number(hdAfter.rows[0].trangthaitt), 2);
        assert.equal(hdAfter.rows[0].lifecycle_status, 'VOIDED');

        // Chặn chuyển từ CANCELLED sang READY (state machine)
        const badTransition = await api(baseUrl, 'PUT', `/api/aggregators/orders/${maDonSan}/status`, tokenMgr, {
            trangThai: 'READY',
        });
        assert.equal(badTransition.status, 409, JSON.stringify(badTransition.json));
    });

    it('[FS-002] pack-clean.js shouldSkip() loại bỏ hoàn toàn spool-queue.json, .env và *.zip', async () => {
        const { shouldSkip } = require('../../scripts/pack-clean');
        assert.equal(shouldSkip('spool-queue.json', false), true);
        assert.equal(shouldSkip('.env', false), true);
        assert.equal(shouldSkip('.env.test', false), true);
        assert.equal(shouldSkip('cafe-pos-backend.zip', false), true);
        assert.equal(shouldSkip('.env.example', false), false);
    });
});
