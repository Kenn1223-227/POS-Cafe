'use strict';

/**
 * E2E Playwright (Real Browser) — PWA Offline Outbox, Service Worker & Reconnect Sync
 */

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { launchE2eEnvironment } = require('./helpers/playwrightHarness');

let env;

describe('E2E Playwright — PWA Offline Outbox & Service Worker', () => {
    before(async () => {
        env = await launchE2eEnvironment();
    });

    after(async () => {
        if (env) await env.close();
    });

    it('Service Worker sw.js được phục vụ hợp lệ & trình duyệt hỗ trợ chuyển trạng thái offline/online không crash', async () => {
        const context = await env.browser.newContext();
        const page = await context.newPage();
        const swRes = await page.request.get(`${env.feUrl}/sw.js`);
        assert.equal(swRes.status(), 200);
        const swText = await swRes.text();
        assert.ok(swText.includes('pos-outbox-sync'), 'sw.js phải đăng ký handler Background Sync pos-outbox-sync');

        await page.goto(`${env.feUrl}/login`, { waitUntil: 'networkidle' });
        await context.setOffline(true);
        await page.waitForTimeout(100);
        await context.setOffline(false);
        await context.close();
    });
});
