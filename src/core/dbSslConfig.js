/**
 * Xây dựng cấu hình SSL an toàn cho kết nối PostgreSQL.
 * Tuyệt đối không dùng rejectUnauthorized: false.
 */
function buildSslConfig(connStr) {
  if (process.env.DB_SSL_CA) {
    return {
      ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n'),
      rejectUnauthorized: true,
    };
  }
  const url = String(connStr || '');
  const isLocal =
    /(^|\/\/|@)(localhost|127\.0\.0\.1|\[::1\]|::1)(:|\/|\?|$)/i.test(url) ||
    /[?&]sslmode=disable(&|$)/i.test(url);
  return isLocal ? false : { rejectUnauthorized: true };
}

module.exports = { buildSslConfig };
