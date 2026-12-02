'use strict';

/**
 * Shared Playwright Chromium E2E Harness for Batch 4.3
 * Khởi chạy Backend Express (PostgreSQL app_runtime NOBYPASSRLS + Redis) + Frontend dist HTTP server
 * Không dùng t.skip() cho các luồng trọng yếu khi chạy trong CI/môi trường có Playwright.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const dotenv = require('dotenv');

const BACKEND_ROOT = path.resolve(__dirname, '../../..');
const envTestPath = path.join(BACKEND_ROOT, '.env.test');
if (fs.existsSync(envTestPath)) {
    dotenv.config({ path: envTestPath, override: true, quiet: true });
} else {
    dotenv.config({ quiet: true });
}

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json',
};

function startFrontendStaticServer(distDir) {
    return new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
            const urlPath = String(req.url || '/').split('?')[0];
            let filePath = path.join(distDir, urlPath === '/' ? 'index.html' : urlPath);
            if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                filePath = path.join(distDir, 'index.html');
            }
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
            fs.createReadStream(filePath).pipe(res);
        });
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            resolve({ server: srv, url: `http://127.0.0.1:${addr.port}` });
        });
    });
}

async function launchE2eEnvironment() {
    const { chromium } = require('playwright');
    const distDir = path.join(BACKEND_ROOT, 'frontend', 'dist');
    if (!fs.existsSync(path.join(distDir, 'index.html'))) {
        throw new Error('Thiếu frontend/dist/index.html — hãy chạy `cd frontend && npm run build` trước khi chạy E2E!');
    }

    const fe = await startFrontendStaticServer(distDir);
    let backendServer = null;
    let apiUrl = process.env.E2E_API_URL || '';

    if (!apiUrl) {
        process.env.NODE_ENV = 'test';
        process.env.SKIP_AUTO_DDL = 'true';
        if (process.env.TEST_APP_RUNTIME_URL) process.env.DATABASE_URL = process.env.TEST_APP_RUNTIME_URL;
        if (process.env.MIGRATION_DATABASE_URL) process.env.PLATFORM_DATABASE_URL = process.env.MIGRATION_DATABASE_URL;
        if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL;
        process.env.FRONTEND_URL = fe.url;
        const serverMod = require('../../../server');
        await serverMod.startServer(0);
        backendServer = serverMod.server;
        apiUrl = `http://127.0.0.1:${backendServer.address().port}`;
    }

    const browser = await chromium.launch({ headless: true });

    return {
        browser,
        feUrl: fe.url,
        apiUrl,
        async close() {
            await browser.close().catch(() => {});
            await new Promise((r) => fe.server.close(r));
            if (backendServer && backendServer.listening) {
                await new Promise((r) => backendServer.close(r));
            }
        },
    };
}

module.exports = { launchE2eEnvironment };
