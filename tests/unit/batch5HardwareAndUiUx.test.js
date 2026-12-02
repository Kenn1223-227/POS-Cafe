'use strict';

/**
 * Batch 5 Real Execution Unit Tests — Hardware Print Builders (TSPL & ESC/POS)
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { coerceTsplDimensionMm, escapeTsplSafe, buildCupLabelsTspl } = require('../../local-print-bridge/tsplBuilder');
const { decodeValidatedRasterBase64, buildCashDrawerKickBuffer, boDauTiengViet } = require('../../local-print-bridge/escposBuilder');

describe('Batch 5 Real Execution — Print Bridge Hardware Builders', () => {
    it('coerceTsplDimensionMm chặn giá trị ngoài ngưỡng và chuỗi injection', () => {
        assert.equal(coerceTsplDimensionMm('50\r\nCLS\r\nPRINT 1', 50), 50);
        assert.equal(coerceTsplDimensionMm(999, 50, { min: 20, max: 120 }), 120);
        assert.equal(coerceTsplDimensionMm(40, 50, { min: 20, max: 120 }), 40);
    });

    it('escapeTsplSafe & buildCupLabelsTspl loại bỏ hoàn toàn lệnh điều khiển TSPL tiêm qua tên món', () => {
        const clean = escapeTsplSafe('Trà Sữa"\r\nCLS\r\nPRINT 1');
        assert.equal(clean.includes('\r'), false);
        assert.equal(clean.includes('\n'), false);
        assert.equal(clean.includes('"'), false);

        const built = buildCupLabelsTspl({
            hoaDon: { maHoaDon: 'HD01', danhSachMon: [{ tenMon: 'Cà phê"\nCLS', kichThuoc: 'M', soLuong: 1 }] },
            widthMm: '50\nPRINT 1',
            heightMm: 30,
        });
        const str = built.buffer.toString('utf8');
        assert.equal(built.cupCount, 1);
        assert.equal(str.includes('PRINT 99'), false);
    });

    it('decodeValidatedRasterBase64 chặn lệnh mở két ESC p (0x1B 0x70) ẩn trong rasterBase64', () => {
        const malicious = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xff]).toString('base64');
        assert.throws(() => decodeValidatedRasterBase64(malicious), /GS v 0|ESC|lệnh/i);

        const kickBuf = buildCashDrawerKickBuffer();
        assert.equal(kickBuf[0], 0x1b);
        assert.equal(kickBuf[1], 0x70);
        assert.equal(boDauTiengViet('Cà phê sữa đá'), 'Ca phe sua da');
    });
});
