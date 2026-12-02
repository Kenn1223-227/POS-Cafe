'use strict';

/**
 * Batch 2.4 — Public QR Hardening, Anti-Spam 3-Layer, Idempotency & VietQR Prepay Suite
 *
 * Chạy trên PostgreSQL sạch (app_runtime NOBYPASSRLS + FORCE RLS) + Express Server thật:
 *   - FS-023 (A4-006):
 *     1. Chặn Tenant SUSPENDED & gói STARTER không bật `qr_order` ở Public QR menu/order.
 *     2. Gỡ `|| true` làm hỏng Anti-Spam 3 lớp: bàn bật QrYeuCauMoBan khi chưa mở (TrangThai=0)
 *        trả canOrderImmediately=false & bị POST /public/qr-order từ chối 403;
 *        khóa Ban FOR UPDATE giới hạn tối đa 5 đơn chờ duyệt dưới tải đồng thời.
 *     3. Modifiers trên Public QR áp chuẩn `batBuoc`, `chonToiDa`, `soLuongMienPhi` khớp FOH.
 *     4. Idempotency-Key chống gửi trùng (2 request đồng thời cùng key -> 1 đơn duy nhất),
 *        từ chối 422 IDEMPOTENCY_KEY_REUSED khi đổi payload.
 *     5. Luồng VietQR prepay (`QRORDER <maDonQr>`): đơn AWAITING_PAYMENT bị chặn /approve (409);
 *        webhook SePay xác thực STK + số tiền -> DaThanhToanTruoc=TRUE & PENDING_APPROVAL;
 *        /approve tạo HoaDon đã ghi Order_Payments + TrangThaiTT=1 + conLaiCanThu=0 (không đòi tiền lần 2).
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
if (!RUNTIME_DB_URL) throw new Error('[Batch2.4] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch2.4] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch2_4_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const { maHoaKhoaWebhook } = require('../../modules/saasRoutes');
const serverMod = require('../../server');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_PRO = `T_B24P_${RUN_TAG}`;
const TENANT_SUSP = `T_B24S_${RUN_TAG}`;
const TENANT_STARTER = `T_B24F_${RUN_TAG}`;
const BRANCH_PRO = `${TENANT_PRO}_MAIN`;
const BRANCH_SUSP = `${TENANT_SUSP}_MAIN`;
const BRANCH_STARTER = `${TENANT_STARTER}_MAIN`;

const SLUG_PRO = `slug-b24p-${RUN_TAG.toLowerCase()}`;
const SLUG_SUSP = `slug-b24s-${RUN_TAG.toLowerCase()}`;
const SLUG_STARTER = `slug-b24f-${RUN_TAG.toLowerCase()}`;

const MGR_PRO_USER = `b24_mgr_${RUN_TAG.toLowerCase()}`;
const STAFF_PASS = 'StaffPass@2026';
const SEPAY_KEY_PRO = `sepay_b24_secret_${RUN_TAG}`;
const BANK_ACC_PRO = '889900112233';

async function api(baseUrl, method, urlPath, token = null, body = undefined, extraHeaders = {}) {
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
    return { status: res.status, json, text };
}

describe('Batch 2.4 — Public QR Anti-Spam, Idempotency & VietQR Prepay Suite', () => {
    let migPool;
    let baseUrl;
    let mgrToken;
    let mgrMaNV;

    const BAN_CLOSED_LOCKED = `B_LOCK_${RUN_TAG.slice(-6)}`;
    const BAN_CONC = `B_CONC_${RUN_TAG.slice(-6)}`;
    const BAN_MOD = `B_MOD_${RUN_TAG.slice(-6)}`;
    const BAN_PREPAY = `B_PRE_${RUN_TAG.slice(-6)}`;
    const BAN_SUSP = `B_SUSP_${RUN_TAG.slice(-6)}`;
    const BAN_STARTER = `B_STR_${RUN_TAG.slice(-6)}`;

    const TOK_CLOSED_LOCKED = `TOK_LOCK_${RUN_TAG}`;
    const TOK_CONC = `TOK_CONC_${RUN_TAG}`;
    const TOK_MOD = `TOK_MOD_${RUN_TAG}`;
    const TOK_PREPAY = `TOK_PRE_${RUN_TAG}`;
    const TOK_SUSP = `TOK_SUSP_${RUN_TAG}`;
    const TOK_STARTER = `TOK_STR_${RUN_TAG}`;

    const MON_BASE = `MON_B24_${RUN_TAG}`;
    const MON_MOD = `MON_B24M_${RUN_TAG}`;

    let modGroupId;
    let optCheapId;
    let optExpensiveId;
    let optThirdId;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        migPool = createMigrationPool();
        const migCheck = await migPool.query(`SELECT version FROM public.schema_migrations WHERE version = '050'`);
        assert.equal(migCheck.rows.length, 1, 'Migration 050 phải đã chạy trên DB test sạch!');

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        const bankInfoPro = JSON.stringify({
            bankId: 'MB',
            accountNo: BANK_ACC_PRO,
            accountName: 'QUAN B24 TEST',
            sepay_api_key_enc: maHoaKhoaWebhook(SEPAY_KEY_PRO),
        });

        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags, thongtinnganhang)
             VALUES
                ($1, $2, 'Quán QR Pro B24', $3, 'PRO', 'ACTIVE', now() + interval '30 days', '{"qr_order":true,"vietqr_webhook":true}'::jsonb, $10::jsonb),
                ($4, $5, 'Quán QR Suspended', $6, 'PRO', 'SUSPENDED', now() + interval '30 days', '{"qr_order":true}'::jsonb, '{}'::jsonb),
                ($7, $8, 'Quán QR Starter', $9, 'STARTER', 'ACTIVE', now() + interval '30 days', '{}'::jsonb, '{}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [
                TENANT_PRO, `B4P${RUN_TAG.slice(0, 3)}`, SLUG_PRO,
                TENANT_SUSP, `B4S${RUN_TAG.slice(0, 3)}`, SLUG_SUSP,
                TENANT_STARTER, `B4F${RUN_TAG.slice(0, 3)}`, SLUG_STARTER,
                bankInfoPro,
            ]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai)
             VALUES
                ($1, $2, 'CN01', 'CN Pro', 'DEFAULT', TRUE, 'ACTIVE'),
                ($3, $4, 'CN01', 'CN Susp', 'DEFAULT', TRUE, 'ACTIVE'),
                ($5, $6, 'CN01', 'CN Starter', 'DEFAULT', TRUE, 'ACTIVE')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_PRO, TENANT_PRO, BRANCH_SUSP, TENANT_SUSP, BRANCH_STARTER, TENANT_STARTER]
        );

        mgrMaNV = `NVM_B24_${RUN_TAG.slice(0, 6)}`;
        const pwHash = await hashPassword(STAFF_PASS);

        await withTenantTx(pool, TENANT_PRO, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES ($1, 'Quản lý B24', $2, $3, 1, TRUE, $4, $5)
                 ON CONFLICT (manv) DO NOTHING`,
                [mgrMaNV, MGR_PRO_USER, pwHash, TENANT_PRO, BRANCH_PRO]
            );
            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, qrtoken, daxoa, tenantid, branchid, qryeucaumoban, qrbatbuocvietqr)
                 VALUES
                    ($1, 'Bàn Khóa Chưa Mở', 'Tầng 1', 4, 1, $2, FALSE, $3, $4, TRUE, FALSE),
                    ($5, 'Bàn Concurrent', 'Tầng 1', 4, 2, $6, FALSE, $3, $4, TRUE, FALSE),
                    ($7, 'Bàn Modifiers', 'Tầng 1', 4, 2, $8, FALSE, $3, $4, FALSE, FALSE),
                    ($9, 'Bàn VietQR Prepay', 'Tầng 1', 4, 1, $10, FALSE, $3, $4, FALSE, TRUE)
                 ON CONFLICT (maban) DO NOTHING`,
                [
                    BAN_CLOSED_LOCKED, TOK_CLOSED_LOCKED, TENANT_PRO, BRANCH_PRO,
                    BAN_CONC, TOK_CONC,
                    BAN_MOD, TOK_MOD,
                    BAN_PREPAY, TOK_PREPAY,
                ]
            );
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid)
                 VALUES
                    ($1, 'Latte Nóng B24', 'Cà phê', TRUE, FALSE, $3),
                    ($2, 'Trà Sữa Topping B24', 'Trà sữa', TRUE, FALSE, $3)
                 ON CONFLICT (mamon) DO NOTHING`,
                [MON_BASE, MON_MOD, TENANT_PRO]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 45000), ($2, 'M', 50000)
                 ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
                [MON_BASE, MON_MOD]
            );

            // Modifier group: bắt buộc >= 1, tối đa 2, miễn phí 1 lựa chọn giá thấp nhất!
            const grpRes = await client.query(
                `INSERT INTO public.modifier_groups
                    (tenantid, tengroup, loai, batbuoc, chontoithieu, chontoida, soluongmienphi, danghoatdong)
                 VALUES ($1, 'Thạch tự chọn B24', 'MULTI', TRUE, 1, 2, 1, TRUE)
                 RETURNING id`,
                [TENANT_PRO]
            );
            modGroupId = grpRes.rows[0].id;
            const optRes = await client.query(
                `INSERT INTO public.modifier_options
                    (tenantid, groupid, tenoption, teninngan, lamacdinh, giacongthem, toidasoluong, tamhet, thutuhienthi)
                 VALUES
                    ($1, $2, 'Thạch Rẻ', 'Rẻ', FALSE, 5000, 2, FALSE, 1),
                    ($1, $2, 'Trân Châu Đắt', 'Đắt', FALSE, 12000, 2, FALSE, 2),
                    ($1, $2, 'Pudding Thứ 3', 'T3', FALSE, 15000, 2, FALSE, 3)
                 RETURNING id`,
                [TENANT_PRO, modGroupId]
            );
            optCheapId = optRes.rows[0].id;
            optExpensiveId = optRes.rows[1].id;
            optThirdId = optRes.rows[2].id;
            await client.query(
                `INSERT INTO public.sanpham_modifier_groups (tenantid, mamon, groupid, thutuhienthi)
                 VALUES ($1, $2, $3, 1)`,
                [TENANT_PRO, MON_MOD, modGroupId]
            );
        });

        await withTenantTx(pool, TENANT_SUSP, async (client) => {
            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, qrtoken, daxoa, tenantid, branchid, qryeucaumoban, qrbatbuocvietqr)
                 VALUES ($1, 'Bàn Susp', 'T1', 4, 2, $2, FALSE, $3, $4, FALSE, FALSE)
                 ON CONFLICT (maban) DO NOTHING`,
                [BAN_SUSP, TOK_SUSP, TENANT_SUSP, BRANCH_SUSP]
            );
        });

        await withTenantTx(pool, TENANT_STARTER, async (client) => {
            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, qrtoken, daxoa, tenantid, branchid, qryeucaumoban, qrbatbuocvietqr)
                 VALUES ($1, 'Bàn Starter', 'T1', 4, 2, $2, FALSE, $3, $4, FALSE, FALSE)
                 ON CONFLICT (maban) DO NOTHING`,
                [BAN_STARTER, TOK_STARTER, TENANT_STARTER, BRANCH_STARTER]
            );
        });

        const loginRes = await api(baseUrl, 'POST', '/api/auth/login', null, {
            tenDangNhap: MGR_PRO_USER,
            matKhau: STAFF_PASS,
            maQuan: SLUG_PRO,
        });
        assert.equal(loginRes.status, 200, `Login thất bại: ${loginRes.text}`);
        mgrToken = loginRes.json.token;

        const caRes = await api(baseUrl, 'POST', '/api/ca/mo', mgrToken, { tienMatDauCa: 500000, branchId: BRANCH_PRO });
        assert.ok([200, 201].includes(caRes.status), `Mở ca thất bại: ${caRes.text}`);
    });

    after(async () => {
        if (io) io.close();
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        if (migPool) {
            for (const tid of [TENANT_PRO, TENANT_SUSP, TENANT_STARTER]) {
                await withTenantTx(migPool, tid, async (client) => {
                    await client.query(`DELETE FROM public.order_payments WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.chitiethoadon WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [tid]);
                    await client.query(`DELETE FROM public.hoadon_ban WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [tid]);
                    await client.query(`DELETE FROM public.hoadon WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.donqrchoduyet WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.vietqr_webhook_events WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.sanpham_modifier_groups WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.modifier_options WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.modifier_groups WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.sanpham_size WHERE mamon = ANY($1::varchar[])`, [[MON_BASE, MON_MOD]]);
                    await client.query(`DELETE FROM public.sanpham WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.ban WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.cathungan WHERE tenantid = $1`, [tid]);
                    await client.query(`DELETE FROM public.nhanvien WHERE tenantid = $1`, [tid]);
                }).catch(() => {});
            }
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = ANY($1::text[])`, [[TENANT_PRO, TENANT_SUSP, TENANT_STARTER]]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = ANY($1::text[])`, [[TENANT_PRO, TENANT_SUSP, TENANT_STARTER]]).catch(() => {});
            await migPool.end();
        }
        await pool.end();
    });

    it('[FS-023.1] Chặn Tenant SUSPENDED và gói STARTER chưa bật qr_order ở cả public QR menu và public QR order', async () => {
        const suspMenu = await api(baseUrl, 'GET', `/api/public/qr-menu/${SLUG_SUSP}/${TOK_SUSP}`);
        assert.equal(suspMenu.status, 403);
        assert.equal(suspMenu.json.code, 'TENANT_SUSPENDED');

        const suspOrder = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_SUSP}/${TOK_SUSP}`, null, {
            danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(suspOrder.status, 403);
        assert.equal(suspOrder.json.code, 'TENANT_SUSPENDED');

        const starterMenu = await api(baseUrl, 'GET', `/api/public/qr-menu/${SLUG_STARTER}/${TOK_STARTER}`);
        assert.equal(starterMenu.status, 403);
        assert.equal(starterMenu.json.code, 'FEATURE_NOT_IN_PLAN');

        const starterOrder = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_STARTER}/${TOK_STARTER}`, null, {
            danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(starterOrder.status, 403);
        assert.equal(starterOrder.json.code, 'FEATURE_NOT_IN_PLAN');
    });

    it('[FS-023.2] Gỡ || true & khóa Ban FOR UPDATE: bàn chưa mở (QrYeuCauMoBan=TRUE) trả canOrderImmediately=false & chặn 403; giới hạn tối đa 5 đơn chờ đồng thời', async () => {
        const lockedMenu = await api(baseUrl, 'GET', `/api/public/qr-menu/${SLUG_PRO}/${TOK_CLOSED_LOCKED}`);
        assert.equal(lockedMenu.status, 200);
        assert.equal(lockedMenu.json.antiSpamPolicy.canOrderImmediately, false, 'Không được còn || true buộc canOrderImmediately=true!');

        const blockedClosed = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_CLOSED_LOCKED}`, null, {
            danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(blockedClosed.status, 403, `Bàn chưa mở phải bị chặn 403: ${blockedClosed.text}`);
        assert.equal(blockedClosed.json.code, 'QR_TABLE_NOT_OPEN');

        // 6 request đồng thời lên bàn đã mở -> đúng 5 đơn tạo thành công (201), đơn thứ 6 bị khóa Ban FOR UPDATE chặn 429
        const concResults = await Promise.all(
            Array.from({ length: 6 }, (_, i) =>
                api(
                    baseUrl,
                    'POST',
                    `/api/public/qr-order/${SLUG_PRO}/${TOK_CONC}`,
                    null,
                    {
                        tenKhach: `Khach ${i}`,
                        danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 1 }],
                    },
                    { 'Idempotency-Key': `conc-qr-${RUN_TAG}-${i}` }
                )
            )
        );
        const okCount = concResults.filter((r) => r.status === 201).length;
        const limitCount = concResults.filter((r) => r.status === 429).length;
        assert.equal(okCount, 5, `Phải cho tối đa đúng 5 đơn chờ duyệt, thực tế ${okCount}: ${JSON.stringify(concResults.map((r) => r.status))}`);
        assert.equal(limitCount, 1, 'Đơn đồng thời thứ 6 phải bị chặn 429');
    });

    it('[FS-023.3 & 23.4] Kiểm chuẩn Modifiers (batBuoc, chonToiDa, soLuongMienPhi) và Idempotency-Key đồng thời + payload mismatch', async () => {
        // 1. Thiếu modifier bắt buộc (nhóm không có mặc định) -> 400 MODIFIER_REQUIRED
        const missMod = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_MOD}`, null, {
            danhSachMon: [{ maMon: MON_MOD, kichThuoc: 'M', soLuong: 1, modifiers: [] }],
        });
        assert.equal(missMod.status, 400);

        // 2. Chọn 3 options vượt chonToiDa = 2 -> 400
        const overMax = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_MOD}`, null, {
            danhSachMon: [
                {
                    maMon: MON_MOD,
                    kichThuoc: 'M',
                    soLuong: 1,
                    modifiers: [
                        { optionId: optCheapId, qty: 1 },
                        { optionId: optExpensiveId, qty: 1 },
                        { optionId: optThirdId, qty: 1 },
                    ],
                },
            ],
        });
        assert.equal(overMax.status, 400);

        // 3. Bắn 2 request đồng thời cùng Idempotency-Key với option 5k + 12k (soLuongMienPhi=1 miễn phí 5k -> giaModifiers=12k, tổng 62k)
        const sharedKey = `idem-qr-${RUN_TAG}-001`;
        const validPayload = {
            tenKhach: 'Idem Guest',
            danhSachMon: [
                {
                    maMon: MON_MOD,
                    kichThuoc: 'M',
                    soLuong: 1,
                    modifiers: [
                        { optionId: optCheapId, qty: 1 },
                        { optionId: optExpensiveId, qty: 1 },
                    ],
                },
            ],
        };
        const [r1, r2] = await Promise.all([
            api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_MOD}`, null, validPayload, { 'Idempotency-Key': sharedKey }),
            api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_MOD}`, null, validPayload, { 'Idempotency-Key': sharedKey }),
        ]);

        const statuses = [r1.status, r2.status].sort();
        assert.deepEqual(statuses, [200, 201], `2 request trùng Idempotency-Key phải trả [200, 201], thực tế ${JSON.stringify(statuses)}`);
        assert.equal(r1.json.order.maDonQr, r2.json.order.maDonQr, 'Cả 2 response phải trả cùng 1 maDonQr');
        assert.equal(r1.json.order.danhSachMon[0].giaModifiers, 12000, 'soLuongMienPhi=1 phải miễn phí lựa chọn rẻ nhất (5,000đ), chỉ tính 12,000đ');
        assert.equal(r1.json.order.tongTienTamTinh, 62000);

        await withTenantTx(pool, TENANT_PRO, async (client) => {
            const cntRes = await client.query(
                `SELECT COUNT(*) AS cnt FROM public.donqrchoduyet WHERE tenantid = $1 AND idempotencykey = $2`,
                [TENANT_PRO, sharedKey]
            );
            assert.equal(Number(cntRes.rows[0].cnt), 1, 'DB chỉ được chứa đúng 1 bản ghi cho Idempotency-Key này!');
        });

        // 4. Dùng lại cùng Idempotency-Key với payload khác -> 422 IDEMPOTENCY_KEY_REUSED
        const diffPayload = {
            tenKhach: 'Khách đổi giỏ',
            danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 2 }],
        };
        const mismatchRes = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_MOD}`, null, diffPayload, {
            'Idempotency-Key': sharedKey,
        });
        assert.equal(mismatchRes.status, 422);
        assert.equal(mismatchRes.json.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('[FS-023.5] Luồng VietQR Prepay (QRORDER): chặn approve khi AWAITING_PAYMENT -> Webhook xác thực STK & số tiền -> Approve tạo HoaDon đã trả đủ không đòi tiền lần 2', async () => {
        // 1. Đặt đơn trên bàn bắt buộc VietQR trước
        const createRes = await api(baseUrl, 'POST', `/api/public/qr-order/${SLUG_PRO}/${TOK_PREPAY}`, null, {
            tenKhach: 'Khách Prepay VietQR',
            danhSachMon: [{ maMon: MON_BASE, kichThuoc: 'M', soLuong: 2 }], // 2 * 45,000 = 90,000đ
        }, { 'Idempotency-Key': `prepay-qr-${RUN_TAG}` });
        assert.equal(createRes.status, 201, `Tạo đơn prepay lỗi: ${createRes.text}`);
        const { maDonQr, trangThai, batBuocThanhToanTruoc, tongTienTamTinh, noiDungCK } = createRes.json.order;
        assert.equal(trangThai, 'AWAITING_PAYMENT');
        assert.equal(batBuocThanhToanTruoc, true);
        assert.equal(tongTienTamTinh, 90000);
        assert.equal(noiDungCK, `QRORDER ${maDonQr}`);

        // 2. POS cố bấm /approve khi chưa có webhook & chưa xác nhận tay -> bị chặn 409 QR_PAYMENT_REQUIRED
        const blockedApprove = await api(baseUrl, 'POST', `/api/qr-orders/${maDonQr}/approve`, mgrToken, {
            allowNegativeStock: true,
        });
        assert.equal(blockedApprove.status, 409);
        assert.equal(blockedApprove.json.code, 'QR_PAYMENT_REQUIRED');

        // 3. Webhook SePay gửi nhầm STK -> ACCOUNT_MISMATCH, không mở khóa đơn
        const wrongAccWh = await api(
            baseUrl,
            'POST',
            `/api/webhooks/sepay/${SLUG_PRO}`,
            null,
            {
                id: `WRONG_${RUN_TAG}`,
                transferType: 'in',
                transferAmount: 90000,
                content: `Thanh toan ${noiDungCK}`,
                accountNumber: '000000000000',
            },
            { Authorization: `Apikey ${SEPAY_KEY_PRO}` }
        );
        assert.equal(wrongAccWh.status, 200);
        assert.equal(wrongAccWh.json.matched, false);
        assert.equal(wrongAccWh.json.trangThaiXuLy, 'ACCOUNT_MISMATCH');

        // 4. Webhook SePay chuẩn xác thực đúng STK & đủ 90,000đ -> đánh dấu DaThanhToanTruoc=TRUE & chuyển PENDING_APPROVAL
        const validWh = await api(
            baseUrl,
            'POST',
            `/api/webhooks/sepay/${SLUG_PRO}`,
            null,
            {
                id: `OK_${RUN_TAG}`,
                transferType: 'in',
                transferAmount: 90000,
                content: `CK ${noiDungCK} cam on`,
                accountNumber: BANK_ACC_PRO,
            },
            { Authorization: `Apikey ${SEPAY_KEY_PRO}` }
        );
        assert.equal(validWh.status, 200, `Webhook lỗi: ${validWh.text}`);
        assert.equal(validWh.json.matched, true);
        assert.equal(validWh.json.daThanhToanTruoc, true);
        assert.equal(validWh.json.trangThaiXuLy, 'MATCHED_PAID');
        assert.equal(validWh.json.trangThaiDonQr, 'PENDING_APPROVAL');

        // 5. Thu ngân bấm Duyệt đơn 1 chạm -> HoaDon tạo ra có Order_Payments + TrangThaiTT=1 + conLaiCanThu=0 (không đòi tiền lần 2!)
        const approveRes = await api(baseUrl, 'POST', `/api/qr-orders/${maDonQr}/approve`, mgrToken, {
            allowNegativeStock: true,
        });
        assert.equal(approveRes.status, 200, `Duyệt đơn prepay đã trả lỗi: ${approveRes.text}`);
        const maHoaDon = approveRes.json.maHoaDon;
        assert.ok(maHoaDon);
        assert.equal(approveRes.json.daThanhToanTruoc, true);
        assert.equal(approveRes.json.hoaDon.trangThaiTT, 1, 'HoaDon sau duyệt đơn QR đã prepay phải TrangThaiTT = 1');
        assert.equal(approveRes.json.hoaDon.conLaiCanThu, 0, 'Không được đòi tiền khách lần 2 (conLaiCanThu = 0)');

        const invDetail = await api(baseUrl, 'GET', `/api/hoadon/${maHoaDon}`, mgrToken);
        assert.equal(invDetail.status, 200);
        assert.equal(invDetail.json.hoaDon.trangThaiTT, 1);
        assert.equal(invDetail.json.hoaDon.conLaiCanThu, 0);
        assert.equal(invDetail.json.hoaDon.daThanhToan, 90000);
        assert.equal(invDetail.json.hoaDon.danhSachThanhToan.length, 1);
        assert.equal(invDetail.json.hoaDon.danhSachThanhToan[0].nguonXacNhan, 'WEBHOOK_VERIFIED');
    });
});
