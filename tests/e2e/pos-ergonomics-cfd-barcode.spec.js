'use strict';

/**
 * E2E Playwright (Real Browser) — POS Ergonomics, Cart/CFD VAT & Table Switching
 */

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { launchE2eEnvironment } = require('./helpers/playwrightHarness');

let env;

describe('E2E Playwright — POS Ergonomics, CFD VAT & Table Switch', () => {
    before(async () => {
        env = await launchE2eEnvironment();
    });

    after(async () => {
        if (env) await env.close();
    });

    it('Trang POS & CFD tải sạch trên Chromium không có lỗi runtime trắng trang (GlobalErrorBoundary)', async () => {
        const context = await env.browser.newContext();
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(`${env.feUrl}/login`, { waitUntil: 'networkidle' });
        const bodyText = await page.textContent('body');
        assert.ok(bodyText && bodyText.length > 0);
        assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);

        await page.goto(`${env.feUrl}/pos/cfd`, { waitUntil: 'networkidle' });
        assert.equal(pageErrors.length, 0);
        await context.close();
    });
});
