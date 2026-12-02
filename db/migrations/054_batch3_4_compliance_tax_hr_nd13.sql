-- =============================================================================
-- Migration 054: Batch 3.4 — NĐ 123/2020 E-Invoice, Zalo ZNS Isolation,
--   HR/RBAC, Promotion Happy Hour Guard & NĐ 13/2023 CRM Compliance
-- Các mã lỗi: FS-075, FS-076, FS-082, FS-083, FS-084, FS-085, FS-086, FS-091
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. FS-075: Snapshot danh sách dòng hàng trên HĐĐT (ORIGINAL & ADJUSTMENT)
-- ---------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.einvoices
    ADD COLUMN IF NOT EXISTS items_json JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ---------------------------------------------------------------------------
-- 2. FS-076: Cấu hình Zalo ZNS riêng từng Tenant (RLS cô lập) & Lease SENDING
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_zns_configs (
    tenant_id           VARCHAR(64) PRIMARY KEY REFERENCES public.tenants(tenantid) ON DELETE CASCADE,
    provider_mode       VARCHAR(16) NOT NULL DEFAULT 'mock' CHECK (provider_mode IN ('mock', 'live')),
    oa_id               VARCHAR(64),
    app_id              VARCHAR(64),
    access_token_enc    TEXT,
    refresh_token_enc   TEXT,
    secret_key_enc      TEXT,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.tenant_zns_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_zns_configs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_tenant_zns_configs ON public.tenant_zns_configs;
CREATE POLICY tenant_isolation_tenant_zns_configs ON public.tenant_zns_configs
    USING (tenant_id = COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), '__DENIED__'))
    WITH CHECK (tenant_id = COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), '__DENIED__'));

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_zns_configs TO app_runtime;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT ALL ON public.tenant_zns_configs TO service_role;
    END IF;
END $$;

ALTER TABLE IF EXISTS public.zalo_zns_outbox
    ADD COLUMN IF NOT EXISTS sending_started_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.zalo_zns_outbox
    DROP CONSTRAINT IF EXISTS chk_zalo_zns_outbox_status;

ALTER TABLE IF EXISTS public.zalo_zns_outbox
    ADD CONSTRAINT chk_zalo_zns_outbox_status
    CHECK (status IN ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'SKIPPED_NO_CONSENT'));

-- ---------------------------------------------------------------------------
-- 3. FS-083: Khóa chặt fn_contact_exists theo đúng Tenant (không lộ chéo Tenant)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_contact_exists(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.fn_contact_exists(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_contact_exists(
    p_email     TEXT DEFAULT NULL,
    p_phone     TEXT DEFAULT NULL,
    p_tenant_id TEXT DEFAULT NULL
)
RETURNS TABLE (email_exists BOOLEAN, phone_exists BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant_id TEXT;
    v_email TEXT;
    v_phone_digits TEXT;
BEGIN
    v_tenant_id := COALESCE(
        NULLIF(TRIM(COALESCE(p_tenant_id, '')), ''),
        NULLIF(TRIM(COALESCE(current_setting('app.current_tenant_id', true), '')), '')
    );

    -- Fail-closed: không có ngữ cảnh Tenant thì không bao giờ quét chéo toàn hệ thống
    IF v_tenant_id IS NULL THEN
        RETURN QUERY SELECT FALSE, FALSE;
        RETURN;
    END IF;

    v_email := NULLIF(LOWER(TRIM(COALESCE(p_email, ''))), '');
    v_phone_digits := REGEXP_REPLACE(COALESCE(p_phone, ''), '[^0-9]', '', 'g');

    RETURN QUERY
    SELECT
        CASE
            WHEN v_email IS NULL THEN FALSE
            ELSE EXISTS (
                SELECT 1
                  FROM public.NhanVien nv
                 WHERE nv.Email IS NOT NULL
                   AND LOWER(TRIM(nv.Email)) = v_email
                   AND COALESCE(nv.TenantId, 'DEFAULT') = v_tenant_id
            )
        END AS email_exists,
        CASE
            WHEN LENGTH(v_phone_digits) < 8 THEN FALSE
            ELSE EXISTS (
                SELECT 1
                  FROM public.NhanVien nv
                 WHERE nv.SoDienThoai IS NOT NULL
                   AND REGEXP_REPLACE(nv.SoDienThoai, '[^0-9]', '', 'g') = v_phone_digits
                   AND COALESCE(nv.TenantId, 'DEFAULT') = v_tenant_id
            )
        END AS phone_exists;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_contact_exists(TEXT, TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_contact_exists(TEXT, TEXT, TEXT) TO app_runtime;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.fn_contact_exists(TEXT, TEXT, TEXT) TO service_role;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. FS-085: Lưu KhuyenMaiId trên HoaDon để hoàn trả chính xác lượt HAPPY_HOUR
-- ---------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.hoadon
    ADD COLUMN IF NOT EXISTS khuyenmaiid BIGINT;

-- ---------------------------------------------------------------------------
-- 5. FS-086 & FS-091: NĐ 13/2023 CRM — Mặc định Opt-In = FALSE, tách MarketingOptIn,
--    và UNIQUE chuẩn hóa SĐT theo từng Tenant chống tạo trùng khách hàng
-- ---------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.khachhang
    ALTER COLUMN zalooptin SET DEFAULT FALSE;

ALTER TABLE IF EXISTS public.khachhang
    ADD COLUMN IF NOT EXISTS marketingoptin BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
    dup_rec RECORD;
BEGIN
    IF to_regclass('public.khachhang') IS NOT NULL THEN
        FOR dup_rec IN
            SELECT ctid, makh
              FROM (
                  SELECT ctid,
                         makh,
                         ROW_NUMBER() OVER (
                             PARTITION BY COALESCE(tenantid, 'DEFAULT'),
                                          REGEXP_REPLACE(COALESCE(sodienthoai, ''), '[^0-9]', '', 'g')
                             ORDER BY COALESCE(tongchitieu, 0) DESC, COALESCE(diemtichluy, 0) DESC, makh ASC
                         ) AS rn
                    FROM public.khachhang
                   WHERE anonymized_at IS NULL
                     AND LENGTH(REGEXP_REPLACE(COALESCE(sodienthoai, ''), '[^0-9]', '', 'g')) >= 8
              ) t
             WHERE t.rn > 1
        LOOP
            UPDATE public.khachhang
               SET sodienthoai = LEFT(COALESCE(sodienthoai, ''), 10) || '_DUP_' || LEFT(makh, 4)
             WHERE ctid = dup_rec.ctid;
        END LOOP;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_khachhang_tenant_phone_norm
    ON public.khachhang (
        COALESCE(tenantid, 'DEFAULT'),
        REGEXP_REPLACE(COALESCE(sodienthoai, ''), '[^0-9]', '', 'g')
    )
    WHERE anonymized_at IS NULL
      AND LENGTH(REGEXP_REPLACE(COALESCE(sodienthoai, ''), '[^0-9]', '', 'g')) >= 8;
