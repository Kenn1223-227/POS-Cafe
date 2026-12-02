/**
 * Wave 3B (P1-04) + Batch 3.1 (FS-048 / A1-016):
 * Object Storage Adapter cho ảnh chứng từ phiếu chi
 * Hỗ trợ STORAGE_PROVIDER=s3|r2|supabase|local.
 * Bảo mật: kiểm tra Magic Bytes thực tế, AbortController timeout mạng, kiểm tra path.sep chống traversal.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LOCAL_ROOT = path.resolve(__dirname, '..', 'uploads', 'receipts');
const DEFAULT_UPLOAD_TIMEOUT_MS = Math.max(1000, Number(process.env.STORAGE_UPLOAD_TIMEOUT_MS || 15000));

const MIME_ALIASES = {
    'image/webp': 'image/webp',
    'image/jpeg': 'image/jpeg',
    'image/jpg': 'image/jpeg',
    'image/png': 'image/png',
};

function sanitizeSegment(str, fallback = 'DEFAULT') {
    const cleaned = String(str || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    return cleaned || fallback;
}

/**
 * Kiểm tra Magic Bytes nhị phân thực tế của ảnh (PNG / JPEG / WEBP).
 */
function detectImageMagic(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 3) {
        throw new Error('INVALID_IMAGE_MAGIC_BYTES');
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
    ) {
        return { mimeType: 'image/png', ext: 'png' };
    }
    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return { mimeType: 'image/jpeg', ext: 'jpg' };
    }
    // WEBP: "RIFF" + 4 bytes + "WEBP"
    if (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return { mimeType: 'image/webp', ext: 'webp' };
    }
    throw new Error('INVALID_IMAGE_MAGIC_BYTES');
}

/**
 * Giải mã dataUrl (`data:image/webp;base64,...` hoặc `base64:...`) thành Buffer nhị phân kèm xác thực Magic Bytes.
 */
function decodeImagePayload(dataUrlOrBase64, fallbackMime = 'image/webp') {
    const raw = String(dataUrlOrBase64 || '').trim();
    let declaredMime = null;
    let base64Body = '';

    if (raw.startsWith('data:')) {
        const match = raw.match(/^data:([^;]+);base64,(.+)$/i);
        if (!match) {
            throw new Error('INVALID_DATA_URL');
        }
        const rawMime = match[1].trim().toLowerCase();
        if (!MIME_ALIASES[rawMime]) {
            throw new Error('UNSUPPORTED_IMAGE_MIME');
        }
        declaredMime = MIME_ALIASES[rawMime];
        base64Body = match[2].replace(/\s+/g, '');
    } else if (raw.startsWith('base64:')) {
        base64Body = raw.slice(7).replace(/\s+/g, '');
        const fb = String(fallbackMime || '').trim().toLowerCase();
        declaredMime = MIME_ALIASES[fb] || null;
    } else {
        throw new Error('INVALID_IMAGE_ENCODING');
    }

    if (!base64Body || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Body)) {
        throw new Error('INVALID_BASE64_PAYLOAD');
    }

    const buffer = Buffer.from(base64Body, 'base64');
    if (buffer.length === 0) {
        throw new Error('EMPTY_IMAGE_BUFFER');
    }

    const magic = detectImageMagic(buffer);
    if (declaredMime && declaredMime !== magic.mimeType) {
        throw new Error('MIME_MAGIC_MISMATCH');
    }

    return {
        buffer,
        mimeType: magic.mimeType,
        ext: magic.ext,
    };
}

function getConfiguredProvider() {
    const raw = String(process.env.STORAGE_PROVIDER || 'local').trim().toLowerCase();
    if (['s3', 'r2', 'supabase', 'local'].includes(raw)) return raw;
    return 'local';
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`STORAGE_UPLOAD_TIMEOUT (${timeoutMs}ms)`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function uploadToSupabase({ storageKey, buffer, mimeType, timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS }) {
    const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const bucket = String(process.env.SUPABASE_STORAGE_BUCKET || 'receipts').trim();
    if (!supabaseUrl || !serviceKey) {
        return null;
    }
    const uploadEndpoint = `${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${storageKey}`;
    const res = await fetchWithTimeout(
        uploadEndpoint,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${serviceKey}`,
                apikey: serviceKey,
                'Content-Type': mimeType,
                'x-upsert': 'true',
            },
            body: buffer,
        },
        timeoutMs
    );
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`SUPABASE_STORAGE_UPLOAD_FAILED (${res.status}): ${errText.slice(0, 200)}`);
    }
    const publicBase = String(process.env.STORAGE_PUBLIC_BASE_URL || `${supabaseUrl}/storage/v1/object/public/${bucket}`).replace(/\/+$/, '');
    return {
        storageProvider: 'SUPABASE',
        storageKey,
        storageUrl: `${publicBase}/${storageKey}`,
    };
}

async function uploadToS3Compatible({ provider, storageKey, buffer, mimeType, timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS }) {
    const endpoint = String(process.env.S3_ENDPOINT || process.env.R2_ENDPOINT || '').replace(/\/+$/, '');
    const bucket = String(process.env.S3_BUCKET || process.env.R2_BUCKET || '').trim();
    const accessKey = String(process.env.S3_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID || '').trim();
    const secretKey = String(process.env.S3_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY || '').trim();
    const region = String(process.env.S3_REGION || (provider === 'r2' ? 'auto' : 'ap-southeast-1')).trim();

    if (!endpoint || !bucket || !accessKey || !secretKey) {
        return null;
    }

    // AWS Signature Version 4 tối giản cho PUT Object (không cần SDK nặng)
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = crypto.createHash('sha256').update(buffer).digest('hex');

    const targetUrl = new URL(`${endpoint}/${encodeURIComponent(bucket)}/${storageKey}`);
    const canonicalUri = targetUrl.pathname;
    const canonicalHeaders = `host:${targetUrl.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

    const algorithm = 'AWS4-HMAC-SHA256';
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
        algorithm,
        amzDate,
        credentialScope,
        crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
    const kDate = hmac(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const authorization = `${algorithm} Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const res = await fetchWithTimeout(
        targetUrl.toString(),
        {
            method: 'PUT',
            headers: {
                'Content-Type': mimeType,
                'x-amz-content-sha256': payloadHash,
                'x-amz-date': amzDate,
                Authorization: authorization,
            },
            body: buffer,
        },
        timeoutMs
    );
    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`${provider.toUpperCase()}_UPLOAD_FAILED (${res.status}): ${errText.slice(0, 200)}`);
    }

    const publicBase = String(process.env.STORAGE_PUBLIC_BASE_URL || `${endpoint}/${bucket}`).replace(/\/+$/, '');
    return {
        storageProvider: provider.toUpperCase(),
        storageKey,
        storageUrl: `${publicBase}/${storageKey}`,
    };
}

function resolveSafeLocalPath(localRoot, storageKey) {
    const cleanKey = String(storageKey || '');
    if (!cleanKey || cleanKey.includes('\0')) return null;
    const resolvedRoot = path.resolve(localRoot);
    const absPath = path.resolve(resolvedRoot, cleanKey);
    const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    if (!absPath.startsWith(rootWithSep)) {
        return null;
    }
    return absPath;
}

async function uploadToLocal({ storageKey, buffer, idChungTu, localRoot = DEFAULT_LOCAL_ROOT }) {
    const absPath = resolveSafeLocalPath(localRoot, storageKey);
    if (!absPath) {
        throw new Error('INVALID_STORAGE_KEY');
    }
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, buffer);
    return {
        storageProvider: 'LOCAL',
        storageKey,
        storageUrl: `/api/uploads/receipt-photo/${idChungTu}`,
        localPath: absPath,
    };
}

/**
 * Upload ảnh chứng từ ra Object Storage (S3/R2/Supabase) hoặc fallback Local binary file.
 * Không nhồi chuỗi Base64 vào PostgreSQL.
 */
async function uploadReceiptPhoto({
    tenantId,
    idChungTu,
    dataUrl,
    mimeType = 'image/webp',
    localRoot = DEFAULT_LOCAL_ROOT,
    timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
}) {
    const decoded = decodeImagePayload(dataUrl, mimeType);
    const safeTenant = sanitizeSegment(tenantId, 'DEFAULT');
    const safeId = sanitizeSegment(idChungTu, `RCP_${Date.now()}`);
    const randomSuffix = crypto.randomBytes(6).toString('hex');
    const storageKey = `${safeTenant}/${safeId}_${randomSuffix}.${decoded.ext}`;

    const provider = getConfiguredProvider();
    let uploaded = null;

    if (provider === 'supabase') {
        uploaded = await uploadToSupabase({
            storageKey,
            buffer: decoded.buffer,
            mimeType: decoded.mimeType,
            timeoutMs,
        });
    } else if (provider === 's3' || provider === 'r2') {
        uploaded = await uploadToS3Compatible({
            provider,
            storageKey,
            buffer: decoded.buffer,
            mimeType: decoded.mimeType,
            timeoutMs,
        });
    }

    if (!uploaded) {
        uploaded = await uploadToLocal({ storageKey, buffer: decoded.buffer, idChungTu: safeId, localRoot });
    }

    return {
        ...uploaded,
        mimeType: decoded.mimeType,
        sizeBytes: decoded.buffer.length,
    };
}

/**
 * Đọc lại tệp ảnh nhị phân từ Local storage (khi xem lại qua API).
 */
async function readLocalReceiptPhoto(storageKey, localRoot = DEFAULT_LOCAL_ROOT) {
    const absPath = resolveSafeLocalPath(localRoot, storageKey);
    if (!absPath) return null;
    try {
        return await fs.promises.readFile(absPath);
    } catch {
        return null;
    }
}

module.exports = {
    DEFAULT_LOCAL_ROOT,
    DEFAULT_UPLOAD_TIMEOUT_MS,
    detectImageMagic,
    decodeImagePayload,
    resolveSafeLocalPath,
    getConfiguredProvider,
    uploadReceiptPhoto,
    readLocalReceiptPhoto,
};
