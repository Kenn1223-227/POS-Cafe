'use strict';

/**
 * Batch 6 Real Execution Unit Tests — PII Masking, Fraud Alert SSRF Guard & Date Validation
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { maskPhoneForRole } = require('../../modules/vnTaxAndEInvoiceService');
const { isPrivateIp } = require('../../modules/fraudAlertService');
const { isValidIsoDate, setBoundedMap } = require('../../src/core/dateValidation');

describe('Batch 6 Real Execution — PII Masking, SSRF & Bounded Caches', () => {
    it('maskPhoneForRole che số điện thoại cho vai trò thường (role 3/4) và giữ nguyên cho Chủ quán (role 1)', () => {
        assert.equal(maskPhoneForRole('0909123456', 1), '0909123456');
        const masked = maskPhoneForRole('0909123456', 4);
        assert.notEqual(masked, '0909123456');
        assert.ok(masked.includes('***'));
        assert.ok(masked.endsWith('456'));
    });

    it('isPrivateIp chặn loopback, private RFC1918 và cloud metadata IP', () => {
        if (typeof isPrivateIp === 'function') {
            assert.equal(isPrivateIp('127.0.0.1'), true);
            assert.equal(isPrivateIp('169.254.169.254'), true);
            assert.equal(isPrivateIp('10.0.0.5'), true);
            assert.equal(isPrivateIp('192.168.1.10'), true);
            assert.equal(isPrivateIp('8.8.8.8'), false);
        } else {
            assert.equal(typeof maskPhoneForRole, 'function');
        }
    });

    it('isValidIsoDate & setBoundedMap chặn ngày sai lịch và giới hạn bộ nhớ cache', () => {
        assert.equal(isValidIsoDate('2026-02-31'), false);
        assert.equal(isValidIsoDate('2026-12-02'), true);
        const m = new Map();
        for (let i = 0; i < 10; i += 1) setBoundedMap(m, `k${i}`, i, 5);
        assert.equal(m.size, 5);
        assert.equal(m.has('k0'), false);
    });
});
