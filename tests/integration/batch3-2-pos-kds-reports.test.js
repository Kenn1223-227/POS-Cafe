'use strict';

/**
 * Batch 3.2 — Real Execution Integration Test Suite (app_runtime NOBYPASSRLS + Redis + Express + Socket.IO)
 *
 * Bao phủ đầy đủ 11 mã lỗi & đối soát End-to-End:
 *   - FS-058 (A2-005): Blind Drop (GET /api/hoadon/lichsu + GET /api/hoadon/:maHoaDon cho TIEN_MAT & HON_HOP)
 *   - FS-059 (A2-007): Tính giá 100% DB cho luu-tam & park, chặn số âm, cô lập BranchId
 *   - FS-060 (A2-008): Chặn phá Combo qua chuyen-mon, kiểm slot soluongchon & Modifier thuộc món
 *   - FS-061 (A2-009): Tách BY_ITEM không tạo 2 hóa đơn mở trùng MaBan, giữ BranchId & chống deadlock
 *   - FS-062 (A2-010): Optimistic Locking không nuốt lỗi SQL & cập nhật TongTienThanhToan trong recalculateInvoiceTotals
 *   - FS-064 (A2-012): HĐĐT hoàn tiền không nuốt lỗi, VAT hoàn 1 phần theo nhóm thuế thực tế & HĐĐT khi handleItemSwap
 *   - FS-065 (A2-014): KDS remake yêu cầu PIN Quản lý/quyền, trạng thái hợp lệ & trừ kho tonkhochinhanh/FEFO
 *   - FS-066 (A2-016 + A3-007): autoUn86OnRestock đọc tonkhochinhanh ở 3 luồng (nhap, san-xuat-me, po/receive) & trả branchId
 *   - FS-067 (A2-017): P&L trừ VAT khỏi net_sales, cộng đủ COGS Topping, xử lý đúng REFUNDED & khớp 100% dashboard
 *   - FS-068 (A2-018): Z-Report lọc BranchId cho Audit_Logs/vietqr_webhook_events, loại đơn mở khỏi itemDiscounts, thống nhất MANUAL_BANK_MATCH
 *   - FS-069 (A2-023): 86 Modifier Option & Countdown 86 cô lập theo chi nhánh trong branch_availability_86
 *   - E2E Reconciliation: Hóa đơn (VAT đa mức + Topping + Combo + Hoàn 1 phần + Đổi món) -> Kho/86 -> HĐĐT -> Z-Report -> P&L khớp 100%.
 */

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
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

if (!RUNTIME_DB_URL) throw new Error('[Batch3.2] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch3.2] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.REDIS_URL = REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch3_2_suite_0001';
}

const Redis = require('ioredis');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const redisCluster = require('../../modules/redisCluster');
const {
    refreshDailyBranchFinancialSummary,
} = require('../../src/domains/reports/businessDaySummaryService');
const {
    computeEndOfDayReconciliation,
} = require('../../modules/paymentShiftPhase3Engine');
const {
    kiemTraVaTangVersionHoaDon,
    recalculateInvoiceTotals,
} = require('../../modules/fohEngineService');
const {
    cascadeIngredient86,
} = require('../../modules/kdsPhase2Engine');
const { LoiNghiepVu } = require('../../src/core/auditAndSecurity');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B32_${RUN_TAG}`;
const BRANCH_A1 = `${TENANT_ID}_CN01`;
const BRANCH_A2 = `${TENANT_ID}_CN02`;
const BRANCH_E2E = `${TENANT_ID}_E2E`;
const SLUG = `slug-b32-${RUN_TAG.toLowerCase()}`;
const PASS_COMMON = 'StaffPass@B32!';
const MGR_PIN = '7788';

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

function todayVN() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(new Date());
}

describe('Batch 3.2 — POS, KDS, E-Invoice, Inventory/86, Z-Report & P&L Reconciliation', () => {
    let migPool;
    let redisProbe;
    let baseUrl;

    const mgrUser = `mgr_${RUN_TAG.toLowerCase()}`;
    const cshA1User = `cs1_${RUN_TAG.toLowerCase()}`;
    const cshA2User = `cs2_${RUN_TAG.toLowerCase()}`;
    const cshE2EUser = `cse_${RUN_TAG.toLowerCase()}`;
    const brsA1User = `br1_${RUN_TAG.toLowerCase()}`;

    const mgrId = `MGR_${RUN_TAG}`;
    const cshA1Id = `CS1_${RUN_TAG}`;
    const cshA2Id = `CS2_${RUN_TAG}`;
    const cshE2EId = `CSE_${RUN_TAG}`;
    const brsA1Id = `BR1_${RUN_TAG}`;

    const nlCafe = `NLCF_${RUN_TAG}`;
    const nlMilk = `NLMK_${RUN_TAG}`;
    const nlPearl = `NLPR_${RUN_TAG}`;
    const nlOat = `NLOAT_${RUN_TAG}`;
    const nlBtpBase = `NLBTPB_${RUN_TAG}`;
    const nlBtpOut = `NLBTPO_${RUN_TAG}`;

    const spLatte = `SPLAT_${RUN_TAG}`;
    const spCake = `SPCAK_${RUN_TAG}`;
    const spJuice = `SPJUI_${RUN_TAG}`;
    const spSimple = `SPSMP_${RUN_TAG}`;
    const spSubProd = `SPSUB_${RUN_TAG}`;

    const tpPearl = `TPPRL_${RUN_TAG}`;
    const cmbCode = `CMBS_${RUN_TAG}`.slice(0, 24);
    const nccId = `NCC_${RUN_TAG}`.slice(0, 24);

    const banA1_1 = `B1_${RUN_TAG}`.slice(0, 24);
    const banA1_2 = `B2_${RUN_TAG}`.slice(0, 24);
    const banA1_3 = `B3_${RUN_TAG}`.slice(0, 24);
    const banA2_1 = `B4_${RUN_TAG}`.slice(0, 24);
    const banE2E = `BE_${RUN_TAG}`.slice(0, 24);

    let modGroupMilkId;
    let modOptOatId;
    let modGroupOtherId;
    let modOptOtherId;
    let slot1Id;
    let slot2Id;

    let mgrToken;
    let cshA1Token;
    let cshA2Token;
    let cshE2EToken;
    let brsA1Token;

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
        const pinHash = await hashPassword(MGR_PIN);

        await migPool.query(
            `INSERT INTO public.tenants
                (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags, business_day_cutoff_hour, timezone)
             VALUES
                ($1, $2, 'Quán B32 Test', $3, 'PRO', 'ACTIVE', now() + interval '30 days', '{"qr_order":true,"inventory_bom":true,"einvoice":true,"vietqr_webhook":true}'::jsonb, 4, 'Asia/Ho_Chi_Minh')
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_ID, `B32${RUN_TAG.slice(0, 4)}`, SLUG]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai, business_day_cutoff_hour, timezone)
             VALUES
                ($1, $4, 'CN01', 'Chi nhánh 1', 'DEFAULT', TRUE, 'ACTIVE', 4, 'Asia/Ho_Chi_Minh'),
                ($2, $4, 'CN02', 'Chi nhánh 2', 'DEFAULT', FALSE, 'ACTIVE', 4, 'Asia/Ho_Chi_Minh'),
                ($3, $4, 'E2E', 'Chi nhánh E2E', 'DEFAULT', FALSE, 'ACTIVE', 4, 'Asia/Ho_Chi_Minh')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A1, BRANCH_A2, BRANCH_E2E, TENANT_ID]
        );

        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, pinhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'QL B32', $2, $3, $4, 1, TRUE, $5, $6),
                    ($7, 'TN CN1', $8, $3, NULL, 4, TRUE, $5, $6),
                    ($9, 'TN CN2', $10, $3, NULL, 4, TRUE, $5, $11),
                    ($12, 'TN E2E', $13, $3, NULL, 4, TRUE, $5, $14),
                    ($15, 'Barista CN1', $16, $3, NULL, 2, TRUE, $5, $6)`,
                [
                    mgrId, mgrUser, pwHash, pinHash, TENANT_ID, BRANCH_A1,
                    cshA1Id, cshA1User,
                    cshA2Id, cshA2User, BRANCH_A2,
                    cshE2EId, cshE2EUser, BRANCH_E2E,
                    brsA1Id, brsA1User,
                ]
            );

            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, daxoa, tenantid, branchid)
                 VALUES
                    ($1, 'Bàn A1-1', 'T1', 4, 1, FALSE, $6, $7),
                    ($2, 'Bàn A1-2', 'T1', 4, 1, FALSE, $6, $7),
                    ($3, 'Bàn A1-3', 'T1', 4, 1, FALSE, $6, $7),
                    ($4, 'Bàn A2-1', 'T1', 4, 1, FALSE, $6, $8),
                    ($5, 'Bàn E2E-1', 'T1', 4, 1, FALSE, $6, $9)`,
                [banA1_1, banA1_2, banA1_3, banA2_1, banE2E, TENANT_ID, BRANCH_A1, BRANCH_A2, BRANCH_E2E]
            );

            await client.query(
                `INSERT INTO public.nhacungcap (mancc, tenncc, tenantid)
                 VALUES ($1, 'NCC Test B32', $2) ON CONFLICT DO NOTHING`,
                [nccId, TENANT_ID]
            );

            // Seed Ingredients:
            // nlCafe = 500đ/g, nlMilk = 200đ/ml, nlPearl = 300đ/g, nlOat = 400đ/ml, nlBtpBase = 100đ/g, nlBtpOut = 1000đ/ml (subrecipe)
            await client.query(
                `INSERT INTO public.nguyenlieu (manl, tennl, donvitinh, soluongton, hanmuccanhbao, giavondonvi, daxoa, tenantid, labanthanhpham, sanluongmemacdinh)
                 VALUES
                    ($1, 'Hạt Cafe', 'g', 0, 50, 500, FALSE, $7, FALSE, 1000),
                    ($2, 'Sữa tươi', 'ml', 0, 100, 200, FALSE, $7, FALSE, 1000),
                    ($3, 'Trân châu', 'g', 0, 50, 300, FALSE, $7, FALSE, 1000),
                    ($4, 'Sữa yến mạch', 'ml', 0, 50, 400, FALSE, $7, FALSE, 1000),
                    ($5, 'Bột trà thô', 'g', 0, 50, 100, FALSE, $7, FALSE, 1000),
                    ($6, 'Cốt trà ủ BTP', 'ml', 0, 50, 1000, FALSE, $7, TRUE, 100)`,
                [nlCafe, nlMilk, nlPearl, nlOat, nlBtpBase, nlBtpOut, TENANT_ID]
            );

            // Subrecipe BOM for nlBtpOut: 100ml batch needs 50g nlBtpBase
            await client.query(
                `INSERT INTO public.banthanhpham_congthuc (tenantid, manlthanhpham, manlthanhphan, khoiluongtieuhao)
                 VALUES ($1, $2, $3, 50)`,
                [TENANT_ID, nlBtpOut, nlBtpBase]
            );

            // Seed tonkhochinhanh + FEFO lots for all 3 branches
            const stocks = [
                [BRANCH_A1, nlCafe, 5000, 500],
                [BRANCH_A1, nlMilk, 10000, 200],
                [BRANCH_A1, nlPearl, 2000, 300],
                [BRANCH_A1, nlOat, 2000, 400],
                [BRANCH_A1, nlBtpBase, 5000, 100],
                [BRANCH_A1, nlBtpOut, 500, 1000],
                [BRANCH_A2, nlCafe, 5000, 500],
                [BRANCH_A2, nlMilk, 10000, 200],
                [BRANCH_A2, nlPearl, 2000, 300],
                [BRANCH_A2, nlOat, 2000, 400],
                [BRANCH_A2, nlBtpBase, 5000, 100],
                [BRANCH_A2, nlBtpOut, 500, 1000],
                [BRANCH_E2E, nlCafe, 5000, 500],
                [BRANCH_E2E, nlMilk, 10000, 200],
                [BRANCH_E2E, nlPearl, 2000, 300],
                [BRANCH_E2E, nlOat, 2000, 400],
            ];
            for (const [bId, maNL, qty, wac] of stocks) {
                await client.query(
                    `INSERT INTO public.tonkhochinhanh (tenantid, branchid, manl, soluongton, giavondonvi, capnhatluc)
                     VALUES ($1, $2, $3, $4, $5, now())
                     ON CONFLICT (branchid, manl) DO UPDATE SET soluongton = EXCLUDED.soluongton, giavondonvi = EXCLUDED.giavondonvi`,
                    [TENANT_ID, bId, maNL, qty, wac]
                );
                await client.query(
                    `INSERT INTO public.lo_tonkho (tenantid, branchid, manl, malo, nguonlo, soluongbandau, soluongconlai, giavonlo, thoigianhethan, trangthai)
                     VALUES ($1, $2, $3, $4, 'PURCHASE', $5, $5, $6, now() + interval '30 days', 'ACTIVE')`,
                    [TENANT_ID, bId, maNL, `LOT_${maNL}_${bId}`.slice(0, 48), qty, wac]
                );
            }

            // Seed Products + Sizes + Tax Categories:
            // spLatte: 50,000đ, VAT_8_FB (8%), recipe: 20g nlCafe (10k) + 100ml nlMilk (20k) => COGS = 30,000đ
            // spCake:  40,000đ, VAT_10 (10%),   recipe: 50ml nlMilk (10k) => COGS = 10,000đ
            // spJuice: 30,000đ, KCT (0%),       recipe: 10g nlPearl (3k) => COGS = 3,000đ
            // spSimple: 25,000đ, VAT_8_FB (8%), recipe: 10g nlCafe (5k) => COGS = 5,000đ
            // spSubProd: 35,000đ, VAT_8_FB,     recipe: 100ml nlBtpOut
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid, tax_category_code)
                 VALUES
                    ($1, 'Latte B32', 'Cà phê', TRUE, FALSE, $6, 'VAT_8_FB'),
                    ($2, 'Bánh Ngọt B32', 'Bánh', TRUE, FALSE, $6, 'VAT_10'),
                    ($3, 'Nước Ép KCT B32', 'Nước ép', TRUE, FALSE, $6, 'KCT'),
                    ($4, 'Trà Đá B32', 'Trà', TRUE, FALSE, $6, 'VAT_8_FB'),
                    ($5, 'Trà Ủ BTP B32', 'Trà', TRUE, FALSE, $6, 'VAT_8_FB')`,
                [spLatte, spCake, spJuice, spSimple, spSubProd, TENANT_ID]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES
                    ($1, 'M', 50000),
                    ($2, 'M', 40000),
                    ($3, 'M', 30000),
                    ($4, 'M', 25000),
                    ($5, 'M', 35000)`,
                [spLatte, spCake, spJuice, spSimple, spSubProd]
            );
            await client.query(
                `INSERT INTO public.congthuc (mamon, kichthuoc, manl, khoiluongtieuhao)
                 VALUES
                    ($1, 'M', $6, 20),
                    ($1, 'M', $7, 100),
                    ($2, 'M', $7, 50),
                    ($3, 'M', $8, 10),
                    ($4, 'M', $6, 10),
                    ($5, 'M', $9, 100)`,
                [spLatte, spCake, spJuice, spSimple, spSubProd, nlCafe, nlMilk, nlPearl, nlBtpOut]
            );

            // Seed Topping: tpPearl = 10,000đ, recipe 10g nlPearl => COGS = 3,000đ
            await client.query(
                `INSERT INTO public.topping (matopping, tentopping, giatopping, manl, khoiluongtieuhao, dangkinhdoanh, tamhet, tenantid)
                 VALUES ($1, 'Trân châu đen', 10000, $2, 10, TRUE, FALSE, $3)`,
                [tpPearl, nlPearl, TENANT_ID]
            );

            // Seed Modifier Groups & Options:
            // MG_MILK attached ONLY to spLatte; MG_OTHER attached ONLY to spCake
            const g1 = await client.query(
                `INSERT INTO public.modifier_groups (tenantid, tengroup, loai, batbuoc, chontoithieu, chontoida, soluongmienphi, danghoatdong)
                 VALUES ($1, 'Loại sữa', 'SINGLE', FALSE, 0, 1, 0, TRUE) RETURNING id`,
                [TENANT_ID]
            );
            modGroupMilkId = Number(g1.rows[0].id);
            const o1 = await client.query(
                `INSERT INTO public.modifier_options (tenantid, groupid, tenoption, teninngan, lamacdinh, giacongthem, toidasoluong, tamhet)
                 VALUES ($1, $2, 'Đổi Sữa Yến Mạch', 'OatMilk', FALSE, 15000, 1, FALSE) RETURNING id`,
                [TENANT_ID, modGroupMilkId]
            );
            modOptOatId = Number(o1.rows[0].id);
            await client.query(
                `INSERT INTO public.modifier_option_bom (tenantid, optionid, kichthuoc, manl, khoiluongdelta)
                 VALUES ($1, $2, 'M', $3, 50)`,
                [TENANT_ID, modOptOatId, nlOat]
            );
            await client.query(
                `INSERT INTO public.sanpham_modifier_groups (tenantid, mamon, groupid)
                 VALUES ($1, $2, $3)`,
                [TENANT_ID, spLatte, modGroupMilkId]
            );

            const g2 = await client.query(
                `INSERT INTO public.modifier_groups (tenantid, tengroup, loai, batbuoc, chontoithieu, chontoida, soluongmienphi, danghoatdong)
                 VALUES ($1, 'Sốt bánh riêng', 'SINGLE', FALSE, 0, 1, 0, TRUE) RETURNING id`,
                [TENANT_ID]
            );
            modGroupOtherId = Number(g2.rows[0].id);
            const o2 = await client.query(
                `INSERT INTO public.modifier_options (tenantid, groupid, tenoption, teninngan, lamacdinh, giacongthem, toidasoluong, tamhet)
                 VALUES ($1, $2, 'Sốt Dâu', 'SotDau', FALSE, 5000, 1, FALSE) RETURNING id`,
                [TENANT_ID, modGroupOtherId]
            );
            modOptOtherId = Number(o2.rows[0].id);
            await client.query(
                `INSERT INTO public.sanpham_modifier_groups (tenantid, mamon, groupid)
                 VALUES ($1, $2, $3)`,
                [TENANT_ID, spCake, modGroupOtherId]
            );

            // Seed Combo: CMB_SANG = 75,000đ, Slot 1 (1x spLatte), Slot 2 (1x spCake)
            await client.query(
                `INSERT INTO public.combo (tenantid, macombo, tencombo, giabancombo, dangkinhdoanh)
                 VALUES ($1, $2, 'Combo Sáng B32', 75000, TRUE)`,
                [TENANT_ID, cmbCode]
            );
            const cs1 = await client.query(
                `INSERT INTO public.combo_slots (tenantid, macombo, tenslot, soluongchon, thutuhienthi)
                 VALUES ($1, $2, 'Chọn Nước', 1, 1) RETURNING id`,
                [TENANT_ID, cmbCode]
            );
            slot1Id = Number(cs1.rows[0].id);
            const cs2 = await client.query(
                `INSERT INTO public.combo_slots (tenantid, macombo, tenslot, soluongchon, thutuhienthi)
                 VALUES ($1, $2, 'Chọn Bánh', 1, 2) RETURNING id`,
                [TENANT_ID, cmbCode]
            );
            slot2Id = Number(cs2.rows[0].id);
            await client.query(
                `INSERT INTO public.combo_slot_items (tenantid, slotid, mamon, kichthuocmacdinh, chophepdoikichthuoc, phuthu)
                 VALUES ($1, $2, $3, 'M', TRUE, 0), ($1, $4, $5, 'M', TRUE, 0)`,
                [TENANT_ID, slot1Id, spLatte, slot2Id, spCake]
            );

            // Tenant Tax Config + E-Invoice Mock Config
            await client.query(
                `INSERT INTO public.tenant_einvoice_configs (tenant_id, provider, invoice_series, is_active)
                 VALUES ($1, 'MOCK', '1C26MTT', TRUE) ON CONFLICT (tenant_id) DO NOTHING`,
                [TENANT_ID]
            );
        });

        // Log in all test accounts
        const loginReq = (u) =>
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: u, matKhau: PASS_COMMON, maQuan: SLUG });
        const [lMgr, lCsh1, lCsh2, lCshE2E, lBrs1] = await Promise.all([
            loginReq(mgrUser),
            loginReq(cshA1User),
            loginReq(cshA2User),
            loginReq(cshE2EUser),
            loginReq(brsA1User),
        ]);
        assert.equal(lMgr.status, 200);
        assert.equal(lCsh1.status, 200);
        assert.equal(lCsh2.status, 200);
        assert.equal(lCshE2E.status, 200);
        assert.equal(lBrs1.status, 200);

        mgrToken = lMgr.json.token;
        cshA1Token = lCsh1.json.token;
        cshA2Token = lCsh2.json.token;
        cshE2EToken = lCshE2E.json.token;
        brsA1Token = lBrs1.json.token;

        // Open shifts for BRANCH_A1 & BRANCH_A2
        const op1 = await api(baseUrl, 'POST', '/api/ca/mo', cshA1Token, {
            tienMatDauCa: 100000,
            branchId: BRANCH_A1,
            terminalId: 'POS_01',
        });
        assert.equal(op1.status, 201, op1.text);
        const op2 = await api(baseUrl, 'POST', '/api/ca/mo', cshA2Token, {
            tienMatDauCa: 100000,
            branchId: BRANCH_A2,
            terminalId: 'POS_01',
        });
        assert.equal(op2.status, 201, op2.text);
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
            const safeDelete = async (sql, params) => {
                await migPool.query(sql, params).catch(() => {});
            };
            await safeDelete(`DELETE FROM public.chitiethoadon_topping WHERE macthd IN (SELECT c.macthd FROM public.chitiethoadon c JOIN public.hoadon h ON h.mahoadon = c.mahoadon WHERE h.tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.chitiethoadon WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.hoadon_ban WHERE mahoadon IN (SELECT mahoadon FROM public.hoadon WHERE tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.order_payments WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.order_refunds WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.einvoices WHERE tenant_id = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.hoadon WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.cathungan WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.chitietgiaodichkho WHERE magiaodich IN (SELECT magiaodich FROM public.phieugiaodichkho WHERE tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.phieugiaodichkho WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.chitiet_dondathang_ncc WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.dondathang_ncc WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.lo_tonkho WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.tonkhochinhanh WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.branch_availability_86 WHERE tenant_id = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.daily_branch_financial_summary WHERE tenant_id = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.vietqr_webhook_events WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.sanpham_modifier_groups WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.modifier_option_bom WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.modifier_options WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.modifier_groups WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.combo_slot_items WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.combo_slots WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.combo WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.congthuc WHERE mamon IN (SELECT mamon FROM public.sanpham WHERE tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.sanpham_size WHERE mamon IN (SELECT mamon FROM public.sanpham WHERE tenantid = $1)`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.topping WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.sanpham WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.banthanhpham_congthuc WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.nguyenlieu WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.ban WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.nhanvien WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.chinhanh WHERE tenantid = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.tenant_einvoice_configs WHERE tenant_id = $1`, [TENANT_ID]);
            await safeDelete(`DELETE FROM public.tenants WHERE tenantid = $1`, [TENANT_ID]);
            await migPool.end();
        }
        await serverMod.pool.closeAllPools().catch(() => {});
        await redisCluster.closeRedisClients().catch(() => {});
    });

    it('[FS-058 / A2-005] Blind Drop che tiền mặt ở GET /api/hoadon/:maHoaDon và các đơn HON_HOP trong lichsu', async () => {
        // 1. Tạo & thanh toán đơn Tiền mặt (TIEN_MAT)
        const o1 = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(o1.status, 201, o1.text);
        const p1 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cshA1Token, {
            maHoaDon: o1.json.maHoaDon,
            branchId: BRANCH_A1,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 50000,
            expectedVersion: o1.json.hoaDon.version,
        });
        assert.equal(p1.status, 200, p1.text);

        // 2. Tạo & thanh toán đơn Hỗn hợp (HON_HOP: 10k TIEN_MAT + 15k CHUYEN_KHOAN)
        const o2 = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(o2.status, 201, o2.text);
        const p2 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cshA1Token, {
            maHoaDon: o2.json.maHoaDon,
            branchId: BRANCH_A1,
            expectedVersion: o2.json.hoaDon.version,
            payments: [
                { phuongThucTT: 'TIEN_MAT', soTien: 10000, tienKhachDua: 10000 },
                { phuongThucTT: 'CHUYEN_KHOAN', soTien: 15000, maGiaoDichNgoai: `MGD_${RUN_TAG}_1` },
            ],
        });
        assert.equal(p2.status, 200, p2.text);

        // 3. Thu ngân xem lịch sử -> CẢ TIEN_MAT và HON_HOP phải bị che số tiền mặt
        const histCsh = await api(baseUrl, 'GET', `/api/hoadon/lichsu?ngay=${todayVN()}`, cshA1Token);
        assert.equal(histCsh.status, 200);
        const row1 = histCsh.json.find((x) => String(x.maHoaDon) === String(o1.json.maHoaDon));
        const row2 = histCsh.json.find((x) => String(x.maHoaDon) === String(o2.json.maHoaDon));
        assert.ok(row1 && row2);
        assert.equal(row1.blindDropMasked, true);
        assert.equal(row1.tongTienThanhToan, null);
        assert.equal(row2.blindDropMasked, true);
        assert.equal(row2.tongTienThanhToan, null);

        // 4. Thu ngân xem chi tiết GET /api/hoadon/:maHoaDon -> BẮT BUỘC che cả tiền mặt trong chi tiết
        const det1 = await api(baseUrl, 'GET', `/api/hoadon/${o1.json.maHoaDon}`, cshA1Token);
        assert.equal(det1.status, 200);
        assert.equal(det1.json.hoaDon.blindDropMasked, true);
        assert.equal(det1.json.hoaDon.tongTienThanhToan, null);
        assert.equal(det1.json.hoaDon.daThanhToan, null);

        const det2 = await api(baseUrl, 'GET', `/api/hoadon/${o2.json.maHoaDon}`, cshA1Token);
        assert.equal(det2.status, 200);
        assert.equal(det2.json.hoaDon.blindDropMasked, true);
        assert.equal(det2.json.hoaDon.tongTienThanhToan, null);
        const cashLeg = det2.json.hoaDon.danhSachThanhToan.find((p) => p.phuongThucTT === 'TIEN_MAT');
        const bankLeg = det2.json.hoaDon.danhSachThanhToan.find((p) => p.phuongThucTT === 'CHUYEN_KHOAN');
        assert.equal(cashLeg.blindDropMasked, true);
        assert.equal(cashLeg.soTien, null);
        assert.equal(bankLeg.soTien, 15000);

        // 5. Quản lý xem đầy đủ không bị che
        const detMgr = await api(baseUrl, 'GET', `/api/hoadon/${o2.json.maHoaDon}`, mgrToken);
        assert.equal(detMgr.status, 200);
        assert.equal(detMgr.json.hoaDon.blindDropMasked, false);
        assert.equal(detMgr.json.hoaDon.tongTienThanhToan, 25000);
    });

    it('[FS-059 / A2-007] Tính giá 100% từ DB (chặn số âm) cho luu-tam & park và cô lập theo BranchId', async () => {
        // 1. Chặn giá âm ở luu-tam & park
        const negLuuTam = await api(baseUrl, 'POST', '/api/order/luu-tam', cshA1Token, {
            branchId: BRANCH_A1,
            label: 'Tam Am',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1, donGia: -1000 }],
        });
        assert.equal(negLuuTam.status, 400);

        const negPark = await api(baseUrl, 'POST', '/api/order/park', cshA1Token, {
            branchId: BRANCH_A1,
            tenGhiNho: 'Park Am',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1, toppings: [{ maTopping: tpPearl, donGia: -500 }] }],
        });
        assert.equal(negPark.status, 400);

        // 2. Client giả mạo donGia = 1đ, giaModifiers = 0đ, topping donGia = 1đ -> Server phải tính lại 100% DB (50k + 15k + 10k = 75k)
        const saveLuuTam = await api(baseUrl, 'POST', '/api/order/luu-tam', cshA1Token, {
            branchId: BRANCH_A1,
            label: 'Khach CN1',
            danhSachMon: [
                {
                    maMon: spLatte,
                    kichThuoc: 'M',
                    soLuong: 1,
                    donGia: 1,
                    giaModifiers: 0,
                    modifiers: [{ optionId: modOptOatId, qty: 1 }],
                    toppings: [{ maTopping: tpPearl, soLuongMoiLy: 1, donGia: 1 }],
                },
            ],
        });
        assert.equal(saveLuuTam.status, 201, saveLuuTam.text);
        assert.equal(saveLuuTam.json.tongTamTinh, 75000);
        assert.equal(saveLuuTam.json.branchId, BRANCH_A1);

        const savePark = await api(baseUrl, 'POST', '/api/order/park', cshA1Token, {
            branchId: BRANCH_A1,
            tenGhiNho: 'Park CN1',
            danhSachMon: [{ maMon: spCake, kichThuoc: 'M', soLuong: 2, donGia: 1 }],
        });
        assert.equal(savePark.status, 201, savePark.text);
        assert.equal(savePark.json.tongTamTinh, 80000);
        assert.equal(savePark.json.branchId, BRANCH_A1);

        // 3. Thu ngân CN2 không được nhìn thấy đơn nháp của CN1
        const listCn1 = await api(baseUrl, 'GET', `/api/order/luu-tam?branchId=${BRANCH_A1}`, cshA1Token);
        const listCn2 = await api(baseUrl, 'GET', `/api/order/luu-tam?branchId=${BRANCH_A2}`, cshA2Token);
        assert.equal(listCn1.json.some((d) => String(d.maHoaDon) === String(saveLuuTam.json.maHoaDon)), true);
        assert.equal(listCn2.json.some((d) => String(d.maHoaDon) === String(saveLuuTam.json.maHoaDon)), false);

        const parkCn2 = await api(baseUrl, 'GET', `/api/order/park?branchId=${BRANCH_A2}`, cshA2Token);
        assert.equal(parkCn2.json.some((d) => String(d.maHoaDon) === String(savePark.json.maHoaDon)), false);

        // Clean up CN1 drafts
        await api(baseUrl, 'DELETE', `/api/order/${saveLuuTam.json.maHoaDon}/luu-tam`, cshA1Token);
        await api(baseUrl, 'POST', `/api/order/${savePark.json.maHoaDon}/resume`, cshA1Token);
    });

    it('[FS-060 / A2-008] Kiểm định Modifier gắn món, soluongchon Slot Combo và chặn phá Combo qua chuyen-mon', async () => {
        // 1. Modifier không gắn với món -> 400 MODIFIER_NOT_ATTACHED_TO_PRODUCT
        const badMod = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [
                {
                    maMon: spLatte,
                    kichThuoc: 'M',
                    soLuong: 1,
                    modifiers: [{ optionId: modOptOtherId, qty: 1 }],
                },
            ],
        });
        assert.equal(badMod.status, 400, badMod.text);
        assert.equal(badMod.json?.code, 'MODIFIER_NOT_ATTACHED_TO_PRODUCT');

        // 2. Combo thiếu Slot (chọn Slot 1, bỏ trống Slot 2 yêu cầu soluongchon=1) -> 400 COMBO_SLOT_QUANTITY_MISMATCH
        const badCombo = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            combos: [
                {
                    maCombo: cmbCode,
                    soLuong: 1,
                    selections: [{ slotId: slot1Id, maMon: spLatte, kichThuoc: 'M' }],
                },
            ],
        });
        assert.equal(badCombo.status, 400, badCombo.text);
        assert.equal(badCombo.json?.code, 'COMBO_SLOT_QUANTITY_MISMATCH');

        // 3. Tạo đơn Combo hợp lệ trên bàn B1 & thử tách lẻ 1 món qua chuyen-mon -> 409 CANNOT_SPLIT_COMBO_PARTIAL
        const okCombo = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            maBan: banA1_1,
            loaiDonHang: 'TAI_QUAN',
            combos: [
                {
                    maCombo: cmbCode,
                    soLuong: 1,
                    selections: [
                        { slotId: slot1Id, maMon: spLatte, kichThuoc: 'M' },
                        { slotId: slot2Id, maMon: spCake, kichThuoc: 'M' },
                    ],
                },
            ],
        });
        assert.equal(okCombo.status, 201, okCombo.text);
        const childItems = okCombo.json.hoaDon.danhSachMon;
        assert.equal(childItems.length, 2);

        const partialMove = await api(baseUrl, 'POST', '/api/order/chuyen-mon', cshA1Token, {
            fromMaHoaDon: okCombo.json.maHoaDon,
            toMaBan: banA1_2,
            expectedVersion: okCombo.json.hoaDon.version,
            items: [{ maCTHD: childItems[0].maCTHD, soLuongChuyen: 1 }],
        });
        assert.equal(partialMove.status, 409, partialMove.text);
        assert.equal(partialMove.json?.code, 'CANNOT_SPLIT_COMBO_PARTIAL');

        // 4. Chuyển trọn bộ cả Combo sang bàn B2 -> Thành công và giữ nguyên comboGroupUid
        const fullMove = await api(baseUrl, 'POST', '/api/order/chuyen-mon', cshA1Token, {
            fromMaHoaDon: okCombo.json.maHoaDon,
            toMaBan: banA1_2,
            expectedVersion: okCombo.json.hoaDon.version,
            items: childItems.map((c) => ({ maCTHD: c.maCTHD, soLuongChuyen: 1 })),
        });
        assert.equal(fullMove.status, 200, fullMove.text);
        assert.equal(fullMove.json.hoaDonDich.danhSachMon.length, 2);
        assert.ok(fullMove.json.hoaDonDich.danhSachMon[0].comboGroupUid);
    });

    it('[FS-061 & FS-062 / A2-009, A2-010] Tách BY_ITEM không tạo 2 HĐ mở trùng bàn, giữ BranchId, sync TongTienThanhToan & không nuốt lỗi lock', async () => {
        // 1. Mở đơn trên bàn B3 gồm 2 món (spLatte + spSimple)
        const ord = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            maBan: banA1_3,
            loaiDonHang: 'TAI_QUAN',
            danhSachMon: [
                { maMon: spLatte, kichThuoc: 'M', soLuong: 1 },
                { maMon: spSimple, kichThuoc: 'M', soLuong: 1 },
            ],
        });
        assert.equal(ord.status, 201, ord.text);
        const itemToSplit = ord.json.hoaDon.danhSachMon.find((m) => m.maMon === spSimple);

        // 2. Tách BY_ITEM (không truyền toMaBan)
        const splitRes = await api(baseUrl, 'POST', `/api/order/${ord.json.maHoaDon}/tach`, cshA1Token, {
            mode: 'BY_ITEM',
            splitItems: [{ maCTHD: itemToSplit.maCTHD, soLuong: 1 }],
            expectedVersion: ord.json.hoaDon.version,
        });
        assert.equal(splitRes.status, 201, splitRes.text);
        const childId = splitRes.json.maHoaDonMoi;
        assert.equal(splitRes.json.hoaDonMoi.branchId, BRANCH_A1);
        assert.equal(splitRes.json.hoaDonMoi.parentMaHoaDon, String(ord.json.maHoaDon));

        // 3. Kiểm tra DB: Bàn B3 CHỈ có duy nhất 1 hóa đơn mở trong HoaDon_Ban (chống Walk-Out) & TongTienThanhToan được recalculate đồng bộ
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const cntRes = await client.query(
                `SELECT COUNT(*)::int AS cnt
                   FROM public.hoadon_ban hb
                   JOIN public.hoadon hd ON hd.mahoadon = hb.mahoadon
                  WHERE hb.maban = $1 AND hd.trangthaitt = 0`,
                [banA1_3]
            );
            assert.equal(cntRes.rows[0].cnt, 1, 'Không được tạo 2 hóa đơn mở trùng 1 MaBan');

            const hdCheck = await client.query(
                `SELECT mahoadon, branchid, tongtien, tongtienthanhtoan FROM public.hoadon WHERE mahoadon = ANY($1::text[])`,
                [[String(ord.json.maHoaDon), String(childId)]]
            );
            const parentRow = hdCheck.rows.find((r) => String(r.mahoadon) === String(ord.json.maHoaDon));
            const childRow = hdCheck.rows.find((r) => String(r.mahoadon) === String(childId));
            assert.equal(Number(parentRow.tongtienthanhtoan), 50000);
            assert.equal(Number(childRow.tongtienthanhtoan), 25000);
            assert.equal(childRow.branchid, BRANCH_A1);

            // 4. [FS-062] kiemTraVaTangVersionHoaDon KHÔNG nuốt lỗi SQL nếu statement lỗi hoặc version sai -> throws
            await assert.rejects(
                () =>
                    kiemTraVaTangVersionHoaDon(client, {
                        maHoaDon: ord.json.maHoaDon,
                        tenantId: TENANT_ID,
                        expectedVersion: 1, // stale!
                        LoiNghiepVu,
                    }),
                (err) => Number(err.status) === 409
            );
            await recalculateInvoiceTotals(client, { tenantId: TENANT_ID, maHoaDon: childId });
        });
    });

    it('[FS-069 / A2-023] 86 Modifier Option & Countdown 86 cô lập hoàn toàn theo chi nhánh', async () => {
        // 1. 86 Modifier OPT_OAT chỉ trên BRANCH_A1
        const m86 = await api(baseUrl, 'PUT', `/api/modifiers/options/${modOptOatId}/tamhet`, cshA1Token ? mgrToken : mgrToken, {
            tamHet: true,
            branchId: BRANCH_A1,
        });
        assert.equal(m86.status, 200, m86.text);
        assert.equal(m86.json.option.tamHet, true);
        assert.equal(m86.json.option.branchId, BRANCH_A1);

        // Order tại BRANCH_A1 bị chặn 409 MODIFIER_TAM_HET; Order tại BRANCH_A2 vẫn bình thường
        const failModA1 = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1, modifiers: [{ optionId: modOptOatId, qty: 1 }] }],
        });
        assert.equal(failModA1.status, 409);
        assert.equal(failModA1.json?.maLoi, 'MODIFIER_TAM_HET');

        const okModA2 = await api(baseUrl, 'POST', '/api/order', cshA2Token, {
            branchId: BRANCH_A2,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spLatte, kichThuoc: 'M', soLuong: 1, modifiers: [{ optionId: modOptOatId, qty: 1 }] }],
        });
        assert.equal(okModA2.status, 201, okModA2.text);

        // Kiểm tra GET /api/modifiers/groups theo từng chi nhánh
        const grpA1 = await api(baseUrl, 'GET', `/api/modifiers/groups?branchId=${BRANCH_A1}`, mgrToken);
        const grpA2 = await api(baseUrl, 'GET', `/api/modifiers/groups?branchId=${BRANCH_A2}`, mgrToken);
        const optA1 = grpA1.json.flatMap((g) => g.options).find((o) => o.id === modOptOatId);
        const optA2 = grpA2.json.flatMap((g) => g.options).find((o) => o.id === modOptOatId);
        assert.equal(optA1.tamHet, true);
        assert.equal(optA2.tamHet, false);

        // Mở lại modifier cho nhánh A1
        await api(baseUrl, 'PUT', `/api/modifiers/options/${modOptOatId}/tamhet`, mgrToken, { tamHet: false, branchId: BRANCH_A1 });

        // 2. Countdown 86 = 3 phần cho spSimple chỉ trên BRANCH_A1
        const cdSet = await api(baseUrl, 'PUT', `/api/sanpham/${spSimple}/countdown`, mgrToken, {
            soLuongGioiHan86: 3,
            branchId: BRANCH_A1,
        });
        assert.equal(cdSet.status, 200, cdSet.text);
        assert.equal(cdSet.json.product.soLuongGioiHan86, 3);

        // Đặt 2 ly tại BRANCH_A1 (còn 1 suất) -> đặt tiếp 2 ly vượt suất -> 409 OUT_OF_COUNTDOWN_STOCK
        const cdOrd1 = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 2 }],
        });
        assert.equal(cdOrd1.status, 201, cdOrd1.text);

        const cdOrdFail = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 2 }],
        });
        assert.equal(cdOrdFail.status, 409);
        assert.equal(cdOrdFail.json?.code, 'OUT_OF_COUNTDOWN_STOCK');

        // Đặt nốt 1 ly cuối -> sold out ở BRANCH_A1
        const cdOrdLast = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(cdOrdLast.status, 201, cdOrdLast.text);

        // Trong khi đó BRANCH_A2 vẫn bán spSimple bình thường (không bị Countdown của CN1)
        const cdOrdA2 = await api(baseUrl, 'POST', '/api/order', cshA2Token, {
            branchId: BRANCH_A2,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(cdOrdA2.status, 201, cdOrdA2.text);

        // Tắt countdown cho CN1
        await api(baseUrl, 'PUT', `/api/sanpham/${spSimple}/countdown`, mgrToken, { soLuongGioiHan86: null, branchId: BRANCH_A1 });
    });

    it('[FS-065 & FS-066 / A2-014, A2-016, A3-007] KDS remake yêu cầu PIN + trừ kho tonkhochinhanh/FEFO & autoUn86OnRestock cả 3 luồng', async () => {
        // 1. Tạo đơn để remake trên BRANCH_A1
        const ordR = await api(baseUrl, 'POST', '/api/order', cshA1Token, {
            branchId: BRANCH_A1,
            loaiDonHang: 'MANG_DI',
            danhSachMon: [{ maMon: spSimple, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ordR.status, 201);
        const origMaCTHD = ordR.json.hoaDon.danhSachMon[0].maCTHD;

        // Barista gọi remake KHÔNG có managerPin -> 403 CAN_PIN_QUAN_LY
        const noPin = await api(baseUrl, 'POST', '/api/kds/remake', brsA1Token, {
            maCTHD: origMaCTHD,
            lyDo: 'Làm đổ ly tại quầy bar',
        });
        assert.equal(noPin.status, 403);
        assert.equal(noPin.json?.code, 'CAN_PIN_QUAN_LY');

        // Kiểm tra tồn kho CN1 & CN2 trước khi remake
        let a1Before;
        let a2Before;
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const q = await client.query(
                `SELECT branchid, soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND manl = $2`,
                [TENANT_ID, nlCafe]
            );
            a1Before = Number(q.rows.find((x) => x.branchid === BRANCH_A1).soluongton);
            a2Before = Number(q.rows.find((x) => x.branchid === BRANCH_A2).soluongton);
        });

        // Có managerPin hợp lệ -> 201 + trừ 10g nlCafe đúng tonkhochinhanh BRANCH_A1 & lo_tonkho FEFO, KHÔNG đụng BRANCH_A2
        const okRemake = await api(baseUrl, 'POST', '/api/kds/remake', brsA1Token, {
            maCTHD: origMaCTHD,
            lyDo: 'Làm đổ ly tại quầy bar',
            managerPin: MGR_PIN,
        });
        assert.equal(okRemake.status, 201, okRemake.text);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            const q = await client.query(
                `SELECT branchid, soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND manl = $2`,
                [TENANT_ID, nlCafe]
            );
            const a1After = Number(q.rows.find((x) => x.branchid === BRANCH_A1).soluongton);
            const a2After = Number(q.rows.find((x) => x.branchid === BRANCH_A2).soluongton);
            assert.equal(a1Before - a1After, 10, 'Remake phải trừ 10g NL tại đúng chi nhánh A1');
            assert.equal(a2After, a2Before, 'Remake CN1 tuyệt đối không trừ tồn CN2');

            const ledgerCheck = await client.query(
                `SELECT p.branchid, ct.tontruoc, ct.tonsau
                   FROM public.phieugiaodichkho p
                   JOIN public.chitietgiaodichkho ct ON ct.magiaodich = p.magiaodich
                  WHERE p.magiaodich = $1`,
                [okRemake.json.maGiaoDichHaoHut]
            );
            assert.equal(ledgerCheck.rows[0].branchid, BRANCH_A1);
            assert.equal(Number(ledgerCheck.rows[0].tontruoc) - Number(ledgerCheck.rows[0].tonsau), 10);
        });

        // 2. Test autoUn86OnRestock ở cả 3 luồng: nhập kho (/api/kho/nhap), nấu mẻ (/api/kho/san-xuat-me), PO (/api/kho/po/:maPO/receive)
        // Lock nlPearl tại BRANCH_A1 & đưa tồn BRANCH_A1 về 0 (global nguyenlieu.soluongton vẫn là 0!)
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `UPDATE public.tonkhochinhanh SET soluongton = 0 WHERE tenantid = $1 AND branchid = $2 AND manl = ANY($3::varchar[])`,
                [TENANT_ID, BRANCH_A1, [nlPearl, nlBtpOut]]
            );
            await cascadeIngredient86(client, { tenantId: TENANT_ID, branchId: BRANCH_A1, maNL: nlPearl, action: 'LOCK', updatedBy: mgrId });
            await cascadeIngredient86(client, { tenantId: TENANT_ID, branchId: BRANCH_A1, maNL: nlBtpOut, action: 'LOCK', updatedBy: mgrId });
        });

        // Luồng 1: Nhập kho trực tiếp POST /api/kho/nhap -> mở khóa tpPearl & spJuice
        const nhapRes = await api(baseUrl, 'POST', '/api/kho/nhap', mgrToken, {
            branchId: BRANCH_A1,
            ghiChu: 'Nhập trân châu B32',
            danhSachNguyenLieu: [{ maNL: nlPearl, soLuong: 100, donGiaNhap: 300 }],
        });
        assert.equal(nhapRes.status, 200, nhapRes.text);
        assert.equal(nhapRes.json.autoUnlocked.branchId, BRANCH_A1);
        assert.equal(nhapRes.json.autoUnlocked.unlockedProducts.some((p) => p.maMon === spJuice), true);

        // Luồng 2: Nấu mẻ bán thành phẩm POST /api/kho/san-xuat-me -> mở khóa spSubProd
        const btpRes = await api(baseUrl, 'POST', '/api/kho/san-xuat-me', mgrToken, {
            branchId: BRANCH_A1,
            maNLThanhPham: nlBtpOut,
            soMe: 1,
            sanLuongThucTe: 100,
        });
        assert.equal(btpRes.status, 201, btpRes.text);
        assert.equal(btpRes.json.autoUnlocked.branchId, BRANCH_A1);
        assert.equal(btpRes.json.autoUnlocked.unlockedProducts.some((p) => p.maMon === spSubProd), true);

        // Luồng 3: Tạo PO & nhận hàng POST /api/kho/po/:maPO/receive tại BRANCH_A1 -> bắt nhận socket menu:86_updated với branchId
        const maPO = `PO_${RUN_TAG}`.slice(0, 32);
        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(`UPDATE public.tonkhochinhanh SET soluongton = 0 WHERE tenantid = $1 AND branchid = $2 AND manl = $3`, [TENANT_ID, BRANCH_A1, nlPearl]);
            await cascadeIngredient86(client, { tenantId: TENANT_ID, branchId: BRANCH_A1, maNL: nlPearl, action: 'LOCK', updatedBy: mgrId });
            await client.query(
                `INSERT INTO public.dondathang_ncc (mapo, tenantid, branchid, mancc, trangthai, tongtiendukien, manvtao)
                 VALUES ($1, $2, $3, $4, 'SENT', 15000, $5)`,
                [maPO, TENANT_ID, BRANCH_A1, nccId, mgrId]
            );
            await client.query(
                `INSERT INTO public.chitiet_dondathang_ncc (tenantid, mapo, manl, tendonvidat, hesoquydoi, soluongdat, dongiadukien)
                 VALUES ($1, $2, $3, 'g', 1, 50, 300)`,
                [TENANT_ID, maPO, nlPearl]
            );
        });
        const sock = await connectSocket(baseUrl, cshA1Token);
        await new Promise((resolve, reject) => {
            sock.emit('room:subscribe', { role: 'POS', branchId: BRANCH_A1 }, (ack) => {
                if (ack?.ok) resolve(ack);
                else reject(new Error(ack?.error || 'room:subscribe failed'));
            });
        });
        const evtPromise = new Promise((resolve, reject) => {
            const tm = setTimeout(() => reject(new Error('Chờ socket menu:86_updated từ PO timeout')), 4000);
            sock.on('menu:86_updated', (p) => {
                if (p?.type === 'AUTO_UN86_GRN') {
                    clearTimeout(tm);
                    resolve(p);
                }
            });
        });

        const poRec = await api(baseUrl, 'POST', `/api/kho/po/${maPO}/receive`, mgrToken, {
            receivedItems: [{ maNL: nlPearl, soLuongNhan: 50, donGiaThucTe: 300 }],
        });
        assert.equal(poRec.status, 200, poRec.text);
        assert.equal(poRec.json.branchId, BRANCH_A1);
        assert.equal(poRec.json.autoUnlocked.unlockedProducts.some((p) => p.maMon === spJuice), true);

        const sockEvt = await evtPromise;
        assert.equal(sockEvt.branchId, BRANCH_A1);
        sock.disconnect();
    });

    it('[E2E RECONCILIATION: FS-064, FS-067, FS-068] Hóa đơn (VAT đa mức + Topping + Combo + Hoàn 1 phần + Đổi món) -> Kho/86 -> HĐĐT -> Z-Report -> P&L khớp 100%', async () => {
        // 1. Mở ca riêng trên chi nhánh E2E
        const openE2E = await api(baseUrl, 'POST', '/api/ca/mo', cshE2EToken, {
            tienMatDauCa: 0,
            branchId: BRANCH_E2E,
            terminalId: 'POS_01',
        });
        assert.equal(openE2E.status, 201, openE2E.text);
        const caE2E = openE2E.json.ca.maCaThuNgan;

        // 2. Tạo Đơn 1 (VAT INCLUDED đa mức + Topping + Combo):
        //    - 1x spLatte (50,000đ, VAT 8%, COGS 30k) + tpPearl (10,000đ, Topping COGS 3k) = 60,000đ
        //    - 1x spJuice (30,000đ, KCT 0%, COGS 3k) = 30,000đ
        //    - 1x cmbCode (75,000đ pro-rata giữa spLatte 8% & spCake 10%, COGS 30k + 10k = 40k) = 75,000đ
        //    Tổng đơn 1 = 165,000đ
        const ord1 = await api(baseUrl, 'POST', '/api/order', cshE2EToken, {
            branchId: BRANCH_E2E,
            loaiDonHang: 'MANG_DI',
            cachTinhThue: 'INCLUDED',
            danhSachMon: [
                { maMon: spLatte, kichThuoc: 'M', soLuong: 1, toppings: [{ maTopping: tpPearl, soLuongMoiLy: 1 }] },
                { maMon: spJuice, kichThuoc: 'M', soLuong: 1 },
            ],
            combos: [
                {
                    maCombo: cmbCode,
                    soLuong: 1,
                    selections: [
                        { slotId: slot1Id, maMon: spLatte, kichThuoc: 'M' },
                        { slotId: slot2Id, maMon: spCake, kichThuoc: 'M' },
                    ],
                },
            ],
        });
        assert.equal(ord1.status, 201, ord1.text);
        const hd1Id = ord1.json.maHoaDon;
        const pay1 = await api(baseUrl, 'POST', '/api/order/thanhtoan', cshE2EToken, {
            maHoaDon: hd1Id,
            branchId: BRANCH_E2E,
            phuongThucTT: 'TIEN_MAT',
            tienKhachDua: 200000,
            expectedVersion: ord1.json.hoaDon.version,
        });
        assert.equal(pay1.status, 200, pay1.text);

        // Phát hành HĐĐT ORIGINAL (ISSUED) cho Đơn 1
        const einv1 = await api(baseUrl, 'POST', `/api/einvoices/${hd1Id}/issue`, mgrToken, {
            buyerTaxCode: '0312345678',
            buyerCompanyName: 'Cong Ty E2E',
            immediate: true,
        });
        assert.equal(einv1.status, 200, einv1.text);
        assert.equal(einv1.json.einvoice.status, 'ISSUED');

        // 3. Hoàn 1 phần món spJuice (30,000đ, KCT 0% VAT) -> hoanKho: true
        const juiceItem = ord1.json.hoaDon.danhSachMon.find((m) => m.maMon === spJuice);
        const pearlBeforeRefund = await withTenantTx(pool, TENANT_ID, async (client) => {
            const q = await client.query(
                `SELECT soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_E2E, nlPearl]
            );
            return Number(q.rows[0].soluongton);
        });

        const ref1 = await api(baseUrl, 'POST', `/api/order/${hd1Id}/hoan-tien`, mgrToken, {
            dsMaCTHDHoan: [juiceItem.maCTHD],
            phuongThucHoan: 'TIEN_MAT',
            hoanKho: true,
            lyDo: 'Khách đổi ý trả lại Nước Ép KCT',
        });
        assert.equal(ref1.status, 200, ref1.text);
        assert.equal(ref1.json.tongHoan, 30000);
        assert.ok(ref1.json.einvoiceAdjustmentId, 'Phải sinh HĐĐT ADJUSTMENT_DECREASE khi hoàn 1 phần');

        // Kiểm tra tồn kho nlPearl sau hoàn (+10g) & ADJUSTMENT_DECREASE có VAT = 0 (đúng thuế KCT của món hoàn!)
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const q = await client.query(
                `SELECT soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_E2E, nlPearl]
            );
            assert.equal(Number(q.rows[0].soluongton) - pearlBeforeRefund, 10);

            const adjRes = await client.query(
                `SELECT invoice_type, total_before_tax, total_tax, total_amount FROM public.einvoices WHERE id = $1`,
                [ref1.json.einvoiceAdjustmentId]
            );
            assert.equal(adjRes.rows[0].invoice_type, 'ADJUSTMENT_DECREASE');
            assert.equal(Number(adjRes.rows[0].total_amount), -30000);
            assert.equal(Number(adjRes.rows[0].total_tax), 0, 'Hoàn món KCT phải có total_tax = 0, không phân bổ VAT nhầm!');
            assert.equal(Number(adjRes.rows[0].total_before_tax), -30000);
        });

        // 4. Tạo Đơn 2 (1x spCake = 40,000đ) trên BRANCH_E2E & khớp webhook UNMATCHED qua MANUAL_BANK_MATCH
        const ord2 = await api(baseUrl, 'POST', '/api/order', cshE2EToken, {
            branchId: BRANCH_E2E,
            loaiDonHang: 'MANG_DI',
            cachTinhThue: 'INCLUDED',
            danhSachMon: [{ maMon: spCake, kichThuoc: 'M', soLuong: 1 }],
        });
        assert.equal(ord2.status, 201, ord2.text);
        const hd2Id = ord2.json.maHoaDon;

        let whEventId;
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const wh = await client.query(
                `INSERT INTO public.vietqr_webhook_events
                    (tenantid, branchid, nhacungcap, sotaikhoannhan, magiaodichngoai, sotien, sotienconlai, noidungck, trangthaixuly)
                 VALUES ($1, $2, 'SEPAY', '88889999', $3, 40000, 40000, 'CHUYEN KHOAN E2E', 'UNMATCHED')
                 RETURNING id`,
                [TENANT_ID, BRANCH_E2E, `EXT_${RUN_TAG}`]
            );
            whEventId = Number(wh.rows[0].id);

            // Tạo 1 webhook event UNMATCHED giả ở BRANCH_A1 để test lọc chi nhánh trên EOD reconciliation
            await client.query(
                `INSERT INTO public.vietqr_webhook_events
                    (tenantid, branchid, nhacungcap, sotaikhoannhan, magiaodichngoai, sotien, sotienconlai, noidungck, trangthaixuly)
                 VALUES ($1, $2, 'SEPAY', '88889999', $3, 99000, 99000, 'KHAC CN', 'UNMATCHED')`,
                [TENANT_ID, BRANCH_A1, `EXT_OTHER_${RUN_TAG}`]
            );
        });

        const matchRes = await api(baseUrl, 'POST', '/api/vietqr/match-unmatched', cshE2EToken, {
            webhookEventId: whEventId,
            maHoaDon: hd2Id,
            branchId: BRANCH_E2E,
            expectedVersion: 1,
        });
        assert.equal(matchRes.status, 200, matchRes.text);
        assert.equal(matchRes.json.daHoanTat, true);

        // Phát hành HĐĐT ORIGINAL (ISSUED) cho Đơn 2 -> rồi ĐỔI MÓN spCake (40k) -> spLatte + tpPearl (60k), chênh +20,000đ (THẺ)
        const einv2 = await api(baseUrl, 'POST', `/api/einvoices/${hd2Id}/issue`, mgrToken, { immediate: true });
        assert.equal(einv2.status, 200, einv2.text);

        const cakeItem = ord2.json.hoaDon.danhSachMon[0];
        const swapRes = await api(baseUrl, 'POST', '/api/order/item-swap', mgrToken, {
            maCTHD: cakeItem.maCTHD,
            lyDo: 'Đổi sang Latte + Trân châu',
            phuongThucBuHoan: 'THE',
            newItem: {
                maMon: spLatte,
                kichThuoc: 'M',
                soLuong: 1,
                toppings: [{ maTopping: tpPearl, soLuongMoiLy: 1 }],
            },
        });
        assert.equal(swapRes.status, 200, swapRes.text);
        assert.equal(swapRes.json.chenhLech, 20000);

        // 5. Tạo 1 đơn MỞ (TrangThaiTT = 0) có GiaGiam trên BRANCH_E2E & tạo 1 Audit Log VOID ở BRANCH_A1 để kiểm tra Z-Report không bị rò rỉ
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const hdOpen = await client.query(
                `INSERT INTO public.hoadon (manv, trangthaitt, tenantid, branchid, macathungan, loaidonhang)
                 VALUES ($1, 0, $2, $3, $4, 'MANG_DI') RETURNING mahoadon`,
                [cshE2EId, TENANT_ID, BRANCH_E2E, caE2E]
            );
            await client.query(
                `INSERT INTO public.chitiethoadon (mahoadon, mamon, tenmonsnapshot, kichthuoc, soluong, dongia, giagiam, trangthaiphache)
                 VALUES ($1, $2, 'Test Open Discount', 'M', 1, 25000, 9000, 'ChoPhaChe')`,
                [hdOpen.rows[0].mahoadon, spSimple]
            );
            await client.query(
                `INSERT INTO public.audit_logs (tenantid, branchid, manv, vaitro, hanhdong, doituong, madoituong, giatricu, lydo)
                 VALUES ($1, $2, $3, 1, 'ITEM_VOID_WASTE', 'CHITIETHOADON', 'FAKE_A1', '{"giaVonHaoHut": 55555}'::jsonb, 'Void từ CN1')`,
                [TENANT_ID, BRANCH_A1, mgrId]
            );
        });

        // 6. Đóng ca BRANCH_E2E sinh Z-Report bất biến
        // Tiền mặt thực tế cuối ca: thu Đơn 1 = 165,000 - hoàn tiền mặt Đơn 1 = 30,000 => 135,000đ
        const closeE2E = await api(baseUrl, 'POST', '/api/ca/dong', cshE2EToken, {
            maCaThuNgan: caE2E,
            tienMatThucTe: 135000,
            ghiChuChenhLech: 'Đóng ca E2E khớp chuẩn',
        });
        assert.equal(closeE2E.status, 200, closeE2E.text);

        const zSnap = closeE2E.json.zReportSnapshot;
        assert.ok(zSnap);
        // [FS-068] Kiểm tra Z-Report:
        assert.equal(zSnap.sales.itemDiscounts, 0, 'itemDiscounts KHÔNG được cộng đơn mở (TrangThaiTT=0)');
        assert.equal(zSnap.paymentsByMethod.CHUYEN_KHOAN_AUTO_WEBHOOK, 40000, 'MANUAL_BANK_MATCH phải gộp vào CHUYEN_KHOAN_AUTO_WEBHOOK');
        assert.equal(zSnap.paymentsByMethod.CHUYEN_KHOAN_MANUAL, 0);
        assert.equal(zSnap.paymentsByMethod.THE, 20000);
        assert.equal(zSnap.riskMetrics.voidWasteCount, 0, 'Audit_Logs từ BRANCH_A1 KHÔNG được lọt vào Z-Report BRANCH_E2E');
        assert.equal(zSnap.riskMetrics.voidWasteValue, 0);

        // Kiểm tra EOD Reconciliation theo ca & branch -> webhookMatchedTotal = 40,000, bankVariance = 0, unmatched = 0 (loại bỏ 99k CN1)
        const eodRes = await withTenantTx(pool, TENANT_ID, (client) =>
            computeEndOfDayReconciliation(client, { tenantId: TENANT_ID, maCaThuNgan: caE2E })
        );
        assert.equal(eodRes.bankReconciliation.posBankAutoWebhook, 40000);
        assert.equal(eodRes.bankReconciliation.variance, 0);
        assert.equal(eodRes.bankReconciliation.webhookUnmatchedCount, 0);

        // 7. Tính P&L qua refreshDailyBranchFinancialSummary & đối soát với GET /api/baocao/dashboard?branchId=BRANCH_E2E
        const today = todayVN();
        const bdaySummary = await withTenantTx(pool, TENANT_ID, (client) =>
            refreshDailyBranchFinancialSummary(client, {
                tenantId: TENANT_ID,
                branchId: BRANCH_E2E,
                businessDate: today,
            })
        );

        const dash = await api(baseUrl, 'GET', `/api/baocao/dashboard?tuNgay=${today}&denNgay=${today}&branchId=${BRANCH_E2E}`, mgrToken);
        assert.equal(dash.status, 200, dash.text);

        // Tính tay đối soát chuẩn từng đồng:
        //   Đơn 1 sau hoàn KCT: còn 1x spLatte + tpPearl (60k, COGS 30k+3k=33k) + Combo (75k, COGS 30k+10k=40k) -> thu còn = 135,000đ, COGS = 73,000đ
        //   Đơn 2 sau đổi món: 1x spLatte + tpPearl (60k, COGS 30k+3k=33k) -> thu = 60,000đ, COGS = 33,000đ
        //   Tổng thu sau hoàn/đổi = 195,000đ; Tổng COGS (Món + Topping) = 73,000 + 33,000 = 106,000đ
        const expectedTax = await withTenantTx(pool, TENANT_ID, async (client) => {
            const r = await client.query(
                `SELECT COALESCE(SUM(tienthuevat), 0) AS vat FROM public.hoadon WHERE mahoadon = ANY($1::text[])`,
                [[String(hd1Id), String(hd2Id)]]
            );
            return Math.round(Number(r.rows[0].vat) * 100) / 100;
        });
        const expectedNetSalesExclVat = Math.round((195000 - expectedTax) * 100) / 100;
        const expectedCogsWithTopping = 106000;
        const expectedGrossProfit = Math.round((expectedNetSalesExclVat - expectedCogsWithTopping) * 100) / 100;

        assert.equal(bdaySummary.taxTotal, expectedTax, 'P&L taxTotal phải khớp tổng TienThueVAT của các hóa đơn');
        assert.equal(bdaySummary.netSales, expectedNetSalesExclVat, 'P&L netSales phải ĐÃ TRỪ VAT');
        assert.equal(bdaySummary.cogsTotal, expectedCogsWithTopping, 'P&L cogsTotal phải CỘNG ĐỦ Giá vốn Topping');
        assert.equal(bdaySummary.grossProfit, expectedGrossProfit, 'P&L grossProfit phải khớp');

        // Kiểm tra Dashboard khớp 100% P&L!
        assert.equal(dash.json.tongQuan.tongDoanhThu, bdaySummary.netSales, 'Dashboard tongDoanhThu phải khớp P&L netSales 100%');
        assert.equal(dash.json.tongQuan.tongGiaVon, bdaySummary.cogsTotal, 'Dashboard tongGiaVon phải khớp P&L cogsTotal 100%');
        assert.equal(dash.json.tongQuan.loiNhuanGop, bdaySummary.grossProfit, 'Dashboard loiNhuanGop phải khớp P&L grossProfit 100%');

        // Tổng paymentBreakdown (đã trừ hoàn 30k) phải khớp đúng tổng tiền thực thu sau hoàn (195,000đ)
        const totalPayBreakdown = Object.values(bdaySummary.paymentBreakdown || {}).reduce((s, v) => s + Number(v || 0), 0);
        assert.equal(totalPayBreakdown, 195000, 'Tổng paymentBreakdown phải trừ order_refunds (165k - 30k + 40k + 20k = 195k)');

        // Kiểm tra ADJUSTMENT_INCREASE đã được tạo cho swap +20,000đ ở Đơn 2
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const swAdj = await client.query(
                `SELECT invoice_type, total_amount FROM public.einvoices WHERE tenant_id = $1 AND ma_hoa_don = $2 AND invoice_type = 'ADJUSTMENT_INCREASE'`,
                [TENANT_ID, String(hd2Id)]
            );
            assert.equal(swAdj.rows.length, 1, 'Item swap tăng tiền sau HĐĐT ISSUED phải sinh ADJUSTMENT_INCREASE');
            assert.equal(Number(swAdj.rows[0].total_amount), 20000);
        });
    });
});
