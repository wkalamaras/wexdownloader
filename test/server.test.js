'use strict';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const axios = require('axios');

process.env.MAX_CONCURRENT_DOWNLOADS = '1';
process.env.MAX_QUEUED_DOWNLOADS = '0';
process.env.MISSIVE_API_KEY = 'server-test-missive-key';
process.env.FUELREPORTWEBHOOK = 'https://webhook.test/fuel';
process.env.EFSREPORTWEBHOOK = 'https://webhook.test/efs';

const {
    app,
    contentTypeForFile,
    downloadQueue,
    downloader,
    extractDownloadUrl,
    processDownloadAsync,
    validateWexDownloadUrl
} = require('../pdf-webhook-server');

let server;
let baseUrl;

before(async () => {
    await new Promise((resolve, reject) => {
        server = app.listen(0, '127.0.0.1', resolve);
        server.once('error', reject);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    await downloader.close();
    if (server) {
        await new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
        });
    }
});

async function post(path, { body = '{' } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    return fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers,
        body
    });
}

test('health is healthy while the lazy browser is stopped', async () => {
    const response = await fetch(`${baseUrl}/health`);
    const health = await response.json();

    assert.equal(response.status, 200);
    assert.equal(health.status, 'healthy');
    assert.equal(health.browser, 'not initialized');
    assert.equal(health.browserDetails.state, 'stopped');
});

test('process endpoint keeps the existing public JSON webhook contract', async () => {
    const malformedJson = await post('/processreport');
    assert.equal(malformedJson.status, 400);
    assert.deepEqual(await malformedJson.json(), {
        error: 'Malformed JSON request body'
    });

    const missingMessage = await post('/processreport', {
        body: '{}'
    });
    assert.equal(missingMessage.status, 400);
    assert.equal((await missingMessage.json()).error, 'Missing message ID');
});

test('extracts only an allowlisted HTTPS WEX getJobFile URL', () => {
    const expected = 'https://manage.fleetone.com/cards/CardsJob.action?getJobFile&fileId=test.jobdata';
    const extracted = extractDownloadUrl({
        messages: {
            body: [
                '<a href="https://example.com/tracking">tracking</a>',
                '<a href="https://manage.fleetone.com/cards/CardsJob.action?getJobFile&amp;fileId=test.jobdata">download</a>'
            ].join('')
        }
    });

    assert.equal(extracted, expected);
    assert.equal(validateWexDownloadUrl(expected), expected);
    assert.equal(
        validateWexDownloadUrl('https://manage.fleetone.com.evil.example/report?getJobFile&fileId=x'),
        null
    );
    assert.equal(
        validateWexDownloadUrl('http://manage.fleetone.com/report?getJobFile&fileId=x'),
        null
    );
});

test('uses the correct outgoing MIME type for PDFs and CSV files', () => {
    assert.equal(contentTypeForFile('TransactionReport.pdf'), 'application/pdf');
    assert.equal(
        contentTypeForFile('EnhancedTransactionReport.csv'),
        'text/csv; charset=utf-8'
    );
    assert.throws(() => contentTypeForFile('report.html'), /Unsupported/);
});

test('fetches, downloads, and forwards an itemized CSV with correct metadata', async () => {
    const originalGet = axios.get;
    const originalPost = axios.post;
    const originalDownload = downloader.download;
    const csv = Buffer.from('Truck,Amount\r\n101,42.25\r\n');
    let posted;

    axios.get = async () => ({
        data: {
            messages: {
                body: '<a href="https://manage.fleetone.com/cards/CardsJob.action?getJobFile&amp;fileId=test.jobdata">download</a>',
                conversation: { id: 'conversation-from-api' }
            }
        }
    });
    downloader.download = async () => ({
        buffer: csv,
        fileName: 'EnhancedTransactionReport.csv',
        contentType: 'text/csv',
        attempts: 1,
        retries: 0
    });
    axios.post = async (url, formData, options) => {
        posted = {
            url,
            headers: options.headers,
            body: formData.getBuffer().toString('latin1')
        };
        return { status: 202 };
    };

    try {
        const result = await processDownloadAsync({}, 'message-for-test', 'initial-conversation');

        assert.equal(result.reportType, 'ItemizedFuelReport');
        assert.equal(result.bytes, csv.length);
        assert.equal(result.webhookStatus, 202);
        assert.equal(posted.url, 'https://webhook.test/fuel');
        assert.match(posted.headers['content-type'], /^multipart\/form-data; boundary=/);
        assert.match(posted.body, /filename="EnhancedTransactionReport\.csv"/);
        assert.match(posted.body, /Content-Type: text\/csv; charset=utf-8/i);
        assert.match(posted.body, /ItemizedFuelReport/);
        assert.match(posted.body, /conversation-from-api/);
    } finally {
        axios.get = originalGet;
        axios.post = originalPost;
        downloader.download = originalDownload;
    }
});

test('preserves the validated WEX URL when processing fails', async () => {
    const originalGet = axios.get;
    const originalDownload = downloader.download;
    const expectedUrl = 'https://manage.fleetone.com/cards/CardsJob.action?getJobFile&fileId=failed.jobdata';

    axios.get = async () => ({
        data: {
            messages: {
                body: `<a href="${expectedUrl}">download</a>`
            }
        }
    });
    downloader.download = async () => {
        throw new Error('Downloaded file is empty');
    };

    try {
        await assert.rejects(
            processDownloadAsync({}, 'failed-message', 'failed-conversation'),
            error => error.message === 'Downloaded file is empty'
                && error.wexDownloadUrl === expectedUrl
        );
    } finally {
        axios.get = originalGet;
        downloader.download = originalDownload;
    }
});

test('acknowledges the existing Missive webhook shape without new headers', async () => {
    const originalGet = axios.get;
    const originalPost = axios.post;
    const originalDownload = downloader.download;
    let forwarded = false;

    axios.get = async () => ({
        data: {
            messages: {
                body: '<a href="https://manage.fleetone.com/cards/CardsJob.action?getJobFile&amp;fileId=test.jobdata">download</a>',
                conversation: { id: 'conversation-from-api' }
            }
        }
    });
    downloader.download = async () => ({
        buffer: Buffer.from('%PDF-1.4\n%%EOF', 'ascii'),
        fileName: 'IssuedMoneyCodesReport.pdf',
        contentType: 'application/pdf',
        attempts: 1,
        retries: 0
    });
    axios.post = async () => {
        forwarded = true;
        return { status: 200 };
    };

    try {
        const response = await post('/processreport', {
            body: JSON.stringify({
                rule: { id: 'existing-rule' },
                conversation: { id: 'conversation-from-webhook' },
                message: { id: 'existing-message-id' }
            })
        });
        const acknowledgement = await response.json();

        assert.equal(response.status, 200);
        assert.equal(acknowledgement.success, true);
        assert.equal(acknowledgement.message, 'Webhook received, processing download');
        assert.equal(acknowledgement.messageId, 'existing-message-id');
        assert.equal(acknowledgement.conversationId, 'conversation-from-webhook');
        assert.equal(typeof acknowledgement.timestamp, 'string');
        assert.equal(Object.hasOwn(acknowledgement, 'queue'), false);

        await downloadQueue.onIdle();
        assert.equal(forwarded, true);
    } finally {
        axios.get = originalGet;
        axios.post = originalPost;
        downloader.download = originalDownload;
    }
});

test('returns 429 before acknowledging work when the queue is full', async () => {
    let releaseTask;
    const blocker = new Promise(resolve => {
        releaseTask = resolve;
    });
    assert.equal(downloadQueue.tryEnqueue(() => blocker), true);

    try {
        const response = await post('/processreport', {
            body: JSON.stringify({
                latest_message: { id: 'test-message-id' }
            })
        });
        assert.equal(response.status, 429);
        assert.equal(response.headers.get('retry-after'), '30');
        assert.equal((await response.json()).error, 'Report queue is full');
    } finally {
        releaseTask();
        await downloadQueue.onIdle();
    }
});
