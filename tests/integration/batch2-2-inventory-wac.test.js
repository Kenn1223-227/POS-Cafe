'use strict';

/**
 * Batch 2.2 — Inventory, Inter-branch Transfer, Blind Stocktake & WAC Replay Integration Suite
 *
 * Chạy trực tiếp trên PostgreSQL sạch (app_runtime NOBYPASSRLS + FORCE RLS) + Express Server thật:
 *   - FS-024 (A4-007): Điều chuyển kho 2 chiều CN A <-> CN B song song không AB-BA Deadlock;
 *     chặn xuất âm, chặn over-receipt (soLuongThucNhan > shippedQty), khóa cross-tenant branch,
 *     và sửa sổ cái DAMAGED_DELIVERY không trừ tồn kép.
 *   - FS-027 (A3-002): Gom lũy kế biến động kiểm kho mù theo ca/ngày/chi nhánh:
 *     chia 5 phiếu <= 190k tự động ép PENDING_APPROVAL từ phiếu thứ 2, giữ tuyệt đối mù,
 *     bắt buộc sessionId OPEN hợp lệ & chống nộp trùng phiên.
 *   - FS-028 (A3-003): Đảo phiếu nhập (LoaiGD=9) & Replay WAC bảo toàn tồn/giá vốn đầu kỳ
 *     và chặn ghi trùng / nhân đôi cogs_adjustment_journal trên kỳ đã khóa sổ.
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
if (!RUNTIME_DB_URL) throw new Error('[Batch2.2] Thiếu TEST_APP_RUNTIME_URL!');
if (!MIGRATION_DB_URL) throw new Error('[Batch2.2] Thiếu MIGRATION_DATABASE_URL!');

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch2_2_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const { replayWacForBranchIngredient, lam2, lam3, lam4 } = require('../../modules/inventoryCogsPhase4Engine');
const serverMod = require('../../server');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_ID = `T_B22_${RUN_TAG}`;
const OTHER_TENANT_ID = `T_B22_OTH_${RUN_TAG}`;
const BRANCH_A = `${TENANT_ID}_MAIN`;
const BRANCH_B = `${TENANT_ID}_CN02`;
const BRANCH_WAC = `${TENANT_ID}_WAC`;
const OTHER_BRANCH = `${OTHER_TENANT_ID}_MAIN`;

const MGR_USER = `b22_mgr_${RUN_TAG.toLowerCase()}`;
const CASHIER_USER = `b22_csh_${RUN_TAG.toLowerCase()}`;
const STAFF_PASS = 'StaffPass@2026';

const FORBIDDEN_BLIND_KEYS = new Set([
    'soluongton',
    'tonkho',
    'tonhientai',
    'tonkhohethong',
    'ton_he_thong',
    'giavondonvi',
    'giavon',
    'systembefore',
    'diff',
    'absdiffval',
    'totalabsvariancevalue',
    'cumulativeabsvariancevalue',
    'giavontruoc',
    'giavonsau',
]);

function assertNoForbiddenBlindFields(payload, contextLabel) {
    const stack = [{ node: payload, path: '' }];
    while (stack.length > 0) {
        const { node, path: curPath } = stack.pop();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node)) {
            node.forEach((child, i) => stack.push({ node: child, path: `${curPath}[${i}]` }));
            continue;
        }
        for (const [k, v] of Object.entries(node)) {
            const p = curPath ? `${curPath}.${k}` : k;
            if (FORBIDDEN_BLIND_KEYS.has(String(k).toLowerCase())) {
                assert.fail(`[BLIND LEAK] "${p}" xuất hiện trong response ${contextLabel}!`);
            }
            if (v && typeof v === 'object') {
                stack.push({ node: v, path: p });
            }
        }
    }
}

async function api(baseUrl, method, urlPath, token, body = undefined) {
    const headers = { 'Content-Type': 'application/json' };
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

describe('Batch 2.2 — Inventory Concurrency, Blind Stocktake & WAC Replay Suite', () => {
    let migPool;
    let baseUrl;
    let mgrToken;
    let cashierToken;
    let mgrMaNV;
    let cashierMaNV;

    const NL_A = `NL_A_${RUN_TAG}`;
    const NL_B = `NL_B_${RUN_TAG}`;
    const NL_C = `NL_C_${RUN_TAG}`;
    const NL_ST1 = `NL_ST1_${RUN_TAG}`;
    const NL_ST2 = `NL_ST2_${RUN_TAG}`;
    const NL_WAC = `NL_WAC_${RUN_TAG}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        migPool = createMigrationPool();
        const migCheck = await migPool.query(`SELECT version FROM public.schema_migrations WHERE version = '048'`);
        assert.equal(migCheck.rows.length, 1, 'Migration 048 phải đã chạy trên DB test sạch!');

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;

        const slug = `slug-b22-${RUN_TAG.toLowerCase()}`;
        const slugOth = `slug-b22-oth-${RUN_TAG.toLowerCase()}`;
        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES
                ($1, $2, 'Quán Batch 2.2', $3, 'ENTERPRISE', 'ACTIVE', now() + interval '30 days', '{"multi_branch":true,"inventory_cogs":true}'::jsonb),
                ($4, $5, 'Quán Khác B22', $6, 'ENTERPRISE', 'ACTIVE', now() + interval '30 days', '{"multi_branch":true}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_ID, `B22${RUN_TAG.slice(0, 3)}`, slug, OTHER_TENANT_ID, `OTH${RUN_TAG.slice(0, 3)}`, slugOth]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong, trangthai)
             VALUES
                ($1, $4, 'CN01', 'Kho Tổng A', 'DEFAULT', TRUE, 'ACTIVE'),
                ($2, $4, 'CN02', 'Chi Nhánh B', 'DEFAULT', FALSE, 'ACTIVE'),
                ($3, $4, 'CN03', 'Chi Nhánh WAC', 'DEFAULT', FALSE, 'ACTIVE'),
                ($5, $6, 'CN01', 'Chi Nhánh Ngoại Tenant', 'DEFAULT', TRUE, 'ACTIVE')
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A, BRANCH_B, BRANCH_WAC, TENANT_ID, OTHER_BRANCH, OTHER_TENANT_ID]
        );

        mgrMaNV = `NV_MGR_${RUN_TAG.slice(0, 8)}`;
        cashierMaNV = `NV_CSH_${RUN_TAG.slice(0, 8)}`;
        const pwHash = await hashPassword(STAFF_PASS);

        await withTenantTx(pool, TENANT_ID, async (client) => {
            await client.query(
                `INSERT INTO public.nhanvien
                    (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
                 VALUES
                    ($1, 'Quản lý B22', $2, $3, 1, TRUE, $6, $7),
                    ($4, 'Thu ngân B22', $5, $3, 4, TRUE, $6, $7)
                 ON CONFLICT (manv) DO NOTHING`,
                [mgrMaNV, MGR_USER, pwHash, cashierMaNV, CASHIER_USER, TENANT_ID, BRANCH_A]
            );

            await client.query(
                `INSERT INTO public.nguyenlieu (manl, tennl, donvitinh, soluongton, giavondonvi, hanmuccanhbao, iskeyitem, daxoa, tenantid, branchid)
                 VALUES
                    ($1, 'Hạt Cafe A', 'kg', 500, 60000, 10, TRUE, FALSE, $7, $8),
                    ($2, 'Sữa Tươi B', 'lít', 500, 40000, 10, TRUE, FALSE, $7, $8),
                    ($3, 'Bột Matcha C', 'kg', 500, 80000, 10, TRUE, FALSE, $7, $8),
                    ($4, 'Đường Kiểm Kho 1', 'g', 50000, 95, 100, TRUE, FALSE, $7, $8),
                    ($5, 'Sữa Kiểm Kho 2', 'ml', 50000, 95, 100, TRUE, FALSE, $7, $8),
                    ($6, 'Hạt WAC Test', 'kg', 0, 50000, 5, FALSE, FALSE, $7, $8)
                 ON CONFLICT (manl) DO NOTHING`,
                [NL_A, NL_B, NL_C, NL_ST1, NL_ST2, NL_WAC, TENANT_ID, BRANCH_A]
            );

            await client.query(
                `INSERT INTO public.tonkhochinhanh (tenantid, branchid, manl, soluongton, hanmuccanhbao, giavondonvi, tondangchuyen)
                 VALUES
                    ($1, $2, $4, 500, 10, 60000, 0),
                    ($1, $2, $5, 500, 10, 40000, 0),
                    ($1, $2, $6, 500, 10, 80000, 0),
                    ($1, $2, $7, 50000, 100, 95, 0),
                    ($1, $2, $8, 50000, 100, 95, 0),
                    ($1, $3, $4, 500, 10, 60000, 0),
                    ($1, $3, $5, 500, 10, 40000, 0),
                    ($1, $3, $6, 500, 10, 80000, 0),
                    ($1, $9, $10, 100, 5, 50000, 0)
                 ON CONFLICT (branchid, manl) DO NOTHING`,
                [TENANT_ID, BRANCH_A, BRANCH_B, NL_A, NL_B, NL_C, NL_ST1, NL_ST2, BRANCH_WAC, NL_WAC]
            );
        });

        const [lMgr, lCsh] = await Promise.all([
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: MGR_USER, matKhau: STAFF_PASS, maQuan: slug }),
            api(baseUrl, 'POST', '/api/auth/login', null, { tenDangNhap: CASHIER_USER, matKhau: STAFF_PASS, maQuan: slug }),
        ]);
        assert.equal(lMgr.status, 200, `Login mgr lỗi: ${lMgr.text}`);
        assert.equal(lCsh.status, 200, `Login cashier lỗi: ${lCsh.text}`);
        mgrToken = lMgr.json.token;
        cashierToken = lCsh.json.token;

        const openCa = await api(baseUrl, 'POST', '/api/ca/mo', cashierToken, {
            tienMatDauCa: 500000,
            branchId: BRANCH_A,
        });
        assert.equal(openCa.status, 201, `Mở ca lỗi: ${openCa.text}`);
    });

    after(async () => {
        if (io) io.close();
        if (server?.listening) await new Promise((resolve) => server.close(resolve));
        if (migPool) {
            await withTenantTx(migPool, TENANT_ID, async (client) => {
                await client.query(`DELETE FROM public.chitietdieuchuyenkho WHERE tenantid = $1`, [TENANT_ID]);
                await client.query(`DELETE FROM public.phieudieuchuyenkho WHERE tenantid = $1`, [TENANT_ID]);
                await client.query(`DELETE FROM public.chitietgiaodichkho WHERE magiaodich IN (SELECT magiaodich FROM public.phieugiaodichkho WHERE tenantid = $1)`, [TENANT_ID]);
                await client.query(`DELETE FROM public.phieugiaodichkho WHERE tenantid = $1`, [TENANT_ID]);
                await client.query(`DELETE FROM public.cogs_adjustment_journal WHERE tenant_id = $1`, [TENANT_ID]);
                await client.query(`DELETE FROM public.khoaso_kho WHERE tenantid = $1`, [TENANT_ID]);
                await client.query(`DELETE FROM public.tonkhochinhanh WHERE tenantid = $1`, [TENANT_ID]);
            }).catch(() => {});
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = ANY($1::text[])`, [[TENANT_ID, OTHER_TENANT_ID]]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid = ANY($1::text[])`, [[TENANT_ID, OTHER_TENANT_ID]]).catch(() => {});
            await migPool.end();
        }
        await pool.end();
    });

    it('[FS-024 / A4-007] Concurrency: Chuyển kho 2 chiều CN A <-> CN B song song không AB-BA Deadlock, chặn xuất âm, chặn over-receipt & sổ cái DAMAGED_DELIVERY chuẩn', async () => {
        // 1. Chặn chuyển kho chéo tenant
        const crossTenant = await api(baseUrl, 'POST', '/api/branches/transfers', mgrToken, {
            tuBranchId: BRANCH_A,
            denBranchId: OTHER_BRANCH,
            items: [{ maNL: NL_A, soLuong: 5 }],
        });
        assert.equal(crossTenant.status, 404, `Phải chặn chuyển kho chéo tenant: ${crossTenant.text}`);

        // 2. Chuyển kho 2 chiều song song 3 vòng liên tiếp giữa BRANCH_A <-> BRANCH_B (đảo ngược thứ tự items)
        for (let round = 1; round <= 3; round++) {
            const [cAB, cBA] = await Promise.all([
                api(baseUrl, 'POST', '/api/branches/transfers', mgrToken, {
                    tuBranchId: BRANCH_A,
                    denBranchId: BRANCH_B,
                    ghiChu: `Round ${round} A->B`,
                    items: [
                        { maNL: NL_A, soLuong: 10 },
                        { maNL: NL_B, soLuong: 20 },
                        { maNL: NL_C, soLuong: 30 },
                    ],
                }),
                api(baseUrl, 'POST', '/api/branches/transfers', mgrToken, {
                    tuBranchId: BRANCH_B,
                    denBranchId: BRANCH_A,
                    ghiChu: `Round ${round} B->A`,
                    items: [
                        { maNL: NL_C, soLuong: 15 },
                        { maNL: NL_B, soLuong: 12 },
                        { maNL: NL_A, soLuong: 8 },
                    ],
                }),
            ]);
            assert.equal(cAB.status, 201);
            assert.equal(cBA.status, 201);

            const [dAB, dBA] = await Promise.all([
                api(baseUrl, 'POST', `/api/branches/transfers/${cAB.json.maPhieu}/dispatch`, mgrToken),
                api(baseUrl, 'POST', `/api/branches/transfers/${cBA.json.maPhieu}/dispatch`, mgrToken),
            ]);
            assert.equal(dAB.status, 200, `Dispatch A->B round ${round} bị deadlock/lỗi: ${dAB.text}`);
            assert.equal(dBA.status, 200, `Dispatch B->A round ${round} bị deadlock/lỗi: ${dBA.text}`);

            const [fAB, fBA] = await Promise.all([
                api(baseUrl, 'POST', `/api/branches/transfers/${cAB.json.maPhieu}/complete`, mgrToken),
                api(baseUrl, 'POST', `/api/branches/transfers/${cBA.json.maPhieu}/complete`, mgrToken),
            ]);
            assert.equal(fAB.status, 200, `Complete A->B round ${round} bị deadlock/lỗi: ${fAB.text}`);
            assert.equal(fBA.status, 200, `Complete B->A round ${round} bị deadlock/lỗi: ${fBA.text}`);
        }

        // Kiểm tra bảo toàn tổng tồn A + B sau 3 vòng chuyển 2 chiều: NL_A/B/C vẫn đúng 1000 mỗi mã
        const sumRes = await withTenantTx(pool, TENANT_ID, async (client) => {
            return client.query(
                `SELECT manl, SUM(soluongton)::numeric AS total_qty, SUM(tondangchuyen)::numeric AS total_transit
                   FROM public.tonkhochinhanh
                  WHERE tenantid = $1 AND branchid = ANY($2::text[]) AND manl = ANY($3::text[])
                  GROUP BY manl`,
                [TENANT_ID, [BRANCH_A, BRANCH_B], [NL_A, NL_B, NL_C]]
            );
        });
        for (const r of sumRes.rows) {
            assert.equal(lam3(r.total_qty), 1000, `Tổng tồn A+B cho ${r.manl} phải bảo toàn 1000`);
            assert.equal(lam3(r.total_transit), 0, `Tồn đang chuyển của ${r.manl} phải về 0`);
        }

        // 3. Chặn xuất kho âm qua /dispatch và trực tiếp qua /complete
        const createOverStock = await api(baseUrl, 'POST', '/api/branches/transfers', mgrToken, {
            tuBranchId: BRANCH_A,
            denBranchId: BRANCH_B,
            items: [{ maNL: NL_A, soLuong: 9999 }],
        });
        assert.equal(createOverStock.status, 201);
        const dispFail = await api(baseUrl, 'POST', `/api/branches/transfers/${createOverStock.json.maPhieu}/dispatch`, mgrToken);
        assert.equal(dispFail.status, 409);
        assert.equal(dispFail.json.code, 'INSUFFICIENT_BRANCH_STOCK');
        const compFail = await api(baseUrl, 'POST', `/api/branches/transfers/${createOverStock.json.maPhieu}/complete`, mgrToken);
        assert.equal(compFail.status, 409);
        assert.equal(compFail.json.code, 'INSUFFICIENT_BRANCH_STOCK');

        // 4. Chặn over-receipt (soLuongThucNhan > shippedQty) & kiểm tra sổ cái DAMAGED_DELIVERY
        const beforeBRes = await withTenantTx(pool, TENANT_ID, async (client) => {
            return client.query(
                `SELECT soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_B, NL_A]
            );
        });
        const dstBeforeLoss = lam3(beforeBRes.rows[0].soluongton);

        const cLoss = await api(baseUrl, 'POST', '/api/branches/transfers', mgrToken, {
            tuBranchId: BRANCH_A,
            denBranchId: BRANCH_B,
            items: [{ maNL: NL_A, soLuong: 50 }],
        });
        assert.equal(cLoss.status, 201);
        const dLoss = await api(baseUrl, 'POST', `/api/branches/transfers/${cLoss.json.maPhieu}/dispatch`, mgrToken);
        assert.equal(dLoss.status, 200);

        const overRecv = await api(baseUrl, 'POST', `/api/branches/transfers/${cLoss.json.maPhieu}/complete`, mgrToken, {
            receivedItems: [{ maNL: NL_A, soLuongThucNhan: 55 }],
        });
        assert.equal(overRecv.status, 400, `Phải chặn nhận vượt số lượng xuất: ${overRecv.text}`);
        assert.equal(overRecv.json.code, 'OVER_RECEIPT_NOT_ALLOWED');

        const partialRecv = await api(baseUrl, 'POST', `/api/branches/transfers/${cLoss.json.maPhieu}/complete`, mgrToken, {
            receivedItems: [{ maNL: NL_A, soLuongThucNhan: 42, ghiChuChenhLech: 'Rách bao 8kg khi vận chuyển' }],
        });
        assert.equal(partialRecv.status, 200, `Nhận thiếu phải thành công: ${partialRecv.text}`);
        assert.ok(partialRecv.json.discrepancyReceiptId, 'Phải sinh mã phiếu DAMAGED_DELIVERY');

        const expectedDstAfter = lam3(dstBeforeLoss + 42);
        const ledgerCheck = await withTenantTx(pool, TENANT_ID, async (client) => {
            const tkB = await client.query(
                `SELECT soluongton, tondangchuyen FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_B, NL_A]
            );
            const ctLoss = await client.query(
                `SELECT ct.soluong, ct.tontruoc, ct.tonsau, ct.giavontruoc, ct.giavonsau, p.malydohuy
                   FROM public.chitietgiaodichkho ct
                   JOIN public.phieugiaodichkho p ON p.magiaodich = ct.magiaodich
                  WHERE p.magiaodich = $1 AND ct.manl = $2`,
                [partialRecv.json.discrepancyReceiptId, NL_A]
            );
            const rep = await replayWacForBranchIngredient(client, {
                tenantId: TENANT_ID,
                branchId: BRANCH_B,
                maNL: NL_A,
                createdBy: mgrMaNV,
            });
            return { tkB: tkB.rows[0], ctLoss: ctLoss.rows[0], rep };
        });

        assert.equal(lam3(ledgerCheck.tkB.soluongton), expectedDstAfter, 'Kho đích chỉ cộng đúng 42 thực nhận');
        assert.equal(lam3(ledgerCheck.tkB.tondangchuyen), 0, 'TonDangChuyen phải về 0');
        assert.equal(ledgerCheck.ctLoss.malydohuy, 'DAMAGED_DELIVERY');
        assert.equal(lam3(ledgerCheck.ctLoss.soluong), 8);
        assert.notEqual(ledgerCheck.ctLoss.tontruoc, null, 'DAMAGED_DELIVERY phải có tonTruoc');
        assert.notEqual(ledgerCheck.ctLoss.tonsau, null, 'DAMAGED_DELIVERY phải có tonSau');
        assert.equal(lam3(ledgerCheck.ctLoss.tonsau), expectedDstAfter);
        assert.notEqual(ledgerCheck.ctLoss.giavontruoc, null, 'DAMAGED_DELIVERY phải có giaVonTruoc');
        assert.notEqual(ledgerCheck.ctLoss.giavonsau, null, 'DAMAGED_DELIVERY phải có giaVonSau');
        assert.equal(lam3(ledgerCheck.rep.currentStock), expectedDstAfter, 'Replay WAC không được trừ lặp 8kg DAMAGED_DELIVERY');
    });

    it('[FS-027 / A3-002] Blind Stocktake: Chia 5 phiếu 190k (<= 200k/phiếu) tự động chuyển PENDING_APPROVAL từ phiếu thứ 2 & giữ mù tuyệt đối', async () => {
        // Bắt buộc có sessionId
        const missingSession = await api(baseUrl, 'POST', '/api/kho/kiem-ke/submit', cashierToken, {
            branchId: BRANCH_A,
            danhSachNguyenLieu: [{ maNL: NL_ST1, soLuong: 50000 }],
        });
        assert.equal(missingSession.status, 400);
        assert.equal(missingSession.json.code, 'SESSION_REQUIRED');

        const maGDs = [];
        // Mỗi phiếu chỉ làm lệch -1000g NL_ST1 (95.000đ) + -1000ml NL_ST2 (95.000đ) = 190.000đ (<= 200.000đ)
        // Từ phiếu 2 trở đi, lũy kế = 380k, 570k, 760k, 950k > 200.000đ -> bắt buộc PENDING_APPROVAL!
        for (let i = 1; i <= 5; i++) {
            const stRes = await api(baseUrl, 'POST', '/api/kho/kiem-ke/start', cashierToken, {
                branchId: BRANCH_A,
                keyOnly: true,
            });
            assert.equal(stRes.status, 201);
            assertNoForbiddenBlindFields(stRes.json, `Start #${i}`);

            const targetQty = i === 1 ? 49000 : 48000;
            const sub = await api(baseUrl, 'POST', '/api/kho/kiem-ke/submit', cashierToken, {
                sessionId: stRes.json.sessionId,
                ghiChu: `Chia nhỏ phiếu #${i}`,
                danhSachNguyenLieu: [
                    { maNL: NL_ST1, soLuong: targetQty },
                    { maNL: NL_ST2, soLuong: targetQty },
                ],
            });
            assert.equal(sub.status, 200, `Phiếu #${i} thất bại: ${sub.text}`);
            assertNoForbiddenBlindFields(sub.json, `Submit #${i}`);
            maGDs.push({ i, maGD: sub.json.maGiaoDich, status: sub.json.trangThaiDuyet, sessionId: stRes.json.sessionId });

            if (i === 1) {
                assert.equal(sub.json.trangThaiDuyet, 'POSTED', 'Phiếu đầu (190k <= 200k) được POSTED');
            } else {
                assert.equal(
                    sub.json.trangThaiDuyet,
                    'PENDING_APPROVAL',
                    `Phiếu #${i} (lũy kế > 200k) PHẢI ép PENDING_APPROVAL`
                );
            }
        }

        // Chống tái sử dụng cùng sessionId
        const reuse = await api(baseUrl, 'POST', '/api/kho/kiem-ke/submit', cashierToken, {
            sessionId: maGDs[0].sessionId,
            danhSachNguyenLieu: [{ maNL: NL_ST1, soLuong: 49000 }],
        });
        assert.equal(reuse.status, 409, 'Không được nộp lặp 2 lần cùng sessionId');

        // Tồn hệ thống phải dừng ở 49000 (chỉ áp dụng phiếu 1, các phiếu 2..5 đang PENDING_APPROVAL)
        const tkSt = await withTenantTx(pool, TENANT_ID, async (client) => {
            return client.query(
                `SELECT manl, soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = ANY($3::text[])`,
                [TENANT_ID, BRANCH_A, [NL_ST1, NL_ST2]]
            );
        });
        for (const row of tkSt.rows) {
            assert.equal(lam3(row.soluongton), 49000, `${row.manl} chưa được trừ khi phiếu 2..5 còn PENDING_APPROVAL`);
        }

        // Quản lý duyệt phiếu #2 -> cập nhật tồn thành 48000
        const mgrApprove = await api(baseUrl, 'POST', `/api/kho/kiem-ke/${maGDs[1].maGD}/approve`, mgrToken, {
            approve: true,
        });
        assert.equal(mgrApprove.status, 200, `Quản lý duyệt phiếu #2 lỗi: ${mgrApprove.text}`);

        const tkStAfter = await withTenantTx(pool, TENANT_ID, async (client) => {
            return client.query(
                `SELECT manl, soluongton FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = ANY($3::text[])`,
                [TENANT_ID, BRANCH_A, [NL_ST1, NL_ST2]]
            );
        });
        for (const row of tkStAfter.rows) {
            assert.equal(lam3(row.soluongton), 48000, `${row.manl} phải thành 48000 sau khi Quản lý duyệt`);
        }
    });

    it('[FS-028 / A3-003] Receipt Reversal & Replay WAC: Bảo toàn tồn/giá vốn đầu kỳ 100 @ 50k & không nhân đôi cogs_adjustment_journal trên kỳ khóa sổ', async () => {
        const vnNow = new Date(Date.now() + 7 * 3600 * 1000);
        const todayStr = vnNow.toISOString().slice(0, 10);
        const yestDate = new Date(vnNow.getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);
        const openDate = new Date(vnNow.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10); // ngày mở sổ (> locked_until)

        // Lưu ý: kho chưa khóa khi ta chuẩn bị 2 phiếu nhập mở + 1 phiếu bán kỳ yestDate, rồi mới khóa sổ đến yestDate!
        // Đầu kỳ BRANCH_WAC/NL_WAC đã seed = 100 @ 50.000đ.
        // 1. Nhập PN1 (openDate): +50 @ 90.000đ -> Tồn = 150, WAC = (100*50k + 50*90k)/150 = 63333.3333
        const nhap1 = await api(baseUrl, 'POST', '/api/kho/nhap', mgrToken, {
            branchId: BRANCH_WAC,
            ngayChungTu: openDate,
            ghiChu: 'PN1 WAC Replay',
            danhSachNguyenLieu: [{ maNL: NL_WAC, soLuong: 50, donGiaNhap: 90000 }],
        });
        assert.equal(nhap1.status, 200, `PN1 lỗi: ${nhap1.text}`);

        // 2. Nhập PN2 (openDate): +50 @ 110.000đ -> Tồn = 200, WAC = (150*63333.3333 + 50*110k)/200 = 75000
        const nhap2 = await api(baseUrl, 'POST', '/api/kho/nhap', mgrToken, {
            branchId: BRANCH_WAC,
            ngayChungTu: openDate,
            ghiChu: 'PN2 WAC Replay',
            danhSachNguyenLieu: [{ maNL: NL_WAC, soLuong: 50, donGiaNhap: 110000 }],
        });
        assert.equal(nhap2.status, 200, `PN2 lỗi: ${nhap2.text}`);

        // 3. Ghi nhận phiếu xuất bán PX_LOCK (LoaiGD=6, ngaychungtu = yestDate) -20 @ 75.000đ, rồi KHÓA SỔ kỳ yestDate
        await withTenantTx(pool, TENANT_ID, async (client) => {
            const px = await client.query(
                `INSERT INTO public.phieugiaodichkho (manv, loaigd, ghichu, tenantid, branchid, ngaychungtu, trangthaiduyet)
                 VALUES ($1, 6, 'Xuất bán kỳ khóa sổ', $2, $3, $4::date, 'POSTED')
                 RETURNING magiaodich`,
                [mgrMaNV, TENANT_ID, BRANCH_WAC, yestDate]
            );
            await client.query(
                `INSERT INTO public.chitietgiaodichkho
                    (magiaodich, manl, soluong, dongianhap, tinhtrang, tontruoc, tonsau, giavontruoc, giavonsau)
                 VALUES ($1, $2, 20, 75000, 'Xuất bán test kỳ khóa sổ', 200, 180, 75000, 75000)`,
                [px.rows[0].magiaodich, NL_WAC]
            );
            await client.query(
                `UPDATE public.tonkhochinhanh SET soluongton = 180 WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_WAC, NL_WAC]
            );
            await client.query(
                `INSERT INTO public.khoaso_kho (tenantid, branchid, ngaykhoasoden, nguoidongso, ghichu)
                 VALUES ($1, $2, $3::date, $4, 'Khóa kỳ kiểm thử FS-028')`,
                [TENANT_ID, BRANCH_WAC, yestDate, mgrMaNV]
            );
        });

        // 4. Nhập thêm PN3 (openDate): +20 @ 100.000đ (sau PX_LOCK nên không đổi WAC của PX_LOCK)
        const nhap3 = await api(baseUrl, 'POST', '/api/kho/nhap', mgrToken, {
            branchId: BRANCH_WAC,
            ngayChungTu: openDate,
            ghiChu: 'PN3 WAC Replay',
            danhSachNguyenLieu: [{ maNL: NL_WAC, soLuong: 20, donGiaNhap: 100000 }],
        });
        assert.equal(nhap3.status, 200, `PN3 lỗi: ${nhap3.text}`);

        // 5. Đảo PN2 -> PX_LOCK ở kỳ khóa sổ đổi WAC lý thuyết từ 75000 -> 63333.3333 => delta = 20 * (63333.3333 - 75000) = -233333.33
        const rev2 = await api(baseUrl, 'POST', `/api/kho/phieu/${nhap2.json.maGiaoDich}/reverse`, mgrToken, {
            lyDo: 'Đảo PN2 kiểm tra không ghi trùng kỳ khóa sổ',
        });
        assert.equal(rev2.status, 200, `Đảo PN2 lỗi: ${rev2.text}`);

        // 6. Đảo tiếp PN3 -> PX_LOCK vẫn đang giữ giavonsau=75000 (vì đã khóa sổ).
        // Hệ thống KHÔNG được ghi trùng thêm -233333.33 lần nữa vào cogs_adjustment_journal!
        const rev3 = await api(baseUrl, 'POST', `/api/kho/phieu/${nhap3.json.maGiaoDich}/reverse`, mgrToken, {
            lyDo: 'Đảo PN3 xác nhận idempotent journal trên kỳ khóa sổ',
        });
        assert.equal(rev3.status, 200, `Đảo PN3 lỗi: ${rev3.text}`);

        const afterRev23 = await withTenantTx(pool, TENANT_ID, async (client) => {
            const j = await client.query(
                `SELECT business_date::text AS biz_date, adjustment_amount, ref_ma_giao_dich
                   FROM public.cogs_adjustment_journal
                  WHERE tenant_id = $1 AND branch_id = $2 AND ma_nl = $3 AND source_type = 'RECEIPT_REVERSAL_REPLAY'
                  ORDER BY id ASC`,
                [TENANT_ID, BRANCH_WAC, NL_WAC]
            );
            const tk = await client.query(
                `SELECT soluongton, giavondonvi FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_WAC, NL_WAC]
            );
            return { journal: j.rows, tk: tk.rows[0] };
        });

        assert.equal(afterRev23.journal.length, 1, `Kỳ khóa sổ chỉ được ghi 1 bút toán khi đảo PN2+PN3, thực tế ${afterRev23.journal.length}`);
        assert.equal(afterRev23.journal[0].biz_date, yestDate);
        const expectedDeltaAfterRev2 = lam2(20 * (lam4((100 * 50000 + 50 * 90000) / 150) - 75000));
        assert.ok(
            Math.abs(Number(afterRev23.journal[0].adjustment_amount) - expectedDeltaAfterRev2) <= 0.05,
            `Adjustment phải bằng ${expectedDeltaAfterRev2}, thực tế ${afterRev23.journal[0].adjustment_amount}`
        );
        assert.equal(lam3(afterRev23.tk.soluongton), 130, 'Tồn kho phải = 100 (đầu kỳ) + 50 (PN1) - 20 (PX_LOCK) = 130');

        // 7. Đảo tiếp cả PN1 -> toàn bộ phiếu nhập mở đều bị đảo, chỉ còn tồn đầu kỳ 100 @ 50k trừ PX_LOCK (-20) = 80 @ 50k!
        const rev1 = await api(baseUrl, 'POST', `/api/kho/phieu/${nhap1.json.maGiaoDich}/reverse`, mgrToken, {
            lyDo: 'Đảo PN1 kiểm tra bảo toàn tồn & giá vốn đầu kỳ',
        });
        assert.equal(rev1.status, 200, `Đảo PN1 lỗi: ${rev1.text}`);

        const afterRev1 = await withTenantTx(pool, TENANT_ID, async (client) => {
            const jSum = await client.query(
                `SELECT COALESCE(SUM(adjustment_amount), 0)::numeric AS sum_adj
                   FROM public.cogs_adjustment_journal
                  WHERE tenant_id = $1 AND branch_id = $2 AND ma_nl = $3 AND source_type = 'RECEIPT_REVERSAL_REPLAY'`,
                [TENANT_ID, BRANCH_WAC, NL_WAC]
            );
            const tk = await client.query(
                `SELECT soluongton, giavondonvi FROM public.tonkhochinhanh WHERE tenantid = $1 AND branchid = $2 AND manl = $3`,
                [TENANT_ID, BRANCH_WAC, NL_WAC]
            );
            return { sumAdj: lam2(jSum.rows[0].sum_adj), tk: tk.rows[0] };
        });

        assert.equal(lam3(afterRev1.tk.soluongton), 80, 'Tồn kho phải bảo toàn đầu kỳ 100 - 20 = 80 (tuyệt đối không âm -20!)');
        assert.equal(lam4(afterRev1.tk.giavondonvi), 50000, 'WAC phải quay về đúng giá vốn đầu kỳ 50.000đ (không bị reset về 0!)');
        assert.equal(afterRev1.sumAdj, -500000, 'Tổng lũy kế cogs_adjustment_journal phải bằng đúng 20 * (50k - 75k) = -500.000đ');
        void todayStr;
    });
});
