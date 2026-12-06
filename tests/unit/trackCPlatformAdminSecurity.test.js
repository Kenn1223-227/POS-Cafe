'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const { hashPassword, verifyPassword } = require('../../password');
const {
    validatePlatformAdminPassword,
    syncPlatformAdminPasswordFromEnv,
    taoMiddlewarePlatformAdmin,
    setPlatformAdminCookie,
    registerPlatformAdminRoutes,
} = require('../../modules/platformAdminRoutes');
const {
    resolveSyncDbUrl,
    runSyncPlatformAdmin,
} = require('../../scripts/sync-platform-admin');

const JWT_SECRET = 'track-c-unit-test-secret-key-2026';
const JWT_VERIFY_OPTIONS = { algorithms: ['HS256'] };

async function startTestServer(app) {
    return new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((r) => server.close(r)),
            });
        });
    });
}

function createNoopMiddleware() {
    return (_req, _res, next) => next();
}

function buildPlatformApp({ pool, platformPool, envOverrides = {} }) {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = JWT_SECRET;
    const prevEnv = {};
    for (const [k, v] of Object.entries(envOverrides)) {
        prevEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }

    const app = express();
    app.use(express.json());

    registerPlatformAdminRoutes(app, {
        pool,
        platformPool,
        io: null,
        xoaCacheTrangThaiTenant: () => {},
        chayGiaoDich: async (fn) => fn(pool),
        gioiHanDangNhap: createNoopMiddleware(),
        ghiNhanDangNhapSai: () => {},
        xoaDangNhapSai: () => {},
        hashPassword,
        verifyPassword,
        jwt,
        JWT_VERIFY_OPTIONS,
        ghiAuditLog: async () => {},
        guiLoi: (res, err) => {
            res.status(err?.statusCode || 500).json({ message: err?.message || 'Internal Error' });
        },
    });

    const restore = () => {
        if (prevSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevSecret;
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    };

    return { app, restore };
}

test('Track C — Platform Admin Security, Password Sync & Session Isolation', async (t) => {
    await t.test('1. validatePlatformAdminPassword blocks SuperAdmin@2026 (all cases), banned defaults & passwords < 12 chars', () => {
        for (const bad of [
            'SuperAdmin@2026',
            'superadmin@2026',
            'SUPERADMIN@2026',
            '  SuperAdmin@2026  ',
            'admin123',
            'Admin123',
            'superadmin123',
            'password123',
            '12345678',
            'Short1!a',       // 8 chars (< 12)
            'Almost11!aa',    // 11 chars (< 12)
            'nouppercase123!',
            'NOLOWERCASE123!',
            'NoDigitsHere!!',
            'NoSpecialChar123',
        ]) {
            const res = validatePlatformAdminPassword(bad);
            assert.equal(res.valid, false, `Expected "${bad}" to be rejected`);
        }

        const ok = validatePlatformAdminPassword('CafePos#Strong2026!');
        assert.equal(ok.valid, true);
    });

    await t.test('2. POST /api/platform/auth/login immediately returns 401 for SuperAdmin@2026 without calling adminPool.query', async () => {
        const forbiddenHash = await hashPassword('SuperAdmin@2026');
        let dbQueryCalls = 0;
        const mockAdminPool = {
            async query() {
                dbQueryCalls += 1;
                return {
                    rows: [
                        {
                            id: 1,
                            username: 'superadmin',
                            fullname: 'Platform Super Admin',
                            passwordhash: forbiddenHash,
                            role: 'SUPER_ADMIN',
                            isactive: true,
                            token_version: 0,
                        },
                    ],
                };
            },
        };

        const { app, restore } = buildPlatformApp({ pool: mockAdminPool, platformPool: mockAdminPool });
        const srv = await startTestServer(app);
        try {
            for (const pwd of ['SuperAdmin@2026', 'superadmin@2026', 'SUPERADMIN@2026']) {
                const resp = await fetch(`${srv.baseUrl}/api/platform/auth/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: 'superadmin', password: pwd }),
                });
                assert.equal(resp.status, 401);
            }
            assert.equal(dbQueryCalls, 0, 'adminPool.query must NOT be called for forbidden default passwords');
        } finally {
            await srv.close();
            restore();
        }
    });

    await t.test('3. taoMiddlewarePlatformAdmin prioritizes Authorization: Bearer over stale cookie and handles token_version = 0 / NULL', async () => {
        const prevSecret = process.env.JWT_SECRET;
        process.env.JWT_SECRET = JWT_SECRET;
        let queriedPool = false;

        const adminPool = {
            async query(sql, params) {
                queriedPool = true;
                assert.match(sql, /COALESCE\(token_version,\s*0\)/i);
                assert.deepEqual(params, [77]);
                return {
                    rows: [
                        {
                            id: 77,
                            username: 'rootops',
                            fullname: 'Root Operator',
                            role: 'SUPER_ADMIN',
                            isactive: true,
                            token_version: null,
                        },
                    ],
                };
            },
        };

        const app = express();
        const mw = taoMiddlewarePlatformAdmin(adminPool, jwt, JWT_VERIFY_OPTIONS);
        app.get('/test-me', mw, (req, res) => {
            res.json({ admin: req.platformAdmin });
        });

        const srv = await startTestServer(app);
        try {
            const staleCookieToken = jwt.sign(
                { type: 'PLATFORM_ADMIN', adminId: 77, username: 'rootops', role: 'SUPER_ADMIN', tokenVersion: 0 },
                'wrong-secret-or-old-token'
            );
            const freshBearerToken = jwt.sign(
                { type: 'PLATFORM_ADMIN', adminId: 77, username: 'rootops', role: 'SUPER_ADMIN', tokenVersion: 0 },
                JWT_SECRET,
                { expiresIn: '1h' }
            );

            const resp = await fetch(`${srv.baseUrl}/test-me`, {
                headers: {
                    Authorization: `Bearer ${freshBearerToken}`,
                    Cookie: `platform_admin_token=${encodeURIComponent(staleCookieToken)}`,
                },
            });
            assert.equal(resp.status, 200);
            const body = await resp.json();
            assert.equal(body.admin.adminId, 77);
            assert.equal(queriedPool, true);
        } finally {
            await srv.close();
            if (prevSecret === undefined) delete process.env.JWT_SECRET;
            else process.env.JWT_SECRET = prevSecret;
        }
    });

    await t.test('4. setPlatformAdminCookie reads COOKIE_SAMESITE and falls back to COOKIE_SAME_SITE', () => {
        const prevSameSite = process.env.COOKIE_SAMESITE;
        const prevSame_Site = process.env.COOKIE_SAME_SITE;
        const prevNodeEnv = process.env.NODE_ENV;
        try {
            process.env.COOKIE_SAMESITE = 'strict';
            process.env.COOKIE_SAME_SITE = 'lax';
            process.env.NODE_ENV = ' production ';
            const headers1 = {};
            const res1 = { setHeader: (k, v) => { headers1[k] = v; } };
            setPlatformAdminCookie(res1, { secure: false, headers: {} }, 'tok1', 3600);
            assert.match(headers1['Set-Cookie'], /SameSite=Strict/);
            assert.match(headers1['Set-Cookie'], /Secure/);

            delete process.env.COOKIE_SAMESITE;
            process.env.COOKIE_SAME_SITE = 'none';
            process.env.NODE_ENV = 'development';
            const headers2 = {};
            const res2 = { setHeader: (k, v) => { headers2[k] = v; } };
            setPlatformAdminCookie(res2, { secure: false, headers: {} }, 'tok2', 3600);
            assert.match(headers2['Set-Cookie'], /SameSite=None/);
            assert.match(headers2['Set-Cookie'], /Secure/);
        } finally {
            if (prevSameSite === undefined) delete process.env.COOKIE_SAMESITE;
            else process.env.COOKIE_SAMESITE = prevSameSite;
            if (prevSame_Site === undefined) delete process.env.COOKIE_SAME_SITE;
            else process.env.COOKIE_SAME_SITE = prevSame_Site;
            if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = prevNodeEnv;
        }
    });

    await t.test('5. PUT /api/platform/auth/password blocks SuperAdmin@2026 (400), bumps token_version, returns fresh token & sets cookie, and revokes old token (401)', async () => {
        let currentHash = await hashPassword('InitialStrong#2026');
        let currentTokenVersion = 0;

        const mockAdminPool = {
            async query(sql, params) {
                if (/PasswordHash/i.test(sql) && /SELECT/i.test(sql) && /FROM\s+Platform_Admins/i.test(sql)) {
                    return {
                        rows: [
                            {
                                id: 88,
                                username: 'superadmin',
                                fullname: 'Super Admin',
                                role: 'SUPER_ADMIN',
                                passwordhash: currentHash,
                                token_version: currentTokenVersion,
                            },
                        ],
                    };
                }
                if (/SELECT\s+Id,\s*Username/i.test(sql) && /FROM\s+Platform_Admins/i.test(sql)) {
                    return {
                        rows: [
                            {
                                id: 88,
                                username: 'superadmin',
                                fullname: 'Super Admin',
                                role: 'SUPER_ADMIN',
                                isactive: true,
                                token_version: currentTokenVersion,
                            },
                        ],
                    };
                }
                if (/UPDATE\s+Platform_Admins\s+SET\s+PasswordHash/i.test(sql)) {
                    currentHash = params[0];
                    currentTokenVersion += 1;
                    return {
                        rows: [
                            {
                                id: 88,
                                username: 'superadmin',
                                fullname: 'Super Admin',
                                role: 'SUPER_ADMIN',
                                token_version: currentTokenVersion,
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
        };

        const { app, restore } = buildPlatformApp({ pool: mockAdminPool, platformPool: mockAdminPool });
        const srv = await startTestServer(app);
        try {
            const oldToken = jwt.sign(
                { type: 'PLATFORM_ADMIN', adminId: 88, username: 'superadmin', fullName: 'Super Admin', role: 'SUPER_ADMIN', tokenVersion: 0 },
                JWT_SECRET,
                { expiresIn: '1h' }
            );

            // Reject forbidden SuperAdmin@2026
            const badResp = await fetch(`${srv.baseUrl}/api/platform/auth/password`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${oldToken}`,
                },
                body: JSON.stringify({ currentPassword: 'InitialStrong#2026', newPassword: 'SuperAdmin@2026' }),
            });
            assert.equal(badResp.status, 400);

            // Reject same password
            const sameResp = await fetch(`${srv.baseUrl}/api/platform/auth/password`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${oldToken}`,
                },
                body: JSON.stringify({ currentPassword: 'InitialStrong#2026', newPassword: 'InitialStrong#2026' }),
            });
            assert.equal(sameResp.status, 400);

            // Valid password change
            const okResp = await fetch(`${srv.baseUrl}/api/platform/auth/password`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${oldToken}`,
                },
                body: JSON.stringify({ currentPassword: 'InitialStrong#2026', newPassword: 'RotatedStrong#2027' }),
            });
            assert.equal(okResp.status, 200);
            const okBody = await okResp.json();
            assert.ok(okBody.token, 'Must return fresh token');
            assert.notEqual(okBody.token, oldToken);
            const setCookie = okResp.headers.get('set-cookie') || '';
            assert.match(setCookie, /platform_admin_token=/);

            // Old token must fail with 401 PLATFORM_TOKEN_REVOKED
            const oldMe = await fetch(`${srv.baseUrl}/api/platform/me`, {
                headers: { Authorization: `Bearer ${oldToken}` },
            });
            assert.equal(oldMe.status, 401);
            const oldMeBody = await oldMe.json();
            assert.equal(oldMeBody.code, 'PLATFORM_TOKEN_REVOKED');

            // New token must succeed
            const newMe = await fetch(`${srv.baseUrl}/api/platform/me`, {
                headers: { Authorization: `Bearer ${okBody.token}` },
            });
            assert.equal(newMe.status, 200);
        } finally {
            await srv.close();
            restore();
        }
    });

    await t.test('6. syncPlatformAdminPasswordFromEnv hashes valid password, upserts Platform_Admins, bumps token_version, and rejects weak passwords', async () => {
        const queries = [];
        const mockPool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [{ id: 1, username: 'superadmin', token_version: 2 }] };
            },
        };

        const badSync = await syncPlatformAdminPasswordFromEnv(mockPool, hashPassword, {
            PLATFORM_ADMIN_PASSWORD: 'SuperAdmin@2026',
        });
        assert.equal(badSync.synced, false);
        assert.equal(queries.length, 0);

        const okSync = await syncPlatformAdminPasswordFromEnv(mockPool, hashPassword, {
            PLATFORM_ADMIN_USERNAME: 'SuperOps',
            PLATFORM_ADMIN_NAME: 'Ops Lead',
            PLATFORM_ADMIN_PASSWORD: 'UltraSecure#Password2026',
        });
        assert.equal(okSync.synced, true);
        assert.equal(okSync.tokenVersion, 2);
        assert.equal(queries.length, 1);
        assert.match(queries[0].sql, /INSERT INTO Platform_Admins/i);
        assert.match(queries[0].sql, /COALESCE\(Platform_Admins\.token_version,\s*0\)\s*\+\s*1/i);
        assert.equal(queries[0].params[0], 'superops');
        const verified = await verifyPassword('UltraSecure#Password2026', queries[0].params[2]);
        assert.equal(verified.ok, true);
    });

    await t.test('7. registerPlatformAdminRoutes returns 503 PLATFORM_DB_NOT_CONFIGURED if platformPool is missing in NODE_ENV=production', async () => {
        let tenantPoolCalled = false;
        const tenantPool = {
            async query() {
                tenantPoolCalled = true;
                return { rows: [] };
            },
        };

        const { app, restore } = buildPlatformApp({
            pool: tenantPool,
            platformPool: null,
            envOverrides: { NODE_ENV: 'production' },
        });
        const srv = await startTestServer(app);
        try {
            const token = jwt.sign(
                { type: 'PLATFORM_ADMIN', adminId: 1, username: 'superadmin', role: 'SUPER_ADMIN', tokenVersion: 0 },
                JWT_SECRET,
                { expiresIn: '1h' }
            );
            const loginResp = await fetch(`${srv.baseUrl}/api/platform/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'superadmin', password: 'ValidStrong#Password2026' }),
            });
            assert.equal(loginResp.status, 503);
            const loginBody = await loginResp.json();
            assert.equal(loginBody.code, 'PLATFORM_DB_NOT_CONFIGURED');

            const meResp = await fetch(`${srv.baseUrl}/api/platform/me`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(meResp.status, 503);

            const overviewResp = await fetch(`${srv.baseUrl}/api/platform/overview`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(overviewResp.status, 503);
            assert.equal(tenantPoolCalled, false, 'Tenant pool must NEVER be queried when platformPool is missing in production');
        } finally {
            await srv.close();
            restore();
        }
    });

    await t.test('8. Coordinated interfaces: /tenants status filter + 3-arg fallback, CHAIN branchCount persistence, create-renewal-link via adminPool', async () => {
        const calls = [];
        let queryTenantCalled = false;
        const mockTenantPool = {
            async query() {
                return { rows: [] };
            },
            async queryTenant() {
                queryTenantCalled = true;
                return { rows: [] };
            },
        };
        const mockClient = {
            async query(sql, params) {
                calls.push({ sql, params });
                if (/SELECT\s+TenantId/i.test(sql)) {
                    return {
                        rows: [
                            {
                                tenantid: 'TN_1',
                                tenquan: 'Cafe Chuoi',
                                goicuoc: 'PRO',
                                trangthai: 'ACTIVE',
                                trialendsat: null,
                                subscriptionendsat: null,
                                featureflags: {},
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
            release() {},
        };
        const mockAdminPool = {
            async connect() {
                return mockClient;
            },
            async query(sql, params) {
                calls.push({ sql, params });
                if (/FROM\s+Platform_Admins/i.test(sql)) {
                    return {
                        rows: [{ id: 1, username: 'superadmin', fullname: 'Super', role: 'SUPER_ADMIN', isactive: true, token_version: 0 }],
                    };
                }
                if (/fn_platform_list_tenants\(\$1,\s*\$2,\s*\$3,\s*\$4\)/i.test(sql)) {
                    const err = new Error('function public.fn_platform_list_tenants(text, integer, integer, text) does not exist');
                    err.code = '42883';
                    throw err;
                }
                if (/fn_platform_list_tenants\(\$1,\s*\$2,\s*\$3\)/i.test(sql)) {
                    return { rows: [] };
                }
                if (/FROM\s+Tenants(?:\s+t)?\s+WHERE/i.test(sql)) {
                    return { rows: [{ tenantid: 'TN_1', tenquan: 'Cafe Chuoi', goicuoc: 'PRO', featureflags: {}, owner_contact: '0909', active_branches: 1 }] };
                }
                if (/fn_platform_create_renewal_order/i.test(sql)) {
                    return { rows: [{ madonthanhtoan: params[0] }] };
                }
                return { rows: [] };
            },
        };

        const { app, restore } = buildPlatformApp({ pool: mockTenantPool, platformPool: mockAdminPool });
        const srv = await startTestServer(app);
        try {
            const token = jwt.sign(
                { type: 'PLATFORM_ADMIN', adminId: 1, username: 'superadmin', role: 'SUPER_ADMIN', tokenVersion: 0 },
                JWT_SECRET,
                { expiresIn: '1h' }
            );

            // 8a. /tenants with status=ACTIVE falls back to 3-arg if 4-arg throws 42883
            const tnResp = await fetch(`${srv.baseUrl}/api/platform/tenants?page=1&limit=20&q=Cafe&status=ACTIVE`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(tnResp.status, 200);
            assert.ok(calls.some((c) => /fn_platform_list_tenants\(\$1,\s*\$2,\s*\$3,\s*\$4\)/.test(c.sql) && c.params[3] === 'ACTIVE'));
            assert.ok(calls.some((c) => /fn_platform_list_tenants\(\$1,\s*\$2,\s*\$3\)/.test(c.sql)));

            // 8b. PUT entitlements with CHAIN & branchCount=5 persists maxBranches: 5
            const entResp = await fetch(`${srv.baseUrl}/api/platform/tenants/TN_1/entitlements`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ goiCuoc: 'CHAIN', branchCount: 5 }),
            });
            assert.equal(entResp.status, 200);
            const entBody = await entResp.json();
            assert.equal(entBody.tenant.featureFlags.maxBranches, 5);

            // 8c. create-renewal-link uses adminPool & fn_platform_create_renewal_order, NEVER pool.queryTenant
            const renResp = await fetch(`${srv.baseUrl}/api/platform/tenants/TN_1/create-renewal-link`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ soThang: 12 }),
            });
            assert.equal(renResp.status, 201);
            assert.equal(queryTenantCalled, false);
            assert.ok(calls.some((c) => /fn_platform_create_renewal_order/.test(c.sql)));
        } finally {
            await srv.close();
            restore();
        }
    });

    await t.test('9. scripts/sync-platform-admin.js resolveSyncDbUrl requires PLATFORM_DATABASE_URL in production and runSyncPlatformAdmin runs safely', async () => {
        assert.throws(() => {
            resolveSyncDbUrl({
                NODE_ENV: 'production',
                MIGRATION_DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
            });
        }, /PLATFORM_DATABASE_URL/);

        const prodUrl = resolveSyncDbUrl({
            NODE_ENV: 'production',
            PLATFORM_DATABASE_URL: 'postgres://plat:pass@localhost:5432/db',
        });
        assert.equal(prodUrl, 'postgres://plat:pass@localhost:5432/db');

        const devUrl = resolveSyncDbUrl({
            NODE_ENV: 'development',
            MIGRATION_DATABASE_URL: 'postgres://mig:pass@localhost:5432/db',
        });
        assert.equal(devUrl, 'postgres://mig:pass@localhost:5432/db');

        let errorHandlerAttached = false;
        let ended = false;
        const fakePool = {
            on(ev) {
                if (ev === 'error') errorHandlerAttached = true;
            },
            async query() {
                return { rows: [{ id: 1, username: 'superadmin', token_version: 3 }] };
            },
            async end() {
                ended = true;
            },
        };
        const res = await runSyncPlatformAdmin(
            {
                NODE_ENV: 'production',
                PLATFORM_DATABASE_URL: 'postgres://plat:pass@localhost:5432/db',
                PLATFORM_ADMIN_PASSWORD: 'StrongSync#Password2026',
            },
            { createPool: () => fakePool }
        );
        assert.equal(errorHandlerAttached, true);
        assert.equal(ended, true);
        assert.equal(res.synced, true);
    });
});
