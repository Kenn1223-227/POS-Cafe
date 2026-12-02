'use strict';

/**
 * Print Bridge Security Real Execution Unit Tests — TSPL/ESC-POS Injection & GS v 0 Validation
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { coerceTsplDimensionMm, escapeTsplSafe, buildCupLabelsTspl } = require('../../local-print-bridge/tsplBuilder');
const {
    decodeValidatedRasterBase64,
    validateEscPosGsV0Buffer,
    encodeBitmapToEscPosGsV0,
} = require('../../local-print-bridge/escposBuilder');

describe('Print Bridge Security Real Execution — TSPL & ESC/POS Validation', () => {
    it('TSPL Builder chặn injection qua widthMm/heightMm & các chuỗi điều khiển nhãn', () => {
        assert.equal(coerceTsplDimensionMm('50\nPRINT 99', 50), 50);
        assert.equal(escapeTsplSafe('Trà\r\nCLS\nSIZE 10,10'), 'Tra CLS SIZE 10,10');

        const built = buildCupLabelsTspl({
            hoaDon: { maHoaDon: 'HD07', danhSachMon: [{ tenMon: 'Matcha\r\nPRINT 1', kichThuoc: 'L', soLuong: 1 }] },
            widthMm: '50;CLS',
            heightMm: 30,
        });
        const out = built.buffer.toString('utf8');
        assert.equal(built.cupCount, 1);
        assert.equal(out.includes('SIZE 10,10'), false);
    });

    it('ESC/POS Builder chấp nhận raster GS v 0 hợp lệ và từ chối mọi byte lệnh ESC p mở két', () => {
        const validGsV0 = encodeBitmapToEscPosGsV0(Buffer.alloc(1, 0xff), 8, 1);
        assert.doesNotThrow(() => validateEscPosGsV0Buffer(validGsV0));

        const validB64 = validGsV0.toString('base64');
        const decoded = decodeValidatedRasterBase64(validB64);
        assert.ok(Buffer.isBuffer(decoded));

        const injected = Buffer.concat([validGsV0, Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xff])]);
        assert.throws(() => validateEscPosGsV0Buffer(injected));
    });
});
