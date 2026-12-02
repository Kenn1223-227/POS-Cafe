'use strict';

/**
 * Batch 4.1 — Unit Test Suite (Pure Engines, Validators, SSL & Bounded Maps)
 * Không dùng fs.readFileSync + regex. Thực thi trực tiếp các hàm và module.
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildSslConfig } = require('../../src/core/dbSslConfig');
const { isValidIsoDate, parseOptionalIsoDate, setBoundedMap } = require('../../src/core/dateValidation');
const { tinhTienPhienGio, tinhDuBaoNhapKho60Ngay } = require('../../modules/ecosystemPhase8Routes');
const pkg = require('../../package.json');

describe('Batch 4.1 Unit — FS-107, FS-120, FS-121, FS-122', () => {
    it('FS-107: package.json không còn @supabase/server & buildSslConfig không bao giờ trả rejectUnauthorized: false', () => {
        assert.equal(pkg.dependencies['@supabase/server'], undefined);

        assert.equal(buildSslConfig('postgres://user:pass@localhost:5432/pos'), false);
        assert.equal(buildSslConfig('postgres://user:pass@127.0.0.1:5433/pos'), false);

        const remoteSsl = buildSslConfig('postgres://user:pass@db.example.com:5432/pos');
        assert.deepEqual(remoteSsl, { rejectUnauthorized: true });
    });

    it('FS-120: isValidIsoDate & parseOptionalIsoDate chặn ngày sai lịch (2026-02-31, 2026-13-01) với HTTP 400', () => {
        assert.equal(isValidIsoDate('2026-02-28'), true);
        assert.equal(isValidIsoDate('2024-02-29'), true);
        assert.equal(isValidIsoDate('2026-02-29'), false);
        assert.equal(isValidIsoDate('2026-02-31'), false);
        assert.equal(isValidIsoDate('2026-13-01'), false);
        assert.equal(isValidIsoDate('not-a-date'), false);

        assert.equal(parseOptionalIsoDate('', 'tuNgay'), null);
        assert.equal(parseOptionalIsoDate('2026-12-02', 'tuNgay'), '2026-12-02');
        assert.throws(
            () => parseOptionalIsoDate('2026-02-31', 'tuNgay'),
            (err) => err.status === 400 && err.code === 'INVALID_DATE_FORMAT'
        );
    });

    it('FS-120: setBoundedMap giới hạn kích thước tối đa và đẩy phần tử cũ nhất (FIFO)', () => {
        const m = new Map();
        setBoundedMap(m, 'a', 1, 3);
        setBoundedMap(m, 'b', 2, 3);
        setBoundedMap(m, 'c', 3, 3);
        setBoundedMap(m, 'd', 4, 3);
        assert.equal(m.size, 3);
        assert.equal(m.has('a'), false);
        assert.deepEqual([...m.entries()], [['b', 2], ['c', 3], ['d', 4]]);
    });

    it('FS-121: tinhDuBaoNhapKho60Ngay chia trung bình theo đúng số ngày cửa sổ (60 / 14 / 8) thay vì chỉ số ngày có bán', () => {
        // 1 ngày bán 600g trong cửa sổ 60 ngày -> avgAll = 600 / 60 = 10 (không phải 600 / 1 = 600!)
        const res = tinhDuBaoNhapKho60Ngay(
            [{ manl: 'NL01', tongtieuhao: 600, thutrongtuan: 4, trong14ngay: true }],
            [{ manl: 'NL01', tennl: 'Bột Matcha', donvitinh: 'g', soluongton: 5, hanmuccanhbao: 10, giavondonvi: 100 }],
            new Date('2026-12-03T10:00:00+07:00') // Thứ 5 (dow = 4)
        );
        const item = res.danhSach[0];
        assert.equal(item.trungBinh60Ngay, 10);
        // sameDow = 600 / 8 = 75; last14 = 600 / 14 = 42.857
        assert.equal(item.trungBinhCungThu, 75);
        assert.ok(item.duBaoNgayMai < 100, `duBaoNgayMai (${item.duBaoNgayMai}) không bị thổi phồng lên 600+`);
    });

    it('FS-122: tinhTienPhienGio tính đúng khung giờ cao điểm qua đêm (22h–02h) và trừ đúng khoảng tạm dừng', () => {
        // Phiên 22:00 - 02:00 VN (4 tiếng = 240 phút), khung cao điểm qua đêm 22..2, hệ số 1.5x
        const overnight = tinhTienPhienGio({
            batDauLuc: '2026-12-02T22:00:00+07:00',
            ketThucLuc: '2026-12-03T02:00:00+07:00',
            donGiaTheoGio: 100000,
            khungGioCaoDiem: { startHour: 22, endHour: 2, multiplier: 1.5 },
        });
        assert.equal(overnight.soPhutSuDung, 240);
        assert.equal(overnight.soPhutCaoDiem, 240);
        assert.equal(overnight.soPhutThuong, 0);
        assert.equal(overnight.tongTienGio, 600000);

        // Phiên 16:00 - 19:30 VN, tạm dừng 16:30 - 18:30 (120 phút), cao điểm 18..23 (1.5x)
        // Thực chơi: 16:00-16:30 (30p thường) + 18:30-19:30 (60p cao điểm)
        const pausedExact = tinhTienPhienGio({
            batDauLuc: '2026-12-02T16:00:00+07:00',
            ketThucLuc: '2026-12-02T19:30:00+07:00',
            donGiaTheoGio: 60000,
            khungGioCaoDiem: { startHour: 18, endHour: 23, multiplier: 1.5 },
            soPhutTamDung: 120,
            pausedIntervals: [{ start: '2026-12-02T16:30:00+07:00', end: '2026-12-02T18:30:00+07:00' }],
        });
        assert.equal(pausedExact.soPhutSuDung, 90);
        assert.equal(pausedExact.soPhutThuong, 30);
        assert.equal(pausedExact.soPhutCaoDiem, 60);
        // 30p thường (30k) + 60p cao điểm (90k) = 120k
        assert.equal(pausedExact.tongTienGio, 120000);
    });
});
