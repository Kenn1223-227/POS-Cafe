-- =============================================================================
-- Migration 055: Batch 3.5 — SaaS Quota Lock, Telemetry RPC, Device Limit,
--   CHAIN MRR Branch Count, Platform Pagination & Branch Bakery Index
-- Các mã lỗi: FS-087, FS-088, FS-089, FS-090, FS-092, FS-093, FS-094
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. FS-087: Kiểm tra hạn mức đơn hàng/tháng nguyên tử (Advisory Lock + chỉ đếm đơn hợp lệ 0/1)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_check_tenant_order_quota_locked(TEXT, INT);
CREATE OR REPLACE FUNCTION public.fn_check_tenant_order_quota_locked(
    p_tenant_id TEXT,
    p_limit     INT
)
RETURNS TABLE (
    allowed    BOOLEAN,
    used_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
    v_used   BIGINT;
BEGIN
    v_tenant := COALESCE(
        NULLIF(TRIM(COALESCE(p_tenant_id, '')), ''),
        NULLIF(TRIM(COALESCE(current_setting('app.current_tenant_id', true), '')), '')
    );

    -- Fail-closed khi thiếu ngữ cảnh Tenant hợp lệ
    IF v_tenant IS NULL THEN
        RETURN QUERY SELECT FALSE, 0::BIGINT;
        RETURN;
    END IF;

    -- Khóa tuần tự theo Tenant trong transaction tạo đơn -> chặn triệt để TOCTOU 349/350
    PERFORM pg_advisory_xact_lock(hashtext('order_quota:' || v_tenant));

    SELECT COUNT(*)::BIGINT
      INTO v_used
      FROM public.HoaDon h
     WHERE COALESCE(h.TenantId, 'DEFAULT') = v_tenant
       AND h.TrangThaiTT IN (0, 1)
       AND UPPER(COALESCE(to_jsonb(h)->>'lifecycle_status', 'OPEN')) NOT IN ('VOIDED', 'CANCELLED', 'MERGED', 'REFUNDED')
       AND date_trunc('month', h.ThoiGianTao::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')
           = date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh');

    IF p_limit IS NULL OR p_limit <= 0 THEN
        RETURN QUERY SELECT TRUE, v_used;
        RETURN;
    END IF;

    RETURN QUERY SELECT (v_used < p_limit), v_used;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_check_tenant_order_quota_locked(TEXT, INT) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. FS-090: Ghi Telemetry Offline Queue an toàn qua RPC (cô lập Tenant)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_record_tenant_offline_telemetry(TEXT, INT, INT);
CREATE OR REPLACE FUNCTION public.fn_record_tenant_offline_telemetry(
    p_tenant_id    TEXT,
    p_failed_count INT DEFAULT 0,
    p_synced_delta INT DEFAULT 0
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ctx_tenant TEXT;
    v_target     TEXT;
    v_failed     INT;
    v_synced     INT;
BEGIN
    v_target := NULLIF(TRIM(COALESCE(p_tenant_id, '')), '');
    v_ctx_tenant := NULLIF(TRIM(COALESCE(current_setting('app.current_tenant_id', true), '')), '');

    IF v_target IS NULL THEN
        RETURN FALSE;
    END IF;
    IF v_ctx_tenant IS NOT NULL AND v_ctx_tenant <> v_target THEN
        RAISE EXCEPTION 'CROSS_TENANT_TELEMETRY_FORBIDDEN';
    END IF;

    v_failed := GREATEST(0, LEAST(10000, COALESCE(p_failed_count, 0)));
    v_synced := GREATEST(0, LEAST(1000, COALESCE(p_synced_delta, 0)));

    UPDATE public.Tenants
       SET OfflineFailedCount = v_failed,
           OfflineTotalSyncCount = COALESCE(OfflineTotalSyncCount, 0) + v_synced,
           OfflineTelemetryAt = now()
     WHERE TenantId = v_target;

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_record_tenant_offline_telemetry(TEXT, INT, INT) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. FS-094: Thực thi giới hạn số thiết bị đăng nhập đồng thời (maxDevices)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_count_active_tenant_devices(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.fn_count_active_tenant_devices(
    p_tenant_id TEXT,
    p_device_id TEXT DEFAULT NULL
)
RETURNS TABLE (
    active_devices        BIGINT,
    current_device_active BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant TEXT;
    v_dev    TEXT;
    v_cnt    BIGINT;
    v_same   BOOLEAN := FALSE;
BEGIN
    v_tenant := NULLIF(TRIM(COALESCE(p_tenant_id, '')), '');
    IF v_tenant IS NULL THEN
        RETURN QUERY SELECT 0::BIGINT, FALSE;
        RETURN;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('device_quota:' || v_tenant));

    v_dev := NULLIF(TRIM(COALESCE(p_device_id, '')), '');

    SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(rt.DeviceId), ''), rt.FamilyId))::BIGINT
      INTO v_cnt
      FROM public.Refresh_Tokens rt
     WHERE rt.TenantId = v_tenant
       AND rt.RevokedAt IS NULL
       AND rt.ExpiresAt > now();

    IF v_dev IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.Refresh_Tokens rt
             WHERE rt.TenantId = v_tenant
               AND rt.RevokedAt IS NULL
               AND rt.ExpiresAt > now()
               AND TRIM(rt.DeviceId) = v_dev
        )
        INTO v_same;
    END IF;

    RETURN QUERY SELECT COALESCE(v_cnt, 0::BIGINT), COALESCE(v_same, FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_count_active_tenant_devices(TEXT, TEXT) FROM PUBLIC;

-- Cấp quyền EXECUTE 3 hàm trên cho app_runtime & service_role
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_check_tenant_order_quota_locked(TEXT, INT) TO app_runtime;
        GRANT EXECUTE ON FUNCTION public.fn_record_tenant_offline_telemetry(TEXT, INT, INT) TO app_runtime;
        GRANT EXECUTE ON FUNCTION public.fn_count_active_tenant_devices(TEXT, TEXT) TO app_runtime;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.fn_check_tenant_order_quota_locked(TEXT, INT) TO service_role;
        GRANT EXECUTE ON FUNCTION public.fn_record_tenant_offline_telemetry(TEXT, INT, INT) TO service_role;
        GRANT EXECUTE ON FUNCTION public.fn_count_active_tenant_devices(TEXT, TEXT) TO service_role;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. FS-094: Mở rộng Platform Admin RPC (branch_count cho MRR CHAIN + Phân trang/Tìm kiếm)
--    Tuyệt đối KHÔNG cấp EXECUTE cho app_runtime (giữ nguyên chuẩn Migration 039)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_platform_overview_tenants();

CREATE OR REPLACE FUNCTION public.fn_platform_overview_tenants()
RETURNS TABLE (
    tenantid                  VARCHAR,
    tenquan                   VARCHAR,
    goicuoc                   VARCHAR,
    trangthai                 VARCHAR,
    trialendsat               TIMESTAMPTZ,
    subscriptionendsat        TIMESTAMPTZ,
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
    lan_ban_cuoi              TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH params AS (
        SELECT now() AS now_ts,
               date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AS cur_month_vn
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
               MAX(h.ThoiGianTao) AS lan_ban_cuoi
          FROM public.HoaDon h
          CROSS JOIN params p
         GROUP BY COALESCE(h.TenantId, 'DEFAULT')
    ),
    cn_agg AS (
        SELECT c.TenantId AS tenantid,
               COUNT(*)::BIGINT AS branch_count
          FROM public.ChiNhanh c
         WHERE COALESCE(c.TrangThai, 'ACTIVE') <> 'DELETED'
         GROUP BY c.TenantId
    )
    SELECT t.TenantId, t.TenQuan, t.GoiCuoc, t.TrangThai, t.TrialEndsAt, t.SubscriptionEndsAt,
           t.FeatureFlags, t.ThoiGianTao,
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
           ha.lan_ban_cuoi
      FROM public.Tenants t
      LEFT JOIN hd_agg ha ON ha.tenantid = t.TenantId
      LEFT JOIN cn_agg ca ON ca.tenantid = t.TenantId;
$$;

DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(INT);
DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(TEXT, INT, INT);

CREATE OR REPLACE FUNCTION public.fn_platform_list_tenants(
    p_search TEXT DEFAULT NULL,
    p_limit  INT DEFAULT 20,
    p_offset INT DEFAULT 0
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
               GREATEST(1, LEAST(COALESCE(p_limit, 20), 500)) AS lim,
               GREATEST(0, COALESCE(p_offset, 0)) AS off
    ),
    filtered_tenants AS (
        SELECT t.*,
               COUNT(*) OVER()::BIGINT AS total_count
          FROM public.Tenants t
          CROSS JOIN params p
         WHERE p.q IS NULL
            OR t.TenantId ILIKE ('%' || p.q || '%')
            OR t.TenQuan ILIKE ('%' || p.q || '%')
            OR COALESCE(t.Slug, '') ILIKE ('%' || p.q || '%')
            OR COALESCE(t.MaTienTo, '') ILIKE ('%' || p.q || '%')
            OR COALESCE(to_jsonb(t)->>'ownercontact', '') ILIKE ('%' || p.q || '%')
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

DROP FUNCTION IF EXISTS public.fn_platform_list_billing_orders(TEXT, INT);
DROP FUNCTION IF EXISTS public.fn_platform_list_billing_orders(TEXT, TEXT, INT, INT);

CREATE OR REPLACE FUNCTION public.fn_platform_list_billing_orders(
    p_status TEXT DEFAULT NULL,
    p_search TEXT DEFAULT NULL,
    p_limit  INT DEFAULT 20,
    p_offset INT DEFAULT 0
)
RETURNS TABLE (
    total_count        BIGINT,
    id                 BIGINT,
    madonthanhtoan     VARCHAR,
    tenantid           VARCHAR,
    tenquan            VARCHAR,
    goicuoc            VARCHAR,
    sothang            INT,
    sotien             NUMERIC,
    trangthai          VARCHAR,
    phuongthuctt       VARCHAR,
    magiaodichngoai    VARCHAR,
    ghichu             TEXT,
    thoigiantao        TIMESTAMPTZ,
    thoigianthanhtoan  TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH params AS (
        SELECT NULLIF(TRIM(COALESCE(p_status, '')), '') AS st,
               NULLIF(TRIM(COALESCE(p_search, '')), '') AS q,
               GREATEST(1, LEAST(COALESCE(p_limit, 20), 500)) AS lim,
               GREATEST(0, COALESCE(p_offset, 0)) AS off
    )
    SELECT COUNT(*) OVER()::BIGINT AS total_count,
           o.Id, o.MaDonThanhToan, o.TenantId, t.TenQuan, o.GoiCuoc, o.SoThang,
           o.SoTien, o.TrangThai, o.PhuongThucTT, o.MaGiaoDichNgoai, o.GhiChu,
           o.ThoiGianTao, o.ThoiGianThanhToan
      FROM public.Tenant_Billing_Orders o
      LEFT JOIN public.Tenants t ON t.TenantId = o.TenantId
      CROSS JOIN params p
     WHERE (p.st IS NULL OR UPPER(o.TrangThai) = UPPER(p.st))
       AND (
           p.q IS NULL
           OR o.MaDonThanhToan ILIKE ('%' || p.q || '%')
           OR o.TenantId ILIKE ('%' || p.q || '%')
           OR COALESCE(t.TenQuan, '') ILIKE ('%' || p.q || '%')
           OR COALESCE(o.MaGiaoDichNgoai, '') ILIKE ('%' || p.q || '%')
       )
     ORDER BY o.ThoiGianTao DESC
     LIMIT (SELECT lim FROM params) OFFSET (SELECT off FROM params);
$$;

DO $$
DECLARE
    fn_sig TEXT;
    fn_list TEXT[] := ARRAY[
        'public.fn_platform_overview_tenants()',
        'public.fn_platform_list_tenants(text, integer, integer)',
        'public.fn_platform_list_billing_orders(text, text, integer, integer)'
    ];
BEGIN
    FOREACH fn_sig IN ARRAY fn_list LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', fn_sig);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
            EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM app_runtime', fn_sig);
        END IF;
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', fn_sig, current_user);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. FS-093: Index hỗ trợ lọc Lô bánh theo chi nhánh trong ngày
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_lobanhngay_tenant_branch_date
    ON public.lobanhngay (tenantid, branchid, ngaysanxuat DESC, mamon);

-- ---------------------------------------------------------------------------
-- 6. FS-088: Kiểm tra trùng Email / SĐT khi đăng ký mới (chỉ onboarding/platform role, không lộ oracle)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_onboarding_contact_exists(TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.fn_onboarding_contact_exists(
    p_email TEXT DEFAULT NULL,
    p_phone TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_email        TEXT;
    v_phone_digits TEXT;
    v_hit          BOOLEAN := FALSE;
BEGIN
    v_email := NULLIF(LOWER(TRIM(COALESCE(p_email, ''))), '');
    v_phone_digits := REGEXP_REPLACE(COALESCE(p_phone, ''), '[^0-9]', '', 'g');

    IF v_email IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.NhanVien nv
             WHERE nv.Email IS NOT NULL
               AND LOWER(TRIM(nv.Email)) = v_email
        )
        INTO v_hit;
        IF v_hit THEN
            RETURN TRUE;
        END IF;
    END IF;

    IF LENGTH(v_phone_digits) >= 9 THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.NhanVien nv
             WHERE nv.SoDienThoai IS NOT NULL
               AND REGEXP_REPLACE(nv.SoDienThoai, '[^0-9]', '', 'g') = v_phone_digits
        )
        INTO v_hit;
        IF v_hit THEN
            RETURN TRUE;
        END IF;
    END IF;

    RETURN FALSE;
END;
$$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.fn_onboarding_contact_exists(TEXT, TEXT) FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        REVOKE EXECUTE ON FUNCTION public.fn_onboarding_contact_exists(TEXT, TEXT) FROM app_runtime;
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_onboarding_contact_exists(TEXT, TEXT) TO %I', current_user);
END $$;
