const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { Pool } = require('pg');
const { hashPassword } = require('../password');
const { buildSslConfig } = require('../src/core/dbSslConfig');
const { syncPlatformAdminPasswordFromEnv } = require('../modules/platformAdminRoutes');

const connectionString = String(
    process.env.PLATFORM_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || ''
).trim();

if (!connectionString || !connectionString.startsWith('postgres')) {
    console.error('❌ Lỗi: Cần cấu hình PLATFORM_DATABASE_URL hoặc MIGRATION_DATABASE_URL hợp lệ trong .env.');
    process.exit(1);
}

const pool = new Pool({
    connectionString,
    ssl: buildSslConfig(connectionString),
    max: 2,
    connectionTimeoutMillis: Number(process.env.DB_CONN_TIMEOUT_MS || 30000),
});

(async () => {
    try {
        const result = await syncPlatformAdminPasswordFromEnv(pool, hashPassword, process.env);
        if (!result.synced) {
            process.exitCode = 1;
        }
    } catch (err) {
        console.error('❌ Lỗi đồng bộ mật khẩu Platform Admin:', err.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
