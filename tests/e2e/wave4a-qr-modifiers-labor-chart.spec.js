'use strict';

/**
 * E2E Playwright (Real Browser) — Public QR Order, Modifiers & Idempotency-Key
 */

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { launchE2eEnvironment } = require('./helpers/playwrightHarness');

let env;

describe('E2E Playwright — Public QR Order & Modifiers', () => {
    before(async () => {
        env = await launchE2eEnvironment();
    });

    after(async () => {
        if (env) await env.close();
    });

    it('Trang Public QR (/qr/invalid-token) hiển thị trạng thái lỗi thân thiện trên Chromium thay vì màn hình trắng', async () => {
        const context = await env.browser.newContext();
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));

        await page.goto(`${env.feUrl}/qr/INVALID_QR_TOKEN_TEST`, { waitUntil: 'networkidle' });
        const text = await page.textContent('body');
        assert.ok(text && text.trim().length > 0);
        assert.equal(errors.length, 0);
        await context.close();
    });
});
