-- =============================================================================
-- MIGRATION 048 (BATCH 2.2 — INVENTORY, TRANSFERS, BLIND STOCKTAKE, WAC REPLAY):
--   - FS-024 (A4-007): Chặn over-receipt trên chitietdieuchuyenkho (0 <= thực nhận <= xuất)
--     và chuẩn hóa trạng thái phieudieuchuyenkho.
--   - FS-027 (A3-002): Theo dõi variance_value & stocktake_session_id trên
--     phieugiaodichkho, chặn nộp trùng phiên & tăng tốc lũy kế biến động theo ca/ngày.
--   - FS-028 (A3-003): Index đối soát delta kỳ khóa sổ trên cogs_adjustment_journal
--     nhằm triệt tiêu ghi trùng / nhân đôi bút toán khi đảo phiếu & replay WAC.
-- Idempotent 100%, giữ nguyên FORCE RLS và quyền tối thiểu của app_runtime.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. FS-024: Ràng buộc thực nhận điều chuyển kho <= số lượng xuất
-- ---------------------------------------------------------------------------
ALTER TABLE public.chitietdieuchuyenkho
    ADD COLUMN IF NOT EXISTS soluongthucnhan NUMERIC(15, 3);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'public.chitietdieuchuyenkho'::regclass
           AND conname = 'chk_ctdieuchuyen_thucnhan_bounds'
    ) THEN
        ALTER TABLE public.chitietdieuchuyenkho
            ADD CONSTRAINT chk_ctdieuchuyen_thucnhan_bounds
            CHECK (soluongthucnhan IS NULL OR (soluongthucnhan >= 0 AND soluongthucnhan <= soluong))
            NOT VALID;
        ALTER TABLE public.chitietdieuchuyenkho
            VALIDATE CONSTRAINT chk_ctdieuchuyen_thucnhan_bounds;
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'public.phieudieuchuyenkho'::regclass
           AND conname = 'chk_phieudieuchuyen_trangthai'
    ) THEN
        ALTER TABLE public.phieudieuchuyenkho
            ADD CONSTRAINT chk_phieudieuchuyen_trangthai
            CHECK (trangthai IN ('PENDING', 'IN_TRANSIT', 'COMPLETED', 'CANCELLED'))
            NOT VALID;
        ALTER TABLE public.phieudieuchuyenkho
            VALIDATE CONSTRAINT chk_phieudieuchuyen_trangthai;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. FS-027: Lũy kế biến động Kiểm kho mù & Chống tái sử dụng sessionId
-- ---------------------------------------------------------------------------
ALTER TABLE public.phieugiaodichkho
    ADD COLUMN IF NOT EXISTS variance_value NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS stocktake_session_id VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_phieugdkho_blind_window
    ON public.phieugiaodichkho (tenantid, branchid, loaigd, ngaychungtu, macathungan);

CREATE UNIQUE INDEX IF NOT EXISTS ux_phieugdkho_stocktake_session
    ON public.phieugiaodichkho (tenantid, stocktake_session_id)
    WHERE stocktake_session_id IS NOT NULL
      AND COALESCE(trangthaiduyet, 'POSTED') <> 'REJECTED';

-- ---------------------------------------------------------------------------
-- 3. FS-028: Index đối soát bút toán điều chỉnh COGS kỳ khóa sổ (chống nhân đôi)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_cogs_adj_replay_lookup
    ON public.cogs_adjustment_journal (tenant_id, branch_id, business_date, ma_nl, source_type);

COMMIT;
