const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Pool } = require('pg');
const { buildSslConfig, sanitizePgConnectionString, sanitizeConnectionErrorText } = require('../src/core/dbSslConfig');

function sanitizeErrorText(text) {
    return sanitizeConnectionErrorText(text);
}

function extractVersion(filename) {
    const m = String(filename).match(/^(\d+)_/);
    return m ? m[1] : String(filename);
}

function compareMigrationFiles(a, b) {
    const va = String(a).match(/^(\d+)_/);
    const vb = String(b).match(/^(\d+)_/);
    if (va && vb) {
        const diff = Number(va[1]) - Number(vb[1]);
        if (diff !== 0) return diff;
    }
    return String(a).localeCompare(String(b));
}

function loadEnvForMigration({ useEnvTest = false } = {}) {
    if (useEnvTest) {
        const testEnvPath = path.join(__dirname, '..', '.env.test');
        if (!fs.existsSync(testEnvPath)) {
            throw new Error('❌ [AN TOÀN] Cờ --env-test được bật nhưng không tìm thấy file .env.test!');
        }
        // Xóa DATABASE_URL khỏi process.env để triệt để không fallback sang DB thật
        delete process.env.DATABASE_URL;
        dotenv.config({ path: testEnvPath, override: true });
    } else {
        const defaultEnvPath = path.join(__dirname, '..', '.env');
        if (fs.existsSync(defaultEnvPath)) {
            dotenv.config({ path: defaultEnvPath });
        } else {
            dotenv.config();
        }
    }
}

function resolveMigrationConnectionString({ useEnvTest = false, env = process.env } = {}) {
    const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
    let connStr;

    if (useEnvTest) {
        connStr = String(env.MIGRATION_DATABASE_URL || '').trim();
        if (!connStr) {
            throw new Error(
                '❌ [AN TOÀN] Cờ --env-test yêu cầu biến MIGRATION_DATABASE_URL trong .env.test. Tuyệt đối KHÔNG fallback sang DATABASE_URL.'
            );
        }
    } else if (nodeEnv === 'production') {
        connStr = String(env.MIGRATION_DATABASE_URL || '').trim();
        if (!connStr) {
            throw new Error(
                '❌ [AN TOÀN] NODE_ENV=production bắt buộc cấu hình MIGRATION_DATABASE_URL. Tuyệt đối KHÔNG fallback sang DATABASE_URL.'
            );
        }
    } else {
        connStr = String(env.MIGRATION_DATABASE_URL || env.DATABASE_URL || '').trim();
        if (!connStr) {
            throw new Error('❌ Thiếu biến môi trường MIGRATION_DATABASE_URL hoặc DATABASE_URL');
        }
    }

    let isPoolerPort = false;
    let isPgBouncer = /[?&]pgbouncer=true(&|$)/i.test(connStr);
    try {
        const parsed = new URL(connStr);
        if (parsed.port === '6543') isPoolerPort = true;
        if (String(parsed.searchParams.get('pgbouncer') || '').toLowerCase() === 'true') {
            isPgBouncer = true;
        }
    } catch {
        isPoolerPort = /:6543(\/|\?|$)/.test(connStr);
    }

    if (isPoolerPort || isPgBouncer) {
        throw new Error(
            '❌ [AN TOÀN] MIGRATION_DATABASE_URL không được dùng pooler PgBouncer (:6543 hoặc pgbouncer=true). Phải dùng kết nối Direct.'
        );
    }

    return connStr;
}

function stripOuterTransaction(rawSql) {
    const leadingCommentsOrWs = /^(?:\s|(?:--[^\r\n]*[\r\n]+)|(?:\/\*[\s\S]*?\*\/))*/;
    const trailingCommentsOrWs = /(?:\s|(?:--[^\r\n]*)|(?:\/\*[\s\S]*?\*\/))*$/;

    let sql = String(rawSql || '');
    const leadMatch = sql.match(new RegExp(`^(${leadingCommentsOrWs.source})BEGIN\\s*;\\s*`, 'i'));
    if (leadMatch) {
        sql = leadMatch[1] + sql.slice(leadMatch[0].length);
    }
    const trailMatch = sql.match(new RegExp(`\\s*COMMIT\\s*;(${trailingCommentsOrWs.source})$`, 'i'));
    if (trailMatch) {
        sql = sql.slice(0, sql.length - trailMatch[0].length) + (trailMatch[1] ? `\n${trailMatch[1].trimStart()}` : '');
    }
    return sql;
}

function formatSqlMigrationError(file, err, sqlBody = '') {
    const safeFile = String(file || 'unknown.sql');
    const code = err && err.code ? String(err.code) : 'UNKNOWN';
    const rawPos = err && err.position !== undefined && err.position !== null && err.position !== ''
        ? Number(err.position)
        : null;
    const posStr = Number.isInteger(rawPos) && rawPos > 0 ? String(rawPos) : 'N/A';
    const safeMsg = sanitizeErrorText(err && err.message ? err.message : String(err || 'Unknown SQL error'));

    const sourceSql = typeof sqlBody === 'string' && sqlBody.length > 0
        ? sqlBody
        : typeof err?.sql === 'string'
        ? err.sql
        : '';

    let snippetPart = '';
    if (Number.isInteger(rawPos) && rawPos > 0 && sourceSql.length > 0) {
        const idx = Math.min(sourceSql.length, Math.max(0, rawPos - 1));
        const start = Math.max(0, idx - 60);
        const end = Math.min(sourceSql.length, idx + 80);
        const snippet = sanitizeErrorText(sourceSql.slice(start, end)).replace(/\r?\n/g, ' \\n ');
        snippetPart = ` | snippet="${snippet}"`;
    }

    return `[Migration Error] file=${safeFile} | code=${code} | position=${posStr} | message=${safeMsg}${snippetPart}`;
}

async function ensureSchemaMigrationsTable(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS public.schema_migrations (
            version    VARCHAR(32) PRIMARY KEY,
            filename   TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
    `);
    await pool.query(`
        DO $$
        BEGIN
            REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
                REVOKE ALL ON TABLE public.schema_migrations FROM app_runtime;
            END IF;
        END $$;
    `);
}

async function main(argv = process.argv.slice(2)) {
    const useEnvTest = argv.includes('--env-test') || process.env.NODE_ENV === 'test';
    const includeBase = argv.includes('--base');
    const forceRun = argv.includes('--force');
    const positionalArgs = argv.filter((a) => !a.startsWith('--'));

    loadEnvForMigration({ useEnvTest });
    const connStr = resolveMigrationConnectionString({ useEnvTest, env: process.env });

    const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
    const allFiles = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort(compareMigrationFiles);

    const filterArg = positionalArgs[0] ? String(positionalArgs[0]).trim() : 'all';
    const targetFiles =
        filterArg.toLowerCase() === 'all'
            ? allFiles
            : allFiles.filter((f) => f.startsWith(filterArg) || f.includes(filterArg));

    if (targetFiles.length === 0) {
        throw new Error(`❌ Không tìm thấy file migration khớp với "${filterArg}" trong db/migrations/`);
    }

    const pool = new Pool({
        connectionString: sanitizePgConnectionString(connStr),
        ssl: buildSslConfig(connStr),
    });
    pool.on('error', (poolErr) => {
        console.error('⚠️ [Migration Pool Error]:', sanitizeErrorText(poolErr?.message || poolErr));
    });

    try {
        if (includeBase) {
            const baseSchemaPath = path.join(__dirname, '..', 'db', 'schema_base.sql');
            if (fs.existsSync(baseSchemaPath)) {
                console.log('⏳ Đang áp dụng schema nền (db/schema_base.sql)...');
                const baseSql = fs.readFileSync(baseSchemaPath, 'utf8');
                try {
                    await pool.query(baseSql);
                } catch (baseErr) {
                    console.error(formatSqlMigrationError('db/schema_base.sql', baseErr, baseSql));
                    throw baseErr;
                }
                console.log('✅ Hoàn tất schema nền.');
            }
        }

        await ensureSchemaMigrationsTable(pool);

        const appliedRes = await pool.query('SELECT version FROM public.schema_migrations');
        const appliedSet = new Set(appliedRes.rows.map((r) => r.version));

        let executed = 0;
        let skipped = 0;
        for (const file of targetFiles) {
            const version = extractVersion(file);
            if (!forceRun && appliedSet.has(version)) {
                skipped += 1;
                continue;
            }
            const fullPath = path.join(migrationsDir, file);
            const rawSql = fs.readFileSync(fullPath, 'utf8');
            const sqlBody = stripOuterTransaction(rawSql);

            console.log(`⏳ Đang chạy migration [${version}]: ${file}...`);
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                await client.query(sqlBody);
                await client.query(
                    `INSERT INTO public.schema_migrations (version, filename)
                     VALUES ($1, $2)
                     ON CONFLICT (version) DO UPDATE SET filename = EXCLUDED.filename, applied_at = now()`,
                    [version, file]
                );
                await client.query('COMMIT');
            } catch (migErr) {
                await client.query('ROLLBACK').catch(() => {});
                console.error(formatSqlMigrationError(file, migErr, sqlBody));
                throw migErr;
            } finally {
                client.release();
            }
            executed += 1;
            console.log(`✅ Hoàn tất migration [${version}]: ${file}`);
        }

        console.log(`🎯 Kết quả migrate: đã chạy ${executed}, bỏ qua (đã áp dụng) ${skipped}.`);
    } finally {
        await pool.query(`
            DO $$
            BEGIN
                IF to_regclass('public.schema_migrations') IS NOT NULL THEN
                    REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
                    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
                        REVOKE ALL ON TABLE public.schema_migrations FROM app_runtime;
                    END IF;
                END IF;
            END $$;
        `).catch(() => {});
        await pool.end();
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('❌ Lỗi khi chạy migration:', sanitizeErrorText(err?.message || err));
        process.exit(1);
    });
}

module.exports = {
    extractVersion,
    compareMigrationFiles,
    loadEnvForMigration,
    resolveMigrationConnectionString,
    stripOuterTransaction,
    formatSqlMigrationError,
    ensureSchemaMigrationsTable,
    main,
};
