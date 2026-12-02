'use strict';

/**
 * Batch 3 Real Execution Unit Tests — 3-Tier Socket Rooms, KDS Routing & Rush/Remake Separation
 */

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { emitToBranch, emitToRole, emitToTenant, resolveBranchRooms } = require('../../src/core/socketRooms');
const {
    suyLuanTramCheBien,
    buildBatchSummary,
    buildExpoTickets,
    roomBranchKds,
    roomBranchWaiter,
} = require('../../modules/kdsPhase2Engine');

function createMockIo() {
    const emitted = [];
    return {
        emitted,
        to(room) {
            return {
                emit(event, payload) {
                    emitted.push({ room, event, payload });
                },
            };
        },
    };
}

describe('Batch 3 Real Execution — 3-Tier Socket & KDS Engine', () => {
    it('emitToBranch phát đúng phòng 3 tầng theo tenantId + branchId + roles', () => {
        const io = createMockIo();
        emitToBranch(io, {
            tenantId: 'T_CAFE',
            branchId: 'CN02',
            roles: ['BARISTA', 'WAITER'],
            event: 'MON_DA_XONG',
            payload: { maCTHD: 12 },
        });
        assert.equal(io.emitted.length, 1);
        const rooms = Array.isArray(io.emitted[0].room) ? io.emitted[0].room : [io.emitted[0].room];
        assert.ok(rooms.includes('t:T_CAFE:b:CN02:kds:ALL'));
        assert.ok(rooms.includes('t:T_CAFE:b:CN02:waiter'));
        assert.equal(roomBranchKds('T_CAFE', 'CN02', 'BAR_CHINH'), 't:T_CAFE:b:CN02:kds:BAR_CHINH');
        assert.equal(roomBranchWaiter('T_CAFE', 'CN02'), 't:T_CAFE:b:CN02:waiter');
        assert.ok(Array.isArray(resolveBranchRooms('T_CAFE', 'CN02', 'POS')));
    });

    it('emitToRole & emitToTenant phát đúng room tenant/role', () => {
        const io = createMockIo();
        emitToRole(io, { tenantId: 'T1', role: 'POS', event: 'CA_THAY_DOI', payload: { ok: true } });
        emitToTenant(io, { tenantId: 'T1', event: 'TENANT_PING', payload: { ok: true } });
        const roleRooms = Array.isArray(io.emitted[0].room) ? io.emitted[0].room : [io.emitted[0].room];
        const tenantRooms = Array.isArray(io.emitted[1].room) ? io.emitted[1].room : [io.emitted[1].room];
        assert.ok(roleRooms.some((r) => r.includes('T1')));
        assert.ok(tenantRooms.some((r) => r.startsWith('t:T1')));
    });

    it('suyLuanTramCheBien phân luồng đúng BAR_CHINH / BEP_BANH', () => {
        assert.equal(suyLuanTramCheBien({ nhomMon: 'Cà phê', tenMon: 'Bạc xỉu' }), 'BAR_CHINH');
        assert.equal(suyLuanTramCheBien({ nhomMon: 'Bánh ngọt', tenMon: 'Tiramisu' }), 'BEP_BANH');
    });

    it('buildBatchSummary & buildExpoTickets tách bạch cờ isRush và isRemake', () => {
        const items = [
            { maCTHD: 1, maHoaDon: 'HD1', maMon: 'CF1', tenMon: 'Latte', kichThuoc: 'M', soLuong: 2, trangThaiPhaChe: 'ChoPhaChe', tramCheBien: 'BAR_CHINH', isRush: true, isRemake: false },
            { maCTHD: 2, maHoaDon: 'HD2', maMon: 'CF1', tenMon: 'Latte', kichThuoc: 'M', soLuong: 1, trangThaiPhaChe: 'DangLam', tramCheBien: 'BAR_CHINH', isRush: false, isRemake: true },
        ];
        const summary = buildBatchSummary(items);
        assert.equal(summary.length, 1);
        assert.equal(summary[0].totalQty, 3);
        assert.equal(summary[0].hasRush, true);
        assert.equal(summary[0].hasRemake, true);

        const expo = buildExpoTickets(items);
        assert.equal(expo.length, 2);
        assert.equal(expo.find((t) => t.maHoaDon === 'HD1').hasRush, true);
        assert.equal(expo.find((t) => t.maHoaDon === 'HD2').hasRemake, true);
    });
});
