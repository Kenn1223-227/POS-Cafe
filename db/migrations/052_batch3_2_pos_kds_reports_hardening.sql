-- =============================================================================
-- MIGRATION 052 (BATCH 3.2 — POS, KDS, E-INVOICE, Z-REPORT & P&L HARDENING):
--   - FS-068 (A2-018): Thêm BranchId + index trên Audit_Logs và index branch
--     trên VietQR_Webhook_Events phục vụ cô lập Z-Report & đối soát theo chi nhánh.
--   - FS-064 (A2-012): Mở rộng CHECK invoice_type trên public.einvoices hỗ trợ
--     'ADJUSTMENT_INCREASE' bên cạnh 'ADJUSTMENT_DECREASE' & 'REPLACEMENT'.
--   - FS-069 (A2-023): Index partial trên branch_availability_86 cho Countdown 86
--     theo từng chi nhánh.
--   - FS-059 (A2-007): Index (TenantId, BranchId, TrangThaiTT, ThoiGianTao DESC)
--     trên HoaDon phục vụ lưu tạm / park / đơn mở theo chi nhánh.
--   Idempotent 100%, tương thích PostgreSQL 16 & RLS app_runtime (NOBYPASSRLS).
-- =============================================================================

BEGIN;

-- 1. Audit_Logs: thêm cột BranchId & composite index theo (TenantId, BranchId, ThoiGianTao DESC)
DO $$
BEGIN
    IF to_regclass('public.audit_logs') IS NOT NULL THEN
        ALTER TABLE public.audit_logs
            ADD COLUMN IF NOT EXISTS branchid VARCHAR(64);

        CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_branch_time
            ON public.audit_logs (tenantid, branchid, thoigiantao DESC);
    END IF;
END $$;

-- 2. E-Invoices: mở rộng CHECK invoice_type cho phép ADJUSTMENT_INCREASE (HĐĐT điều chỉnh tăng khi đổi món đắt hơn)
DO $$
DECLARE
    con_rec RECORD;
BEGIN
    IF to_regclass('public.einvoices') IS NOT NULL THEN
        FOR con_rec IN
            SELECT c.conname
              FROM pg_constraint c
              JOIN pg_class t ON t.oid = c.conrelid
              JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'public'
               AND t.relname = 'einvoices'
               AND c.contype = 'c'
               AND pg_get_constraintdef(c.oid) ILIKE '%invoice_type%'
        LOOP
            EXECUTE format('ALTER TABLE public.einvoices DROP CONSTRAINT IF EXISTS %I', con_rec.conname);
        END LOOP;

        ALTER TABLE public.einvoices
            ADD CONSTRAINT chk_einvoices_invoice_type
            CHECK (invoice_type IN ('ORIGINAL', 'ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE', 'REPLACEMENT', 'CANCELLED'));
    END IF;
END $$;

-- 3. Branch Availability 86: partial index cho Countdown 86 theo Chi nhánh
DO $$
BEGIN
    IF to_regclass('public.branch_availability_86') IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_branch_availability_86_countdown
            ON public.branch_availability_86 (tenant_id, branch_id, entity_id)
            WHERE entity_type = 'PRODUCT' AND daily_remaining_qty IS NOT NULL;
    END IF;
END $$;

-- 4. VietQR_Webhook_Events: composite index theo (TenantId, BranchId, TrangThaiXuLy, ThoiGianNhan DESC)
DO $$
BEGIN
    IF to_regclass('public.vietqr_webhook_events') IS NOT NULL THEN
        ALTER TABLE public.vietqr_webhook_events
            ADD COLUMN IF NOT EXISTS branchid VARCHAR(64);

        CREATE INDEX IF NOT EXISTS idx_vietqr_events_tenant_branch_status_time
            ON public.vietqr_webhook_events (tenantid, branchid, trangthaixuly, thoigiannhan DESC);
    END IF;
END $$;

-- 5. HoaDon: composite index theo (TenantId, BranchId, TrangThaiTT, ThoiGianTao DESC)
DO $$
BEGIN
    IF to_regclass('public.hoadon') IS NOT NULL THEN
        CREATE INDEX IF NOT EXISTS idx_hoadon_tenant_branch_status_created
            ON public.hoadon (tenantid, branchid, trangthaitt, thoigiantao DESC);
    END IF;
END $$;

COMMIT;
