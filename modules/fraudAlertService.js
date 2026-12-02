const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const { maskPhoneForRole } = require('./vnTaxAndEInvoiceService');

const CACHE_TTL_MS = 30 * 1000;
const HTTP_TIMEOUT_MS = 4500;
const MAX_HISTORY_PER_TENANT = 20;

const { setBoundedMap } = require('../src/core/dateValidation');

const configCache = new Map(); // tenantId -> { expiresAt, tenQuan, config }
const deliveryHistory = new Map(); // tenantId -> Array<{ at, eventKey, channels }>
const MAX_FRAUD_CACHE_TENANTS = 2000;

const ALERT_EVENT_META = [
    {
        key: 'DRAWER_NO_SALE_KICK',
        label: '💰 Mở két tiền không bán hàng (No-Sale RJ11)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'RECEIPT_REPRINT',
        label: '⚠️ In lại hóa đơn (Reprint lần 2+)',
        severity: 'MEDIUM',
        defaultEnabled: true,
    },
    {
        key: 'ITEM_VOID_WASTE',
        label: '🗑️ Hủy món đã pha chế (Hao hụt kho)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'ITEM_VOID_RETURN_STOCK',
        label: '⚠️ Hủy món sau in tạm tính (Hoàn kho)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'ITEM_SWAP_AFTER_PREBILL',
        label: '🔄 Đổi món sau khi đã in tạm tính (Pre-bill)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'ORDER_PARTIAL_REFUND',
        label: '↩️ Hoàn tiền một phần hóa đơn sau thanh toán',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'MANUAL_TRANSFER_CONFIRMED',
        label: '⚠️ Xác nhận chuyển khoản thủ công tại quầy',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'SHIFT_CLOSE_DIFF',
        label: '🚨 Chốt ca lệch quỹ tiền mặt',
        severity: 'CRITICAL',
        defaultEnabled: true,
    },
    {
        key: 'ORDER_POST_PAYMENT_REFUND',
        label: '↩️ Hoàn tiền / Hủy đơn sau thanh toán',
        severity: 'CRITICAL',
        defaultEnabled: true,
    },
    {
        key: 'CASH_SAFE_DROP',
        label: '🏦 Rút két an toàn (Safe Drop)',
        severity: 'INFO',
        defaultEnabled: true,
    },
    {
        key: 'LOYALTY_HARVESTING_SUSPECTED',
        label: '🎯 Nghi vấn tích điểm khống (1 SĐT tích ≥ 4 đơn tiền mặt trong ca)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'OFFLINE_CLOCK_TAMPER_SUSPECTED',
        label: '⏰ Nghi vấn chỉnh đồng hồ thiết bị Offline (lệch > 10 phút)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'DISCOUNT_VELOCITY_ABUSE',
        label: '📉 Nghi vấn lạm dụng mã giảm giá (Tỷ lệ đơn giảm giá của thu ngân bất thường)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'ITEM_COMP_APPLIED',
        label: '🎁 Tặng món miễn phí trên đơn (Comp)',
        severity: 'MEDIUM',
        defaultEnabled: true,
    },
    {
        key: 'ITEM_LINE_DISCOUNT',
        label: '🏷️ Chiết khấu trực tiếp dòng món',
        severity: 'MEDIUM',
        defaultEnabled: true,
    },
    {
        key: 'SHIFT_HANDOVER_VARIANCE',
        label: '⚖️ Sai lệch bàn giao tiền mặt giữa 2 ca',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'SAFE_DROP_DISPUTED',
        label: '🚨 Chủ quán báo sai lệch phiếu rút két (Safe Drop)',
        severity: 'HIGH',
        defaultEnabled: true,
    },
    {
        key: 'OFFLINE_QUEUE_ITEM_DELETED',
        label: '🗑️ Xóa đơn khỏi hàng đợi Offline chưa đồng bộ',
        severity: 'HIGH',
        defaultEnabled: true,
    },
];

const DEFAULT_EVENTS = Object.fromEntries(ALERT_EVENT_META.map((e) => [e.key, e.defaultEnabled]));

function defaultConfig() {
    return {
        enabled: false,
        telegramBotToken: '',
        telegramChatId: '',
        webhookUrl: '',
        webhookSecret: '',
        shiftDiffThresholdVnd: 1000,
        events: { ...DEFAULT_EVENTS },
    };
}

function normalizeConfig(raw) {
    const base = defaultConfig();
    if (!raw || typeof raw !== 'object') return base;
    const mergedEvents = { ...DEFAULT_EVENTS };
    if (raw.events && typeof raw.events === 'object') {
        for (const meta of ALERT_EVENT_META) {
            if (raw.events[meta.key] !== undefined) {
                mergedEvents[meta.key] = Boolean(raw.events[meta.key]);
            }
        }
    }
    const threshold = Number(raw.shiftDiffThresholdVnd);
    return {
        enabled: Boolean(raw.enabled),
        telegramBotToken: typeof raw.telegramBotToken === 'string' ? raw.telegramBotToken.trim() : '',
        telegramChatId: typeof raw.telegramChatId === 'string' ? raw.telegramChatId.trim() : '',
        webhookUrl: typeof raw.webhookUrl === 'string' ? raw.webhookUrl.trim() : '',
        webhookSecret: typeof raw.webhookSecret === 'string' ? raw.webhookSecret.trim() : '',
        shiftDiffThresholdVnd: Number.isFinite(threshold) && threshold >= 0 ? Math.round(threshold) : 1000,
        events: mergedEvents,
    };
}

function maskSecret(str) {
    if (!str) return '';
    if (str.length <= 8) return '****';
    return `${str.slice(0, 4)}••••${str.slice(-4)}`;
}

function sanitizeConfigForClient(cfg) {
    const c = normalizeConfig(cfg);
    return {
        enabled: c.enabled,
        telegramChatId: c.telegramChatId,
        hasTelegramBotToken: Boolean(c.telegramBotToken),
        telegramBotTokenMasked: maskSecret(c.telegramBotToken),
        webhookUrl: c.webhookUrl,
        hasWebhookSecret: Boolean(c.webhookSecret),
        webhookSecretMasked: maskSecret(c.webhookSecret),
        shiftDiffThresholdVnd: c.shiftDiffThresholdVnd,
        events: c.events,
    };
}

function escapeHtml(v) {
    return String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function formatVnd(n) {
    const num = Math.round(Number(n) || 0);
    return `${num.toLocaleString('vi-VN')}đ`;
}

function parseIpv4Bytes(ip) {
    const m = String(ip || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => o < 0 || o > 255)) return null;
    return octets;
}

function isPrivateOrReservedIpv4Bytes([a, b, c]) {
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 0) return true; // 0.0.0.0/8 current network
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    return false;
}

function expandIpv6ToWords(ipRaw) {
    let ip = String(ipRaw || '').trim().toLowerCase();
    const zoneIdx = ip.indexOf('%');
    if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
    if (!net.isIPv6(ip)) return null;

    // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
    const lastColon = ip.lastIndexOf(':');
    let ipv4SuffixWords = null;
    if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
        const octets = parseIpv4Bytes(ip.slice(lastColon + 1));
        if (!octets) return null;
        ipv4SuffixWords = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
        ip = ip.slice(0, lastColon);
        if (!ip) ip = '::';
        else if (!ip.includes('::') && ip.split(':').length < 6) return null;
    }

    const totalTargetWords = ipv4SuffixWords ? 6 : 8;
    const doubleColonParts = ip.split('::');
    if (doubleColonParts.length > 2) return null;

    let left = doubleColonParts[0] ? doubleColonParts[0].split(':').filter(Boolean) : [];
    let right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':').filter(Boolean) : [];
    const missing = totalTargetWords - (left.length + right.length);
    if (doubleColonParts.length === 1 && missing !== 0) return null;
    if (missing < 0) return null;

    const fullHex = [...left, ...Array(missing).fill('0'), ...right];
    const words = fullHex.map((h) => parseInt(h, 16));
    if (words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) return null;
    if (ipv4SuffixWords) words.push(...ipv4SuffixWords);
    return words.length === 8 ? words : null;
}

function isPrivateOrReservedIp(ipRaw) {
    const ip = String(ipRaw || '').trim().replace(/^\[|\]$/g, '');
    const zoneStripped = ip.includes('%') ? ip.slice(0, ip.indexOf('%')) : ip;
    if (!zoneStripped) return true;

    const v4 = parseIpv4Bytes(zoneStripped);
    if (v4) return isPrivateOrReservedIpv4Bytes(v4);

    const words = expandIpv6ToWords(zoneStripped);
    if (!words) return true;

    const allZeroExceptLast = words.slice(0, 7).every((w) => w === 0);
    // :: and ::1
    if (allZeroExceptLast && (words[7] === 0 || words[7] === 1)) return true;
    // fc00::/7 Unique Local Address
    if ((words[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-local
    if ((words[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 Deprecated site-local
    if ((words[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 Multicast
    if ((words[0] & 0xff00) === 0xff00) return true;

    // IPv4-mapped (::ffff:0:0/96) & IPv4-compatible (::/96)
    const isMappedV4 = words.slice(0, 5).every((w) => w === 0) && (words[5] === 0xffff || words[5] === 0);
    if (isMappedV4) {
        const mappedBytes = [(words[6] >> 8) & 0xff, words[6] & 0xff, (words[7] >> 8) & 0xff, words[7] & 0xff];
        return isPrivateOrReservedIpv4Bytes(mappedBytes);
    }

    // NAT64 well-known prefix 64:ff9b::/96
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
        const natBytes = [(words[6] >> 8) & 0xff, words[6] & 0xff, (words[7] >> 8) & 0xff, words[7] & 0xff];
        return isPrivateOrReservedIpv4Bytes(natBytes);
    }

    // 6to4 (2002::/16)
    if (words[0] === 0x2002) {
        const v4_6to4 = [(words[1] >> 8) & 0xff, words[1] & 0xff, (words[2] >> 8) & 0xff, words[2] & 0xff];
        return isPrivateOrReservedIpv4Bytes(v4_6to4);
    }

    // Teredo (2001:0000::/32) — chặn vì có thể tunnel IP nội bộ
    if (words[0] === 0x2001 && words[1] === 0x0000) return true;

    return false;
}

// Chống SSRF đồng bộ trên cú pháp URL + host + biểu diễn IP đặc biệt (::ffff:127.0.0.1, decimal, hex, octal)
function kiemTraUrlWebhookAnToan(rawUrl) {
    if (!rawUrl || !String(rawUrl).trim()) return { ok: true, url: '' };
    const trimmed = String(rawUrl).trim();
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, message: 'URL Webhook không hợp lệ!' };
    }
    if (!['https:', 'http:'].includes(parsed.protocol)) {
        return { ok: false, message: 'URL Webhook chỉ hỗ trợ giao thức https:// hoặc http://!' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, message: 'URL Webhook không được phép chứa username/password nhúng!' };
    }

    // Kiểm tra cả hostname thô trước khi WHATWG URL tự chuẩn hóa decimal/hex/octal
    const rawHostMatch = trimmed.match(/^[a-z]+:\/\/(?:\[([^\]]+)\]|([^/:?#]+))/i);
    const rawHost = String(rawHostMatch?.[1] || rawHostMatch?.[2] || '').trim().toLowerCase();
    if (
        rawHost &&
        (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost) || /(?:^|\.)0[0-7]+(?:\.|$)/.test(rawHost))
    ) {
        return { ok: false, message: 'Không được phép dùng IP dạng thập phân/hex/octal trong URL Webhook!' };
    }

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.arpa')
    ) {
        return { ok: false, message: 'Không được phép trỏ Webhook tới địa chỉ nội bộ (localhost/LAN)!' };
    }

    if (net.isIP(host) || host.includes(':')) {
        if (isPrivateOrReservedIp(host)) {
            return { ok: false, message: 'Không được phép trỏ Webhook tới dải IP nội bộ / loopback / cloud metadata!' };
        }
    }
    return { ok: true, url: parsed.toString(), host, parsed };
}

/**
 * [FS-080] Xác thực chống SSRF & DNS Rebinding trước khi kết nối:
 * Phân giải DNS và kiểm tra MỌI IP đích đều là Public IP, đồng thời trả về pinnedIp để gắn vào socket lookup.
 */
async function resolveAndValidateWebhookTarget(rawUrl, { lookupFn = dns.promises.lookup } = {}) {
    const staticCheck = kiemTraUrlWebhookAnToan(rawUrl);
    if (!staticCheck.ok || !staticCheck.url) return staticCheck;

    const { host, parsed } = staticCheck;
    if (net.isIP(host)) {
        if (isPrivateOrReservedIp(host)) {
            return { ok: false, message: 'Không được phép trỏ Webhook tới dải IP nội bộ / cloud metadata!' };
        }
        return {
            ok: true,
            url: staticCheck.url,
            parsed,
            pinnedIp: host,
            pinnedFamily: net.isIPv6(host) ? 6 : 4,
        };
    }

    let resolved;
    try {
        resolved = await lookupFn(host, { all: true });
    } catch (err) {
        return { ok: false, message: `Không phân giải được DNS của Webhook (${err?.message || 'DNS_ERROR'})!` };
    }
    const list = Array.isArray(resolved) ? resolved : resolved?.address ? [resolved] : [];
    if (list.length === 0) {
        return { ok: false, message: 'DNS không trả về địa chỉ IP hợp lệ cho Webhook!' };
    }

    for (const entry of list) {
        if (!entry?.address || isPrivateOrReservedIp(entry.address)) {
            return {
                ok: false,
                code: 'SSRF_DNS_PRIVATE_IP',
                message: `Từ chối kết nối Webhook vì tên miền "${host}" phân giải ra IP nội bộ/loopback (${entry?.address || 'unknown'})!`,
            };
        }
    }

    const chosen = list[0];
    return {
        ok: true,
        url: staticCheck.url,
        parsed,
        pinnedIp: chosen.address,
        pinnedFamily: chosen.family || (net.isIPv6(chosen.address) ? 6 : 4),
    };
}

function pushHistory(tenantId, entry) {
    const key = String(tenantId || 'DEFAULT');
    const list = deliveryHistory.get(key) || [];
    list.unshift(entry);
    if (list.length > MAX_HISTORY_PER_TENANT) list.pop();
    setBoundedMap(deliveryHistory, key, list, MAX_FRAUD_CACHE_TENANTS);
}

function getHistory(tenantId) {
    return deliveryHistory.get(String(tenantId || 'DEFAULT')) || [];
}

function invalidateAlertCache(tenantId) {
    configCache.delete(String(tenantId || 'DEFAULT'));
}

async function khoiTaoCanhBaoGianLan(pool) {
    if (process.env.SKIP_AUTO_DDL === 'true') return;
    try {
        await pool.query(`
            ALTER TABLE IF EXISTS public.tenants
                ADD COLUMN IF NOT EXISTS CauHinhCanhBao JSONB NOT NULL DEFAULT '{}'::jsonb;
        `);
    } catch (error) {
        console.warn('⚠️ Bỏ qua nâng cấp cột CauHinhCanhBao:', error.message);
    }
}

async function loadTenantAlertConfig(pool, tenantId) {
    const tId = String(tenantId || 'DEFAULT');
    const cached = configCache.get(tId);
    if (cached && cached.expiresAt > Date.now()) {
        return cached;
    }
    try {
        const r = await pool.query(
            `SELECT TenQuan, CauHinhCanhBao FROM Tenants WHERE TenantId = $1 LIMIT 1`,
            [tId]
        );
        const row = r.rows[0] || {};
        const entry = {
            expiresAt: Date.now() + CACHE_TTL_MS,
            tenQuan: row.tenquan || (tId === 'DEFAULT' ? 'POS Cafe Chính' : tId),
            config: normalizeConfig(row.cauhinhcanhbao),
        };
        setBoundedMap(configCache, tId, entry, MAX_FRAUD_CACHE_TENANTS);
        return entry;
    } catch {
        return {
            expiresAt: Date.now() + 5000,
            tenQuan: tId,
            config: defaultConfig(),
        };
    }
}

function resolveAlertEventKey(audit) {
    const action = String(audit?.hanhDong || '');
    if (action === 'SHIFT_CLOSE') {
        const chenhLech = Number(audit?.giaTriMoi?.chenhLech || 0);
        if (chenhLech === 0) return null;
        return 'SHIFT_CLOSE_DIFF';
    }
    const matched = ALERT_EVENT_META.find((e) => e.key === action);
    return matched ? matched.key : null;
}

function buildDetailLines(eventKey, audit) {
    const gm = audit?.giaTriMoi && typeof audit.giaTriMoi === 'object' ? audit.giaTriMoi : {};
    const lines = [];
    if (eventKey === 'SHIFT_CLOSE_DIFF') {
        const diff = Number(gm.chenhLech || 0);
        lines.push(`Chênh lệch quỹ: ${diff > 0 ? '+' : ''}${formatVnd(diff)} (${diff < 0 ? 'HỤT QUỸ' : 'DƯ QUỸ'})`);
        lines.push(`Quỹ lý thuyết: ${formatVnd(gm.tienMatLyThuyet)} | Thực đếm: ${formatVnd(gm.tienMatThucTe)}`);
        if (Number(gm.rutKet || 0) > 0) lines.push(`Rút két trong ca: ${formatVnd(gm.rutKet)}`);
    } else if (eventKey === 'RECEIPT_REPRINT') {
        lines.push(`Hóa đơn: #${audit.maDoiTuong || '-'} (In lại lần ${Number(gm.soLanIn || 2)})`);
    } else if (eventKey === 'ITEM_VOID_WASTE') {
        lines.push(`Món bị hủy (Hao hụt): #${audit.maDoiTuong || '-'}`);
    } else if (eventKey === 'MANUAL_TRANSFER_CONFIRMED') {
        lines.push(`Hóa đơn: #${audit.maDoiTuong || '-'}`);
        if (gm.soTien !== undefined) lines.push(`Số tiền xác nhận tay: ${formatVnd(gm.soTien)}`);
    } else if (eventKey === 'ORDER_POST_PAYMENT_REFUND') {
        lines.push(`Hóa đơn hoàn tiền: #${audit.maDoiTuong || '-'}`);
        if (gm.tongHoan !== undefined) lines.push(`Số tiền hoàn: ${formatVnd(gm.tongHoan)} (${gm.phuongThucHoan || 'TIEN_MAT'})`);
    } else if (eventKey === 'CASH_SAFE_DROP') {
        lines.push(`Số tiền rút két: ${formatVnd(gm.soTien)} (Ca #${audit.maDoiTuong || '-'})`);
    } else if (eventKey === 'DRAWER_NO_SALE_KICK') {
        lines.push('Thao tác: Mở ngăn kéo tiền mặt ngoài giao dịch bán hàng (No-Sale)');
    } else if (eventKey === 'LOYALTY_HARVESTING_SUSPECTED') {
        const maskedPhone = gm.soDienThoai ? maskPhoneForRole(gm.soDienThoai, 4) : '-';
        lines.push(
            `Khách hàng: ${gm.tenKH || gm.maKH || '-'} (${maskedPhone}) đã tích điểm ${gm.soDonTienMatTrongCa || 4} đơn TIỀN MẶT trong cùng Ca #${gm.maCaThuNgan || '-'}`
        );
    } else if (eventKey === 'DISCOUNT_VELOCITY_ABUSE') {
        lines.push(
            `Thu ngân đã áp giảm giá trên ${gm.soDonGiamNV || 0}/${gm.tongDonNV || 0} đơn (${gm.tyLeGiamNVPct || 0}% — vượt gấp >2 lần trung bình quán ${gm.tyLeTrungBinhQuanPct || 0}%)`
        );
    }
    if (audit?.lyDo) {
        lines.push(`Lý do / Ghi chú: ${audit.lyDo}`);
    }
    return lines;
}

function formatFraudAlertMessage({ tenQuan, tenantId, eventKey, audit, isTest = false }) {
    const meta = ALERT_EVENT_META.find((e) => e.key === eventKey) || {
        key: eventKey,
        label: '🔔 Cảnh báo hệ thống POS',
        severity: 'INFO',
    };
    const nowStr = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    const detailLines = isTest
        ? ['Đây là tin nhắn kiểm tra kết nối cảnh báo gian lận tức thời từ POS Cafe.', 'Nếu bạn nhận được tin nhắn này, kênh cảnh báo đã sẵn sàng!']
        : buildDetailLines(eventKey, audit);

    const actor = audit?.tenNV ? `${audit.tenNV} (${audit.maNV || ''})` : audit?.maNV || 'SYSTEM';
    const title = isTest ? '🧪 [TEST] KẾT NỐI CẢNH BÁO GIAN LẬN POS' : `🚨 CẢNH BÁO ANTI-FRAUD: ${meta.label}`;

    const telegramHtml = [
        `<b>${escapeHtml(title)}</b>`,
        `🏪 Quán: <b>${escapeHtml(tenQuan)}</b> (<code>${escapeHtml(tenantId)}</code>)`,
        `👤 Nhân viên: <b>${escapeHtml(actor)}</b>`,
        `🕒 Thời gian: ${escapeHtml(nowStr)}`,
        ...detailLines.map((l) => `• ${escapeHtml(l)}`),
        audit?.ip ? `🌐 IP: <code>${escapeHtml(audit.ip)}</code>` : null,
    ]
        .filter(Boolean)
        .join('\n');

    const plainText = [
        title,
        `Quán: ${tenQuan} (${tenantId})`,
        `Nhân viên: ${actor}`,
        `Thời gian: ${nowStr}`,
        ...detailLines.map((l) => `- ${l}`),
    ].join('\n');

    const webhookPayload = {
        type: isTest ? 'FRAUD_ALERT_TEST' : 'FRAUD_ALERT',
        event: eventKey,
        severity: meta.severity,
        title,
        text: plainText, // Tương thích sẵn Slack / Mattermost / Google Chat Incoming Webhook
        content: plainText, // Tương thích sẵn Discord Webhook
        tenantId,
        tenQuan,
        actor: {
            maNV: audit?.maNV || null,
            tenNV: audit?.tenNV || null,
            vaiTro: audit?.vaiTro ?? null,
        },
        target: {
            doiTuong: audit?.doiTuong || null,
            maDoiTuong: audit?.maDoiTuong ?? null,
        },
        reason: audit?.lyDo || null,
        details: audit?.giaTriMoi || null,
        timestamp: new Date().toISOString(),
    };

    return { telegramHtml, plainText, webhookPayload };
}

async function sendTelegramMessage(botToken, chatId, htmlText) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
        const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: htmlText,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
            }),
            signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
            return { ok: false, status: res.status, error: data.description || `HTTP ${res.status}` };
        }
        return { ok: true, status: res.status, messageId: data.result?.message_id || null };
    } catch (err) {
        return { ok: false, error: err.name === 'AbortError' ? 'Hết thời gian chờ Telegram API (timeout)' : err.message };
    } finally {
        clearTimeout(timer);
    }
}

function executePinnedWebhookHttpRequest(parsedUrl, { pinnedIp, pinnedFamily, headers, bodyStr, timeoutMs }) {
    return new Promise((resolve) => {
        const lib = parsedUrl.protocol === 'https:' ? https : http;
        let settled = false;
        const finish = (val) => {
            if (!settled) {
                settled = true;
                resolve(val);
            }
        };

        const req = lib.request(
            {
                protocol: parsedUrl.protocol,
                hostname: parsedUrl.hostname.replace(/^\[|\]$/g, ''),
                port: parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'https:' ? 443 : 80,
                path: `${parsedUrl.pathname}${parsedUrl.search}`,
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
                },
                timeout: timeoutMs,
                // Pin IP đã kiểm định để chống tuyệt đối DNS Rebinding TOCTOU
                lookup: (_hostname, options, cb) => {
                    if (typeof options === 'function') {
                        return options(null, pinnedIp, pinnedFamily);
                    }
                    if (options && options.all) {
                        return cb(null, [{ address: pinnedIp, family: pinnedFamily }]);
                    }
                    return cb(null, pinnedIp, pinnedFamily);
                },
            },
            (res) => {
                const status = Number(res.statusCode || 0);
                // Chặn HTTP 3xx Redirect (301/302/303/307/308) — không bao giờ follow sang địa chỉ nội bộ!
                if (status >= 300 && status < 400) {
                    res.resume();
                    return finish({
                        ok: false,
                        status,
                        blockedRedirect: true,
                        error: `Chặn HTTP ${status} Redirect trên Webhook để phòng chống SSRF!`,
                    });
                }
                res.resume();
                if (status < 200 || status >= 300) {
                    return finish({ ok: false, status, error: `Webhook trả về HTTP ${status}` });
                }
                return finish({ ok: true, status });
            }
        );

        req.on('timeout', () => {
            req.destroy(new Error('TIMEOUT'));
        });
        req.on('error', (err) => {
            finish({
                ok: false,
                error: err?.message === 'TIMEOUT' ? 'Hết thời gian chờ Webhook (timeout)' : err?.message || 'Webhook error',
            });
        });
        req.write(bodyStr);
        req.end();
    });
}

async function sendCustomWebhook(webhookUrl, webhookSecret, payload, options = {}) {
    const check = await resolveAndValidateWebhookTarget(webhookUrl, {
        lookupFn: options.lookupFn || dns.promises.lookup,
    });
    if (!check.ok || !check.url) {
        return { ok: false, blockedSsrf: true, error: check.message || 'URL Webhook không hợp lệ!' };
    }

    const bodyStr = JSON.stringify(payload);
    const headers = {
        'Content-Type': 'application/json',
        'User-Agent': 'CafePOS-AntiFraud-Alert/1.0',
    };
    if (webhookSecret) {
        const sig = crypto.createHmac('sha256', webhookSecret).update(bodyStr).digest('hex');
        headers['X-POS-Alert-Signature'] = `sha256=${sig}`;
    }

    const requestFn = options.requestFn || executePinnedWebhookHttpRequest;
    return requestFn(check.parsed, {
        pinnedIp: check.pinnedIp,
        pinnedFamily: check.pinnedFamily,
        headers,
        bodyStr,
        timeoutMs: options.timeoutMs || HTTP_TIMEOUT_MS,
    });
}

async function deliverToChannels(config, formatted) {
    const tasks = {};
    if (config.telegramBotToken && config.telegramChatId) {
        tasks.telegram = sendTelegramMessage(config.telegramBotToken, config.telegramChatId, formatted.telegramHtml);
    }
    if (config.webhookUrl) {
        tasks.webhook = sendCustomWebhook(config.webhookUrl, config.webhookSecret, formatted.webhookPayload);
    }
    const keys = Object.keys(tasks);
    if (keys.length === 0) return {};
    const settled = await Promise.all(keys.map((k) => tasks[k]));
    const out = {};
    keys.forEach((k, idx) => {
        out[k] = settled[idx];
    });
    return out;
}

async function dispatchFraudAlertFromAudit(pool, audit) {
    try {
        const eventKey = resolveAlertEventKey(audit);
        if (!eventKey) return;

        const tenantId = String(audit?.tenantId || 'DEFAULT');
        const loaded = await loadTenantAlertConfig(pool, tenantId);
        const cfg = loaded.config;
        if (!cfg.enabled) return;
        if (!cfg.events[eventKey]) return;
        if (!((cfg.telegramBotToken && cfg.telegramChatId) || cfg.webhookUrl)) return;

        if (eventKey === 'SHIFT_CLOSE_DIFF') {
            const absDiff = Math.abs(Number(audit?.giaTriMoi?.chenhLech || 0));
            if (absDiff < Number(cfg.shiftDiffThresholdVnd || 0)) return;
        }

        // Bổ sung tên nhân viên để tin nhắn gửi chủ quán dễ đọc
        let tenNV = audit.tenNV || null;
        if (!tenNV && audit.maNV && audit.maNV !== 'SYSTEM' && audit.maNV !== 'VIETQR_BOT') {
            try {
                if (typeof pool?.withTenant === 'function') {
                    const nvRes = await pool.withTenant(tenantId, (client) =>
                        client.query(`SELECT TenNV FROM NhanVien WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $2 LIMIT 1`, [audit.maNV, tenantId])
                    );
                    tenNV = nvRes.rows[0]?.tennv || null;
                } else {
                    const nvRes = await pool.query(`SELECT TenNV FROM NhanVien WHERE MaNV = $1 LIMIT 1`, [audit.maNV]);
                    tenNV = nvRes.rows[0]?.tennv || null;
                }
            } catch {
                // ignore
            }
        }

        const formatted = formatFraudAlertMessage({
            tenQuan: loaded.tenQuan,
            tenantId,
            eventKey,
            audit: { ...audit, tenNV },
        });
        const channels = await deliverToChannels(cfg, formatted);
        pushHistory(tenantId, {
            at: new Date().toISOString(),
            eventKey,
            maNV: audit.maNV || 'SYSTEM',
            channels,
        });
    } catch (err) {
        console.warn('⚠️ Lỗi nền khi gửi cảnh báo gian lận:', err.message);
    }
}

function registerFraudAlertRoutes(app, { pool, kiemTraToken, choPhepVaiTro, yeuCauTinhNang, ghiAuditLog, guiLoi }) {
    const layTenantId = (req) => String(req.user?.tenantId || 'DEFAULT');

    app.get('/api/alerts/config', kiemTraToken, choPhepVaiTro(1), yeuCauTinhNang('audit_logs'), async (req, res) => {
        const tenantId = layTenantId(req);
        try {
            const loaded = await loadTenantAlertConfig(pool, tenantId);
            res.json({
                config: sanitizeConfigForClient(loaded.config),
                eventMeta: ALERT_EVENT_META,
                recentDeliveries: getHistory(tenantId),
            });
        } catch (error) {
            guiLoi(res, error, 'Lỗi API Đọc cấu hình cảnh báo gian lận:');
        }
    });

    app.put('/api/alerts/config', kiemTraToken, choPhepVaiTro(1), yeuCauTinhNang('audit_logs'), async (req, res) => {
        const tenantId = layTenantId(req);
        const body = req.body || {};

        const urlCheck = await resolveAndValidateWebhookTarget(body.webhookUrl);
        if (!urlCheck.ok) {
            return res.status(400).json({ message: urlCheck.message });
        }

        const threshold = Number(body.shiftDiffThresholdVnd ?? 1000);
        if (!Number.isFinite(threshold) || threshold < 0) {
            return res.status(400).json({ message: 'Ngưỡng cảnh báo lệch ca phải là số >= 0!' });
        }

        try {
            const current = (await loadTenantAlertConfig(pool, tenantId)).config;

            const nextTelegramToken = body.clearTelegramToken
                ? ''
                : typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim()
                ? body.telegramBotToken.trim()
                : current.telegramBotToken;

            const nextWebhookSecret = body.clearWebhookSecret
                ? ''
                : typeof body.webhookSecret === 'string' && body.webhookSecret.trim()
                ? body.webhookSecret.trim()
                : current.webhookSecret;

            const nextConfig = normalizeConfig({
                enabled: Boolean(body.enabled),
                telegramBotToken: nextTelegramToken,
                telegramChatId: typeof body.telegramChatId === 'string' ? body.telegramChatId.trim() : current.telegramChatId,
                webhookUrl: urlCheck.url,
                webhookSecret: nextWebhookSecret,
                shiftDiffThresholdVnd: Math.round(threshold),
                events: body.events || current.events,
            });

            await pool.query(
                `UPDATE Tenants SET CauHinhCanhBao = $2::jsonb WHERE TenantId = $1`,
                [tenantId, JSON.stringify(nextConfig)]
            );
            invalidateAlertCache(tenantId);

            await pool.withTenant(tenantId, (client) =>
                ghiAuditLog(client, {
                    tenantId,
                    maNV: req.user.maNV,
                    vaiTro: req.user.vaiTro,
                    hanhDong: 'FRAUD_ALERT_CONFIG_UPDATED',
                    doiTuong: 'TENANT',
                    maDoiTuong: tenantId,
                    giaTriMoi: sanitizeConfigForClient(nextConfig),
                    lyDo: `Cập nhật cảnh báo gian lận (${nextConfig.enabled ? 'BẬT' : 'TẮT'})`,
                    ip: req.ip,
                })
            );

            res.json({
                message: 'Đã lưu cấu hình cảnh báo gian lận tức thời!',
                config: sanitizeConfigForClient(nextConfig),
            });
        } catch (error) {
            guiLoi(res, error, 'Lỗi API Lưu cấu hình cảnh báo gian lận:');
        }
    });

    app.post('/api/alerts/test', kiemTraToken, choPhepVaiTro(1), yeuCauTinhNang('audit_logs'), async (req, res) => {
        const tenantId = layTenantId(req);
        const body = req.body || {};
        try {
            const loaded = await loadTenantAlertConfig(pool, tenantId);
            const merged = normalizeConfig({
                ...loaded.config,
                telegramBotToken:
                    typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim()
                        ? body.telegramBotToken.trim()
                        : loaded.config.telegramBotToken,
                telegramChatId:
                    typeof body.telegramChatId === 'string' && body.telegramChatId.trim()
                        ? body.telegramChatId.trim()
                        : loaded.config.telegramChatId,
                webhookUrl:
                    typeof body.webhookUrl === 'string' && body.webhookUrl.trim()
                        ? body.webhookUrl.trim()
                        : loaded.config.webhookUrl,
                webhookSecret:
                    typeof body.webhookSecret === 'string' && body.webhookSecret.trim()
                        ? body.webhookSecret.trim()
                        : loaded.config.webhookSecret,
            });

            if (merged.webhookUrl) {
                const urlCheck = await resolveAndValidateWebhookTarget(merged.webhookUrl);
                if (!urlCheck.ok) return res.status(400).json({ message: urlCheck.message });
            }

            if (!((merged.telegramBotToken && merged.telegramChatId) || merged.webhookUrl)) {
                return res.status(400).json({
                    message: 'Vui lòng nhập ít nhất Telegram (Bot Token + Chat ID) hoặc Webhook URL trước khi gửi thử!',
                });
            }

            const formatted = formatFraudAlertMessage({
                tenQuan: loaded.tenQuan,
                tenantId,
                eventKey: 'TEST_ALERT',
                audit: { maNV: req.user.maNV, tenNV: req.user.tenNV, vaiTro: req.user.vaiTro, ip: req.ip },
                isTest: true,
            });
            const channels = await deliverToChannels(merged, formatted);
            pushHistory(tenantId, {
                at: new Date().toISOString(),
                eventKey: 'TEST_ALERT',
                maNV: req.user.maNV,
                channels,
            });

            const allOk = Object.values(channels).length > 0 && Object.values(channels).every((c) => c.ok);
            res.json({
                ok: allOk,
                message: allOk
                    ? '✅ Đã gửi cảnh báo thử nghiệm thành công!'
                    : '⚠️ Một số kênh gửi thất bại — vui lòng kiểm tra chi tiết bên dưới.',
                channels,
                recentDeliveries: getHistory(tenantId),
            });
        } catch (error) {
            guiLoi(res, error, 'Lỗi API Gửi thử cảnh báo gian lận:');
        }
    });
}

// [P1 - Fraud Velocity Rules] Phát hiện tự động Tích điểm khống (Loyalty Harvesting >= 4 đơn tiền mặt/ca)
// & Lạm dụng tần suất mã giảm giá (Discount Velocity > 2x trung bình quán)
async function kiemTraCanhBaoTanSuatGianLan(
    pool,
    { tenantId, branchId = null, maCaThuNgan, maNV, vaiTro = 4, maKH = null, phuongThucTT = 'TIEN_MAT', coGiamGia = false, maHoaDon = null, ghiAuditLog = null, ip = null }
) {
    if (!pool || !tenantId || !maCaThuNgan || typeof ghiAuditLog !== 'function') return;
    try {
        await pool.withTenant(tenantId, async (client) => {
            let resolvedBranchId = branchId ? String(branchId) : null;
            if (!resolvedBranchId) {
                const caRes = await client.query(
                    `SELECT COALESCE(NULLIF(BranchId, ''), 'DEFAULT') AS branch_id
                       FROM CaThuNgan
                      WHERE MaCaThuNgan = $1 AND COALESCE(TenantId, 'DEFAULT') = $2
                      LIMIT 1`,
                    [maCaThuNgan, tenantId]
                );
                resolvedBranchId = caRes.rows[0]?.branch_id || 'DEFAULT';
            }

            // 1. Loyalty Harvesting Rule: 1 MaKH xuất hiện >= 4 giao dịch TIEN_MAT hoặc HON_HOP có thành phần TIEN_MAT trong cùng 1 ca thu ngân
            if (maKH && (phuongThucTT === 'TIEN_MAT' || phuongThucTT === 'HON_HOP')) {
                const khCashRes = await client.query(
                    `SELECT COUNT(*)::int AS so_don,
                            MAX(COALESCE(to_jsonb(kh)->>'tenkh', to_jsonb(kh)->>'hoten')) AS ten_kh,
                            MAX(kh.SoDienThoai) AS sdt
                       FROM HoaDon hd
                       LEFT JOIN KhachHang kh ON kh.MaKH = hd.MaKH
                      WHERE COALESCE(hd.TenantId, 'DEFAULT') = $1
                        AND hd.MaCaThuNgan = $2
                        AND hd.MaKH = $3
                        AND hd.TrangThaiTT = 1
                        AND (
                            COALESCE(hd.PhuongThucTT, 'TIEN_MAT') = 'TIEN_MAT'
                            OR (
                                hd.PhuongThucTT = 'HON_HOP'
                                AND EXISTS (
                                    SELECT 1 FROM Order_Payments op
                                     WHERE op.MaHoaDon = hd.MaHoaDon AND op.PhuongThucTT = 'TIEN_MAT'
                                )
                            )
                        )`,
                    [tenantId, maCaThuNgan, maKH]
                );
                const soDon = Number(khCashRes.rows[0]?.so_don || 0);
                const tier = Math.floor(soDon / 4);
                if (soDon >= 4 && tier >= 1) {
                    const dupRes = await client.query(
                        `SELECT 1 FROM Audit_Logs
                          WHERE COALESCE(TenantId, 'DEFAULT') = $1
                            AND HanhDong = 'LOYALTY_HARVESTING_SUSPECTED'
                            AND MaDoiTuong = $2
                            AND GiaTriMoi->>'maCaThuNgan' = $3
                            AND COALESCE((GiaTriMoi->>'alertTier')::int, 1) >= $4
                          LIMIT 1`,
                        [tenantId, maKH, String(maCaThuNgan), tier]
                    );
                    if (dupRes.rows.length === 0) {
                        await ghiAuditLog(client, {
                            tenantId,
                            branchId: resolvedBranchId,
                            maNV,
                            vaiTro,
                            hanhDong: 'LOYALTY_HARVESTING_SUSPECTED',
                            doiTuong: 'KHACHHANG',
                            maDoiTuong: maKH,
                            giaTriMoi: {
                                maKH,
                                tenKH: khCashRes.rows[0]?.ten_kh || null,
                                soDienThoai: maskPhoneForRole(khCashRes.rows[0]?.sdt || null, 4),
                                maCaThuNgan,
                                maHoaDonMoiNhat: maHoaDon,
                                soDonTienMatTrongCa: soDon,
                                alertTier: tier,
                            },
                            lyDo: `Cảnh báo tự động: Khách hàng ${maKH} tích điểm ${soDon} đơn tiền mặt/hỗn hợp trong cùng Ca #${maCaThuNgan}`,
                            ip,
                        });
                    }
                }
            }

            // 2. Discount Velocity Rule: Tỷ lệ đơn áp giảm giá của thu ngân cao gấp > 2 lần trung bình chi nhánh trong ngày (khi đã có >= 4 đơn giảm giá)
            if (coGiamGia && maNV) {
                await client.query('SAVEPOINT sp_vel_disc');
                try {
                    const velRes = await client.query(
                        `SELECT
                            COUNT(*) FILTER (WHERE MaNV = $2)::int AS tong_don_nv,
                            COUNT(*) FILTER (WHERE MaNV = $2 AND (
                                COALESCE(TienGiamKM, 0) > 0
                                OR COALESCE(TienGiamDiem, 0) > 0
                                OR EXISTS (
                                    SELECT 1 FROM ChiTietHoaDon ct
                                     WHERE ct.MaHoaDon = HoaDon.MaHoaDon
                                       AND ct.TrangThaiPhaChe <> 'DaHuy'
                                       AND (COALESCE(ct.LaMonTang, FALSE) = TRUE OR COALESCE(ct.ChietKhauMon, 0) > 0)
                                )
                            ))::int AS don_giam_nv,
                            COUNT(*)::int AS tong_don_quan,
                            COUNT(*) FILTER (WHERE
                                COALESCE(TienGiamKM, 0) > 0
                                OR COALESCE(TienGiamDiem, 0) > 0
                                OR EXISTS (
                                    SELECT 1 FROM ChiTietHoaDon ct
                                     WHERE ct.MaHoaDon = HoaDon.MaHoaDon
                                       AND ct.TrangThaiPhaChe <> 'DaHuy'
                                       AND (COALESCE(ct.LaMonTang, FALSE) = TRUE OR COALESCE(ct.ChietKhauMon, 0) > 0)
                                )
                            )::int AS don_giam_quan
                           FROM HoaDon
                          WHERE COALESCE(TenantId, 'DEFAULT') = $1
                            AND COALESCE(NULLIF(BranchId, ''), 'DEFAULT') = $3
                            AND TrangThaiTT = 1
                            AND ThoiGianThanhToan >= (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
                        [tenantId, maNV, resolvedBranchId]
                    );
                    await client.query('RELEASE SAVEPOINT sp_vel_disc');
                    const r = velRes.rows[0] || {};
                    const tongNV = Number(r.tong_don_nv || 0);
                    const giamNV = Number(r.don_giam_nv || 0);
                    const tongQuan = Number(r.tong_don_quan || 0);
                    const giamQuan = Number(r.don_giam_quan || 0);

                    if (giamNV >= 4 && tongNV >= 4) {
                        const tyLeNV = giamNV / tongNV;
                        const donKhac = Math.max(0, tongQuan - tongNV);
                        const giamKhac = Math.max(0, giamQuan - giamNV);
                        const tyLeTB = donKhac >= 3 ? giamKhac / donKhac : 0.25;
                        const discTier = Math.floor(giamNV / 4);
                        if (tyLeNV > Math.max(0.5, tyLeTB * 2) && discTier >= 1) {
                            const dupDisc = await client.query(
                                `SELECT 1 FROM Audit_Logs
                                  WHERE COALESCE(TenantId, 'DEFAULT') = $1
                                    AND HanhDong = 'DISCOUNT_VELOCITY_ABUSE'
                                    AND MaDoiTuong = $2
                                    AND GiaTriMoi->>'maCaThuNgan' = $3
                                    AND COALESCE((GiaTriMoi->>'alertTier')::int, 1) >= $4
                                  LIMIT 1`,
                                [tenantId, maNV, String(maCaThuNgan), discTier]
                            );
                            if (dupDisc.rows.length === 0) {
                                await ghiAuditLog(client, {
                                    tenantId,
                                    branchId: resolvedBranchId,
                                    maNV,
                                    vaiTro,
                                    hanhDong: 'DISCOUNT_VELOCITY_ABUSE',
                                    doiTuong: 'NHANVIEN',
                                    maDoiTuong: maNV,
                                    giaTriMoi: {
                                        branchId: resolvedBranchId,
                                        maCaThuNgan,
                                        maHoaDonMoiNhat: maHoaDon,
                                        soDonGiamNV: giamNV,
                                        tongDonNV: tongNV,
                                        tyLeGiamNVPct: Math.round(tyLeNV * 1000) / 10,
                                        tyLeTrungBinhQuanPct: Math.round(tyLeTB * 1000) / 10,
                                        alertTier: discTier,
                                    },
                                    lyDo: `Cảnh báo tự động: Tỷ lệ áp ưu đãi của ${maNV} đạt ${Math.round(tyLeNV * 100)}% (${giamNV}/${tongNV} đơn)`,
                                    ip,
                                });
                            }
                        }
                    }
                } catch {
                    await client.query('ROLLBACK TO SAVEPOINT sp_vel_disc').catch(() => {});
                }
            }
        });
    } catch {
        // Không làm gián đoạn luồng bán hàng nếu truy vấn thống kê phụ gặp lỗi
    }
}

module.exports = {
    ALERT_EVENT_META,
    isPrivateOrReservedIp,
    kiemTraUrlWebhookAnToan,
    resolveAndValidateWebhookTarget,
    executePinnedWebhookHttpRequest,
    sendCustomWebhook,
    formatFraudAlertMessage,
    resolveAlertEventKey,
    khoiTaoCanhBaoGianLan,
    dispatchFraudAlertFromAudit,
    kiemTraCanhBaoTanSuatGianLan,
    registerFraudAlertRoutes,
};
