-- =============================================================================
-- MIGRATION 046: BỔ SUNG BRANCHCOUNT CHO TENANT_BILLING_ORDERS (FS-021)
-- VÀ KẾ TOÁN CHIẾT KHẤU SÀN AGGREGATOR TRÊN HOADON (FS-026)
-- Idempotent 100%.
-- =============================================================================

BEGIN;

ALTER TABLE IF EXISTS public.tenant_billing_orders
    ADD COLUMN IF NOT EXISTS branchcount INT;

ALTER TABLE IF EXISTS public.hoadon
    ADD COLUMN IF NOT EXISTS phi_chiet_khau_san     NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS doanh_thu_thuc_nhan_san NUMERIC(15, 2),
    ADD COLUMN IF NOT EXISTS nguon_don_san           VARCHAR(32);

COMMIT;
