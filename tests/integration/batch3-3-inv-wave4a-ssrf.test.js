'use strict';

/**
 * Batch 3.3 — Real Execution Integration Test Suite (app_runtime NOBYPASSRLS + Redis + PG 16 + HTTP/Socket)
 *
 * Bao phủ đầy đủ 10 mã lỗi:
 *   - FS-070 (A3-001): Chặn rò rỉ tồn kho & giá vốn ở /kho/canhbao, /lo-tonkho, /ban-thanh-pham cho Barista/Thu ngân + khóa branchId
 *   - FS-071 (A3-004): Chặn kích nổ WAC tại san-xuat-me, refMaGiaoDich + post-commit alert + computePointInTimeValuation khi tonsau IS NULL
 *   - FS-072 (A3-005): /api/kds/expiring-batches khớp ${tenantId}_MAIN + lo-tonkho/:id/dispose hủy 1 phần không đóng sạch lô
 *   - FS-073 (A3-006): Auto-PO tính tiêu thụ & tồn theo từng chi nhánh; GRN chặn nhận vượt remain / giá âm
 *   - FS-074 (A3-008): Khóa sổ kho approve & snapshot, bất biến tontruoc+soluong=tonsau, GET avt-by-shift read-only, ALLOW_NEGATIVE_STOCK & /congthuc > 0
 *   - FS-077 (A3-018): Bida sessions khóa giá 0đ & startedAt/endedAt, tính đúng giờ cao điểm qua các đoạn PAUSED, ghi dòng hóa đơn
 *   - FS-078 (A3-019): Price Books theo Size + atTime NaN + nối mạch vào POST /api/order; siết quyền & read-only GET vietqr-attempts
 *   - FS-079 (A3-021): Cloud Print Relay HMAC printToken chống giả mạo/replay, cô lập chặt theo branchId & Redis state
 *   - FS-080 (A3-022): Tường lửa SSRF fraudAlertService chặn ::ffff:127.0.0.1, decimal/hex, DNS Rebinding & HTTP 302 Redirect
 *   - FS-081 (A3-023): VietQR Webhook bắt buộc STK, bỏ ±1.000đ nâng PROVISIONAL, RLS fallback an toàn & không chốt khi chưa mở ca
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
const REDIS_URL = String(process.env.TEST_REDIS_URL || process.env.REDIS_URL || 'redis://127.0.0.1:6380').trim();

if (!RUNTIME_DB_URL) throw new Error('[Batch3.3] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch3.3] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.REDIS_URL = REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch3_3_suite_0001';
}

const Redis = require('ioredis');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const redisCluster = require('../../modules/redisCluster');
const { computePointInTimeValuation } = require('../../modules/inventoryCogsPhase4Engine');
const { calculateBidaSessionFee } = require('../../modules/priceBookAndZnsService');
const {
    kiemTraUrlWebhookAnToan,
    resolveAndValidateWebhookTarget,
    executePinnedWebhookHttpRequest,
    sendCustomWebhook,
} = require('../../modules/fraudAlertService');

const { server, io, pool, runStartupBootstrap, xuLyBienDongSoDuVietQR } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B33_${RUN_TAG}`;
const BRANCH_MAIN = `${TENANT_ID}_MAIN`;
const BRANCH_A1 = `${TENANT_ID}_CN01`;
const BRANCH_A2 = `${TENANT_ID}_CN02`;
const BRANCH_NOCASH = `${TENANT_ID}_NOCASH`;
const SLUG = `slug-b33-${RUN_TAG.toLowerCase()}`;
const PASS_COMMON = 'StaffPass@B33!';
const BANK_ACC_NO = `998877${RUN_TAG.replace(/[^0-9]/g, '').slice(-4) || '1234'}`;

async function api(baseUrl, method, urlPath, token, body = undefined, extraHeaders = {}) {
    const headers = { 'Content-Type': 'application/json', ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        json = null;
    }
    return { status: res.status, text, json };
}

function todayVN() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
}

describe('Batch 3.3 — Inventory, FEFO, Auto-PO, Bida, Wave 4A, Print Relay, SSRF & VietQR', () => {
    let migPool;
    let redisProbe;
    let baseUrl;

    const mgrUser = `mgr_${RUN_TAG.toLowerCase()}`;
    const brsA1User = `br1_${RUN_TAG.toLowerCase()}`;
    const cshA1User = `cs1_${RUN_TAG.toLowerCase()}`;
    const cshA2User = `cs2_${RUN_TAG.toLowerCase()}`;
    const waiA1User = `wa1_${RUN_TAG.toLowerCase()}`;

    const mgrId = `MGR_${RUN_TAG}`;
    const brsA1Id = `BR1_${RUN_TAG}`;
    const cshA1Id = `CS1_${RUN_TAG}`;
    const cshA2Id = `CS2_${RUN_TAG}`;
    const waiA1Id = `WA1_${RUN_TAG}`;

    const nlMain = `NLM_${RUN_TAG}`;
    const nlBtpRaw = `NLBR_${RUN_TAG}`;
    const nlBtpOut = `NLBO_${RUN_TAG}`;
    const nlLow = `NLLO_${RUN_TAG}`;
    const spLatte = `SPLAT_${RUN_TAG}`;
    const banA1 = `BAN_A1_${RUN_TAG}`;
    const banBida = `BAN_BD_${RUN_TAG}`;
    const banNoCash = `BAN_NC_${RUN_TAG}`;
    const nccId = `NCC_${RUN_TAG}`;

    let mgrToken;
    let brsA1Token;
    let cshA1Token;
    let cshA2Token;
    let waiA1Token;

    let caA1;
    let caA2;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        redisProbe = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
        await redisProbe.connect();
        assert.equal(await redisProbe.ping(), 'PONG');

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        migPool = createMigrationPool();

        const pwHash = await hashPassword(PASS_COMMON);
        const flags = JSON.stringify({
            qr_order: true,
            inventory_bom: true,
            einvoice: true,
            vietqr_webhook: true,
            aggregator_hub: true,
            horizontal_fnb: true,
            audit_logs: true,
            crm_tiers: true,
        });
        const bankCfg = JSON.stringify({
            bankBin: '970422',
            bankId: 'MB',
            soTaiKhoan: BANK_ACC_NO,
            accountNo: BANK_ACC_NO,
            tenChuTK: 'QUAN B33 TEST',
        });

        await migPool.query(
            `INSERT INTO public.tenants
                (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags, thongtinnganhang)
             VALUES
                ($1, $2, 'Quán B33 Test', $3, 'PRO', 'ACTIVE', now() + interval '30 days', $4::jsonb, $5::jsonb)
             ON CONFLICT (tenantid) DO UPDATE
                SET featureflags = EXCLUDED.featureflags,
                    thongtinnganhang = EXCLUDED.thongtinnganhang`,
            [TENANT_ID, `B33${RUN_TAG.slice(0, 4)}`, SLUG, flags, bankCfg]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai)
             VALUES
                ($1, $5, 'MAIN', 'Chi nhánh Chính', 'DEFAULT', TRUE, 'ACTIVE'),
                ($2, $5, 'CN01', 'Chi nhánh 1', 'DEFAULT', FALSE, 'ACTIVE'),
                ($3, $5, 'CN02', 'Chi nhánh 2', 'DEFAULT', FALSE, 'ACTIVE'),
                ($4, $5, 'NOCASH', 'Chi nhánh Chưa Mở Ca', 'DEFAULT', FALSE, 'ACTIVE')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_MAIN, BRANCH_A1, BRANCH_A2, BRANCH_NOCASH, TENANT_ID]
        );

        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, pinhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'QL B33', $2, $3, NULL, 1, TRUE, $4, $5),
                    ($6, 'Barista CN1', $7, $3, NULL, 2, TRUE, $4, $8),
                    ($9, 'Thu Ngân CN1', $10, $3, NULL, 4, TRUE, $4, $8),
                    ($11, 'Thu Ngân CN2', $12, $3, NULL, 4, TRUE, $4, $13),
                    ($14, 'Phục vụ CN1', $15, $3, NULL, 3, TRUE, $4, $8)`,
                [
                    mgrId, mgrUser, pwHash, TENANT_ID, BRANCH_MAIN,
                    brsA1Id, brsA1User, BRANCH_A1,
                    cshA1Id, cshA1User,
                    cshA2Id, cshA2User, BRANCH_A2,
                    waiA1Id, waiA1User,
                ]
            );

            await client.query(
                `INSERT INTO public.ban
                    (maban, tenban, khuvuc, succhua, trangthai, daxoa, tenantid, branchid,
                     bida_hourly_rate, bida_peak_hourly_rate, bida_peak_start_hour, bida_peak_end_hour, bida_billing_block_minutes)
                 VALUES
                    ($1, 'Bàn A1-1', 'T1', 4, 1, FALSE, $4, $5, NULL, NULL, 18, 23, 15),
                    ($2, 'Bàn Bida 01', 'BIDA', 4, 1, FALSE, $4, $5, 80000, 120000, 18, 23, 15),
                    ($3, 'Bàn NoCash', 'T1', 4, 1, FALSE, $4, $6, NULL, NULL, 18, 23, 15)`,
                [banA1, banBida, banNoCash, TENANT_ID, BRANCH_A1, BRANCH_NOCASH]
            );

            await client.query(
                `INSERT INTO public.nhacungcap (mancc, tenncc, ngaygiaomacdinh, tenantid)
                 VALUES ($1, 'NCC B33', 2, $2) ON CONFLICT DO NOTHING`,
                [nccId, TENANT_ID]
            );

            // NguyenLieu: nlLow ở nl.SoLuongTon = 9999 (để test Auto-PO CN2 không fallback vào kho tổng!)
            await client.query(
                `INSERT INTO public.nguyenlieu
                    (manl, tennl, donvitinh, soluongton, hanmuccanhbao, giavondonvi, daxoa, tenantid, labanthanhpham, sanluongmemacdinh, hansudunggio, manccmacdinh)
                 VALUES
                    ($1, 'Sữa B33', 'ml', 1000, 200, 200, FALSE, $5, FALSE, 1000, 72, $6),
                    ($2, 'Bột trà B33', 'g', 5000, 100, 100, FALSE, $5, FALSE, 1000, NULL, $6),
                    ($3, 'Cốt trà BTP B33', 'ml', 200, 100, 1000, FALSE, $5, TRUE, 1000, 2, $6),
                    ($4, 'Hạt Cafe B33', 'g', 9999, 100, 500, FALSE, $5, FALSE, 1000, NULL, $6)`,
                [nlMain, nlBtpRaw, nlBtpOut, nlLow, TENANT_ID, nccId]
            );

            await client.query(
                `INSERT INTO public.banthanhpham_congthuc (tenantid, manlthanhpham, manlthanhphan, khoiluongtieuhao)
                 VALUES ($1, $2, $3, 100)`,
                [TENANT_ID, nlBtpOut, nlBtpRaw]
            );

            const stockSeeds = [
                [BRANCH_MAIN, nlMain, 100, 200, 300],
                [BRANCH_MAIN, nlLow, 5000, 100, 500],
                [BRANCH_A1, nlMain, 50, 200, 300],
                [BRANCH_A1, nlBtpRaw, 5000, 100, 100],
                [BRANCH_A1, nlBtpOut, 0, 100, 1000],
                [BRANCH_A1, nlLow, 500, 100, 500],
                // BRANCH_A2 cố tình KHÔNG có row tonkhochinhanh cho nlLow để kiểm Auto-PO không fallback nl.soluongton=9999
                [BRANCH_A2, nlMain, 300, 200, 300],
            ];
            for (const [bId, maNL, qty, minQty, wac] of stockSeeds) {
                await client.query(
                    `INSERT INTO public.tonkhochinhanh (tenantid, branchid, manl, soluongton, hanmuccanhbao, giavondonvi, capnhatluc)
                     VALUES ($1, $2, $3, $4, $5, $6, now())
                     ON CONFLICT (branchid, manl) DO UPDATE SET soluongton = EXCLUDED.soluongton, hanmuccanhbao = EXCLUDED.hanmuccanhbao`,
                    [TENANT_ID, bId, maNL, qty, minQty, wac]
                );
            }

            // Seed Lô FEFO tại BRANCH_MAIN hết hạn sau 10 phút
            await client.query(
                `INSERT INTO public.lo_tonkho (tenantid, branchid, manl, malo, nguonlo, soluongbandau, soluongconlai, giavonlo, thoigianhethan, trangthai)
                 VALUES
                    ($1, $2, $3, 'LOT_MAIN_EXP_01', 'SUBRECIPE', 100, 100, 200, now() + interval '10 minutes', 'ACTIVE'),
                    ($1, $4, $3, 'LOT_A1_PART_01', 'PURCHASE', 100, 100, 200, now() + interval '2 days', 'ACTIVE')`,
                [TENANT_ID, BRANCH_MAIN, nlMain, BRANCH_A1]
            );

            // Seed SanPham + Size M/L + CongThuc cho Price Books integration
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid, tax_category_code)
                 VALUES ($1, 'Latte B33', 'Cà phê', TRUE, FALSE, $2, 'VAT_8_FB')`,
                [spLatte, TENANT_ID]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 45000), ($1, 'L', 55000)`,
                [spLatte]
            );
            await client.query(
                `INSERT INTO public.congthuc (mamon, kichthuoc, manl, khoiluongtieuhao)
                 VALUES ($1, 'M', $2, 10), ($1, 'L', $2, 15)`,
                [spLatte, nlLow]
            );
        });

        const login = async (tenDangNhap) => {
            const r = await api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap, matKhau: PASS_COMMON });
            assert.equal(r.status, 200, r.text);
            return r.json.token;
        };
        mgrToken = await login(mgrUser);
        brsA1Token = await login(brsA1User);
        cshA1Token = await login(cshA1User);
        cshA2Token = await login(cshA2User);
        waiA1Token = await login(waiA1User);

        // Mở ca tại CN01 & CN02 (KHÔNG mở ca tại BRANCH_MAIN / BRANCH_NOCASH)
        const o1 = await api(baseUrl, 'POST', '/api/ca/mo', cshA1Token, { tienMatDauCa: 0, branchId: BRANCH_A1 });
        assert.equal(o1.status, 201, o1.text);
        caA1 = o1.json.ca.maCaThuNgan;

        const o2 = await api(baseUrl, 'POST', '/api/ca/mo', cshA2Token, { tienMatDauCa: 0, branchId: BRANCH_A2 });
        assert.equal(o2.status, 201, o2.text);
        caA2 = o2.json.ca.maCaThuNgan;
    });

    after(async () => {
        try {
            if (migPool) {
                await migPool.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [TENANT_ID]).catch(() => {});
                await migPool.end();
            }
        } catch {
            // ignore
        }
        try {
            if (redisProbe) redisProbe.disconnect();
        } catch {
            // ignore
        }
        await new Promise((resolve) => io.close(() => resolve()));
        await new Promise((resolve) => server.close(() => resolve()));
        if (typeof serverMod.pool?.closeAllPools === 'function') {
            await serverMod.pool.closeAllPools().catch(() => {});
        }
        if (typeof redisCluster.closeRedisClients === 'function') {
            await redisCluster.closeRedisClients().catch(() => {});
        }
    });

    it('[FS-070 / A3-001] Ẩn số tồn & giá vốn hệ thống cho Barista/Thu ngân ở /kho/canhbao, /lo-tonkho, /ban-thanh-pham & khóa chéo chi nhánh', async () => {
        // Barista & Thu ngân đọc cảnh báo CN01 -> 200 nhưng ẩn hoàn toàn soLuongTon & hanMucCanhBao
        const cbBrs = await api(baseUrl, 'GET', '/api/kho/canhbao', brsA1Token);
        assert.equal(cbBrs.status, 200, cbBrs.text);
        assert.ok(cbBrs.json.length >= 1);
        assert.equal(cbBrs.json[0].soLuongTon, null);
        assert.equal(cbBrs.json[0].hanMucCanhBao, null);

        const cbCsh = await api(baseUrl, 'GET', '/api/kho/canhbao', cshA1Token);
        assert.equal(cbCsh.status, 200, cbCsh.text);
        assert.equal(cbCsh.json[0].soLuongTon, null);

        // Chéo chi nhánh CN02 -> 403
        const cbIdor = await api(baseUrl, 'GET', `/api/kho/canhbao?branchId=${BRANCH_A2}`, brsA1Token);
        assert.equal(cbIdor.status, 403, cbIdor.text);

        // /api/kho/lo-tonkho cho Barista -> ẩn soLuongConLai, soLuongBanDau, giaVonLo
        const loBrs = await api(baseUrl, 'GET', '/api/kho/lo-tonkho', brsA1Token);
        assert.equal(loBrs.status, 200, loBrs.text);
        assert.ok(loBrs.json.lots.length >= 1);
        assert.equal(loBrs.json.lots[0].soLuongConLai, null);
        assert.equal(loBrs.json.lots[0].giaVonLo, null);

        // /api/kho/ban-thanh-pham cho Barista -> ẩn tồn và giá vốn
        const btpBrs = await api(baseUrl, 'GET', '/api/kho/ban-thanh-pham', brsA1Token);
        assert.equal(btpBrs.status, 200, btpBrs.text);
        const btpRow = btpBrs.json.find((x) => x.maNL === nlBtpOut);
        assert.ok(btpRow);
        assert.equal(btpRow.soLuongTon, null);
        assert.equal(btpRow.giaVonDonViHienTai, null);
        assert.equal(btpRow.dinhMuc[0].giaVonDonVi, null);

        // Quản lý gọi /kho/canhbao & /lo-tonkho nhận đủ số tồn thật
        const cbMgr = await api(baseUrl, 'GET', `/api/kho/canhbao?branchId=${BRANCH_A1}`, mgrToken);
        assert.equal(cbMgr.status, 200, cbMgr.text);
        assert.equal(Number(cbMgr.json.find((x) => x.manl === nlMain).soluongton), 50);
    });

    it('[FS-071 / A3-004] Chặn kích nổ WAC ở san-xuat-me, ghi refMaGiaoDich & sửa computePointInTimeValuation khi tonsau IS NULL', async () => {
        // 1. Gọi nấu mẻ với sanLuongThucTe = 0.001 (0.0001% lý thuyết) -> bị chặn 400 YIELD_ABNORMAL_BLOCKED
        const badPrep = await api(baseUrl, 'POST', '/api/kho/san-xuat-me', brsA1Token, {
            maNLThanhPham: nlBtpOut,
            soMe: 1,
            sanLuongThucTe: 0.001,
            branchId: BRANCH_A1,
        });
        assert.equal(badPrep.status, 400, badPrep.text);
        assert.equal(badPrep.json.code, 'YIELD_ABNORMAL_BLOCKED');

        // 2. Đặt tp âm nhẹ (-100) tại CN01 rồi nấu 1 mẻ hợp lệ -> kiểm refMaGiaoDich IS NOT NULL trong cogs_adjustment_journal
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `UPDATE public.tonkhochinhanh SET soluongton = -100, giavondonvi = 500
                  WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_A1, nlBtpOut]
            );
        });
        const okPrep = await api(baseUrl, 'POST', '/api/kho/san-xuat-me', brsA1Token, {
            maNLThanhPham: nlBtpOut,
            soMe: 1,
            sanLuongThucTe: 1000,
            branchId: BRANCH_A1,
        });
        assert.equal(okPrep.status, 201, okPrep.text);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            const adj = await client.query(
                `SELECT ref_ma_giao_dich FROM public.cogs_adjustment_journal
                  WHERE tenant_id = $1 AND branch_id = $2 AND ma_nl = $3
                  ORDER BY id DESC LIMIT 1`,
                [TENANT_ID, BRANCH_A1, nlBtpOut]
            );
            assert.equal(adj.rows.length, 1);
            assert.ok(adj.rows[0].ref_ma_giao_dich, 'ref_ma_giao_dich không được null!');
        });

        // 3. computePointInTimeValuation khi dòng mới nhất có tonsau IS NULL -> không rớt tồn kho về 0đ!
        const valRes = await withTenantTx(pool, TENANT_ID, async (client) => {
            const p1 = await client.query(
                `INSERT INTO public.phieugiaodichkho (manv, loaigd, ghichu, tenantid, branchid, ngaychungtu, trangthaiduyet, thoigiantao)
                 VALUES ($1, 1, 'Nhập test PIT', $2, $3, $4::date, 'POSTED', now() - interval '10 seconds') RETURNING magiaodich`,
                [mgrId, TENANT_ID, BRANCH_A2, todayVN()]
            );
            await client.query(
                `INSERT INTO public.chitietgiaodichkho (magiaodich, manl, soluong, dongianhap, tontruoc, tonsau, giavontruoc, giavonsau)
                 VALUES ($1, $2, 150, 200, 0, 150, 200, 200)`,
                [p1.rows[0].magiaodich, nlMain]
            );
            const p2 = await client.query(
                `INSERT INTO public.phieugiaodichkho (manv, loaigd, ghichu, tenantid, branchid, ngaychungtu, trangthaiduyet, thoigiantao)
                 VALUES ($1, 6, 'Xuất legacy NULL tonsau', $2, $3, $4::date, 'POSTED', now()) RETURNING magiaodich`,
                [mgrId, TENANT_ID, BRANCH_A2, todayVN()]
            );
            await client.query(
                `INSERT INTO public.chitietgiaodichkho (magiaodich, manl, soluong, dongianhap, tontruoc, tonsau, giavontruoc, giavonsau)
                 VALUES ($1, $2, 30, 200, NULL, NULL, 200, 200)`,
                [p2.rows[0].magiaodich, nlMain]
            );
            return computePointInTimeValuation(client, {
                tenantId: TENANT_ID,
                branchId: BRANCH_A2,
                asOfDate: todayVN(),
            });
        });
        const itemPit = valRes.items.find((x) => x.maNL === nlMain);
        assert.ok(itemPit);
        assert.equal(itemPit.soLuongTon, 120, 'Tồn kho PIT phải bằng 150 - 30 = 120 thay vì 0đ!');
        assert.equal(itemPit.giaTriTon, 24000);
    });

    it('[FS-072 / A3-005] /api/kds/expiring-batches khớp ${tenantId}_MAIN & /lo-tonkho/:id/dispose hủy 1 phần đúng tồn', async () => {
        // 1. Gọi /api/kds/expiring-batches cho chi nhánh chính (tài khoản Quản lý gắn BRANCH_MAIN)
        const expMain = await api(baseUrl, 'GET', '/api/kds/expiring-batches?withinMinutes=30', mgrToken);
        assert.equal(expMain.status, 200, expMain.text);
        assert.equal(expMain.json.branchId, BRANCH_MAIN);
        assert.ok(expMain.json.batches.some((b) => b.maLo === 'LOT_MAIN_EXP_01'), 'Phải thấy lô sắp hết hạn ở _MAIN!');

        // 2. Lấy lot LOT_A1_PART_01 ở CN01 (100g) -> hủy vượt 150g bị chặn 400 -> hủy 25g còn lại 75g & ACTIVE
        const lotId = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(
                `SELECT id FROM public.lo_tonkho WHERE tenantid = $1 AND branchid = $2 AND malo = 'LOT_A1_PART_01'`,
                [TENANT_ID, BRANCH_A1]
            );
            return Number(r.rows[0].id);
        });

        const overDisp = await api(baseUrl, 'POST', `/api/kho/lo-tonkho/${lotId}/dispose`, brsA1Token, { soLuongHuy: 150 });
        assert.equal(overDisp.status, 400, overDisp.text);
        assert.equal(overDisp.json.code, 'DISPOSE_QTY_EXCEEDS_LOT');

        const partDisp = await api(baseUrl, 'POST', `/api/kho/lo-tonkho/${lotId}/dispose`, brsA1Token, {
            soLuongHuy: 25,
            ghiChu: 'Hủy 1 phần lô hỏng bề mặt',
        });
        assert.equal(partDisp.status, 200, partDisp.text);
        assert.equal(partDisp.json.nextLotRemaining, 75);
        assert.equal(partDisp.json.trangThaiLoSauHuy, 'ACTIVE');
    });

    it('[FS-073 / A3-006] Auto-PO lọc tiêu thụ & tồn đúng từng chi nhánh; GRN chặn nhận vượt remain & giá âm', async () => {
        // Tạo tiêu thụ lớn (loaigd = 6, 3000g/ngày * 60 => avg 50/ngày) ở CN01 cho nlLow, CN02 = 0
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const p = await client.query(
                `INSERT INTO public.phieugiaodichkho (manv, loaigd, ghichu, tenantid, branchid, ngaychungtu, trangthaiduyet)
                 VALUES ($1, 6, 'Tiêu thụ CN01', $2, $3, $4::date, 'POSTED') RETURNING magiaodich`,
                [mgrId, TENANT_ID, BRANCH_A1, todayVN()]
            );
            await client.query(
                `INSERT INTO public.chitietgiaodichkho (magiaodich, manl, soluong, dongianhap)
                 VALUES ($1, $2, 6000, 500)`,
                [p.rows[0].magiaodich, nlLow]
            );
        });

        // Chạy Auto-PO cho CN02 (chưa có tonkhochinhanh cho nlLow; nl.SoLuongTon tổng = 9999)
        const poGen = await api(baseUrl, 'POST', '/api/kho/po/auto-generate', mgrToken, {
            branchId: BRANCH_A2,
            daysCover: 5,
        });
        assert.equal(poGen.status, 201, poGen.text);
        const order = poGen.json.orders[0];
        assert.ok(order);
        const nlLowItem = order.items.find((x) => x.maNL === nlLow);
        // Nếu fallback nl.soluongton = 9999 hoặc lấy tiêu thụ 6000 của CN01 -> số lượng đặt sẽ nhảy lên 700 hoặc bỏ qua.
        // Vì CN02 tồn = 0, avg_daily_usage(CN02) = 0, hanMuc = 100 => targetStock = 200 => đặt đúng 200 (chỉ riêng cho CN02)!
        assert.ok(nlLowItem, 'CN02 không được fallback vào kho tổng 9999 của nl.soluongton!');
        assert.equal(nlLowItem.soLuongDat, 200);

        // Chặn GRN nhận vượt remain (200) và giá âm
        const overGrn = await api(baseUrl, 'POST', `/api/kho/po/${order.maPO}/receive`, mgrToken, {
            receivedItems: [{ maNL: nlLow, soLuongNhan: 250, donGiaThucTe: 500 }],
        });
        assert.equal(overGrn.status, 409, overGrn.text);
        assert.equal(overGrn.json.code, 'PO_OVER_RECEIVE_NOT_ALLOWED');

        const negGrn = await api(baseUrl, 'POST', `/api/kho/po/${order.maPO}/receive`, mgrToken, {
            receivedItems: [{ maNL: nlLow, soLuongNhan: 100, donGiaThucTe: -10 }],
        });
        assert.equal(negGrn.status, 400, negGrn.text);
        assert.equal(negGrn.json.code, 'INVALID_RECEIVE_PRICE');
    });

    it('[FS-074 / A3-008] Khóa sổ approve/snapshot, sửa snapshot ca đã đóng, GET avt-by-shift read-only & /congthuc > 0', async () => {
        // 1. /api/congthuc chặn định lượng <= 0
        const badRecipe = await api(baseUrl, 'POST', '/api/congthuc', mgrToken, {
            maMon: spLatte,
            kichThuoc: 'M',
            dinhMuc: [{ maNL: nlLow, khoiLuongTieuHao: -5 }],
        });
        assert.equal(badRecipe.status, 400, badRecipe.text);
        assert.equal(badRecipe.json.code, 'INVALID_RECIPE_QTY');

        // 2. Tạo phiếu kiểm kê PENDING_APPROVAL ở CN02 & đóng caA2 để test khóa sửa ca đã đóng
        let maGDPend;
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const p = await client.query(
                `INSERT INTO public.phieugiaodichkho (manv, loaigd, ghichu, tenantid, branchid, macathungan, ngaychungtu, trangthaiduyet)
                 VALUES ($1, 3, 'Kiểm kê chờ duyệt', $2, $3, $4, $5::date, 'PENDING_APPROVAL') RETURNING magiaodich`,
                [mgrId, TENANT_ID, BRANCH_A2, caA2, todayVN()]
            );
            maGDPend = p.rows[0].magiaodich;
            // Tồn tại CN02 của nlMain hiện có 300; giả sử đếm thực tế = 250 (doLech = -50)
            await client.query(
                `INSERT INTO public.chitietgiaodichkho (magiaodich, manl, soluong, dongianhap, tontruoc, tonsau)
                 VALUES ($1, $2, -50, 200, 300, 250)`,
                [maGDPend, nlMain]
            );
            // Đánh dấu caA2 đã đóng
            await client.query(`UPDATE public.cathungan SET trangthaica = 0, thoigiandongca = now() WHERE macathungan = $1`, [caA2]);
        });

        // Sửa snapshot của ca đã đóng -> 409 SHIFT_ALREADY_CLOSED
        const closedSnap = await api(baseUrl, 'POST', '/api/kho/avt-by-shift/snapshot', mgrToken, {
            branchId: BRANCH_A2,
            maCaThuNgan: caA2,
            loaiMoc: 'CLOSING',
            items: [{ maNL: nlMain, soLuong: 100 }],
        });
        assert.equal(closedSnap.status, 409, closedSnap.text);
        assert.equal(closedSnap.json.code, 'SHIFT_ALREADY_CLOSED');

        // Khóa sổ kho ngày hôm nay cho CN02 -> approve phải bị chặn!
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.khoaso_kho (tenantid, branchid, ngaykhoasoden, nguoidongso)
                 VALUES ($1, $2, $3::date, $4)
                 ON CONFLICT (tenantid, branchid, ngaykhoasoden) DO NOTHING`,
                [TENANT_ID, BRANCH_A2, todayVN(), mgrId]
            );
        });
        const lockedApp = await api(baseUrl, 'POST', `/api/kho/kiem-ke/${maGDPend}/approve`, mgrToken, { approve: true });
        assert.equal(lockedApp.status, 403, lockedApp.text);
        assert.equal(lockedApp.json.code, 'INVENTORY_PERIOD_LOCKED');

        // Mở khóa sổ kho về hôm qua rồi duyệt -> kiểm tra bất biến tontruoc + soluong === tonsau
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `DELETE FROM public.khoaso_kho WHERE tenantid = $1 AND branchid = $2`,
                [TENANT_ID, BRANCH_A2]
            );
        });
        const okApp = await api(baseUrl, 'POST', `/api/kho/kiem-ke/${maGDPend}/approve`, mgrToken, { approve: true });
        assert.equal(okApp.status, 200, okApp.text);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            const ct = await client.query(
                `SELECT tontruoc, soluong, tonsau FROM public.chitietgiaodichkho WHERE magiaodich = $1 AND manl = $2`,
                [maGDPend, nlMain]
            );
            const r = ct.rows[0];
            assert.equal(Number(r.tontruoc) + Number(r.soluong), Number(r.tonsau), 'tontruoc + soluong phải bằng tonsau');
        });

        // GET /api/kho/avt-by-shift hoàn toàn read-only -> không tăng SHIFT_AVT_VARIANCE_ALERT trong Audit_Logs
        const beforeAud = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(`SELECT COUNT(*)::int AS c FROM public.audit_logs WHERE tenantid = $1 AND hanhdong = 'SHIFT_AVT_VARIANCE_ALERT'`, [TENANT_ID]);
            return r.rows[0].c;
        });
        const avtGet = await api(baseUrl, 'GET', `/api/kho/avt-by-shift?maCaThuNgan=${caA2}&branchId=${BRANCH_A2}`, mgrToken);
        assert.equal(avtGet.status, 200, avtGet.text);
        const afterAud = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(`SELECT COUNT(*)::int AS c FROM public.audit_logs WHERE tenantid = $1 AND hanhdong = 'SHIFT_AVT_VARIANCE_ALERT'`, [TENANT_ID]);
            return r.rows[0].c;
        });
        assert.equal(afterAud, beforeAud);

        // Kiểm tra ALLOW_NEGATIVE_STOCK = false -> xuất hủy vượt tồn bị chặn 409 INSUFFICIENT_STOCK
        const negWastage = await api(baseUrl, 'POST', '/api/kho/kiemke', mgrToken, {
            loaiGD: 2,
            branchId: BRANCH_A2,
            allowNegativeStock: false,
            danhSachNguyenLieu: [{ maNL: nlMain, soLuong: 99999 }],
        });
        assert.equal(negWastage.status, 409, negWastage.text);
        assert.equal(negWastage.json.code, 'INSUFFICIENT_STOCK');
    });

    it('[FS-077 / A3-018] Bida sessions khóa giá 0đ & startedAt/endedAt, tính đúng giờ cao điểm khi PAUSED & ghi vào HoaDon', async () => {
        // 1. Phục vụ cố tình truyền hourlyRate = 0 -> 400; truyền startedAt -> 403
        const zeroRate = await api(baseUrl, 'POST', '/api/bida/sessions/start', waiA1Token, {
            maBan: banBida,
            hourlyRate: 0,
        });
        assert.equal(zeroRate.status, 400, zeroRate.text);
        assert.equal(zeroRate.json.code, 'INVALID_RATE');

        const customStart = await api(baseUrl, 'POST', '/api/bida/sessions/start', waiA1Token, {
            maBan: banBida,
            startedAt: '2026-12-01T10:00:00Z',
        });
        assert.equal(customStart.status, 403, customStart.text);
        assert.equal(customStart.json.code, 'FORBIDDEN_CUSTOM_TIME');

        // 2. Tạo 1 hóa đơn mở trên bàn Bida -> bắt đầu phiên (tự lấy giá 80k/h & peak 120k/h từ public.ban) -> Phục vụ cố gắng close với endedAt giả bị 403 -> Quản lý đóng ghi dòng tiền vào HoaDon
        const hdOrd = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            maBan: banBida,
            loaiDonHang: 'TAI_QUAN',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(hdOrd.status, 201, hdOrd.text);
        const maHoaDonBida = hdOrd.json.maHoaDon;

        const stRes = await api(baseUrl, 'POST', '/api/bida/sessions/start', waiA1Token, {
            maBan: banBida,
            maHoaDon: maHoaDonBida,
        });
        assert.equal(stRes.status, 201, stRes.text);
        assert.equal(Number(stRes.json.session.hourly_rate), 80000);
        const sid = stRes.json.session.id;

        const fakeEnd = await api(baseUrl, 'POST', `/api/bida/sessions/${sid}/close`, waiA1Token, {
            endedAt: new Date(Date.now() - 60000).toISOString(),
        });
        assert.equal(fakeEnd.status, 403, fakeEnd.text);

        // Tính kiểm chứng pure segment calculation qua giờ PAUSED:
        // Chơi 16:00 -> 16:30 VN (30p giờ thường 80k/h = 40,000đ), PAUSE 16:30 -> 18:30 (2h), chơi 18:30 -> 19:00 VN (30p giờ cao điểm 120k/h = 60,000đ) => 100,000đ!
        const billingCheck = calculateBidaSessionFee({
            startedAt: '2026-12-02T09:00:00.000Z', // 16:00 VN
            endedAt: '2026-12-02T12:00:00.000Z',   // 19:00 VN
            activeSegments: [
                { start: '2026-12-02T09:00:00.000Z', end: '2026-12-02T09:30:00.000Z' },
                { start: '2026-12-02T11:30:00.000Z', end: '2026-12-02T12:00:00.000Z' },
            ],
            hourlyRate: 80000,
            peakHourlyRate: 120000,
            peakStartHour: 18,
            peakEndHour: 23,
            billingBlockMinutes: 15,
        });
        assert.equal(billingCheck.normalMinutes, 30);
        assert.equal(billingCheck.peakMinutes, 30);
        assert.equal(billingCheck.totalAmount, 100000);

        // Pause -> Resume -> Close bởi Quản lý (mở thêm 1 chút thời gian để > 0s)
        const pRes = await api(baseUrl, 'POST', `/api/bida/sessions/${sid}/pause`, waiA1Token, {});
        assert.equal(pRes.status, 200, pRes.text);
        const rRes = await api(baseUrl, 'POST', `/api/bida/sessions/${sid}/resume`, waiA1Token, {});
        assert.equal(rRes.status, 200, rRes.text);
        const cRes = await api(baseUrl, 'POST', `/api/bida/sessions/${sid}/close`, mgrToken, {
            endedAt: new Date(Date.now() + 20 * 60000).toISOString(),
        });
        assert.equal(cRes.status, 200, cRes.text);
        assert.ok(cRes.json.billing.totalAmount > 0);
        assert.equal(cRes.json.linkedInvoiceId, maHoaDonBida);

        // Xác nhận HoaDon đã có dòng SVC_TIME_BILLING
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const line = await client.query(
                `SELECT dongia FROM public.chitiethoadon WHERE mahoadon = $1 AND mamon = 'SVC_TIME_BILLING'`,
                [maHoaDonBida]
            );
            assert.equal(line.rows.length, 1);
            assert.equal(Number(line.rows[0].dongia), cRes.json.billing.totalAmount);
        });
    });

    it('[FS-078 / A3-019] Price Books theo Size + atTime NaN + nối mạch vào POST /api/order & siết vietqr-attempts', async () => {
        // 1. Tạo bảng giá GRABFOOD lỗi item âm -> 400 (không âm thầm bỏ qua)
        const badPb = await api(baseUrl, 'POST', '/api/price-books', mgrToken, {
            code: `BAD_PB_${RUN_TAG.slice(-4)}`,
            name: 'Bảng giá lỗi',
            channel: 'GRABFOOD',
            items: [{ maSp: spLatte, kichThuoc: 'M', overridePrice: -100 }],
        });
        assert.equal(badPb.status, 400, badPb.text);
        assert.equal(badPb.json.code, 'INVALID_PRICE_BOOK_ITEM');

        // 2. Tạo bảng giá GRABFOOD theo Size M (52k) & Size L (66k)
        const okPb = await api(baseUrl, 'POST', '/api/price-books', mgrToken, {
            code: `GRAB_B33_${RUN_TAG.slice(-4)}`,
            name: 'GrabFood Size B33',
            channel: 'GRABFOOD',
            priority: 50,
            items: [
                { maSp: spLatte, kichThuoc: 'M', overridePrice: 52000 },
                { maSp: spLatte, kichThuoc: 'L', overridePrice: 66000 },
            ],
        });
        assert.equal(okPb.status, 201, okPb.text);

        // /api/price-books/resolve atTime=invalid -> 400 INVALID_AT_TIME
        const nanRes = await api(baseUrl, 'GET', `/api/price-books/resolve?maSp=${spLatte}&channel=GRABFOOD&kichThuoc=L&atTime=not-a-date`, mgrToken);
        assert.equal(nanRes.status, 400, nanRes.text);
        assert.equal(nanRes.json.code, 'INVALID_AT_TIME');

        const sizeLRes = await api(baseUrl, 'GET', `/api/price-books/resolve?maSp=${spLatte}&channel=GRABFOOD&kichThuoc=L&basePrice=55000`, mgrToken);
        assert.equal(sizeLRes.status, 200, sizeLRes.text);
        assert.equal(sizeLRes.json.effectivePrice, 66000);

        // Nối mạch vào POST /api/order với channel: 'GRABFOOD'
        const ordGrab = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            channel: 'GRABFOOD',
            danhSachMon: [
                { maMon: spLatte, kichThuoc: 'M', soLuong: 1 },
                { maMon: spLatte, kichThuoc: 'L', soLuong: 1 },
            ],
        });
        assert.equal(ordGrab.status, 201, ordGrab.text);
        const bySize = new Map(ordGrab.json.hoaDon.danhSachMon.map((m) => [m.kichThuoc, Number(m.donGia)]));
        assert.equal(bySize.get('M'), 52000);
        assert.equal(bySize.get('L'), 66000);

        // Barista không được gọi vietqr-attempts -> 403
        const brsVqr = await api(baseUrl, 'POST', '/api/finance/vietqr-attempts', brsA1Token, {
            maHoaDon: ordGrab.json.maHoaDon,
            amount: 118000,
        });
        assert.equal(brsVqr.status, 403, brsVqr.text);

        // Thu ngân tạo attempt đã hết hạn -> GET /resolve trả 410 nhưng KHÔNG mutate status='EXPIRED' trong DB!
        const expCode = `VQREXP_${RUN_TAG}`;
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.vietqr_payment_attempts (tenant_id, branch_id, ma_hoa_don, transfer_code, amount, status, expires_at)
                 VALUES ($1, $2, $3, $4, 118000, 'ACTIVE', now() - interval '2 minutes')`,
                [TENANT_ID, BRANCH_A1, ordGrab.json.maHoaDon, expCode]
            );
        });
        const getRes = await api(baseUrl, 'GET', `/api/finance/vietqr-attempts/${expCode}/resolve`, cshA1Token);
        assert.equal(getRes.status, 410, getRes.text);
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const dbSt = await client.query(
                `SELECT status FROM public.vietqr_payment_attempts WHERE tenant_id = $1 AND transfer_code = $2`,
                [TENANT_ID, expCode]
            );
            assert.equal(dbSt.rows[0].status, 'ACTIVE', 'HTTP GET không được mutate cột status xuống DB!');
        });
    });

    it('[FS-079 / A3-021] Cloud Print Relay xác thực HMAC printToken chống giả/replay & cô lập tuyệt đối theo branchId', async () => {
        const ord = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            maBan: banA1,
            loaiDonHang: 'TAI_QUAN',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ord.status, 201, ord.text);
        const hdId = ord.json.maHoaDon;
        const payOrd = await api(baseUrl, 'POST', '/api/order/thanhtoan', cshA1Token, {
            maHoaDon: hdId,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: Number(ord.json.hoaDon?.tongPhaiTra || ord.json.hoaDon?.tongTien || 200000),
            expectedVersion: Number(ord.json.hoaDon?.version || 1),
        });
        assert.equal(payOrd.status, 200, payOrd.text);

        // 1. Giả mạo printToken regex cũ -> bị chặn 403
        const fakeDispatch = await api(baseUrl, 'POST', '/api/print-relay/dispatch', cshA1Token, {
            kind: 'RECEIPT',
            branchId: BRANCH_A1,
            printToken: `PRT-${hdId}-1-1700000000000`,
            payload: { maHoaDon: hdId, branchId: BRANCH_A1 },
        });
        assert.equal(fakeDispatch.status, 403, fakeDispatch.text);
        assert.equal(fakeDispatch.json.code, 'PRINT_TOKEN_INVALID_SIGNATURE');

        // 2. Xin cấp HMAC printToken hợp lệ -> dispatch lần 1 OK (201) -> replay lần 2 bị chặn 403!
        const tkRes = await api(baseUrl, 'POST', `/api/order/${hdId}/print-token`, cshA1Token, {});
        assert.equal(tkRes.status, 200, tkRes.text);
        const realToken = tkRes.json.printToken;
        assert.ok(realToken.startsWith('PRT1.'), realToken);

        const disp1 = await api(baseUrl, 'POST', '/api/print-relay/dispatch', cshA1Token, {
            kind: 'RECEIPT',
            branchId: BRANCH_A1,
            printToken: realToken,
            payload: { maHoaDon: hdId, branchId: BRANCH_A1 },
        });
        assert.equal(disp1.status, 201, disp1.text);

        const dispReplay = await api(baseUrl, 'POST', '/api/print-relay/dispatch', cshA1Token, {
            kind: 'RECEIPT',
            branchId: BRANCH_A1,
            printToken: realToken,
            payload: { maHoaDon: hdId, branchId: BRANCH_A1 },
        });
        assert.equal(dispReplay.status, 403, dispReplay.text);
        assert.equal(dispReplay.json.code, 'PRINT_TOKEN_ALREADY_USED');

        // 3. Gửi DRAWER_KICK tại CN01 -> Thu ngân CN02 gọi /pull nhận 0 job; Thu ngân CN01 mới kéo và ack được!
        const kick = await api(baseUrl, 'POST', '/api/print-relay/dispatch', cshA1Token, {
            kind: 'DRAWER_KICK',
            branchId: BRANCH_A1,
            payload: { branchId: BRANCH_A1, reason: 'Mở két trả tiền lẻ' },
        });
        assert.equal(kick.status, 201, kick.text);
        const kickJobId = kick.json.job.id;

        const pullA2 = await api(baseUrl, 'GET', '/api/print-relay/pull', cshA2Token);
        assert.equal(pullA2.status, 200, pullA2.text);
        assert.equal(pullA2.json.jobs.length, 0, 'Chi nhánh 2 tuyệt đối KHÔNG được kéo lệnh in/mở két của Chi nhánh 1!');

        const ackCross = await api(baseUrl, 'POST', '/api/print-relay/ack', cshA2Token, { jobId: kickJobId, status: 'DONE' });
        assert.equal(ackCross.status, 404, ackCross.text);

        const pullA1 = await api(baseUrl, 'GET', '/api/print-relay/pull', cshA1Token);
        assert.equal(pullA1.status, 200, pullA1.text);
        assert.ok(pullA1.json.jobs.some((j) => j.id === kickJobId));

        const ackOk = await api(baseUrl, 'POST', '/api/print-relay/ack', cshA1Token, {
            jobId: kickJobId,
            branchId: BRANCH_A1,
            status: 'DONE',
        });
        assert.equal(ackOk.status, 200, ackOk.text);
    });

    it('[FS-080 / A3-022] Tường lửa SSRF chặn loopback, ::ffff:127.0.0.1, decimal/hex, DNS Rebinding & HTTP 302 Redirect', async () => {
        // 1. Kiểm tra đồng bộ các biến thể IP nội bộ
        for (const badUrl of [
            'http://127.0.0.1:8080/hook',
            'http://[::ffff:127.0.0.1]:8080/hook',
            'http://[::ffff:7f00:1]/hook',
            'http://2130706433/hook',
            'http://0x7f000001/hook',
            'http://[::1]/hook',
            'http://169.254.169.254/latest/meta-data/',
        ]) {
            const c = kiemTraUrlWebhookAnToan(badUrl);
            assert.equal(c.ok, false, `Phải chặn URL SSRF: ${badUrl}`);
        }

        // 2. DNS Rebinding -> tên miền công cộng phân giải về 127.0.0.1 hoặc ::ffff:127.0.0.1 bị chặn
        const dnsRebindV4 = await resolveAndValidateWebhookTarget('https://rebind.attacker.example/hook', {
            lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        });
        assert.equal(dnsRebindV4.ok, false);
        assert.equal(dnsRebindV4.code, 'SSRF_DNS_PRIVATE_IP');

        const dnsRebindMappedV6 = await resolveAndValidateWebhookTarget('https://rebind6.attacker.example/hook', {
            lookupFn: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
        });
        assert.equal(dnsRebindMappedV6.ok, false);
        assert.equal(dnsRebindMappedV6.code, 'SSRF_DNS_PRIVATE_IP');

        // 3. Thực thi HTTP 302 Redirect qua server cục bộ (chứng minh không follow 302 sang internalTarget!)
        let secretHits = 0;
        const secretSrv = http.createServer((_req, res) => {
            secretHits += 1;
            res.writeHead(200);
            res.end('INTERNAL_SECRET');
        });
        const redirectSrv = http.createServer((_req, res) => {
            const addr = secretSrv.address();
            res.writeHead(302, { Location: `http://127.0.0.1:${addr.port}/steal` });
            res.end();
        });
        await new Promise((r) => secretSrv.listen(0, '127.0.0.1', r));
        await new Promise((r) => redirectSrv.listen(0, '127.0.0.1', r));

        try {
            const redirPort = redirectSrv.address().port;
            // Dùng sendCustomWebhook nhưng kiểm tra luôn executePinnedWebhookHttpRequest thật gửi request qua OS socket tới server 302
            const dnsPublicButServer302 = await sendCustomWebhook(
                `http://public-webhook.example:${redirPort}/cb`,
                'secret',
                { ping: true },
                {
                    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
                    requestFn: (parsedUrl, opts) =>
                        executePinnedWebhookHttpRequest(parsedUrl, {
                            ...opts,
                            pinnedIp: '127.0.0.1',
                            pinnedFamily: 4,
                        }),
                }
            );
            assert.equal(dnsPublicButServer302.ok, false);
            assert.equal(dnsPublicButServer302.blockedRedirect, true);
            assert.equal(secretHits, 0, 'Không bao giờ được follow 302 Redirect sang dịch vụ nội bộ!');

            // Kiểm tra trực tiếp PUT /api/alerts/config qua HTTP chặn ::ffff:127.0.0.1 -> 400
            const cfgBad = await api(baseUrl, 'PUT', '/api/alerts/config', mgrToken, {
                enabled: true,
                webhookUrl: 'http://[::ffff:127.0.0.1]:8080/hook',
            });
            assert.equal(cfgBad.status, 400, cfgBad.text);
        } finally {
            await new Promise((r) => redirectSrv.close(() => r()));
            await new Promise((r) => secretSrv.close(() => r()));
        }
    });

    it('[FS-081 / A3-023] VietQR Webhook bắt buộc STK, không tự nâng PROVISIONAL lệch ±1.000đ & giữ PENDING_ACTION khi chưa mở ca', async () => {
        // 1. Tạo Đơn 1 ở CN01 và chốt tạm POS_MANUAL_PROVISIONAL (50,000đ)
        const ord1 = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ord1.status, 201, ord1.text);
        const hd1Id = ord1.json.maHoaDon;

        const payProv = await api(baseUrl, 'POST', '/api/order/thanhtoan', cshA1Token, {
            maHoaDon: hd1Id,
            branchId: BRANCH_A1,
            phuongThucTT: 'CHUYEN_KHOAN',
            nguonXacNhan: 'POS_MANUAL_PROVISIONAL',
            expectedVersion: ord1.json.hoaDon.version,
        });
        assert.equal(payProv.status, 200, payProv.text);

        // 1a. Webhook thiếu soTaiKhoanNhan (null) khi quán đã cài BANK_ACC_NO -> ACCOUNT_MISMATCH
        const missingAcc = await xuLyBienDongSoDuVietQR({
            nhaCungCap: 'SEPAY',
            maGiaoDichNgoai: `EXT_MISS_${RUN_TAG}`,
            soTien: 45000,
            noiDungCK: `POS ${hd1Id}`,
            soTaiKhoanNhan: null,
            fallbackOrderCode: hd1Id,
        });
        assert.equal(missingAcc.matched, false);
        assert.equal(missingAcc.trangThaiXuLy, 'ACCOUNT_MISMATCH');

        // 1b. Webhook đúng STK nhưng chuyển thiếu 1,000đ (44,000đ vs 45,000đ) -> KHÔNG nâng PROVISIONAL!
        const underProv = await xuLyBienDongSoDuVietQR({
            nhaCungCap: 'SEPAY',
            maGiaoDichNgoai: `EXT_UNDER_${RUN_TAG}`,
            soTien: 44000,
            noiDungCK: `POS ${hd1Id}`,
            soTaiKhoanNhan: BANK_ACC_NO,
            fallbackOrderCode: hd1Id,
        });
        assert.equal(Boolean(underProv.upgradedProvisional), false);
        assert.equal(underProv.trangThaiXuLy, 'PENDING_ACTION');
        assert.equal(underProv.provisionalMismatch, true);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            const p = await client.query(
                `SELECT nguonxacnhan FROM public.order_payments WHERE mahoadon = $1 AND tenantid = $2`,
                [hd1Id, TENANT_ID]
            );
            assert.equal(p.rows[0].nguonxacnhan, 'POS_MANUAL_PROVISIONAL', 'Chuyển thiếu 1.000đ không được tự nâng lên WEBHOOK_VERIFIED!');
        });

        // 1c. Chuyển đúng 45,000đ + đúng STK -> nâng cấp lên WEBHOOK_VERIFIED
        const exactProv = await xuLyBienDongSoDuVietQR({
            nhaCungCap: 'SEPAY',
            maGiaoDichNgoai: `EXT_EXACT_${RUN_TAG}`,
            soTien: 45000,
            noiDungCK: `POS ${hd1Id}`,
            soTaiKhoanNhan: BANK_ACC_NO,
            fallbackOrderCode: hd1Id,
        });
        assert.equal(exactProv.upgradedProvisional, true);
        assert.equal(exactProv.trangThaiXuLy, 'MATCHED_PAID');

        // 2. Tạo Đơn mở ở chi nhánh BRANCH_NOCASH (chưa có ca thu ngân mở) -> webhook đổ về KHÔNG chốt đơn với MaCaThuNgan = NULL!
        let hdNoCash;
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const ins = await client.query(
                `INSERT INTO public.hoadon (manv, trangthaitt, tongtien, thanhtien, tongtienthanhtoan, tenantid, branchid, loaidonhang)
                 VALUES ($1, 0, 45000, 45000, 45000, $2, $3, 'TAI_QUAN') RETURNING mahoadon`,
                [mgrId, TENANT_ID, BRANCH_NOCASH]
            );
            hdNoCash = ins.rows[0].mahoadon;
        });

        const noShiftWh = await xuLyBienDongSoDuVietQR({
            nhaCungCap: 'SEPAY',
            maGiaoDichNgoai: `EXT_NOSHIFT_${RUN_TAG}`,
            soTien: 45000,
            noiDungCK: `POS ${hdNoCash}`,
            soTaiKhoanNhan: BANK_ACC_NO,
            fallbackOrderCode: hdNoCash,
        });
        assert.equal(noShiftWh.trangThaiXuLy, 'PENDING_ACTION');
        assert.equal(noShiftWh.noOpenShift, true);
        assert.equal(noShiftWh.code, 'NO_OPEN_SHIFT_FOR_WEBHOOK');

        await withTenantTx(pool, TENANT_ID, async (client) => {
            const hd = await client.query(`SELECT trangthaitt FROM public.hoadon WHERE mahoadon = $1`, [hdNoCash]);
            assert.equal(Number(hd.rows[0].trangthaitt), 0, 'Không được chốt hóa đơn khi chi nhánh chưa mở ca (làm rơi Z-Report)!');
        });
    });
});
