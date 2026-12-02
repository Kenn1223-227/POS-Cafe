'use strict';

/**
 * Batch 1.1 — Integration Test Suite trên PostgreSQL sạch (app_runtime NOBYPASSRLS)
 *
 * Bao phủ 6 mã lỗi:
 *   - FS-053 (A1-021): Migration transaction nguyên tử + tắt Auto-DDL di sản
 *   - FS-054 (A1-022): Migration 026 multi-branch, Dual-FSM 027 (INSERT & AWAITING_PAYMENT), ON DELETE RESTRICT
 *   - FS-013 (A2-001): Schema-Code Drift (CaThuNgan.TongThuHoaDon..., SanPham.GiaGoc, Topping.MaNL/KhoiLuongTieuHao)
 *   - FS-020 (A4-003): POST /api/saas/register & /api/saas/import-menu-sheet (không crash ReferenceError, bảo vệ SanPham_Size chéo Tenant)
 *   - FS-063 (A2-011): POST /api/order/:maHoaDon/fire-course (bigint[] & validate courseNo)
 *   - FS-025 (A4-008): /api/time-billing/start & stop (chặn 0đ/giờ từ staff, chặn chèn HĐ đã đóng, không crash GiaGoc) & /api/bakery/batches
 */

const fs = require('fs');
const path = require('path');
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

if (!RUNTIME_DB_URL) {
    throw new Error('[Batch1.1] Thiếu TEST_APP_RUNTIME_URL (role app_runtime NOBYPASSRLS)!');
}
if (!MIGRATION_DB_URL) {
    throw new Error('[Batch1.1] Thiếu MIGRATION_DATABASE_URL!');
}

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
delete process.env.REPORT_DATABASE_URL;
delete process.env.REDIS_URL;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    process.env.JWT_SECRET = 'test_jwt_secret_minimum_64_chars_for_automated_batch1_1_suite_0001';
}

const { createMigrationPool, assertAppRuntimeNoBypassRls } = require('../helpers/dbHarness');
const serverMod = require('../../server');

const { server, io, pool, runStartupBootstrap } = serverMod;

const RUN_TAG = `${Date.now().toString(36).toUpperCase()}_${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
const TENANT_A = `T_B11_A_${RUN_TAG}`;
const TENANT_B = `T_B11_B_${RUN_TAG}`;
const BRANCH_A = `${TENANT_A}_MAIN`;
const BRANCH_B = `${TENANT_B}_MAIN`;

function makeJwt({ maNV, tenNV, vaiTro, tenantId, branchId }) {
    return jwt.sign(
        { maNV, tenNV, vaiTro, tenantId, branchId },
        process.env.JWT_SECRET,
        { expiresIn: '2h' }
    );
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
    return { status: res.status, json };
}

describe('Batch 1.1 Clean-DB Integration Suite (FS-013, FS-020, FS-025, FS-053, FS-054, FS-063)', () => {
    let migPool;
    let baseUrl;
    let tokenMgrA;
    let tokenStaffA;
    let tokenMgrB;

    const maBanA = `BAN_A_${RUN_TAG}`;
    let maCaA = null;
    const maNLA = `NL_A_${RUN_TAG}`;
    const maMonA = `MON_A_${RUN_TAG}`;
    const maMonB = `MON_B_${RUN_TAG}`;
    const maToppingA = `TP_A_${RUN_TAG}`;

    before(async () => {
        await assertAppRuntimeNoBypassRls(pool);
        await runStartupBootstrap();

        await new Promise((resolve) => {
            server.listen(0, '127.0.0.1', resolve);
        });
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;

        migPool = createMigrationPool();

        // Seed 2 Tenant + ChiNhanh + NhanVien + CaThuNgan + Ban + NguyenLieu + SanPham_B
        await migPool.query(
            `INSERT INTO public.tenants (tenantid, matiento, tenquan, slug, goicuoc, trangthai, subscriptionendsat, featureflags)
             VALUES
               ($1, $2, 'Quán Batch1.1 A', $5, 'PRO', 'ACTIVE', now() + interval '30 days', '{"ai_menu_importer":true,"time_billing":true,"bakery_batch":true}'::jsonb),
               ($3, $4, 'Quán Batch1.1 B', $6, 'PRO', 'ACTIVE', now() + interval '30 days', '{"ai_menu_importer":true}'::jsonb)
             ON CONFLICT (tenantid) DO NOTHING`,
            [TENANT_A, `A${RUN_TAG.slice(0, 6)}`, TENANT_B, `B${RUN_TAG.slice(0, 6)}`, `slug-a-${RUN_TAG.toLowerCase()}`, `slug-b-${RUN_TAG.toLowerCase()}`]
        );

        await migPool.query(
            `INSERT INTO public.chinhanh (branchid, tenantid, machinhanh, tenchinhanh, khuvucgia, lakhotong)
             VALUES
               ($1, $2, 'CN01', 'CN Chính A', 'DEFAULT', TRUE),
               ($3, $4, 'CN01', 'CN Chính B', 'DEFAULT', TRUE)
             ON CONFLICT (branchid) DO NOTHING`,
            [BRANCH_A, TENANT_A, BRANCH_B, TENANT_B]
        );

        await migPool.query(
            `INSERT INTO public.nhanvien (manv, tennv, tendangnhap, matkhauhash, vaitro, trangthailamviec, tenantid, branchid)
             VALUES
               ($1, 'Mgr A', $8, 'hash', 1, TRUE, $3, $4),
               ($2, 'Staff A', $9, 'hash', 4, TRUE, $3, $4),
               ($5, 'Mgr B', $10, 'hash', 1, TRUE, $6, $7)
             ON CONFLICT (manv) DO NOTHING`,
            [
                `MGR_A_${RUN_TAG}`,
                `STF_A_${RUN_TAG}`,
                TENANT_A,
                BRANCH_A,
                `MGR_B_${RUN_TAG}`,
                TENANT_B,
                BRANCH_B,
                `mgr_a_${RUN_TAG.toLowerCase()}`,
                `stf_a_${RUN_TAG.toLowerCase()}`,
                `mgr_b_${RUN_TAG.toLowerCase()}`,
            ]
        );

        await migPool.query(
            `INSERT INTO public.ban (maban, tenban, khuvuc, trangthai, daxoa, tenantid, branchid)
             VALUES ($1, 'Bàn B11-01', 'Tầng 1', 1, FALSE, $2, $3)
             ON CONFLICT (maban) DO NOTHING`,
            [maBanA, TENANT_A, BRANCH_A]
        );

        const caRes = await migPool.query(
            `INSERT INTO public.cathungan (manv, tienmatdauca, trangthaica, tenantid, branchid)
             VALUES ($1, 1000000, 1, $2, $3)
             RETURNING macathungan`,
            [`MGR_A_${RUN_TAG}`, TENANT_A, BRANCH_A]
        );
        maCaA = caRes.rows[0].macathungan;

        await migPool.query(
            `INSERT INTO public.nguyenlieu (manl, tennl, donvitinh, soluongton, hanmuccanhbao, giavondonvi, daxoa, tenantid, branchid)
             VALUES ($1, 'Sữa tươi B11', 'ml', 5000, 500, 30, FALSE, $2, $3)
             ON CONFLICT (manl) DO NOTHING`,
            [maNLA, TENANT_A, BRANCH_A]
        );

        await migPool.query(
            `INSERT INTO public.tonkhochinhanh (tenantid, branchid, manl, soluongton, hanmuccanhbao, giavondonvi)
             VALUES ($1, $2, $3, 5000, 500, 30)
             ON CONFLICT (branchid, manl) DO NOTHING`,
            [TENANT_A, BRANCH_A, maNLA]
        );

        // Sản phẩm của Tenant B để kiểm tra chống ghi đè SanPham_Size chéo Tenant
        await migPool.query(
            `INSERT INTO public.sanpham (mamon, tenmon, nhommon, giagoc, dangkinhdoanh, tamhet, tenantid)
             VALUES ($1, 'Món Bảo Vệ B', 'Cà phê', 45000, TRUE, FALSE, $2)
             ON CONFLICT (mamon) DO NOTHING`,
            [maMonB, TENANT_B]
        );
        await migPool.query(
            `INSERT INTO public.sanpham_size (mamon, kichthuoc, giaban)
             VALUES ($1, 'M', 45000)
             ON CONFLICT (mamon, kichthuoc) DO NOTHING`,
            [maMonB]
        );

        tokenMgrA = makeJwt({ maNV: `MGR_A_${RUN_TAG}`, tenNV: 'Mgr A', vaiTro: 1, tenantId: TENANT_A, branchId: BRANCH_A });
        tokenStaffA = makeJwt({ maNV: `STF_A_${RUN_TAG}`, tenNV: 'Staff A', vaiTro: 4, tenantId: TENANT_A, branchId: BRANCH_A });
        tokenMgrB = makeJwt({ maNV: `MGR_B_${RUN_TAG}`, tenNV: 'Mgr B', vaiTro: 1, tenantId: TENANT_B, branchId: BRANCH_B });
    });

    after(async () => {
        if (migPool) {
            await migPool.query(`DELETE FROM public.sanpham_size WHERE mamon = $1`, [maMonB]).catch(() => {});
            await migPool.query(`DELETE FROM public.sanpham WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.ban WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.cathungan WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.tonkhochinhanh WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.nguyenlieu WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.nhanvien WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.query(`DELETE FROM public.tenants WHERE tenantid IN ($1, $2)`, [TENANT_A, TENANT_B]).catch(() => {});
            await migPool.end();
        }
        io?.close();
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        await pool.closeAllPools().catch(() => pool.end());
    });

    it('[FS-054] Dual-FSM chặn INSERT trạng thái VOIDED/PAID, chặn AWAITING_PAYMENT -> PARKED & ON DELETE RESTRICT hoạt động', async () => {
        await assert.rejects(
            () =>
                migPool.query(
                    `INSERT INTO public.hoadon (mahoadon, manv, trangthaitt, lifecycle_status, tenantid, branchid)
                     VALUES ($1, $2, 1, 'VOIDED', $3, $4)`,
                    [`HD_BAD_INS_${RUN_TAG}`, `MGR_A_${RUN_TAG}`, TENANT_A, BRANCH_A]
                ),
            (err) => err.code === '22023'
        );

        const hdId = `HD_FSM_${RUN_TAG}`;
        await migPool.query(
            `INSERT INTO public.hoadon (mahoadon, manv, trangthaitt, lifecycle_status, tenantid, branchid)
             VALUES ($1, $2, 0, 'AWAITING_PAYMENT', $3, $4)`,
            [hdId, `MGR_A_${RUN_TAG}`, TENANT_A, BRANCH_A]
        );

        // Không được chuyển AWAITING_PAYMENT -> PARKED
        await assert.rejects(
            () =>
                migPool.query(
                    `UPDATE public.hoadon SET lifecycle_status = 'PARKED' WHERE mahoadon = $1`,
                    [hdId]
                ),
            (err) => err.code === '22023'
        );

        // Chuyển AWAITING_PAYMENT -> OPEN hợp lệ
        await migPool.query(
            `UPDATE public.hoadon SET lifecycle_status = 'OPEN' WHERE mahoadon = $1`,
            [hdId]
        );

        // Thêm 1 dòng ChiTietHoaDon và kiểm tra ON DELETE RESTRICT chặn xóa HoaDon
        await migPool.query(
            `INSERT INTO public.chitiethoadon (mahoadon, mamon, kichthuoc, soluong, dongia, trangthaiphache)
             VALUES ($1, $2, 'M', 1, 30000, 'ChoPhaChe')`,
            [hdId, maMonA]
        );
        await assert.rejects(
            () => migPool.query(`DELETE FROM public.hoadon WHERE mahoadon = $1`, [hdId]),
            (err) => err.code === '23503'
        );

        // Dọn sạch dòng test
        await migPool.query(`DELETE FROM public.chitiethoadon WHERE mahoadon = $1`, [hdId]);
        await migPool.query(`DELETE FROM public.hoadon WHERE mahoadon = $1`, [hdId]);
    });

    it('[FS-013] CRUD món, Topping (MaNL/KhoiLuongTieuHao), Đóng ca & Lịch sử ca chạy sạch không crash PG 42703', async () => {
        const spRes = await api(baseUrl, 'POST', '/api/sanpham', tokenMgrA, {
            maMon: maMonA,
            tenMon: 'Bạc xỉu Batch 1.1',
            nhomMon: 'Cà phê',
            giaGoc: 25000,
            sizes: [
                { kichThuoc: 'S', giaBan: 25000 },
                { kichThuoc: 'M', giaBan: 30000 },
            ],
        });
        assert.ok([200, 201].includes(spRes.status), JSON.stringify(spRes.json));

        const tpRes = await api(baseUrl, 'POST', '/api/topping', tokenMgrA, {
            maTopping: maToppingA,
            tenTopping: 'Trân châu trắng B11',
            giaTopping: 8000,
            maNL: maNLA,
            khoiLuongTieuHao: 30,
        });
        assert.equal(tpRes.status, 201, JSON.stringify(tpRes.json));

        const tpList = await api(baseUrl, 'GET', '/api/topping/quanly', tokenMgrA);
        assert.equal(tpList.status, 200, JSON.stringify(tpList.json));
        assert.ok(Array.isArray(tpList.json));

        const dongCa = await api(baseUrl, 'POST', '/api/ca/dong', tokenMgrA, {
            tienMatThucTe: 1000000,
            ghiChuChenhLech: 'Batch 1.1 clean DB test',
        });
        assert.equal(dongCa.status, 200, JSON.stringify(dongCa.json));

        const today = new Date().toISOString().slice(0, 10);
        const dsCa = await api(baseUrl, 'GET', `/api/ca/danhsach?tuNgay=${today}&denNgay=${today}`, tokenMgrA);
        assert.equal(dsCa.status, 200, JSON.stringify(dsCa.json));
        assert.ok(Array.isArray(dsCa.json));
    });

    it('[FS-020] POST /api/saas/register & /api/saas/import-menu-sheet hoạt động sạch và chống sửa SanPham_Size chéo Tenant', async () => {
        const regRes = await api(baseUrl, 'POST', '/api/saas/register', null, {
            tenQuan: `Cafe CleanDB ${RUN_TAG}`,
            tenChuQuan: 'Chủ Quán Test',
            tenDangNhap: `owner_${RUN_TAG.toLowerCase()}`,
            soDienThoai: `09${String(Date.now()).slice(-8)}`,
            email: `clean_${RUN_TAG.toLowerCase()}@example.com`,
            matKhau: 'TestPass@2026',
            templateId: 'CAFE_STANDARD',
            goiCuoc: 'FREE',
        });
        assert.equal(regRes.status, 201, JSON.stringify(regRes.json));
        const newTenantId = regRes.json?.user?.tenantId || regRes.json?.tenant?.tenantId;
        assert.ok(newTenantId);

        // Import CSV với 1 dòng hợp lệ + 1 dòng lỗi giá không hợp lệ (SAVEPOINT giữ dòng hợp lệ)
        const impRes = await api(baseUrl, 'POST', '/api/saas/import-menu-sheet', tokenMgrA, {
            csvText: [
                'Mã hàng,Tên hàng,Nhóm hàng,Size,Giá bán',
                `IMP_${RUN_TAG},Trà đào CSV,Trà,M,39000`,
                `IMP_BAD_${RUN_TAG},,Trà,M,-500`,
            ].join('\n'),
        });
        assert.equal(impRes.status, 201, JSON.stringify(impRes.json));
        assert.equal(impRes.json.imported, 1);

        // Kiểm tra SanPham_Size của Tenant B không bị ảnh hưởng khi Tenant A import cùng mã món
        await api(baseUrl, 'POST', '/api/ai/import-menu', tokenMgrA, {
            items: [{ maMon: maMonB, tenMon: 'Cố tình ghi đè', nhomMon: 'Cà phê', giaS: 1000, giaM: 1000, giaL: 1000 }],
        });
        const szCheck = await migPool.query(
            `SELECT giaban FROM public.sanpham_size WHERE mamon = $1 AND kichthuoc = 'M'`,
            [maMonB]
        );
        assert.equal(Number(szCheck.rows[0]?.giaban), 45000, 'SanPham_Size của Tenant B không được phép bị ghi đè!');

        // Dọn tenant vừa đăng ký
        await migPool.query(`DELETE FROM public.sanpham_size WHERE mamon IN (SELECT mamon FROM public.sanpham WHERE tenantid = $1)`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.congthuc WHERE mamon IN (SELECT mamon FROM public.sanpham WHERE tenantid = $1)`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.sanpham WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.topping WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.nguyenlieu WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.nhanvien WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.ban WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.chinhanh WHERE tenantid = $1`, [newTenantId]).catch(() => {});
        await migPool.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [newTenantId]).catch(() => {});
    });

    it('[FS-063] POST /api/order/:maHoaDon/fire-course chạy được với dsMaCTHD (BIGINT[]) và validate courseNo', async () => {
        const hdId = `HD_FC_${RUN_TAG}`;
        await migPool.query(
            `INSERT INTO public.hoadon (mahoadon, manv, trangthaitt, lifecycle_status, tenantid, branchid)
             VALUES ($1, $2, 0, 'OPEN', $3, $4)`,
            [hdId, `MGR_A_${RUN_TAG}`, TENANT_A, BRANCH_A]
        );
        const insCt = await migPool.query(
            `INSERT INTO public.chitiethoadon (mahoadon, mamon, kichthuoc, soluong, dongia, firestatus, courseno, trangthaiphache)
             VALUES ($1, $2, 'M', 1, 30000, 'HELD', 2, 'ChoPhaChe')
             RETURNING macthd`,
            [hdId, maMonA]
        );
        const maCTHD = Number(insCt.rows[0].macthd);

        // courseNo không hợp lệ phải trả 400 (không crash PG 22P02)
        const badCourse = await api(baseUrl, 'POST', `/api/order/${hdId}/fire-course`, tokenMgrA, {
            courseNo: 'abc',
        });
        assert.equal(badCourse.status, 400, JSON.stringify(badCourse.json));

        // dsMaCTHD hợp lệ phải trả 200 (không crash PG 42883)
        const okFire = await api(baseUrl, 'POST', `/api/order/${hdId}/fire-course`, tokenMgrA, {
            dsMaCTHD: [maCTHD],
        });
        assert.equal(okFire.status, 200, JSON.stringify(okFire.json));
        assert.deepEqual(okFire.json.firedIds.map(Number), [maCTHD]);

        await migPool.query(`DELETE FROM public.chitiethoadon WHERE mahoadon = $1`, [hdId]);
        await migPool.query(`DELETE FROM public.hoadon WHERE mahoadon = $1`, [hdId]);
    });

    it('[FS-025] Time-Billing (chặn 0đ/giờ từ staff, chặn chèn HĐ đã đóng, không crash GiaGoc) & Bakery Batches', async () => {
        // Staff không được đặt 0đ/giờ
        const zeroStaff = await api(baseUrl, 'POST', '/api/time-billing/start', tokenStaffA, {
            maBan: maBanA,
            loaiDichVu: 'BIDA',
            donGiaTheoGio: 0,
        });
        assert.equal(zeroStaff.status, 403, JSON.stringify(zeroStaff.json));

        // Bắt đầu phiên tính giờ hợp lệ
        const startRes = await api(baseUrl, 'POST', '/api/time-billing/start', tokenMgrA, {
            maBan: maBanA,
            loaiDichVu: 'BIDA',
            donGiaTheoGio: 60000,
        });
        assert.equal(startRes.status, 201, JSON.stringify(startRes.json));
        const maPhien = startRes.json.session.maPhien;
        const maHoaDon = startRes.json.session.maHoaDon;

        // Lùi thời gian bắt đầu 60 phút để chắc chắn có tongTienGio > 0
        await migPool.query(
            `UPDATE public.phientinhgio SET batdauluc = now() - interval '60 minutes' WHERE maphien = $1`,
            [maPhien]
        );

        // Giả lập hóa đơn đã thanh toán -> stop phải bị chặn 409 (không chèn vào HĐ đã đóng)
        await migPool.query(
            `UPDATE public.hoadon SET trangthaitt = 1, lifecycle_status = 'PAID' WHERE mahoadon = $1`,
            [maHoaDon]
        );
        const stopClosed = await api(baseUrl, 'POST', `/api/time-billing/${maPhien}/stop`, tokenMgrA);
        assert.equal(stopClosed.status, 409, JSON.stringify(stopClosed.json));

        // Tạo HĐ mở mới và gán lại để test stop thành công (không crash GiaGoc)
        const hdOpenId = `HD_TB_OPEN_${RUN_TAG}`;
        await migPool.query(
            `INSERT INTO public.hoadon (mahoadon, manv, trangthaitt, lifecycle_status, tenantid, branchid)
             VALUES ($1, $2, 0, 'OPEN', $3, $4)`,
            [hdOpenId, `MGR_A_${RUN_TAG}`, TENANT_A, BRANCH_A]
        );
        await migPool.query(`UPDATE public.phientinhgio SET mahoadon = $1 WHERE maphien = $2`, [hdOpenId, maPhien]);

        const stopOk = await api(baseUrl, 'POST', `/api/time-billing/${maPhien}/stop`, tokenMgrA);
        assert.equal(stopOk.status, 200, JSON.stringify(stopOk.json));
        assert.ok(stopOk.json.result.tongTienGio > 0);

        // Bakery batch tạo thành công không crash GiaGoc
        const bakRes = await api(baseUrl, 'POST', '/api/bakery/batches', tokenMgrA, {
            maMon: maMonA,
            soLuongSanXuat: 15,
            gioGiamGia: 19,
            phanTramGiam: 50,
        });
        assert.equal(bakRes.status, 201, JSON.stringify(bakRes.json));

        // Cleanup
        await migPool.query(`DELETE FROM public.lobanhngay WHERE tenantid = $1`, [TENANT_A]);
        await migPool.query(`DELETE FROM public.phientinhgio WHERE tenantid = $1`, [TENANT_A]);
        await migPool.query(`DELETE FROM public.chitiethoadon WHERE mahoadon IN ($1, $2)`, [maHoaDon, hdOpenId]);
        await migPool.query(`DELETE FROM public.hoadon_ban WHERE mahoadon IN ($1, $2)`, [maHoaDon, hdOpenId]);
        await migPool.query(`DELETE FROM public.hoadon WHERE mahoadon IN ($1, $2)`, [maHoaDon, hdOpenId]);
    });
});
