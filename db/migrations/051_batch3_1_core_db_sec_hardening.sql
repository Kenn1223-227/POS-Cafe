-- =============================================================================
-- MIGRATION 051 (BATCH 3.1 — CORE, DB/RLS, SECURITY DEFINER, TZ & SCALE):
--   - FS-051 (A1-019): Bổ sung pg_temp vào SET search_path của toàn bộ hàm
--                      SECURITY DEFINER và các hàm Trigger (audit_no_mutation,
--                      order_refunds_no_mutation, fn_guard_hoadon_fsm,
--                      fn_sync_zalo_zns_outbox_columns).
--   - FS-052 (A1-020): Vá fn_resolve_qr_table (ẩn bí mật trong ThongTinNganHang,
--                      chặn trả dữ liệu bàn/ngân hàng khi Tenant SUSPENDED/LOCKED)
--                      & fn_public_request_einvoice (cấm sửa khi đã ISSUED,
--                      chặn đơn hoàn tiền toàn phần).
--   - FS-055 (A1-023): Đổi DEFAULT CURRENT_DATE sang ngày theo Asia/Ho_Chi_Minh
--                      cho lobanhngay.ngaysanxuat & tax_categories.effective_from.
--   - FS-056 (A1-024): Tối ưu fn_platform_overview_tenants & fn_platform_list_tenants
--                      bằng CTE pre-aggregation (bỏ correlated subqueries);
--                      chuyển UNIQUE Email/SĐT NhanVien thành phạm vi theo Tenant.
--   - FS-044 (A1-012): Cứng hóa fn_check_session_valid không mặc định ACTIVE
--                      khi thiếu bản ghi Tenant.
-- Idempotent 100%, giữ nguyên NOBYPASSRLS & thu hồi DML/RPC nền tảng cho app_runtime.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. FS-044: Cứng hóa fn_check_session_valid (fail-closed khi thiếu Tenant)
-- ---------------------------------------------------------------------------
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
        COALESCE(t.trangthai, 'UNKNOWN')::VARCHAR AS tenant_status,
        COALESCE(t.token_version, 1)         AS tenant_token_version
    FROM public.nhanvien nv
    LEFT JOIN public.tenants t
      ON t.tenantid = COALESCE(NULLIF(p_tenantid, ''), nv.tenantid, 'DEFAULT')
    WHERE nv.manv = p_manv
      AND COALESCE(nv.tenantid, 'DEFAULT') = COALESCE(NULLIF(p_tenantid, ''), 'DEFAULT')
    LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_check_session_valid(character varying, character varying) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_check_session_valid(character varying, character varying) TO app_runtime;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. FS-052: Vá fn_resolve_qr_table (ẩn secret ThongTinNganHang + khóa Tenant)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_resolve_qr_table(TEXT, TEXT);

CREATE FUNCTION public.fn_resolve_qr_table(p_slug TEXT, p_token TEXT)
RETURNS TABLE (
    tenantid             VARCHAR(64),
    tenquan              VARCHAR(150),
    slug                 VARCHAR(100),
    thongtinnganhang     JSONB,
    tenanttrangthai      VARCHAR(32),
    goicuoc              VARCHAR(32),
    featureflags         JSONB,
    subscriptionendsat   TIMESTAMPTZ,
    trialendsat          TIMESTAMPTZ,
    maban                VARCHAR(50),
    tenban               VARCHAR(100),
    khuvuc               VARCHAR(100),
    trangthaiban         INT,
    branchid             VARCHAR(64),
    qrtoken              VARCHAR(64),
    qryeucaumoban        BOOLEAN,
    qrbatbuocvietqr      BOOLEAN,
    tokenhople           BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tenant       RECORD;
    v_ban          RECORD;
    v_bank_public  JSONB;
BEGIN
    SELECT t.tenantid,
           t.tenquan,
           t.slug,
           COALESCE(t.thongtinnganhang, '{}'::jsonb) AS thongtinnganhang,
           COALESCE(t.trangthai, 'ACTIVE')::VARCHAR(32) AS tenanttrangthai,
           COALESCE(t.goicuoc, 'PRO')::VARCHAR(32) AS goicuoc,
           COALESCE(t.featureflags, '{}'::jsonb) AS featureflags,
           t.subscriptionendsat,
           t.trialendsat
      INTO v_tenant
      FROM public.tenants t
     WHERE LOWER(t.slug) = LOWER(TRIM(COALESCE(p_slug, '')))
     LIMIT 1;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- Chặn trả dữ liệu bàn & ngân hàng khi Tenant bị khóa / tạm ngưng / hủy
    IF UPPER(COALESCE(v_tenant.tenanttrangthai, 'ACTIVE')) IN ('SUSPENDED', 'LOCKED', 'CANCELLED') THEN
        RETURN QUERY
        SELECT v_tenant.tenantid, v_tenant.tenquan, v_tenant.slug, '{}'::jsonb,
               v_tenant.tenanttrangthai, v_tenant.goicuoc, v_tenant.featureflags,
               v_tenant.subscriptionendsat, v_tenant.trialendsat,
               NULL::VARCHAR(50), NULL::VARCHAR(100), NULL::VARCHAR(100), NULL::INT, NULL::VARCHAR(64),
               NULL::VARCHAR(64), TRUE, FALSE, FALSE;
        RETURN;
    END IF;

    -- Chỉ trích xuất trường VietQR công khai an toàn (tuyệt đối ẩn webhookSecret/apiKey/checksumKey)
    v_bank_public := jsonb_strip_nulls(jsonb_build_object(
        'bankId', NULLIF(TRIM(COALESCE(v_tenant.thongtinnganhang->>'bankId', v_tenant.thongtinnganhang->>'maNganHang', '')), ''),
        'accountNo', NULLIF(TRIM(COALESCE(v_tenant.thongtinnganhang->>'accountNo', v_tenant.thongtinnganhang->>'soTaiKhoan', '')), ''),
        'accountName', NULLIF(TRIM(COALESCE(
            v_tenant.thongtinnganhang->>'accountName',
            v_tenant.thongtinnganhang->>'tenTaiKhoan',
            v_tenant.thongtinnganhang->>'tenChuTaiKhoan',
            ''
        )), '')
    ));

    SELECT b.maban, b.tenban, b.khuvuc, b.trangthai, b.branchid,
           b.qrtoken, COALESCE(b.qryeucaumoban, TRUE) AS qryeucaumoban,
           COALESCE(b.qrbatbuocvietqr, FALSE) AS qrbatbuocvietqr
      INTO v_ban
      FROM public.ban b
     WHERE COALESCE(b.tenantid, 'DEFAULT') = v_tenant.tenantid
       AND b.daxoa = FALSE
       AND b.qrtoken = TRIM(COALESCE(p_token, ''))
     LIMIT 1;

    IF NOT FOUND THEN
        RETURN QUERY
        SELECT v_tenant.tenantid, v_tenant.tenquan, v_tenant.slug, v_bank_public,
               v_tenant.tenanttrangthai, v_tenant.goicuoc, v_tenant.featureflags,
               v_tenant.subscriptionendsat, v_tenant.trialendsat,
               NULL::VARCHAR(50), NULL::VARCHAR(100), NULL::VARCHAR(100), NULL::INT, NULL::VARCHAR(64),
               NULL::VARCHAR(64), TRUE, FALSE, FALSE;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT v_tenant.tenantid, v_tenant.tenquan, v_tenant.slug, v_bank_public,
           v_tenant.tenanttrangthai, v_tenant.goicuoc, v_tenant.featureflags,
           v_tenant.subscriptionendsat, v_tenant.trialendsat,
           v_ban.maban, v_ban.tenban, v_ban.khuvuc, v_ban.trangthai, v_ban.branchid,
           v_ban.qrtoken, v_ban.qryeucaumoban, v_ban.qrbatbuocvietqr, TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_resolve_qr_table(TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_resolve_qr_table(TEXT, TEXT) TO %I', current_user);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_resolve_qr_table(TEXT, TEXT) TO app_runtime;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.fn_resolve_qr_table(TEXT, TEXT) TO service_role;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. FS-052: Vá fn_public_request_einvoice (cấm sửa bản ghi ISSUED + chặn hoàn tiền)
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
SET search_path = public, pg_temp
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
           COALESCE(NULLIF(to_jsonb(h)->>'sotienhoan', '')::numeric, 0) AS sotienhoan,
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

    IF v_order.trangthaitt <> 1
       OR v_order.lifecycle_status IN ('VOIDED', 'CANCELLED', 'MERGED', 'REFUNDED')
       OR (v_order.tong_tien > 0 AND v_order.sotienhoan >= v_order.tong_tien) THEN
        RAISE EXCEPTION 'Hóa đơn % chưa hoàn tất thanh toán hoặc đã hủy/hoàn tiền (TrangThaiTT = %, lifecycle = %), không thể yêu cầu xuất hóa đơn điện tử',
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
        -- Tuyệt đối KHÔNG ghi đè bất kỳ thông tin nào khi hóa đơn điện tử đã phát hành (ISSUED)
        IF v_existing.status = 'ISSUED' THEN
            RETURN QUERY
            SELECT v_existing.id, v_existing.lookup_code, v_existing.ma_hoa_don,
                   v_existing.status, v_existing.buyer_tax_code, v_existing.buyer_company_name,
                   v_existing.buyer_address, v_existing.buyer_email, TRUE;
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
        SET provider = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.provider ELSE EXCLUDED.provider END,
            buyer_tax_code = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.buyer_tax_code ELSE EXCLUDED.buyer_tax_code END,
            buyer_company_name = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.buyer_company_name ELSE EXCLUDED.buyer_company_name END,
            buyer_address = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.buyer_address ELSE EXCLUDED.buyer_address END,
            buyer_email = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.buyer_email ELSE EXCLUDED.buyer_email END,
            status = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.status ELSE 'QUEUED' END,
            next_retry_at = CASE WHEN public.einvoices.status IN ('ISSUED', 'ISSUING') THEN public.einvoices.next_retry_at ELSE now() END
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
-- 4. FS-055: Sửa DEFAULT CURRENT_DATE (UTC) sang ngày Asia/Ho_Chi_Minh
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.lobanhngay') IS NOT NULL THEN
        ALTER TABLE public.lobanhngay
            ALTER COLUMN ngaysanxuat SET DEFAULT ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    END IF;
    IF to_regclass('public.tax_categories') IS NOT NULL THEN
        ALTER TABLE public.tax_categories
            ALTER COLUMN effective_from SET DEFAULT ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5. FS-056: Tối ưu RPC Super Admin (029) & chuyển UNIQUE Email/SĐT theo Tenant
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
                   WHERE date_trunc('month', h.ThoiGianTao::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh') = p.cur_month_vn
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
    )
    SELECT t.TenantId, t.TenQuan, t.GoiCuoc, t.TrangThai, t.TrialEndsAt, t.SubscriptionEndsAt,
           t.FeatureFlags, t.ThoiGianTao,
           to_jsonb(t)->>'lastloginat' AS last_login_at,
           COALESCE((to_jsonb(t)->>'offlinefailedcount')::int, 0) AS offline_failed_count,
           COALESCE((to_jsonb(t)->>'offlinetotalsynccount')::int, 0) AS offline_total_sync_count,
           to_jsonb(t)->>'ownercontact' AS owner_contact,
           to_jsonb(t)->>'referredby' AS referred_by,
           COALESCE(ha.so_don, 0)::BIGINT AS so_don,
           COALESCE(ha.so_don_thang_nay, 0)::BIGINT AS so_don_thang_nay,
           COALESCE(ha.so_don_3_ngay, 0)::BIGINT AS so_don_3_ngay,
           COALESCE(ha.so_don_7_ngay, 0)::BIGINT AS so_don_7_ngay,
           COALESCE(ha.so_don_7_14_ngay, 0)::BIGINT AS so_don_7_14_ngay,
           COALESCE(ha.so_don_14_ngay, 0)::BIGINT AS so_don_14_ngay,
           ha.lan_ban_cuoi
      FROM public.Tenants t
      LEFT JOIN hd_agg ha ON ha.tenantid = t.TenantId;
$$;

DROP FUNCTION IF EXISTS public.fn_platform_list_tenants(INT);
CREATE OR REPLACE FUNCTION public.fn_platform_list_tenants(p_limit INT DEFAULT 200)
RETURNS TABLE (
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
               date_trunc('month', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AS cur_month_vn
    ),
    target_tenants AS (
        SELECT t.*
          FROM public.Tenants t
         ORDER BY t.ThoiGianTao DESC
         LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000))
    ),
    hd_agg AS (
        SELECT COALESCE(h.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) FILTER (WHERE h.TrangThaiTT = 1) AS so_don,
               COUNT(*) FILTER (
                   WHERE date_trunc('month', h.ThoiGianTao::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh') = p.cur_month_vn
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
         WHERE COALESCE(h.TenantId, 'DEFAULT') IN (SELECT tt.TenantId FROM target_tenants tt)
         GROUP BY COALESCE(h.TenantId, 'DEFAULT')
    ),
    sp_agg AS (
        SELECT COALESCE(s.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) AS so_mon
          FROM public.SanPham s
         WHERE s.DangKinhDoanh = TRUE
           AND COALESCE(s.TenantId, 'DEFAULT') IN (SELECT tt.TenantId FROM target_tenants tt)
         GROUP BY COALESCE(s.TenantId, 'DEFAULT')
    ),
    nv_agg AS (
        SELECT COALESCE(n.TenantId, 'DEFAULT') AS tenantid,
               COUNT(*) AS so_nv
          FROM public.NhanVien n
         WHERE n.TrangThaiLamViec = TRUE
           AND COALESCE(n.TenantId, 'DEFAULT') IN (SELECT tt.TenantId FROM target_tenants tt)
         GROUP BY COALESCE(n.TenantId, 'DEFAULT')
    )
    SELECT t.TenantId, t.MaTienTo, t.TenQuan, t.Slug, t.MoHinh, t.GoiCuoc, t.TrangThai,
           t.TrialEndsAt, t.SubscriptionEndsAt, t.LastPaymentAt, t.FeatureFlags, t.ThoiGianTao,
           to_jsonb(t)->>'lastloginat' AS last_login_at,
           COALESCE((to_jsonb(t)->>'offlinefailedcount')::int, 0) AS offline_failed_count,
           COALESCE((to_jsonb(t)->>'offlinetotalsynccount')::int, 0) AS offline_total_sync_count,
           to_jsonb(t)->>'ownercontact' AS owner_contact,
           to_jsonb(t)->>'referredby' AS referred_by,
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
      FROM target_tenants t
      LEFT JOIN hd_agg ha ON ha.tenantid = t.TenantId
      LEFT JOIN sp_agg sa ON sa.tenantid = t.TenantId
      LEFT JOIN nv_agg na ON na.tenantid = t.TenantId
     ORDER BY t.ThoiGianTao DESC;
$$;

-- Bảo toàn nguyên tắc Migration 039: không cấp EXECUTE 2 hàm Super Admin cho app_runtime
DO $$
DECLARE
    fn_sig TEXT;
    fn_list TEXT[] := ARRAY[
        'public.fn_platform_overview_tenants()',
        'public.fn_platform_list_tenants(integer)'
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

-- Chuyển UNIQUE Email/SĐT của NhanVien từ toàn sàn sang phạm vi theo Tenant
DROP INDEX IF EXISTS public.ux_nhanvien_email_unique;
DROP INDEX IF EXISTS public.ux_nhanvien_phone_unique;

CREATE UNIQUE INDEX IF NOT EXISTS ux_nhanvien_tenant_email_unique
    ON public.nhanvien (COALESCE(tenantid, 'DEFAULT'), LOWER(TRIM(email)))
    WHERE email IS NOT NULL AND TRIM(email) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS ux_nhanvien_tenant_phone_unique
    ON public.nhanvien (COALESCE(tenantid, 'DEFAULT'), REGEXP_REPLACE(sodienthoai, '[^0-9]', '', 'g'))
    WHERE sodienthoai IS NOT NULL AND REGEXP_REPLACE(sodienthoai, '[^0-9]', '', 'g') <> '';

-- Cập nhật fn_contact_exists hỗ trợ p_tenant_id (kiểm tra trong phạm vi Tenant khi tạo NV)
DROP FUNCTION IF EXISTS public.fn_contact_exists(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_contact_exists(
    p_email     TEXT DEFAULT NULL,
    p_phone     TEXT DEFAULT NULL,
    p_tenant_id TEXT DEFAULT NULL
)
RETURNS TABLE (email_exists BOOLEAN, phone_exists BOOLEAN)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT
        CASE
            WHEN NULLIF(TRIM(COALESCE(p_email, '')), '') IS NULL THEN FALSE
            ELSE EXISTS (
                SELECT 1 FROM public.NhanVien
                 WHERE Email IS NOT NULL
                   AND LOWER(TRIM(Email)) = LOWER(TRIM(p_email))
                   AND (
                       NULLIF(TRIM(COALESCE(p_tenant_id, '')), '') IS NULL
                       OR COALESCE(TenantId, 'DEFAULT') = TRIM(p_tenant_id)
                   )
            )
        END AS email_exists,
        CASE
            WHEN LENGTH(REGEXP_REPLACE(COALESCE(p_phone, ''), '[^0-9]', '', 'g')) < 8 THEN FALSE
            ELSE EXISTS (
                SELECT 1 FROM public.NhanVien
                 WHERE SoDienThoai IS NOT NULL
                   AND REGEXP_REPLACE(SoDienThoai, '[^0-9]', '', 'g') = REGEXP_REPLACE(p_phone, '[^0-9]', '', 'g')
                   AND (
                       NULLIF(TRIM(COALESCE(p_tenant_id, '')), '') IS NULL
                       OR COALESCE(TenantId, 'DEFAULT') = TRIM(p_tenant_id)
                   )
            )
        END AS phone_exists;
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
-- 6. FS-051: Gắn SET search_path = public, pg_temp cho TOÀN BỘ hàm SECURITY DEFINER
--    và toàn bộ hàm Trigger trong schema public (bao gồm 4 trigger bắt buộc)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    fn_rec RECORD;
    has_pg_temp BOOLEAN;
BEGIN
    FOR fn_rec IN
        SELECT p.oid,
               p.proname,
               pg_get_function_identity_arguments(p.oid) AS identity_args,
               p.proconfig
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND (
               p.prosecdef = TRUE
               OR p.prorettype = 'pg_catalog.trigger'::regtype
               OR p.proname IN (
                   'audit_no_mutation',
                   'order_refunds_no_mutation',
                   'fn_guard_hoadon_fsm',
                   'fn_sync_zalo_zns_outbox_columns'
               )
           )
    LOOP
        has_pg_temp := FALSE;
        IF fn_rec.proconfig IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1
                  FROM unnest(fn_rec.proconfig) AS cfg
                 WHERE cfg ILIKE 'search_path=%'
                   AND cfg ILIKE '%pg_temp%'
            )
            INTO has_pg_temp;
        END IF;

        IF NOT has_pg_temp THEN
            EXECUTE format(
                'ALTER FUNCTION public.%I(%s) SET search_path = public, pg_temp',
                fn_rec.proname,
                fn_rec.identity_args
            );
        END IF;
    END LOOP;
END $$;

COMMIT;
