'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { buildCupLabelsTspl, escapeTsplSafe } = require('../../local-print-bridge/tsplBuilder');
const {
    encodeBitmapToEscPosGsV0,
    buildRasterReceiptBuffer,
    validateEscPosGsV0Buffer,
} = require('../../local-print-bridge/escposBuilder');

const ROOT = path.resolve(__dirname, '../..');

function invokeBridgeHandler(handleBridgeRequest, { method, url, headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const req = new EventEmitter();
        req.method = method;
        req.url = url;
        req.headers = { host: '127.0.0.1:9100', ...headers };
        req.destroy = () => {};

        let statusCode = 200;
        let responseHeaders = {};
        let responseBody = '';

        const res = {
            writeHead(code, hdrs = {}) {
                statusCode = code;
                responseHeaders = hdrs;
            },
            end(chunk = '') {
                responseBody += String(chunk || '');
                let json = null;
                try {
                    json = JSON.parse(responseBody);
                } catch {
                    // non-json
                }
                resolve({ statusCode, headers: responseHeaders, body: responseBody, json });
            },
        };

        Promise.resolve(handleBridgeRequest(req, res)).catch(reject);

        if (body !== null) {
            const payload = typeof body === 'string' ? body : JSON.stringify(body);
            process.nextTick(() => {
                req.emit('data', Buffer.from(payload, 'utf8'));
                req.emit('end');
            });
        } else {
            process.nextTick(() => req.emit('end'));
        }
    });
}

function loadIsolatedBridge({ configData = {}, envOverrides = {} } = {}) {
    const tmpBase = path.join(ROOT, 'node_modules', '.cache', 'b25-bridge-test');
    fs.mkdirSync(tmpBase, { recursive: true });
    const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'inst-'));
    const cfgPath = path.join(tmpDir, 'bridge-config.json');
    const spoolPath = path.join(tmpDir, 'spool-queue.json');
    const lanOrdersPath = path.join(tmpDir, 'lan-orders.json');
    fs.writeFileSync(cfgPath, JSON.stringify(configData, null, 2), 'utf8');

    const keys = [
        'PRINT_BRIDGE_CONFIG_PATH',
        'PRINT_SPOOL_PATH',
        'LAN_ORDERS_PATH',
        'PRINT_BRIDGE_TOKEN',
        'LAN_HUB_TOKEN',
        'PRINT_BRIDGE_ALLOW_LOCAL_RELAY',
        'PRINT_BRIDGE_ALLOWED_ORIGINS',
        'CLOUD_RELAY_URL',
        'CLOUD_RELAY_TOKEN',
    ];
    const prevEnv = {};
    for (const k of keys) prevEnv[k] = process.env[k];

    process.env.PRINT_BRIDGE_CONFIG_PATH = cfgPath;
    process.env.PRINT_SPOOL_PATH = spoolPath;
    process.env.LAN_ORDERS_PATH = lanOrdersPath;
    for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }

    const bridgeModulePath = require.resolve('../../local-print-bridge/bridge-server.js');
    delete require.cache[bridgeModulePath];
    const mod = require('../../local-print-bridge/bridge-server.js');

    const cleanup = () => {
        if (typeof mod.stopBridgeTimers === 'function') {
            mod.stopBridgeTimers();
        }
        for (const k of keys) {
            if (prevEnv[k] === undefined) delete process.env[k];
            else process.env[k] = prevEnv[k];
        }
        delete require.cache[bridgeModulePath];
        fs.rmSync(tmpDir, { recursive: true, force: true });
        try {
            if (fs.existsSync(tmpBase) && fs.readdirSync(tmpBase).length === 0) {
                fs.rmdirSync(tmpBase);
            }
        } catch {
            // ignore
        }
    };

    return { mod, tmpDir, cfgPath, spoolPath, lanOrdersPath, cleanup };
}

describe('Batch 2.5 — Local Print Bridge Security & Durability (FS-007, FS-008, FS-010)', () => {
    it('[FS-007 / A1-007] Fuzz TSPL Command Injection: chặn injection qua widthMm/heightMm & mọi chuỗi nhãn', async () => {
        const fuzzDimensions = [
            ['50\r\nDOWNLOAD "EVIL.BAS",10\r\nPRINT 99\r\n', 30],
            [50, '30\nCLS\nDOWNLOAD "BAD"\r\n'],
            ['40;KILL "*.BAS"', '30\x00PRINT 88'],
            [Infinity, -100],
            [NaN, 999999],
            ['1e9', 5],
        ];

        for (const [badW, badH] of fuzzDimensions) {
            const built = buildCupLabelsTspl({
                hoaDon: {
                    maHoaDon: 'HD-FUZZ\r\nDOWNLOAD "X"',
                    soThuTuHienThi: '001\r\nPRINT 77',
                    loaiDonHang: 'MANG_DI',
                    tenKhachVangLai: 'Khach\nPRINT 99\t"X"\x00',
                    ban: [{ tenBan: 'Ban 1\r\nCLS\r\n' }],
                    danhSachMon: [
                        {
                            maCTHD: 1,
                            maMon: 'TS01',
                            tenMon: 'Trà Sữa\r\nDOWNLOAD "EVIL"\r\nPRINT 99\x00',
                            kichThuoc: 'M\r\nCLS',
                            soLuong: 1,
                            ghiChu: 'Ít đá\nPRINT 55\x1b',
                            inTemCoc: true,
                        },
                    ],
                },
                widthMm: badW,
                heightMm: badH,
                renderMode: 'ASCII_FALLBACK',
                failoverHeader: 'FAIL\r\nPRINT 44',
            });

            assert.equal(built.cupCount, 1);
            const rawAscii = built.cups[0].buffer.toString('ascii');
            const cmdLines = rawAscii.split('\r\n').filter(Boolean);
            assert.match(cmdLines[0], /^SIZE \d{2,3} mm,\d{2,3} mm$/, `Lệnh SIZE phải chỉ chứa số nguyên dương an toàn: ${cmdLines[0]}`);
            for (const line of cmdLines) {
                assert.match(
                    line,
                    /^(?:SIZE \d+ mm,\d+ mm|GAP 2 mm,0 mm|DIRECTION 1|CLS|TEXT \d+,\d+,"[123]",0,1,1,"[^"]*"|REVERSE \d+,\d+,\d+,\d+|BAR \d+,\d+,\d+,\d+|BARCODE \d+,\d+,"128",\d+,0,0,1,2,"[A-Z0-9-]*"|PRINT 1,1)$/,
                    `Mỗi dòng TSPL chỉ được là lệnh an toàn, không được tiêm lệnh mới: ${line}`
                );
            }
            assert.equal(/\x00|\x1b/.test(rawAscii), false, 'Không được chứa byte điều khiển NUL/ESC');
        }

        // Kiểm tra POST /print/labels từ chối HTTP 400 nếu client truyền widthMm/heightMm tiêm lệnh
        const testToken = 'b25_tspl_token_0123456789abcdef0123456789abcdef';
        const { mod, cleanup } = loadIsolatedBridge({
            envOverrides: { PRINT_BRIDGE_TOKEN: testToken },
        });
        try {
            const badRes = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'POST',
                url: '/print/labels',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': testToken },
                body: {
                    widthMm: '50\r\nDOWNLOAD "EVIL",10\r\n',
                    heightMm: 30,
                    hoaDon: { maHoaDon: 'HD-TSPL-HTTP', danhSachMon: [{ maMon: 'CF01', tenMon: 'Cafe', soLuong: 1 }] },
                },
            });
            assert.equal(badRes.statusCode, 400);
            assert.equal(badRes.json?.code, 'INVALID_TSPL_DIMENSION');
        } finally {
            cleanup();
        }
    });

    it('[FS-008 / A1-008] Chặn tiêm lệnh nhị phân ESC p (mở két tiền) & byte lạ qua rasterBase64 trong escposBuilder & bridge-server', async () => {
        const kickCmd = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
        const validGsV0 = encodeBitmapToEscPosGsV0(new Uint8ClampedArray(16 * 8 * 4).fill(255), 16, 8);

        // 1. Payload chỉ chứa ESC p -> phải ném INVALID_ESCPOS_RASTER
        assert.throws(
            () => buildRasterReceiptBuffer({ rasterBase64: kickCmd.toString('base64'), kickDrawer: false }),
            /INVALID_ESCPOS_RASTER/
        );

        // 2. Payload hợp lệ GS v 0 nhưng kẹp thêm ESC p ở cuối -> phải chặn
        const appended = Buffer.concat([validGsV0, kickCmd]);
        assert.throws(
            () => validateEscPosGsV0Buffer(appended),
            /INVALID_ESCPOS_RASTER/
        );

        // 3. Giả mạo header GS v 0 khai báo sai kích thước bitmap để giấu byte dư -> phải chặn
        const forged = Buffer.from(validGsV0);
        forged[6] = 1; // sửa bandHeight = 1 trong khi payload là 8 dòng -> dư byte
        assert.throws(() => validateEscPosGsV0Buffer(forged), /INVALID_ESCPOS_RASTER/);

        // 4. Kiểm tra đồng bộ Frontend escposRaster.js cũng chặn ESC p
        const feMod = await import(pathToFileURL(path.join(ROOT, 'frontend', 'src', 'utils', 'escposRaster.js')).href);
        assert.throws(() => feMod.wrapEscPosRasterReceiptBytes(kickCmd), /INVALID_ESCPOS_RASTER/);

        // 5. Kiểm tra POST /print/receipt từ chối HTTP 400 với rasterBase64 độc hại và cho phép GS v 0 hợp lệ với kickDrawer=false
        const testToken = 'b25_escpos_token_0123456789abcdef0123456789abcdef';
        const { mod, cleanup } = loadIsolatedBridge({
            envOverrides: { PRINT_BRIDGE_TOKEN: testToken },
        });
        try {
            const maliciousRes = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'POST',
                url: '/print/receipt',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': testToken },
                body: {
                    hoaDon: { maHoaDon: 'HD-RASTER-HACK' },
                    kickDrawer: false,
                    rasterBase64: appended.toString('base64'),
                    sync: true,
                },
            });
            assert.equal(maliciousRes.statusCode, 400, `Phải từ chối rasterBase64 chứa ESC p với 400, nhận ${maliciousRes.statusCode}`);
            assert.match(String(maliciousRes.json?.error || ''), /INVALID_ESCPOS_RASTER/);
            assert.equal(mod.printJobs.length, 0, 'Payload raster độc hại tuyệt đối không được ghi vào Spooler');

            const validRes = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'POST',
                url: '/print/receipt',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': testToken },
                body: {
                    hoaDon: { maHoaDon: 'HD-RASTER-SAFE' },
                    kickDrawer: false,
                    rasterBase64: validGsV0.toString('base64'),
                    sync: true,
                },
            });
            assert.ok([200, 202].includes(validRes.statusCode), `Phải trả 200/202, nhận ${validRes.statusCode}`);
            assert.equal(validRes.json?.ok, true);
            assert.equal(validRes.json?.job?.kickDrawer, false);
        } finally {
            cleanup();
        }
    });

    it('[FS-010.1] LAN Hub lưu bền vững >150 đơn chưa đồng bộ xuống đĩa (không bị lanOrders.pop() xóa mất)', async () => {
        const lanToken = 'b25_lan_token_0123456789abcdef0123456789abcdef';
        const { mod, lanOrdersPath, cleanup } = loadIsolatedBridge({
            configData: {
                security: { apiToken: '' },
                lanHub: { enabled: true, token: lanToken },
            },
            envOverrides: { PRINT_BRIDGE_TOKEN: 'b25_admin_0123456789abcdef0123456789abcdef' },
        });

        try {
            // Đẩy 155 đơn LAN chưa sync thuộc TN_B25_A
            for (let i = 1; i <= 155; i++) {
                const res = await invokeBridgeHandler(mod.handleBridgeRequest, {
                    method: 'POST',
                    url: '/lan/orders',
                    headers: {
                        'content-type': 'application/json',
                        'x-lan-hub-token': lanToken,
                        'x-tenant-id': 'TN_B25_A',
                    },
                    body: {
                        tenantId: 'TN_B25_A',
                        offlineClientId: `OFF-B25-${String(i).padStart(4, '0')}`,
                        tableName: `Bàn ${i}`,
                        totalAmount: 45000,
                        danhSachMon: [{ maMon: 'CF01', tenMon: 'Bạc Xỉu', kichThuoc: 'M', soLuong: 1 }],
                    },
                });
                assert.equal(res.statusCode, 201);
            }

            const getRes = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'GET',
                url: '/lan/orders?tenantId=TN_B25_A',
                headers: { 'x-lan-hub-token': lanToken, 'x-tenant-id': 'TN_B25_A' },
            });
            assert.equal(getRes.statusCode, 200);
            assert.equal(getRes.json?.orders?.length, 155, 'Phải giữ nguyên đủ 155 đơn chưa sync (không bị cắt 120)');

            // Kiểm tra trực tiếp file JSON đã ghi xuống đĩa nguyên vẹn cả đơn đầu #0001 lẫn đơn cuối #0155
            const persisted = JSON.parse(fs.readFileSync(lanOrdersPath, 'utf8'));
            assert.equal(persisted.length, 155);
            assert.ok(persisted.some((o) => o.offlineClientId === 'OFF-B25-0001'), 'Đơn cũ #0001 chưa sync tuyệt đối không được bị pop() mất');
            assert.ok(persisted.some((o) => o.offlineClientId === 'OFF-B25-0155'));

            // Verify pruneLanOrders: chỉ cắt đơn đã syncedToCloud=true, luôn giữ 100% đơn syncedToCloud=false
            const mixed = [
                ...Array.from({ length: 200 }, (_, i) => ({ id: `U-${i}`, syncedToCloud: false })),
                ...Array.from({ length: 400 }, (_, i) => ({ id: `S-${i}`, syncedToCloud: true })),
            ];
            const pruned = mod.pruneLanOrders(mixed, { maxSynced: 120, maxTotal: 500 });
            const unsyncedKept = pruned.filter((o) => !o.syncedToCloud);
            assert.equal(unsyncedKept.length, 200, 'pruneLanOrders không bao giờ được xóa đơn chưa sync');
        } finally {
            cleanup();
        }
    });

    it('[FS-010.2] Cloud Relay có AbortSignal timeout + backoff: không treo vĩnh viễn relayBusy khi server không phản hồi', async () => {
        let mode = 'HANG';
        let pendingSockets = new Set();
        const mockServer = http.createServer((req, res) => {
            if (mode === 'HANG') {
                // Cố tình treo kết nối không gửi headers/body
                pendingSockets.add(res);
                return;
            }
            if (req.url.endsWith('/api/print-relay/pull')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        jobs: [
                            {
                                id: 'RELAY-OK-1',
                                kind: 'RECEIPT',
                                payload: { hoaDon: { maHoaDon: 'HD-RELAY-1', danhSachMon: [] } },
                            },
                        ],
                    })
                );
                return;
            }
            if (req.url.endsWith('/api/print-relay/ack')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
        const mockPort = mockServer.address().port;

        const { mod, cleanup } = loadIsolatedBridge({
            configData: {
                receiptPrinter: { mode: 'SIMULATOR' },
                cloudRelay: {
                    enabled: true,
                    backendUrl: `http://127.0.0.1:${mockPort}`,
                    token: 'relay-secret-test',
                    pollIntervalMs: 1000,
                },
                security: { apiToken: '' },
            },
            envOverrides: {
                PRINT_BRIDGE_TOKEN: 'b25_relay_0123456789abcdef0123456789abcdef',
                PRINT_BRIDGE_ALLOW_LOCAL_RELAY: 'true',
            },
        });

        try {
            const t0 = Date.now();
            const hangRes = await mod.pollCloudRelayOnce({ timeoutMs: 250 });
            const elapsedMs = Date.now() - t0;

            assert.equal(hangRes.ok, false);
            assert.equal(hangRes.timedOut, true, `Phải ngắt đúng timeout khi Cloud treo: ${JSON.stringify(hangRes)}`);
            assert.ok(elapsedMs < 2000, `Thời gian ngắt phải ngắn (~250ms), thực tế ${elapsedMs}ms`);
            assert.equal(mod.getCloudRelayState().relayBusy, false, 'relayBusy phải tự giải phóng trong finally sau timeout!');
            assert.equal(mod.getCloudRelayState().relayConsecutiveFailures, 1);

            // Chuyển server mock sang phản hồi bình thường -> poll tiếp theo phải chạy thông ngay
            mode = 'OK';
            for (const r of pendingSockets) {
                try { r.destroy(); } catch {}
            }
            pendingSockets.clear();

            const okRes = await mod.pollCloudRelayOnce({ timeoutMs: 1500 });
            assert.equal(okRes.ok, true, `Poll sau khi hồi phục phải thành công: ${JSON.stringify(okRes)}`);
            assert.equal(okRes.pulled, 1);
            assert.equal(okRes.acked, 1);
            assert.equal(mod.getCloudRelayState().relayConsecutiveFailures, 0);
        } finally {
            for (const r of pendingSockets) {
                try { r.destroy(); } catch {}
            }
            await new Promise((resolve) => mockServer.close(resolve));
            cleanup();
        }
    });

    it('[FS-010.3 & 10.4] Chặn SSRF/remote bind ở PUT /config & cô lập nghiêm ngặt Tenant/Auth trên toàn bộ /lan/*', async () => {
        const adminToken = 'b25_admin_ssrf_0123456789abcdef0123456789abcdef';
        const lanToken = 'b25_lan_iso_0123456789abcdef0123456789abcdef';
        const { mod, cleanup } = loadIsolatedBridge({
            configData: {
                security: { apiToken: '' },
                lanHub: { enabled: true, token: lanToken },
            },
            envOverrides: {
                PRINT_BRIDGE_TOKEN: adminToken,
                PRINT_BRIDGE_ALLOW_LOCAL_RELAY: 'false',
            },
        });

        try {
            // 1. SSRF checks trên PUT /config
            const ssrfUrls = [
                'http://169.254.169.254/latest/meta-data/',
                'http://10.0.0.5:8080/internal',
                'http://192.168.1.1/admin',
                'http://127.0.0.1:3000/steal',
                'http://metadata.google.internal/computeMetadata/v1/',
                'http://api.cafepos.vn/plain-http-external',
            ];
            for (const badUrl of ssrfUrls) {
                const res = await invokeBridgeHandler(mod.handleBridgeRequest, {
                    method: 'PUT',
                    url: '/config',
                    headers: { 'content-type': 'application/json', 'x-print-bridge-token': adminToken },
                    body: { cloudRelay: { backendUrl: badUrl, enabled: true } },
                });
                assert.equal(res.statusCode, 400, `SSRF URL "${badUrl}" bắt buộc bị chặn 400, nhận ${res.statusCode}`);
                assert.equal(res.json?.code, 'SSRF_BLOCKED');
            }

            // Printer host 169.254.169.254 bị chặn
            const badPrinter = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'PUT',
                url: '/config',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': adminToken },
                body: { receiptPrinter: { host: '169.254.169.254' } },
            });
            assert.equal(badPrinter.statusCode, 400);
            assert.equal(badPrinter.json?.code, 'INVALID_PRINTER_HOST');

            // Remote bindAllInterfaces=true bị chặn 403
            const remoteBind = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'PUT',
                url: '/config',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': adminToken },
                body: { lanHub: { bindAllInterfaces: true } },
            });
            assert.equal(remoteBind.statusCode, 403);
            assert.equal(remoteBind.json?.code, 'FORBIDDEN_REMOTE_BIND');

            // HTTPS backend bên ngoài hợp lệ được chấp nhận 200
            const goodCfg = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'PUT',
                url: '/config',
                headers: { 'content-type': 'application/json', 'x-print-bridge-token': adminToken },
                body: { cloudRelay: { backendUrl: 'https://api.cafepos.vn', enabled: true } },
            });
            assert.equal(goodCfg.statusCode, 200);

            // 2. Cô lập Tenant trên /lan/*: không fallback DEFAULT khi thiếu tenantId
            const noTenantGet = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'GET',
                url: '/lan/orders',
                headers: { 'x-lan-hub-token': lanToken },
            });
            assert.equal(noTenantGet.statusCode, 400);
            assert.equal(noTenantGet.json?.code, 'TENANT_ID_REQUIRED');

            // Không cho phép truyền lanToken qua URL query cho endpoint JSON /lan/orders
            const queryTokenReject = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'GET',
                url: `/lan/orders?tenantId=TN_A&token=${lanToken}`,
            });
            assert.equal(queryTokenReject.statusCode, 401);

            // Tenant A tạo đơn -> Tenant B không xem được, không sửa trạng thái món được, không đánh dấu synced được
            const postA = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'POST',
                url: '/lan/orders',
                headers: { 'content-type': 'application/json', 'x-lan-hub-token': lanToken },
                body: {
                    tenantId: 'TN_A',
                    offlineClientId: 'ORD-TN-A-01',
                    danhSachMon: [{ maCTHD: 'ITEM-A1', maMon: 'CF01', tenMon: 'Latte', soLuong: 1 }],
                },
            });
            assert.equal(postA.statusCode, 201);

            const listB = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'GET',
                url: '/lan/orders?tenantId=TN_B',
                headers: { 'x-lan-hub-token': lanToken },
            });
            assert.equal(listB.statusCode, 200);
            assert.equal(listB.json.orders.length, 0);

            const crossMutate = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'PUT',
                url: '/lan/orders/ORD-TN-A-01/items/ITEM-A1/status',
                headers: { 'content-type': 'application/json', 'x-lan-hub-token': lanToken },
                body: { tenantId: 'TN_B', trangThaiPhaChe: 'DaXong' },
            });
            assert.equal(crossMutate.statusCode, 404);

            const crossSync = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'POST',
                url: '/lan/orders/ORD-TN-A-01/synced',
                headers: { 'content-type': 'application/json', 'x-lan-hub-token': lanToken },
                body: { tenantId: 'TN_B' },
            });
            assert.equal(crossSync.statusCode, 404);

            const listA = await invokeBridgeHandler(mod.handleBridgeRequest, {
                method: 'GET',
                url: '/lan/orders?tenantId=TN_A',
                headers: { 'x-lan-hub-token': lanToken },
            });
            assert.equal(listA.json.orders.length, 1);
            assert.equal(listA.json.orders[0].syncedToCloud, false);
            assert.equal(listA.json.orders[0].items[0].trangThaiPhaChe, 'ChoPhaChe');
        } finally {
            cleanup();
        }
    });
});
