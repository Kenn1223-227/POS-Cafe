'use strict';

/**
 * Batch 1 Real Execution Unit Tests — RBAC, Tenant Guard, Permissions & Print Token
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
    choPhepVaiTro,
    coQuyenHan,
    layTenantId,
} = require('../../src/core/auditAndSecurity');
const { issueSignedPrintToken, verifySignedPrintToken } = require('../../src/core/printTokenSecurity');

describe('Batch 1 Real Execution — RBAC, Tenant & Print Token', () => {
    it('layTenantId fail-closed khi thiếu user/tenantId', () => {
        assert.throws(() => layTenantId({ user: {} }), /MISSING_TENANT_CONTEXT/);
        assert.equal(layTenantId({ user: { tenantId: 'T_REAL' } }), 'T_REAL');
    });

    it('choPhepVaiTro(1, 4) cho phép Chủ quán & Thu ngân, chặn Barista (2) với HTTP 403', () => {
        const mw = choPhepVaiTro(1, 4);
        let statusCode = null;
        let body = null;
        let nextCalled = false;
        const res = {
            status(s) {
                statusCode = s;
                return this;
            },
            json(b) {
                body = b;
            },
        };

        mw({ user: { vaiTro: 2 } }, res, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, false);
        assert.equal(statusCode, 403);
        assert.ok(body?.message);

        mw({ user: { vaiTro: 4 } }, res, () => {
            nextCalled = true;
        });
        assert.equal(nextCalled, true);
    });

    it('coQuyenHan tôn trọng permissionsOverride (từ chối hoặc cấp thêm quyền)', () => {
        assert.equal(coQuyenHan({ vaiTro: 1, permissionsOverride: { 'order.refund.approve': false } }, 'order.refund.approve'), false);
        assert.equal(coQuyenHan({ vaiTro: 4, permissionsOverride: { 'order.reprint_receipt': true } }, 'order.reprint_receipt'), true);
        assert.equal(coQuyenHan({ vaiTro: 4, permissionsOverride: {} }, 'order.reprint_receipt'), false);
    });

    it('issueSignedPrintToken & verifySignedPrintToken ký và xác thực chữ ký HMAC thành công, từ chối token giả', () => {
        process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_minimum_64_chars_for_unit_suite_000000001';
        const tok = issueSignedPrintToken({
            tenantId: 'T1',
            branchId: 'CN1',
            maHoaDon: 'HD100',
            soLanIn: 1,
            kind: 'RECEIPT',
        });
        const verified = verifySignedPrintToken(tok);
        assert.equal(verified.ok, true);
        assert.equal(verified.payload.t, 'T1');
        assert.equal(verified.payload.b, 'CN1');
        assert.equal(verified.payload.hd, 'HD100');

        const tampered = verifySignedPrintToken(`${tok}tamper`);
        assert.equal(tampered.ok, false);
        assert.equal(typeof choPhepVaiTro, 'function');
    });
});
