/**
 * Kiểm tra chuỗi ngày chuẩn YYYY-MM-DD hợp lệ theo lịch (chặn PG 22007 như '2026-02-31').
 */
function isValidIsoDate(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const dt = new Date(Date.UTC(year, month - 1, day));
    return (
        dt.getUTCFullYear() === year &&
        dt.getUTCMonth() === month - 1 &&
        dt.getUTCDate() === day
    );
}

/**
 * Chuẩn hóa chuỗi ngày YYYY-MM-DD hoặc trả null nếu rỗng, ném lỗi 400 nếu sai định dạng.
 */
function parseOptionalIsoDate(value, fieldName = 'date', LoiClass = Error) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return null;
    }
    const str = String(value).trim();
    if (!isValidIsoDate(str)) {
        const err = new LoiClass(400, `${fieldName} phải đúng định dạng ngày YYYY-MM-DD hợp lệ!`);
        err.status = 400;
        err.statusCode = 400;
        err.code = 'INVALID_DATE_FORMAT';
        throw err;
    }
    return str;
}

/**
 * Ghi vào Map có giới hạn kích thước tối đa (FIFO/LRU nhẹ) để tránh rò rỉ bộ nhớ Unbounded RAM Map.
 */
function setBoundedMap(map, key, value, maxSize = 2000) {
    if (map.has(key)) {
        map.delete(key);
    } else if (map.size >= maxSize) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
}

module.exports = {
    isValidIsoDate,
    parseOptionalIsoDate,
    setBoundedMap,
};
