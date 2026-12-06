-- =============================================================================
-- MIGRATION 057: TRACK A — HARDENING GRANTS, TOKEN_VERSION & PLATFORM RPCS
-- Idempotent 100%, chạy trong 1 transaction nguyên tử.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Tái khẳng định thu hồi toàn bộ quyền DML trên bảng nhạy cảm khỏi PUBLIC & app_runtime
-- ---------------------------------------------------------------------------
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

    IF to_regprocedure('public.fn_bump_tenant_token_version(character varying)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION public.fn_bump_tenant_token_version(VARCHAR) FROM PUBLIC;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
            REVOKE EXECUTE ON FUNCTION public.fn_bump_tenant_token_version(VARCHAR) FROM app_runtime;
        END IF;
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_bump_tenant_token_version(VARCHAR) TO %I', current_user);
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Đảm bảo token_version trên platform_admins & nhanvien là INT NOT NULL DEFAULT 0
-- ---------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.platform_admins
    ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.nhanvien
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

-- ---------------------------------------------------------------------------
-- 3. Cập nhật fn_bump_staff_token_version: thu hồi ngay ở lần bump đầu tiên
--    kể cả khi token_version bắt đầu từ 0 (middleware/auth dùng Number(ver || 1))
-- ---------------------------------------------------------------------------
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
    v_tenant TEXT := NULLIF(BTRIM(COALESCE(p_tenantid, '')), '');
    v_next   INT;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'MISSING_TENANT_CONTEXT: tenantid is required';
    END IF;

    UPDATE public.nhanvien
       SET token_version = CASE WHEN COALESCE(token_version, 0) < 1 THEN 2 ELSE token_version + 1 END
     WHERE manv = p_manv
       AND COALESCE(tenantid, 'DEFAULT') = v_tenant
    RETURNING token_version INTO v_next;
    RETURN v_next;
END;
$$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.fn_bump_staff_token_version(VARCHAR, VARCHAR) FROM PUBLIC;
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_bump_staff_token_version(VARCHAR, VARCHAR) TO %I', current_user);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_bump_staff_token_version(VARCHAR, VARCHAR) TO app_runtime;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Cập nhật fn_platform_list_tenants hỗ trợ lọc p_status trước phân trang
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(INT);
DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(TEXT, INT, INT);
DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(TEXT, INT, INT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_platform_list_tenants(
    p_search TEXT DEFAULT NULL,
    p_limit  INT DEFAULT 20,
    p_offset INT DEFAULT 0,
    p_status TEXT DEFAULT NULL
)
RETURNS TABLE (
    total_count               BIGINT,
    tenantid                  VARCHAR,
    matiento                  VARCHAR,
    tenquan                   VARCHAR,
    slug                      VARCHAR,
    mohinh                    VARCHAR,
    goicuoc                   VARCHAR,
    trangthai                 VARCHAR,
    trialendsat               TIMESTAMPTZ,
    subscriptionendsat        TIMESTAMPTZ,
    lastpaymentat             TIMESTAMPTZ,
    featureflags              JSONB,
    thoigiantao               TIMESTAMPTZ,
    last_login_at             TEXT,
    offline_failed_count      INT,
    offline_total_sync_count  INT,
    owner_contact             TEXT,
    referred_by               TEXT,
    branch_count              BIGINT,
    so_don                    BIGINT,
    so_don_thang_nay          BIGINT,
    so_don_3_ngay             BIGINT,
    so_don_7_ngay             BIGINT,
    so_don_7_14_ngay          BIGINT,
    so_don_14_ngay            BIGINT,
    tong_doanh_thu            NUMERIC,
    lan_ban_cuoi              TIMESTAMPTZ,
    so_mon                    BIGINT,
    so_nv                     BIGINT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH params AS (
        SELECT now() AS now_ts,
               date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AS cur_month_vn,
               NULLIF(TRIM(COALESCE(p_search, '')), '') AS q,
               NULLIF(NULLIF(UPPER(TRIM(COALESCE(p_status, ''))), ''), 'ALL') AS st,
               GREATEST(1, LEAST(COALESCE(p_limit, 20), 500)) AS lim,
               GREATEST(0, COALESCE(p_offset, 0)) AS off
    ),
    evaluated_tenants AS (
        SELECT t.*,
               CASE
                   WHEN t.TenantId = 'DEFAULT' THEN 'ACTIVE'
                   WHEN UPPER(COALESCE(t.TrangThai, 'TRIAL')) = 'SUSPENDED' THEN 'SUSPENDED'
                   WHEN UPPER(COALESCE(t.GoiCuoc, '')) = 'FREE' AND UPPER(COALESCE(t.TrangThai, 'TRIAL')) = 'ACTIVE' THEN 'ACTIVE'
                   WHEN UPPER(COALESCE(t.TrangThai, 'TRIAL')) = 'TRIAL' THEN
                       CASE
                           WHEN p.now_ts >= COALESCE(t.TrialEndsAt, p.now_ts + interval '30 days') + interval '5 days' THEN 'EXPIRED'
                           WHEN p.now_ts >= COALESCE(t.TrialEndsAt, p.now_ts + interval '30 days') THEN 'GRACE_PERIOD'
                           ELSE 'TRIAL'
                       END
                   WHEN UPPER(COALESCE(t.TrangThai, 'TRIAL')) = 'EXPIRED' THEN 'EXPIRED'
                   WHEN t.SubscriptionEndsAt IS NOT NULL THEN
                       CASE
                           WHEN p.now_ts >= t.SubscriptionEndsAt + interval '5 days' THEN 'EXPIRED'
                           WHEN p.now_ts >= t.SubscriptionEndsAt THEN 'GRACE_PERIOD'
                           ELSE 'ACTIVE'
                       END
                   ELSE 'ACTIVE'
               END AS effective_status
          FROM public.Tenants t
          CROSS JOIN params p
    ),
    filtered_tenants AS (
        SELECT t.*,
               COUNT(*) OVER()::BIGINT AS total_count
          FROM evaluated_tenants t
          CROSS JOIN params p
         WHERE (
             p.q IS NULL
             OR t.TenantId ILIKE ('%' || p.q || '%')
             OR t.TenQuan ILIKE ('%' || p.q || '%')
             OR COALESCE(t.Slug, '') ILIKE ('%' || p.q || '%')
             OR COALESCE(t.MaTienTo, '') ILIKE ('%' || p.q || '%')
             OR COALESCE(to_jsonb(t)->>'ownercontact', '') ILIKE ('%' || p.q || '%')
         )
           AND (
             p.st IS NULL
             OR t.effective_status = p.st
             OR UPPER(COALESCE(t.TrangThai, '')) = p.st
         )
         ORDER BY t.ThoiGianTao DESC
         LIMIT (SELECT lim FROM params) OFFSET (SELECT off FROM params)
    ),
    hd_agg AS (
        SELECT COALESCE(h.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) FILTER (WHERE h.TrangThaiTT = 1) AS so_don,
               COUNT(*) FILTER (
                   WHERE h.TrangThaiTT IN (0, 1)
                     AND date_trunc('month', h.ThoiGianTao::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh') = p.cur_month_vn
               ) AS so_don_thang_nay,
               COUNT(*) FILTER (WHERE h.TrangThaiTT = 1 AND h.ThoiGianTao >= p.now_ts - interval '3 days') AS so_don_3_ngay,
               COUNT(*) FILTER (WHERE h.TrangThaiTT = 1 AND h.ThoiGianTao >= p.now_ts - interval '7 days') AS so_don_7_ngay,
               COUNT(*) FILTER (
                   WHERE h.TrangThaiTT = 1
                     AND h.ThoiGianTao >= p.now_ts - interval '14 days'
                     AND h.ThoiGianTao < p.now_ts - interval '7 days'
               ) AS so_don_7_14_ngay,
               COUNT(*) FILTER (WHERE h.TrangThaiTT = 1 AND h.ThoiGianTao >= p.now_ts - interval '14 days') AS so_don_14_ngay,
               COALESCE(SUM(COALESCE(
                   NULLIF(to_jsonb(h)->>'tongtienthanhtoan', '')::numeric,
                   NULLIF(to_jsonb(h)->>'thanhtien', '')::numeric,
                   NULLIF(to_jsonb(h)->>'tongtien', '')::numeric,
                   0
               )) FILTER (WHERE h.TrangThaiTT = 1), 0) AS tong_doanh_thu,
               MAX(h.ThoiGianTao) AS lan_ban_cuoi
          FROM public.HoaDon h
          CROSS JOIN params p
         WHERE COALESCE(h.TenantId, 'DEFAULT') IN (SELECT ft.TenantId FROM filtered_tenants ft)
         GROUP BY COALESCE(h.TenantId, 'DEFAULT')
    ),
    sp_agg AS (
        SELECT COALESCE(s.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) AS so_mon
          FROM public.SanPham s
         WHERE s.DangKinhDoanh = TRUE
           AND COALESCE(s.TenantId, 'DEFAULT') IN (SELECT ft.TenantId FROM filtered_tenants ft)
         GROUP BY COALESCE(s.TenantId, 'DEFAULT')
    ),
    nv_agg AS (
        SELECT COALESCE(n.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) AS so_nv
          FROM public.NhanVien n
         WHERE n.TrangThaiLamViec = TRUE
           AND COALESCE(n.TenantId, 'DEFAULT') IN (SELECT ft.TenantId FROM filtered_tenants ft)
         GROUP BY COALESCE(n.TenantId, 'DEFAULT')
    ),
    cn_agg AS (
        SELECT c.TenantId AS tenantid,
               COUNT(*)::BIGINT AS branch_count
          FROM public.ChiNhanh c
         WHERE COALESCE(c.TrangThai, 'ACTIVE') <> 'DELETED'
           AND c.TenantId IN (SELECT ft.TenantId FROM filtered_tenants ft)
         GROUP BY c.TenantId
    )
    SELECT t.total_count,
           t.TenantId, t.MaTienTo, t.TenQuan, t.Slug, t.MoHinh, t.GoiCuoc, t.TrangThai,
           t.TrialEndsAt, t.SubscriptionEndsAt, t.LastPaymentAt, t.FeatureFlags, t.ThoiGianTao,
           to_jsonb(t)->>'lastloginat' AS last_login_at,
           COALESCE((to_jsonb(t)->>'offlinefailedcount')::int, 0) AS offline_failed_count,
           COALESCE((to_jsonb(t)->>'offlinetotalsynccount')::int, 0) AS offline_total_sync_count,
           to_jsonb(t)->>'ownercontact' AS owner_contact,
           to_jsonb(t)->>'referredby' AS referred_by,
           GREATEST(1, COALESCE(ca.branch_count, 0))::BIGINT AS branch_count,
           COALESCE(ha.so_don, 0)::BIGINT AS so_don,
           COALESCE(ha.so_don_thang_nay, 0)::BIGINT AS so_don_thang_nay,
           COALESCE(ha.so_don_3_ngay, 0)::BIGINT AS so_don_3_ngay,
           COALESCE(ha.so_don_7_ngay, 0)::BIGINT AS so_don_7_ngay,
           COALESCE(ha.so_don_7_14_ngay, 0)::BIGINT AS so_don_7_14_ngay,
           COALESCE(ha.so_don_14_ngay, 0)::BIGINT AS so_don_14_ngay,
           COALESCE(ha.tong_doanh_thu, 0)::NUMERIC AS tong_doanh_thu,
           ha.lan_ban_cuoi,
           COALESCE(sa.so_mon, 0)::BIGINT AS so_mon,
           COALESCE(na.so_nv, 0)::BIGINT AS so_nv
      FROM filtered_tenants t
      LEFT JOIN hd_agg ha ON ha.tenantid = t.TenantId
      LEFT JOIN sp_agg sa ON sa.tenantid = t.TenantId
      LEFT JOIN nv_agg na ON na.tenantid = t.TenantId
      LEFT JOIN cn_agg ca ON ca.tenantid = t.TenantId
     ORDER BY t.ThoiGianTao DESC;
$$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.fn_platform_list_tenants(TEXT, INT, INT, TEXT) FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        REVOKE EXECUTE ON FUNCTION public.fn_platform_list_tenants(TEXT, INT, INT, TEXT) FROM app_runtime;
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_platform_list_tenants(TEXT, INT, INT, TEXT) TO %I', current_user);
END $$;

-- ---------------------------------------------------------------------------
-- 5. Bổ sung RPC fn_platform_create_renewal_order cho Super Admin tạo đơn gia hạn
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_platform_create_renewal_order(VARCHAR, VARCHAR, VARCHAR, INT, NUMERIC, TEXT);

CREATE OR REPLACE FUNCTION public.fn_platform_create_renewal_order(
    p_ma_don    VARCHAR,
    p_tenant_id VARCHAR,
    p_goi_cuoc  VARCHAR,
    p_so_thang  INT,
    p_so_tien   NUMERIC,
    p_ghi_chu   TEXT
)
RETURNS TABLE (
    id              BIGINT,
    madonthanhtoan  VARCHAR,
    tenantid        VARCHAR,
    goicuoc         VARCHAR,
    sothang         INT,
    sotien          NUMERIC,
    trangthai       VARCHAR,
    phuongthuctt    VARCHAR,
    ghichu          TEXT,
    thoigiantao     TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_prev_tenant TEXT;
    v_tenant_id   TEXT := TRIM(COALESCE(p_tenant_id, ''));
BEGIN
    IF NULLIF(TRIM(COALESCE(p_ma_don, '')), '') IS NULL THEN
        RAISE EXCEPTION 'p_ma_don is required';
    END IF;
    IF NULLIF(v_tenant_id, '') IS NULL THEN
        RAISE EXCEPTION 'p_tenant_id is required';
    END IF;
    IF NULLIF(TRIM(COALESCE(p_goi_cuoc, '')), '') IS NULL THEN
        RAISE EXCEPTION 'p_goi_cuoc is required';
    END IF;
    IF COALESCE(p_so_thang, 0) <= 0 THEN
        RAISE EXCEPTION 'p_so_thang must be > 0';
    END IF;
    IF COALESCE(p_so_tien, 0) <= 0 THEN
        RAISE EXCEPTION 'p_so_tien must be > 0';
    END IF;

    v_prev_tenant := current_setting('app.current_tenant_id', true);
    PERFORM set_config('app.current_tenant_id', v_tenant_id, true);

    RETURN QUERY
    INSERT INTO public.Tenant_Billing_Orders (
        MaDonThanhToan, TenantId, GoiCuoc, SoThang, SoTien, TrangThai, PhuongThucTT, GhiChu
    )
    VALUES (
        TRIM(p_ma_don),
        v_tenant_id,
        UPPER(TRIM(p_goi_cuoc)),
        p_so_thang,
        p_so_tien,
        'PENDING',
        'VIETQR',
        p_ghi_chu
    )
    RETURNING
        Tenant_Billing_Orders.Id,
        Tenant_Billing_Orders.MaDonThanhToan,
        Tenant_Billing_Orders.TenantId,
        Tenant_Billing_Orders.GoiCuoc,
        Tenant_Billing_Orders.SoThang,
        Tenant_Billing_Orders.SoTien,
        Tenant_Billing_Orders.TrangThai,
        Tenant_Billing_Orders.PhuongThucTT,
        Tenant_Billing_Orders.GhiChu,
        Tenant_Billing_Orders.ThoiGianTao;

    PERFORM set_config('app.current_tenant_id', COALESCE(v_prev_tenant, ''), true);
END;
$$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.fn_platform_create_renewal_order(VARCHAR, VARCHAR, VARCHAR, INT, NUMERIC, TEXT) FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        REVOKE EXECUTE ON FUNCTION public.fn_platform_create_renewal_order(VARCHAR, VARCHAR, VARCHAR, INT, NUMERIC, TEXT) FROM app_runtime;
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_platform_create_renewal_order(VARCHAR, VARCHAR, VARCHAR, INT, NUMERIC, TEXT) TO %I', current_user);
END $$;

-- ---------------------------------------------------------------------------
-- 6. Quét toàn bộ hàm SECURITY DEFINER và trigger function trong schema public
--    để bảo đảm pg_temp luôn nằm trong search_path
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    fn_rec RECORD;
    cur_sp TEXT;
    new_sp TEXT;
BEGIN
    FOR fn_rec IN
        SELECT p.oid,
               format('public.%I(%s)', p.proname, pg_get_function_identity_arguments(p.oid)) AS fn_sig,
               p.proconfig
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prokind = 'f'
           AND (p.prosecdef = TRUE OR p.prorettype = 'trigger'::regtype)
           AND NOT EXISTS (
               SELECT 1
                 FROM pg_depend d
                WHERE d.classid = 'pg_proc'::regclass
                  AND d.objid = p.oid
                  AND d.deptype = 'e'
           )
    LOOP
        SELECT substring(cfg FROM '^search_path=(.*)$')
          INTO cur_sp
          FROM unnest(COALESCE(fn_rec.proconfig, ARRAY[]::TEXT[])) AS cfg
         WHERE cfg LIKE 'search_path=%'
         LIMIT 1;

        IF cur_sp IS NULL OR btrim(cur_sp) = '' THEN
            EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn_rec.fn_sig);
        ELSIF cur_sp !~* '\mpg_temp\M' THEN
            new_sp := cur_sp || ', pg_temp';
            EXECUTE format('ALTER FUNCTION %s SET search_path = %s', fn_rec.fn_sig, new_sp);
        END IF;
    END LOOP;
END $$;

COMMIT;
