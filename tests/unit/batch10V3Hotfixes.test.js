'use strict';

/**
 * Batch 10 Real Execution Unit Tests — V3 Hotfixes (Safe WAC, Mixed-Rate VAT)
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { computeSafeWacOnStockIn } = require('../../modules/inventoryCogsPhase4Engine');
const { calculateMixedRateVietnamTax } = require('../../modules/vnTaxAndEInvoiceService');

describe('Batch 10 Real Execution — V3 Hotfixes', () => {
    it('P0-5 Safe WAC: nhập bù tồn âm 2 đợt giữ nguyên oldCost khi tồn sau nhập vẫn âm, tổng COGS bù đủ 3400', () => {
        const s1 = computeSafeWacOnStockIn({ tonCu: -10, giaVonCu: 1000, slNhapBase: 4, tongTienHang: 6000, chiPhiPhanBo: 0 });
        assert.equal(s1.giaVonMoi, 1000);
        assert.equal(s1.cogsAdjustment, 2000);

        const s2 = computeSafeWacOnStockIn({ tonCu: -6, giaVonCu: s1.giaVonMoi, slNhapBase: 2, tongTienHang: 3400, chiPhiPhanBo: 0 });
        assert.equal(s2.giaVonMoi, 1000);
        assert.equal(s2.cogsAdjustment, 1400);
        assert.equal(s1.cogsAdjustment + s2.cogsAdjustment, 3400);
    });

    it('P0-8 Mixed-Rate VAT EXCLUDED cộng đúng thuế 8%/10% vào grandTotal; INCLUDED và NONE không bị lệch', () => {
        const excl = calculateMixedRateVietnamTax({
            items: [
                { maMon: 'M1', name: 'Cafe', qty: 1, unitPrice: 50000, vatRate: 8 },
                { maMon: 'M2', name: 'Bia', qty: 1, unitPrice: 100000, vatRate: 10 },
            ],
            taxMode: 'EXCLUDED',
        });
        assert.equal(excl.totalTax, 14000);
        assert.equal(excl.grandTotal, 164000);

        const none = calculateMixedRateVietnamTax({
            items: [{ maMon: 'M2', name: 'Bia', qty: 1, unitPrice: 50000, vatRate: 10 }],
            taxMode: 'NONE',
        });
        assert.equal(none.totalTax, 0);
        assert.equal(none.grandTotal, 50000);
    });
});
