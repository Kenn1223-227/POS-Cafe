const crypto = require('crypto');

const DEFAULT_TAX_CATEGORIES = {
    VAT_8_FB: { code: 'VAT_8_FB', name: 'Thuế GTGT 8% (F&B)', vatRate: 8, isKct: false, isDefault: true },
    VAT_10_STD: { code: 'VAT_10_STD', name: 'Thuế GTGT 10% (Bia/Rượu/Tiêu chuẩn)', vatRate: 10, isKct: false, isDefault: false },
    VAT_5: { code: 'VAT_5', name: 'Thuế GTGT 5%', vatRate: 5, isKct: false, isDefault: false },
    VAT_0: { code: 'VAT_0', name: 'Thuế GTGT 0%', vatRate: 0, isKct: false, isDefault: false },
    KCT: { code: 'KCT', name: 'Không chịu thuế (KCT)', vatRate: 0, isKct: true, isDefault: false },
};

function roundVnd(val) {
    return Math.round(Number(val || 0));
}

function generateEInvoiceLookupCode() {
    return `EINV${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

function getEInvoiceEncryptionKey() {
    const rawKey = String(process.env.DATA_ENCRYPTION_KEY || process.env.JWT_SECRET || 'cafe_pos_default_enc_key');
    return crypto.createHash('sha256').update(rawKey, 'utf8').digest();
}

function encryptEInvoiceSecret(plainText) {
    const text = String(plainText || '').trim();
    if (!text) return null;
    const key = getEInvoiceEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptEInvoiceSecret(cipherText) {
    const raw = String(cipherText || '').trim();
    if (!raw) return '';
    if (!raw.startsWith('enc:v1:')) return raw;
    try {
        const [, , ivHex, tagHex, dataHex] = raw.split(':');
        if (!ivHex || !tagHex || !dataHex) return '';
        const key = getEInvoiceEncryptionKey();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return '';
    }
}

function maskSecretHint(plainSecret) {
    const s = String(plainSecret || '');
    if (!s) return null;
    if (s.length <= 4) return '••••';
    return `••••${s.slice(-4)}`;
}

async function loadTenantEInvoiceConfig(client, tenantId) {
    const tId = String(tenantId || '').trim();
    if (!tId) {
        throw Object.assign(new Error('Thiếu TenantId hợp lệ để tải cấu hình HĐĐT!'), {
            statusCode: 401,
            code: 'MISSING_TENANT_CONTEXT',
        });
    }

    const cfgRes = await client.query(
        `SELECT tenant_id, provider, tax_code, invoice_series, template_code,
                api_base_url, app_id, username, encrypted_password, encrypted_token, is_active, updated_at
           FROM public.tenant_einvoice_configs
          WHERE tenant_id = $1::varchar
            AND is_active = TRUE
          LIMIT 1`,
        [tId]
    );

    if (cfgRes.rows.length > 0) {
        const r = cfgRes.rows[0];
        return {
            tenantId: r.tenant_id,
            provider: String(r.provider || 'MOCK').toUpperCase(),
            taxCode: r.tax_code || '',
            invoiceSeries: r.invoice_series || '',
            templateCode: r.template_code || '',
            baseUrl: r.api_base_url || '',
            appId: r.app_id || '',
            username: r.username || '',
            password: decryptEInvoiceSecret(r.encrypted_password),
            token: decryptEInvoiceSecret(r.encrypted_token),
            configuredInDb: true,
            updatedAt: r.updated_at,
        };
    }

    const tRes = await client.query(
        `SELECT public.fn_get_tenant_einvoice_provider($1::varchar) AS fallback_provider`,
        [tId]
    );
    const tenantDefaultProvider = String(tRes.rows[0]?.fallback_provider || '').toUpperCase();
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const fallbackProvider =
        tenantDefaultProvider || (!isProd ? String(process.env.EINVOICE_PROVIDER || 'MOCK').toUpperCase() : 'MOCK');

    return {
        tenantId: tId,
        provider: fallbackProvider,
        taxCode: '',
        invoiceSeries: '',
        templateCode: '',
        baseUrl: '',
        appId: '',
        username: '',
        password: '',
        token: '',
        configuredInDb: false,
        updatedAt: null,
    };
}

async function upsertTenantEInvoiceConfig(
    client,
    {
        tenantId,
        provider,
        taxCode = '',
        invoiceSeries = '',
        templateCode = '',
        apiBaseUrl = '',
        appId = '',
        username = '',
        password = undefined,
        token = undefined,
        isActive = true,
        updatedBy = 'SYSTEM',
    }
) {
    const tId = String(tenantId || '').trim();
    if (!tId) {
        throw Object.assign(new Error('Thiếu TenantId hợp lệ!'), { statusCode: 401, code: 'MISSING_TENANT_CONTEXT' });
    }
    const cleanProvider = String(provider || 'MOCK').trim().toUpperCase();
    if (!['MISA', 'VIETTEL', 'VNPT', 'BKAV', 'FPT', 'MOCK'].includes(cleanProvider)) {
        throw Object.assign(new Error(`Nhà cung cấp HĐĐT "${cleanProvider}" không hợp lệ!`), {
            statusCode: 400,
            code: 'INVALID_EINVOICE_PROVIDER',
        });
    }
    const cleanTaxCode = String(taxCode || '').trim();
    if (cleanProvider !== 'MOCK' && !cleanTaxCode) {
        throw Object.assign(new Error('Bắt buộc nhập Mã số thuế (taxCode) cho cấu hình HĐĐT của quán!'), {
            statusCode: 400,
            code: 'TAX_CODE_REQUIRED',
        });
    }

    const encPassword = password !== undefined && String(password).trim() !== '' ? encryptEInvoiceSecret(password) : null;
    const encToken = token !== undefined && String(token).trim() !== '' ? encryptEInvoiceSecret(token) : null;

    const r = await client.query(
        `INSERT INTO public.tenant_einvoice_configs (
             tenant_id, provider, tax_code, invoice_series, template_code,
             api_base_url, app_id, username, encrypted_password, encrypted_token,
             is_active, updated_by, updated_at
         )
         VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''),
                 NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''), $9, $10,
                 $11, $12, now())
         ON CONFLICT (tenant_id) DO UPDATE
             SET provider = EXCLUDED.provider,
                 tax_code = COALESCE(EXCLUDED.tax_code, public.tenant_einvoice_configs.tax_code),
                 invoice_series = COALESCE(EXCLUDED.invoice_series, public.tenant_einvoice_configs.invoice_series),
                 template_code = COALESCE(EXCLUDED.template_code, public.tenant_einvoice_configs.template_code),
                 api_base_url = COALESCE(EXCLUDED.api_base_url, public.tenant_einvoice_configs.api_base_url),
                 app_id = COALESCE(EXCLUDED.app_id, public.tenant_einvoice_configs.app_id),
                 username = COALESCE(EXCLUDED.username, public.tenant_einvoice_configs.username),
                 encrypted_password = COALESCE(EXCLUDED.encrypted_password, public.tenant_einvoice_configs.encrypted_password),
                 encrypted_token = COALESCE(EXCLUDED.encrypted_token, public.tenant_einvoice_configs.encrypted_token),
                 is_active = EXCLUDED.is_active,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = now()
         RETURNING tenant_id, provider, tax_code, invoice_series, template_code, api_base_url, app_id, username,
                   encrypted_password, encrypted_token, is_active, updated_by, updated_at`,
        [
            tId,
            cleanProvider,
            cleanTaxCode,
            String(invoiceSeries || '').trim(),
            String(templateCode || '').trim(),
            String(apiBaseUrl || '').trim(),
            String(appId || '').trim(),
            String(username || '').trim(),
            encPassword,
            encToken,
            Boolean(isActive),
            String(updatedBy || 'SYSTEM').slice(0, 64),
        ]
    );
    const saved = r.rows[0];
    return {
        tenantId: saved.tenant_id,
        provider: saved.provider,
        taxCode: saved.tax_code,
        invoiceSeries: saved.invoice_series,
        templateCode: saved.template_code,
        apiBaseUrl: saved.api_base_url,
        appId: saved.app_id,
        username: saved.username,
        hasPassword: Boolean(saved.encrypted_password),
        hasToken: Boolean(saved.encrypted_token),
        tokenHint: maskSecretHint(decryptEInvoiceSecret(saved.encrypted_token)),
        isActive: saved.is_active,
        updatedAt: saved.updated_at,
    };
}

/**
 * Nghị định 13/2023/NĐ-CP: Che số điện thoại khách hàng đối với nhân viên không phải Quản lý (vaiTro !== 1).
 * Giữ 4 ký tự đầu và 3 ký tự cuối: 0905123892 -> 0905***892.
 */
function maskPhoneForRole(sdt, vaiTro) {
    if (sdt === null || sdt === undefined) return '';
    const raw = String(sdt).trim();
    if (!raw) return '';
    if (Number(vaiTro) === 1) return raw;
    if (raw.length < 7) {
        if (raw.length <= 2) return '***';
        return `${raw.slice(0, 1)}***${raw.slice(-1)}`;
    }
    return `${raw.slice(0, 4)}***${raw.slice(-3)}`;
}

/**
 * Tính thuế GTGT đa mức Việt Nam (0%, 5%, 8%, 10%, KCT) chuẩn kế toán & HĐĐT Máy Tính Tiền:
 *  1. Phân bổ chiết khấu cấp hóa đơn (Voucher/Điểm) Pro-rata về từng dòng món (dòng cuối gánh dư làm tròn => lệch 0đ).
 *  2. Phí phục vụ (serviceChargePct) tính trên doanh thu sau giảm giá và cộng vào bucket serviceChargeVatRate (mặc định 8%).
 *  3. Hỗ trợ cả EXCLUDED (chưa gồm thuế) và INCLUDED (đã gồm thuế) với totalBeforeTax + totalTax === grandTotal (lệch 0đ).
 */
function calculateMixedRateVietnamTax({
    items = [],
    orderDiscountTotal = 0,
    serviceChargePct = 0,
    serviceChargeVatRate = 8,
    packagingFee = 0,
    packagingVatRate = 8,
    taxMode = 'EXCLUDED',
} = {}) {
    const rawMode = String(taxMode || 'EXCLUDED').trim().toUpperCase();
    const mode = rawMode === 'NONE' ? 'NONE' : rawMode === 'INCLUDED' ? 'INCLUDED' : 'EXCLUDED';
    const normalizedItems = (Array.isArray(items) ? items : []).map((it, idx) => {
        const qty = Math.max(0, Number(it?.qty ?? it?.soLuong ?? 1));
        const unitPrice = Math.max(0, Number(it?.unitPrice ?? it?.donGia ?? 0));
        const rawGross =
            it?.lineAmount !== undefined && it?.lineAmount !== null
                ? Number(it.lineAmount)
                : qty * unitPrice;
        const grossAmount = Math.max(0, roundVnd(rawGross));
        const code = String(it?.taxCategoryCode || it?.tax_category_code || 'VAT_8_FB').toUpperCase();
        const fallbackCat = DEFAULT_TAX_CATEGORIES[code] || DEFAULT_TAX_CATEGORIES.VAT_8_FB;
        const isKct = Boolean(it?.isKct ?? it?.is_kct ?? fallbackCat.isKct);
        const vatRate = isKct
            ? 0
            : Number(
                  it?.vatRate !== undefined && it?.vatRate !== null
                      ? it.vatRate
                      : fallbackCat.vatRate
              );
        return {
            ...it,
            _index: idx,
            taxCategoryCode: code,
            vatRate,
            isKct,
            grossAmount,
        };
    });

    const totalGross = normalizedItems.reduce((s, it) => s + it.grossAmount, 0);
    const appliedDiscount = Math.min(totalGross, Math.max(0, roundVnd(orderDiscountTotal)));

    // Bước 1: Phân bổ chiết khấu Pro-rata theo tỷ trọng grossAmount, dòng dương cuối cùng gánh phần dư làm tròn
    let allocatedSoFar = 0;
    const positiveIndices = normalizedItems
        .map((it, i) => (it.grossAmount > 0 ? i : -1))
        .filter((i) => i >= 0);
    const lastPositiveIdx = positiveIndices.length > 0 ? positiveIndices[positiveIndices.length - 1] : -1;

    const itemsAfterDiscount = normalizedItems.map((it, idx) => {
        let allocatedDiscount = 0;
        if (appliedDiscount > 0 && totalGross > 0 && it.grossAmount > 0) {
            if (idx === lastPositiveIdx) {
                allocatedDiscount = Math.min(it.grossAmount, Math.max(0, appliedDiscount - allocatedSoFar));
            } else {
                allocatedDiscount = Math.min(
                    it.grossAmount,
                    roundVnd((appliedDiscount * it.grossAmount) / totalGross)
                );
                allocatedSoFar += allocatedDiscount;
            }
        }
        const netAmount = Math.max(0, it.grossAmount - allocatedDiscount);
        return {
            ...it,
            allocatedDiscount,
            netAmount,
        };
    });

    const netAfterDiscount = itemsAfterDiscount.reduce((s, it) => s + it.netAmount, 0);

    // Bước 2: Phí phục vụ & Phí đóng gói
    const svcPct = Math.max(0, Number(serviceChargePct || 0));
    const svcVatRate = Number(serviceChargeVatRate ?? 8);
    const serviceChargeAmt = svcPct > 0 ? roundVnd((netAfterDiscount * svcPct) / 100) : 0;
    const pkgFee = Math.max(0, roundVnd(packagingFee || 0));
    const pkgVatRate = Number(packagingVatRate ?? 8);

    // Bước 3: Gom theo từng Tax Bucket (vatRate + isKct) và tính thuế cho từng dòng
    const bucketMap = new Map();
    const ensureBucket = (vatRate, isKct) => {
        const key = isKct ? 'KCT' : `VAT_${vatRate}`;
        if (!bucketMap.has(key)) {
            bucketMap.set(key, {
                vatRate: isKct ? 0 : Number(vatRate),
                isKct: Boolean(isKct),
                rawSum: 0,
            });
        }
        return bucketMap.get(key);
    };

    const detailedItems = itemsAfterDiscount.map((it) => {
        const b = ensureBucket(it.vatRate, it.isKct);
        b.rawSum += it.netAmount;

        let taxableBase = 0;
        let vatAmount = 0;
        if (mode === 'NONE' || it.isKct || it.vatRate === 0) {
            taxableBase = it.netAmount;
            vatAmount = 0;
        } else if (mode === 'INCLUDED') {
            taxableBase = roundVnd(it.netAmount / (1 + it.vatRate / 100));
            vatAmount = it.netAmount - taxableBase;
        } else {
            taxableBase = it.netAmount;
            vatAmount = roundVnd((it.netAmount * it.vatRate) / 100);
        }

        return {
            ...it,
            taxableBase,
            vatAmount,
        };
    });

    if (serviceChargeAmt > 0) {
        const svcBucket = ensureBucket(svcVatRate, false);
        svcBucket.rawSum += serviceChargeAmt;
    }
    if (pkgFee > 0) {
        const pkgBucket = ensureBucket(pkgVatRate, false);
        pkgBucket.rawSum += pkgFee;
    }

    const taxBreakdown = [...bucketMap.values()]
        .map((b) => {
            let taxableBase = 0;
            let vatAmount = 0;
            if (mode === 'NONE' || b.isKct || b.vatRate === 0) {
                taxableBase = b.rawSum;
                vatAmount = 0;
            } else if (mode === 'INCLUDED') {
                taxableBase = roundVnd(b.rawSum / (1 + b.vatRate / 100));
                vatAmount = b.rawSum - taxableBase;
            } else {
                taxableBase = b.rawSum;
                vatAmount = roundVnd((b.rawSum * b.vatRate) / 100);
            }
            return {
                vatRate: b.vatRate,
                isKct: b.isKct,
                taxableBase,
                vatAmount,
            };
        })
        .sort((a, b) => {
            if (a.isKct !== b.isKct) return a.isKct ? -1 : 1;
            return a.vatRate - b.vatRate;
        });

    const totalBeforeTax = taxBreakdown.reduce((s, b) => s + b.taxableBase, 0);
    const totalTax = taxBreakdown.reduce((s, b) => s + b.vatAmount, 0);
    const grandTotal = totalBeforeTax + totalTax;

    return {
        taxMode: mode,
        totalGross,
        orderDiscountTotal: appliedDiscount,
        netAfterDiscount,
        serviceChargePct: svcPct,
        serviceChargeVatRate: svcVatRate,
        serviceChargeAmt,
        packagingFee: pkgFee,
        packagingVatRate: pkgVatRate,
        totalBeforeTax,
        totalTax,
        grandTotal,
        taxBreakdown,
        items: detailedItems,
    };
}

async function loadTenantTaxCategoryMap(client, tenantId = 'DEFAULT') {
    const map = new Map();
    for (const [code, def] of Object.entries(DEFAULT_TAX_CATEGORIES)) {
        map.set(code, { ...def });
    }
    try {
        await client.query('SAVEPOINT sp_load_tax_cats');
        const res = await client.query(
            `SELECT code, name, vat_rate, is_kct, effective_from, effective_to, is_default
               FROM public.tax_categories
              WHERE tenant_id = $1
                AND effective_from <= CURRENT_DATE
                AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
              ORDER BY effective_from ASC`,
            [tenantId]
        );
        await client.query('RELEASE SAVEPOINT sp_load_tax_cats');
        for (const r of res.rows) {
            const code = String(r.code || '').toUpperCase();
            if (!code) continue;
            map.set(code, {
                code,
                name: r.name,
                vatRate: Number(r.vat_rate || 0),
                isKct: Boolean(r.is_kct),
                isDefault: Boolean(r.is_default),
            });
        }
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_load_tax_cats').catch(() => {});
    }
    return map;
}

/**
 * Đọc toàn bộ dòng món hợp lệ của hóa đơn, tính thuế đa mức và lưu snapshot vào
 * ChiTietHoaDon (tax_category_code, tax_rate_snapshot, taxable_base_amount, vat_amount_snapshot)
 * cùng HoaDon (tax_breakdown_json, einvoice_lookup_code).
 */
async function applyMixedRateTaxToOrder(
    client,
    {
        tenantId = 'DEFAULT',
        maHoaDon,
        orderDiscountTotal = null,
        serviceChargePct = null,
        serviceChargeVatRate = 8,
        packagingFee = null,
        packagingVatRate = 8,
        taxMode = null,
    }
) {
    const hdRes = await client.query(
        `SELECT MaHoaDon,
                COALESCE(TrangThaiTT, 0) AS TrangThaiTT,
                COALESCE(TienGiamKM, 0) AS TienGiamKM,
                COALESCE(TienGiamDiem, 0) AS TienGiamDiem,
                COALESCE(to_jsonb(HoaDon)->>'cachtinhthue', 'INCLUDED') AS CachTinhThue,
                COALESCE((to_jsonb(HoaDon)->>'phiphucvuphantram')::numeric, 0) AS PhiPhucVuPhanTram,
                COALESCE((to_jsonb(HoaDon)->>'phidonggoi')::numeric, 0) AS PhiDongGoi,
                COALESCE((to_jsonb(HoaDon)->>'buoc_lam_tron')::int, 0) AS BuocLamTron,
                COALESCE(TongTienThanhToan, ThanhTien, TongTien, 0) AS TongTienThanhToan,
                to_jsonb(HoaDon)->>'einvoice_lookup_code' AS einvoice_lookup_code
           FROM public.HoaDon
          WHERE MaHoaDon = $1 AND COALESCE(TenantId, 'DEFAULT') = $2`,
        [maHoaDon, tenantId]
    );
    if (hdRes.rows.length === 0) return null;
    const hd = hdRes.rows[0];

    const taxCatMap = await loadTenantTaxCategoryMap(client, tenantId);

    const monRes = await client.query(
        `SELECT c.MaCTHD, c.MaMon, c.SoLuong, c.DonGia,
                COALESCE(NULLIF(s.TenMon, ''), NULLIF(to_jsonb(c)->>'tenmonsnapshot', ''), c.MaMon) AS TenMon,
                COALESCE((to_jsonb(c)->>'giagiam')::numeric, 0) AS GiaGiam,
                COALESCE((to_jsonb(c)->>'giamodifiers')::numeric, 0) AS GiaModifiers,
                COALESCE((to_jsonb(c)->>'chietkhaumon')::numeric, 0) AS ChietKhauMon,
                COALESCE((to_jsonb(c)->>'lamontang')::boolean, FALSE) AS LaMonTang,
                COALESCE(
                    NULLIF(to_jsonb(s)->>'tax_category_code', ''),
                    NULLIF(to_jsonb(c)->>'tax_category_code', ''),
                    'VAT_8_FB'
                ) AS tax_category_code,
                COALESCE((
                    SELECT SUM(t.SoLuong * t.DonGia)
                      FROM public.ChiTietHoaDon_Topping t
                     WHERE t.MaCTHD = c.MaCTHD
                ), 0) AS TienTopping
           FROM public.ChiTietHoaDon c
           LEFT JOIN public.SanPham s
             ON s.MaMon = c.MaMon AND COALESCE(s.TenantId, 'DEFAULT') = $2
          WHERE c.MaHoaDon = $1 AND c.TrangThaiPhaChe <> 'DaHuy'
          ORDER BY c.MaCTHD ASC`,
        [maHoaDon, tenantId]
    );

    const calcItems = monRes.rows.map((r) => {
        const code = String(r.tax_category_code || 'VAT_8_FB').toUpperCase();
        const cat = taxCatMap.get(code) || DEFAULT_TAX_CATEGORIES.VAT_8_FB;
        const soLuong = Math.max(0, Number(r.soluong || 0));
        const donGia = Math.max(0, Number(r.dongia || 0));
        const lineAmount = r.lamontang
            ? 0
            : Math.max(
                  0,
                  soLuong * (donGia + Number(r.giamodifiers || 0)) +
                      Number(r.tientopping || 0) -
                      Number(r.giagiam || 0) -
                      Number(r.chietkhaumon || 0)
              );
        return {
            maCTHD: r.macthd,
            maMon: r.mamon,
            tenMon: r.tenmon || r.mamon,
            soLuong,
            donGia,
            taxCategoryCode: cat.code,
            vatRate: cat.vatRate,
            isKct: cat.isKct,
            lineAmount,
        };
    });

    const discount =
        orderDiscountTotal !== null
            ? Number(orderDiscountTotal)
            : Number(hd.tiengiamkm || 0) + Number(hd.tiengiamdiem || 0);
    const svcPct =
        serviceChargePct !== null ? Number(serviceChargePct) : Number(hd.phiphucvuphantram || 0);
    const resolvedPkgFee =
        packagingFee !== null && packagingFee !== undefined ? Math.max(0, Number(packagingFee)) : Number(hd.phidonggoi || 0);
    const resolvedTaxMode = taxMode || hd.cachtinhthue || 'INCLUDED';

    const taxResult = calculateMixedRateVietnamTax({
        items: calcItems,
        orderDiscountTotal: discount,
        serviceChargePct: svcPct,
        serviceChargeVatRate,
        packagingFee: resolvedPkgFee,
        packagingVatRate,
        taxMode: resolvedTaxMode,
    });

    // Lưu snapshot từng dòng món trên ChiTietHoaDon
    await client.query('SAVEPOINT sp_save_item_tax_snap');
    try {
        for (const it of taxResult.items) {
            await client.query(
                `UPDATE public.ChiTietHoaDon
                    SET tax_category_code = $2,
                        tax_rate_snapshot = $3,
                        taxable_base_amount = $4,
                        vat_amount_snapshot = $5
                  WHERE MaCTHD = $1`,
                [it.maCTHD, it.taxCategoryCode, it.vatRate, it.taxableBase, it.vatAmount]
            );
        }
        await client.query('RELEASE SAVEPOINT sp_save_item_tax_snap');
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_save_item_tax_snap').catch(() => {});
    }

    const eInvoiceItems = taxResult.items.map((it) => ({
        maCTHD: it.maCTHD,
        maMon: it.maMon,
        tenMon: it.tenMon,
        soLuong: it.soLuong,
        donGia: it.donGia,
        lineAmount: it.lineAmount,
        netAmount: it.netAmount,
        vatRate: it.vatRate,
        isKct: it.isKct,
        taxableBase: it.taxableBase,
        vatAmount: it.vatAmount,
    }));

    const appendFeeLine = (code, label, feeAmt, vatRate) => {
        if (!(feeAmt > 0)) return;
        const modeUpper = String(resolvedTaxMode).toUpperCase();
        let taxableBase = feeAmt;
        let vatAmount = 0;
        let netAmount = feeAmt;
        if (modeUpper === 'INCLUDED' && vatRate > 0) {
            taxableBase = roundVnd(feeAmt / (1 + vatRate / 100));
            vatAmount = feeAmt - taxableBase;
        } else if (modeUpper === 'EXCLUDED' && vatRate > 0) {
            vatAmount = roundVnd((feeAmt * vatRate) / 100);
            netAmount = taxableBase + vatAmount;
        }
        eInvoiceItems.push({
            maCTHD: code,
            maMon: code,
            tenMon: label,
            soLuong: 1,
            donGia: feeAmt,
            lineAmount: feeAmt,
            netAmount,
            vatRate,
            isKct: false,
            taxableBase,
            vatAmount,
        });
    };
    appendFeeLine('PHI_PHUC_VU', 'Phí phục vụ', taxResult.serviceChargeAmt, serviceChargeVatRate);
    appendFeeLine('PHI_DONG_GOI', 'Phí đóng gói', taxResult.packagingFee, packagingVatRate);

    const lookupCode = hd.einvoice_lookup_code || generateEInvoiceLookupCode();
    const buocLamTron = Number(hd.buoclamtron || 0);
    let tienLamTron = 0;
    let finalPayable = taxResult.grandTotal;
    if (buocLamTron > 0 && finalPayable > 0) {
        const rounded = Math.round(finalPayable / buocLamTron) * buocLamTron;
        tienLamTron = roundVnd(rounded - finalPayable);
        finalPayable = rounded;
    }
    const shouldSyncTotals = Number(hd.trangthaitt || 0) === 0 || Number(hd.tongtienthanhtoan || 0) <= 0;

    await client.query('SAVEPOINT sp_save_hd_tax_breakdown');
    try {
        if (shouldSyncTotals) {
            await client.query(
                `UPDATE public.HoaDon
                    SET tax_breakdown_json = $2::jsonb,
                        einvoice_lookup_code = COALESCE(einvoice_lookup_code, $3),
                        TienThueVAT = $4,
                        TienPhiPhucVu = $5,
                        TienLamTron = $6,
                        ThanhTien = $7,
                        TongTienThanhToan = $7
                  WHERE MaHoaDon = $1`,
                [
                    maHoaDon,
                    JSON.stringify(taxResult.taxBreakdown),
                    lookupCode,
                    taxResult.totalTax,
                    taxResult.serviceChargeAmt,
                    tienLamTron,
                    finalPayable,
                ]
            );
        } else {
            await client.query(
                `UPDATE public.HoaDon
                    SET tax_breakdown_json = $2::jsonb,
                        einvoice_lookup_code = COALESCE(einvoice_lookup_code, $3),
                        TienThueVAT = $4
                  WHERE MaHoaDon = $1`,
                [maHoaDon, JSON.stringify(taxResult.taxBreakdown), lookupCode, taxResult.totalTax]
            );
        }
        await client.query('RELEASE SAVEPOINT sp_save_hd_tax_breakdown');
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_save_hd_tax_breakdown').catch(() => {});
        await client.query('SAVEPOINT sp_save_hd_tax_breakdown_min');
        try {
            await client.query(
                `UPDATE public.HoaDon
                    SET tax_breakdown_json = $2::jsonb,
                        einvoice_lookup_code = COALESCE(einvoice_lookup_code, $3)
                  WHERE MaHoaDon = $1`,
                [maHoaDon, JSON.stringify(taxResult.taxBreakdown), lookupCode]
            );
            await client.query('RELEASE SAVEPOINT sp_save_hd_tax_breakdown_min');
        } catch {
            await client.query('ROLLBACK TO SAVEPOINT sp_save_hd_tax_breakdown_min').catch(() => {});
        }
    }

    return {
        ...taxResult,
        finalPayable,
        eInvoiceItems,
        lookupCode,
    };
}

// =============================================================================
// KIẾN TRÚC E-INVOICE PROVIDER ADAPTER (HĐĐT MÁY TÍNH TIỀN - NĐ 123 / TT 78)
// =============================================================================
class EInvoiceProviderAdapter {
    constructor(providerName, config = {}) {
        this.providerName = providerName;
        this.config = config;
    }
    async issueInvoice(_payload) {
        throw new Error(`${this.providerName}: issueInvoice chưa được triển khai`);
    }
    async issueAdjustment(_payload) {
        throw new Error(`${this.providerName}: issueAdjustment chưa được triển khai`);
    }
    async cancelInvoice(_payload) {
        throw new Error(`${this.providerName}: cancelInvoice chưa được triển khai`);
    }
    async lookupTaxCode(_taxCode) {
        throw new Error(`${this.providerName}: lookupTaxCode chưa được triển khai`);
    }
}

class MisaMeInvoiceAdapter extends EInvoiceProviderAdapter {
    constructor(config = {}) {
        super('MISA', config);
        // Không bao giờ dùng chung MST/AppID/Token từ process.env giữa nhiều Tenant!
        this.baseUrl = String(config.baseUrl || config.apiBaseUrl || process.env.MISA_EINVOICE_API_URL || '').trim();
        this.appId = String(config.appId || '').trim();
        this.taxCode = String(config.taxCode || '').trim();
        this.token = String(config.token || '').trim();
    }

    buildPayload(payload, invoiceType = 'ORIGINAL') {
        const items = Array.isArray(payload.items) ? payload.items : [];
        return {
            AppID: this.appId,
            TaxCode: this.taxCode,
            RefID: payload.lookupCode,
            InvSeries: payload.invoiceSeries || this.config.invoiceSeries || '1C26MTT',
            InvoiceType: invoiceType,
            OriginalInvoiceNo: payload.parentInvoiceNumber || null,
            BuyerTaxCode: payload.buyerTaxCode || '',
            BuyerLegalName: payload.buyerCompanyName || 'Khách lẻ không lấy hóa đơn',
            BuyerAddress: payload.buyerAddress || '',
            BuyerEmail: payload.buyerEmail || '',
            TotalSaleAmount: payload.totalBeforeTax,
            TotalVATAmount: payload.totalTax,
            TotalAmount: payload.totalAmount,
            InvoiceDetails: items.map((it, idx) => ({
                LineNumber: idx + 1,
                ItemCode: it.maMon || '',
                ItemName: it.tenMon || it.maMon || `Mặt hàng #${idx + 1}`,
                UnitName: it.unitName || 'Phần',
                Quantity: Number(it.soLuong ?? 1),
                UnitPrice: Number(it.donGia ?? 0),
                AmountWithoutVATOC: Number(it.taxableBase ?? it.lineAmount ?? 0),
                VATRateName: it.isKct ? 'KCT' : `${Number(it.vatRate ?? 8)}%`,
                VATAmountOC: Number(it.vatAmount ?? 0),
                AmountOC: Number(it.netAmount ?? it.lineAmount ?? 0),
            })),
            TaxRateInfo: (payload.taxBreakdown || []).map((b) => ({
                VATRateName: b.isKct ? 'KCT' : `${b.vatRate}%`,
                AmountWithoutVAT: b.taxableBase,
                VATAmount: b.vatAmount,
            })),
        };
    }

    async _post(endpoint, body) {
        if (!this.baseUrl || !this.taxCode || !this.token) {
            throw new Error('Tenant chưa cấu hình đủ MISA api_base_url, taxCode hoặc token riêng!');
        }
        const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${this.token}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.ErrorMessage || data.message || `MISA HTTP ${res.status}`);
        }
        return data;
    }

    async issueInvoice(payload) {
        const body = this.buildPayload(payload, 'ORIGINAL');
        const data = await this._post('/api/v3/itg/invoicepublishing/publish-mtt', body);
        return {
            provider: 'MISA',
            invoiceSeries: data.InvSeries || body.InvSeries,
            invoiceNumber: String(data.InvNo || ''),
            taxAuthorityCode: String(data.TransactionID || data.TaxAuthorityCode || ''),
            rawResponse: data,
        };
    }

    async issueAdjustment(payload) {
        const body = this.buildPayload(payload, payload?.invoiceType || 'ADJUSTMENT_DECREASE');
        const data = await this._post('/api/v3/itg/invoicepublishing/adjust-mtt', body);
        return {
            provider: 'MISA',
            invoiceSeries: data.InvSeries || body.InvSeries,
            invoiceNumber: String(data.InvNo || ''),
            taxAuthorityCode: String(data.TransactionID || data.TaxAuthorityCode || ''),
            rawResponse: data,
        };
    }

    async cancelInvoice(payload) {
        return this._post('/api/v3/itg/invoicepublishing/cancel', {
            RefID: payload.lookupCode,
            Reason: payload.reason || 'Hủy hóa đơn',
        });
    }

    async lookupTaxCode(taxCode) {
        if (!this.baseUrl) {
            throw new Error('Thiếu cấu hình MISA_EINVOICE_API_URL');
        }
        const res = await fetch(
            `${this.baseUrl.replace(/\/$/, '')}/api/v3/business/taxcode/${encodeURIComponent(taxCode)}`,
            { headers: { Authorization: `Bearer ${this.token}` } }
        );
        return res.json();
    }
}

class ViettelSInvoiceAdapter extends EInvoiceProviderAdapter {
    constructor(config = {}) {
        super('VIETTEL', config);
        // Không bao giờ dùng chung MST/Username/Password từ process.env giữa nhiều Tenant!
        this.baseUrl = String(config.baseUrl || config.apiBaseUrl || process.env.VIETTEL_EINVOICE_API_URL || '').trim();
        this.username = String(config.username || '').trim();
        this.password = String(config.password || '').trim();
        this.taxCode = String(config.taxCode || '').trim();
    }

    buildPayload(payload, adjustmentType = '1') {
        const items = Array.isArray(payload.items) ? payload.items : [];
        return {
            generalInvoiceInfo: {
                invoiceType: '1',
                templateCode: this.config.templateCode || '1/001',
                invoiceSeries: payload.invoiceSeries || this.config.invoiceSeries || 'C26MTT',
                currencyCode: 'VND',
                adjustmentType,
                originalInvoiceId: payload.parentInvoiceNumber || undefined,
                originalInvoiceType: adjustmentType !== '1' ? '1' : undefined,
                transactionUuid: payload.lookupCode,
            },
            buyerInfo: {
                buyerName: payload.buyerCompanyName || 'Khách lẻ',
                buyerTaxCode: payload.buyerTaxCode || '',
                buyerAddressLine: payload.buyerAddress || '',
                buyerEmail: payload.buyerEmail || '',
            },
            itemInfo: items.map((it, idx) => ({
                lineNumber: idx + 1,
                itemCode: it.maMon || '',
                itemName: it.tenMon || it.maMon || `Mặt hàng #${idx + 1}`,
                unitName: it.unitName || 'Phần',
                quantity: Number(it.soLuong ?? 1),
                unitPrice: Number(it.donGia ?? 0),
                itemTotalAmountWithoutTax: Number(it.taxableBase ?? it.lineAmount ?? 0),
                taxPercentage: it.isKct ? -1 : Number(it.vatRate ?? 8),
                taxAmount: Number(it.vatAmount ?? 0),
                itemTotalAmountWithTax: Number(it.netAmount ?? it.lineAmount ?? 0),
            })),
            summarizeInfo: {
                totalAmountWithoutTax: payload.totalBeforeTax,
                totalTaxAmount: payload.totalTax,
                totalAmountWithTax: payload.totalAmount,
            },
            taxBreakdowns: (payload.taxBreakdown || []).map((b) => ({
                taxPercentage: b.isKct ? -1 : b.vatRate,
                taxableAmount: b.taxableBase,
                taxAmount: b.vatAmount,
            })),
        };
    }

    async _post(endpoint, body) {
        if (!this.baseUrl || !this.taxCode || !this.username || !this.password) {
            throw new Error('Tenant chưa cấu hình đủ Viettel S-Invoice api_base_url, taxCode, username hoặc password riêng!');
        }
        const basicAuth = Buffer.from(`${this.username}:${this.password}`).toString('base64');
        const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Basic ${basicAuth}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(15000),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            throw new Error(data.description || data.message || `Viettel S-Invoice HTTP ${res.status}`);
        }
        return data;
    }

    async issueInvoice(payload) {
        const body = this.buildPayload(payload, '1');
        const data = await this._post(`/services/einvoiceapplication/api/InvoiceAPI/InvoiceWS/createInvoice/${this.taxCode}`, body);
        return {
            provider: 'VIETTEL',
            invoiceSeries: data.result?.invoiceSeries || body.generalInvoiceInfo.invoiceSeries,
            invoiceNumber: String(data.result?.invoiceNo || ''),
            taxAuthorityCode: String(data.result?.codeOfTax || data.result?.transactionID || ''),
            rawResponse: data,
        };
    }

    async issueAdjustment(payload) {
        const body = this.buildPayload(payload, '5');
        const data = await this._post(`/services/einvoiceapplication/api/InvoiceAPI/InvoiceWS/createInvoice/${this.taxCode}`, body);
        return {
            provider: 'VIETTEL',
            invoiceSeries: data.result?.invoiceSeries || body.generalInvoiceInfo.invoiceSeries,
            invoiceNumber: String(data.result?.invoiceNo || ''),
            taxAuthorityCode: String(data.result?.codeOfTax || data.result?.transactionID || ''),
            rawResponse: data,
        };
    }

    async cancelInvoice(payload) {
        return this._post(`/services/einvoiceapplication/api/InvoiceAPI/InvoiceWS/cancelTransactionInvoice`, {
            supplierTaxCode: this.taxCode,
            invoiceNo: payload.invoiceNumber,
            additionalReferenceDesc: payload.reason || 'Hủy hóa đơn',
        });
    }

    async lookupTaxCode(taxCode) {
        return { taxCode, provider: 'VIETTEL', status: 'NOT_CONFIGURED' };
    }
}

class MockEInvoiceAdapter extends EInvoiceProviderAdapter {
    constructor(config = {}) {
        super('MOCK', config);
    }

    _generateMockResult(prefix, payload) {
        const yy = String(new Date().getFullYear()).slice(-2);
        const randHex = crypto.randomBytes(4).toString('hex').toUpperCase();
        const seqNum = String(Math.floor(10000000 + Math.random() * 89999999));
        return {
            provider: 'MOCK',
            invoiceSeries: payload.invoiceSeries || `1C${yy}MTT`,
            invoiceNumber: seqNum,
            taxAuthorityCode: `M1-${yy}-${prefix}-${randHex}`,
            rawResponse: {
                mock: true,
                lookupCode: payload.lookupCode,
                invoiceType: payload.invoiceType || (prefix === 'ADJ' ? 'ADJUSTMENT_DECREASE' : 'ORIGINAL'),
                issuedAt: new Date().toISOString(),
            },
        };
    }

    async issueInvoice(payload) {
        return this._generateMockResult('MTT', payload);
    }

    async issueAdjustment(payload) {
        const prefix = payload?.invoiceType === 'ADJUSTMENT_INCREASE' ? 'ADJI' : 'ADJ';
        return this._generateMockResult(prefix, payload);
    }

    async cancelInvoice(payload) {
        return { cancelled: true, lookupCode: payload.lookupCode, mock: true };
    }

    async lookupTaxCode(taxCode) {
        return {
            taxCode: String(taxCode || '').trim(),
            companyName: `Công ty TNHH Demo (${String(taxCode || '').trim()})`,
            address: '123 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh',
            mock: true,
        };
    }
}

function getEInvoiceAdapter(providerName, config = {}) {
    const requested = String(providerName || process.env.EINVOICE_PROVIDER || 'MOCK').toUpperCase();
    const isProd = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

    if (requested === 'MISA') return new MisaMeInvoiceAdapter(config);
    if (requested === 'VIETTEL') return new ViettelSInvoiceAdapter(config);
    if (requested === 'MOCK') {
        if (isProd && String(process.env.EINVOICE_PROVIDER || '').toLowerCase() !== 'mock') {
            throw new Error('MockEInvoiceAdapter bị cấm ở môi trường production!');
        }
        return new MockEInvoiceAdapter(config);
    }
    throw new Error(`Nhà cung cấp HĐĐT "${requested}" chưa được hỗ trợ!`);
}

async function claimEInvoiceForOrder(
    client,
    {
        tenantId,
        branchId = 'CN01',
        maHoaDon,
        buyer = {},
        provider = null,
        immediate = true,
    }
) {
    const tId = String(tenantId || '').trim();
    if (!tId) {
        throw Object.assign(new Error('Thiếu TenantId hợp lệ!'), { statusCode: 401, code: 'MISSING_TENANT_CONTEXT' });
    }

    // 1. Khóa dòng HoaDon FOR UPDATE và chặn tuyệt đối đơn chưa thanh toán hoặc đã hủy
    const hdLockRes = await client.query(
        `SELECT MaHoaDon,
                COALESCE(TrangThaiTT, 0) AS trang_thai_tt,
                UPPER(COALESCE(NULLIF(to_jsonb(HoaDon)->>'lifecycle_status', ''), 'OPEN')) AS lifecycle_status,
                COALESCE(to_jsonb(HoaDon)->>'machinhanh', to_jsonb(HoaDon)->>'branchid', $3) AS branch_id,
                COALESCE(tax_breakdown_json, '[]'::jsonb) AS tax_breakdown_json,
                einvoice_lookup_code,
                COALESCE(TienThueVAT, 0) AS total_tax,
                COALESCE(TongTienThanhToan, ThanhTien, TongTien, 0) AS total_amount
           FROM public.HoaDon
          WHERE MaHoaDon = $1 AND TenantId = $2
          FOR UPDATE`,
        [maHoaDon, tId, branchId]
    );
    if (hdLockRes.rows.length === 0) {
        throw Object.assign(new Error(`Không tìm thấy hóa đơn ${maHoaDon}`), {
            statusCode: 404,
            code: 'ORDER_NOT_FOUND',
        });
    }
    const hdPre = hdLockRes.rows[0];
    if (
        Number(hdPre.trang_thai_tt) !== 1 ||
        ['VOIDED', 'CANCELLED', 'MERGED', 'REFUNDED'].includes(hdPre.lifecycle_status)
    ) {
        throw Object.assign(
            new Error(
                `Chỉ được xuất HĐĐT cho hóa đơn đã thanh toán hoàn tất (TrangThaiTT=${hdPre.trang_thai_tt}, trạng thái=${hdPre.lifecycle_status})!`
            ),
            {
                statusCode: 409,
                code: 'ORDER_NOT_PAID_OR_VOIDED',
            }
        );
    }

    // 2. Snapshot thuế đa mức & lookup_code (vẫn trong Tx 1 ngắn, KHÔNG gọi HTTP)
    const taxInfo = await applyMixedRateTaxToOrder(client, { tenantId: tId, maHoaDon });
    const tenantConfig = await loadTenantEInvoiceConfig(client, tId);
    const resolvedProvider = String(provider || tenantConfig.provider || 'MOCK').toUpperCase();

    if (resolvedProvider === 'MOCK' && String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
        if (String(process.env.EINVOICE_PROVIDER || '').toLowerCase() !== 'mock') {
            throw Object.assign(new Error('Không được phát hành HĐĐT bằng MOCK ở môi trường production!'), {
                statusCode: 403,
                code: 'MOCK_EINVOICE_FORBIDDEN',
            });
        }
    }

    const lookupCode = hdPre.einvoice_lookup_code || taxInfo.lookupCode || generateEInvoiceLookupCode();
    const totalAmount = Number(hdPre.total_amount || taxInfo.grandTotal || 0);
    const totalTax = Number(taxInfo.totalTax ?? hdPre.total_tax ?? 0);
    const totalBeforeTax = Math.max(0, roundVnd(totalAmount - totalTax));

    // 3. Khóa bản ghi ORIGINAL hiện hữu (FOR UPDATE) & chiếm trạng thái 'ISSUING' chống race condition
    const existRes = await client.query(
        `SELECT * FROM public.einvoices
          WHERE tenant_id = $1 AND ma_hoa_don = $2
            AND invoice_type = 'ORIGINAL' AND status <> 'CANCELLED'
          FOR UPDATE`,
        [tId, maHoaDon]
    );

    const nextStatus = immediate ? 'ISSUING' : 'QUEUED';
    const itemsSnapshot = Array.isArray(taxInfo.eInvoiceItems) ? taxInfo.eInvoiceItems : [];
    let einvoiceRow;
    if (existRes.rows.length > 0) {
        einvoiceRow = existRes.rows[0];
        if (einvoiceRow.status === 'ISSUED') {
            return {
                einvoice: einvoiceRow,
                tenantConfig,
                alreadyIssued: true,
                shouldDispatch: false,
                parentInvoiceNumber: null,
                items: Array.isArray(einvoiceRow.items_json) && einvoiceRow.items_json.length > 0 ? einvoiceRow.items_json : itemsSnapshot,
            };
        }
        if (einvoiceRow.status === 'ISSUING') {
            const startedMs = einvoiceRow.issuing_started_at ? new Date(einvoiceRow.issuing_started_at).getTime() : 0;
            const isFreshLease = startedMs > 0 && Date.now() - startedMs < 120 * 1000;
            if (isFreshLease) {
                throw Object.assign(
                    new Error(`Hóa đơn ${maHoaDon} đang được một tiến trình khác phát hành HĐĐT!`),
                    { statusCode: 409, code: 'EINVOICE_ISSUING_IN_PROGRESS' }
                );
            }
        }
        const upd = await client.query(
            `UPDATE public.einvoices
                SET buyer_tax_code = COALESCE($2, buyer_tax_code),
                    buyer_company_name = COALESCE($3, buyer_company_name),
                    buyer_address = COALESCE($4, buyer_address),
                    buyer_email = COALESCE($5, buyer_email),
                    tax_breakdown_json = $6::jsonb,
                    total_before_tax = $7,
                    total_tax = $8,
                    total_amount = $9,
                    provider = $10,
                    invoice_series = COALESCE(NULLIF($12, ''), invoice_series),
                    items_json = $13::jsonb,
                    status = $11::varchar,
                    issuing_started_at = CASE WHEN $11::varchar = 'ISSUING' THEN now() ELSE NULL END,
                    next_retry_at = now(),
                    last_error = NULL
              WHERE id = $1
              RETURNING *`,
            [
                einvoiceRow.id,
                buyer.taxCode || buyer.buyerTaxCode || null,
                buyer.companyName || buyer.buyerCompanyName || null,
                buyer.address || buyer.buyerAddress || null,
                buyer.email || buyer.buyerEmail || null,
                JSON.stringify(taxInfo.taxBreakdown),
                totalBeforeTax,
                totalTax,
                totalAmount,
                resolvedProvider,
                nextStatus,
                tenantConfig.invoiceSeries || '',
                JSON.stringify(itemsSnapshot),
            ]
        );
        einvoiceRow = upd.rows[0];
    } else {
        try {
            const ins = await client.query(
                `INSERT INTO public.einvoices (
                    tenant_id, branch_id, ma_hoa_don, lookup_code, provider, invoice_type,
                    buyer_tax_code, buyer_company_name, buyer_address, buyer_email,
                    tax_breakdown_json, total_before_tax, total_tax, total_amount,
                    invoice_series, items_json, status, issuing_started_at, next_retry_at
                 ) VALUES (
                    $1, $2, $3, $4, $5, 'ORIGINAL',
                    $6, $7, $8, $9,
                    $10::jsonb, $11, $12, $13,
                    NULLIF($14, ''), $16::jsonb, $15::varchar, CASE WHEN $15::varchar = 'ISSUING' THEN now() ELSE NULL END, now()
                 )
                 RETURNING *`,
                [
                    tId,
                    hdPre.branch_id || branchId,
                    maHoaDon,
                    lookupCode,
                    resolvedProvider,
                    buyer.taxCode || buyer.buyerTaxCode || null,
                    buyer.companyName || buyer.buyerCompanyName || null,
                    buyer.address || buyer.buyerAddress || null,
                    buyer.email || buyer.buyerEmail || null,
                    JSON.stringify(taxInfo.taxBreakdown),
                    totalBeforeTax,
                    totalTax,
                    totalAmount,
                    tenantConfig.invoiceSeries || '',
                    nextStatus,
                    JSON.stringify(itemsSnapshot),
                ]
            );
            einvoiceRow = ins.rows[0];
        } catch (insErr) {
            if (insErr && insErr.code === '23505') {
                throw Object.assign(
                    new Error(`Hóa đơn ${maHoaDon} đã có yêu cầu phát hành HĐĐT đồng thời!`),
                    { statusCode: 409, code: 'EINVOICE_ISSUING_IN_PROGRESS' }
                );
            }
            throw insErr;
        }
    }

    return {
        einvoice: einvoiceRow,
        tenantConfig,
        alreadyIssued: false,
        shouldDispatch: Boolean(immediate),
        parentInvoiceNumber: null,
        items: itemsSnapshot,
    };
}

async function dispatchEInvoiceHttpOutsideTx(einvoiceRow, tenantConfig = {}, { providerOverride = null, parentInvoiceNumber = null, items = null } = {}) {
    const chosenProvider = String(providerOverride || einvoiceRow.provider || tenantConfig.provider || 'MOCK').toUpperCase();
    const adapter = getEInvoiceAdapter(chosenProvider, tenantConfig);
    const resolvedItems =
        Array.isArray(items) && items.length > 0
            ? items
            : Array.isArray(einvoiceRow.items_json)
              ? einvoiceRow.items_json
              : [];
    const payload = {
        lookupCode: einvoiceRow.lookup_code,
        maHoaDon: einvoiceRow.ma_hoa_don,
        invoiceType: einvoiceRow.invoice_type,
        parentInvoiceNumber: parentInvoiceNumber || einvoiceRow.parent_invoice_number || null,
        buyerTaxCode: einvoiceRow.buyer_tax_code,
        buyerCompanyName: einvoiceRow.buyer_company_name,
        buyerAddress: einvoiceRow.buyer_address,
        buyerEmail: einvoiceRow.buyer_email,
        taxBreakdown: Array.isArray(einvoiceRow.tax_breakdown_json) ? einvoiceRow.tax_breakdown_json : [],
        items: resolvedItems,
        totalBeforeTax: Number(einvoiceRow.total_before_tax || 0),
        totalTax: Number(einvoiceRow.total_tax || 0),
        totalAmount: Number(einvoiceRow.total_amount || 0),
        invoiceSeries: einvoiceRow.invoice_series || tenantConfig.invoiceSeries || undefined,
    };

    try {
        const result =
            einvoiceRow.invoice_type === 'ADJUSTMENT_DECREASE' ||
            einvoiceRow.invoice_type === 'ADJUSTMENT_INCREASE'
                ? await adapter.issueAdjustment(payload)
                : await adapter.issueInvoice(payload);
        return { ok: true, result };
    } catch (err) {
        return { ok: false, error: err };
    }
}

async function finalizeEInvoiceDispatch(client, { tenantId, einvoiceRow, dispatchOutcome }) {
    const tId = String(tenantId || einvoiceRow.tenant_id || '').trim();
    if (dispatchOutcome && dispatchOutcome.ok) {
        const result = dispatchOutcome.result || {};
        const upd = await client.query(
            `UPDATE public.einvoices
                SET status = 'ISSUED',
                    invoice_series = $3,
                    invoice_number = $4,
                    tax_authority_code = $5,
                    provider_response_json = $6::jsonb,
                    issuing_started_at = NULL,
                    last_error = NULL,
                    issued_at = now()
              WHERE id = $1 AND tenant_id = $2
              RETURNING *`,
            [
                einvoiceRow.id,
                tId,
                result.invoiceSeries || einvoiceRow.invoice_series || null,
                result.invoiceNumber || null,
                result.taxAuthorityCode || null,
                JSON.stringify(result.rawResponse || {}),
            ]
        );
        return upd.rows[0];
    }

    const err = dispatchOutcome?.error;
    const nextRetryCount = Number(einvoiceRow.retry_count || 0) + 1;
    const backoffSec = Math.min(3600, Math.pow(2, nextRetryCount) * 30);
    const upd = await client.query(
        `UPDATE public.einvoices
            SET status = 'FAILED',
                retry_count = $3,
                issuing_started_at = NULL,
                next_retry_at = now() + ($4 || ' seconds')::interval,
                last_error = $5
          WHERE id = $1 AND tenant_id = $2
          RETURNING *`,
        [einvoiceRow.id, tId, nextRetryCount, String(backoffSec), String(err?.message || err || 'Lỗi phát hành').slice(0, 500)]
    );
    return upd.rows[0];
}

async function issueEInvoiceForOrder(
    client,
    {
        tenantId = 'DEFAULT',
        branchId = 'CN01',
        maHoaDon,
        buyer = {},
        provider = null,
        immediate = true,
    }
) {
    const claim = await claimEInvoiceForOrder(client, {
        tenantId,
        branchId,
        maHoaDon,
        buyer,
        provider,
        immediate,
    });
    if (claim.alreadyIssued || !claim.shouldDispatch) {
        return claim.einvoice;
    }
    const dispatchOutcome = await dispatchEInvoiceHttpOutsideTx(claim.einvoice, claim.tenantConfig, {
        providerOverride: provider,
        parentInvoiceNumber: claim.parentInvoiceNumber,
    });
    return finalizeEInvoiceDispatch(client, {
        tenantId,
        einvoiceRow: claim.einvoice,
        dispatchOutcome,
    });
}

async function dispatchSingleEInvoice(client, einvoiceRow, providerOverride = null, tenantConfig = null) {
    const cfg = tenantConfig || (await loadTenantEInvoiceConfig(client, einvoiceRow.tenant_id));
    let parentInvoiceNumber = einvoiceRow.parent_invoice_number || null;
    if (!parentInvoiceNumber && einvoiceRow.parent_einvoice_id) {
        const pRes = await client.query(
            `SELECT invoice_number FROM public.einvoices WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
            [einvoiceRow.parent_einvoice_id, einvoiceRow.tenant_id]
        );
        parentInvoiceNumber = pRes.rows[0]?.invoice_number || null;
    }
    const outcome = await dispatchEInvoiceHttpOutsideTx(einvoiceRow, cfg, {
        providerOverride,
        parentInvoiceNumber,
        items: Array.isArray(einvoiceRow.items_json) ? einvoiceRow.items_json : [],
    });
    return finalizeEInvoiceDispatch(client, {
        tenantId: einvoiceRow.tenant_id,
        einvoiceRow,
        dispatchOutcome: outcome,
    });
}

/**
 * Chuẩn hóa đối soát tỷ trọng & làm tròn trên từng Tax Bucket để SUM(taxableBase) = -adjBeforeTax và SUM(vatAmount) = -adjTax.
 */
function reconcileAdjustmentBuckets(rawBuckets, targetBeforeTax, targetTax) {
    const list = (Array.isArray(rawBuckets) ? rawBuckets : []).map((b) => ({
        vatRate: Number(b.vatRate || 0),
        isKct: Boolean(b.isKct),
        taxableBase: -Math.abs(roundVnd(b.taxableBase || 0)),
        vatAmount: b.isKct || Number(b.vatRate || 0) === 0 ? 0 : -Math.abs(roundVnd(b.vatAmount || 0)),
    }));
    if (list.length === 0) return list;

    const vatEligible = list.filter((b) => !b.isKct && b.vatRate > 0);
    if (vatEligible.length > 0) {
        const currentTaxSum = vatEligible.reduce((s, b) => s + Math.abs(b.vatAmount), 0);
        const taxDrift = Math.round(targetTax - currentTaxSum);
        if (taxDrift !== 0) {
            vatEligible[0].vatAmount -= taxDrift;
        }
    }

    const currentBaseSum = list.reduce((s, b) => s + Math.abs(b.taxableBase), 0);
    const baseDrift = Math.round(targetBeforeTax - currentBaseSum);
    if (baseDrift !== 0) {
        list[0].taxableBase -= baseDrift;
    }
    return list;
}

/**
 * Hook hoàn tiền: nếu hóa đơn đã có HĐĐT ORIGINAL ở trạng thái ISSUED,
 * tự động tạo bản ghi ADJUSTMENT_DECREASE (Credit Note) trỏ parent_einvoice_id và đưa vào hàng đợi QUEUED.
 */
async function createAdjustmentDecreaseOnRefund(
    client,
    { tenantId = 'DEFAULT', branchId = 'CN01', maHoaDon, refundAmount = 0, refundedItems = null, reason = '' }
) {
    const origRes = await client.query(
        `SELECT *
           FROM public.einvoices
          WHERE tenant_id = $1
            AND ma_hoa_don = $2
            AND invoice_type = 'ORIGINAL'
            AND status = 'ISSUED'
          ORDER BY id DESC
          LIMIT 1`,
        [tenantId, maHoaDon]
    );
    if (origRes.rows.length === 0) return null;
    const orig = origRes.rows[0];

    const origTotal = Math.max(1, Number(orig.total_amount || 0));
    const adjTotal = Math.min(origTotal, Math.max(0, roundVnd(refundAmount || origTotal)));
    const hdMetaRes = await client.query(
        `SELECT COALESCE(to_jsonb(HoaDon)->>'cachtinhthue', 'INCLUDED') AS cachtinhthue
           FROM public.HoaDon
          WHERE MaHoaDon = $1 AND COALESCE(TenantId, 'DEFAULT') = $2`,
        [maHoaDon, tenantId]
    );
    const taxMode = hdMetaRes.rows[0]?.cachtinhthue || 'INCLUDED';

    let adjBreakdown = [];
    let adjTax = 0;
    let adjBeforeTax = 0;
    let adjItemsJson = [];

    if (Array.isArray(refundedItems) && refundedItems.length > 0 && adjTotal > 0) {
        const taxCatMap = await loadTenantTaxCategoryMap(client, tenantId);
        const targetIds = refundedItems.map((it) => String(it.macthd || it.maCTHD || '')).filter(Boolean);
        const targetMaMons = refundedItems.map((it) => String(it.mamon || it.maMon || '')).filter(Boolean);
        const itemMetaMap = new Map();
        const productMetaMap = new Map();
        if (targetIds.length > 0) {
            const itRes = await client.query(
                `SELECT c.MaCTHD, c.MaMon,
                        COALESCE(NULLIF(s.TenMon, ''), c.MaMon) AS TenMon,
                        COALESCE(
                            NULLIF(to_jsonb(c)->>'tax_category_code', ''),
                            NULLIF(to_jsonb(s)->>'tax_category_code', ''),
                            'VAT_8_FB'
                        ) AS tax_category_code
                   FROM public.ChiTietHoaDon c
                   LEFT JOIN public.SanPham s
                     ON s.MaMon = c.MaMon AND COALESCE(s.TenantId, 'DEFAULT') = $2
                  WHERE c.MaCTHD::text = ANY($1::text[])`,
                [targetIds, tenantId]
            );
            for (const r of itRes.rows) {
                itemMetaMap.set(String(r.macthd), {
                    maMon: r.mamon,
                    tenMon: r.tenmon || r.mamon,
                    taxCategoryCode: String(r.tax_category_code || 'VAT_8_FB').toUpperCase(),
                });
            }
        }
        if (targetMaMons.length > 0) {
            const spRes = await client.query(
                `SELECT MaMon, TenMon, COALESCE(NULLIF(to_jsonb(s)->>'tax_category_code', ''), 'VAT_8_FB') AS tax_category_code
                   FROM public.SanPham s
                  WHERE COALESCE(s.TenantId, 'DEFAULT') = $2
                    AND s.MaMon = ANY($1::text[])`,
                [targetMaMons, tenantId]
            );
            for (const r of spRes.rows) {
                productMetaMap.set(String(r.mamon), {
                    tenMon: r.tenmon || r.mamon,
                    taxCategoryCode: String(r.tax_category_code || 'VAT_8_FB').toUpperCase(),
                });
            }
        }

        const rawLines = refundedItems.map((it) => {
            const idStr = String(it.macthd || it.maCTHD || '');
            const cMeta = itemMetaMap.get(idStr);
            const resolvedMaMon = it.mamon || it.maMon || cMeta?.maMon || null;
            const pMeta = resolvedMaMon ? productMetaMap.get(String(resolvedMaMon)) : null;
            const catCode = String(
                it.taxCategoryCode || it.tax_category_code || cMeta?.taxCategoryCode || pMeta?.taxCategoryCode || 'VAT_8_FB'
            ).toUpperCase();
            const cat = taxCatMap.get(catCode) || DEFAULT_TAX_CATEGORIES.VAT_8_FB;
            const qty = Math.max(1, Number(it.soLuong ?? it.soluong ?? 1));
            const lineAmount = Math.max(0, Number(it.thanhTien ?? it.lineAmount ?? (Number(it.donGia || 0) * qty)));
            const donGia = Number(it.donGia ?? (qty > 0 ? roundVnd(lineAmount / qty) : 0));
            return {
                maCTHD: idStr,
                maMon: resolvedMaMon,
                tenMon: it.tenMon || cMeta?.tenMon || pMeta?.tenMon || resolvedMaMon || 'Món hoàn tiền',
                soLuong: qty,
                donGia,
                taxCategoryCode: cat.code,
                vatRate: cat.vatRate,
                isKct: cat.isKct,
                lineAmount,
            };
        });
        const rawGross = rawLines.reduce((s, x) => s + x.lineAmount, 0);
        const impliedDiscount =
            rawGross > adjTotal && String(taxMode).toUpperCase() === 'INCLUDED'
                ? roundVnd(rawGross - adjTotal)
                : 0;

        const taxCalc = calculateMixedRateVietnamTax({
            items: rawLines,
            orderDiscountTotal: impliedDiscount,
            serviceChargePct: 0,
            taxMode,
        });

        // Nếu hóa đơn áp dụng thuế EXCLUDED hoặc phân bổ chiết khấu lệch nhỏ -> scale chuẩn theo adjTotal giữ nguyên tỷ trọng từng nhóm thuế trả lại
        const calcTotal = Math.max(1, Number(taxCalc.grandTotal || 0));
        const scale = Math.abs(calcTotal - adjTotal) > 0.5 && calcTotal > 0 ? adjTotal / calcTotal : 1;
        const scaledBuckets = taxCalc.taxBreakdown.map((b) => ({
            vatRate: Number(b.vatRate || 0),
            isKct: Boolean(b.isKct),
            taxableBase: roundVnd(Number(b.taxableBase || 0) * scale),
            vatAmount: roundVnd(Number(b.vatAmount || 0) * scale),
        }));
        adjTax = Math.min(
            adjTotal,
            scaledBuckets.reduce((s, b) => s + (b.isKct || b.vatRate === 0 ? 0 : b.vatAmount), 0)
        );
        adjBeforeTax = Math.max(0, adjTotal - adjTax);
        adjBreakdown = reconcileAdjustmentBuckets(scaledBuckets, adjBeforeTax, adjTax);

        adjItemsJson = taxCalc.items.map((it) => ({
            maCTHD: it.maCTHD,
            maMon: it.maMon,
            tenMon: it.tenMon,
            soLuong: -Math.abs(Number(it.soLuong || 1)),
            donGia: Number(it.donGia || 0),
            vatRate: it.vatRate,
            isKct: it.isKct,
            taxableBase: -roundVnd(Number(it.taxableBase || 0) * scale),
            vatAmount: -roundVnd(Number(it.vatAmount || 0) * scale),
            netAmount: -roundVnd(Number(it.netAmount || it.lineAmount || 0) * scale),
        }));
    } else {
        const ratio = adjTotal / origTotal;
        const origBreakdown = Array.isArray(orig.tax_breakdown_json) ? orig.tax_breakdown_json : [];
        const rawScaledBuckets =
            origBreakdown.length > 0
                ? origBreakdown.map((b) => ({
                      vatRate: Number(b.vatRate || 0),
                      isKct: Boolean(b.isKct),
                      taxableBase: roundVnd(Number(b.taxableBase || 0) * ratio),
                      vatAmount: roundVnd(Number(b.vatAmount || 0) * ratio),
                  }))
                : [
                      {
                          vatRate: 8,
                          isKct: false,
                          taxableBase: adjTotal - roundVnd(Number(orig.total_tax || 0) * ratio),
                          vatAmount: roundVnd(Number(orig.total_tax || 0) * ratio),
                      },
                  ];

        const rawVatSum = rawScaledBuckets.reduce((s, b) => s + (b.isKct || b.vatRate === 0 ? 0 : b.vatAmount), 0);
        adjTax = origBreakdown.length > 0 ? Math.min(adjTotal, rawVatSum) : Math.min(adjTotal, roundVnd(Number(orig.total_tax || 0) * ratio));
        adjBeforeTax = Math.max(0, adjTotal - adjTax);
        adjBreakdown = reconcileAdjustmentBuckets(rawScaledBuckets, adjBeforeTax, adjTax);

        const origItems = Array.isArray(orig.items_json) ? orig.items_json : [];
        adjItemsJson = origItems.map((it) => ({
            maCTHD: it.maCTHD || null,
            maMon: it.maMon || null,
            tenMon: it.tenMon || it.maMon || 'Điều chỉnh giảm hóa đơn',
            soLuong: -Math.abs(Number(it.soLuong || 1)),
            donGia: Number(it.donGia || 0),
            vatRate: Number(it.vatRate ?? 8),
            isKct: Boolean(it.isKct),
            taxableBase: -roundVnd(Number(it.taxableBase || 0) * ratio),
            vatAmount: -roundVnd(Number(it.vatAmount || 0) * ratio),
            netAmount: -roundVnd(Number(it.netAmount ?? it.lineAmount ?? 0) * ratio),
        }));
    }

    const adjLookupCode = generateEInvoiceLookupCode();
    const ins = await client.query(
        `INSERT INTO public.einvoices (
            tenant_id, branch_id, ma_hoa_don, lookup_code, provider,
            invoice_type, parent_einvoice_id,
            buyer_tax_code, buyer_company_name, buyer_address, buyer_email,
            tax_breakdown_json, items_json, total_before_tax, total_tax, total_amount,
            status, next_retry_at, last_error
         ) VALUES (
            $1, $2, $3, $4, $5,
            'ADJUSTMENT_DECREASE', $6,
            $7, $8, $9, $10,
            $11::jsonb, $16::jsonb, $12, $13, $14,
            'QUEUED', now(), $15
         )
         RETURNING *`,
        [
            tenantId,
            orig.branch_id || branchId,
            maHoaDon,
            adjLookupCode,
            orig.provider || 'MOCK',
            orig.id,
            orig.buyer_tax_code,
            orig.buyer_company_name,
            orig.buyer_address,
            orig.buyer_email,
            JSON.stringify(adjBreakdown),
            -adjBeforeTax,
            -adjTax,
            -adjTotal,
            reason ? `Điều chỉnh giảm do hoàn tiền: ${String(reason).slice(0, 200)}` : null,
            JSON.stringify(adjItemsJson),
        ]
    );
    return ins.rows[0];
}

/**
 * [FS-064 / A2-012] Phát hành HĐĐT điều chỉnh khi đổi món sau thanh toán (handleItemSwap)
 * nếu hóa đơn đã xuất HĐĐT gốc (ORIGINAL ISSUED) và phát sinh chênh lệch tiền.
 */
async function createAdjustmentForItemSwap(
    client,
    { tenantId = 'DEFAULT', branchId = 'CN01', maHoaDon, diffAmount = 0, oldItem = null, newItem = null, reason = '' }
) {
    const cleanDiff = roundVnd(diffAmount);
    if (cleanDiff === 0) return null;

    const origRes = await client.query(
        `SELECT *
           FROM public.einvoices
          WHERE tenant_id = $1
            AND ma_hoa_don = $2
            AND invoice_type = 'ORIGINAL'
            AND status = 'ISSUED'
          ORDER BY id DESC
          LIMIT 1`,
        [tenantId, maHoaDon]
    );
    if (origRes.rows.length === 0) return null;
    const orig = origRes.rows[0];

    const isDecrease = cleanDiff < 0;
    const invoiceType = isDecrease ? 'ADJUSTMENT_DECREASE' : 'ADJUSTMENT_INCREASE';
    const sign = isDecrease ? -1 : 1;
    const absAmount = Math.abs(cleanDiff);

    const taxCatMap = await loadTenantTaxCategoryMap(client, tenantId);
    const hdMetaRes = await client.query(
        `SELECT COALESCE(to_jsonb(HoaDon)->>'cachtinhthue', 'INCLUDED') AS cachtinhthue
           FROM public.HoaDon
          WHERE MaHoaDon = $1 AND COALESCE(TenantId, 'DEFAULT') = $2`,
        [maHoaDon, tenantId]
    );
    const taxMode = hdMetaRes.rows[0]?.cachtinhthue || 'INCLUDED';

    const refCatCode = String(
        (isDecrease ? oldItem?.taxCategoryCode : newItem?.taxCategoryCode) || 'VAT_8_FB'
    ).toUpperCase();
    const cat = taxCatMap.get(refCatCode) || DEFAULT_TAX_CATEGORIES.VAT_8_FB;
    const refItem = isDecrease ? oldItem : newItem;
    const vatCalc = calculateMixedRateVietnamTax({
        items: [
            {
                maCTHD: refItem?.maCTHD || (isDecrease ? 'SWAP_OLD' : 'SWAP_NEW'),
                maMon: refItem?.maMon,
                tenMon: refItem?.tenMon || refItem?.maMon || (isDecrease ? 'Điều chỉnh giảm đổi món' : 'Điều chỉnh tăng đổi món'),
                taxCategoryCode: cat.code,
                vatRate: cat.vatRate,
                isKct: cat.isKct,
                lineAmount: absAmount,
            },
        ],
        orderDiscountTotal: 0,
        serviceChargePct: 0,
        taxMode: String(taxMode).toUpperCase() === 'NONE' ? 'NONE' : 'INCLUDED',
    });

    const adjTax = roundVnd(vatCalc.totalTax || 0);
    const adjBeforeTax = Math.max(0, absAmount - adjTax);
    const adjBreakdown = (vatCalc.taxBreakdown || []).map((b) => ({
        vatRate: Number(b.vatRate || 0),
        isKct: Boolean(b.isKct),
        taxableBase: sign * roundVnd(b.taxableBase || 0),
        vatAmount: sign * roundVnd(b.vatAmount || 0),
    }));
    const swapItemsJson = [
        {
            maCTHD: refItem?.maCTHD || null,
            maMon: refItem?.maMon || null,
            tenMon: refItem?.tenMon || refItem?.maMon || (isDecrease ? 'Điều chỉnh giảm đổi món' : 'Điều chỉnh tăng đổi món'),
            soLuong: sign * Math.max(1, Number(refItem?.soLuong || 1)),
            donGia: absAmount,
            vatRate: cat.vatRate,
            isKct: cat.isKct,
            taxableBase: sign * adjBeforeTax,
            vatAmount: sign * adjTax,
            netAmount: sign * absAmount,
        },
    ];

    const adjLookupCode = generateEInvoiceLookupCode();
    const ins = await client.query(
        `INSERT INTO public.einvoices (
            tenant_id, branch_id, ma_hoa_don, lookup_code, provider,
            invoice_type, parent_einvoice_id,
            buyer_tax_code, buyer_company_name, buyer_address, buyer_email,
            tax_breakdown_json, items_json, total_before_tax, total_tax, total_amount,
            status, next_retry_at, last_error
         ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7,
            $8, $9, $10, $11,
            $12::jsonb, $17::jsonb, $13, $14, $15,
            'QUEUED', now(), $16
         )
         RETURNING *`,
        [
            tenantId,
            orig.branch_id || branchId,
            maHoaDon,
            adjLookupCode,
            orig.provider || 'MOCK',
            invoiceType,
            orig.id,
            orig.buyer_tax_code,
            orig.buyer_company_name,
            orig.buyer_address,
            orig.buyer_email,
            JSON.stringify(adjBreakdown),
            sign * adjBeforeTax,
            sign * adjTax,
            sign * absAmount,
            reason
                ? `Điều chỉnh ${isDecrease ? 'giảm' : 'tăng'} do đổi món: ${String(reason).slice(0, 180)}`
                : null,
            JSON.stringify(swapItemsJson),
        ]
    );
    return ins.rows[0];
}

/**
 * Claim batch Outbox trong Tx 1 ngắn (chuyển sang ISSUING + tải tenantConfig), nhả Tx trước khi gọi HTTP.
 */
async function claimPendingEInvoicesBatch(client, { tenantId, limit = 20 } = {}) {
    const tId = String(tenantId || '').trim();
    if (!tId) {
        throw Object.assign(new Error('Thiếu TenantId hợp lệ!'), { statusCode: 401, code: 'MISSING_TENANT_CONTEXT' });
    }
    const safeLimit = Math.max(1, Math.min(100, Number(limit || 20)));
    const tenantConfig = await loadTenantEInvoiceConfig(client, tId);
    const rowsRes = await client.query(
        `SELECT e.*,
                p.invoice_number AS parent_invoice_number
           FROM public.einvoices e
           LEFT JOIN public.einvoices p
             ON p.id = e.parent_einvoice_id AND p.tenant_id = e.tenant_id
          WHERE e.tenant_id = $1
            AND (
                e.status IN ('QUEUED', 'FAILED')
                OR (
                    e.status = 'ISSUING'
                    AND e.issuing_started_at IS NOT NULL
                    AND e.issuing_started_at < now() - interval '2 minutes'
                )
            )
            AND (e.next_retry_at IS NULL OR e.next_retry_at <= now())
          ORDER BY e.created_at ASC
          LIMIT $2
          FOR UPDATE OF e SKIP LOCKED`,
        [tId, safeLimit]
    );

    if (rowsRes.rows.length > 0) {
        const ids = rowsRes.rows.map((r) => r.id);
        await client.query(
            `UPDATE public.einvoices
                SET status = 'ISSUING',
                    issuing_started_at = now()
              WHERE id = ANY($1::bigint[]) AND tenant_id = $2`,
            [ids, tId]
        );
    }

    return { items: rowsRes.rows, tenantConfig };
}

/**
 * Outbox Worker: xử lý các bản ghi einvoices ở trạng thái QUEUED / FAILED đến hạn retry.
 */
async function processPendingEInvoices(client, { tenantId = 'DEFAULT', limit = 20, providerOverride = null } = {}) {
    const { items, tenantConfig } = await claimPendingEInvoicesBatch(client, { tenantId, limit });
    const processed = [];
    for (const row of items) {
        const updated = await dispatchSingleEInvoice(client, row, providerOverride, tenantConfig);
        processed.push(updated);
    }
    return processed;
}

module.exports = {
    DEFAULT_TAX_CATEGORIES,
    calculateMixedRateVietnamTax,
    maskPhoneForRole,
    generateEInvoiceLookupCode,
    maskSecretHint,
    loadTenantEInvoiceConfig,
    upsertTenantEInvoiceConfig,
    loadTenantTaxCategoryMap,
    applyMixedRateTaxToOrder,
    EInvoiceProviderAdapter,
    MisaMeInvoiceAdapter,
    ViettelSInvoiceAdapter,
    MockEInvoiceAdapter,
    getEInvoiceAdapter,
    claimEInvoiceForOrder,
    claimPendingEInvoicesBatch,
    dispatchEInvoiceHttpOutsideTx,
    dispatchSingleEInvoice,
    finalizeEInvoiceDispatch,
    issueEInvoiceForOrder,
    createAdjustmentDecreaseOnRefund,
    createAdjustmentForItemSwap,
    processPendingEInvoices,
};
