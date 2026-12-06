const path = require('path');
const { Pool } = require('pg');
const { hashPassword } = require('../password');
const { buildSslConfig, sanitizePgConnectionString, sanitizeConnectionErrorText } = require('../src/core/dbSslConfig');
const { syncPlatformAdminPasswordFromEnv } = require('../modules/platformAdminRoutes');

function resolveSyncDbUrl(env = process.env) {
    const isProd = String(env?.NODE_ENV || '').trim().toLowerCase() === 'production';
    const platformUrl = String(env?.PLATFORM_DATABASE_URL || '').trim();
    const fallbackUrl = isProd ? '' : String(env?.MIGRATION_DATABASE_URL || '').trim();
    const connectionString = platformUrl || fallbackUrl;

    if (!connectionString || !connectionString.startsWith('postgres')) {
        if (isProd) {
            throw new Error(
                'Bắt buộc cấu hình PLATFORM_DATABASE_URL hợp lệ trên môi trường Production (không fallback sang MIGRATION_DATABASE_URL)!'
            );
        }
        throw new Error('Cần cấu hình PLATFORM_DATABASE_URL hoặc MIGRATION_DATABASE_URL hợp lệ trong .env.');
    }
    return connectionString;
}

async function runSyncPlatformAdmin(env = process.env, deps = {}) {
    const connectionString = resolveSyncDbUrl(env);
    const createPool =
        deps.createPool ||
        ((connStr) =>
            new Pool({
                connectionString: sanitizePgConnectionString(connStr, env),
                ssl: buildSslConfig(connStr, env),
                max: 2,
                connectionTimeoutMillis: Number(env?.DB_CONN_TIMEOUT_MS || 30000),
            }));

    const pool = createPool(connectionString);
    if (typeof pool.on === 'function') {
        pool.on('error', (err) => {
            console.error('❌ [Platform Admin Sync] Lỗi kết nối DB pool:', sanitizeConnectionErrorText(err?.message || err));
        });
    }

    try {
        return await syncPlatformAdminPasswordFromEnv(pool, deps.hashPassword || hashPassword, env);
    } finally {
        if (typeof pool.end === 'function') {
            await pool.end();
        }
    }
}

if (require.main === module) {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
    (async () => {
        try {
            const result = await runSyncPlatformAdmin(process.env);
            if (!result.synced) {
                process.exitCode = 1;
            }
        } catch (err) {
            console.error('❌ Lỗi đồng bộ mật khẩu Platform Admin:', sanitizeConnectionErrorText(err?.message || err));
            process.exitCode = 1;
        }
    })();
}

module.exports = {
    resolveSyncDbUrl,
    runSyncPlatformAdmin,
};
