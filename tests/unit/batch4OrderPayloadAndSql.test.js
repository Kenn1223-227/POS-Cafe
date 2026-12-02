'use strict';

/**
 * Batch 4 Real Execution Unit Tests — Mixed-Rate VAT, Branch Normalization & Safe WAC
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { calculateMixedRateVietnamTax } = require('../../modules/vnTaxAndEInvoiceService');
const { computeSafeWacOnStockIn, normalizeInventoryBranch } = require('../../modules/inventoryCogsPhase4Engine');

describe('Batch 4 Real Execution — Mixed-Rate VAT & Branch Inventory WAC', () => {
    it('calculateMixedRateVietnamTax tính đúng thuế đa mức 8% / 10% theo EXCLUDED và INCLUDED', () => {
        const excl = calculateMixedRateVietnamTax({
            items: [
                { maMon: 'M1', name: 'Cafe', qty: 1, unitPrice: 100000, vatRate: 8 },
                { maMon: 'M2', name: 'Bia', qty: 1, unitPrice: 100000, vatRate: 10 },
            ],
            taxMode: 'EXCLUDED',
        });
        assert.equal(excl.totalTax, 18000);
        assert.equal(excl.grandTotal, 218000);

        const incl = calculateMixedRateVietnamTax({
            items: [
                { maMon: 'M1', name: 'Cafe', qty: 1, unitPrice: 108000, vatRate: 8 },
                { maMon: 'M2', name: 'Bia', qty: 1, unitPrice: 110000, vatRate: 10 },
            ],
            taxMode: 'INCLUDED',
        });
        assert.equal(incl.totalTax, 18000);
        assert.equal(incl.grandTotal, 218000);
    });

    it('normalizeInventoryBranch không fallback mù quáng sang DEFAULT khi có tenantId', () => {
        assert.equal(normalizeInventoryBranch('T99', ''), 'T99_MAIN');
        assert.equal(normalizeInventoryBranch('T99', 'DEFAULT'), 'T99_MAIN');
        assert.equal(normalizeInventoryBranch('T99', 'CN02'), 'CN02');
    });

    it('computeSafeWacOnStockIn xử lý đúng tồn dương và tồn âm (không chia 0 hoặc ra giá vốn âm)', () => {
        const pos = computeSafeWacOnStockIn({ tonCu: 10, giaVonCu: 20000, slNhapBase: 10, tongTienHang: 300000, chiPhiPhanBo: 0 });
        assert.equal(pos.giaVonMoi, 25000);
        assert.equal(pos.cogsAdjustment, 0);

        const neg = computeSafeWacOnStockIn({ tonCu: -500, giaVonCu: 250, slNhapBase: 200, tongTienHang: 60000, chiPhiPhanBo: 0 });
        assert.equal(neg.giaVonMoi, 250); // Giữ nguyên giaVonCu khi tồn sau nhập vẫn âm
        assert.equal(neg.cogsAdjustment, 10000); // 200 * (300 - 250)
    });
});
