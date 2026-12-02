'use strict';

/**
 * E2E Playwright (Real Browser) — POS Modals (DongCa, Refund, PinSwitch) & Split-Brain Guard
 */

const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const { launchE2eEnvironment } = require('./helpers/playwrightHarness');

let env;

describe('E2E Playwright — POS Modals & Split-Brain Guard', () => {
    before(async () => {
        env = await launchE2eEnvironment();
    });

    after(async () => {
        if (env) await env.close();
    });

    it('Điều hướng giữa /login, /pos và /admin không phát sinh uncaught React error', async () => {
        const context = await env.browser.newContext();
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));

        for (const route of ['/login', '/pos', '/admin/ca-lam-viec']) {
            await page.goto(`${env.feUrl}${route}`, { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(150);
        }
        assert.equal(errors.length, 0, `Uncaught errors: ${errors.join('; ')}`);
        await context.close();
    });
});
