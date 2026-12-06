-- =============================================================================
-- MIGRATION 045: THU HỒI QUYỀN DML CỦA app_runtime TRÊN PLATFORM_ADMINS, TENANTS,
-- SCHEMA_MIGRATIONS (FS-001) & BỔ SUNG TOKEN_VERSION CHO THU HỒI PHIÊN TỨC THÌ (FS-006, FS-012)
-- Idempotent 100%.
-- =============================================================================

BEGIN;

-- 1. Bổ sung token_version cho NhanVien, Tenants, Platform_Admins
ALTER TABLE IF EXISTS public.nhanvien
    ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.tenants
    ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 1;

ALTER TABLE IF EXISTS public.platform_admins
    ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF to_regclass('public.platform_admins') IS NOT NULL THEN
        UPDATE public.platform_admins SET token_version = 0 WHERE token_version IS NULL;
        ALTER TABLE public.platform_admins ALTER COLUMN token_version SET DEFAULT 0, ALTER COLUMN token_version SET NOT NULL;
    END IF;
    IF to_regclass('public.nhanvien') IS NOT NULL THEN
        UPDATE public.nhanvien SET token_version = 0 WHERE token_version IS NULL;
        ALTER TABLE public.nhanvien ALTER COLUMN token_version SET DEFAULT 0, ALTER COLUMN token_version SET NOT NULL;
    END IF;
END $$;

-- 2. Thu hồi toàn bộ quyền DML của app_runtime và PUBLIC trên Platform_Admins, Tenants, schema_migrations
DO $$
DECLARE
    tbl TEXT;
    tbl_list TEXT[] := ARRAY['public.platform_admins', 'public.tenants', 'public.schema_migrations'];
BEGIN
    FOREACH tbl IN ARRAY tbl_list LOOP
        IF to_regclass(tbl) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', tbl);
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
                EXECUTE format('REVOKE ALL ON TABLE %s FROM app_runtime', tbl);
            END IF;
        END IF;
    END LOOP;

    IF to_regclass('public.platform_admins_id_seq') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON SEQUENCE public.platform_admins_id_seq FROM PUBLIC';
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
            EXECUTE 'REVOKE ALL ON SEQUENCE public.platform_admins_id_seq FROM app_runtime';
        END IF;
    END IF;
END $$;

-- 3. RPC SECURITY DEFINER phạm vi hẹp cho kiemTraToken (FS-006):
--    Kiểm tra đồng thời nhân viên active, staff token_version, trạng thái Tenant & tenant token_version
--    mà không cấp quyền SELECT trực tiếp trên Tenants cho app_runtime.
DROP FUNCTION IF EXISTS public.fn_check_session_valid(VARCHAR, VARCHAR);
CREATE OR REPLACE FUNCTION public.fn_check_session_valid(
    p_manv     VARCHAR,
    p_tenantid VARCHAR
)
RETURNS TABLE (
    staff_active          BOOLEAN,
    staff_token_version   INT,
    tenant_status         VARCHAR,
    tenant_token_version  INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    SELECT
        COALESCE(nv.trangthailamviec, FALSE) AS staff_active,
        COALESCE(nv.token_version, 1)        AS staff_token_version,
        COALESCE(t.trangthai, 'ACTIVE')::VARCHAR AS tenant_status,
        COALESCE(t.token_version, 1)         AS tenant_token_version
    FROM public.nhanvien nv
    LEFT JOIN public.tenants t
      ON t.tenantid = COALESCE(NULLIF(p_tenantid, ''), nv.tenantid, 'DEFAULT')
    WHERE nv.manv = p_manv
      AND COALESCE(nv.tenantid, 'DEFAULT') = COALESCE(NULLIF(p_tenantid, ''), 'DEFAULT')
    LIMIT 1;
END;
$$;

-- 4. RPC SECURITY DEFINER lấy entitlement tối thiểu của 1 tenant cụ thể
DROP FUNCTION IF EXISTS public.fn_get_tenant_entitlement(VARCHAR);
CREATE OR REPLACE FUNCTION public.fn_get_tenant_entitlement(p_tenantid VARCHAR)
RETURNS TABLE (
    goicuoc       VARCHAR,
    trangthai     VARCHAR,
    featureflags  JSONB,
    trialendsat   TIMESTAMPTZ,
    subscriptionendsat TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_tenantid IS NULL OR BTRIM(p_tenantid) = '' THEN
        RETURN;
    END IF;
    RETURN QUERY
    SELECT t.goicuoc::VARCHAR, t.trangthai::VARCHAR, t.featureflags, t.trialendsat, t.subscriptionendsat
      FROM public.tenants t
     WHERE t.tenantid = p_tenantid
     LIMIT 1;
END;
$$;

-- 5. RPC SECURITY DEFINER tăng token_version nhân viên (logout / đổi mật khẩu / khóa nhân viên)
DROP FUNCTION IF EXISTS public.fn_bump_staff_token_version(VARCHAR, VARCHAR);
CREATE OR REPLACE FUNCTION public.fn_bump_staff_token_version(
    p_tenantid VARCHAR,
    p_manv     VARCHAR
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_next INT;
BEGIN
    UPDATE public.nhanvien
       SET token_version = CASE WHEN COALESCE(token_version, 0) < 1 THEN 2 ELSE token_version + 1 END
     WHERE manv = p_manv
       AND COALESCE(tenantid, 'DEFAULT') = COALESCE(NULLIF(p_tenantid, ''), 'DEFAULT')
    RETURNING token_version INTO v_next;
    RETURN v_next;
END;
$$;

-- 6. RPC SECURITY DEFINER tăng token_version toàn Tenant (khóa Tenant SUSPENDED/LOCKED)
DROP FUNCTION IF EXISTS public.fn_bump_tenant_token_version(VARCHAR);
CREATE OR REPLACE FUNCTION public.fn_bump_tenant_token_version(p_tenantid VARCHAR)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_next INT;
BEGIN
    UPDATE public.tenants
       SET token_version = COALESCE(token_version, 1) + 1
     WHERE tenantid = p_tenantid
    RETURNING token_version INTO v_next;
    RETURN v_next;
END;
$$;

DO $$
DECLARE
    fn_sig TEXT;
    fn_list TEXT[] := ARRAY[
        'public.fn_check_session_valid(character varying, character varying)',
        'public.fn_get_tenant_entitlement(character varying)',
        'public.fn_bump_staff_token_version(character varying, character varying)',
        'public.fn_bump_tenant_token_version(character varying)'
    ];
BEGIN
    FOREACH fn_sig IN ARRAY fn_list LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn_sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_runtime', fn_sig);
        END IF;
    END LOOP;
END $$;

COMMIT;
