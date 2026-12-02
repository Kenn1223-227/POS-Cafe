'use strict';

const crypto = require('crypto');

const VALID_CHANNELS = new Set(['DINE_IN', 'TAKEAWAY', 'GRABFOOD', 'SHOPEEFOOD', 'BEFOOD', 'VIP']);
const VALID_BLOCK_MINUTES = new Set([1, 5, 10, 15, 30, 60]);

class PriceBookZnsError extends Error {
    constructor(status, message, code = 'PRICEBOOK_ZNS_ERROR', details = null) {
        super(message);
        this.name = 'PriceBookZnsError';
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

function roundMoney(v) {
    return Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
}

// =============================================================================
// 1. PRICE BOOKS ĐA KÊNH (PURE RESOLVER + DB CRUD)
// =============================================================================

/**
 * Hàm thuần chọn giá hiệu lực theo thứ tự ưu tiên:
 *  1) Price Book riêng chi nhánh > Price Book toàn chuỗi (branchId == null)
 *  2) priority cao nhất trong khung thời gian hiệu lực [effectiveFrom, effectiveTo]
 *  3) Fallback basePrice
 */
function resolveEffectivePrice({
    basePrice,
    priceBookEntries = [],
    channel = 'DINE_IN',
    branchId = null,
    kichThuoc = 'ALL',
    atTime = null,
}) {
    const cleanChannel = String(channel || 'DINE_IN').trim().toUpperCase();
    const cleanBranch = branchId ? String(branchId).trim() : null;
    const cleanSize = String(kichThuoc || 'ALL').trim().toUpperCase() || 'ALL';
    let atMs = Date.now();
    if (atTime !== null && atTime !== undefined && String(atTime).trim() !== '') {
        atMs = new Date(atTime).getTime();
        if (!Number.isFinite(atMs)) {
            throw new PriceBookZnsError(400, 'Thời điểm áp dụng bảng giá (atTime) không hợp lệ!', 'INVALID_AT_TIME');
        }
    }
    const fallback = roundMoney(basePrice);

    const eligible = [];
    for (const raw of Array.isArray(priceBookEntries) ? priceBookEntries : []) {
        if (!raw) continue;
        const isActive = raw.isActive ?? raw.is_active;
        if (isActive === false) continue;

        const entryChannel = String(raw.channel || '').trim().toUpperCase();
        if (entryChannel !== cleanChannel) continue;

        const entryBranch = raw.branchId ?? raw.branch_id ?? null;
        if (entryBranch && (!cleanBranch || String(entryBranch).trim() !== cleanBranch)) {
            continue;
        }

        const entrySize = String(raw.kichThuoc ?? raw.kich_thuoc ?? raw.size ?? 'ALL').trim().toUpperCase() || 'ALL';
        if (cleanSize === 'ALL') {
            if (entrySize !== 'ALL') continue;
        } else if (entrySize !== 'ALL' && entrySize !== cleanSize) {
            continue;
        }

        const effFrom = raw.effectiveFrom ?? raw.effective_from ?? null;
        const effTo = raw.effectiveTo ?? raw.effective_to ?? null;
        if (effFrom && atMs < new Date(effFrom).getTime()) continue;
        if (effTo && atMs > new Date(effTo).getTime()) continue;

        const overridePrice = Number(raw.overridePrice ?? raw.override_price);
        if (!Number.isFinite(overridePrice) || overridePrice < 0) continue;

        eligible.push({
            ...raw,
            _branchSpecific: entryBranch ? 1 : 0,
            _sizeSpecific: entrySize !== 'ALL' && entrySize === cleanSize ? 1 : 0,
            _priority: Number(raw.priority ?? 10),
            _overridePrice: roundMoney(overridePrice),
            _entrySize: entrySize,
        });
    }

    if (eligible.length === 0) {
        return {
            effectivePrice: fallback,
            matchedPriceBook: null,
            source: 'BASE_PRICE',
        };
    }

    eligible.sort((a, b) => {
        if (b._branchSpecific !== a._branchSpecific) return b._branchSpecific - a._branchSpecific;
        if (b._sizeSpecific !== a._sizeSpecific) return b._sizeSpecific - a._sizeSpecific;
        return b._priority - a._priority;
    });

    const winner = eligible[0];
    return {
        effectivePrice: winner._overridePrice,
        matchedPriceBook: {
            id: winner.id ?? winner.price_book_id ?? null,
            code: winner.code ?? null,
            name: winner.name ?? null,
            channel: cleanChannel,
            kichThuoc: winner._entrySize,
            branchId: winner.branchId ?? winner.branch_id ?? null,
            priority: winner._priority,
        },
        source: 'PRICE_BOOK',
    };
}

async function createPriceBook(client, {
    tenantId,
    branchId = null,
    code,
    name,
    channel,
    priority = 10,
    effectiveFrom = null,
    effectiveTo = null,
    isActive = true,
    items = [],
}) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const cleanName = String(name || '').trim();
    const cleanChannel = String(channel || '').trim().toUpperCase();

    if (!cleanCode || !cleanName) {
        throw new PriceBookZnsError(400, 'Thiếu mã bảng giá (code) hoặc tên bảng giá (name)!', 'INVALID_INPUT');
    }
    if (!VALID_CHANNELS.has(cleanChannel)) {
        throw new PriceBookZnsError(400, 'Kênh bảng giá phải thuộc DINE_IN, TAKEAWAY, GRABFOOD, SHOPEEFOOD, BEFOOD, VIP!', 'INVALID_CHANNEL');
    }

    let book;
    try {
        const res = await client.query(
            `INSERT INTO public.price_books
                (tenant_id, branch_id, code, name, channel, priority, effective_from, effective_to, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9)
             RETURNING *`,
            [
                String(tenantId),
                branchId ? String(branchId).trim() : null,
                cleanCode,
                cleanName,
                cleanChannel,
                Number(priority ?? 10),
                effectiveFrom || null,
                effectiveTo || null,
                Boolean(isActive),
            ]
        );
        book = res.rows[0];
    } catch (err) {
        if (err && err.code === '23505') {
            throw new PriceBookZnsError(409, `Mã bảng giá ${cleanCode} đã tồn tại!`, 'DUPLICATE_PRICE_BOOK_CODE');
        }
        throw err;
    }

    const parsedItems = [];
    for (const it of Array.isArray(items) ? items : []) {
        const maSp = String(it?.maSp ?? it?.ma_sp ?? '').trim();
        const rawPrice = it?.overridePrice ?? it?.override_price;
        const price = roundMoney(rawPrice);
        const kichThuoc = String(it?.kichThuoc ?? it?.kich_thuoc ?? it?.size ?? 'ALL').trim().toUpperCase() || 'ALL';
        if (!maSp || rawPrice === undefined || rawPrice === null || !Number.isFinite(Number(rawPrice)) || price < 0) {
            throw new PriceBookZnsError(
                400,
                `Dòng bảng giá không hợp lệ (maSp=${maSp || 'trống'}, overridePrice=${rawPrice})!`,
                'INVALID_PRICE_BOOK_ITEM'
            );
        }
        parsedItems.push({ maSp, kichThuoc, price });
    }

    const savedItems = [];
    for (const item of parsedItems) {
        const r = await client.query(
            `INSERT INTO public.price_book_items (tenant_id, price_book_id, ma_sp, kich_thuoc, override_price)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (price_book_id, ma_sp, kich_thuoc) DO UPDATE
                 SET override_price = EXCLUDED.override_price, updated_at = now()
             RETURNING *`,
            [String(tenantId), book.id, item.maSp, item.kichThuoc, item.price]
        );
        savedItems.push(r.rows[0]);
    }

    return { priceBook: book, items: savedItems };
}

async function upsertPriceBookItems(client, { tenantId, priceBookId, items = [] }) {
    const check = await client.query(
        `SELECT id FROM public.price_books WHERE id = $1 AND tenant_id = $2`,
        [Number(priceBookId), String(tenantId)]
    );
    if (check.rows.length === 0) {
        throw new PriceBookZnsError(404, 'Không tìm thấy bảng giá!', 'PRICE_BOOK_NOT_FOUND');
    }

    const parsedItems = [];
    for (const it of Array.isArray(items) ? items : []) {
        const maSp = String(it?.maSp ?? it?.ma_sp ?? '').trim();
        const rawPrice = it?.overridePrice ?? it?.override_price;
        const price = roundMoney(rawPrice);
        const kichThuoc = String(it?.kichThuoc ?? it?.kich_thuoc ?? it?.size ?? 'ALL').trim().toUpperCase() || 'ALL';
        if (!maSp || rawPrice === undefined || rawPrice === null || !Number.isFinite(Number(rawPrice)) || price < 0) {
            throw new PriceBookZnsError(
                400,
                `Dòng bảng giá không hợp lệ (maSp=${maSp || 'trống'}, overridePrice=${rawPrice})!`,
                'INVALID_PRICE_BOOK_ITEM'
            );
        }
        parsedItems.push({ maSp, kichThuoc, price });
    }

    const saved = [];
    for (const item of parsedItems) {
        const r = await client.query(
            `INSERT INTO public.price_book_items (tenant_id, price_book_id, ma_sp, kich_thuoc, override_price)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (price_book_id, ma_sp, kich_thuoc) DO UPDATE
                 SET override_price = EXCLUDED.override_price, updated_at = now()
             RETURNING *`,
            [String(tenantId), Number(priceBookId), item.maSp, item.kichThuoc, item.price]
        );
        saved.push(r.rows[0]);
    }
    return saved;
}

async function listPriceBooks(client, { tenantId, channel = null }) {
    const cleanChannel = channel ? String(channel).trim().toUpperCase() : null;
    const booksRes = await client.query(
        `SELECT *
           FROM public.price_books
          WHERE tenant_id = $1
            AND ($2::text IS NULL OR channel = $2)
          ORDER BY priority DESC, id DESC`,
        [String(tenantId), cleanChannel]
    );
    const itemsRes = await client.query(
        `SELECT *
           FROM public.price_book_items
          WHERE tenant_id = $1
          ORDER BY id ASC`,
        [String(tenantId)]
    );
    const itemsByBook = new Map();
    for (const it of itemsRes.rows) {
        const list = itemsByBook.get(it.price_book_id) || [];
        list.push(it);
        itemsByBook.set(it.price_book_id, list);
    }
    return booksRes.rows.map((b) => ({ ...b, items: itemsByBook.get(b.id) || [] }));
}

async function resolveProductPriceFromDb(client, {
    tenantId,
    maSp,
    basePrice = 0,
    channel = 'DINE_IN',
    branchId = null,
    kichThuoc = 'ALL',
    atTime = null,
}) {
    const res = await client.query(
        `SELECT pb.id, pb.code, pb.name, pb.channel, pb.branch_id, pb.priority,
                pb.effective_from, pb.effective_to, pb.is_active,
                pbi.override_price, COALESCE(pbi.kich_thuoc, 'ALL') AS kich_thuoc
           FROM public.price_book_items pbi
           JOIN public.price_books pb ON pb.id = pbi.price_book_id
          WHERE pbi.tenant_id = $1
            AND pb.tenant_id = $1
            AND pbi.ma_sp = $2
            AND pb.is_active = TRUE`,
        [String(tenantId), String(maSp)]
    );
    return resolveEffectivePrice({
        basePrice,
        priceBookEntries: res.rows,
        channel,
        branchId,
        kichThuoc,
        atTime,
    });
}

// =============================================================================
// 2. ZALO ZNS OUTBOX WORKER THẬT (TUÂN THỦ NĐ 13/2023 + LIVE / MOCK MODE)
// =============================================================================

function getZnsEncryptionKey() {
    const rawKey = String(process.env.DATA_ENCRYPTION_KEY || process.env.JWT_SECRET || 'cafe_pos_default_enc_key');
    return crypto.createHash('sha256').update(rawKey, 'utf8').digest();
}

function encryptZnsSecret(plainText) {
    const text = String(plainText || '').trim();
    if (!text) return null;
    const key = getZnsEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptZnsSecret(cipherText) {
    const raw = String(cipherText || '').trim();
    if (!raw) return '';
    if (!raw.startsWith('enc:v1:')) return raw;
    try {
        const [, , ivHex, tagHex, dataHex] = raw.split(':');
        if (!ivHex || !tagHex || !dataHex) return '';
        const key = getZnsEncryptionKey();
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
        decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
        const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return '';
    }
}

async function loadTenantZnsConfig(client, tenantId) {
    const cleanTenant = String(tenantId || '').trim();
    if (!cleanTenant) {
        throw new PriceBookZnsError(401, 'Thiếu TenantId hợp lệ cho Zalo ZNS!', 'MISSING_TENANT_CONTEXT');
    }

    await client.query('SAVEPOINT sp_load_zns_cfg');
    try {
        const res = await client.query(
            `SELECT tenant_id, provider_mode, oa_id, app_id, access_token_enc, refresh_token_enc, secret_key_enc, updated_at
               FROM public.tenant_zns_configs
              WHERE tenant_id = $1::varchar
              LIMIT 1`,
            [cleanTenant]
        );
        await client.query('RELEASE SAVEPOINT sp_load_zns_cfg');
        if (res.rows.length > 0) {
            const r = res.rows[0];
            return {
                tenantId: r.tenant_id,
                providerMode: String(r.provider_mode || 'mock').toLowerCase(),
                oaId: r.oa_id || '',
                appId: r.app_id || '',
                accessToken: decryptZnsSecret(r.access_token_enc),
                refreshToken: decryptZnsSecret(r.refresh_token_enc),
                secretKey: decryptZnsSecret(r.secret_key_enc),
                configuredInDb: true,
                updatedAt: r.updated_at,
            };
        }
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_load_zns_cfg').catch(() => {});
    }

    // Không dùng chung ZNS_ACCESS_TOKEN giữa các Tenant khác nhau
    const isDefaultTenant = cleanTenant === 'DEFAULT';
    return {
        tenantId: cleanTenant,
        providerMode: String(process.env.ZNS_PROVIDER_MODE || 'mock').toLowerCase(),
        oaId: '',
        appId: '',
        accessToken: isDefaultTenant ? String(process.env.ZNS_ACCESS_TOKEN || '') : '',
        refreshToken: '',
        secretKey: '',
        configuredInDb: false,
        updatedAt: null,
    };
}

async function upsertTenantZnsConfig(client, { tenantId, providerMode = 'mock', oaId = null, appId = null, accessToken = null, refreshToken = null, secretKey = null }) {
    const cleanTenant = String(tenantId || '').trim();
    if (!cleanTenant) {
        throw new PriceBookZnsError(401, 'Thiếu TenantId hợp lệ!', 'MISSING_TENANT_CONTEXT');
    }
    const mode = ['mock', 'live'].includes(String(providerMode || 'mock').trim().toLowerCase())
        ? String(providerMode).trim().toLowerCase()
        : 'mock';

    const existing = await client.query(
        `SELECT access_token_enc, refresh_token_enc, secret_key_enc FROM public.tenant_zns_configs WHERE tenant_id = $1`,
        [cleanTenant]
    );
    const prev = existing.rows[0] || {};
    const encAccess = accessToken !== undefined && accessToken !== null && String(accessToken).trim() !== ''
        ? encryptZnsSecret(accessToken)
        : prev.access_token_enc || null;
    const encRefresh = refreshToken !== undefined && refreshToken !== null && String(refreshToken).trim() !== ''
        ? encryptZnsSecret(refreshToken)
        : prev.refresh_token_enc || null;
    const encSecret = secretKey !== undefined && secretKey !== null && String(secretKey).trim() !== ''
        ? encryptZnsSecret(secretKey)
        : prev.secret_key_enc || null;

    const up = await client.query(
        `INSERT INTO public.tenant_zns_configs
            (tenant_id, provider_mode, oa_id, app_id, access_token_enc, refresh_token_enc, secret_key_enc, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (tenant_id) DO UPDATE
             SET provider_mode = EXCLUDED.provider_mode,
                 oa_id = COALESCE(EXCLUDED.oa_id, public.tenant_zns_configs.oa_id),
                 app_id = COALESCE(EXCLUDED.app_id, public.tenant_zns_configs.app_id),
                 access_token_enc = EXCLUDED.access_token_enc,
                 refresh_token_enc = EXCLUDED.refresh_token_enc,
                 secret_key_enc = EXCLUDED.secret_key_enc,
                 updated_at = now()
         RETURNING tenant_id, provider_mode, oa_id, app_id, updated_at`,
        [cleanTenant, mode, oaId ? String(oaId).trim() : null, appId ? String(appId).trim() : null, encAccess, encRefresh, encSecret]
    );
    return up.rows[0];
}

async function hasCustomerZnsConsent(client, { tenantId, maKh = null, phone = null, purpose = 'ZNS_RECEIPT' }) {
    const cleanTenant = String(tenantId);
    const cleanPurpose = String(purpose || 'ZNS_RECEIPT').trim().toUpperCase();

    // Không bao giờ gửi ZNS cho khách đã ẩn danh PII (NĐ 13/2023)
    if (maKh || phone) {
        const anonCheck = await client.query(
            `SELECT anonymized_at,
                    COALESCE((to_jsonb(kh)->>'zalooptin')::boolean, FALSE) AS zalo_opt_in,
                    COALESCE((to_jsonb(kh)->>'marketingoptin')::boolean, FALSE) AS marketing_opt_in
               FROM public.khachhang kh
              WHERE COALESCE(kh.tenantid, 'DEFAULT') = $1
                AND (
                    ($2::text IS NOT NULL AND kh.makh = $2)
                    OR ($3::text IS NOT NULL AND kh.sodienthoai = $3)
                )
              LIMIT 1`,
            [cleanTenant, maKh ? String(maKh) : null, phone ? String(phone) : null]
        );
        if (anonCheck.rows.length > 0 && anonCheck.rows[0].anonymized_at) {
            return false;
        }
    }

    // 1. Kiểm tra log đồng thuận mới nhất theo đúng purpose tách biệt (NĐ 13/2023)
    if (maKh || phone) {
        await client.query('SAVEPOINT sp_zns_consent_log');
        try {
            const logRes = await client.query(
                `SELECT l.granted
                   FROM public.customer_consent_logs l
                  WHERE l.tenant_id = $1
                    AND l.purpose = $2
                    AND (
                        ($3::text IS NOT NULL AND l.ma_kh = $3)
                        OR (
                            $3::text IS NULL
                            AND $4::text IS NOT NULL
                            AND l.ma_kh IN (
                                SELECT kh.makh
                                  FROM public.khachhang kh
                                 WHERE COALESCE(kh.tenantid, 'DEFAULT') = $1
                                   AND kh.sodienthoai = $4
                            )
                        )
                    )
                  ORDER BY l.created_at DESC, l.id DESC
                  LIMIT 1`,
                [cleanTenant, cleanPurpose, maKh ? String(maKh) : null, phone ? String(phone) : null]
            );
            await client.query('RELEASE SAVEPOINT sp_zns_consent_log');
            if (logRes.rows.length > 0) {
                return Boolean(logRes.rows[0].granted);
            }
        } catch {
            await client.query('ROLLBACK TO SAVEPOINT sp_zns_consent_log').catch(() => {});
        }
    }

    // 2. [FS-115 / A3-013] Không fallback sang khachhang.zalooptin mặc định; bắt buộc có log đồng thuận tường minh trong customer_consent_logs
    return false;
}

async function enqueueZnsMessage(client, {
    tenantId,
    maKh = null,
    phone,
    templateId = 'DEFAULT_RECEIPT',
    templateData = {},
    purpose = 'ZNS_RECEIPT',
}) {
    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone) {
        throw new PriceBookZnsError(400, 'Thiếu số điện thoại nhận Zalo ZNS (phone)!', 'MISSING_PHONE');
    }

    const consented = await hasCustomerZnsConsent(client, {
        tenantId,
        maKh,
        phone: cleanPhone,
        purpose,
    });
    if (!consented) {
        throw new PriceBookZnsError(
            403,
            `Khách hàng chưa có bản ghi đồng thuận Zalo ZNS hợp lệ cho mục đích ${String(purpose || 'ZNS_RECEIPT').toUpperCase()} theo NĐ 13/2023/NĐ-CP!`,
            'ZNS_CONSENT_REQUIRED'
        );
    }

    const res = await client.query(
        `INSERT INTO public.zalo_zns_outbox
            (tenant_id, ma_kh, phone, template_id, template_data, purpose, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'QUEUED')
         RETURNING *`,
        [
            String(tenantId),
            maKh ? String(maKh) : null,
            cleanPhone,
            String(templateId || 'DEFAULT_RECEIPT'),
            JSON.stringify(templateData || {}),
            String(purpose || 'ZNS_RECEIPT').toUpperCase(),
        ]
    );
    return res.rows[0];
}

async function sendViaZaloOpenApi({ phone, templateId, templateData, accessToken, tenantId = null, refreshAccessToken = null, fetchImpl = fetch }) {
    const apiUrl = process.env.ZNS_API_URL || 'https://business.openapi.zalo.me/message/template';
    const doSend = async (token) => {
        const resp = await fetchImpl(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                access_token: token,
            },
            body: JSON.stringify({
                phone,
                template_id: templateId,
                template_data: templateData || {},
                tracking_id: `zns_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            }),
        });
        const body = await resp.json().catch(() => ({}));
        return { ok: resp.ok && Number(body.error ?? 0) === 0, status: resp.status, body };
    };

    const isDefaultTenant = String(tenantId || '').trim() === 'DEFAULT';
    let token = String(accessToken || '').trim() || (isDefaultTenant ? String(process.env.ZNS_ACCESS_TOKEN || '').trim() : '');
    if (!token) {
        throw new Error(`Tenant ${tenantId || 'UNKNOWN'} chưa cấu hình ZNS_ACCESS_TOKEN riêng cho chế độ live!`);
    }
    let result = await doSend(token);
    if (!result.ok && (result.status === 401 || Number(result.body?.error) === -216) && typeof refreshAccessToken === 'function') {
        token = await refreshAccessToken();
        result = await doSend(token);
    }
    if (!result.ok) {
        throw new Error(result.body?.message || `Zalo ZNS HTTP ${result.status}`);
    }
    return {
        providerMsgId: String(result.body?.data?.msg_id || `LIVE_ZNS_${Date.now()}`),
    };
}

/**
 * Pha 1 (DB Tx ngắn): Khóa batch hàng đợi ZNS (FOR UPDATE SKIP LOCKED), kiểm tra đồng thuận NĐ 13/2023
 * và lease trạng thái SENDING + tải cấu hình ZNS riêng từng Tenant trước khi nhả DB Transaction.
 */
async function claimZnsOutboxBatch(client, { tenantId, limit = 20 } = {}) {
    const cleanTenant = String(tenantId || '').trim();
    if (!cleanTenant) {
        throw new PriceBookZnsError(401, 'Thiếu TenantId hợp lệ!', 'MISSING_TENANT_CONTEXT');
    }
    const znsConfig = await loadTenantZnsConfig(client, cleanTenant);
    const batchLimit = Math.max(1, Math.min(100, Number(limit || 20)));

    const rowsRes = await client.query(
        `SELECT *
           FROM public.zalo_zns_outbox
          WHERE COALESCE(NULLIF(tenant_id, ''), tenantid) = $1
            AND (
                status = 'QUEUED'
                OR (
                    status = 'SENDING'
                    AND sending_started_at IS NOT NULL
                    AND sending_started_at < now() - interval '2 minutes'
                )
            )
            AND (next_retry_at IS NULL OR next_retry_at <= now())
          ORDER BY created_at ASC, id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [cleanTenant, batchLimit]
    );

    const skippedResults = [];
    const dispatchable = [];

    for (const row of rowsRes.rows) {
        const consented = await hasCustomerZnsConsent(client, {
            tenantId: cleanTenant,
            maKh: row.ma_kh || row.makh,
            phone: row.phone || row.sodienthoai,
            purpose: row.purpose || row.loaitin || 'ZNS_RECEIPT',
        });

        if (!consented) {
            const upd = await client.query(
                `UPDATE public.zalo_zns_outbox
                    SET status = 'SKIPPED_NO_CONSENT',
                        sending_started_at = NULL,
                        last_error = 'ND13_NO_CONSENT'
                  WHERE id = $1
                  RETURNING *`,
                [row.id]
            );
            skippedResults.push(upd.rows[0]);
            continue;
        }

        const leased = await client.query(
            `UPDATE public.zalo_zns_outbox
                SET status = 'SENDING',
                    sending_started_at = now()
              WHERE id = $1
              RETURNING *`,
            [row.id]
        );
        dispatchable.push(leased.rows[0]);
    }

    return {
        znsConfig,
        skippedResults,
        dispatchable,
    };
}

/**
 * Pha 2 (Hoàn toàn NGOÀI DB Transaction): Gọi HTTP tới Zalo OpenAPI với token riêng của Tenant.
 */
async function dispatchZnsHttpOutsideTx(dispatchable = [], znsConfig = {}, { accessToken = null, refreshAccessToken = null, fetchImpl = fetch } = {}) {
    const mode = String(znsConfig.providerMode || 'mock').trim().toLowerCase();
    const resolvedAccessToken = String(accessToken || znsConfig.accessToken || '').trim();
    const tenantId = znsConfig.tenantId || null;

    const outcomes = [];
    for (const row of dispatchable) {
        try {
            let providerMsgId;
            if (mode === 'live') {
                const liveRes = await sendViaZaloOpenApi({
                    phone: row.phone || row.sodienthoai,
                    templateId: row.template_id || 'DEFAULT_RECEIPT',
                    templateData: row.template_data || row.noidung || {},
                    accessToken: resolvedAccessToken,
                    tenantId,
                    refreshAccessToken,
                    fetchImpl,
                });
                providerMsgId = liveRes.providerMsgId;
            } else {
                providerMsgId = `MOCK_ZNS_${row.id}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
            }
            outcomes.push({ row, ok: true, providerMsgId });
        } catch (err) {
            outcomes.push({ row, ok: false, errorMessage: String(err?.message || err).slice(0, 500) });
        }
    }
    return { mode, outcomes };
}

/**
 * Pha 3 (DB Tx ngắn): Chốt kết quả SENT hoặc FAILED/QUEUED (backoff) vào zalo_zns_outbox.
 */
async function finalizeZnsOutboxBatch(client, { tenantId, skippedResults = [], outcomes = [], mode = 'mock' } = {}) {
    const cleanTenant = String(tenantId || '').trim();
    const summary = {
        mode,
        processed: skippedResults.length + outcomes.length,
        sent: 0,
        skippedNoConsent: skippedResults.length,
        failed: 0,
        results: [...skippedResults],
    };

    for (const item of outcomes) {
        const { row, ok, providerMsgId, errorMessage } = item;
        if (ok) {
            const upd = await client.query(
                `UPDATE public.zalo_zns_outbox
                    SET status = 'SENT',
                        provider_msg_id = $2,
                        sending_started_at = NULL,
                        sent_at = now(),
                        last_error = NULL
                  WHERE id = $1
                    AND COALESCE(NULLIF(tenant_id, ''), tenantid) = $3
                  RETURNING *`,
                [row.id, providerMsgId, cleanTenant]
            );
            summary.sent += 1;
            summary.results.push(upd.rows[0]);
        } else {
            const nextRetryCount = Number(row.retry_count || 0) + 1;
            const backoffMinutes = Math.min(60, Math.pow(2, nextRetryCount));
            const nextStatus = nextRetryCount >= 5 ? 'FAILED' : 'QUEUED';
            const upd = await client.query(
                `UPDATE public.zalo_zns_outbox
                    SET status = $2,
                        retry_count = $3,
                        sending_started_at = NULL,
                        next_retry_at = now() + ($4::text || ' minutes')::interval,
                        last_error = $5
                  WHERE id = $1
                    AND COALESCE(NULLIF(tenant_id, ''), tenantid) = $6
                  RETURNING *`,
                [row.id, nextStatus, nextRetryCount, String(backoffMinutes), errorMessage || 'ZNS Error', cleanTenant]
            );
            summary.failed += 1;
            summary.results.push(upd.rows[0]);
        }
    }

    return summary;
}

async function processZnsOutboxBatch(client, {
    tenantId,
    limit = 20,
    accessToken = null,
    refreshAccessToken = null,
    fetchImpl = fetch,
}) {
    const claimed = await claimZnsOutboxBatch(client, { tenantId, limit });
    const dispatched = await dispatchZnsHttpOutsideTx(claimed.dispatchable, claimed.znsConfig, {
        accessToken,
        refreshAccessToken,
        fetchImpl,
    });
    return finalizeZnsOutboxBatch(client, {
        tenantId,
        skippedResults: claimed.skippedResults,
        outcomes: dispatched.outcomes,
        mode: dispatched.mode,
    });
}

// =============================================================================
// 3. BIDA TIME-BILLING ENGINE (CHÍNH XÁC TỪNG PHÚT + CAO ĐIỂM + BLOCK LÀM TRÒN)
// =============================================================================

function isPeakHour(hour, peakStartHour, peakEndHour) {
    if (peakStartHour === null || peakStartHour === undefined || peakEndHour === null || peakEndHour === undefined) {
        return false;
    }
    const start = Number(peakStartHour);
    const end = Number(peakEndHour);
    if (start === end) return false;
    if (start < end) {
        return hour >= start && hour < end;
    }
    // Khung qua nửa đêm (VD: 22 -> 02)
    return hour >= start || hour < end;
}

/**
 * Hàm thuần tính tiền phiên Bida:
 *  - Trừ sạch totalPausedSeconds (không bao giờ âm)
 *  - Tách chính xác từng phút giữa khung giờ thường và giờ cao điểm (theo giờ VN UTC+7)
 *  - Làm tròn lên theo billingBlockMinutes (1/5/10/15/30/60)
 *  - Tính tiền bằng số nguyên tránh lệch floating-point
 */
const DEFAULT_BIDA_HOURLY_RATE = 65000;

function computeMinutesForInterval(startMs, endMs, { peakStartHour, peakEndHour, tzOffsetMs }) {
    let normalMinutes = 0;
    let peakMinutes = 0;
    let lastMinuteWasPeak = false;
    const mins = Math.max(0, Math.ceil((endMs - startMs) / 60000));
    for (let m = 0; m < mins; m += 1) {
        const minuteTs = startMs + m * 60000;
        const localHour = new Date(minuteTs + tzOffsetMs).getUTCHours();
        const peak = isPeakHour(localHour, peakStartHour, peakEndHour);
        if (peak) {
            peakMinutes += 1;
        } else {
            normalMinutes += 1;
        }
        lastMinuteWasPeak = peak;
    }
    return { mins, normalMinutes, peakMinutes, lastMinuteWasPeak };
}

function calculateBidaSessionFee({
    startedAt,
    endedAt,
    totalPausedSeconds = 0,
    activeSegments = null,
    hourlyRate,
    peakHourlyRate = null,
    peakStartHour = 18,
    peakEndHour = 23,
    billingBlockMinutes = 15,
    timezoneOffsetHours = 7,
}) {
    const startMs = new Date(startedAt).getTime();
    const endMs = new Date(endedAt).getTime();
    const baseRate = Math.max(0, Number(hourlyRate || 0));
    const peakRate = peakHourlyRate !== null && peakHourlyRate !== undefined
        ? Math.max(0, Number(peakHourlyRate))
        : baseRate;
    const block = VALID_BLOCK_MINUTES.has(Number(billingBlockMinutes)) ? Number(billingBlockMinutes) : 15;
    const tzOffsetMs = Number(timezoneOffsetHours) * 3600 * 1000;

    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        return {
            rawMinutes: 0,
            pausedMinutes: 0,
            activeMinutes: 0,
            billedMinutes: 0,
            normalMinutes: 0,
            peakMinutes: 0,
            totalAmount: 0,
        };
    }

    const rawSeconds = Math.floor((endMs - startMs) / 1000);
    const validSegments = Array.isArray(activeSegments)
        ? activeSegments
              .map((seg) => {
                  const s = new Date(seg?.start ?? seg?.[0]).getTime();
                  const e = seg?.end ?? seg?.[1] ? new Date(seg.end ?? seg[1]).getTime() : endMs;
                  return { s, e: Math.min(endMs, e) };
              })
              .filter((seg) => Number.isFinite(seg.s) && Number.isFinite(seg.e) && seg.e > seg.s)
        : [];

    let activeSeconds = 0;
    let pausedSec = Math.max(0, Math.floor(Number(totalPausedSeconds || 0)));
    let normalMinutes = 0;
    let peakMinutes = 0;
    let lastMinuteWasPeak = false;

    if (validSegments.length > 0) {
        for (const seg of validSegments) {
            activeSeconds += Math.max(0, Math.floor((seg.e - seg.s) / 1000));
            const chunk = computeMinutesForInterval(seg.s, seg.e, { peakStartHour, peakEndHour, tzOffsetMs });
            normalMinutes += chunk.normalMinutes;
            peakMinutes += chunk.peakMinutes;
            if (chunk.mins > 0) lastMinuteWasPeak = chunk.lastMinuteWasPeak;
        }
        pausedSec = Math.max(0, rawSeconds - activeSeconds);
    } else {
        activeSeconds = Math.max(0, rawSeconds - pausedSec);
        const activeMinutesFallback = Math.ceil(activeSeconds / 60);
        for (let m = 0; m < activeMinutesFallback; m += 1) {
            const minuteTs = startMs + m * 60000;
            const localHour = new Date(minuteTs + tzOffsetMs).getUTCHours();
            const peak = isPeakHour(localHour, peakStartHour, peakEndHour);
            if (peak) peakMinutes += 1;
            else normalMinutes += 1;
            lastMinuteWasPeak = peak;
        }
    }

    if (activeSeconds === 0) {
        return {
            rawMinutes: Math.round(rawSeconds / 60),
            pausedMinutes: Math.round(pausedSec / 60),
            activeMinutes: 0,
            billedMinutes: 0,
            normalMinutes: 0,
            peakMinutes: 0,
            totalAmount: 0,
        };
    }

    const activeMinutes = normalMinutes + peakMinutes;
    const billedMinutes = Math.ceil(activeMinutes / block) * block;
    const extraRoundingMinutes = billedMinutes - activeMinutes;

    if (extraRoundingMinutes > 0) {
        if (lastMinuteWasPeak) {
            peakMinutes += extraRoundingMinutes;
        } else {
            normalMinutes += extraRoundingMinutes;
        }
    }

    // Nhân trước, chia 60 cuối cùng rồi Math.round để không bị lệch dấu phẩy động
    const totalAmount = Math.round((normalMinutes * baseRate + peakMinutes * peakRate) / 60);

    return {
        rawMinutes: Math.round(rawSeconds / 60),
        pausedMinutes: Math.round(pausedSec / 60),
        activeMinutes,
        billedMinutes,
        normalMinutes,
        peakMinutes,
        totalAmount: Math.max(0, totalAmount),
    };
}

async function startBidaSession(client, {
    tenantId,
    branchId = null,
    maBan,
    maHoaDon = null,
    hourlyRate = undefined,
    peakHourlyRate = null,
    peakStartHour = 18,
    peakEndHour = 23,
    billingBlockMinutes = 15,
    startedAt = null,
    createdBy = null,
    actorVaiTro = 1,
}) {
    const cleanBan = String(maBan || '').trim();
    if (!cleanBan) throw new PriceBookZnsError(400, 'Thiếu mã bàn (maBan)!', 'INVALID_TABLE');

    // [FS-077] Chặn Phục vụ / Thu ngân tự sửa giờ bắt đầu phiên Bida
    if (startedAt && Number(actorVaiTro) !== 1) {
        throw new PriceBookZnsError(403, 'Chỉ Quản lý mới được phép chỉnh sửa giờ bắt đầu (startedAt)!', 'FORBIDDEN_CUSTOM_TIME');
    }
    if (startedAt && !Number.isFinite(new Date(startedAt).getTime())) {
        throw new PriceBookZnsError(400, 'startedAt không hợp lệ!', 'INVALID_START_TIME');
    }

    // Đọc cấu hình giá từ bảng public.ban (không tin client tự gửi giá 0đ)
    let banConfig = null;
    await client.query('SAVEPOINT sp_bida_ban_cfg');
    try {
        const banRes = await client.query(
            `SELECT maban, branchid, bida_hourly_rate, bida_peak_hourly_rate,
                    bida_peak_start_hour, bida_peak_end_hour, bida_billing_block_minutes
               FROM public.ban
              WHERE maban = $1 AND COALESCE(tenantid, 'DEFAULT') = $2 AND daxoa = FALSE
              LIMIT 1`,
            [cleanBan, String(tenantId)]
        );
        await client.query('RELEASE SAVEPOINT sp_bida_ban_cfg');
        banConfig = banRes.rows[0] || null;
    } catch {
        await client.query('ROLLBACK TO SAVEPOINT sp_bida_ban_cfg').catch(() => {});
    }

    const dbRate = banConfig?.bida_hourly_rate !== null && banConfig?.bida_hourly_rate !== undefined
        ? roundMoney(banConfig.bida_hourly_rate)
        : null;
    const requestedRate = hourlyRate !== undefined && hourlyRate !== null ? roundMoney(hourlyRate) : null;
    if (requestedRate !== null && (!Number.isFinite(requestedRate) || requestedRate <= 0)) {
        throw new PriceBookZnsError(400, 'Đơn giá giờ Bida phải lớn hơn 0đ/giờ!', 'INVALID_RATE');
    }

    const rate = dbRate !== null
        ? dbRate
        : requestedRate !== null
        ? requestedRate
        : DEFAULT_BIDA_HOURLY_RATE;
    if (!Number.isFinite(rate) || rate <= 0) {
        throw new PriceBookZnsError(400, 'Đơn giá giờ Bida phải lớn hơn 0đ/giờ!', 'INVALID_RATE');
    }

    const effectivePeakRate = banConfig?.bida_peak_hourly_rate !== null && banConfig?.bida_peak_hourly_rate !== undefined
        ? roundMoney(banConfig.bida_peak_hourly_rate)
        : peakHourlyRate !== null && peakHourlyRate !== undefined
        ? roundMoney(peakHourlyRate)
        : null;
    if (effectivePeakRate !== null && (!Number.isFinite(effectivePeakRate) || effectivePeakRate <= 0)) {
        throw new PriceBookZnsError(400, 'Đơn giá giờ cao điểm phải lớn hơn 0đ/giờ!', 'INVALID_RATE');
    }

    const effPeakStart = banConfig?.bida_peak_start_hour ?? Number(peakStartHour ?? 18);
    const effPeakEnd = banConfig?.bida_peak_end_hour ?? Number(peakEndHour ?? 23);
    const block = Number(banConfig?.bida_billing_block_minutes ?? (billingBlockMinutes || 15));
    if (!VALID_BLOCK_MINUTES.has(block)) {
        throw new PriceBookZnsError(400, 'billingBlockMinutes phải thuộc 1, 5, 10, 15, 30, 60!', 'INVALID_BLOCK');
    }

    // Không cho phép mở trùng 2 phiên RUNNING/PAUSED trên cùng 1 bàn
    const dupRes = await client.query(
        `SELECT id FROM public.bida_sessions
          WHERE tenant_id = $1 AND ma_ban = $2 AND status IN ('RUNNING', 'PAUSED')
          LIMIT 1`,
        [String(tenantId), cleanBan]
    );
    if (dupRes.rows.length > 0) {
        throw new PriceBookZnsError(409, `Bàn ${cleanBan} đang có phiên tính giờ Bida chưa đóng!`, 'BIDA_SESSION_ALREADY_ACTIVE');
    }

    const startIso = startedAt ? new Date(startedAt).toISOString() : new Date().toISOString();
    const initialSegments = JSON.stringify([{ start: startIso, end: null }]);
    const effectiveBranchId = banConfig?.branchid || (branchId ? String(branchId) : null);

    const res = await client.query(
        `INSERT INTO public.bida_sessions
            (tenant_id, branch_id, ma_ban, ma_hoa_don, hourly_rate, peak_hourly_rate,
             peak_start_hour, peak_end_hour, billing_block_minutes, started_at, status, created_by, active_segments_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, 'RUNNING', $11, $12::jsonb)
         RETURNING *`,
        [
            String(tenantId),
            effectiveBranchId,
            cleanBan,
            maHoaDon ? String(maHoaDon) : null,
            rate,
            effectivePeakRate,
            effPeakStart,
            effPeakEnd,
            block,
            startIso,
            createdBy ? String(createdBy) : null,
            initialSegments,
        ]
    );
    return res.rows[0];
}

async function pauseBidaSession(client, { tenantId, sessionId }) {
    const sel = await client.query(
        `SELECT * FROM public.bida_sessions WHERE id = $1 AND tenant_id = $2 AND status = 'RUNNING' FOR UPDATE`,
        [Number(sessionId), String(tenantId)]
    );
    if (sel.rows.length === 0) {
        throw new PriceBookZnsError(409, 'Phiên Bida không tồn tại hoặc không ở trạng thái RUNNING!', 'INVALID_SESSION_STATE');
    }
    const row = sel.rows[0];
    const pauseIso = new Date().toISOString();
    const segs = Array.isArray(row.active_segments_json) ? [...row.active_segments_json] : [{ start: new Date(row.started_at).toISOString(), end: null }];
    if (segs.length > 0 && !segs[segs.length - 1].end) {
        segs[segs.length - 1] = { ...segs[segs.length - 1], end: pauseIso };
    }
    const res = await client.query(
        `UPDATE public.bida_sessions
            SET status = 'PAUSED', paused_at = $3::timestamptz, active_segments_json = $4::jsonb
          WHERE id = $1 AND tenant_id = $2 AND status = 'RUNNING'
          RETURNING *`,
        [Number(sessionId), String(tenantId), pauseIso, JSON.stringify(segs)]
    );
    return res.rows[0];
}

async function resumeBidaSession(client, { tenantId, sessionId }) {
    const sel = await client.query(
        `SELECT * FROM public.bida_sessions WHERE id = $1 AND tenant_id = $2 AND status = 'PAUSED' FOR UPDATE`,
        [Number(sessionId), String(tenantId)]
    );
    if (sel.rows.length === 0) {
        throw new PriceBookZnsError(409, 'Phiên Bida không tồn tại hoặc không ở trạng thái PAUSED!', 'INVALID_SESSION_STATE');
    }
    const row = sel.rows[0];
    const resumeDate = new Date();
    const resumeIso = resumeDate.toISOString();
    const segs = Array.isArray(row.active_segments_json) ? [...row.active_segments_json] : [];
    segs.push({ start: resumeIso, end: null });

    const res = await client.query(
        `UPDATE public.bida_sessions
            SET status = 'RUNNING',
                total_paused_seconds = total_paused_seconds + GREATEST(0, EXTRACT(EPOCH FROM ($3::timestamptz - COALESCE(paused_at, $3::timestamptz)))::int),
                paused_at = NULL,
                active_segments_json = $4::jsonb
          WHERE id = $1 AND tenant_id = $2 AND status = 'PAUSED'
          RETURNING *`,
        [Number(sessionId), String(tenantId), resumeIso, JSON.stringify(segs)]
    );
    return res.rows[0];
}

async function closeBidaSession(client, { tenantId, sessionId, endedAt = null, actorVaiTro = 1, recalculateInvoiceTotals = null }) {
    if (endedAt && Number(actorVaiTro) !== 1) {
        throw new PriceBookZnsError(403, 'Chỉ Quản lý mới được phép chỉnh sửa giờ kết thúc (endedAt)!', 'FORBIDDEN_CUSTOM_TIME');
    }

    const rowRes = await client.query(
        `SELECT * FROM public.bida_sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [Number(sessionId), String(tenantId)]
    );
    const session = rowRes.rows[0];
    if (!session) {
        throw new PriceBookZnsError(404, 'Không tìm thấy phiên Bida!', 'SESSION_NOT_FOUND');
    }
    if (session.status === 'CLOSED') {
        throw new PriceBookZnsError(409, 'Phiên Bida đã đóng trước đó!', 'SESSION_ALREADY_CLOSED');
    }

    const endDate = endedAt ? new Date(endedAt) : new Date();
    if (!Number.isFinite(endDate.getTime()) || endDate.getTime() <= new Date(session.started_at).getTime()) {
        throw new PriceBookZnsError(400, 'Thời điểm kết thúc phải lớn hơn thời điểm bắt đầu phiên!', 'INVALID_END_TIME');
    }

    let totalPausedSec = Number(session.total_paused_seconds || 0);
    const endIso = endDate.toISOString();
    const segs = Array.isArray(session.active_segments_json) && session.active_segments_json.length > 0
        ? session.active_segments_json.map((s) => ({ ...s }))
        : [{ start: new Date(session.started_at).toISOString(), end: session.status === 'PAUSED' && session.paused_at ? new Date(session.paused_at).toISOString() : endIso }];

    if (session.status === 'PAUSED' && session.paused_at) {
        const extraPause = Math.max(0, Math.floor((endDate.getTime() - new Date(session.paused_at).getTime()) / 1000));
        totalPausedSec += extraPause;
        if (segs.length > 0 && !segs[segs.length - 1].end) {
            segs[segs.length - 1].end = new Date(session.paused_at).toISOString();
        }
    } else if (segs.length > 0 && !segs[segs.length - 1].end) {
        segs[segs.length - 1].end = endIso;
    }

    const billing = calculateBidaSessionFee({
        startedAt: session.started_at,
        endedAt: endDate,
        totalPausedSeconds: totalPausedSec,
        activeSegments: segs,
        hourlyRate: session.hourly_rate,
        peakHourlyRate: session.peak_hourly_rate,
        peakStartHour: session.peak_start_hour,
        peakEndHour: session.peak_end_hour,
        billingBlockMinutes: session.billing_block_minutes,
    });

    const upd = await client.query(
        `UPDATE public.bida_sessions
            SET status = 'CLOSED',
                paused_at = NULL,
                total_paused_seconds = $3,
                ended_at = $4::timestamptz,
                computed_amount = $5,
                active_segments_json = $6::jsonb,
                billed_breakdown_json = $7::jsonb
          WHERE id = $1 AND tenant_id = $2
          RETURNING *`,
        [
            session.id,
            String(tenantId),
            totalPausedSec,
            endIso,
            billing.totalAmount,
            JSON.stringify(segs),
            JSON.stringify(billing),
        ]
    );

    // [FS-077] Nối mạch ghi dòng tiền giờ Bida vào HoaDon / ChiTietHoaDon nếu có hóa đơn mở gắn phiên
    let linkedInvoiceId = session.ma_hoa_don || null;
    if (billing.totalAmount > 0 && linkedInvoiceId) {
        await client.query('SAVEPOINT sp_bida_hd_line');
        try {
            const hdCheck = await client.query(
                `SELECT MaHoaDon, TrangThaiTT FROM HoaDon WHERE MaHoaDon = $1 AND COALESCE(TenantId, 'DEFAULT') = $2 AND TrangThaiTT = 0 FOR UPDATE`,
                [String(linkedInvoiceId), String(tenantId)]
            );
            if (hdCheck.rows.length > 0) {
                const spCheck = await client.query(
                    `SELECT MaMon FROM SanPham WHERE MaMon = 'SVC_TIME_BILLING' AND COALESCE(TenantId, 'DEFAULT') = $1`,
                    [String(tenantId)]
                );
                if (spCheck.rows.length === 0) {
                    await client.query(
                        `INSERT INTO SanPham (MaMon, TenMon, NhomMon, DangKinhDoanh, TamHet, TenantId)
                         VALUES ('SVC_TIME_BILLING', 'Dịch vụ tính giờ Bida', 'Dịch vụ giờ', FALSE, FALSE, $1)
                         ON CONFLICT DO NOTHING`,
                        [String(tenantId)]
                    );
                }
                const label = `Tiền giờ Bida bàn ${session.ma_ban} (${billing.billedMinutes} phút${billing.peakMinutes > 0 ? ` • ${billing.peakMinutes}p cao điểm` : ''})`;
                await client.query(
                    `INSERT INTO ChiTietHoaDon (MaHoaDon, MaMon, TenMonSnapshot, KichThuoc, SoLuong, DonGia, GiaVonSnapshot, TrangThaiPhaChe, FireStatus)
                     VALUES ($1, 'SVC_TIME_BILLING', $2, 'M', 1, $3, 0, 'DaPhucVu', 'FIRED')`,
                    [String(linkedInvoiceId), label.slice(0, 150), billing.totalAmount]
                );
                if (typeof recalculateInvoiceTotals === 'function') {
                    await recalculateInvoiceTotals(client, linkedInvoiceId, String(tenantId));
                } else {
                    await client.query(
                        `UPDATE HoaDon
                            SET TongTien = COALESCE(TongTien, 0) + $2,
                                ThanhTien = COALESCE(ThanhTien, 0) + $2,
                                TongTienThanhToan = COALESCE(TongTienThanhToan, 0) + $2
                          WHERE MaHoaDon = $1`,
                        [String(linkedInvoiceId), billing.totalAmount]
                    );
                }
            }
            await client.query('RELEASE SAVEPOINT sp_bida_hd_line');
        } catch {
            await client.query('ROLLBACK TO SAVEPOINT sp_bida_hd_line').catch(() => {});
        }
    }

    return { session: upd.rows[0], billing, linkedInvoiceId };
}

module.exports = {
    PriceBookZnsError,
    resolveEffectivePrice,
    createPriceBook,
    upsertPriceBookItems,
    listPriceBooks,
    resolveProductPriceFromDb,
    hasCustomerZnsConsent,
    loadTenantZnsConfig,
    upsertTenantZnsConfig,
    enqueueZnsMessage,
    claimZnsOutboxBatch,
    dispatchZnsHttpOutsideTx,
    finalizeZnsOutboxBatch,
    processZnsOutboxBatch,
    calculateBidaSessionFee,
    startBidaSession,
    pauseBidaSession,
    resumeBidaSession,
    closeBidaSession,
};
