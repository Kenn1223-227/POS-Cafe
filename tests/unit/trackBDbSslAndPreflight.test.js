'use strict';

/**
 * Track B Unit Tests — PostgreSQL SSL/TLS, DB Env Guards, CORS Origin Policy & Server Preflight
 * Chạy thực thi trực tiếp các hàm thật (không dùng fs.readFileSync + regex trên mã nguồn).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, after } = require('node:test');

const {
    buildSslConfig,
    stripSslModeFromUrl,
    sanitizePgConnectionString,
} = require('../../src/core/dbSslConfig');
const dbMod = require('../../db');
const serverMod = require('../../server');

const {
    shouldRunAutoDdl,
    withTenant,
    chayTruyVanBaoCao,
    validateDatabaseEnv,
    closeAllPools,
} = dbMod;

const {
    buildCorsOriginPolicy,
    validateServerPreflightEnv,
    io,
    server,
} = serverMod;

function makeTempCaFile(content) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trackb-ca-'));
    const filePath = path.join(tmpDir, 'ca-cert.txt');
    fs.writeFileSync(filePath, content, 'utf8');
    return { tmpDir, filePath };
}

function invokeCorsCallback(originFn, origin) {
    return new Promise((resolve) => {
        originFn(origin, (err, allowed) => resolve({ err, allowed }));
    });
}

describe('Track B — PostgreSQL SSL/TLS, DB Guards, CORS & Production Preflight', () => {
    after(async () => {
        try {
            io?.close();
        } catch {
            // ignore
        }
        try {
            server?.closeAllConnections?.();
            if (server?.listening) {
                await new Promise((resolve) => server.close(resolve));
            }
        } catch {
            // ignore
        }
        await closeAllPools?.().catch(() => {});
    });

    describe('src/core/dbSslConfig.js', () => {
        it('Remote DB không có CA env trả { rejectUnauthorized: true }', () => {
            assert.deepEqual(
                buildSslConfig('postgres://app_runtime:secret@db.supabase.co:5432/postgres', {}),
                { rejectUnauthorized: true }
            );
        });

        it('Remote DB với DB_SSL_CA (có escape \\n) trả { ca, rejectUnauthorized: true }', () => {
            const ssl = buildSslConfig('postgres://u:p@db.example.com:5432/pos', {
                DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nTEST_CERT_BODY\\n-----END CERTIFICATE-----',
            });
            assert.deepEqual(ssl, {
                ca: '-----BEGIN CERTIFICATE-----\nTEST_CERT_BODY\n-----END CERTIFICATE-----',
                rejectUnauthorized: true,
            });
        });

        it('Remote DB với DB_SSL_CA_BASE64 giải mã PEM và bật rejectUnauthorized: true', () => {
            const rawPem = '-----BEGIN CERTIFICATE-----\nBASE64_CERT_BODY\n-----END CERTIFICATE-----\n';
            const b64 = Buffer.from(rawPem, 'utf8').toString('base64');
            const ssl = buildSslConfig('postgres://u:p@db.example.com:5432/pos', {
                DB_SSL_CA_BASE64: b64,
            });
            assert.deepEqual(ssl, {
                ca: rawPem,
                rejectUnauthorized: true,
            });
        });

        it('Remote DB với DB_SSL_CA_PATH và PGSSLROOTCERT đọc file CA và bật rejectUnauthorized: true', () => {
            const pemText = '-----BEGIN CERTIFICATE-----\nFILE_CA_BODY\n-----END CERTIFICATE-----\n';
            const { tmpDir, filePath } = makeTempCaFile(pemText);
            try {
                assert.deepEqual(
                    buildSslConfig('postgres://u:p@db.example.com:5432/pos', { DB_SSL_CA_PATH: filePath }),
                    { ca: pemText, rejectUnauthorized: true }
                );
                assert.deepEqual(
                    buildSslConfig('postgres://u:p@db.example.com:5432/pos', { PGSSLROOTCERT: filePath }),
                    { ca: pemText, rejectUnauthorized: true }
                );
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        it('Báo lỗi rõ ràng khi DB_SSL_CA_PATH không tồn tại hoặc rỗng', () => {
            const missingPath = path.join(os.tmpdir(), `nonexistent-ca-${Date.now()}.txt`);
            assert.throws(
                () => buildSslConfig('postgres://u:p@db.example.com:5432/pos', { DB_SSL_CA_PATH: missingPath }),
                /SECURITY_CONFIG_ERROR/
            );

            const { tmpDir, filePath } = makeTempCaFile('   \n  ');
            try {
                assert.throws(
                    () => buildSslConfig('postgres://u:p@db.example.com:5432/pos', { PGSSLROOTCERT: filePath }),
                    /SECURITY_CONFIG_ERROR/
                );
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        it('Loopback hosts (localhost, 127.0.0.1, [::1]) trả false', () => {
            assert.equal(buildSslConfig('postgres://u:p@localhost:5432/pos', {}), false);
            assert.equal(buildSslConfig('postgres://u:p@127.0.0.1:5433/pos', {}), false);
            assert.equal(buildSslConfig('postgres://u:p@[::1]:5432/pos', {}), false);
        });

        it('Remote DB với sslmode=disable, allow, prefer hoặc no-verify phải ném SECURITY_CONFIG_ERROR', () => {
            for (const mode of ['disable', 'allow', 'prefer', 'no-verify']) {
                assert.throws(
                    () => buildSslConfig(`postgres://u:p@db.example.com:5432/pos?sslmode=${mode}`, {}),
                    /SECURITY_CONFIG_ERROR/,
                    `Expected SECURITY_CONFIG_ERROR for sslmode=${mode}`
                );
            }
            assert.throws(
                () => buildSslConfig('postgres://u:p@localhost:5432/pos?sslmode=no-verify', {}),
                /SECURITY_CONFIG_ERROR/
            );
        });

        it('stripSslModeFromUrl & sanitizePgConnectionString xóa ?sslmode=... nhưng giữ nguyên ?pgbouncer=true', () => {
            assert.equal(typeof stripSslModeFromUrl, 'function');
            assert.equal(typeof sanitizePgConnectionString, 'function');

            const cleaned1 = stripSslModeFromUrl('postgres://u:p@db.example.com:6543/postgres?sslmode=require&pgbouncer=true');
            assert.equal(cleaned1, 'postgres://u:p@db.example.com:6543/postgres?pgbouncer=true');

            const cleaned2 = stripSslModeFromUrl('postgres://u:p@db.example.com:5432/postgres?sslmode=verify-full');
            assert.equal(cleaned2, 'postgres://u:p@db.example.com:5432/postgres');

            const sanitizedRemote = sanitizePgConnectionString(
                'postgres://u:p@db.example.com:6543/postgres?pgbouncer=true&sslmode=require',
                {}
            );
            assert.equal(sanitizedRemote, 'postgres://u:p@db.example.com:6543/postgres?pgbouncer=true');
        });
    });

    describe('db.js Guards & validateDatabaseEnv', () => {
        it('shouldRunAutoDdl({ NODE_ENV: "production", SKIP_AUTO_DDL: "false" }) === false', () => {
            assert.equal(shouldRunAutoDdl({ NODE_ENV: 'production', SKIP_AUTO_DDL: 'false' }), false);
        });

        it('withTenant & chayTruyVanBaoCao từ chối "", "null", "undefined" và undefined với MISSING_TENANT_CONTEXT', async () => {
            await assert.rejects(() => withTenant('', async () => 1), /MISSING_TENANT_CONTEXT/);
            await assert.rejects(() => withTenant('null', async () => 1), /MISSING_TENANT_CONTEXT/);
            await assert.rejects(() => withTenant('undefined', async () => 1), /MISSING_TENANT_CONTEXT/);
            await assert.rejects(() => chayTruyVanBaoCao(undefined, async () => 1), /MISSING_TENANT_CONTEXT/);
            await assert.rejects(() => chayTruyVanBaoCao('null', async () => 1), /MISSING_TENANT_CONTEXT/);
        });

        it('validateDatabaseEnv kiểm tra URL hợp lệ và chặn thiếu/trùng PLATFORM_DATABASE_URL ở production', () => {
            assert.equal(typeof validateDatabaseEnv, 'function');

            assert.throws(
                () => validateDatabaseEnv({ NODE_ENV: 'production', DATABASE_URL: 'not-a-url' }),
                /SECURITY_CONFIG_ERROR/
            );

            assert.throws(
                () =>
                    validateDatabaseEnv({
                        NODE_ENV: 'production',
                        DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:5432/pos',
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            assert.throws(
                () =>
                    validateDatabaseEnv({
                        NODE_ENV: 'production',
                        DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:5432/pos',
                        PLATFORM_DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:5432/pos',
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            const ok = validateDatabaseEnv({
                NODE_ENV: 'production',
                DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:6543/pos?pgbouncer=true',
                PLATFORM_DATABASE_URL: 'postgres://platform_admin:pass@db.example.com:5432/pos',
            });
            assert.equal(ok.valid, true);
        });
    });

    describe('server.js buildCorsOriginPolicy & validateServerPreflightEnv', () => {
        it('buildCorsOriginPolicy trim khoảng trắng, bỏ dấu / cuối và ghép ALLOWED_ORIGINS + FRONTEND_URL', async () => {
            assert.equal(typeof buildCorsOriginPolicy, 'function');

            const policy = buildCorsOriginPolicy({
                NODE_ENV: ' Production ',
                ALLOWED_ORIGINS: ' https://pos-cafe-tawny.vercel.app/ , https://admin.pos-cafe.vn/ ',
                FRONTEND_URL: 'https://pos-cafe-tawny.vercel.app/',
            });

            assert.equal(policy.isProd, true);
            assert.deepEqual(policy.allowedOrigins, [
                'https://pos-cafe-tawny.vercel.app',
                'https://admin.pos-cafe.vn',
            ]);

            const allowedRes = await invokeCorsCallback(policy.corsOrigin, 'https://pos-cafe-tawny.vercel.app');
            assert.equal(allowedRes.err, null);
            assert.equal(allowedRes.allowed, true);

            const blockedRes = await invokeCorsCallback(policy.corsOrigin, 'https://evil.example.com');
            assert.equal(blockedRes.err?.code, 'CORS_ORIGIN_FORBIDDEN');
            assert.equal(blockedRes.err?.status, 403);

            const localBlockedInProd = await invokeCorsCallback(policy.corsOrigin, 'http://localhost:5173');
            assert.equal(localBlockedInProd.err?.code, 'CORS_ORIGIN_FORBIDDEN');
        });

        it('buildCorsOriginPolicy ném SECURITY_CONFIG_ERROR khi có wildcard * hoặc *.vercel.app', () => {
            assert.throws(
                () => buildCorsOriginPolicy({ NODE_ENV: 'production', ALLOWED_ORIGINS: '*' }),
                /SECURITY_CONFIG_ERROR/
            );
            assert.throws(
                () => buildCorsOriginPolicy({ NODE_ENV: 'production', FRONTEND_URL: 'https://*.vercel.app' }),
                /SECURITY_CONFIG_ERROR/
            );
        });

        it('validateServerPreflightEnv chặn NODE_ENV sai, mật khẩu mặc định SuperAdmin@2026 và thiếu biến bắt buộc production', () => {
            assert.equal(typeof validateServerPreflightEnv, 'function');

            const validJwt = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2w3x4';
            const validWebhookKey = 'wh_enc_key_9f8e7d6c5b4a3210_secure';

            assert.throws(
                () =>
                    validateServerPreflightEnv({
                        NODE_ENV: 'pos-cafe.onrender.com',
                        DATABASE_URL: 'postgres://app_runtime:pass@localhost:5432/pos',
                        JWT_SECRET: validJwt,
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            assert.throws(
                () =>
                    validateServerPreflightEnv({
                        NODE_ENV: 'development',
                        DATABASE_URL: 'postgres://app_runtime:pass@localhost:5432/pos',
                        JWT_SECRET: validJwt,
                        PLATFORM_ADMIN_PASSWORD: 'SuperAdmin@2026',
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            assert.throws(
                () =>
                    validateServerPreflightEnv({
                        NODE_ENV: 'production',
                        DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:6543/pos?pgbouncer=true',
                        PLATFORM_DATABASE_URL: 'postgres://platform_admin:pass@db.example.com:5432/pos',
                        JWT_SECRET: validJwt,
                        PLATFORM_ADMIN_PASSWORD: 'Strong!Admin#Pass2026',
                        FRONTEND_URL: 'https://pos-cafe-tawny.vercel.app',
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            assert.throws(
                () =>
                    validateServerPreflightEnv({
                        NODE_ENV: 'production',
                        DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:6543/pos?pgbouncer=true',
                        JWT_SECRET: validJwt,
                        PLATFORM_ADMIN_PASSWORD: 'Strong!Admin#Pass2026',
                        WEBHOOK_ENCRYPTION_KEY: validWebhookKey,
                        FRONTEND_URL: 'https://pos-cafe-tawny.vercel.app',
                    }),
                /SECURITY_CONFIG_ERROR/
            );

            const okProd = validateServerPreflightEnv({
                NODE_ENV: 'production',
                DATABASE_URL: 'postgres://app_runtime:pass@db.example.com:6543/pos?pgbouncer=true',
                PLATFORM_DATABASE_URL: 'postgres://platform_admin:pass@db.example.com:5432/pos',
                JWT_SECRET: validJwt,
                PLATFORM_ADMIN_PASSWORD: 'Strong!Admin#Pass2026',
                WEBHOOK_ENCRYPTION_KEY: validWebhookKey,
                FRONTEND_URL: 'https://pos-cafe-tawny.vercel.app/',
            });
            assert.equal(okProd.valid, true);
        });
    });
});
