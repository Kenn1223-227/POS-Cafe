'use strict';

const fs = require('node:fs');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const FORBIDDEN_REMOTE_SSLMODES = new Set(['disable', 'allow', 'prefer', 'no-verify']);
const FORBIDDEN_REMOTE_SSL_FLAGS = new Set(['false', '0', 'no-verify', 'disable', 'allow', 'prefer']);

function createSecurityConfigError(message) {
  const err = new Error(`SECURITY_CONFIG_ERROR: ${message}`);
  err.code = 'SECURITY_CONFIG_ERROR';
  return err;
}

function sanitizeConnectionErrorText(text) {
  return String(text || '')
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, '[REDACTED_DB_URL]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]');
}

function parsePgHostAndSslMode(connStr) {
  const raw = String(connStr || '').trim();
  if (!raw) {
    return { hostname: '', sslmode: '', sslFlag: '', uselibpqcompat: '' };
  }
  try {
    const parsed = new URL(raw);
    const hostname = String(parsed.hostname || '').trim().toLowerCase();
    const sslmode = String(parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
    const sslFlag = String(parsed.searchParams.get('ssl') || '').trim().toLowerCase();
    const uselibpqcompat = String(parsed.searchParams.get('uselibpqcompat') || '').trim().toLowerCase();
    return { hostname, sslmode, sslFlag, uselibpqcompat };
  } catch {
    const sslMatch = raw.match(/[?&]sslmode=([^&#]+)/i);
    const sslFlagMatch = raw.match(/[?&]ssl=([^&#]+)/i);
    const compatMatch = raw.match(/[?&]uselibpqcompat=([^&#]+)/i);
    const sslmode = sslMatch ? decodeURIComponent(sslMatch[1]).trim().toLowerCase() : '';
    const sslFlag = sslFlagMatch ? decodeURIComponent(sslFlagMatch[1]).trim().toLowerCase() : '';
    const uselibpqcompat = compatMatch ? decodeURIComponent(compatMatch[1]).trim().toLowerCase() : '';
    const withoutQuery = raw.split(/[?#]/)[0];
    const authority = withoutQuery.includes('://') ? withoutQuery.split('://').slice(1).join('://') : withoutQuery;
    const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const hostOnly = hostPort.startsWith('[')
      ? hostPort.slice(0, hostPort.indexOf(']') + 1).toLowerCase()
      : hostPort.split(':')[0].trim().toLowerCase();
    return {
      hostname: LOOPBACK_HOSTS.has(hostOnly) ? hostOnly : '',
      sslmode,
      sslFlag,
      uselibpqcompat,
    };
  }
}

function resolveSslCa(env = process.env) {
  const safeEnv = env || {};

  const inlineCa = String(safeEnv.DB_SSL_CA || '');
  if (inlineCa.trim()) {
    return inlineCa.replace(/\\n/g, '\n');
  }

  const base64Ca = String(safeEnv.DB_SSL_CA_BASE64 || '').trim();
  if (base64Ca) {
    const decoded = Buffer.from(base64Ca, 'base64').toString('utf8');
    if (!decoded.trim()) {
      throw createSecurityConfigError('DB_SSL_CA_BASE64 giải mã ra nội dung rỗng');
    }
    return decoded;
  }

  for (const envKey of ['DB_SSL_CA_PATH', 'PGSSLROOTCERT']) {
    const caPath = String(safeEnv[envKey] || '').trim();
    if (!caPath) continue;
    let pem;
    try {
      pem = fs.readFileSync(caPath, 'utf8');
    } catch (err) {
      throw createSecurityConfigError(`Không thể đọc chứng chỉ CA từ ${envKey}: ${err.code || err.message}`);
    }
    if (!pem || !pem.trim()) {
      throw createSecurityConfigError(`Tệp chứng chỉ CA tại ${envKey} bị rỗng`);
    }
    return pem;
  }

  return null;
}

/**
 * Xây dựng cấu hình SSL/TLS xác thực chứng chỉ bắt buộc cho kết nối PostgreSQL.
 * Trả về `false` chỉ cho loopback nội bộ; mọi kết nối từ xa luôn bật `rejectUnauthorized: true`.
 */
function buildSslConfig(connStr, env = process.env) {
  const { hostname, sslmode, sslFlag } = parsePgHostAndSslMode(connStr);

  if (sslmode === 'no-verify' || sslFlag === 'no-verify') {
    throw createSecurityConfigError('Cấm sslmode=no-verify trên kết nối PostgreSQL vì bỏ qua xác thực chứng chỉ TLS');
  }

  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (isLoopback) {
    return false;
  }

  if (sslmode && FORBIDDEN_REMOTE_SSLMODES.has(sslmode)) {
    throw createSecurityConfigError(`Cấm sslmode=${sslmode} trên kết nối PostgreSQL từ xa (yêu cầu TLS verified)`);
  }
  if (sslFlag && FORBIDDEN_REMOTE_SSL_FLAGS.has(sslFlag)) {
    throw createSecurityConfigError(`Cấm tham số ssl=${sslFlag} trên kết nối PostgreSQL từ xa (yêu cầu TLS verified)`);
  }

  const ca = resolveSslCa(env);
  return ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true };
}

/**
 * Xóa tham số query `sslmode`/`ssl`/`uselibpqcompat` khỏi connection string để pg-connection-string
 * không ghi đè object `ssl` (bao gồm custom CA và rejectUnauthorized: true).
 */
function stripSslModeFromUrl(connStr) {
  const raw = String(connStr || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    for (const key of ['sslmode', 'ssl', 'uselibpqcompat']) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return raw
      .replace(/([?&])(?:sslmode|ssl|uselibpqcompat)=[^&#]*(&|$)/gi, (_m, sep, tail) =>
        sep === '?' && tail === '&' ? '?' : tail === '&' ? '&' : ''
      )
      .replace(/[?&]$/, '');
  }
}

/**
 * Chuẩn hóa PostgreSQL connection string tương thích với cấu hình SSL an toàn.
 * Khi kết nối dùng SSL object (non-loopback), xóa `sslmode=`/`ssl=`/`uselibpqcompat=` khỏi URL để tránh xung đột với `pg`.
 */
function sanitizePgConnectionString(connStr, env = process.env) {
  const raw = String(connStr || '').trim();
  if (!raw) return '';
  const sslConfig = buildSslConfig(raw, env);
  if (!sslConfig) {
    return raw;
  }
  return stripSslModeFromUrl(raw);
}

module.exports = {
  buildSslConfig,
  stripSslModeFromUrl,
  sanitizePgConnectionString,
  createSecurityConfigError,
  sanitizeConnectionErrorText,
};
