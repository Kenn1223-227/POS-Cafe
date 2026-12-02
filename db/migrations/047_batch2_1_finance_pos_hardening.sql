-- =============================================================================
-- MIGRATION 047 (BATCH 2.1 — FS-022, FS-032):
--   1. Zalo ZNS Birthday Race Guard: gift_month + partial UNIQUE index chống
--      tặng trùng quà sinh nhật (FS-022 / A4-005).
--   2. KhachHang_GiaoDichVi: bổ sung macathungan, phuongthuctt, nguoiduyet (FS-022).
--   3. House Accounts B2B: CHECK (current_balance >= 0) chống dư nợ âm làm
--      phình hạn mức & liên kết sổ cái trả nợ với CaThuNgan / PhieuThuChiLatVat (FS-032 / A3-015).
-- Idempotent 100% — an toàn chạy lặp lại nhiều lần.
-- =============================================================================

BEGIN;

-- 1. Khóa chống nhận trùng quà sinh nhật trong cùng tháng trên Zalo_ZNS_Outbox
ALTER TABLE IF EXISTS public.zalo_zns_outbox
    ADD COLUMN IF NOT EXISTS gift_month VARCHAR(7);

DO $$
BEGIN
    IF to_regclass('public.zalo_zns_outbox') IS NOT NULL THEN
        -- Backfill an toàn cho bản ghi BIRTHDAY cũ nếu chưa có gift_month (giữ dòng sớm nhất nếu đã trùng)
        WITH ranked AS (
            SELECT id,
                   to_char(thoigiantao AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS ym,
                   ROW_NUMBER() OVER (
                       PARTITION BY tenantid, makh, to_char(thoigiantao AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM')
                       ORDER BY thoigiantao ASC, id ASC
                   ) AS rn
              FROM public.zalo_zns_outbox
             WHERE loaitin = 'BIRTHDAY'
               AND makh IS NOT NULL
               AND gift_month IS NULL
        )
        UPDATE public.zalo_zns_outbox z
           SET gift_month = ranked.ym
          FROM ranked
         WHERE z.id = ranked.id
           AND ranked.rn = 1
           AND NOT EXISTS (
               SELECT 1
                 FROM public.zalo_zns_outbox z2
                WHERE z2.tenantid = z.tenantid
                  AND z2.makh = z.makh
                  AND z2.loaitin = 'BIRTHDAY'
                  AND z2.gift_month = ranked.ym
           );

        CREATE UNIQUE INDEX IF NOT EXISTS uq_zns_birthday_tenant_makh_month
            ON public.zalo_zns_outbox (tenantid, makh, gift_month)
            WHERE loaitin = 'BIRTHDAY' AND makh IS NOT NULL AND gift_month IS NOT NULL;
    END IF;
END $$;

-- 2. Mở rộng cột truy vết ca thu ngân & người duyệt trên KhachHang_GiaoDichVi
ALTER TABLE IF EXISTS public.khachhang_giaodichvi
    ADD COLUMN IF NOT EXISTS macathungan  TEXT,
    ADD COLUMN IF NOT EXISTS phuongthuctt VARCHAR(32),
    ADD COLUMN IF NOT EXISTS nguoiduyet   VARCHAR(64);

-- 3. Công nợ B2B (house_accounts): chặn dư nợ âm ở tầng DB & liên kết sổ quỹ ca
DO $$
BEGIN
    IF to_regclass('public.house_accounts') IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
              FROM pg_constraint
             WHERE conname = 'chk_house_accounts_non_negative_balance'
               AND conrelid = 'public.house_accounts'::regclass
        ) THEN
            -- Bảo vệ nâng cấp an toàn nếu dữ liệu cũ có giá trị âm ngoài ý muốn
            UPDATE public.house_accounts
               SET current_balance = 0
             WHERE current_balance < 0;

            ALTER TABLE public.house_accounts
                ADD CONSTRAINT chk_house_accounts_non_negative_balance
                CHECK (current_balance >= 0);
        END IF;
    END IF;
END $$;

ALTER TABLE IF EXISTS public.house_account_ledger
    ADD COLUMN IF NOT EXISTS payment_method VARCHAR(32),
    ADD COLUMN IF NOT EXISTS ma_ca_thu_ngan BIGINT,
    ADD COLUMN IF NOT EXISTS ma_phieu_tc    BIGINT;

COMMIT;
