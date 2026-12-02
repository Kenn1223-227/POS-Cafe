const {
    DEFAULT_TAX_CATEGORIES,
    maskSecretHint,
    loadTenantEInvoiceConfig,
    upsertTenantEInvoiceConfig,
    claimEInvoiceForOrder,
    claimPendingEInvoicesBatch,
    dispatchEInvoiceHttpOutsideTx,
    finalizeEInvoiceDispatch,
} = require('./vnTaxAndEInvoiceService');

const publicEinvRateBuckets = new Map();
function checkPublicEInvoiceRateLimit(key, maxHits, windowMs = 60 * 1000) {
    const now = Date.now();
    const entry = publicEinvRateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
        publicEinvRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, remaining: maxHits - 1, retryAfterSec: 0 };
    }
    if (entry.count >= maxHits) {
        return {
            allowed: false,
            remaining: 0,
            retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        };
    }
    entry.count += 1;
    return { allowed: true, remaining: Math.max(0, maxHits - entry.count), retryAfterSec: 0 };
}
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of publicEinvRateBuckets) {
        if (v.resetAt <= now) publicEinvRateBuckets.delete(k);
    }
}, 5 * 60 * 1000).unref();

function getClientIp(req) {
    return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

function isValidIsoDateOnly(val) {
    const s = String(val || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
        dt.getUTCFullYear() === y &&
        dt.getUTCMonth() === m - 1 &&
        dt.getUTCDate() === d
    );
}

function registerEInvoiceRoutes(app, deps) {
    const {
        pool,
        chayGiaoDich,
        kiemTraToken,
        choPhepVaiTro,
        yeuCauTinhNang,
        layTenantId,
        layChiNhanhHienTai,
    } = deps;
    const gateEInvoice = typeof yeuCauTinhNang === 'function' ? yeuCauTinhNang('einvoice') : (_req, _res, next) => next();

    // 1. Danh mục nhóm thuế VAT của Tenant
    app.get('/api/tax/categories', kiemTraToken, async (req, res) => {
        const tenantId = layTenantId(req);
        try {
            const rows = await chayGiaoDich(async (client) => {
                const r = await client.query(
                    `SELECT id, code, name, vat_rate, is_kct, effective_from, effective_to, is_default
                       FROM public.tax_categories
                      WHERE tenant_id = $1
                      ORDER BY is_default DESC, vat_rate ASC, effective_from DESC`,
                    [tenantId]
                );
                return r.rows;
            }, tenantId);
            return res.json({
                categories: rows.length > 0 ? rows : Object.values(DEFAULT_TAX_CATEGORIES),
                defaults: Object.values(DEFAULT_TAX_CATEGORIES),
            });
        } catch (err) {
            return res.status(500).json({ message: 'Lỗi đọc danh mục thuế VAT', error: err.message });
        }
    });

    app.post('/api/tax/categories', kiemTraToken, choPhepVaiTro(1), async (req, res) => {
        const tenantId = layTenantId(req);
        const {
            code,
            name,
            vatRate,
            isKct = false,
            effectiveFrom = null,
            effectiveTo = null,
            isDefault = false,
        } = req.body || {};

        const cleanCode = String(code || '').trim().toUpperCase();
        const cleanName = String(name || '').trim();
        const kctBool = Boolean(isKct);
        const rateNum = vatRate === undefined || vatRate === null || vatRate === '' ? (kctBool ? 0 : NaN) : Number(vatRate);

        if (!cleanCode || !cleanName) {
            return res.status(400).json({ message: 'Thiếu mã nhóm thuế (code) hoặc tên nhóm thuế (name)!' });
        }
        if (kctBool && rateNum !== 0) {
            return res.status(400).json({ message: 'Nhóm không chịu thuế (KCT) bắt buộc có thuế suất vatRate = 0!' });
        }
        if (![0, 5, 8, 10].includes(rateNum)) {
            return res.status(400).json({ message: 'Thuế suất VAT Việt Nam hợp lệ chỉ thuộc: 0, 5, 8, 10!' });
        }

        const cleanFrom =
            effectiveFrom !== null && effectiveFrom !== undefined && String(effectiveFrom).trim() !== ''
                ? String(effectiveFrom).trim().slice(0, 10)
                : null;
        const cleanTo =
            effectiveTo !== null && effectiveTo !== undefined && String(effectiveTo).trim() !== ''
                ? String(effectiveTo).trim().slice(0, 10)
                : null;

        if (cleanFrom !== null && !isValidIsoDateOnly(cleanFrom)) {
            return res.status(400).json({ message: 'effectiveFrom phải là ngày hợp lệ định dạng YYYY-MM-DD!' });
        }
        if (cleanTo !== null && !isValidIsoDateOnly(cleanTo)) {
            return res.status(400).json({ message: 'effectiveTo phải là ngày hợp lệ định dạng YYYY-MM-DD!' });
        }
        if (cleanFrom && cleanTo && cleanTo < cleanFrom) {
            return res.status(400).json({ message: 'Ngày kết thúc hiệu lực (effectiveTo) phải >= effectiveFrom!' });
        }

        try {
            const saved = await chayGiaoDich(async (client) => {
                if (isDefault) {
                    await client.query(
                        `UPDATE public.tax_categories SET is_default = FALSE WHERE tenant_id = $1`,
                        [tenantId]
                    );
                }
                const ins = await client.query(
                    `INSERT INTO public.tax_categories
                        (tenant_id, code, name, vat_rate, is_kct, effective_from, effective_to, is_default)
                     VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), $7::date, $8)
                     ON CONFLICT (tenant_id, code, effective_from) DO UPDATE
                         SET name = EXCLUDED.name,
                             vat_rate = EXCLUDED.vat_rate,
                             is_kct = EXCLUDED.is_kct,
                             effective_to = EXCLUDED.effective_to,
                             is_default = EXCLUDED.is_default
                     RETURNING *`,
                    [
                        tenantId,
                        cleanCode,
                        cleanName,
                        rateNum,
                        Boolean(isKct),
                        effectiveFrom,
                        effectiveTo,
                        Boolean(isDefault),
                    ]
                );
                return ins.rows[0];
            }, tenantId);
            return res.status(201).json({ message: 'Lưu nhóm thuế VAT thành công!', category: saved });
        } catch (err) {
            return res.status(500).json({ message: 'Lỗi lưu nhóm thuế VAT', error: err.message });
        }
    });

    // 2. Danh sách HĐĐT nội bộ
    app.get('/api/einvoices', kiemTraToken, choPhepVaiTro(1, 4), gateEInvoice, async (req, res) => {
        const tenantId = layTenantId(req);
        const status = req.query.status ? String(req.query.status).toUpperCase() : null;
        const limit = Math.max(1, Math.min(200, Number(req.query.limit || 50)));
        try {
            const rows = await chayGiaoDich(async (client) => {
                const r = await client.query(
                    `SELECT *
                       FROM public.einvoices
                      WHERE tenant_id = $1
                        AND ($2::text IS NULL OR status = $2)
                      ORDER BY created_at DESC
                      LIMIT $3`,
                    [tenantId, status, limit]
                );
                return r.rows;
            }, tenantId);
            return res.json({ einvoices: rows });
        } catch (err) {
            return res.status(500).json({ message: 'Lỗi tải danh sách hóa đơn điện tử', error: err.message });
        }
    });

    // 2B. Cấu hình nhà cung cấp & MST HĐĐT riêng theo từng Tenant (AES-256-GCM + FORCE RLS)
    app.get('/api/einvoices/config', kiemTraToken, choPhepVaiTro(1), gateEInvoice, async (req, res) => {
        const tenantId = layTenantId(req);
        try {
            const cfg = await chayGiaoDich(async (client) => loadTenantEInvoiceConfig(client, tenantId), tenantId);
            return res.json({
                config: {
                    tenantId: cfg.tenantId,
                    provider: cfg.provider,
                    taxCode: cfg.taxCode || '',
                    invoiceSeries: cfg.invoiceSeries || '',
                    templateCode: cfg.templateCode || '',
                    apiBaseUrl: cfg.baseUrl || '',
                    appId: cfg.appId || '',
                    username: cfg.username || '',
                    hasPassword: Boolean(cfg.password),
                    hasToken: Boolean(cfg.token),
                    tokenHint: maskSecretHint(cfg.token),
                    configuredInDb: Boolean(cfg.configuredInDb),
                    updatedAt: cfg.updatedAt,
                },
            });
        } catch (err) {
            return res.status(err.statusCode || 500).json({ message: err.message || 'Lỗi đọc cấu hình HĐĐT' });
        }
    });

    app.put('/api/einvoices/config', kiemTraToken, choPhepVaiTro(1), gateEInvoice, async (req, res) => {
        const tenantId = layTenantId(req);
        const {
            provider,
            taxCode,
            invoiceSeries,
            templateCode,
            apiBaseUrl,
            appId,
            username,
            password,
            token,
            isActive = true,
        } = req.body || {};

        try {
            const saved = await chayGiaoDich(async (client) => {
                return upsertTenantEInvoiceConfig(client, {
                    tenantId,
                    provider,
                    taxCode,
                    invoiceSeries,
                    templateCode,
                    apiBaseUrl,
                    appId,
                    username,
                    password,
                    token,
                    isActive,
                    updatedBy: req.user?.maNV || 'MANAGER',
                });
            }, tenantId);
            return res.json({ message: 'Lưu cấu hình HĐĐT riêng cho quán thành công!', config: saved });
        } catch (err) {
            return res.status(err.statusCode || 400).json({
                message: err.message || 'Lỗi lưu cấu hình HĐĐT',
                ...(err.code ? { code: err.code } : {}),
            });
        }
    });

    // 3. Phát hành HĐĐT cho 1 hóa đơn POS (Mô hình Outbox 2 pha: Tx 1 -> HTTP ngoài Tx -> Tx 2)
    app.post('/api/einvoices/:maHoaDon/issue', kiemTraToken, choPhepVaiTro(1, 4), gateEInvoice, async (req, res) => {
        const tenantId = layTenantId(req);
        const branchId = typeof layChiNhanhHienTai === 'function' ? layChiNhanhHienTai(req) : 'CN01';
        const { maHoaDon } = req.params;
        const {
            buyerTaxCode,
            buyerCompanyName,
            buyerAddress,
            buyerEmail,
            immediate = true,
        } = req.body || {};
        const requestedProvider =
            req.body?.provider !== undefined && req.body?.provider !== null
                ? String(req.body.provider).trim().toUpperCase()
                : '';

        try {
            // Pha 1 (DB Tx ngắn): Lock HoaDon, kiểm TrangThaiTT=1, chiếm trạng thái ISSUING & tải config Tenant
            const claim = await chayGiaoDich(async (client) => {
                if (requestedProvider) {
                    const currentCfg = await loadTenantEInvoiceConfig(client, tenantId);
                    if (requestedProvider !== currentCfg.provider) {
                        throw Object.assign(
                            new Error(`Không được phép ép đổi nhà cung cấp HĐĐT từ ${currentCfg.provider} sang ${requestedProvider}!`),
                            { statusCode: 403, code: 'PROVIDER_OVERRIDE_FORBIDDEN' }
                        );
                    }
                }
                return claimEInvoiceForOrder(client, {
                    tenantId,
                    branchId,
                    maHoaDon,
                    buyer: {
                        taxCode: buyerTaxCode,
                        companyName: buyerCompanyName,
                        address: buyerAddress,
                        email: buyerEmail,
                    },
                    immediate: Boolean(immediate),
                });
            }, tenantId);

            if (claim.alreadyIssued || !claim.shouldDispatch) {
                return res.json({
                    message: claim.alreadyIssued
                        ? 'Hóa đơn điện tử đã được phát hành trước đó!'
                        : 'Đã đưa yêu cầu xuất hóa đơn điện tử vào hàng đợi!',
                    alreadyIssued: Boolean(claim.alreadyIssued),
                    einvoice: claim.einvoice,
                });
            }

            // Pha 2 (NGOÀI DB Transaction): gọi HTTP tới MISA/Viettel không giữ lock hay connection DB
            const dispatchOutcome = await dispatchEInvoiceHttpOutsideTx(claim.einvoice, claim.tenantConfig, {
                parentInvoiceNumber: claim.parentInvoiceNumber,
                items: claim.items || claim.einvoice?.items_json || [],
            });

            // Pha 3 (DB Tx ngắn): cập nhật kết quả ISSUED hoặc FAILED
            const finalized = await chayGiaoDich(async (client) => {
                return finalizeEInvoiceDispatch(client, {
                    tenantId,
                    einvoiceRow: claim.einvoice,
                    dispatchOutcome,
                });
            }, tenantId);

            return res.json({ message: 'Đã xử lý phát hành hóa đơn điện tử!', einvoice: finalized });
        } catch (err) {
            return res.status(err.statusCode || 400).json({
                message: err.message || 'Lỗi phát hành hóa đơn điện tử',
                ...(err.code ? { code: err.code } : {}),
            });
        }
    });

    // 4. Chạy Outbox Worker xử lý hàng đợi phát hành / điều chỉnh HĐĐT (HTTP hoàn toàn ngoài DB Tx)
    app.post('/api/einvoices/process-queue', kiemTraToken, choPhepVaiTro(1), gateEInvoice, async (req, res) => {
        const tenantId = layTenantId(req);
        const { limit = 20 } = req.body || {};
        if (req.body?.provider !== undefined && req.body?.provider !== null && String(req.body.provider).trim() !== '') {
            return res.status(403).json({
                code: 'PROVIDER_OVERRIDE_FORBIDDEN',
                message: 'Không được phép truyền provider override khi chạy hàng đợi HĐĐT!',
            });
        }

        try {
            const { items, tenantConfig } = await chayGiaoDich(
                async (client) => claimPendingEInvoicesBatch(client, { tenantId, limit }),
                tenantId
            );

            const processed = [];
            for (const row of items) {
                const dispatchOutcome = await dispatchEInvoiceHttpOutsideTx(row, tenantConfig, {
                    parentInvoiceNumber: row.parent_invoice_number || null,
                    items: Array.isArray(row.items_json) ? row.items_json : [],
                });
                const updated = await chayGiaoDich(
                    async (client) =>
                        finalizeEInvoiceDispatch(client, {
                            tenantId,
                            einvoiceRow: row,
                            dispatchOutcome,
                        }),
                    tenantId
                );
                processed.push(updated);
            }

            return res.json({
                message: `Đã xử lý ${processed.length} hóa đơn điện tử trong hàng đợi`,
                count: processed.length,
                einvoices: processed,
            });
        } catch (err) {
            return res.status(err.statusCode || 500).json({
                message: 'Lỗi chạy hàng đợi HĐĐT',
                error: err.message,
                ...(err.code ? { code: err.code } : {}),
            });
        }
    });

    // 5. Public Self-Service E-Invoice QR Lookup (không cần JWT, dùng RPC SECURITY DEFINER + Rate Limit 30/phút/IP)
    app.get('/api/public/einvoice/:lookupCode', async (req, res) => {
        const clientIp = getClientIp(req);
        const rl = checkPublicEInvoiceRateLimit(`pub_get:${clientIp}`, 30, 60 * 1000);
        if (!rl.allowed) {
            res.set('Retry-After', String(rl.retryAfterSec));
            return res.status(429).json({
                code: 'PUBLIC_EINVOICE_RATE_LIMITED',
                message: `Quá nhiều lượt tra cứu HĐĐT. Vui lòng thử lại sau ${rl.retryAfterSec} giây!`,
                retryAfterSec: rl.retryAfterSec,
            });
        }

        const lookupCode = String(req.params.lookupCode || '').trim().toUpperCase();
        if (!lookupCode) {
            return res.status(400).json({ message: 'Thiếu mã tra cứu hóa đơn!' });
        }
        try {
            const r = await pool.query(`SELECT * FROM public.fn_public_lookup_einvoice($1)`, [lookupCode]);
            if (r.rows.length === 0) {
                return res.status(404).json({ message: 'Không tìm thấy hóa đơn khớp mã tra cứu!' });
            }
            return res.json({ einvoice: r.rows[0] });
        } catch (err) {
            return res.status(500).json({ message: 'Lỗi tra cứu hóa đơn điện tử', error: err.message });
        }
    });

    // 6. Public Self-Service E-Invoice Request (không cần JWT, Rate Limit 10/phút/IP & 5/phút/lookupCode)
    app.post('/api/public/einvoice/request', async (req, res) => {
        const clientIp = getClientIp(req);
        const cleanCode = String(req.body?.lookupCode || '').trim().toUpperCase();

        const rlIp = checkPublicEInvoiceRateLimit(`pub_req_ip:${clientIp}`, 10, 60 * 1000);
        if (!rlIp.allowed) {
            res.set('Retry-After', String(rlIp.retryAfterSec));
            return res.status(429).json({
                code: 'PUBLIC_EINVOICE_RATE_LIMITED',
                message: `Quá nhiều yêu cầu xuất HĐĐT từ IP của bạn. Vui lòng thử lại sau ${rlIp.retryAfterSec} giây!`,
                retryAfterSec: rlIp.retryAfterSec,
            });
        }
        if (cleanCode) {
            const rlCode = checkPublicEInvoiceRateLimit(`pub_req_code:${clientIp}:${cleanCode}`, 5, 60 * 1000);
            if (!rlCode.allowed) {
                res.set('Retry-After', String(rlCode.retryAfterSec));
                return res.status(429).json({
                    code: 'PUBLIC_EINVOICE_RATE_LIMITED',
                    message: `Quá nhiều yêu cầu cho mã tra cứu này. Vui lòng thử lại sau ${rlCode.retryAfterSec} giây!`,
                    retryAfterSec: rlCode.retryAfterSec,
                });
            }
        }

        const {
            buyerTaxCode = '',
            buyerCompanyName = '',
            buyerAddress = '',
            buyerEmail = '',
        } = req.body || {};

        if (!cleanCode) {
            return res.status(400).json({ message: 'Vui lòng cung cấp mã tra cứu hóa đơn (lookupCode)!' });
        }
        if (!String(buyerCompanyName || '').trim() && !String(buyerTaxCode || '').trim()) {
            return res.status(400).json({ message: 'Vui lòng nhập tên đơn vị hoặc mã số thuế!' });
        }

        try {
            const r = await pool.query(
                `SELECT * FROM public.fn_public_request_einvoice($1, $2, $3, $4, $5)`,
                [cleanCode, buyerTaxCode, buyerCompanyName, buyerAddress, buyerEmail]
            );
            return res.json({
                message: r.rows[0]?.already_issued
                    ? 'Hóa đơn điện tử đã được phát hành trước đó!'
                    : 'Đã tiếp nhận yêu cầu xuất hóa đơn điện tử vào hàng đợi phát hành!',
                einvoice: r.rows[0] || null,
            });
        } catch (err) {
            return res.status(400).json({ message: err.message || 'Không thể tiếp nhận yêu cầu xuất HĐĐT' });
        }
    });
}

module.exports = { registerEInvoiceRoutes };
