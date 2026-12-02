'use strict';

const crypto = require('crypto');

const TOKEN_PREFIX = 'PRT1';
const DEFAULT_PRINT_TOKEN_TTL_MS = 15 * 60 * 1000;

function getPrintTokenSecret() {
    const secret = String(process.env.PRINT_TOKEN_SECRET || process.env.JWT_SECRET || '').trim();
    if (!secret) {
        if (process.env.NODE_ENV === 'production') {
            throw new Error('PRINT_TOKEN_SECRET hoặc JWT_SECRET phải được cấu hình trong production!');
        }
        return 'dev_only_fallback_print_token_secret_do_not_use_in_prod';
    }
    return secret;
}

function toBase64Url(bufOrStr) {
    return Buffer.from(bufOrStr)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function fromBase64Url(str) {
    let b64 = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    return Buffer.from(b64, 'base64');
}

function signPayloadSegment(payloadB64) {
    return toBase64Url(crypto.createHmac('sha256', getPrintTokenSecret()).update(payloadB64).digest());
}

/**
 * Sinh printToken có chữ ký HMAC-SHA256 (chống tự ghép chuỗi regex PRT-...).
 */
function issueSignedPrintToken({
    tenantId = 'DEFAULT',
    branchId = 'DEFAULT',
    maHoaDon,
    soLanIn,
    kind = 'RECEIPT',
    ttlMs = DEFAULT_PRINT_TOKEN_TTL_MS,
}) {
    const nowMs = Date.now();
    const payload = {
        t: String(tenantId || 'DEFAULT'),
        b: String(branchId || 'DEFAULT'),
        hd: String(maHoaDon || ''),
        c: Number(soLanIn || 1),
        k: String(kind || 'RECEIPT').toUpperCase(),
        n: crypto.randomBytes(12).toString('hex'),
        iat: nowMs,
        exp: nowMs + Math.max(60000, Number(ttlMs) || DEFAULT_PRINT_TOKEN_TTL_MS),
    };
    const payloadB64 = toBase64Url(JSON.stringify(payload));
    const sigB64 = signPayloadSegment(payloadB64);
    return `${TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

/**
 * Xác thực chữ ký HMAC-SHA256 & thời hạn token in.
 */
function verifySignedPrintToken(rawToken) {
    const token = String(rawToken || '').trim();
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
        return { ok: false, code: 'PRINT_TOKEN_INVALID_SIGNATURE', message: 'printToken không đúng định dạng chữ ký bảo mật!' };
    }
    const [, payloadB64, sigB64] = parts;
    const expectedSig = signPayloadSegment(payloadB64);
    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return { ok: false, code: 'PRINT_TOKEN_INVALID_SIGNATURE', message: 'Chữ ký printToken không hợp lệ hoặc bị giả mạo!' };
    }
    let payload;
    try {
        payload = JSON.parse(fromBase64Url(payloadB64).toString('utf8'));
    } catch {
        return { ok: false, code: 'PRINT_TOKEN_MALFORMED', message: 'Payload printToken không hợp lệ!' };
    }
    if (!payload || !payload.hd || !payload.n || !Number.isFinite(Number(payload.exp))) {
        return { ok: false, code: 'PRINT_TOKEN_MALFORMED', message: 'Payload printToken thiếu trường bắt buộc!' };
    }
    if (Date.now() > Number(payload.exp)) {
        return { ok: false, code: 'PRINT_TOKEN_EXPIRED', message: 'printToken đã hết hạn, vui lòng xin cấp lại lệnh in!' };
    }
    return {
        ok: true,
        payload,
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    };
}

module.exports = {
    issueSignedPrintToken,
    verifySignedPrintToken,
};
