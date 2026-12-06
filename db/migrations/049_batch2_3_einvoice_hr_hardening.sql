-- =============================================================================
-- MIGRATION 049 (BATCH 2.3 — E-INVOICE ISOLATION/OUTBOX & HR 3-LAYER OVERNIGHT):
--   - FS-029 (A3-009): Tách cấu hình MST/AppID/Username/Password/Token HĐĐT theo từng
--     TenantId vào bảng public.tenant_einvoice_configs (AES-256-GCM + FORCE RLS).
--   - FS-029 & FS-030 (A3-009, A3-010): Mở rộng public.einvoices thêm trạng thái
--     'ISSUING' & issuing_started_at phục vụ Outbox 2 pha không giữ DB Tx khi gọi HTTP;
--     siết fn_public_request_einvoice chặn đơn VOIDED/CANCELLED/MERGED/REFUNDED & không ghi đè ISSUING.
--   - FS-034 (A3-024): Mở rộng public.chamcong lưu vết xác thực 3 lớp cho chiều Check-out
--     (verify_method_out, checkout_lat, checkout_lng).
-- Idempotent 100%, giữ nguyên NOBYPASSRLS và không cấp DML trên Tenants cho app_runtime.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. FS-029: Bảng cấu hình HĐĐT cô lập theo từng Tenant (FORCE RLS)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_einvoice_configs (
    tenant_id          VARCHAR(64) PRIMARY KEY,
    provider           VARCHAR(24) NOT NULL DEFAULT 'MOCK'
                       CHECK (provider IN ('MISA', 'VIETTEL', 'VNPT', 'BKAV', 'FPT', 'MOCK')),
    tax_code           VARCHAR(32),
    invoice_series     VARCHAR(24),
    template_code      VARCHAR(32),
    api_base_url       TEXT,
    app_id             VARCHAR(128),
    username           VARCHAR(128),
    encrypted_password TEXT,
    encrypted_token    TEXT,
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by         VARCHAR(64),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.tenant_einvoice_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_einvoice_configs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_tenant_einvoice_configs ON public.tenant_einvoice_configs;
CREATE POLICY tenant_isolation_tenant_einvoice_configs ON public.tenant_einvoice_configs
    USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''))
    WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), ''));

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT SELECT, INSERT, UPDATE ON public.tenant_einvoice_configs TO app_runtime;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. FS-029 & FS-030: Mở rộng public.einvoices thêm 'ISSUING' & issuing_started_at
-- ---------------------------------------------------------------------------
ALTER TABLE public.einvoices
    ADD COLUMN IF NOT EXISTS issuing_started_at TIMESTAMPTZ;

DO $$
DECLARE
    con_name TEXT;
BEGIN
    FOR con_name IN
        SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = 'public'
           AND t.relname = 'einvoices'
           AND c.contype = 'c'
           AND pg_get_constraintdef(c.oid) ILIKE '%status%'
           AND pg_get_constraintdef(c.oid) ILIKE '%QUEUED%'
    LOOP
        EXECUTE format('ALTER TABLE public.einvoices DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'public.einvoices'::regclass
           AND conname = 'chk_einvoices_status'
    ) THEN
        ALTER TABLE public.einvoices
            ADD CONSTRAINT chk_einvoices_status
            CHECK (status IN ('DRAFT', 'QUEUED', 'ISSUING', 'ISSUED', 'FAILED', 'ADJUSTED', 'CANCELLED'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoices_original_per_order
    ON public.einvoices (tenant_id, ma_hoa_don)
    WHERE invoice_type = 'ORIGINAL' AND status <> 'CANCELLED';

-- ---------------------------------------------------------------------------
-- 3. FS-030: Vá fn_public_request_einvoice chặn VOIDED/CANCELLED/MERGED/REFUNDED & giữ ISSUING
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_public_request_einvoice(TEXT, TEXT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.fn_public_request_einvoice(
    p_lookup_code        TEXT,
    p_buyer_tax_code     TEXT,
    p_buyer_company_name TEXT,
    p_buyer_address      TEXT DEFAULT NULL,
    p_buyer_email        TEXT DEFAULT NULL
)
RETURNS TABLE (
    einvoice_id         BIGINT,
    lookup_code         VARCHAR,
    ma_hoa_don          VARCHAR,
    status              VARCHAR,
    buyer_tax_code      VARCHAR,
    buyer_company_name  VARCHAR,
    buyer_address       TEXT,
    buyer_email         VARCHAR,
    already_issued      BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
    v_code      TEXT := UPPER(TRIM(COALESCE(p_lookup_code, '')));
    v_tax_code  TEXT := TRIM(COALESCE(p_buyer_tax_code, ''));
    v_company   TEXT := TRIM(COALESCE(p_buyer_company_name, ''));
    v_address   TEXT := NULLIF(TRIM(COALESCE(p_buyer_address, '')), '');
    v_email     TEXT := NULLIF(TRIM(COALESCE(p_buyer_email, '')), '');
    v_existing  public.einvoices%ROWTYPE;
    v_order     RECORD;
    v_new_id    BIGINT;
    v_total     NUMERIC(15,2);
    v_tax       NUMERIC(15,2);
    v_before    NUMERIC(15,2);
    v_provider  VARCHAR(24);
BEGIN
    IF v_code = '' THEN
        RAISE EXCEPTION 'Thiếu mã tra cứu hóa đơn (lookup_code)';
    END IF;
    IF v_company = '' AND v_tax_code = '' THEN
        RAISE EXCEPTION 'Cần cung cấp tối thiểu tên đơn vị hoặc mã số thuế người mua';
    END IF;

    SELECT h.tenantid,
           COALESCE(
               NULLIF(to_jsonb(h)->>'branchid', ''),
               NULLIF(to_jsonb(h)->>'machinhanh', ''),
               NULLIF(to_jsonb(h)->>'branch_id', ''),
               'CN01'
           ) AS branch_id,
           h.mahoadon,
           COALESCE((to_jsonb(h)->>'trangthaitt')::int, 0) AS trangthaitt,
           UPPER(COALESCE(NULLIF(to_jsonb(h)->>'lifecycle_status', ''), 'OPEN')) AS lifecycle_status,
           COALESCE(NULLIF(to_jsonb(h)->'tax_breakdown_json', 'null'::jsonb), '[]'::jsonb) AS tax_breakdown_json,
           COALESCE(
               NULLIF(to_jsonb(h)->>'tienthuevat', '')::numeric,
               NULLIF(to_jsonb(h)->>'thuevat', '')::numeric,
               0
           ) AS thuevat,
           COALESCE(
               NULLIF(to_jsonb(h)->>'tongtienthanhtoan', '')::numeric,
               NULLIF(to_jsonb(h)->>'thanhtien', '')::numeric,
               NULLIF(to_jsonb(h)->>'tongtien', '')::numeric,
               0
           ) AS tong_tien
      INTO v_order
      FROM public.hoadon h
     WHERE h.einvoice_lookup_code = v_code
     LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Không tìm thấy hóa đơn khớp mã tra cứu %', v_code;
    END IF;

    IF v_order.trangthaitt <> 1 OR v_order.lifecycle_status IN ('VOIDED', 'CANCELLED', 'MERGED', 'REFUNDED') THEN
        RAISE EXCEPTION 'Hóa đơn % chưa hoàn tất thanh toán hoặc đã hủy (TrangThaiTT = %, lifecycle = %), không thể yêu cầu xuất hóa đơn điện tử',
            v_order.mahoadon, v_order.trangthaitt, v_order.lifecycle_status;
    END IF;

    SELECT UPPER(COALESCE(
               (SELECT NULLIF(TRIM(tec.provider), '')
                  FROM public.tenant_einvoice_configs tec
                 WHERE tec.tenant_id = v_order.tenantid AND tec.is_active = TRUE
                 LIMIT 1),
               NULLIF(TRIM(to_jsonb(t)->>'einvoice_provider'), ''),
               NULLIF(TRIM(to_jsonb(t)->'featureflags'->>'einvoice_provider'), ''),
               NULLIF(TRIM(current_setting('app.einvoice_provider', true)), ''),
               'MOCK'
           ))
      INTO v_provider
      FROM public.tenants t
     WHERE t.tenantid = v_order.tenantid
     LIMIT 1;

    IF v_provider IS NULL OR v_provider NOT IN ('MISA', 'VIETTEL', 'VNPT', 'BKAV', 'FPT', 'MOCK') THEN
        v_provider := 'MOCK';
    END IF;

    SELECT * INTO v_existing
      FROM public.einvoices e
     WHERE e.lookup_code = v_code
     FOR UPDATE;

    IF FOUND THEN
        IF v_existing.status = 'ISSUED' THEN
            UPDATE public.einvoices e_upd
               SET buyer_email = COALESCE(v_email, e_upd.buyer_email),
                   buyer_address = COALESCE(v_address, e_upd.buyer_address)
             WHERE e_upd.id = v_existing.id;

            RETURN QUERY
            SELECT v_existing.id, v_existing.lookup_code, v_existing.ma_hoa_don,
                   v_existing.status, v_existing.buyer_tax_code, v_existing.buyer_company_name,
                   COALESCE(v_address, v_existing.buyer_address),
                   COALESCE(v_email, v_existing.buyer_email)::VARCHAR,
                   TRUE;
            RETURN;
        END IF;

        IF v_existing.status = 'ISSUING' THEN
            RETURN QUERY
            SELECT v_existing.id, v_existing.lookup_code, v_existing.ma_hoa_don,
                   v_existing.status, v_existing.buyer_tax_code, v_existing.buyer_company_name,
                   v_existing.buyer_address, v_existing.buyer_email, FALSE;
            RETURN;
        END IF;

        UPDATE public.einvoices
           SET provider = v_provider,
               buyer_tax_code = NULLIF(v_tax_code, ''),
               buyer_company_name = NULLIF(v_company, ''),
               buyer_address = v_address,
               buyer_email = v_email,
               status = 'QUEUED',
               next_retry_at = now(),
               last_error = NULL
         WHERE id = v_existing.id;

        RETURN QUERY
        SELECT v_existing.id, v_existing.lookup_code, v_existing.ma_hoa_don,
               'QUEUED'::VARCHAR, NULLIF(v_tax_code, '')::VARCHAR, NULLIF(v_company, '')::VARCHAR,
               v_address, v_email::VARCHAR, FALSE;
        RETURN;
    END IF;

    v_total  := ROUND(COALESCE(v_order.tong_tien, 0)::NUMERIC, 2);
    v_tax    := ROUND(COALESCE(v_order.thuevat, 0)::NUMERIC, 2);
    v_before := GREATEST(0, v_total - v_tax);

    INSERT INTO public.einvoices (
        tenant_id, branch_id, ma_hoa_don, lookup_code, provider, invoice_type,
        buyer_tax_code, buyer_company_name, buyer_address, buyer_email,
        tax_breakdown_json, total_before_tax, total_tax, total_amount,
        status, next_retry_at
    ) VALUES (
        v_order.tenantid, v_order.branch_id, v_order.mahoadon, v_code, v_provider, 'ORIGINAL',
        NULLIF(v_tax_code, ''), NULLIF(v_company, ''), v_address, v_email,
        v_order.tax_breakdown_json, v_before, v_tax, v_total,
        'QUEUED', now()
    )
    ON CONFLICT (lookup_code) DO UPDATE
        SET provider = EXCLUDED.provider,
            buyer_tax_code = EXCLUDED.buyer_tax_code,
            buyer_company_name = EXCLUDED.buyer_company_name,
            buyer_address = EXCLUDED.buyer_address,
            buyer_email = EXCLUDED.buyer_email,
            status = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.status ELSE 'QUEUED' END,
            next_retry_at = now()
    RETURNING id INTO v_new_id;

    RETURN QUERY
    SELECT e.id, e.lookup_code, e.ma_hoa_don, e.status,
           e.buyer_tax_code, e.buyer_company_name, e.buyer_address, e.buyer_email,
           (e.status = 'ISSUED')
      FROM public.einvoices e
     WHERE e.id = v_new_id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_public_request_einvoice(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_public_request_einvoice(TEXT, TEXT, TEXT, TEXT, TEXT) TO app_runtime;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. FS-034: Lưu vết xác thực 3 lớp cho Check-out trên public.chamcong
-- ---------------------------------------------------------------------------
ALTER TABLE public.chamcong
    ADD COLUMN IF NOT EXISTS verify_method_out VARCHAR(24),
    ADD COLUMN IF NOT EXISTS checkout_lat      DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS checkout_lng      DOUBLE PRECISION;

-- ---------------------------------------------------------------------------
-- 5. FS-029: RPC SECURITY DEFINER đọc provider fallback từ public.tenants cho app_runtime
--    (giữ nguyên REVOKE SELECT trên public.tenants đối với app_runtime)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_get_tenant_einvoice_provider(VARCHAR);
CREATE OR REPLACE FUNCTION public.fn_get_tenant_einvoice_provider(p_tenantid VARCHAR)
RETURNS VARCHAR
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_provider VARCHAR(24);
BEGIN
    IF p_tenantid IS NULL OR BTRIM(p_tenantid) = '' THEN
        RETURN NULL;
    END IF;
    SELECT UPPER(COALESCE(
               NULLIF(TRIM(to_jsonb(t)->>'einvoice_provider'), ''),
               NULLIF(TRIM(to_jsonb(t)->'featureflags'->>'einvoice_provider'), '')
           ))::VARCHAR
      INTO v_provider
      FROM public.tenants t
     WHERE t.tenantid = p_tenantid
     LIMIT 1;
    RETURN v_provider;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_get_tenant_einvoice_provider(VARCHAR) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_get_tenant_einvoice_provider(VARCHAR) TO app_runtime;
    END IF;
END $$;

COMMIT;
