'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { after, before, test } = require('node:test');

const {
    WexBrowserDownloader,
    sanitizeFileName,
    validateDownloadedFile
} = require('../wex-browser-downloader');

const PDF_BYTES = Buffer.from([
    '%PDF-1.4',
    '1 0 obj',
    '<< /Type /Catalog /Pages 2 0 R >>',
    'endobj',
    '2 0 obj',
    '<< /Type /Pages /Count 0 >>',
    'endobj',
    'trailer',
    '<< /Root 1 0 R >>',
    '%%EOF'
].join('\n'), 'ascii');

let server;
let baseUrl;
let retryRequestCount = 0;
let retrySawCookie = false;
let invalidRequestCount = 0;
let downloader;
const hangingResponses = new Set();

function sendAttachment(response, fileName, contentType, body, additionalHeaders = {}) {
    response.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        ...additionalHeaders
    });
    response.end(body);
}

before(async () => {
    server = http.createServer((request, response) => {
        switch (request.url) {
        case '/direct-pdf':
            sendAttachment(response, 'direct-report.pdf', 'application/pdf', PDF_BYTES);
            break;
        case '/challenge-pdf':
            response.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store'
            });
            // Deliberately leave the HTML response open. Real Imperva starts the
            // attachment before DOMContentLoaded, so waiting for that lifecycle
            // event would discard a valid PDF after the navigation timeout.
            response.write([
                '<!doctype html>',
                '<title>Checking your browser</title>',
                '<script>',
                "setTimeout(() => window.location.assign('/challenge-file'), 30);",
                '</script>'
            ].join(''));
            break;
        case '/challenge-file':
            sendAttachment(response, 'challenge-report.pdf', 'application/pdf', PDF_BYTES);
            break;
        case '/retry-pdf':
            retryRequestCount += 1;
            if (retryRequestCount === 1) {
                sendAttachment(
                    response,
                    'retry-report.pdf',
                    'text/html',
                    Buffer.from('<!doctype html><title>Temporary challenge failure</title>'),
                    { 'Set-Cookie': 'imperva_pass=ready; Path=/; HttpOnly; SameSite=Lax' }
                );
            } else if (/\bimperva_pass=ready\b/.test(request.headers.cookie || '')) {
                retrySawCookie = true;
                sendAttachment(response, 'retry-report.pdf', 'application/pdf', PDF_BYTES);
            } else {
                sendAttachment(
                    response,
                    'retry-report.pdf',
                    'text/html',
                    Buffer.from('<!doctype html><title>Challenge cookie missing</title>')
                );
            }
            break;
        case '/invalid-pdf':
            invalidRequestCount += 1;
            sendAttachment(
                response,
                'not-really-a-report.pdf',
                'text/html',
                Buffer.from('<!doctype html><html><body>Access denied</body></html>')
            );
            break;
        case '/report-csv': {
            const csv = Buffer.from('Truck,Amount,Date\r\n101,42.25,2026-07-11\r\n102,9.75,2026-07-11\r\n');
            sendAttachment(response, 'transactions.csv', 'text/csv', csv);
            break;
        }
        case '/large-pdf':
            sendAttachment(
                response,
                'too-large.pdf',
                'application/pdf',
                Buffer.concat([PDF_BYTES, Buffer.alloc(2_048, 65)])
            );
            break;
        case '/hanging-pdf':
            response.writeHead(200, {
                'Content-Type': 'application/pdf',
                'Content-Disposition': 'attachment; filename="hanging.pdf"',
                'Content-Length': 1_000_000,
                'Cache-Control': 'no-store'
            });
            response.write(PDF_BYTES);
            hangingResponses.add(response);
            response.once('close', () => hangingResponses.delete(response));
            break;
        default:
            response.writeHead(404, { 'Content-Type': 'text/plain' });
            response.end('Not found');
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${address.port}`;
    downloader = new WexBrowserDownloader({
        allowedHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
        maxRetries: 1,
        retryDelayMs: 0,
        downloadTimeoutMs: 10_000,
        browserIdleMs: 10_000
    });
});

after(async () => {
    if (downloader) {
        await downloader.close();
    }
    if (server) {
        for (const response of hangingResponses) {
            response.destroy();
        }
        await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
        });
    }
});

test('rejects non-HTTPS and non-allowlisted URLs before launching a browser', async () => {
    const productionDownloader = new WexBrowserDownloader();
    await assert.rejects(
        productionDownloader.download('http://manage.fleetone.com/report'),
        { code: 'INVALID_DOWNLOAD_URL' }
    );
    await assert.rejects(
        productionDownloader.download('https://example.com/report'),
        { code: 'INVALID_DOWNLOAD_URL' }
    );
    assert.equal(productionDownloader.status().state, 'stopped');
});

test('sanitizes filenames and validates content rather than trusting an extension', () => {
    assert.equal(sanitizeFileName('../../CON?.pdf'), '_.._CON_.pdf');
    assert.equal(validateDownloadedFile(PDF_BYTES, 'report.bin').fileName, 'report.pdf');
    assert.throws(
        () => validateDownloadedFile(Buffer.from('<html>blocked</html>'), 'report.pdf'),
        { code: 'INVALID_DOWNLOADED_FILE' }
    );
});

test('downloads and validates a direct PDF attachment', async () => {
    const result = await downloader.download(`${baseUrl}/direct-pdf`);

    assert.equal(result.fileName, 'direct-report.pdf');
    assert.equal(result.contentType, 'application/pdf');
    assert.equal(result.format, 'pdf');
    assert.equal(result.attempts, 1);
    assert.deepEqual(result.buffer, PDF_BYTES);
});

test('waits through a JavaScript challenge page for the attachment', async () => {
    const result = await downloader.download(`${baseUrl}/challenge-pdf`);

    assert.equal(result.fileName, 'challenge-report.pdf');
    assert.equal(result.format, 'pdf');
    assert.deepEqual(result.buffer, PDF_BYTES);
});

test('uses a fresh page and the same context when retrying invalid content', async () => {
    retryRequestCount = 0;
    retrySawCookie = false;
    const result = await downloader.download(`${baseUrl}/retry-pdf`);

    assert.equal(retryRequestCount, 2);
    assert.equal(retrySawCookie, true);
    assert.equal(result.attempts, 2);
    assert.equal(result.retries, 1);
    assert.equal(result.fileName, 'retry-report.pdf');
    assert.deepEqual(result.buffer, PDF_BYTES);
});

test('rejects an HTML error body disguised as a PDF', async () => {
    invalidRequestCount = 0;
    await assert.rejects(
        downloader.download(`${baseUrl}/invalid-pdf`),
        (error) => {
            assert.equal(error.code, 'DOWNLOAD_FAILED');
            assert.equal(error.lastErrorCode, 'INVALID_DOWNLOADED_FILE');
            assert.equal(error.attempts, 2);
            return true;
        }
    );
    assert.equal(invalidRequestCount, 2);
});

test('accepts plausible CSV data with the correct MIME type', async () => {
    const result = await downloader.download(`${baseUrl}/report-csv`);

    assert.equal(result.fileName, 'transactions.csv');
    assert.equal(result.contentType, 'text/csv');
    assert.equal(result.format, 'csv');
    assert.match(result.buffer.toString('utf8'), /^Truck,Amount,Date/);
});

test('enforces the in-memory download size limit', async () => {
    const limitedDownloader = new WexBrowserDownloader({
        allowedHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
        maxRetries: 0,
        retryDelayMs: 0,
        maxFileBytes: 512,
        downloadTimeoutMs: 10_000,
        browserIdleMs: 10_000
    });

    try {
        await assert.rejects(
            limitedDownloader.download(`${baseUrl}/large-pdf`),
            (error) => {
                assert.equal(error.code, 'DOWNLOAD_FAILED');
                assert.equal(error.lastErrorCode, 'DOWNLOAD_TOO_LARGE');
                return true;
            }
        );
    } finally {
        await limitedDownloader.close();
    }
});

test('bounds a download stream that starts but never finishes', async () => {
    const timeoutDownloader = new WexBrowserDownloader({
        allowedHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
        maxRetries: 0,
        retryDelayMs: 0,
        maxFileBytes: 2 * 1024 * 1024,
        downloadTimeoutMs: 300,
        browserIdleMs: 10_000
    });

    try {
        const startedAt = Date.now();
        await assert.rejects(
            timeoutDownloader.download(`${baseUrl}/hanging-pdf`),
            (error) => {
                assert.equal(error.code, 'DOWNLOAD_FAILED');
                assert.equal(error.lastErrorCode, 'DOWNLOAD_TIMEOUT');
                return true;
            }
        );
        assert.ok(Date.now() - startedAt < 5_000, 'hanging stream should fail promptly');
    } finally {
        await timeoutDownloader.close();
    }
});

test('can close, relaunch, and automatically stop after its idle timeout', async () => {
    assert.equal(downloader.status().state, 'running');
    await downloader.close();
    assert.equal(downloader.status().state, 'stopped');

    const result = await downloader.download(`${baseUrl}/direct-pdf`);
    assert.equal(result.format, 'pdf');
    assert.equal(downloader.status().state, 'running');

    const idleDownloader = new WexBrowserDownloader({
        allowedHosts: ['127.0.0.1'],
        allowInsecureHttp: true,
        maxRetries: 0,
        retryDelayMs: 0,
        downloadTimeoutMs: 10_000,
        browserIdleMs: 50
    });
    try {
        await idleDownloader.download(`${baseUrl}/direct-pdf`);
        assert.equal(idleDownloader.status().idleShutdownScheduled, true);
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(idleDownloader.status().state, 'stopped');
    } finally {
        await idleDownloader.close();
    }
});
