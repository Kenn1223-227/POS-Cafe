'use strict';

/**
 * Batch 3.4 — Real Execution Integration Test Suite (app_runtime NOBYPASSRLS + Redis + PG + HTTP)
 *
 * Bao phủ đầy đủ 8 mã lỗi:
 *   - FS-075 (A3-011): NĐ 123/2020 HĐĐT (OriginalInvoiceNo + dòng hàng + hoàn tiền 8%/10% + PhiDongGoi + /tax/categories PG 22007)
 *   - FS-076 (A3-012): Zalo ZNS Outbox 3 pha (HTTP ngoài DB Tx, Token riêng theo Tenant, chặn providerMode từ client)
 *   - FS-082 (A3-025): Điều 57 NĐ 145/2020 (OT đêm 210%/270%/390%), tính lương gộp OT + Tip, hourly labor branch filter
 *   - FS-083 (A3-026): Whitelist permissionsOverride, thu hồi phiên tức thì khi hạ quyền, fn_contact_exists cô lập Tenant
 *   - FS-084 (A3-027): Tip Pool 409 khi chia đè DISTRIBUTED, OT dùng lương DB + Audit_Logs
 *   - FS-085 (A3-028): Khuyến mãi dinhDangNgaySql VN, check ngày, Audit_Logs, ap-uu-dai VAT/Total/Version & Happy Hour counter
 *   - FS-086 (A3-029): NĐ 13/2023 CRM Rate Limit GET /api/khachhang & chống tạo trùng SĐT chuẩn hóa
 *   - FS-091 (A4-014): Mặc định ZaloOptIn = FALSE, tách ZNS_RECEIPT vs MARKETING_PROMO, ẩn danh PII sạch 4 bảng, che SĐT Aggregator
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

if (!RUNTIME_DB_URL) throw new Error('[Batch3.4] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch3.4] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.REDIS_URL = REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch3_4_suite_0001';
}

const Redis = require('ioredis');
const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const redisCluster = require('../../modules/redisCluster');
const {
    MisaMeInvoiceAdapter,
    ViettelSInvoiceAdapter,
    applyMixedRateTaxToOrder,
    issueEInvoiceForOrder,
    createAdjustmentDecreaseOnRefund,
    dispatchSingleEInvoice,
} = require('../../modules/vnTaxAndEInvoiceService');
const {
    upsertTenantZnsConfig,
    enqueueZnsMessage,
    claimZnsOutboxBatch,
    dispatchZnsHttpOutsideTx,
    finalizeZnsOutboxBatch,
} = require('../../modules/priceBookAndZnsService');
const {
    calculateVietnamOvertimePay,
    getHourlySalesVsLabor,
} = require('../../modules/hrPayrollTipsService');
const {
    dinhDangNgaySql,
} = require('../../modules/promotionAndPinService');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
const TENANT_A = `T_B34A_${RUN_TAG}`;
const TENANT_B = `T_B34B_${RUN_TAG}`;
const BRANCH_A1 = `${TENANT_A}_CN01`;
const BRANCH_A2 = `${TENANT_A}_CN02`;
const SLUG_A = `slug-b34a-${RUN_TAG.toLowerCase()}`;
const SLUG_B = `slug-b34b-${RUN_TAG.toLowerCase()}`;
const PASS_COMMON = 'StaffPass@B34!';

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

describe('Batch 3.4 — NĐ 123/2020 E-Invoice, ZNS Isolation, NĐ 145/2020 HR, Promotions & NĐ 13/2023 CRM', () => {
    let migPool;
    let redisProbe;
    let baseUrl;

    const mgrAUser = `mgra_${RUN_TAG.toLowerCase()}`;
    const cshA1User = `csa1_${RUN_TAG.toLowerCase()}`;
    const cshA2User = `csa2_${RUN_TAG.toLowerCase()}`;
    const brsBUser = `brsb_${RUN_TAG.toLowerCase()}`;

    const mgrAId = `MGRA_${RUN_TAG}`;
    const cshA1Id = `CSA1_${RUN_TAG}`;
    const cshA2Id = `CSA2_${RUN_TAG}`;
    const brsBId = `BRSB_${RUN_TAG}`;

    const spVat8 = `SP8_${RUN_TAG}`;
    const spVat10 = `SP10_${RUN_TAG}`;
    const banA1 = `BANA1_${RUN_TAG}`;

    let mgrAToken;
    let cshA1Token;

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
            einvoice: true,
            vietqr_webhook: true,
            aggregator_hub: true,
            horizontal_fnb: true,
            audit_logs: true,
            crm_tiers: true,
            hr_advanced: true,
            zalo_zns: true,
        });

        await migPool.query(
            `INSERT INTO public.tenants
                (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES
                ($1, $3, 'Quán B34 A', $4, 'PRO', 'ACTIVE', now() + interval '30 days', $6::jsonb),
                ($2, $5, 'Quán B34 B', $7, 'PRO', 'ACTIVE', now() + interval '30 days', $6::jsonb)
             ON CONFLICT (tenantid) DO UPDATE
                SET featureflags = EXCLUDED.featureflags`,
            [TENANT_A, TENANT_B, `B4A${RUN_TAG.slice(0, 4)}`, SLUG_A, `B4B${RUN_TAG.slice(0, 4)}`, flags, SLUG_B]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai)
             VALUES
                ($1, $3, 'CN01', 'Chi nhánh A1', 'DEFAULT', TRUE, 'ACTIVE'),
                ($2, $3, 'CN02', 'Chi nhánh A2', 'DEFAULT', FALSE, 'ACTIVE')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A1, BRANCH_A2, TENANT_A]
        );

        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, email, sodienthoai, matkhauhash, mucluonggio, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'QL A', $2, $3, '0901112221', $4, 60000, 1, TRUE, $5, $6),
                    ($7, 'Thu ngân A1', $8, NULL, NULL, $4, 50000, 4, TRUE, $5, $6),
                    ($9, 'Thu ngân A2', $10, NULL, NULL, $4, 40000, 4, TRUE, $5, $11)`,
                [
                    mgrAId, mgrAUser, `shared_${RUN_TAG.toLowerCase()}@b34.test`, pwHash, TENANT_A, BRANCH_A1,
                    cshA1Id, cshA1User,
                    cshA2Id, cshA2User, BRANCH_A2,
                ]
            );
        });

        await withTenantTx(pool, TENANT_B, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, mucluonggio, vaitro, trangthailamviec, tenantid)
                 VALUES ($1, 'NV B', $2, $3, 35000, 2, TRUE, $4)`,
                [brsBId, brsBUser, pwHash, TENANT_B]
            );
        });

        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.ban (maban, tenban, khuvuc, succhua, trangthai, daxoa, tenantid, branchid)
                 VALUES ($1, 'Bàn B34-1', 'T1', 4, 1, FALSE, $2, $3)`,
                [banA1, TENANT_A, BRANCH_A1]
            );
            await client.query(
                `INSERT INTO public.sanpham (mamon, tenmon, nhommon, dangkinhdoanh, tamhet, tenantid, tax_category_code)
                 VALUES
                    ($1, 'Latte B34 8%', 'Cà phê', TRUE, FALSE, $3, 'VAT_8_FB'),
                    ($2, 'Bia Thủ Công 10%', 'Đồ uống có cồn', TRUE, FALSE, $3, 'VAT_10_STD')`,
                [spVat8, spVat10, TENANT_A]
            );
            await client.query(
                `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
                 VALUES ($1, 'M', 54000), ($2, 'M', 110000)`,
                [spVat8, spVat10]
            );
        });

        const login = async (tenDangNhap) => {
            const r = await api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap, matKhau: PASS_COMMON });
            assert.equal(r.status, 200, r.text);
            return r.json.token;
        };
        mgrAToken = await login(mgrAUser);
        cshA1Token = await login(cshA1User);

        // Mở ca tại CN01
        const openRes = await api(baseUrl, 'POST', '/api/ca/mo', cshA1Token, { tienMatDauCa: 0, branchId: BRANCH_A1 });
        assert.equal(openRes.status, 201, openRes.text);
    });

    after(async () => {
        try {
            if (migPool) {
                await migPool.query(`DELETE FROM public.tenants WHERE tenantid = ANY($1::text[])`, [[TENANT_A, TENANT_B]]).catch(() => {});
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

    it('[FS-075 / A3-011] HĐĐT hỗn hợp 8%/10% + PhiDongGoi, OriginalInvoiceNo + dòng hàng hoàn tiền & validation /tax/categories', async () => {
        // 1. /api/tax/categories không được crash PG 22007 và chặn isKct với vatRate != 0
        const badDate = await api(baseUrl, 'POST', '/api/tax/categories', mgrAToken, {
            code: 'VAT_BAD_DATE',
            name: 'Sai ngày',
            vatRate: 8,
            effectiveFrom: '2026-99-99',
        });
        assert.equal(badDate.status, 400, badDate.text);

        const badKct = await api(baseUrl, 'POST', '/api/tax/categories', mgrAToken, {
            code: 'KCT_BAD',
            name: 'KCT nhưng VAT 10',
            vatRate: 10,
            isKct: true,
            effectiveFrom: todayVN(),
        });
        assert.equal(badKct.status, 400, badKct.text);

        const goodCat = await api(baseUrl, 'POST', '/api/tax/categories', mgrAToken, {
            code: `KCT_${RUN_TAG}`,
            name: 'Không chịu thuế test',
            vatRate: 0,
            isKct: true,
            effectiveFrom: todayVN(),
        });
        assert.equal(goodCat.status, 201, goodCat.text);

        // 2. Hóa đơn hỗn hợp 8% (54.000đ) + 10% (110.000đ) + PhiDongGoi (10.800đ, INCLUDED) = 174.800đ
        let maHoaDon;
        let mact8;
        let mact10;
        await withTenantTx(pool, TENANT_A, async (client) => {
            const hdIns = await client.query(
                `INSERT INTO public.hoadon
                    (manv, trangthaitt, tongtien, phidonggoi, cachtinhthue, buoc_lam_tron, thanhtien, tongtienthanhtoan, tenantid, branchid, loaidonhang)
                 VALUES ($1, 0, 164000, 10800, 'INCLUDED', 0, 0, 0, $2, $3, 'MANG_DI')
                 RETURNING mahoadon`,
                [mgrAId, TENANT_A, BRANCH_A1]
            );
            maHoaDon = hdIns.rows[0].mahoadon;

            const c8 = await client.query(
                `INSERT INTO public.chitiethoadon (mahoadon, mamon, kichthuoc, soluong, dongia, trangthaiphache)
                 VALUES ($1, $2, 'M', 1, 54000, 'DaPhucVu') RETURNING macthd`,
                [maHoaDon, spVat8]
            );
            mact8 = c8.rows[0].macthd;

            const c10 = await client.query(
                `INSERT INTO public.chitiethoadon (mahoadon, mamon, kichthuoc, soluong, dongia, trangthaiphache)
                 VALUES ($1, $2, 'M', 1, 110000, 'DaPhucVu') RETURNING macthd`,
                [maHoaDon, spVat10]
            );
            mact10 = c10.rows[0].macthd;

            const taxRes = await applyMixedRateTaxToOrder(client, { tenantId: TENANT_A, maHoaDon });
            // 8%: (54000 + 10800) = 64800 -> base 60000, vat 4800; 10%: 110000 -> base 100000, vat 10000
            assert.equal(taxRes.grandTotal, 174800);
            assert.equal(taxRes.totalTax, 14800);
            assert.ok(taxRes.eInvoiceItems.some((it) => it.maMon === 'PHI_DONG_GOI' && it.lineAmount === 10800));

            const hdAfter = await client.query(
                `SELECT tienthuevat, tongtienthanhtoan FROM public.hoadon WHERE mahoadon = $1`,
                [maHoaDon]
            );
            assert.equal(Number(hdAfter.rows[0].tienthuevat), 14800);
            assert.equal(Number(hdAfter.rows[0].tongtienthanhtoan), 174800);

            // Đánh dấu đã thanh toán để phát hành HĐĐT gốc
            await client.query(`UPDATE public.hoadon SET trangthaitt = 1, lifecycle_status = 'PAID' WHERE mahoadon = $1`, [maHoaDon]);
        });

        const origIssued = await withTenantTx(pool, TENANT_A, async (client) =>
            issueEInvoiceForOrder(client, {
                tenantId: TENANT_A,
                branchId: BRANCH_A1,
                maHoaDon,
                provider: 'MOCK',
                immediate: true,
            })
        );
        assert.equal(origIssued.status, 'ISSUED');
        assert.ok(origIssued.invoice_number);
        assert.ok(Array.isArray(origIssued.items_json) && origIssued.items_json.length === 3);

        // 3. Tạo HĐĐT điều chỉnh giảm cho đơn hoàn hỗn hợp (cả 8% và 10%)
        const adjQueued = await withTenantTx(pool, TENANT_A, async (client) =>
            createAdjustmentDecreaseOnRefund(client, {
                tenantId: TENANT_A,
                branchId: BRANCH_A1,
                maHoaDon,
                refundAmount: 164000,
                refundedItems: [
                    { maCTHD: mact8, maMon: spVat8, soLuong: 1, donGia: 54000, thanhTien: 54000 },
                    { maCTHD: mact10, maMon: spVat10, soLuong: 1, donGia: 110000, thanhTien: 110000 },
                ],
                reason: 'Hoàn test hỗn hợp 8% + 10%',
            })
        );
        assert.equal(adjQueued.invoice_type, 'ADJUSTMENT_DECREASE');
        assert.equal(adjQueued.parent_einvoice_id, origIssued.id);
        assert.equal(Number(adjQueued.total_amount), -164000);
        assert.equal(Number(adjQueued.total_tax), -14000);
        assert.equal(Number(adjQueued.total_before_tax), -150000);
        assert.equal(adjQueued.tax_breakdown_json.length, 2);
        assert.equal(adjQueued.items_json.length, 2);

        // Kiểm tra payload MISA & Viettel mang đủ OriginalInvoiceNo + danh sách dòng hàng
        const misaPayload = new MisaMeInvoiceAdapter({ appId: 'APP', taxCode: '0101', token: 'TK' }).buildPayload(
            {
                lookupCode: adjQueued.lookup_code,
                parentInvoiceNumber: origIssued.invoice_number,
                items: adjQueued.items_json,
                taxBreakdown: adjQueued.tax_breakdown_json,
                totalBeforeTax: Number(adjQueued.total_before_tax),
                totalTax: Number(adjQueued.total_tax),
                totalAmount: Number(adjQueued.total_amount),
            },
            'ADJUSTMENT_DECREASE'
        );
        assert.equal(misaPayload.OriginalInvoiceNo, origIssued.invoice_number);
        assert.equal(misaPayload.InvoiceDetails.length, 2);

        const viettelPayload = new ViettelSInvoiceAdapter({ taxCode: '0101', username: 'u', password: 'p' }).buildPayload(
            {
                lookupCode: adjQueued.lookup_code,
                parentInvoiceNumber: origIssued.invoice_number,
                items: adjQueued.items_json,
                taxBreakdown: adjQueued.tax_breakdown_json,
                totalBeforeTax: Number(adjQueued.total_before_tax),
                totalTax: Number(adjQueued.total_tax),
                totalAmount: Number(adjQueued.total_amount),
            },
            '5'
        );
        assert.equal(viettelPayload.generalInvoiceInfo.originalInvoiceId, origIssued.invoice_number);
        assert.equal(viettelPayload.itemInfo.length, 2);

        const adjIssued = await withTenantTx(pool, TENANT_A, async (client) =>
            dispatchSingleEInvoice(client, adjQueued, 'MOCK')
        );
        assert.equal(adjIssued.status, 'ISSUED');
    });

    it('[FS-076 / A3-012] Zalo ZNS Worker chạy HTTP ngoài DB Tx, cô lập Token từng Tenant & chặn client ép providerMode', async () => {
        // 1. Endpoint từ chối client truyền providerMode override -> 403
        const overrideRes = await api(baseUrl, 'POST', '/api/zns/outbox/process', mgrAToken, {
            limit: 10,
            providerMode: 'live',
        });
        assert.equal(overrideRes.status, 403, overrideRes.text);
        assert.equal(overrideRes.json?.code, 'PROVIDER_OVERRIDE_FORBIDDEN');

        // 2. Tạo khách hàng & cấp quyền ZNS_RECEIPT tại TENANT_A, cấu hình token riêng cho TENANT_A
        const khPhone = `0987${RUN_TAG.replace(/[^0-9]/g, '').padEnd(6, '7').slice(0, 6)}`;
        const mkKh = await api(baseUrl, 'POST', '/api/khachhang', mgrAToken, { tenKH: 'Khách ZNS', soDienThoai: khPhone });
        assert.equal(mkKh.status, 201, mkKh.text);
        const maKHA = mkKh.json.khachHang.maKH;

        const consentRes = await api(baseUrl, 'POST', `/api/crm/customers/${maKHA}/consent`, mgrAToken, {
            channel: 'POS_COUNTER',
            purpose: 'ZNS_RECEIPT',
            granted: true,
        });
        assert.equal(consentRes.status, 201, consentRes.text);

        await withTenantTx(pool, TENANT_A, async (client) => {
            await upsertTenantZnsConfig(client, {
                tenantId: TENANT_A,
                providerMode: 'live',
                oaId: 'OA_A',
                accessToken: 'TOKEN_RIENG_TENANT_A',
            });
            await enqueueZnsMessage(client, {
                tenantId: TENANT_A,
                maKh: maKHA,
                phone: khPhone,
                templateId: 'TPL_RECEIPT',
                purpose: 'ZNS_RECEIPT',
            });
        });

        // TENANT_B không cấu hình token riêng, dù process.env.ZNS_ACCESS_TOKEN tồn tại cũng KHÔNG được dùng ké
        const prevEnvToken = process.env.ZNS_ACCESS_TOKEN;
        process.env.ZNS_ACCESS_TOKEN = 'GLOBAL_ENV_TOKEN_DO_NOT_SHARE';
        try {
            const claimB = await withTenantTx(pool, TENANT_B, (client) =>
                claimZnsOutboxBatch(client, { tenantId: TENANT_B, limit: 5 })
            );
            assert.equal(claimB.znsConfig.accessToken, '', 'Tenant B không được kế thừa ZNS_ACCESS_TOKEN toàn cục!');

            // Tx 1: Claim hàng đợi trên TENANT_A -> nhả transaction hoàn toàn
            const claimA = await withTenantTx(pool, TENANT_A, (client) =>
                claimZnsOutboxBatch(client, { tenantId: TENANT_A, limit: 10 })
            );
            assert.equal(claimA.dispatchable.length, 1);
            assert.equal(claimA.dispatchable[0].status, 'SENDING');

            // Tx 2 (NGOÀI DB Tx): kiểm tra access_token gửi đi là TOKEN_RIENG_TENANT_A & không giữ DB tx
            let capturedHeaderToken = null;
            const dispatched = await dispatchZnsHttpOutsideTx(claimA.dispatchable, claimA.znsConfig, {
                fetchImpl: async (_url, opts) => {
                    capturedHeaderToken = opts.headers.access_token;
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ error: 0, data: { msg_id: `MSG_A_${RUN_TAG}` } }),
                    };
                },
            });
            assert.equal(capturedHeaderToken, 'TOKEN_RIENG_TENANT_A');

            // Tx 3: Chốt kết quả
            const summary = await withTenantTx(pool, TENANT_A, (client) =>
                finalizeZnsOutboxBatch(client, {
                    tenantId: TENANT_A,
                    skippedResults: claimA.skippedResults,
                    outcomes: dispatched.outcomes,
                    mode: dispatched.mode,
                })
            );
            assert.equal(summary.sent, 1);
            assert.equal(summary.results[0].provider_msg_id, `MSG_A_${RUN_TAG}`);
        } finally {
            if (prevEnvToken === undefined) delete process.env.ZNS_ACCESS_TOKEN;
            else process.env.ZNS_ACCESS_TOKEN = prevEnvToken;
        }
    });

    it('[FS-082 & FS-084 / A3-025, A3-027] Công thức OT đêm 210%/270%/390%, chống giả rate, Tip Pool lock & gộp lương + Labor branch', async () => {
        // 1. Công thức Điều 57 NĐ 145/2020/NĐ-CP
        const otWeekday = calculateVietnamOvertimePay({ baseHourlyRate: 100000, otHours: 2, dayType: 'WEEKDAY', nightHours: 2 });
        assert.equal(otWeekday.totalPay, 420000, 'OT đêm ngày thường phải = 210%');

        const otWeekend = calculateVietnamOvertimePay({ baseHourlyRate: 100000, otHours: 2, dayType: 'WEEKEND', nightHours: 2 });
        assert.equal(otWeekend.totalPay, 540000, 'OT đêm ngày nghỉ phải = 270%');

        const otHoliday = calculateVietnamOvertimePay({ baseHourlyRate: 100000, otHours: 2, dayType: 'HOLIDAY', nightHours: 2 });
        assert.equal(otHoliday.totalPay, 780000, 'OT đêm ngày lễ phải = 390%');

        const workDay = todayVN();
        // 2. POST /api/hr/ot-logs: client gửi láo baseHourlyRate=9999999 -> backend phải lấy DB 50000đ của cshA1Id + ghi Audit_Logs
        const otRes = await api(baseUrl, 'POST', '/api/hr/ot-logs', mgrAToken, {
            maNV: cshA1Id,
            branchId: BRANCH_A1,
            workDate: workDay,
            dayType: 'WEEKEND',
            otHours: 2,
            nightHours: 2,
            baseHourlyRate: 9999999,
            note: 'Test OT NĐ 145',
        });
        assert.equal(otRes.status, 201, otRes.text);
        assert.equal(Number(otRes.json.log.base_hourly_rate), 50000);
        // 50,000 * 2 * 270% = 270,000đ (ot_pay = 200,000 + night_allowance = 70,000)
        assert.equal(Number(otRes.json.log.ot_pay), 200000);
        assert.equal(Number(otRes.json.log.night_allowance), 70000);

        // 3. Tip Pool: tạo OPEN rồi distribute -> 409 nếu distribute lần 2; chặn maNV thuộc Tenant khác
        const poolRes = await api(baseUrl, 'POST', '/api/hr/tip-pools', mgrAToken, {
            branchId: BRANCH_A1,
            businessDate: workDay,
            source: 'CASH_JAR',
            totalAmount: 100000,
            allocationMethod: 'EQUAL',
        });
        assert.equal(poolRes.status, 201, poolRes.text);
        const tipPoolId = poolRes.json.entry.id;

        const badTip = await api(baseUrl, 'POST', `/api/hr/tip-pools/${tipPoolId}/distribute`, mgrAToken, {
            participants: [{ maNV: brsBId, hoursWorked: 8 }],
        });
        assert.equal(badTip.status, 400, badTip.text);
        assert.equal(badTip.json?.code, 'INVALID_TIP_PARTICIPANT');

        const okTip = await api(baseUrl, 'POST', `/api/hr/tip-pools/${tipPoolId}/distribute`, mgrAToken, {
            participants: [{ maNV: cshA1Id, hoursWorked: 8 }],
        });
        assert.equal(okTip.status, 200, okTip.text);

        const reDistribute = await api(baseUrl, 'POST', `/api/hr/tip-pools/${tipPoolId}/distribute`, mgrAToken, {
            participants: [{ maNV: cshA1Id, hoursWorked: 8 }],
        });
        assert.equal(reDistribute.status, 409, reDistribute.text);
        assert.equal(reDistribute.json?.code, 'TIP_POOL_ALREADY_DISTRIBUTED');

        // Kiểm tra Audit_Logs cho Tip Pool & OT
        await withTenantTx(pool, TENANT_A, async (client) => {
            const au = await client.query(
                `SELECT hanhdong FROM public.audit_logs
                  WHERE COALESCE(tenantid, 'DEFAULT') = $1
                    AND hanhdong IN ('OVERTIME_LOG_CREATED', 'TIP_POOL_DISTRIBUTED')`,
                [TENANT_A]
            );
            const actions = new Set(au.rows.map((r) => r.hanhdong));
            assert.ok(actions.has('OVERTIME_LOG_CREATED'));
            assert.ok(actions.has('TIP_POOL_DISTRIBUTED'));
        });

        // 4. GET /api/nhansu/tinhluong phải cộng đủ OT (270k) + Tip (100k) vào tổng lương cshA1Id
        const payrollRes = await api(
            baseUrl,
            'GET',
            `/api/nhansu/tinhluong?tuNgay=${workDay}&denNgay=${workDay}`,
            mgrAToken
        );
        assert.equal(payrollRes.status, 200, payrollRes.text);
        const cshRow = payrollRes.json.bangLuong.find((x) => x.maNV === cshA1Id);
        assert.ok(cshRow, 'Phải có dòng lương của cshA1Id');
        assert.equal(cshRow.tongTienOT, 270000);
        assert.equal(cshRow.tongTienTip, 100000);
        assert.equal(cshRow.tongLuong, cshRow.luongCoBan + 270000 + 100000);

        // 5. getHourlySalesVsLabor lọc đúng branchId ở ChamCong
        await withTenantTx(pool, TENANT_A, async (client) => {
            const pc2 = await client.query(
                `INSERT INTO public.phanca (manv, ngaylam, maca, tenantid)
                 VALUES ($1, $2::date, 'CA_SANG', $3) RETURNING maphanca`,
                [cshA2Id, workDay, TENANT_A]
            );
            await client.query(
                `INSERT INTO public.chamcong (maphanca, manv, thoigiancheckin, thoigiancheckout, giovaothucte, giorathucte)
                 VALUES ($1, $2, ($3 || ' 08:00:00+07')::timestamptz, ($3 || ' 12:00:00+07')::timestamptz, ($3 || ' 08:00:00+07')::timestamptz, ($3 || ' 12:00:00+07')::timestamptz)`,
                [pc2.rows[0].maphanca, cshA2Id, workDay]
            );
        });
        const laborA1 = await withTenantTx(pool, TENANT_A, (client) =>
            getHourlySalesVsLabor(client, { tenantId: TENANT_A, branchId: BRANCH_A1, fromDate: workDay, toDate: workDay })
        );
        assert.equal(laborA1.summary.totalLaborCost, 0, 'Labor CN01 không được gộp công nhân viên CN02!');
    });

    it('[FS-083 / A3-026] Whitelist permissionsOverride, thu hồi phiên khi hạ quyền & fn_contact_exists cô lập Tenant', async () => {
        // 1. Whitelist permissionsOverride
        const badKey = await api(baseUrl, 'PUT', `/api/nhansu/nhanvien/${cshA1Id}/quyen`, mgrAToken, {
            permissionsOverride: { 'hack.superadmin': true },
        });
        assert.equal(badKey.status, 400, badKey.text);
        assert.equal(badKey.json?.code, 'INVALID_PERMISSION_KEY');

        // 2. Nâng Ca trưởng rồi hạ quyền -> JWT đang giữ phải lập tức bị 401
        const upRes = await api(baseUrl, 'PUT', `/api/nhansu/nhanvien/${cshA1Id}/quyen`, mgrAToken, {
            isShiftSupervisor: true,
        });
        assert.equal(upRes.status, 200, upRes.text);

        const beforeRevoke = await api(baseUrl, 'GET', '/api/ban', cshA1Token);
        assert.equal(beforeRevoke.status, 200);

        const downRes = await api(baseUrl, 'PUT', `/api/nhansu/nhanvien/${cshA1Id}/quyen`, mgrAToken, {
            isShiftSupervisor: false,
        });
        assert.equal(downRes.status, 200, downRes.text);

        const afterRevoke = await api(baseUrl, 'GET', '/api/ban', cshA1Token);
        assert.equal(afterRevoke.status, 401, 'Token cũ của nhân viên vừa bị hạ quyền phải bị thu hồi tức thì!');

        // Đăng nhập lại token mới để không ảnh hưởng bước sau
        const relog = await api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: cshA1User, matKhau: PASS_COMMON });
        assert.equal(relog.status, 200);
        cshA1Token = relog.json.token;

        // 3. fn_contact_exists cô lập chặt theo Tenant
        const emailA = `shared_${RUN_TAG.toLowerCase()}@b34.test`;
        const noTenantProbe = await migPool.query(
            `SELECT email_exists, phone_exists FROM public.fn_contact_exists($1, $2, NULL)`,
            [emailA, '0901112221']
        );
        assert.equal(noTenantProbe.rows[0].email_exists, false);
        assert.equal(noTenantProbe.rows[0].phone_exists, false);

        const crossTenantProbe = await migPool.query(
            `SELECT email_exists, phone_exists FROM public.fn_contact_exists($1, $2, $3)`,
            [emailA, '0901112221', TENANT_B]
        );
        assert.equal(crossTenantProbe.rows[0].email_exists, false);
        assert.equal(crossTenantProbe.rows[0].phone_exists, false);

        const sameTenantProbe = await migPool.query(
            `SELECT email_exists, phone_exists FROM public.fn_contact_exists($1, $2, $3)`,
            [emailA, '0901112221', TENANT_A]
        );
        assert.equal(sameTenantProbe.rows[0].email_exists, true);
        assert.equal(sameTenantProbe.rows[0].phone_exists, true);
    });

    it('[FS-085 / A3-028] Khuyến mãi dinhDangNgaySql theo giờ VN, chặn khoảng ngày, Audit_Logs & hoàn trả lượt HAPPY_HOUR', async () => {
        // 1. 2026-05-01T20:00:00Z là 03:00 sáng ngày 2026-05-02 tại Việt Nam (+07)
        assert.equal(dinhDangNgaySql(new Date('2026-05-01T20:00:00.000Z')), '2026-05-02');

        // 2. tuNgay > denNgay -> 400
        const badRange = await api(baseUrl, 'POST', '/api/khuyenmai', mgrAToken, {
            maCode: `BAD_${RUN_TAG.slice(0, 6)}`,
            tenChuongTrinh: 'KM sai ngày',
            loaiKM: 'CODE',
            kieuGiam: 'FIXED',
            giaTriGiam: 10000,
            tuNgay: '2026-12-20',
            denNgay: '2026-12-10',
        });
        assert.equal(badRange.status, 400, badRange.text);

        // 3. Tạo Happy Hour không có MaCode + đơn hàng + áp ưu đãi + gỡ ưu đãi kiểm tra counter + Version + VAT/Total
        const hhRes = await api(baseUrl, 'POST', '/api/khuyenmai', mgrAToken, {
            tenChuongTrinh: 'Happy Hour B34',
            loaiKM: 'HAPPY_HOUR',
            kieuGiam: 'FIXED',
            giaTriGiam: 10000,
            khungGioTu: '00:00',
            khungGioDen: '23:59',
            gioiHanLuotDung: 5,
        });
        assert.equal(hhRes.status, 201, hhRes.text);
        const hhId = hhRes.json.khuyenMai.id;

        let maHdKm;
        await withTenantTx(pool, TENANT_A, async (client) => {
            const ins = await client.query(
                `INSERT INTO public.hoadon
                    (manv, trangthaitt, tongtien, cachtinhthue, thuevatphantram, thanhtien, tongtienthanhtoan, version, tenantid, branchid, loaidonhang)
                 VALUES ($1, 0, 54000, 'EXCLUDED', 8, 58320, 58320, 1, $2, $3, 'TAI_QUAN')
                 RETURNING mahoadon`,
                [mgrAId, TENANT_A, BRANCH_A1]
            );
            maHdKm = ins.rows[0].mahoadon;
            await client.query(
                `INSERT INTO public.chitiethoadon (mahoadon, mamon, kichthuoc, soluong, dongia, trangthaiphache)
                 VALUES ($1, $2, 'M', 1, 54000, 'DaPhucVu')`,
                [maHdKm, spVat8]
            );
        });

        const applyRes = await api(baseUrl, 'POST', `/api/order/${maHdKm}/ap-uu-dai`, cshA1Token, {
            tuDongHappyHour: true,
            expectedVersion: 1,
        });
        assert.equal(applyRes.status, 200, applyRes.text);
        assert.equal(applyRes.json.uuDai.tienGiamKM, 10000);
        // Sau giảm: 54000 - 10000 = 44000; VAT 8% EXCLUDED = 3520 -> tổng = 47520; Version = 2
        assert.equal(applyRes.json.hoaDon.version, 2);
        assert.equal(Math.round(applyRes.json.hoaDon.tienThueVAT), 3520);

        const removeRes = await api(baseUrl, 'POST', `/api/order/${maHdKm}/ap-uu-dai`, cshA1Token, {
            goBo: true,
            expectedVersion: 2,
        });
        assert.equal(removeRes.status, 200, removeRes.text);
        assert.equal(removeRes.json.hoaDon.version, 3);

        await withTenantTx(pool, TENANT_A, async (client) => {
            const km = await client.query(`SELECT soluotdadung FROM public.khuyenmai WHERE id = $1`, [hhId]);
            assert.equal(Number(km.rows[0].soluotdadung), 0, 'Lượt dùng HAPPY_HOUR phải được hoàn trả về 0 khi gỡ ưu đãi!');
        });

        // 4. Đổi trạng thái & xóa KM phải ghi Audit_Logs
        const togRes = await api(baseUrl, 'PUT', `/api/khuyenmai/${hhId}/trangthai`, mgrAToken, { dangHoatDong: false });
        assert.equal(togRes.status, 200);
        const delRes = await api(baseUrl, 'DELETE', `/api/khuyenmai/${hhId}`, mgrAToken);
        assert.equal(delRes.status, 200);

        await withTenantTx(pool, TENANT_A, async (client) => {
            const au = await client.query(
                `SELECT hanhdong FROM public.audit_logs
                  WHERE tenantid = $1 AND madoituong = $2`,
                [TENANT_A, String(hhId)]
            );
            const acts = new Set(au.rows.map((x) => x.hanhdong));
            assert.ok(acts.has('PROMOTION_STATUS_CHANGED'));
            assert.ok(acts.has('PROMOTION_DELETED'));
        });
    });

    it('[FS-086 & FS-091 / A3-029, A4-014] ZaloOptIn=FALSE mặc định, tách Consent, Rate limit + Dedup CRM, che SĐT Aggregator & ẩn danh sạch 4 bảng', async () => {
        const suffix = RUN_TAG.replace(/[^0-9]/g, '').padEnd(4, '9').slice(-4);
        const phoneNorm = `091234${suffix}`;
        const phoneFormatted = `+84 912-34${suffix.slice(0, 2)}-${suffix.slice(2)}`;

        // 1. Tạo khách hàng mặc định ZaloOptIn = FALSE & MarketingOptIn = FALSE + chống tạo trùng
        const c1 = await api(baseUrl, 'POST', '/api/khachhang', mgrAToken, {
            tenKH: 'Nguyễn Văn NĐ13',
            soDienThoai: phoneNorm,
        });
        assert.equal(c1.status, 201, c1.text);
        const maKH = c1.json.khachHang.maKH;

        const c2 = await api(baseUrl, 'POST', '/api/khachhang', mgrAToken, {
            tenKH: 'Nguyễn Văn Trùng',
            soDienThoai: phoneFormatted,
        });
        assert.equal(c2.status, 200, c2.text);
        assert.equal(c2.json.existing, true);
        assert.equal(c2.json.khachHang.maKH, maKH);

        await withTenantTx(pool, TENANT_A, async (client) => {
            const k = await client.query(
                `SELECT zalooptin, marketingoptin FROM public.khachhang WHERE makh = $1`,
                [maKH]
            );
            assert.equal(k.rows[0].zalooptin, false, 'ZaloOptIn mặc định phải là FALSE!');
            assert.equal(k.rows[0].marketingoptin, false, 'MarketingOptIn mặc định phải là FALSE!');
        });

        // 2. Bật đồng thuận ZNS_RECEIPT -> MarketingOptIn vẫn FALSE (MARKETING_PROMO bị chặn khi chạy outbox)
        const znsGrant = await api(baseUrl, 'POST', `/api/crm/customers/${maKH}/consent`, mgrAToken, {
            channel: 'POS_COUNTER',
            purpose: 'ZNS_RECEIPT',
            granted: true,
        });
        assert.equal(znsGrant.status, 201, znsGrant.text);

        await withTenantTx(pool, TENANT_A, async (client) => {
            const k = await client.query(
                `SELECT zalooptin, marketingoptin FROM public.khachhang WHERE makh = $1`,
                [maKH]
            );
            assert.equal(k.rows[0].zalooptin, true);
            assert.equal(k.rows[0].marketingoptin, false);

            await assert.rejects(
                () =>
                    enqueueZnsMessage(client, {
                        tenantId: TENANT_A,
                        maKh: maKH,
                        phone: phoneNorm,
                        purpose: 'MARKETING_PROMO',
                        templateData: { secretName: 'Nguyễn Văn NĐ13' },
                    }),
                (err) => err.code === 'ZNS_CONSENT_REQUIRED'
            );

            // Enqueue tin ZNS_RECEIPT (đã có consent ở bước trên) để bước 4 kiểm chứng anonymize làm sạch Zalo_ZNS_Outbox
            await enqueueZnsMessage(client, {
                tenantId: TENANT_A,
                maKh: maKH,
                phone: phoneNorm,
                purpose: 'ZNS_RECEIPT',
                templateData: { secretName: 'Nguyễn Văn NĐ13' },
            });
        });

        // 3. Seed thêm PII ở DonQrChoDuyet & DonSanGiaoHang + kiểm tra GET /api/aggregators/orders che SĐT
        const maDonQr = `QR_${RUN_TAG}`;
        const maDonSan = `SAN_${RUN_TAG}`;
        await withTenantTx(pool, TENANT_A, async (client) => {
            await client.query(
                `INSERT INTO public.donqrchoduyet (madonqr, tenantid, maban, tenkhach, sodienthoaikhach, danhsachmon, tongtientamtinh, trangthai)
                 VALUES ($1, $2, $3, 'Nguyễn Văn NĐ13', $4, '[]'::jsonb, 50000, 'PENDING')`,
                [maDonQr, TENANT_A, banA1, phoneNorm]
            );
            await client.query(
                `INSERT INTO public.donsangiaohang (madonsan, tenantid, nentang, madonngoai, tenkhach, sodienthoai, trangthai, tongtienhang, doanhthuthucnhan, danhsachmon)
                 VALUES ($1, $2, 'GRABFOOD', $3, 'Nguyễn Văn NĐ13', $4, 'NEW', 50000, 37500, '[]'::jsonb)`,
                [maDonSan, TENANT_A, `GF_${RUN_TAG}`, phoneNorm]
            );
        });

        const aggList = await api(baseUrl, 'GET', '/api/aggregators/orders', cshA1Token);
        assert.equal(aggList.status, 200, aggList.text);
        const aggItem = aggList.json.orders.find((o) => o.maDonSan === maDonSan);
        assert.ok(aggItem);
        assert.ok(aggItem.soDienThoai.includes('***'), `SĐT trên Aggregator phải được che cho Thu ngân! Thực tế: ${aggItem.soDienThoai}`);

        // 4. Ẩn danh PII -> sạch trên ĐỦ 4 BẢNG (KhachHang, Zalo_ZNS_Outbox, DonQrChoDuyet, DonSanGiaoHang)
        const anonRes = await api(baseUrl, 'POST', `/api/crm/customers/${maKH}/anonymize`, mgrAToken, {
            lyDo: 'Test xóa PII 4 bảng theo NĐ 13/2023',
        });
        assert.equal(anonRes.status, 200, anonRes.text);
        assert.equal(anonRes.json.anonymized, true);
        assert.deepEqual(anonRes.json.tablesCleaned, ['KhachHang', 'Zalo_ZNS_Outbox', 'DonQrChoDuyet', 'DonSanGiaoHang']);

        await withTenantTx(pool, TENANT_A, async (client) => {
            const r1 = await client.query(
                `SELECT COALESCE(to_jsonb(khachhang)->>'tenkh', to_jsonb(khachhang)->>'hoten') AS tenkh,
                        sodienthoai, zalooptin, marketingoptin, anonymized_at
                   FROM public.khachhang WHERE makh = $1`,
                [maKH]
            );
            assert.ok(r1.rows[0].anonymized_at);
            assert.equal(r1.rows[0].tenkh, 'Khách hàng đã ẩn danh');
            assert.equal(r1.rows[0].zalooptin, false);
            assert.equal(r1.rows[0].marketingoptin, false);
            assert.ok(String(r1.rows[0].sodienthoai).startsWith('ANON-'));

            const r2 = await client.query(`SELECT sodienthoai, phone, template_data FROM public.zalo_zns_outbox WHERE COALESCE(NULLIF(tenant_id, ''), tenantid) = $1 AND (makh = $2 OR ma_kh = $2)`, [TENANT_A, maKH]);
            for (const row of r2.rows) {
                assert.ok(String(row.phone || row.sodienthoai).startsWith('ANON-'), 'Zalo_ZNS_Outbox phải bị xóa SĐT thật!');
                assert.equal(row.template_data?.anonymized, true);
            }

            const r3 = await client.query(`SELECT tenkhach, sodienthoaikhach FROM public.donqrchoduyet WHERE madonqr = $1`, [maDonQr]);
            assert.equal(r3.rows[0].tenkhach, 'Khách hàng đã ẩn danh');
            assert.ok(String(r3.rows[0].sodienthoaikhach).startsWith('ANON-'));

            const r4 = await client.query(`SELECT tenkhach, sodienthoai FROM public.donsangiaohang WHERE madonsan = $1`, [maDonSan]);
            assert.equal(r4.rows[0].tenkhach, 'Khách hàng đã ẩn danh');
            assert.ok(String(r4.rows[0].sodienthoai).startsWith('ANON-'));
        });

        // 5. Rate Limit chống enumeration trên GET /api/khachhang (4 số cuối SĐT > 15 lần/phút -> 429)
        let got429 = false;
        for (let i = 0; i < 18; i += 1) {
            const lk = await api(baseUrl, 'GET', `/api/khachhang?q=${suffix}`, cshA1Token);
            if (lk.status === 429) {
                got429 = true;
                assert.equal(lk.json?.code, 'CRM_SUFFIX4_RATE_LIMITED');
                break;
            }
        }
        assert.equal(got429, true, 'GET /api/khachhang tra cứu 4 số cuối SĐT vượt ngưỡng phải bị 429 Rate Limit!');
    });
});
