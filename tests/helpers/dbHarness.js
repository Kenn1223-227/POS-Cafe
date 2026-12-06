const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const dotenv = require('dotenv');
const { Pool } = require('pg');

const envTestPath = path.join(__dirname, '..', '..', '.env.test');
if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath, quiet: true });
} else {
    dotenv.config({ quiet: true });
}

if (process.env.NODE_ENV === 'test') {
    const testEnvDefaults = {
        JWT_SECRET: 'test_jwt_secret_minimum_64_chars_for_automated_wave1_wave4_test_suite_0001',
        REFRESH_TOKEN_SECRET: 'test_refresh_token_secret_independent_64_chars_ci_test_suite_0002',
        WEBHOOK_ENCRYPTION_KEY: 'test_webhook_encryption_key_independent_64_chars_ci_test_suite_0003',
        DATA_ENCRYPTION_KEY: 'test_data_encryption_key_independent_64_chars_ci_test_suite_0004',
        OFFLINE_SYNC_SECRET: 'test_offline_sync_secret_independent_64_chars_ci_test_suite_0005',
        PRINT_TOKEN_SECRET: 'test_print_token_secret_independent_64_chars_ci_test_suite_0006',
        PLATFORM_ADMIN_PASSWORD: 'TestPlatformAdminPassword!2026',
        SEPAY_API_KEY: 'test_sepay_webhook_key_wave1',
    };
    for (const [k, v] of Object.entries(testEnvDefaults)) {
        if (!String(process.env[k] || '').trim()) {
            process.env[k] = v;
        }
    }
}

function getRuntimeConnectionString() {
    return String(process.env.TEST_APP_RUNTIME_URL || process.env.APP_RUNTIME_DATABASE_URL || '').trim();
}

function getMigrationConnectionString() {
    return String(process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || '').trim();
}

const { buildSslConfig, sanitizePgConnectionString } = require('../../src/core/dbSslConfig');

function getPlatformConnectionString() {
    return String(
        process.env.PLATFORM_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || ''
    ).trim();
}

function buildSsl(connStr) {
    if (!connStr) return false;
    return buildSslConfig(connStr);
}

function createRuntimePool() {
    const connStr = getRuntimeConnectionString();
    if (!connStr) {
        throw new Error(
            'Thiếu TEST_APP_RUNTIME_URL (role app_runtime NOBYPASSRLS). Hãy chạy `docker compose -f docker-compose.test.yml up -d` và copy `.env.test.example` thành `.env.test`!'
        );
    }
    return new Pool({
        connectionString: sanitizePgConnectionString(connStr),
        ssl: buildSsl(connStr),
        max: 5,
        connectionTimeoutMillis: 8000,
    });
}

function createMigrationPool() {
    const connStr = getMigrationConnectionString();
    if (!connStr) {
        throw new Error('Thiếu MIGRATION_DATABASE_URL hoặc DATABASE_URL!');
    }
    return new Pool({
        connectionString: sanitizePgConnectionString(connStr),
        ssl: buildSsl(connStr),
        max: 3,
        connectionTimeoutMillis: 8000,
    });
}

function createPlatformPool() {
    const connStr = getPlatformConnectionString();
    if (!connStr) {
        throw new Error('Thiếu PLATFORM_DATABASE_URL hoặc MIGRATION_DATABASE_URL!');
    }
    return new Pool({
        connectionString: sanitizePgConnectionString(connStr),
        ssl: buildSsl(connStr),
        max: 3,
        connectionTimeoutMillis: 8000,
    });
}

async function assertAppRuntimeNoBypassRls(pool) {
    const res = await pool.query(
        `SELECT current_user AS role_name, rolsuper, rolbypassrls
           FROM pg_roles
          WHERE rolname = current_user`
    );
    assert.equal(res.rows.length, 1, 'Không đọc được thông tin role hiện tại từ pg_roles');
    const row = res.rows[0];
    assert.equal(
        row.rolbypassrls,
        false,
        `VI PHẠM BẢO MẬT: Role "${row.role_name}" đang có rolbypassrls = true! Integration test BẮT BUỘC chạy dưới role NOBYPASSRLS.`
    );
    assert.equal(
        row.rolsuper,
        false,
        `VI PHẠM BẢO MẬT: Role "${row.role_name}" đang có rolsuper = true! Integration test BẮT BUỘC chạy dưới role non-superuser.`
    );
    return row;
}

async function withTenantTx(pool, tenantId, fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [String(tenantId)]);
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    getRuntimeConnectionString,
    getMigrationConnectionString,
    getPlatformConnectionString,
    createRuntimePool,
    createMigrationPool,
    createPlatformPool,
    assertAppRuntimeNoBypassRls,
    withTenantTx,
};
