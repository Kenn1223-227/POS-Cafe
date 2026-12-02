-- =============================================================================
-- MIGRATION 050 (BATCH 2.4 — PUBLIC QR HARDENING, IDEMPOTENCY & VIETQR PREPAY):
--   - FS-023 (A4-006):
--     + Bổ sung IdempotencyKey, PayloadHash, thông tin VietQR trả trước cho public.donqrchoduyet
--     + Index duy nhất ux_donqr_tenant_idempotency chống race condition gửi trùng đơn QR
--     + Mở rộng fn_resolve_qr_table trả trạng thái Tenant & gói cước/FeatureFlags
--     + Thêm RPC SECURITY DEFINER fn_process_qr_prepay_webhook đối soát webhook QRORDER
--       dưới FORCE RLS + NOBYPASSRLS mà không cấp DML Tenants cho app_runtime
-- Idempotent 100%, giữ nguyên NOBYPASSRLS.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Mở rộng public.donqrchoduyet phục vụ Idempotency & đối soát VietQR prepay
-- ---------------------------------------------------------------------------
ALTER TABLE public.donqrchoduyet
    ADD COLUMN IF NOT EXISTS idempotencykey         VARCHAR(128),
    ADD COLUMN IF NOT EXISTS payloadhash            VARCHAR(64),
    ADD COLUMN IF NOT EXISTS magiaodichvietqr       VARCHAR(128),
    ADD COLUMN IF NOT EXISTS sotiendathanhtoantruoc NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS thoigianthanhtoantruoc TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS ux_donqr_tenant_idempotency
    ON public.donqrchoduyet (tenantid, idempotencykey)
    WHERE idempotencykey IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Mở rộng fn_resolve_qr_table trả kèm trạng thái Tenant & gói/FeatureFlags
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
    v_tenant RECORD;
    v_ban    RECORD;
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
        SELECT v_tenant.tenantid, v_tenant.tenquan, v_tenant.slug, v_tenant.thongtinnganhang,
               v_tenant.tenanttrangthai, v_tenant.goicuoc, v_tenant.featureflags,
               v_tenant.subscriptionendsat, v_tenant.trialendsat,
               NULL::VARCHAR(50), NULL::VARCHAR(100), NULL::VARCHAR(100), NULL::INT, NULL::VARCHAR(64),
               NULL::VARCHAR(64), TRUE, FALSE, FALSE;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT v_tenant.tenantid, v_tenant.tenquan, v_tenant.slug, v_tenant.thongtinnganhang,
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
-- 3. RPC SECURITY DEFINER đối soát webhook VietQR cho đơn QRORDER (Prepay)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.fn_process_qr_prepay_webhook(TEXT, NUMERIC, TEXT, TEXT, TEXT);

CREATE FUNCTION public.fn_process_qr_prepay_webhook(
    p_madonqr             TEXT,
    p_amount              NUMERIC,
    p_expected_tenant_id  TEXT DEFAULT NULL,
    p_incoming_bank_acc   TEXT DEFAULT NULL,
    p_ext_tx_id           TEXT DEFAULT NULL
)
RETURNS TABLE (
    found                   BOOLEAN,
    matched                 BOOLEAN,
    upgraded                BOOLEAN,
    already_paid            BOOLEAN,
    insufficient            BOOLEAN,
    account_mismatch        BOOLEAN,
    tenant_mismatch         BOOLEAN,
    rejected                BOOLEAN,
    tenant_id               VARCHAR(64),
    branch_id               VARCHAR(64),
    ma_don_qr               VARCHAR(64),
    ma_ban                  VARCHAR(50),
    ten_ban                 VARCHAR(100),
    trang_thai              VARCHAR(32),
    tong_tien_tam_tinh      NUMERIC(15, 2),
    da_thanh_toan_truoc     BOOLEAN,
    so_tien_da_thanh_toan   NUMERIC(15, 2)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_dq               public.donqrchoduyet%ROWTYPE;
    v_bank_json        JSONB;
    v_expected_acc     TEXT;
    v_incoming_acc     TEXT;
    v_next_status      VARCHAR(32);
BEGIN
    IF p_madonqr IS NULL OR BTRIM(p_madonqr) = '' THEN
        RETURN QUERY SELECT FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE,
                            NULL::VARCHAR(64), NULL::VARCHAR(64), NULL::VARCHAR(64),
                            NULL::VARCHAR(50), NULL::VARCHAR(100), NULL::VARCHAR(32),
                            0::NUMERIC(15,2), FALSE, 0::NUMERIC(15,2);
        RETURN;
    END IF;

    SELECT *
      INTO v_dq
      FROM public.donqrchoduyet dq
     WHERE UPPER(dq.madonqr) = UPPER(BTRIM(p_madonqr))
     LIMIT 1
     FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, FALSE,
                            NULL::VARCHAR(64), NULL::VARCHAR(64), NULL::VARCHAR(64),
                            NULL::VARCHAR(50), NULL::VARCHAR(100), NULL::VARCHAR(32),
                            0::NUMERIC(15,2), FALSE, 0::NUMERIC(15,2);
        RETURN;
    END IF;

    IF p_expected_tenant_id IS NOT NULL AND BTRIM(p_expected_tenant_id) <> ''
       AND v_dq.tenantid <> BTRIM(p_expected_tenant_id) THEN
        RETURN QUERY SELECT TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, TRUE, FALSE,
                            v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                            v_dq.maban, v_dq.tenban, v_dq.trangthai,
                            v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
        RETURN;
    END IF;

    SELECT COALESCE(t.thongtinnganhang, '{}'::jsonb)
      INTO v_bank_json
      FROM public.tenants t
     WHERE t.tenantid = v_dq.tenantid
     LIMIT 1;

    v_expected_acc := regexp_replace(
        COALESCE(v_bank_json->>'soTaiKhoan', v_bank_json->>'accountNo', ''),
        '[^0-9A-Za-z]', '', 'g'
    );
    v_incoming_acc := regexp_replace(COALESCE(p_incoming_bank_acc, ''), '[^0-9A-Za-z]', '', 'g');

    IF v_expected_acc <> '' AND v_incoming_acc <> '' AND v_expected_acc <> v_incoming_acc THEN
        RETURN QUERY SELECT TRUE, FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, FALSE,
                            v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                            v_dq.maban, v_dq.tenban, v_dq.trangthai,
                            v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
        RETURN;
    END IF;

    IF v_dq.trangthai = 'REJECTED' THEN
        RETURN QUERY SELECT TRUE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE, TRUE,
                            v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                            v_dq.maban, v_dq.tenban, v_dq.trangthai,
                            v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
        RETURN;
    END IF;

    IF v_dq.dathanhtoantruoc = TRUE THEN
        RETURN QUERY SELECT TRUE, TRUE, FALSE, TRUE, FALSE, FALSE, FALSE, FALSE,
                            v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                            v_dq.maban, v_dq.tenban, v_dq.trangthai,
                            v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
        RETURN;
    END IF;

    IF COALESCE(p_amount, 0) < COALESCE(v_dq.tongtientamtinh, 0) THEN
        RETURN QUERY SELECT TRUE, TRUE, FALSE, FALSE, TRUE, FALSE, FALSE, FALSE,
                            v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                            v_dq.maban, v_dq.tenban, v_dq.trangthai,
                            v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
        RETURN;
    END IF;

    v_next_status := CASE
        WHEN v_dq.trangthai = 'AWAITING_PAYMENT' THEN 'PENDING_APPROVAL'
        ELSE v_dq.trangthai
    END;

    UPDATE public.donqrchoduyet
       SET dathanhtoantruoc = TRUE,
           sotiendathanhtoantruoc = COALESCE(p_amount, v_dq.tongtientamtinh),
           magiaodichvietqr = COALESCE(NULLIF(BTRIM(p_ext_tx_id), ''), magiaodichvietqr),
           thoigianthanhtoantruoc = COALESCE(thoigianthanhtoantruoc, now()),
           trangthai = v_next_status
     WHERE madonqr = v_dq.madonqr
       AND tenantid = v_dq.tenantid
     RETURNING * INTO v_dq;

    RETURN QUERY SELECT TRUE, TRUE, TRUE, FALSE, FALSE, FALSE, FALSE, FALSE,
                        v_dq.tenantid, v_dq.branchid, v_dq.madonqr,
                        v_dq.maban, v_dq.tenban, v_dq.trangthai,
                        v_dq.tongtientamtinh, v_dq.dathanhtoantruoc, v_dq.sotiendathanhtoantruoc;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_process_qr_prepay_webhook(TEXT, NUMERIC, TEXT, TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.fn_process_qr_prepay_webhook(TEXT, NUMERIC, TEXT, TEXT, TEXT) TO %I', current_user);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
        GRANT EXECUTE ON FUNCTION public.fn_process_qr_prepay_webhook(TEXT, NUMERIC, TEXT, TEXT, TEXT) TO app_runtime;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.fn_process_qr_prepay_webhook(TEXT, NUMERIC, TEXT, TEXT, TEXT) TO service_role;
    END IF;
END $$;

COMMIT;
