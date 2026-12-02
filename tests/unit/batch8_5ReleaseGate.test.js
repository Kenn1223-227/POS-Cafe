'use strict';

/**
 * Batch 8.5 Real Execution Unit Tests — Release Gate Guards (Auto-DDL Lock, SSL Config, Date Validator)
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { buildSslConfig } = require('../../src/core/dbSslConfig');
const { parseOptionalIsoDate } = require('../../src/core/dateValidation');

describe('Batch 8.5 Real Execution — Production Release Gate Guards', () => {
    it('buildSslConfig luôn bật rejectUnauthorized=true cho kết nối DB từ xa', () => {
        const prevCa = process.env.DB_SSL_CA;
        delete process.env.DB_SSL_CA;
        try {
            assert.deepEqual(buildSslConfig('postgres://u:p@prod-db.render.com:5432/pos'), { rejectUnauthorized: true });
            assert.equal(buildSslConfig('postgres://u:p@127.0.0.1:5433/pos'), false);
        } finally {
            if (prevCa !== undefined) process.env.DB_SSL_CA = prevCa;
        }
    });

    it('parseOptionalIsoDate ném lỗi 400 INVALID_DATE_FORMAT cho ngày không hợp lệ', () => {
        assert.throws(
            () => parseOptionalIsoDate('2026-02-30', 'tuNgay'),
            (err) => err.status === 400 && err.code === 'INVALID_DATE_FORMAT'
        );
        assert.equal(parseOptionalIsoDate(null, 'tuNgay'), null);
        assert.equal(parseOptionalIsoDate('2026-11-30', 'tuNgay'), '2026-11-30');
    });
});
