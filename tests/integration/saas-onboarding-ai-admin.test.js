'use strict';

/**
 * Batch 4.3 Integration — SaaS Onboarding, AI Menu Importer & Super Admin Console
 * Chạy trên PostgreSQL sạch (app_runtime NOBYPASSRLS) + Express HTTP thật.
 */

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { describe, it, before, after } = require('node:test');
const dotenv = require('dotenv');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const envTestPath = path.join(BACKEND_ROOT, '.env.test');
if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath, override: true, quiet: true });
} else {
    dotenv.config({ quiet: true });
}

const RUNTIME_DB_URL = String(process.env.TEST_APP_RUNTIME_URL || process.env.APP_RUNTIME_DATABASE_URL || '').trim();
const MIGRATION_DB_URL = String(process.env.MIGRATION_DATABASE_URL || '').trim();
if (!RUNTIME_DB_URL || !MIGRATION_DB_URL) {
    throw new Error('[Batch4.3 SaaS] Thiếu TEST_APP_RUNTIME_URL hoặc MIGRATION_DATABASE_URL!');
}

process.env.NODE_ENV = 'test';
process.env.SKIP_AUTO_DDL = 'true';
process.env.DATABASE_URL = RUNTIME_DB_URL;
process.env.PLATFORM_DATABASE_URL = MIGRATION_DB_URL;
process.env.PLATFORM_ADMIN_USERNAME = process.env.PLATFORM_ADMIN_USERNAME || 'superadmin_b43';
process.env.PLATFORM_ADMIN_PASSWORD = process.env.PLATFORM_ADMIN_PASSWORD || 'StrongPlatformPass!B43';

const { createMigrationPool, assertAppRuntimeNoBypassRls, withTenantTx } = require('../helpers/dbHarness');
const { hashPassword } = require('../../password');
const serverMod = require('../../server');
const { parseGia } = require('../../modules/aiMenuImporter');

let migPool;
let baseUrl = '';
const createdTenants = [];

async function api(method, urlPath, { token = null, body = undefined } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { status: res.status, json };
}

describe('Batch 4.3 Integration — SaaS Onboarding, AI Menu Importer & Platform Admin', () => {
    before(async () => {
        migPool = createMigrationPool();
        await assertAppRuntimeNoBypassRls(serverMod.pool);
        await serverMod.runStartupBootstrap();
        const adminHash = await hashPassword(process.env.PLATFORM_ADMIN_PASSWORD);
        await migPool.query(
            `INSERT INTO public.Platform_Admins (Username, FullName, PasswordHash, Role, IsActive)
             VALUES ($1, 'Platform Admin B43', $2, 'SUPER_ADMIN', TRUE)
             ON CONFLICT (Username) DO UPDATE SET PasswordHash = EXCLUDED.PasswordHash, IsActive = TRUE`,
            [String(process.env.PLATFORM_ADMIN_USERNAME).toLowerCase(), adminHash]
        );
        await new Promise((resolve, reject) => {
            serverMod.server.once('error', reject);
            serverMod.server.listen(0, '127.0.0.1', resolve);
        });
        baseUrl = `http://127.0.0.1:${serverMod.server.address().port}`;
    });

    after(async () => {
        try {
            if (migPool) {
                for (const tid of createdTenants) {
                    await withTenantTx(migPool, tid, (c) => c.query(`DELETE FROM public.tenants WHERE tenantid = $1`, [tid])).catch(() => {});
                }
                await migPool.end().catch(() => {});
            }
        } finally {
            if (serverMod.io) {
                await new Promise((resolve) => serverMod.io.close(() => resolve()));
            }
            if (serverMod.server && serverMod.server.listening) {
                await new Promise((r) => serverMod.server.close(r));
            }
            if (typeof serverMod.pool?.closeAllPools === 'function') {
                await serverMod.pool.closeAllPools().catch(() => {});
            } else if (serverMod.pool) {
                await serverMod.pool.end().catch(() => {});
            }
            const redisCluster = require('../../modules/redisCluster');
            if (typeof redisCluster.closeRedisClients === 'function') {
                await redisCluster.closeRedisClients().catch(() => {});
            }
        }
    });

    it('POST /api/saas/register tạo quán mới + Chi nhánh mặc định, chặn tự đăng ký gói CHAIN', async () => {
        const slug = `b43-${Date.now().toString(36)}`;
        const blockedChain = await api('POST', '/api/saas/register', {
            body: {
                tenQuan: 'Chain Attempt',
                tenChuQuan: 'Chủ Quán B43',
                slug: `${slug}-c`,
                tenDangNhap: `adm_${slug}`,
                matKhau: 'StrongPass!123',
                goiCuoc: 'CHAIN',
            },
        });
        assert.ok(blockedChain.status === 400 || blockedChain.status === 403);

        const okReg = await api('POST', '/api/saas/register', {
            body: {
                tenQuan: `Cafe ${slug}`,
                tenChuQuan: 'Chủ Quán B43',
                slug,
                tenDangNhap: `adm_${slug}`,
                matKhau: 'StrongPass!123',
                goiCuoc: 'FREE',
            },
        });
        assert.equal(okReg.status, 201, JSON.stringify(okReg.json));
        const createdTenantId = okReg.json.user?.tenantId || okReg.json.tenantId;
        assert.ok(createdTenantId, `Missing tenantId in register response: ${JSON.stringify(okReg.json)}`);
        createdTenants.push(createdTenantId);
    });

    it('AI Menu Importer: parseGia xử lý chuẩn 45.000 -> 45000 và giữ 0đ', () => {
        assert.equal(parseGia('45.000đ'), 45000);
        assert.equal(parseGia('0đ'), 0);
        assert.equal(parseGia('35,000 VND'), 35000);
    });

    it('Platform Admin Console: đăng nhập chuẩn + từ chối mật khẩu mặc định + phân trang /platform/tenants', async () => {
        const bad = await api('POST', '/api/platform/auth/login', {
            body: { username: 'superadmin', password: 'SuperAdmin@2026' },
        });
        assert.equal(bad.status, 401);

        const ok = await api('POST', '/api/platform/auth/login', {
            body: {
                username: process.env.PLATFORM_ADMIN_USERNAME,
                password: process.env.PLATFORM_ADMIN_PASSWORD,
            },
        });
        assert.equal(ok.status, 200);
        const pTok = ok.json.token;

        const tenantsPage = await api('GET', '/api/platform/tenants?page=1&limit=10', { token: pTok });
        assert.equal(tenantsPage.status, 200);
        assert.ok(Array.isArray(tenantsPage.json.items));
        assert.equal(typeof tenantsPage.json.total, 'number');
    });
});
