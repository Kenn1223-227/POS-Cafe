const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    resolveMigrationConnectionString,
    ensureSchemaMigrationsTable,
    stripOuterTransaction,
    formatSqlMigrationError,
    compareMigrationFiles,
    extractVersion,
} = require('../../scripts/run-migration');

describe('Track A — Migration Runner Unit Tests', () => {
    describe('resolveMigrationConnectionString', () => {
        it('in NODE_ENV=production requires MIGRATION_DATABASE_URL and refuses fallback to DATABASE_URL', () => {
            assert.throws(
                () =>
                    resolveMigrationConnectionString({
                        useEnvTest: false,
                        env: {
                            NODE_ENV: 'production',
                            DATABASE_URL: 'postgres://user:pass@db.example.com:5432/app',
                        },
                    }),
                /MIGRATION_DATABASE_URL/i
            );
        });

        it('in NODE_ENV=production rejects :6543 pooler port', () => {
            assert.throws(
                () =>
                    resolveMigrationConnectionString({
                        useEnvTest: false,
                        env: {
                            NODE_ENV: 'production',
                            MIGRATION_DATABASE_URL: 'postgres://user:pass@db.example.com:6543/app',
                        },
                    }),
                /6543|pooler|pgbouncer/i
            );
        });

        it('in NODE_ENV=production rejects pgbouncer=true', () => {
            assert.throws(
                () =>
                    resolveMigrationConnectionString({
                        useEnvTest: false,
                        env: {
                            NODE_ENV: 'production',
                            MIGRATION_DATABASE_URL: 'postgres://user:pass@db.example.com:5432/app?pgbouncer=true',
                        },
                    }),
                /6543|pooler|pgbouncer/i
            );
        });

        it('in NODE_ENV=production returns valid direct MIGRATION_DATABASE_URL', () => {
            const url = 'postgres://migrator:secret@db.example.com:5432/app';
            const resolved = resolveMigrationConnectionString({
                useEnvTest: false,
                env: {
                    NODE_ENV: 'production',
                    MIGRATION_DATABASE_URL: url,
                    DATABASE_URL: 'postgres://app_runtime:secret@db.example.com:6543/app?pgbouncer=true',
                },
            });
            assert.equal(resolved, url);
        });

        it('with useEnvTest=true requires MIGRATION_DATABASE_URL and refuses DATABASE_URL fallback', () => {
            assert.throws(
                () =>
                    resolveMigrationConnectionString({
                        useEnvTest: true,
                        env: {
                            NODE_ENV: 'test',
                            DATABASE_URL: 'postgres://user:pass@localhost:5432/app_test',
                        },
                    }),
                /MIGRATION_DATABASE_URL/i
            );

            const testUrl = 'postgres://postgres:postgres@localhost:5432/app_test';
            assert.equal(
                resolveMigrationConnectionString({
                    useEnvTest: true,
                    env: {
                        NODE_ENV: 'test',
                        MIGRATION_DATABASE_URL: testUrl,
                    },
                }),
                testUrl
            );
        });

        it('in non-production without useEnvTest allows fallback to direct DATABASE_URL when MIGRATION_DATABASE_URL is unset', () => {
            const devUrl = 'postgres://postgres:postgres@localhost:5432/cafe_dev';
            assert.equal(
                resolveMigrationConnectionString({
                    useEnvTest: false,
                    env: {
                        NODE_ENV: 'development',
                        DATABASE_URL: devUrl,
                    },
                }),
                devUrl
            );
        });
    });

    describe('ensureSchemaMigrationsTable', () => {
        it('creates public.schema_migrations and immediately revokes privileges from PUBLIC and app_runtime', async () => {
            const queries = [];
            const mockPool = {
                async query(sql) {
                    queries.push(String(sql));
                    return { rows: [] };
                },
            };

            await ensureSchemaMigrationsTable(mockPool);

            const combined = queries.join('\n');
            assert.match(combined, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.schema_migrations/i);
            assert.match(combined, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.schema_migrations\s+FROM\s+PUBLIC/i);
            assert.match(combined, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.schema_migrations\s+FROM\s+app_runtime/i);
            assert.match(combined, /pg_roles/i);
        });
    });

    describe('stripOuterTransaction', () => {
        it('strips leading BEGIN; and trailing COMMIT; with -- and /* */ comments', () => {
            const sql = [
                '-- Migration header comment',
                '/* Multi-line',
                '   block comment */',
                'BEGIN;',
                'CREATE TABLE IF NOT EXISTS public.demo (id INT);',
                '/* trailing block comment */',
                'COMMIT;',
                '-- trailing line comment',
            ].join('\n');

            const stripped = stripOuterTransaction(sql);
            assert.ok(!/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*BEGIN\s*;/im.test(stripped));
            assert.ok(!/COMMIT\s*;\s*(?:--[^\n]*|\/\*[\s\S]*?\*\/|\s)*$/i.test(stripped));
            assert.match(stripped, /CREATE TABLE IF NOT EXISTS public\.demo \(id INT\);/);
            assert.match(stripped, /Migration header comment/);
        });

        it('preserves inner PL/pgSQL DO $$ BEGIN ... END $$; blocks intact', () => {
            const sql = [
                'BEGIN;',
                'DO $$',
                'BEGIN',
                '    PERFORM 1;',
                'END $$;',
                'COMMIT;',
            ].join('\n');

            const stripped = stripOuterTransaction(sql);
            assert.match(stripped, /DO \$\$/);
            assert.match(stripped, /\nBEGIN\n\s+PERFORM 1;\nEND \$\$;/);
            assert.ok(!/COMMIT\s*;/i.test(stripped));
        });
    });

    describe('formatSqlMigrationError', () => {
        it('formats filename, PG err.code, err.position, and SQL snippet around position without exposing connection strings', () => {
            const sql = [
                'SELECT 1;',
                'CREATE TABLE public.bad_table (',
                '    id INT,',
                '    broken syntax here',
                ');',
            ].join('\n');
            const pos = sql.indexOf('broken syntax here') + 1;
            const err = Object.assign(
                new Error('syntax error at or near "syntax" using postgres://admin:supersecret@db.internal:5432/prod'),
                {
                    code: '42601',
                    position: String(pos),
                }
            );

            const formatted = formatSqlMigrationError('057_track_a_hardening_grants_and_rpcs.sql', err, sql);
            assert.match(formatted, /057_track_a_hardening_grants_and_rpcs\.sql/);
            assert.match(formatted, /42601/);
            assert.match(formatted, new RegExp(String(pos)));
            assert.match(formatted, /broken syntax here/);
            assert.ok(!formatted.includes('supersecret'));
            assert.ok(!formatted.includes('postgres://'));
        });

        it('handles missing position and missing sql gracefully', () => {
            const err = Object.assign(new Error('permission denied'), { code: '42501' });
            const formatted = formatSqlMigrationError('045_revoke_platform_dml_and_token_version.sql', err);
            assert.match(formatted, /045_revoke_platform_dml_and_token_version\.sql/);
            assert.match(formatted, /42501/);
            assert.match(formatted, /permission denied/);
        });
    });

    describe('extractVersion & compareMigrationFiles', () => {
        it('extracts numeric prefix and sorts migration files numerically', () => {
            assert.equal(extractVersion('009_safe_drop_and_z_report.sql'), '009');
            assert.equal(extractVersion('057_track_a_hardening_grants_and_rpcs.sql'), '057');
            assert.equal(extractVersion('custom.sql'), 'custom.sql');

            const files = [
                '057_track_a.sql',
                '009_safe_drop.sql',
                '002_order.sql',
                '045_revoke.sql',
            ];
            assert.deepEqual([...files].sort(compareMigrationFiles), [
                '002_order.sql',
                '009_safe_drop.sql',
                '045_revoke.sql',
                '057_track_a.sql',
            ]);
        });
    });
});
