-- =============================================================================
-- MIGRATION 044: ĐỒNG BỘ CỘT CLEAN-DB (FS-013), DUAL-FSM GUARD (FS-054) & CHỐNG ON DELETE CASCADE
-- Mục đích:
--   1. Bổ sung các cột bị thiếu giữa schema_base.sql + 001..043 và mã nguồn JS:
--      - CaThuNgan: TongThuHoaDon, TongThuLatVat, TongChiLatVat, ChenhLech
--      - SanPham:   GiaGoc
--      - Topping:   MaNL, KhoiLuongTieuHao
--   2. Áp dụng lại fn_guard_hoadon_fsm & trg_guard_hoadon_fsm (BEFORE INSERT OR UPDATE)
--      kiểm soát cả INSERT và trạng thái AWAITING_PAYMENT.
--   3. Chuyển các khóa ngoại ON DELETE CASCADE nguy hiểm trên dữ liệu tài chính,
--      tồn kho và nhân sự sang ON DELETE RESTRICT / ON DELETE SET NULL.
-- Idempotent 100% — an toàn chạy lặp lại nhiều lần.
-- =============================================================================

BEGIN;

-- 1. Bổ sung cột thiếu trên public.CaThuNgan
ALTER TABLE IF EXISTS public.cathungan
    ADD COLUMN IF NOT EXISTS tongthuhoadon NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tongthulatvat NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS tongchilatvat NUMERIC(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS chenhlech     NUMERIC(15, 2) NOT NULL DEFAULT 0;

-- 2. Bổ sung cột thiếu trên public.SanPham
ALTER TABLE IF EXISTS public.sanpham
    ADD COLUMN IF NOT EXISTS giagoc NUMERIC(15, 2) NOT NULL DEFAULT 0;

-- 3. Bổ sung cột thiếu trên public.Topping
ALTER TABLE IF EXISTS public.topping
    ADD COLUMN IF NOT EXISTS manl              VARCHAR(64),
    ADD COLUMN IF NOT EXISTS khoiluongtieuhao  NUMERIC(15, 3) NOT NULL DEFAULT 0;

-- 4. Đồng bộ lại Dual-FSM Trigger (BEFORE INSERT OR UPDATE) cho DB đã chạy 027 trước đó
CREATE OR REPLACE FUNCTION public.fn_guard_hoadon_fsm()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_old_lc VARCHAR(32);
    v_new_lc VARCHAR(32);
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.lifecycle_status IS NULL THEN
            NEW.lifecycle_status := CASE
                WHEN NEW.trangthaitt = -1 THEN 'PARKED'
                WHEN NEW.trangthaitt = 1  THEN 'PAID'
                WHEN NEW.trangthaitt = 2  THEN 'REFUNDED'
                WHEN NEW.trangthaitt = 3  THEN 'MERGED'
                ELSE 'OPEN'
            END;
        END IF;

        IF NEW.lifecycle_status IN ('VOIDED', 'MERGED', 'REFUNDED', 'CLOSED') THEN
            RAISE EXCEPTION 'FSM_VIOLATION: Không thể tạo mới hóa đơn ở trạng thái %', NEW.lifecycle_status
                USING ERRCODE = '22023';
        END IF;

        RETURN NEW;
    END IF;

    v_old_lc := COALESCE(OLD.lifecycle_status, 'OPEN');
    v_new_lc := COALESCE(NEW.lifecycle_status, v_old_lc);

    IF NEW.lifecycle_status IS NOT DISTINCT FROM OLD.lifecycle_status
       AND NEW.trangthaitt IS DISTINCT FROM OLD.trangthaitt THEN
        v_new_lc := CASE
            WHEN NEW.trangthaitt = -1 THEN 'PARKED'
            WHEN NEW.trangthaitt = 1  THEN 'PAID'
            WHEN NEW.trangthaitt = 2  THEN 'REFUNDED'
            WHEN NEW.trangthaitt = 3  THEN 'MERGED'
            WHEN NEW.trangthaitt = 0 AND COALESCE(NULLIF(to_jsonb(NEW)->>'dathanhtoan', '')::numeric, (SELECT COALESCE(SUM(op.sotien), 0) FROM public.order_payments op WHERE op.mahoadon = NEW.mahoadon AND op.trangthai = 'PAID'), 0) > 0 THEN 'PARTIALLY_PAID'
            ELSE 'OPEN'
        END;
        NEW.lifecycle_status := v_new_lc;
    END IF;

    IF v_old_lc = v_new_lc THEN
        RETURN NEW;
    END IF;

    IF v_old_lc = 'AWAITING_PAYMENT' AND v_new_lc NOT IN ('OPEN', 'PARTIALLY_PAID', 'PAID', 'VOIDED') THEN
        RAISE EXCEPTION 'FSM_VIOLATION: Hóa đơn AWAITING_PAYMENT không thể chuyển sang %', v_new_lc
            USING ERRCODE = '22023';
    END IF;

    IF v_old_lc IN ('VOIDED', 'MERGED') THEN
        RAISE EXCEPTION 'FSM_VIOLATION: Không thể chuyển trạng thái hóa đơn từ % sang %', v_old_lc, v_new_lc
            USING ERRCODE = '22023';
    END IF;

    IF v_old_lc = 'PAID' AND v_new_lc NOT IN ('CLOSED', 'REFUNDED') THEN
        RAISE EXCEPTION 'FSM_VIOLATION: Hóa đơn PAID không thể quay ngược sang %', v_new_lc
            USING ERRCODE = '22023';
    END IF;

    IF v_old_lc = 'CLOSED' AND v_new_lc NOT IN ('REFUNDED') THEN
        RAISE EXCEPTION 'FSM_VIOLATION: Hóa đơn CLOSED không thể quay ngược sang %', v_new_lc
            USING ERRCODE = '22023';
    END IF;

    IF v_old_lc = 'REFUNDED' THEN
        RAISE EXCEPTION 'FSM_VIOLATION: Hóa đơn REFUNDED không thể chuyển sang %', v_new_lc
            USING ERRCODE = '22023';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_hoadon_fsm ON public.hoadon;
CREATE TRIGGER trg_guard_hoadon_fsm
    BEFORE INSERT OR UPDATE OF lifecycle_status, trangthaitt ON public.hoadon
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_guard_hoadon_fsm();

-- 5. Chuyển các khóa ngoại ON DELETE CASCADE nguy hiểm sang RESTRICT / SET NULL
DO $$
DECLARE
    rec RECORD;
    v_targets TEXT[][] := ARRAY[
        ARRAY['public.chitiethoadon',          'public.hoadon',               'mahoadon',      'mahoadon',  'RESTRICT'],
        ARRAY['public.chitietgiaodichkho',     'public.phieugiaodichkho',     'magiaodich',    'magiaodich','RESTRICT'],
        ARRAY['public.chamcong',               'public.phanca',               'maphanca',      'maphanca',  'SET NULL'],
        ARRAY['public.tonkhochinhanh',         'public.chinhanh',             'branchid',      'branchid',  'RESTRICT'],
        ARRAY['public.socaikho',               'public.chinhanh',             'branchid',      'branchid',  'RESTRICT'],
        ARRAY['public.supplier_ap_payments',   'public.supplier_ap_invoices', 'ap_invoice_id', 'id',        'RESTRICT'],
        ARRAY['public.tip_pool_distributions', 'public.tip_pool_entries',     'tip_pool_id',   'id',        'RESTRICT']
    ];
    i INT;
    v_tbl REGCLASS;
    v_ref REGCLASS;
BEGIN
    FOR i IN 1 .. array_length(v_targets, 1) LOOP
        v_tbl := to_regclass(v_targets[i][1]);
        v_ref := to_regclass(v_targets[i][2]);
        IF v_tbl IS NOT NULL AND v_ref IS NOT NULL THEN
            FOR rec IN
                SELECT c.conname
                  FROM pg_constraint c
                 WHERE c.conrelid = v_tbl
                   AND c.confrelid = v_ref
                   AND c.contype = 'f'
                   AND c.confdeltype = 'c'
            LOOP
                EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', v_targets[i][1], rec.conname);
                EXECUTE format(
                    'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s(%I) ON DELETE %s',
                    v_targets[i][1],
                    rec.conname,
                    v_targets[i][3],
                    v_targets[i][2],
                    v_targets[i][4],
                    v_targets[i][5]
                );
            END LOOP;
        END IF;
    END LOOP;
END $$;

COMMIT;
