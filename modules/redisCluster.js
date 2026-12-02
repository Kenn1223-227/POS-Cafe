// =============================================================================
// Redis Cluster & Distributed Infrastructure Module (Phân hệ 7)
// - Tự động kích hoạt khi cấu hình REDIS_URL (Always-On multi-instance scaling)
// - Gắn @socket.io/redis-adapter cho Socket.IO khi cài gói `ioredis` + `@socket.io/redis-adapter`
// - Cung cấp bộ đếm Rate Limit, Distributed Cache & Distributed Soft-Lock với fallback LRU RAM có giới hạn
// =============================================================================
const { logger } = require('./observability');

const REDIS_URL = String(process.env.REDIS_URL || '').trim();
const DEFAULT_MAX_LOCAL_ENTRIES = Math.max(100, Number(process.env.RATE_LIMIT_LOCAL_MAX_ENTRIES || 10000));

let redisClient = null;
let redisSubClient = null;
let redisReady = false;
let socketAdapterMode = 'memory';

// Lua script nguyên tử cho INCR + PEXPIRE (chống race condition mất TTL trên Redis)
const ATOMIC_INCR_PEXPIRE_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {c, ttl}
`;

function tryCreateRedisClient(url) {
    if (!url) return null;
    try {
        // eslint-disable-next-line global-require
        const Redis = require('ioredis');
        const client = new Redis(url, {
            maxRetriesPerRequest: 2,
            enableReadyCheck: true,
            lazyConnect: true,
            retryStrategy: (times) => Math.min(times * 500, 10000),
        });
        client.on('ready', () => {
            redisReady = true;
            logger.info('Redis connected & ready for distributed rate-limiting / Socket.IO', {
                event: 'REDIS_READY',
            });
        });
        client.on('error', (err) => {
            redisReady = false;
            logger.warn('Redis error — falling back to in-memory store', {
                event: 'REDIS_ERROR',
                error: err?.message,
            });
        });
        client.on('close', () => {
            redisReady = false;
        });
        client.connect().catch(() => {
            redisReady = false;
        });
        return client;
    } catch {
        logger.info('REDIS_URL is configured but package `ioredis` is not installed — using in-memory mode', {
            event: 'REDIS_PACKAGE_MISSING',
        });
        return null;
    }
}

if (REDIS_URL) {
    redisClient = tryCreateRedisClient(REDIS_URL);
}

async function attachSocketIoRedisAdapter(io, opts = {}) {
    const isTestOverride = Boolean(opts.pubClient);
    const pubClient = opts.pubClient || redisClient;
    const hasConfiguredUrl = Boolean(opts.redisUrl || REDIS_URL || opts.pubClient);
    if (!hasConfiguredUrl || !pubClient) {
        if (!isTestOverride) socketAdapterMode = 'memory';
        return { enabled: false, mode: 'memory' };
    }
    let subClient = null;
    try {
        // eslint-disable-next-line global-require
        const { createAdapter } = opts.createAdapter ? { createAdapter: opts.createAdapter } : require('@socket.io/redis-adapter');
        subClient = pubClient.duplicate();
        if (!isTestOverride) {
            redisSubClient = subClient;
        }
        subClient.on('error', (err) => {
            logger.warn('Redis Socket.IO subClient error', { error: err?.message });
        });
        if (typeof pubClient.connect === 'function' && pubClient.status === 'wait') {
            await pubClient.connect();
        }
        // Không nuốt lỗi subClient.connect() (FS-047): nếu thất bại phải rơi về catch và giữ mode = 'memory'
        await subClient.connect();
        io.adapter(createAdapter(pubClient, subClient));
        if (!isTestOverride) {
            socketAdapterMode = 'redis';
        }
        logger.info('Socket.IO Redis Adapter attached (multi-instance ready)', {
            event: 'SOCKET_REDIS_ADAPTER_READY',
        });
        return { enabled: true, mode: 'redis' };
    } catch (err) {
        if (subClient) {
            try {
                subClient.disconnect?.();
            } catch {
                // ignore
            }
        }
        if (!isTestOverride) {
            if (redisSubClient === subClient) {
                redisSubClient = null;
            }
            socketAdapterMode = 'memory';
        }
        logger.warn('Could not attach @socket.io/redis-adapter — keeping single-instance memory adapter', {
            error: err?.message,
        });
        return { enabled: false, mode: 'memory', error: err?.message || 'REDIS_ADAPTER_CONNECT_FAILED' };
    }
}

function evictLruIfNeeded(map, maxEntries) {
    if (map.size < maxEntries) return;
    const now = Date.now();
    for (const [k, v] of map) {
        if (v && v.expiresAt !== undefined && v.expiresAt <= now) {
            map.delete(k);
        }
    }
    while (map.size >= maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
}

// =============================================================================
// Distributed Rate Limit Store (Redis INCR + PEXPIRE, fallback LRU RAM Map có giới hạn)
// =============================================================================
function createRateLimitStore(prefix = 'rl', options = {}) {
    const maxEntries = Math.max(10, Number(options.maxEntries || DEFAULT_MAX_LOCAL_ENTRIES));
    const localMap = new Map(); // key -> { count, expiresAt }

    const getLocal = (key) => {
        const entry = localMap.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            localMap.delete(key);
            return null;
        }
        // Refresh LRU recency
        localMap.delete(key);
        localMap.set(key, entry);
        return entry;
    };

    const get = async (key) => {
        const fullKey = `${prefix}:${key}`;
        if (redisClient && redisReady) {
            try {
                const [rawVal, ttlMs] = await Promise.all([
                    redisClient.get(fullKey),
                    redisClient.pttl(fullKey),
                ]);
                const count = Number(rawVal || 0);
                if (count > 0 && ttlMs > 0) {
                    return { dem: count, hetHan: Date.now() + ttlMs };
                }
                return null;
            } catch {
                // fallback RAM
            }
        }
        const entry = getLocal(fullKey);
        return entry ? { dem: entry.count, hetHan: entry.expiresAt } : null;
    };

    const increment = async (key, windowMs) => {
        const fullKey = `${prefix}:${key}`;
        const safeWindowMs = Math.max(1000, Number(windowMs) || 60000);
        if (redisClient && redisReady) {
            try {
                const res = await redisClient.eval(
                    ATOMIC_INCR_PEXPIRE_LUA,
                    1,
                    fullKey,
                    String(safeWindowMs)
                );
                const count = Number(Array.isArray(res) ? res[0] : 1);
                const ttlMs = Number(Array.isArray(res) ? res[1] : safeWindowMs);
                return { dem: count, hetHan: Date.now() + Math.max(1000, ttlMs) };
            } catch {
                // fallback RAM
            }
        }
        const existing = getLocal(fullKey);
        if (existing) {
            existing.count += 1;
            localMap.delete(fullKey);
            localMap.set(fullKey, existing);
            return { dem: existing.count, hetHan: existing.expiresAt };
        }
        evictLruIfNeeded(localMap, maxEntries);
        const expiresAt = Date.now() + safeWindowMs;
        localMap.set(fullKey, { count: 1, expiresAt });
        return { dem: 1, hetHan: expiresAt };
    };

    const reset = async (key) => {
        const fullKey = `${prefix}:${key}`;
        localMap.delete(fullKey);
        if (redisClient && redisReady) {
            try {
                await redisClient.del(fullKey);
            } catch {
                // ignore
            }
        }
    };

    const cleanup = () => {
        const now = Date.now();
        for (const [k, v] of localMap) {
            if (v.expiresAt <= now) localMap.delete(k);
        }
    };

    const size = () => localMap.size;

    return { get, increment, reset, cleanup, size, maxEntries };
}

// =============================================================================
// Distributed Short-TTL JSON Cache (dùng cho staffStatusCache đa node + fallback LRU)
// =============================================================================
function createDistributedCache(prefix = 'cache', options = {}) {
    const defaultTtlMs = Math.max(1000, Number(options.ttlMs || 30000));
    const maxEntries = Math.max(50, Number(options.maxEntries || 5000));
    const localMap = new Map(); // key -> { value, expiresAt }

    const getLocal = (key) => {
        const entry = localMap.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            localMap.delete(key);
            return null;
        }
        localMap.delete(key);
        localMap.set(key, entry);
        return entry.value;
    };

    const setLocal = (key, value, ttlMs) => {
        if (!localMap.has(key)) {
            evictLruIfNeeded(localMap, maxEntries);
        } else {
            localMap.delete(key);
        }
        localMap.set(key, { value, expiresAt: Date.now() + ttlMs });
    };

    const get = async (key) => {
        const fullKey = `${prefix}:${key}`;
        if (redisClient && redisReady) {
            try {
                const raw = await redisClient.get(fullKey);
                if (!raw) return null;
                const parsed = JSON.parse(raw);
                setLocal(fullKey, parsed, defaultTtlMs);
                return parsed;
            } catch {
                // fallback RAM
            }
        }
        return getLocal(fullKey);
    };

    const set = async (key, value, ttlMs = defaultTtlMs) => {
        const fullKey = `${prefix}:${key}`;
        const safeTtl = Math.max(1000, Number(ttlMs) || defaultTtlMs);
        setLocal(fullKey, value, safeTtl);
        if (redisClient && redisReady) {
            try {
                await redisClient.set(fullKey, JSON.stringify(value), 'PX', safeTtl);
            } catch {
                // ignore Redis write failure, local LRU still holds value
            }
        }
    };

    const del = async (key) => {
        const fullKey = `${prefix}:${key}`;
        localMap.delete(fullKey);
        if (redisClient && redisReady) {
            try {
                await redisClient.del(fullKey);
            } catch {
                // ignore
            }
        }
    };

    const delMatching = async (predicate, redisPattern = null) => {
        for (const k of [...localMap.keys()]) {
            const rawKey = k.startsWith(`${prefix}:`) ? k.slice(prefix.length + 1) : k;
            if (predicate(rawKey)) localMap.delete(k);
        }
        if (redisClient && redisReady && redisPattern) {
            try {
                let cursor = '0';
                do {
                    const [nextCursor, keys] = await redisClient.scan(
                        cursor,
                        'MATCH',
                        `${prefix}:${redisPattern}`,
                        'COUNT',
                        100
                    );
                    cursor = nextCursor;
                    if (Array.isArray(keys) && keys.length > 0) {
                        await redisClient.del(...keys);
                    }
                } while (cursor !== '0');
            } catch {
                // ignore
            }
        }
    };

    const cleanup = () => {
        const now = Date.now();
        for (const [k, v] of localMap) {
            if (v.expiresAt <= now) localMap.delete(k);
        }
    };

    return { get, set, del, delMatching, cleanup };
}

// =============================================================================
// Distributed Soft-Lock Store (Redis Hash theo bucket + fallback RAM có TTL)
// =============================================================================
function createDistributedLockStore(prefix = 'lock', options = {}) {
    const defaultTtlMs = Math.max(5000, Number(options.ttlMs || 45000));
    const maxEntries = Math.max(100, Number(options.maxEntries || 5000));
    // localBuckets: bucket -> Map(key -> entry)
    const localBuckets = new Map();
    // socketIndex: socketId -> Set(`${bucket}::${key}`)
    const socketIndex = new Map();

    const pruneLocalBucket = (bucket) => {
        const bMap = localBuckets.get(bucket);
        if (!bMap) return [];
        const now = Date.now();
        const active = [];
        for (const [k, entry] of bMap.entries()) {
            if (entry.expiresAt <= now) {
                bMap.delete(k);
            } else {
                active.push(entry);
            }
        }
        if (bMap.size === 0) localBuckets.delete(bucket);
        return active;
    };

    const trackSocket = (socketId, bucket, key) => {
        if (!socketId) return;
        let s = socketIndex.get(socketId);
        if (!s) {
            if (socketIndex.size >= maxEntries) {
                const oldest = socketIndex.keys().next().value;
                if (oldest !== undefined) socketIndex.delete(oldest);
            }
            s = new Set();
            socketIndex.set(socketId, s);
        }
        s.add(JSON.stringify([bucket, key]));
    };

    const untrackSocket = (socketId, bucket, key) => {
        if (!socketId) return;
        const s = socketIndex.get(socketId);
        if (!s) return;
        s.delete(JSON.stringify([bucket, key]));
        if (s.size === 0) socketIndex.delete(socketId);
    };

    const acquire = async ({ bucket, key, maNV, socketId, entry, ttlMs = defaultTtlMs }) => {
        const safeTtl = Math.max(5000, Number(ttlMs) || defaultTtlMs);
        const now = Date.now();
        const nextEntry = { ...entry, expiresAt: now + safeTtl };
        const redisHashKey = `${prefix}:${bucket}`;

        if (redisClient && redisReady) {
            try {
                const rawExisting = await redisClient.hget(redisHashKey, key);
                if (rawExisting) {
                    const existing = JSON.parse(rawExisting);
                    if (
                        existing &&
                        existing.expiresAt > now &&
                        existing.socketId !== socketId &&
                        existing.maNV !== maNV
                    ) {
                        return { ok: false, existing };
                    }
                    if (existing?.socketId && existing.socketId !== socketId) {
                        untrackSocket(existing.socketId, bucket, key);
                    }
                }
                await redisClient.hset(redisHashKey, key, JSON.stringify(nextEntry));
                await redisClient.pexpire(redisHashKey, safeTtl * 2);
                trackSocket(socketId, bucket, key);
                return { ok: true, entry: nextEntry };
            } catch {
                // fallback RAM
            }
        }

        pruneLocalBucket(bucket);
        let bMap = localBuckets.get(bucket);
        if (!bMap) {
            bMap = new Map();
            localBuckets.set(bucket, bMap);
        }
        const existing = bMap.get(key);
        if (existing && existing.expiresAt > now && existing.socketId !== socketId && existing.maNV !== maNV) {
            return { ok: false, existing };
        }
        if (existing?.socketId && existing.socketId !== socketId) {
            untrackSocket(existing.socketId, bucket, key);
        }
        bMap.set(key, nextEntry);
        trackSocket(socketId, bucket, key);
        return { ok: true, entry: nextEntry };
    };

    const release = async ({ bucket, key, maNV, socketId }) => {
        const redisHashKey = `${prefix}:${bucket}`;
        if (redisClient && redisReady) {
            try {
                const rawExisting = await redisClient.hget(redisHashKey, key);
                if (rawExisting) {
                    const existing = JSON.parse(rawExisting);
                    if (existing && (existing.socketId === socketId || existing.maNV === maNV)) {
                        await redisClient.hdel(redisHashKey, key);
                        untrackSocket(existing.socketId, bucket, key);
                        return true;
                    }
                    return false;
                }
            } catch {
                // fallback RAM
            }
        }
        const bMap = localBuckets.get(bucket);
        if (!bMap) return false;
        const existing = bMap.get(key);
        if (existing && (existing.socketId === socketId || existing.maNV === maNV)) {
            bMap.delete(key);
            if (bMap.size === 0) localBuckets.delete(bucket);
            untrackSocket(existing.socketId, bucket, key);
            return true;
        }
        return false;
    };

    const listBucket = async (bucket) => {
        const redisHashKey = `${prefix}:${bucket}`;
        const now = Date.now();
        if (redisClient && redisReady) {
            try {
                const all = await redisClient.hgetall(redisHashKey);
                const active = [];
                const expiredKeys = [];
                for (const [k, raw] of Object.entries(all || {})) {
                    try {
                        const entry = JSON.parse(raw);
                        if (entry && entry.expiresAt > now) active.push(entry);
                        else expiredKeys.push(k);
                    } catch {
                        expiredKeys.push(k);
                    }
                }
                if (expiredKeys.length > 0) {
                    await redisClient.hdel(redisHashKey, ...expiredKeys).catch(() => {});
                }
                return active;
            } catch {
                // fallback RAM
            }
        }
        return pruneLocalBucket(bucket);
    };

    const releaseBySocketId = async (socketId) => {
        const touchedBuckets = new Set();
        const tracked = socketIndex.get(socketId);
        if (tracked && tracked.size > 0) {
            for (const pairJson of [...tracked]) {
                try {
                    const [bucket, key] = JSON.parse(pairJson);
                    const redisHashKey = `${prefix}:${bucket}`;
                    if (redisClient && redisReady) {
                        const raw = await redisClient.hget(redisHashKey, key).catch(() => null);
                        if (raw) {
                            const entry = JSON.parse(raw);
                            if (entry?.socketId === socketId) {
                                await redisClient.hdel(redisHashKey, key).catch(() => {});
                                touchedBuckets.add(bucket);
                            }
                        }
                    }
                    const bMap = localBuckets.get(bucket);
                    if (bMap) {
                        const localEntry = bMap.get(key);
                        if (localEntry?.socketId === socketId) {
                            bMap.delete(key);
                            if (bMap.size === 0) localBuckets.delete(bucket);
                            touchedBuckets.add(bucket);
                        }
                    }
                } catch {
                    // ignore
                }
            }
            socketIndex.delete(socketId);
        }
        return [...touchedBuckets];
    };

    return { acquire, release, listBucket, releaseBySocketId };
}

function getRedisStatus() {
    return {
        configured: Boolean(REDIS_URL),
        connected: Boolean(redisClient && redisReady),
        socketAdapter: socketAdapterMode,
        rateLimitStore: redisClient && redisReady ? 'redis' : 'memory',
    };
}

async function closeRedisClients() {
    const targets = [redisSubClient, redisClient].filter(Boolean);
    redisSubClient = null;
    redisClient = null;
    redisReady = false;
    await Promise.allSettled(
        targets.map(async (c) => {
            try {
                await Promise.race([
                    c.quit(),
                    new Promise((resolve) => setTimeout(resolve, 400).unref?.() || setTimeout(resolve, 400)),
                ]);
            } catch {
                // ignore
            }
            try {
                c.disconnect();
            } catch {
                // ignore
            }
        })
    );
}

module.exports = {
    attachSocketIoRedisAdapter,
    createRateLimitStore,
    createDistributedCache,
    createDistributedLockStore,
    getRedisStatus,
    closeRedisClients,
    ATOMIC_INCR_PEXPIRE_LUA,
};
