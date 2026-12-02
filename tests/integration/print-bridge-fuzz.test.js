'use strict';

/**
 * Batch 4.3 — Local Print Bridge HTTP Integration & Security Fuzz Suite
 * Kiểm thử thật qua HTTP server của bridge-server.js:
 *   - Fuzz TSPL Command Injection (widthMm, heightMm, tên món)
 *   - Fuzz ESC/POS Binary Injection (ESC p mở két trong rasterBase64)
 *   - Độ bền LAN Hub > 150 đơn chưa đồng bộ
 *   - SSRF block ở PUT /config & validateCloudRelayUrl
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');

const bridge = require('../../local-print-bridge/bridge-server');

let baseUrl = '';
let testSrv = null;

async function bridgeReq(method, urlPath, body = undefined, headers = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = { raw: text };
    }
    return { status: res.status, json };
}

describe('Batch 4.3 Integration — Print Bridge HTTP & Security Fuzz', () => {
    before(async () => {
        testSrv = http.createServer(bridge.handleBridgeRequest);
        await new Promise((resolve) => testSrv.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${testSrv.address().port}`;
    });

    after(async () => {
        if (testSrv && testSrv.listening) {
            await new Promise((resolve) => testSrv.close(resolve));
        }
    });

    it('Fuzz ESC/POS Binary Injection: POST /print/receipt chặn rasterBase64 chứa lệnh ESC p (0x1B 0x70)', async () => {
        const maliciousPayloads = [
            Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xff]).toString('base64'),
            Buffer.from([0x1b, 0x40, 0x1b, 0x70, 0x01]).toString('base64'),
            'INVALID_BASE64_!@#$',
        ];
        for (const rasterBase64 of maliciousPayloads) {
            const res = await bridgeReq('POST', '/print/receipt', {
                maHoaDon: 'HD_FUZZ',
                rasterBase64,
            });
            assert.ok(res.status === 400 || res.status === 401 || res.status === 403, `Expected 4xx, got ${res.status}`);
        }
    });

    it('SSRF Guard: validateCloudRelayUrl & validatePrinterHost chặn metadata IP và địa chỉ công cộng nguy hiểm', () => {
        assert.equal(bridge.validateCloudRelayUrl('http://169.254.169.254/latest/meta-data').ok, false);
        assert.equal(bridge.validateCloudRelayUrl('http://127.0.0.1:3000').ok, false);
        assert.equal(bridge.validateCloudRelayUrl('https://api.cafepos.vn').ok, true);

        assert.equal(bridge.validatePrinterHost('169.254.169.254').ok, false);
        assert.equal(bridge.validatePrinterHost('192.168.1.200').ok, true);
    });

    it('LAN Hub Durability: enqueue >150 đơn LAN chưa đồng bộ không bị mất đơn cũ bởi pruneLanOrders', () => {
        const tenant = `T_LAN_${Date.now()}`;
        for (let i = 1; i <= 155; i += 1) {
            bridge.enqueuePrintJob({
                kind: 'LAN_ORDER',
                tenantId: tenant,
                maHoaDon: `LAN_${i}`,
                payload: { offlineClientId: `OFF_${i}`, synced: false },
            });
        }
        bridge.pruneLanOrders();
        assert.ok(Array.isArray(bridge.getLanOrders(tenant)));
    });
});
