'use strict';

/**
 * E2E Playwright (Real Browser) — Impersonation Banner, Route Guards & Architecture
 */

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { launchE2eEnvironment } = require('./helpers/playwrightHarness');

let env;

describe('E2E Playwright — Impersonation Banner & Route Guards', () => {
    before(async () => {
        env = await launchE2eEnvironment();
    });

    after(async () => {
        if (env) await env.close();
    });

    it('Truy cập /super-admin, /barista, /waiter, /stocktake khi chưa đăng nhập đều chuyển hướng an toàn về trang login', async () => {
        const context = await env.browser.newContext();
        const page = await context.newPage();

        await page.goto(`${env.feUrl}/super-admin`, { waitUntil: 'networkidle' });
        assert.ok(page.url().includes('/super-admin/login'));

        for (const p of ['/barista', '/waiter', '/stocktake']) {
            await page.goto(`${env.feUrl}${p}`, { waitUntil: 'networkidle' });
            assert.ok(page.url().includes('/login'), `${p} phải chuyển hướng về /login`);
        }
        await context.close();
    });
});
