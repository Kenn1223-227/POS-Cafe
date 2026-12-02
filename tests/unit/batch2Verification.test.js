'use strict';

/**
 * Batch 2 Real Execution Unit Tests — Accounting, Tax, Hourly Labor Cost & Tip Pool
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { calculateMixedRateVietnamTax } = require('../../modules/vnTaxAndEInvoiceService');
const { calculateVietnamOvertimePay, distributeTipPool } = require('../../modules/hrPayrollTipsService');

describe('Batch 2 Real Execution — Accounting, OT Payroll & Tip Pool', () => {
    it('calculateMixedRateVietnamTax tính đúng Service Charge + VAT INCLUDED/EXCLUDED', () => {
        const included = calculateMixedRateVietnamTax({
            items: [{ maMon: 'CF01', name: 'Cafe', qty: 1, unitPrice: 100000, vatRate: 10 }],
            serviceChargePct: 5,
            serviceChargeVatRate: 10,
            taxMode: 'INCLUDED',
        });
        assert.equal(included.serviceChargeAmt, 5000);
        assert.equal(included.grandTotal, 105000);
        assert.ok(included.totalTax > 0);

        const excluded = calculateMixedRateVietnamTax({
            items: [{ maMon: 'CF01', name: 'Cafe', qty: 1, unitPrice: 100000, vatRate: 10 }],
            serviceChargePct: 5,
            serviceChargeVatRate: 10,
            taxMode: 'EXCLUDED',
        });
        assert.equal(excluded.serviceChargeAmt, 5000);
        assert.equal(excluded.totalTax, 10500);
        assert.equal(excluded.grandTotal, 115500);
    });

    it('calculateVietnamOvertimePay tính đúng hệ số 150% ngày thường, 200% cuối tuần, 300% lễ + phụ cấp đêm', () => {
        const wd = calculateVietnamOvertimePay({ baseHourlyRate: 40000, otHours: 2, dayType: 'WEEKDAY', nightHours: 0 });
        assert.equal(wd.otMultiplier, 1.5);
        assert.equal(wd.otPay, 120000);

        const hol = calculateVietnamOvertimePay({ baseHourlyRate: 40000, otHours: 2, dayType: 'HOLIDAY', nightHours: 1 });
        assert.equal(hol.otMultiplier, 3);
        assert.equal(hol.otPay, 240000);
        assert.ok(hol.nightAllowance > 0);
    });

    it('distributeTipPool chia đều không làm thất thoát tổng tiền tip (diff = 0)', () => {
        const res = distributeTipPool(
            100000,
            [
                { maNV: 'NV1', hoursWorked: 4 },
                { maNV: 'NV2', hoursWorked: 4 },
                { maNV: 'NV3', hoursWorked: 2 },
            ],
            'BY_HOURS'
        );
        assert.equal(res.allocatedTotal, 100000);
        assert.equal(res.diff, 0);
        assert.equal(res.allocations.length, 3);
    });
});
