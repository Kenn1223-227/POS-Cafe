-- =============================================================================
-- Migration 056: Batch 4.1 — Backend P2 & P3 Hardening
-- Các mã lỗi: FS-109 (SoLanInTamTinh), FS-116 (aggregator_settlements unique),
--   FS-117 (supplier_ap_payments idempotency_key)
-- =============================================================================

-- 1. FS-109 (A2-020): Tách bộ đếm in tạm tính (Pre-bill) khỏi SoLanIn hóa đơn thanh toán
ALTER TABLE public.HoaDon
    ADD COLUMN IF NOT EXISTS SoLanInTamTinh INT NOT NULL DEFAULT 0;

-- 2. FS-116 (A3-016): Chống tạo trùng kỳ đối soát sàn (aggregator_settlements)
CREATE UNIQUE INDEX IF NOT EXISTS uq_aggregator_settlements_period
    ON public.aggregator_settlements (tenant_id, COALESCE(branch_id, ''), platform, period_from, period_to);

-- 3. FS-117 (A3-017): Hỗ trợ Idempotency-Key cho thanh toán công nợ NCC (supplier_ap_payments)
ALTER TABLE public.supplier_ap_payments
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_ap_payments_idempotency
    ON public.supplier_ap_payments (tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
