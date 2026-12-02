'use strict';

const jwt = require('jsonwebtoken');
const {
    TRAM_CHE_BIEN_HOP_LE,
    roomTen,
} = require('./auditAndSecurity');
const { createDistributedLockStore } = require('../../modules/redisCluster');
const {
    VALID_STATIONS,
    normalizeBranchId,
    normalizeStation,
    roomBranchPos,
    roomBranchKds,
    roomBranchExpo,
    roomBranchWaiter,
    roomBranchQr,
} = require('../../modules/kdsPhase2Engine');

const TABLE_LOCK_TTL_MS = 45 * 1000;
const tableCheckoutLockStore = createDistributedLockStore('table_checkout_lock', {
    ttlMs: TABLE_LOCK_TTL_MS,
    maxEntries: 5000,
});

const SOCKET_ROLE_ALIASES = {
    POS: 'POS',
    THUNGAN: 'POS',
    CASHIER: 'POS',
    WAITER: 'WAITER',
    PHUCVU: 'WAITER',
    KDS: 'KDS',
    BARISTA: 'KDS',
    EXPO: 'EXPO',
    QR: 'QR',
};

const LEGACY_ROLE_FOR_CANONICAL = {
    POS: 'thungan',
    WAITER: 'phucvu',
    KDS: 'barista',
    EXPO: 'barista',
};

function normalizeSocketRole(role) {
    const clean = String(role || '').trim().toUpperCase();
    return SOCKET_ROLE_ALIASES[clean] || null;
}

function roomTenantRole(tenantId, role) {
    const tId = String(tenantId || 'DEFAULT');
    const canon = normalizeSocketRole(role) || 'POS';
    return `t:${tId}:role:${canon}`;
}

function isDefaultBranchId(tenantId, branchId) {
    const tId = String(tenantId || 'DEFAULT');
    const clean = String(branchId || '').trim();
    if (!clean) return true;
    const upper = clean.toUpperCase();
    return upper === 'DEFAULT' || upper === 'ALL' || clean === `${tId}_MAIN`;
}

function resolveBranchRooms(
    tenantId,
    branchId = 'DEFAULT',
    roles = ['POS'],
    { station = 'ALL', includeLegacy } = {}
) {
    const tId = String(tenantId || 'DEFAULT');
    const rawBranch = String(branchId || '').trim();
    const isDefault = isDefaultBranchId(tId, rawBranch);
    const bId = normalizeBranchId(rawBranch || 'DEFAULT');
    const branchTargets = isDefault
        ? [...new Set(['DEFAULT', bId === 'ALL' ? 'DEFAULT' : bId, `${tId}_MAIN`])]
        : [bId];

    const roleList = (Array.isArray(roles) ? roles : [roles])
        .map(normalizeSocketRole)
        .filter(Boolean);
    const canonRoles = roleList.length > 0 ? [...new Set(roleList)] : ['POS'];
    const st = normalizeStation(station || 'ALL');
    const rooms = new Set();

    for (const br of branchTargets) {
        for (const r of canonRoles) {
            if (r === 'POS') {
                rooms.add(roomBranchPos(tId, br));
            } else if (r === 'WAITER') {
                rooms.add(roomBranchWaiter(tId, br));
            } else if (r === 'EXPO') {
                rooms.add(roomBranchExpo(tId, br));
            } else if (r === 'QR') {
                rooms.add(roomBranchQr(tId, br));
            } else if (r === 'KDS') {
                if (st === 'ALL') {
                    for (const s of VALID_STATIONS) rooms.add(roomBranchKds(tId, br, s));
                    rooms.add(roomBranchKds(tId, br, 'ALL'));
                } else {
                    rooms.add(roomBranchKds(tId, br, st));
                    rooms.add(roomBranchKds(tId, br, 'ALL'));
                }
            }
        }
    }

    // Controlled legacy fallback: chỉ bật mặc định cho chi nhánh DEFAULT/MAIN (không rò rỉ chéo chi nhánh ở chuỗi đa chi nhánh).
    // Gộp chung vào cùng 1 lệnh io.to([...rooms]).emit() để Socket.IO tự chống bắn trùng 100%.
    const shouldIncludeLegacy = typeof includeLegacy === 'boolean' ? includeLegacy : isDefault;
    if (shouldIncludeLegacy) {
        for (const r of canonRoles) {
            const legacyRole = LEGACY_ROLE_FOR_CANONICAL[r];
            if (legacyRole) rooms.add(roomTen(tId, legacyRole));
        }
    }

    return [...rooms];
}

/**
 * Phát sự kiện chuẩn phòng 3 tầng cho đúng 1 Chi nhánh (Tenant -> Branch -> Role/Station).
 * Luôn gom toàn bộ phòng đích vào 1 lệnh io.to(rooms).emit() duy nhất để chống bắn trùng sự kiện.
 */
function emitToBranch(
    io,
    {
        tenantId = 'DEFAULT',
        branchId = 'DEFAULT',
        roles = ['POS'],
        station = 'ALL',
        event,
        payload,
        includeLegacy,
    } = {}
) {
    if (!io || !event) return [];
    const rooms = resolveBranchRooms(tenantId, branchId, roles, { station, includeLegacy });
    if (rooms.length > 0) {
        io.to(rooms).emit(event, payload);
    }
    return rooms;
}

/**
 * Phát sự kiện toàn Tenant cho các vai trò chỉ định (ví dụ: cập nhật topping/modifier toàn cục,
 * VietQR chưa khớp hóa đơn...). Dùng phòng `t:{tenantId}:role:{ROLE}` + 3 tầng DEFAULT + fallback legacy có kiểm soát.
 */
function emitToTenant(
    io,
    {
        tenantId = 'DEFAULT',
        roles = ['POS', 'WAITER', 'KDS', 'EXPO'],
        station = 'ALL',
        event,
        payload,
        includeLegacy = true,
    } = {}
) {
    if (!io || !event) return [];
    const tId = String(tenantId || 'DEFAULT');
    const roleList = (Array.isArray(roles) ? roles : [roles])
        .map(normalizeSocketRole)
        .filter(Boolean);
    const canonRoles = roleList.length > 0 ? [...new Set(roleList)] : ['POS', 'WAITER', 'KDS', 'EXPO'];

    const rooms = new Set(
        resolveBranchRooms(tId, 'DEFAULT', canonRoles, { station, includeLegacy })
    );
    for (const r of canonRoles) {
        rooms.add(roomTenantRole(tId, r));
    }

    const roomList = [...rooms];
    if (roomList.length > 0) {
        io.to(roomList).emit(event, payload);
    }
    return roomList;
}

/**
 * Phát sự kiện theo 1 vai trò cụ thể (nếu có branchId cụ thể -> bắn 3 tầng theo chi nhánh;
 * nếu không có branchId hoặc branchId === 'ALL' -> bắn toàn Tenant cho vai trò đó).
 */
function emitToRole(
    io,
    {
        tenantId = 'DEFAULT',
        branchId = null,
        role = 'POS',
        station = 'ALL',
        event,
        payload,
        includeLegacy,
    } = {}
) {
    const cleanBranch = String(branchId || '').trim();
    if (!cleanBranch || cleanBranch.toUpperCase() === 'ALL') {
        return emitToTenant(io, {
            tenantId,
            roles: [role],
            station,
            event,
            payload,
            includeLegacy: typeof includeLegacy === 'boolean' ? includeLegacy : true,
        });
    }
    return emitToBranch(io, {
        tenantId,
        branchId: cleanBranch,
        roles: [role],
        station,
        event,
        payload,
        includeLegacy,
    });
}

function registerSocketHandlers(io, deps) {
    const {
        pool,
        JWT_VERIFY_OPTIONS,
        kiemTraNhanVienConHoatDong,
    } = deps;

// ==========================================
// CẤU HÌNH SOCKET.IO CHO BARISTA & PHỤC VỤ
// ==========================================
io.use((socket, next) => {
    // Không đọc JWT từ query string để tránh lộ token vào access logs proxy/server
    const token = socket.handshake.auth?.token
               || (socket.handshake.headers['authorization'] ? socket.handshake.headers['authorization'].split(' ')[1] : null)
               || socket.handshake.headers['token'];

    if (!token) return next(new Error('Từ chối kết nối: Thiếu Token!'));

    jwt.verify(token, process.env.JWT_SECRET, JWT_VERIFY_OPTIONS, async (err, user) => {
        if (err) return next(new Error('Từ chối kết nối: Token sai hoặc đã hết hạn!'));
        if (user?.type === 'PLATFORM_ADMIN') {
            return next(new Error('Từ chối kết nối: Token Platform Admin không dùng cho Socket quán!'));
        }
        if (!user?.tenantId) {
            return next(new Error('Từ chối kết nối: Token thiếu ngữ cảnh quán (TenantId)!'));
        }
        // [P0 FIX + FS-046] Truyền đúng user.tenantId khi kiểm tra nhân viên & trạng thái Tenant
        const conHoatDong = await kiemTraNhanVienConHoatDong(user.maNV, user.tenantId);
        if (!conHoatDong) {
            return next(new Error('Từ chối kết nối: Tài khoản nhân viên đã bị khóa hoặc ngừng làm việc!'));
        }
        // Tải branchId thẩm quyền từ DB (chống client giả mạo branchId khi room:subscribe)
        let resolvedBranchId = user.branchId ? String(user.branchId).trim() : null;
        if (!resolvedBranchId && user.maNV) {
            try {
                const tId = String(user.tenantId || 'DEFAULT');
                const brRes = await pool.withTenant(tId, (client) =>
                    client.query(
                        `SELECT NULLIF(TRIM(COALESCE(to_jsonb(NhanVien)->>'branchid', '')), '') AS branchid
                           FROM NhanVien
                          WHERE MaNV = $1 AND COALESCE(TenantId, 'DEFAULT') = $2
                          LIMIT 1`,
                        [user.maNV, tId]
                    )
                );
                resolvedBranchId = brRes.rows[0]?.branchid || null;
            } catch {
                // ignore if schema has no branchid column yet
            }
        }
        socket.user = { ...user, branchId: resolvedBranchId };
        next();
    });
});

io.on('connection', (socket) => {
    const vaiTro = Number(socket.user.vaiTro);
    const tenantId = String(socket.user.tenantId || 'DEFAULT');
    console.log(`Client kết nối Socket [${tenantId}]:`, socket.id);

    // [Wave 3A — P1-03] Phòng cá nhân cô lập đa tenant: t:{tenantId}:user:{maNV}
    if (socket.user.maNV) {
        socket.join(`t:${tenantId}:user:${socket.user.maNV}`);
    }

    if (vaiTro === 1) {
        socket.join([
            roomTen(tenantId, 'thungan'),
            roomTen(tenantId, 'phucvu'),
            roomTen(tenantId, 'barista'),
            ...TRAM_CHE_BIEN_HOP_LE.map((tr) => `t:${tenantId}:station:${tr}`),
        ]);
    } else if (vaiTro === 2) {
        socket.join(roomTen(tenantId, 'barista'));
    } else if (vaiTro === 3) {
        socket.join(roomTen(tenantId, 'phucvu'));
    } else if (vaiTro === 4) {
        socket.join(roomTen(tenantId, 'thungan'));
    }

    // [Phân hệ 2 - Topology Room 3 tầng] Đăng ký cô lập nghiêm ngặt theo Tenant -> Branch -> Station / Role
    // Bảo mật L2.1: Xác thực role & branchId theo socket.user (JWT + DB), tuyệt đối không tin mù quáng từ client!
    const ALLOWED_SOCKET_ROLES = {
        1: ['KDS', 'EXPO', 'WAITER', 'POS', 'QR'],
        2: ['KDS', 'EXPO'],
        3: ['WAITER', 'EXPO', 'QR'],
        4: ['POS', 'QR', 'EXPO'],
    };
    const DEFAULT_SOCKET_ROLE = { 1: 'KDS', 2: 'KDS', 3: 'WAITER', 4: 'POS' };

    // [Wave 1 — P0-01 + FS-046] Soft-Lock bàn đang mở modal thanh toán qua Redis + phân tách theo branchId (TTL 45s)
    const resolveSocketBranchId = () =>
        normalizeBranchId(socket.activeBranchId || socket.user.branchId || `${tenantId}_MAIN`);
    const makeLockBucket = (brId) => `${tenantId}:${brId}`;

    const broadcastTableLocks = async (targetBranchId = null) => {
        const brId = normalizeBranchId(targetBranchId || resolveSocketBranchId());
        const active = await tableCheckoutLockStore.listBucket(makeLockBucket(brId));
        emitToBranch(io, {
            tenantId,
            branchId: brId,
            roles: ['POS', 'WAITER'],
            event: 'table:checkout_locks',
            payload: active,
        });
    };

    socket.on('table:checkout_lock', async (payload = {}, ack) => {
        const maBan = String(payload?.maBan || '').trim();
        if (!maBan) return typeof ack === 'function' ? ack({ ok: false, message: 'Thiếu maBan' }) : undefined;
        const brId = normalizeBranchId(payload?.branchId || resolveSocketBranchId());
        const bucket = makeLockBucket(brId);
        const now = Date.now();
        const entry = {
            tenantId,
            branchId: brId,
            maBan,
            maNV: socket.user.maNV,
            tenNV: socket.user.tenNV || socket.user.maNV,
            socketId: socket.id,
            expiresAt: now + TABLE_LOCK_TTL_MS,
        };
        const res = await tableCheckoutLockStore.acquire({
            bucket,
            key: maBan,
            maNV: socket.user.maNV,
            socketId: socket.id,
            entry,
            ttlMs: TABLE_LOCK_TTL_MS,
        });
        if (!res.ok) {
            const reply = {
                ok: false,
                code: 'TABLE_CHECKOUT_LOCKED',
                lockedBy: res.existing?.tenNV || res.existing?.maNV,
                expiresAt: res.existing?.expiresAt,
            };
            if (typeof ack === 'function') ack(reply);
            return;
        }
        await broadcastTableLocks(brId);
        if (typeof ack === 'function') ack({ ok: true, lock: res.entry });
    });

    socket.on('table:checkout_unlock', async (payload = {}) => {
        const maBan = String(payload?.maBan || '').trim();
        if (!maBan) return;
        const brId = normalizeBranchId(payload?.branchId || resolveSocketBranchId());
        const released = await tableCheckoutLockStore.release({
            bucket: makeLockBucket(brId),
            key: maBan,
            maNV: socket.user.maNV,
            socketId: socket.id,
        });
        if (released) {
            await broadcastTableLocks(brId);
        }
    });

    socket.on('disconnect', async () => {
        const touchedBuckets = await tableCheckoutLockStore.releaseBySocketId(socket.id);
        for (const bucket of touchedBuckets) {
            const sepIdx = bucket.indexOf(':');
            const brId = sepIdx >= 0 ? bucket.slice(sepIdx + 1) : resolveSocketBranchId();
            await broadcastTableLocks(brId);
        }
    });

    socket.on('room:subscribe', (opts = {}, ack) => {
        const allowedRoles = ALLOWED_SOCKET_ROLES[vaiTro] || [];
        const requestedRole = String(opts?.role || '').trim().toUpperCase();
        const role = requestedRole || DEFAULT_SOCKET_ROLE[vaiTro] || 'KDS';

        if (!allowedRoles.includes(role)) {
            const errReply = {
                ok: false,
                code: 'FORBIDDEN_ROOM_ROLE',
                error: `Vai trò của bạn không được phép đăng ký phòng ${role}!`,
            };
            socket.emit('room:subscribe_error', errReply);
            if (typeof ack === 'function') ack(errReply);
            return;
        }

        const assignedBranch = socket.user.branchId ? normalizeBranchId(socket.user.branchId) : null;
        const requestedBranch = opts?.branchId ? normalizeBranchId(opts.branchId) : null;
        const isHqManager = vaiTro === 1 && (!assignedBranch || assignedBranch === 'DEFAULT' || assignedBranch === 'ALL');

        let branchId;
        if (isHqManager) {
            branchId = requestedBranch || assignedBranch || 'DEFAULT';
        } else {
            const authoritativeBranch = assignedBranch || 'DEFAULT';
            if (requestedBranch && requestedBranch !== authoritativeBranch) {
                const errReply = {
                    ok: false,
                    code: 'FORBIDDEN_BRANCH',
                    error: `Bạn không có quyền đăng ký phòng của chi nhánh ${requestedBranch}!`,
                };
                socket.emit('room:subscribe_error', errReply);
                if (typeof ack === 'function') ack(errReply);
                return;
            }
            branchId = authoritativeBranch;
        }

        const station = normalizeStation(opts?.station || opts?.tram || 'ALL');

        // Rời toàn bộ các phòng legacy & phòng 3 tầng cũ để đảm bảo cô lập tuyệt đối theo Branch + Station!
        for (const room of [...socket.rooms]) {
            if (room === socket.id || room === `t:${tenantId}:user:${socket.user.maNV}`) continue;
            socket.leave(room);
        }

        const joinedRooms = [];
        const addRoom = (r) => {
            socket.join(r);
            joinedRooms.push(r);
        };

        if (role === 'EXPO') {
            addRoom(roomBranchExpo(tenantId, branchId));
            addRoom(roomTenantRole(tenantId, 'EXPO'));
        } else if (role === 'WAITER') {
            addRoom(roomBranchWaiter(tenantId, branchId));
            addRoom(roomTenantRole(tenantId, 'WAITER'));
        } else if (role === 'POS') {
            addRoom(roomBranchPos(tenantId, branchId));
            addRoom(roomTenantRole(tenantId, 'POS'));
        } else if (role === 'QR') {
            addRoom(roomBranchQr(tenantId, branchId));
            addRoom(roomTenantRole(tenantId, 'QR'));
        } else {
            // Mặc định KDS theo trạm pha chế cụ thể (hoặc ALL cho màn hình KDS tổng của đúng Chi nhánh)
            if (station === 'ALL') {
                for (const st of VALID_STATIONS) addRoom(roomBranchKds(tenantId, branchId, st));
                addRoom(roomBranchKds(tenantId, branchId, 'ALL'));
            } else {
                addRoom(roomBranchKds(tenantId, branchId, station));
            }
            addRoom(roomTenantRole(tenantId, 'KDS'));
        }

        socket.activeBranchId = branchId;
        socket.activeRole = role;

        const reply = {
            ok: true,
            tenantId,
            branchId,
            station,
            role,
            rooms: joinedRooms,
            serverNowMs: Date.now(),
        };
        socket.emit('room:subscribed', reply);
        if (typeof ack === 'function') ack(reply);
    });
});

}

module.exports = {
    registerSocketHandlers,
    emitToBranch,
    emitToRole,
    emitToTenant,
    roomTenantRole,
    normalizeSocketRole,
    resolveBranchRooms,
};
