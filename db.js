const { Pool } = require('pg');
require('dotenv').config();
const { recordDbQueryMetric, getDbMetricsSnapshot, logger } = require('./modules/observability');
const { buildSslConfig, sanitizePgConnectionString, createSecurityConfigError } = require('./src/core/dbSslConfig');

function assertValidPgUrl(rawUrl, varName, env = process.env) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw createSecurityConfigError(`Thiếu biến môi trường ${varName}`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createSecurityConfigError(`${varName} không phải URI PostgreSQL hợp lệ`);
  }
  if ((parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') || !parsed.hostname) {
    throw createSecurityConfigError(`${varName} phải dùng giao thức postgres:// hoặc postgresql:// và có hostname`);
  }
  buildSslConfig(trimmed, env);
  return { raw: trimmed, parsed };
}

function validateDatabaseEnv(env = process.env) {
  const safeEnv = env || {};
  const isProd = String(safeEnv.NODE_ENV || '').trim().toLowerCase() === 'production';

  const dbInfo = assertValidPgUrl(safeEnv.DATABASE_URL, 'DATABASE_URL', safeEnv);

  const reportRaw = String(safeEnv.REPORT_DATABASE_URL || '').trim();
  if (reportRaw) {
    assertValidPgUrl(reportRaw, 'REPORT_DATABASE_URL', safeEnv);
  }

  const platformRaw = String(safeEnv.PLATFORM_DATABASE_URL || '').trim();
  if (isProd && !platformRaw) {
    throw createSecurityConfigError(
      'Môi trường production bắt buộc cấu hình PLATFORM_DATABASE_URL tách biệt khỏi DATABASE_URL'
    );
  }
  if (platformRaw) {
    const platformInfo = assertValidPgUrl(platformRaw, 'PLATFORM_DATABASE_URL', safeEnv);
    if (
      isProd &&
      (platformInfo.raw === dbInfo.raw || platformInfo.parsed.href === dbInfo.parsed.href)
    ) {
      throw createSecurityConfigError(
        'PLATFORM_DATABASE_URL không được trùng với DATABASE_URL trên môi trường production'
      );
    }
  }

  return {
    valid: true,
    isProd,
    hasReportPool: Boolean(reportRaw),
    hasPlatformPool: Boolean(platformRaw),
  };
}

function normalizeRequiredTenantId(tenantId, callerName) {
  const cleanTenant = String(tenantId ?? '').trim();
  const lowered = cleanTenant.toLowerCase();
  if (!cleanTenant || lowered === 'null' || lowered === 'undefined') {
    const err = new Error(`MISSING_TENANT_CONTEXT: ${callerName} yêu cầu tenantId hợp lệ (cấm fallback DEFAULT)`);
    err.code = 'MISSING_TENANT_CONTEXT';
    throw err;
  }
  return cleanTenant;
}

function detectPgBouncer(connStr) {
  const url = String(connStr || '');
  return (
    process.env.DB_DISABLE_STARTUP_TIMEOUT === 'true' ||
    /:6543(\/|\?|$)/.test(url) ||
    /pgbouncer=true/i.test(url)
  );
}

/**
 * [Wave 4B — P2-01] Khóa tuyệt đối Auto-DDL trên môi trường Production.
 * - NODE_ENV === 'production' => BẮT BUỘC trả false (bất kể SKIP_AUTO_DDL có đặt hay không).
 * - SKIP_AUTO_DDL === 'true'  => trả false.
 * - Các môi trường dev/test khác => trả true.
 */
function shouldRunAutoDdl(env = process.env) {
  const safeEnv = env || {};
  if (String(safeEnv.NODE_ENV || '').trim().toLowerCase() === 'production') {
    return false;
  }
  if (String(safeEnv.SKIP_AUTO_DDL || '').trim().toLowerCase() === 'true') {
    return false;
  }
  return true;
}

function instrumentPoolQuery(targetPool, poolLabel = 'primary') {
  const rawPoolQuery = targetPool.query.bind(targetPool);
  targetPool.query = function instrumentedPoolQuery(textOrConfig, values, callback) {
    if (typeof callback === 'function' || typeof values === 'function') {
      return rawPoolQuery(textOrConfig, values, callback);
    }
    const sql = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig?.text || '';
    const startNs = process.hrtime.bigint();
    return rawPoolQuery(textOrConfig, values).then(
      (res) => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        recordDbQueryMetric({ durationMs, sql, pool: poolLabel });
        return res;
      },
      (err) => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        recordDbQueryMetric({ durationMs, sql, pool: poolLabel, error: err });
        throw err;
      }
    );
  };
}

function instrumentClientQuery(client, cleanTenant, poolLabel = 'primary') {
  const rawClientQuery = client.query.bind(client);
  client.query = function instrumentedTenantQuery(textOrConfig, values, callback) {
    if (typeof callback === 'function' || typeof values === 'function') {
      return rawClientQuery(textOrConfig, values, callback);
    }
    const sql = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig?.text || '';
    const startNs = process.hrtime.bigint();
    return rawClientQuery(textOrConfig, values).then(
      (res) => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        recordDbQueryMetric({ durationMs, sql, tenantId: cleanTenant, pool: poolLabel });
        return res;
      },
      (err) => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        recordDbQueryMetric({ durationMs, sql, tenantId: cleanTenant, pool: poolLabel, error: err });
        throw err;
      }
    );
  };
  return rawClientQuery;
}

// Supabase PgBouncer Transaction Pooler (cổng 6543 / pgbouncer=true) có thể từ chối startup parameter statement_timeout.
// Khi chạy qua 6543, statement_timeout được gán trực tiếp ở cấp PostgreSQL Role (ALTER ROLE app_runtime SET statement_timeout = '15s' ở Migration 013).
const dbUrl = String(process.env.DATABASE_URL || '').trim();
const isPgBouncerPooler = detectPgBouncer(dbUrl);

const poolConfig = {
  connectionString: dbUrl ? sanitizePgConnectionString(dbUrl) : process.env.DATABASE_URL,
  ssl: buildSslConfig(dbUrl),
  max: Number(process.env.DB_POOL_MAX || 30),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: Number(process.env.DB_CONN_TIMEOUT_MS || 30000),
};
if (!isPgBouncerPooler) {
  poolConfig.statement_timeout = Number(process.env.DB_STATEMENT_TIMEOUT_MS || 15000);
}

const pool = new Pool(poolConfig);
instrumentPoolQuery(pool, 'primary');

pool.on('connect', () => {
  logger.info('Đã kết nối thành công với cơ sở dữ liệu PostgreSQL qua Connection String', {
    event: 'DB_POOL_CONNECTED',
    pgBouncer: isPgBouncerPooler,
  });
});
pool.on('error', (err) => {
  logger.error('Lỗi kết nối idle trên Primary Pool:', { event: 'DB_POOL_ERROR', error: err.message });
});

// [Wave 4B — P2-01] Read-Replica Pool cho các truy vấn Báo cáo / Analytics nặng
const reportDbUrl = String(process.env.REPORT_DATABASE_URL || '').trim();
const isReadReplicaConfigured = Boolean(reportDbUrl);

let reportPool = pool;
if (isReadReplicaConfigured) {
  const isReportPgBouncer = detectPgBouncer(reportDbUrl);
  const reportPoolConfig = {
    connectionString: sanitizePgConnectionString(reportDbUrl),
    ssl: buildSslConfig(reportDbUrl),
    max: Number(process.env.REPORT_DB_POOL_MAX || process.env.DB_POOL_MAX || 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: Number(process.env.DB_CONN_TIMEOUT_MS || 30000),
  };
  if (!isReportPgBouncer) {
    reportPoolConfig.statement_timeout = Number(process.env.REPORT_DB_STATEMENT_TIMEOUT_MS || 30000);
  }
  reportPool = new Pool(reportPoolConfig);
  instrumentPoolQuery(reportPool, 'read_replica');
  reportPool.on('connect', () => {
    logger.info('Đã kết nối Read-Replica Pool (REPORT_DATABASE_URL) cho báo cáo', {
      event: 'DB_REPORT_POOL_CONNECTED',
      pgBouncer: isReportPgBouncer,
    });
  });
  reportPool.on('error', (err) => {
    logger.error('Lỗi kết nối idle trên Read-Replica Pool:', { event: 'DB_REPORT_POOL_ERROR', error: err.message });
  });
}

// [Batch 8.6 — Phương án A] Platform Admin Pool tách biệt cho 6 RPC public.fn_platform_*
// Migration 039 thu hồi EXECUTE của app_runtime; tuyệt đối không fallback sang MIGRATION_DATABASE_URL (FS-043).
const platformDbUrl = String(process.env.PLATFORM_DATABASE_URL || '').trim();
const isPlatformPoolConfigured = Boolean(platformDbUrl);

let platformPool = null;
if (isPlatformPoolConfigured) {
  const isPlatformPgBouncer = detectPgBouncer(platformDbUrl);
  const platformPoolConfig = {
    connectionString: sanitizePgConnectionString(platformDbUrl),
    ssl: buildSslConfig(platformDbUrl),
    max: Math.max(1, Math.min(Number(process.env.PLATFORM_DB_POOL_MAX || 3), 5)),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: Number(process.env.DB_CONN_TIMEOUT_MS || 30000),
  };
  if (!isPlatformPgBouncer) {
    platformPoolConfig.statement_timeout = Number(process.env.PLATFORM_DB_STATEMENT_TIMEOUT_MS || 15000);
  }
  platformPool = new Pool(platformPoolConfig);
  instrumentPoolQuery(platformPool, 'platform_admin');
  platformPool.on('connect', () => {
    logger.info('Đã kết nối Platform Admin Pool tách biệt (PLATFORM_DATABASE_URL)', {
      event: 'DB_PLATFORM_POOL_CONNECTED',
      pgBouncer: isPlatformPgBouncer,
    });
  });
  platformPool.on('error', (err) => {
    logger.error('Lỗi kết nối idle trên Platform Admin Pool:', { event: 'DB_PLATFORM_POOL_ERROR', error: err.message });
  });
}

// Chuẩn hóa lớp truy vấn Tenant-Aware tương thích Fail-Closed RLS (SET LOCAL trong transaction ngắn)
pool.withTenant = async function withTenant(tenantId, fn) {
  const cleanTenant = normalizeRequiredTenantId(tenantId, 'withTenant');
  const client = await pool.connect();
  const rawClientQuery = instrumentClientQuery(client, cleanTenant, 'primary');
  try {
    await rawClientQuery('BEGIN');
    await rawClientQuery(`SELECT set_config('app.current_tenant_id', $1, true)`, [cleanTenant]);
    const result = await fn(client);
    await rawClientQuery('COMMIT');
    return result;
  } catch (error) {
    await rawClientQuery('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.query = rawClientQuery;
    client.release();
  }
};

pool.queryTenant = function queryTenant(tenantId, text, params = []) {
  return pool.withTenant(tenantId, (client) => client.query(text, params));
};

/**
 * [Wave 4B — P2-01] Thực thi truy vấn báo cáo trên Read-Replica Pool trong giao dịch READ ONLY.
 * - Bắt buộc `BEGIN TRANSACTION READ ONLY` để PostgreSQL từ chối mọi câu lệnh ghi (25006).
 * - Luôn `SET LOCAL app.current_tenant_id = $1` (qua set_config(..., true)) để bảo toàn FORCE RLS.
 * - Tự động COMMIT / ROLLBACK và release client sạch sẽ.
 */
async function chayTruyVanBaoCao(tenantId, callback, targetPool = reportPool) {
  const cleanTenant = normalizeRequiredTenantId(tenantId, 'chayTruyVanBaoCao');
  const activePool = targetPool || reportPool;
  const client = await activePool.connect();
  const rawClientQuery = instrumentClientQuery(
    client,
    cleanTenant,
    isReadReplicaConfigured ? 'read_replica' : 'primary_ro'
  );
  try {
    await rawClientQuery('BEGIN TRANSACTION READ ONLY');
    await rawClientQuery(`SELECT set_config('app.current_tenant_id', $1, true)`, [cleanTenant]);
    const result = await callback(client);
    await rawClientQuery('COMMIT');
    return result;
  } catch (error) {
    await rawClientQuery('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.query = rawClientQuery;
    client.release();
  }
}

async function closeAllPools() {
  const tasks = [];
  if (platformPool && platformPool !== pool) {
    tasks.push(platformPool.end().catch(() => {}));
  }
  if (reportPool && reportPool !== pool) {
    tasks.push(reportPool.end().catch(() => {}));
  }
  tasks.push(pool.end().catch(() => {}));
  await Promise.allSettled(tasks);
}

pool.pool = pool;
pool.reportPool = reportPool;
pool.platformPool = platformPool;
pool.isReadReplicaConfigured = isReadReplicaConfigured;
pool.isPlatformPoolConfigured = isPlatformPoolConfigured;
pool.chayTruyVanBaoCao = chayTruyVanBaoCao;
pool.closeAllPools = closeAllPools;
pool.shouldRunAutoDdl = shouldRunAutoDdl;
pool.validateDatabaseEnv = validateDatabaseEnv;
pool.instrumentClientQuery = instrumentClientQuery;
pool.getDbMetrics = getDbMetricsSnapshot;

module.exports = pool;
