-- =============================================================================
-- MIGRATION 053 (BATCH 3.3 — KHO/FEFO/PO, BIDA, WAVE 4A, PRINT RELAY & VIETQR):
--   - FS-078 (A3-019): Thêm kich_thuoc (S/M/L/ALL) cho public.price_book_items,
--     cập nhật UNIQUE (price_book_id, ma_sp, kich_thuoc).
--   - FS-077 (A3-018): Thêm cấu hình giá giờ Bida chuẩn DB trên public.ban và
--     active_segments_json / billed_breakdown_json trên public.bida_sessions.
--   - FS-079 (A3-021): Bảng public.print_relay_used_tokens (kèm RLS FORCE) làm
--     lớp persistent fallback cho token single-use đa node khi Redis gián đoạn.
--   Idempotent 100%, tương thích PostgreSQL 16 & RLS app_runtime (NOBYPASSRLS).
-- =============================================================================

BEGIN;

-- 1. Price Book Items: hỗ trợ ghi đè giá theo từng Size (S/M/L/ALL)
DO $$
DECLARE
    con_rec RECORD;
BEGIN
    IF to_regclass('public.price_book_items') IS NOT NULL THEN
        ALTER TABLE public.price_book_items
            ADD COLUMN IF NOT EXISTS kich_thuoc VARCHAR(16) NOT NULL DEFAULT 'ALL';

        UPDATE public.price_book_items
           SET kich_thuoc = UPPER(COALESCE(NULLIF(BTRIM(kich_thuoc), ''), 'ALL'))
         WHERE kich_thuoc IS DISTINCT FROM UPPER(COALESCE(NULLIF(BTRIM(kich_thuoc), ''), 'ALL'));

        FOR con_rec IN
            SELECT c.conname, pg_get_constraintdef(c.oid) AS def
              FROM pg_constraint c
              JOIN pg_class t ON t.oid = c.conrelid
              JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'public'
               AND t.relname = 'price_book_items'
               AND c.contype = 'u'
               AND pg_get_constraintdef(c.oid) NOT ILIKE '%kich_thuoc%'
        LOOP
            EXECUTE format('ALTER TABLE public.price_book_items DROP CONSTRAINT IF EXISTS %I', con_rec.conname);
        END LOOP;

        IF NOT EXISTS (
            SELECT 1
              FROM pg_constraint c
              JOIN pg_class t ON t.oid = c.conrelid
              JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'public'
               AND t.relname = 'price_book_items'
               AND c.contype = 'u'
               AND pg_get_constraintdef(c.oid) ILIKE '%kich_thuoc%'
        ) THEN
            ALTER TABLE public.price_book_items
                ADD CONSTRAINT uq_price_book_items_book_sp_size UNIQUE (price_book_id, ma_sp, kich_thuoc);
        END IF;

        CREATE INDEX IF NOT EXISTS idx_price_book_items_tenant_sp_size
            ON public.price_book_items (tenant_id, ma_sp, kich_thuoc);
    END IF;
END $$;

-- 2. Bàn Bida: cấu hình đơn giá & block làm tròn trên DB + segment thực chơi cho bida_sessions
DO $$
BEGIN
    IF to_regclass('public.ban') IS NOT NULL THEN
        ALTER TABLE public.ban
            ADD COLUMN IF NOT EXISTS bida_hourly_rate NUMERIC(15, 2) CHECK (bida_hourly_rate IS NULL OR bida_hourly_rate > 0),
            ADD COLUMN IF NOT EXISTS bida_peak_hourly_rate NUMERIC(15, 2) CHECK (bida_peak_hourly_rate IS NULL OR bida_peak_hourly_rate > 0),
            ADD COLUMN IF NOT EXISTS bida_peak_start_hour INT NOT NULL DEFAULT 18 CHECK (bida_peak_start_hour BETWEEN 0 AND 23),
            ADD COLUMN IF NOT EXISTS bida_peak_end_hour INT NOT NULL DEFAULT 23 CHECK (bida_peak_end_hour BETWEEN 0 AND 23),
            ADD COLUMN IF NOT EXISTS bida_billing_block_minutes INT NOT NULL DEFAULT 15 CHECK (bida_billing_block_minutes IN (1, 5, 10, 15, 30, 60));
    END IF;

    IF to_regclass('public.bida_sessions') IS NOT NULL THEN
        ALTER TABLE public.bida_sessions
            ADD COLUMN IF NOT EXISTS active_segments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            ADD COLUMN IF NOT EXISTS billed_breakdown_json JSONB;
    END IF;
END $$;

-- 3. Cloud Print Relay: bảng lưu chữ ký/nonce printToken đã dùng (multi-node + TTL + RLS)
CREATE TABLE IF NOT EXISTS public.print_relay_used_tokens (
    token_hash  VARCHAR(64) PRIMARY KEY,
    tenant_id   VARCHAR(64) NOT NULL,
    branch_id   VARCHAR(64) NOT NULL,
    ma_hoa_don  VARCHAR(64),
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_print_relay_used_tokens_exp
    ON public.print_relay_used_tokens (expires_at);

DO $$
BEGIN
    ALTER TABLE public.print_relay_used_tokens ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.print_relay_used_tokens FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation_print_relay_used_tokens ON public.print_relay_used_tokens;
    CREATE POLICY tenant_isolation_print_relay_used_tokens ON public.print_relay_used_tokens
        USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''))
        WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''));

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT SELECT, INSERT, DELETE ON public.print_relay_used_tokens TO app_runtime;
    END IF;
END $$;

COMMIT;
