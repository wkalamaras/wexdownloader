require('dotenv').config();

const express = require('express');
const axios = require('axios');
const FormData = require('form-data');
const { WexBrowserDownloader } = require('./wex-browser-downloader');
const { createFailureNotifier } = require('./failure-email');

function readBoundedInteger(name, fallback, minimum, maximum) {
    const rawValue = process.env[name];
    if (rawValue === undefined || rawValue === '') {
        return fallback;
    }

    const value = Number(rawValue);
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
        console.warn(`Invalid ${name}=${rawValue}; using ${fallback}`);
        return fallback;
    }
    return value;
}

const config = Object.freeze({
    port: readBoundedInteger('PORT', 3053, 1, 65535),
    maxRetries: readBoundedInteger('MAX_RETRIES', 3, 0, 10),
    retryDelayMs: readBoundedInteger('RETRY_DELAY_MS', 2000, 0, 60000),
    downloadTimeoutMs: readBoundedInteger('DOWNLOAD_TIMEOUT_MS', 60000, 1000, 300000),
    maxFileBytes: readBoundedInteger('MAX_FILE_BYTES', 50 * 1024 * 1024, 1024, 200 * 1024 * 1024),
    browserIdleMs: readBoundedInteger('BROWSER_IDLE_MS', 30000, 0, 3600000),
    maxConcurrentDownloads: readBoundedInteger('MAX_CONCURRENT_DOWNLOADS', 1, 1, 8),
    maxQueuedDownloads: readBoundedInteger('MAX_QUEUED_DOWNLOADS', 20, 0, 1000),
    missiveTimeoutMs: readBoundedInteger('MISSIVE_TIMEOUT_MS', 10000, 1000, 120000),
    webhookTimeoutMs: readBoundedInteger('WEBHOOK_TIMEOUT_MS', 30000, 1000, 300000),
    shutdownTimeoutMs: readBoundedInteger('SHUTDOWN_TIMEOUT_MS', 120000, 1000, 600000),
    smtpPort: readBoundedInteger('SMTP_PORT', 465, 1, 65535),
    smtpTimeoutMs: readBoundedInteger('SMTP_TIMEOUT_MS', 15000, 1000, 120000),
    missiveApiKey: process.env.MISSIVE_API_KEY || '',
    fuelReportWebhook: process.env.FUELREPORTWEBHOOK || '',
    efsReportWebhook: process.env.EFSREPORTWEBHOOK || '',
    smtpHost: process.env.SMTP_HOST || '',
    smtpSecure: process.env.SMTP_SECURE !== 'false',
    smtpUser: process.env.SMTP_USER || '',
    smtpPassword: process.env.SMTP_PASS || '',
    smtpFrom: process.env.SMTP_FROM || '',
    smtpAlertTo: process.env.SMTP_ALERT_TO || ''
});

if (!config.missiveApiKey) {
    console.warn('MISSIVE_API_KEY is not configured; report jobs cannot fetch email details.');
}

const downloader = new WexBrowserDownloader({
    maxRetries: config.maxRetries,
    retryDelayMs: config.retryDelayMs,
    downloadTimeoutMs: config.downloadTimeoutMs,
    maxFileBytes: config.maxFileBytes,
    browserIdleMs: config.browserIdleMs,
    logger: console
});

const failureNotifier = createFailureNotifier({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    user: config.smtpUser,
    password: config.smtpPassword,
    from: config.smtpFrom,
    to: config.smtpAlertTo,
    timeoutMs: config.smtpTimeoutMs
});

class BoundedTaskQueue {
    constructor(concurrency, maximumQueued) {
        this.concurrency = concurrency;
        this.maximumQueued = maximumQueued;
        this.active = 0;
        this.pending = [];
        this.accepting = true;
        this.idleWaiters = [];
    }

    tryEnqueue(task) {
        if (!this.accepting) {
            return false;
        }

        if (this.active < this.concurrency) {
            this.#start(task);
            return true;
        }

        if (this.pending.length >= this.maximumQueued) {
            return false;
        }

        this.pending.push(task);
        return true;
    }

    #start(task) {
        this.active++;
        Promise.resolve()
            .then(task)
            .catch(error => {
                console.error(`Report job failed: ${safeErrorMessage(error)}`);
            })
            .finally(() => {
                this.active--;
                const nextTask = this.pending.shift();
                if (nextTask) {
                    this.#start(nextTask);
                } else if (this.active === 0) {
                    const waiters = this.idleWaiters.splice(0);
                    waiters.forEach(resolve => resolve());
                }
            });
    }

    stopAccepting() {
        this.accepting = false;
    }

    onIdle() {
        if (this.active === 0 && this.pending.length === 0) {
            return Promise.resolve();
        }
        return new Promise(resolve => this.idleWaiters.push(resolve));
    }

    status() {
        return {
            accepting: this.accepting,
            active: this.active,
            queued: this.pending.length,
            concurrency: this.concurrency,
            maximumQueued: this.maximumQueued
        };
    }
}

const downloadQueue = new BoundedTaskQueue(
    config.maxConcurrentDownloads,
    config.maxQueuedDownloads
);

function safeErrorMessage(error) {
    const message = error instanceof Error ? error.message : String(error);
    return message
        .replace(/https?:\/\/[^\s\]})>'"]+/gi, match => redactSensitiveUrl(match))
        .replace(/(fileId=)[^&\s"'<>]+/gi, '$1<redacted>')
        .replace(/(https:\/\/(?:manage\.fleetone\.com|emgr\.efsllc\.com)\/[^?\s]+)\?[^\s]*/gi, '$1?<redacted>');
}

function redactIdentifier(value) {
    if (!value) {
        return 'not provided';
    }
    const text = String(value).replace(/[\0-\x1f\x7f]/g, '?');
    return text.length <= 8 ? '<redacted>' : `...${text.slice(-8)}`;
}

function redactUrl(value) {
    try {
        const parsed = new URL(value);
        return `${parsed.origin}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}`;
    } catch {
        return '<invalid URL>';
    }
}

function redactSensitiveUrl(value) {
    try {
        const parsed = new URL(value);
        return `${parsed.origin}/<redacted>`;
    } catch {
        return '<invalid URL>';
    }
}

function getMessageBody(messageData) {
    if (messageData?.messages && !Array.isArray(messageData.messages)) {
        return messageData.messages.body || '';
    }
    if (Array.isArray(messageData?.messages) && messageData.messages.length > 0) {
        return messageData.messages[0]?.body || '';
    }
    return messageData?.message?.body || messageData?.body || '';
}

function decodeHtmlUrl(value) {
    return value
        .replace(/&amp;/gi, '&')
        .replace(/&#0*38;/gi, '&')
        .replace(/&#x0*26;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;/gi, "'");
}

function validateWexDownloadUrl(candidate) {
    let parsed;
    try {
        parsed = new URL(decodeHtmlUrl(candidate));
    } catch {
        return null;
    }

    const allowedHosts = new Set(['manage.fleetone.com', 'emgr.efsllc.com']);
    if (parsed.protocol !== 'https:'
        || !allowedHosts.has(parsed.hostname.toLowerCase())
        || (parsed.port && parsed.port !== '443')
        || parsed.username
        || parsed.password) {
        return null;
    }

    const queryKeys = [...parsed.searchParams.keys()].map(key => key.toLowerCase());
    const fileId = [...parsed.searchParams.entries()]
        .find(([key]) => key.toLowerCase() === 'fileid')?.[1];
    if (!queryKeys.includes('getjobfile') || !fileId || fileId.length > 1024) {
        return null;
    }

    return parsed.href;
}

// Prefer an actual WEX getJobFile link. The first href in these emails is often
// a logo/help link, and accepting arbitrary hrefs would turn this into an SSRF sink.
function extractDownloadUrl(messageData) {
    const body = getMessageBody(messageData);
    if (!body) {
        throw new Error('No message body found in Missive response');
    }

    const candidates = [
        ...[...body.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(match => match[1]),
        ...[...body.matchAll(/https:\/\/(?:manage\.fleetone\.com|emgr\.efsllc\.com)\/[^\s"'<>]+/gi)]
            .map(match => match[0])
    ];

    for (const candidate of candidates) {
        const reportUrl = validateWexDownloadUrl(candidate);
        if (reportUrl) {
            console.log(`Extracted WEX report URL: ${redactUrl(reportUrl)}`);
            return reportUrl;
        }
    }

    console.error(`No WEX report URL found in message body (${body.length} characters).`);
    throw new Error('No valid WEX download URL found in message body');
}

async function fetchMissiveMessage(messageId) {
    if (!config.missiveApiKey) {
        throw new Error('MISSIVE_API_KEY is not configured');
    }

    const safeMessageId = encodeURIComponent(messageId);
    const url = `https://public.missiveapp.com/v1/messages/${safeMessageId}?includeBody=true&includeConversation=true`;
    console.log(`Fetching Missive message ${redactIdentifier(messageId)}.`);

    try {
        const response = await axios.get(url, {
            headers: {
                Authorization: `Bearer ${config.missiveApiKey}`,
                Accept: 'application/json'
            },
            timeout: config.missiveTimeoutMs,
            maxContentLength: 10 * 1024 * 1024
        });
        const body = getMessageBody(response.data);
        console.log(`Fetched Missive message (${body.length} body characters).`);
        return response.data;
    } catch (error) {
        const status = error.response?.status ? ` (HTTP ${error.response.status})` : '';
        throw new Error(`Failed to fetch message from Missive${status}: ${safeErrorMessage(error)}`);
    }
}

function determineWebhookConfig(fileName) {
    const lowerFileName = fileName.toLowerCase();
    let webhookUrl;
    let reportType;
    let environmentName;

    if (lowerFileName.includes('grandtotalreport') || lowerFileName.startsWith('transactionreport')) {
        webhookUrl = config.fuelReportWebhook;
        reportType = 'FuelReport';
        environmentName = 'FUELREPORTWEBHOOK';
    } else if (lowerFileName === 'enhancedtransactionreport.csv') {
        webhookUrl = config.fuelReportWebhook;
        reportType = 'ItemizedFuelReport';
        environmentName = 'FUELREPORTWEBHOOK';
    } else {
        webhookUrl = config.efsReportWebhook;
        reportType = 'EFSReport';
        environmentName = 'EFSREPORTWEBHOOK';
    }

    if (!webhookUrl) {
        throw new Error(`${environmentName} environment variable is not configured`);
    }

    let parsedWebhook;
    try {
        parsedWebhook = new URL(webhookUrl);
    } catch {
        throw new Error(`${environmentName} is not a valid URL`);
    }
    if (!['http:', 'https:'].includes(parsedWebhook.protocol)) {
        throw new Error(`${environmentName} must use HTTP or HTTPS`);
    }

    console.log(`Routing ${fileName} as ${reportType} to ${redactSensitiveUrl(webhookUrl)}.`);
    return { webhookUrl, reportType };
}

function contentTypeForFile(fileName) {
    const lowerFileName = fileName.toLowerCase();
    if (lowerFileName.endsWith('.pdf')) {
        return 'application/pdf';
    }
    if (lowerFileName.endsWith('.csv')) {
        return 'text/csv; charset=utf-8';
    }
    throw new Error(`Unsupported downloaded file type: ${fileName}`);
}

function validateDownloadResult(result) {
    if (!result || !Buffer.isBuffer(result.buffer) || result.buffer.length === 0) {
        throw new Error('Browser downloader returned an empty or invalid file');
    }
    if (result.buffer.length > config.maxFileBytes) {
        throw new Error(`Downloaded file exceeds the ${config.maxFileBytes}-byte limit`);
    }
    if (typeof result.fileName !== 'string'
        || !result.fileName
        || /[\\/\0-\x1f\x7f]/.test(result.fileName)) {
        throw new Error('Browser downloader returned an unsafe filename');
    }

    const attempts = Number.isInteger(result.attempts) && result.attempts > 0
        ? result.attempts
        : (Number.isInteger(result.retries) && result.retries >= 0 ? result.retries + 1 : 1);

    return {
        buffer: result.buffer,
        fileName: result.fileName,
        contentType: contentTypeForFile(result.fileName),
        attempts,
        retries: attempts - 1
    };
}

async function sendToWebhook({ webhookUrl, reportType, fileBuffer, fileName, contentType, conversationId, messageId }) {
    let lastError;

    for (let attempt = 1; attempt <= config.maxRetries + 1; attempt++) {
        try {
            console.log(`Sending ${fileName} to ${redactSensitiveUrl(webhookUrl)} (attempt ${attempt}/${config.maxRetries + 1}).`);
            const formData = new FormData();
            formData.append('file', fileBuffer, {
                filename: fileName,
                contentType,
                knownLength: fileBuffer.length
            });
            formData.append('type', reportType);
            formData.append('conversationId', conversationId || '');
            formData.append('messageId', messageId);

            const response = await axios.post(webhookUrl, formData, {
                headers: {
                    ...formData.getHeaders(),
                    'Content-Length': formData.getLengthSync()
                },
                maxBodyLength: config.maxFileBytes + (1024 * 1024),
                maxContentLength: 1024 * 1024,
                timeout: config.webhookTimeoutMs
            });
            return { response, attempts: attempt, retries: attempt - 1 };
        } catch (error) {
            lastError = error;
            console.error(`Webhook attempt ${attempt} failed: ${safeErrorMessage(error)}`);
            if (attempt <= config.maxRetries) {
                await new Promise(resolve => setTimeout(resolve, config.retryDelayMs));
            }
        }
    }

    throw new Error(
        `Failed to send report after ${config.maxRetries + 1} attempts: ${safeErrorMessage(lastError)}`
    );
}

function conversationFromMessageData(messageData) {
    const message = Array.isArray(messageData?.messages)
        ? messageData.messages[0]
        : messageData?.messages;
    return message?.conversation?.id || messageData?.message?.conversation?.id || '';
}

async function processDownloadAsync(requestData, messageId, initialConversationId) {
    let conversationId = initialConversationId;
    let downloadUrl = '';
    console.log(`Processing report for message ${redactIdentifier(messageId)}.`);

    try {
        const messageData = await fetchMissiveMessage(messageId);
        conversationId = conversationFromMessageData(messageData) || conversationId;
        downloadUrl = extractDownloadUrl(messageData);
        const download = validateDownloadResult(await downloader.download(downloadUrl));
        const { webhookUrl, reportType } = determineWebhookConfig(download.fileName);
        const webhook = await sendToWebhook({
            webhookUrl,
            reportType,
            fileBuffer: download.buffer,
            fileName: download.fileName,
            contentType: download.contentType,
            conversationId,
            messageId
        });

        console.log(
            `Processed ${download.fileName}: ${download.buffer.length} bytes, `
            + `${download.retries} download retries, ${webhook.retries} webhook retries, `
            + `webhook HTTP ${webhook.response.status}.`
        );

        return {
            fileName: download.fileName,
            reportType,
            bytes: download.buffer.length,
            downloadAttempts: download.attempts,
            downloadRetries: download.retries,
            webhookAttempts: webhook.attempts,
            webhookRetries: webhook.retries,
            webhookStatus: webhook.response.status
        };
    } catch (error) {
        if (downloadUrl && error && typeof error === 'object') {
            error.wexDownloadUrl = downloadUrl;
        }
        throw error;
    }
}

function extractRequestData(body) {
    const requestData = Array.isArray(body) ? body[0] : body;
    if (!requestData || typeof requestData !== 'object') {
        return null;
    }

    const messageId = requestData.latest_message?.id
        || requestData.body?.latest_message?.id
        || requestData.message?.id
        || requestData.body?.message?.id;
    const conversationId = requestData.conversation?.id
        || requestData.body?.conversation?.id
        || '';

    if (typeof messageId !== 'string'
        || messageId.length === 0
        || messageId.length > 256
        || /[\0-\x1f\x7f]/.test(messageId)) {
        return { requestData, messageId: '', conversationId };
    }
    return {
        requestData,
        messageId,
        conversationId: typeof conversationId === 'string' && conversationId.length <= 256
            ? conversationId
            : ''
    };
}

const app = express();
const jsonBodyParser = express.json({ limit: '50mb' });

app.post('/processreport', jsonBodyParser, (req, res) => {
    const extracted = extractRequestData(req.body);
    if (!extracted) {
        return res.status(400).json({
            error: 'Invalid request format',
            details: 'Request body is empty or invalid'
        });
    }
    if (!extracted.messageId) {
        return res.status(400).json({
            error: 'Missing message ID',
            details: 'Could not find a valid message ID in request'
        });
    }

    const accepted = downloadQueue.tryEnqueue(async () => {
        console.log(`Starting queued report ${redactIdentifier(extracted.messageId)}.`);
        try {
            await processDownloadAsync(
                extracted.requestData,
                extracted.messageId,
                extracted.conversationId
            );
        } catch (error) {
            const errorMessage = safeErrorMessage(error);
            try {
                const notification = await failureNotifier.notify({
                    errorMessage,
                    messageId: extracted.messageId,
                    conversationId: extracted.conversationId,
                    downloadUrl: error?.wexDownloadUrl || '',
                    timestamp: new Date().toISOString()
                });
                if (notification.sent) {
                    console.log(`Sent failure alert for report ${redactIdentifier(extracted.messageId)}.`);
                }
            } catch (notificationError) {
                console.error(`Failure alert could not be sent: ${safeErrorMessage(notificationError)}`);
            }
            throw error;
        }
    });

    if (!accepted) {
        res.set('Retry-After', '30');
        return res.status(downloadQueue.accepting ? 429 : 503).json({
            error: downloadQueue.accepting ? 'Report queue is full' : 'Server is shutting down',
            queue: downloadQueue.status()
        });
    }

    return res.status(200).json({
        success: true,
        message: 'Webhook received, processing download',
        messageId: extracted.messageId,
        conversationId: extracted.conversationId || null,
        timestamp: new Date().toISOString()
    });
});

app.post('/restart-browser', jsonBodyParser, async (req, res) => {
    const queueStatus = downloadQueue.status();
    if (queueStatus.active > 0 || queueStatus.queued > 0) {
        return res.status(409).json({
            error: 'Cannot restart browser while report jobs are active or queued',
            queue: queueStatus
        });
    }

    try {
        await downloader.restart();
        return res.json({
            success: true,
            message: 'Browser restarted successfully',
            browser: downloader.status(),
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error(`Browser restart failed: ${safeErrorMessage(error)}`);
        return res.status(500).json({
            error: 'Failed to restart browser',
            details: safeErrorMessage(error),
            timestamp: new Date().toISOString()
        });
    }
});

app.get('/health', (req, res) => {
    let browserStatus;
    try {
        browserStatus = downloader.status();
    } catch (error) {
        browserStatus = { state: 'unknown', error: safeErrorMessage(error) };
    }

    res.json({
        status: downloadQueue.accepting ? 'healthy' : 'draining',
        port: config.port,
        downloader: 'playwright-chromium-headless-shell',
        browser: browserStatus.connected ? 'running' : 'not initialized',
        browserDetails: browserStatus,
        queue: downloadQueue.status(),
        config: {
            headless: true,
            maxRetries: config.maxRetries,
            persistentDir: process.env.PERSISTENT_DIR || null,
            browserIdleMs: config.browserIdleMs,
            downloadTimeoutMs: config.downloadTimeoutMs,
            maxFileBytes: config.maxFileBytes,
            missiveApiConfigured: !!config.missiveApiKey,
            fuelReportWebhookConfigured: !!config.fuelReportWebhook,
            efsReportWebhookConfigured: !!config.efsReportWebhook,
            failureEmailConfigured: failureNotifier.enabled
        },
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
    });
});

app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }
    if (error?.type === 'entity.too.large') {
        return res.status(413).json({ error: 'JSON request body exceeds the 50 MB limit' });
    }
    if (error instanceof SyntaxError && Object.prototype.hasOwnProperty.call(error, 'body')) {
        return res.status(400).json({ error: 'Malformed JSON request body' });
    }
    console.error(`Request failed: ${safeErrorMessage(error)}`);
    return res.status(500).json({ error: 'Internal server error' });
});

let httpServer = null;
let shutdownPromise = null;

function logStartup() {
    console.log('WexDownloader minimal Playwright server');
    console.log(`Listening on port ${config.port}.`);
    console.log('Browser mode: lazy Chromium headless shell.');
    console.log(`Queue: ${config.maxConcurrentDownloads} active, ${config.maxQueuedDownloads} waiting.`);
    console.log(`Browser idle close: ${config.browserIdleMs} ms.`);
    console.log(`Missive API configured: ${!!config.missiveApiKey}.`);
    console.log(`Fuel webhook configured: ${!!config.fuelReportWebhook}.`);
    console.log(`EFS webhook configured: ${!!config.efsReportWebhook}.`);
    console.log(`Failure email configured: ${failureNotifier.enabled}.`);
}

function startServer() {
    if (httpServer) {
        return httpServer;
    }
    httpServer = app.listen(config.port, logStartup);
    return httpServer;
}

function shutdown(reason = 'shutdown') {
    if (shutdownPromise) {
        return shutdownPromise;
    }

    shutdownPromise = (async () => {
        console.log(`Beginning graceful ${reason}.`);
        downloadQueue.stopAccepting();

        const serverClosed = new Promise(resolve => {
            if (!httpServer) {
                resolve();
                return;
            }
            httpServer.close(() => resolve());
            httpServer.closeIdleConnections?.();
        });

        const gracefulWork = (async () => {
            await downloadQueue.onIdle();
            await downloader.close();
            await serverClosed;
        })();

        let timeout;
        try {
            await Promise.race([
                gracefulWork,
                new Promise((resolve, reject) => {
                    timeout = setTimeout(
                        () => reject(new Error(`Graceful shutdown exceeded ${config.shutdownTimeoutMs} ms`)),
                        config.shutdownTimeoutMs
                    );
                    timeout.unref?.();
                })
            ]);
            console.log('Graceful shutdown complete.');
        } finally {
            clearTimeout(timeout);
        }
    })();

    return shutdownPromise;
}

if (require.main === module) {
    startServer();

    const handleSignal = signal => {
        shutdown(signal)
            .then(() => process.exit(0))
            .catch(error => {
                console.error(`Shutdown failed: ${safeErrorMessage(error)}`);
                process.exit(1);
            });
    };
    process.once('SIGINT', () => handleSignal('SIGINT'));
    process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

module.exports = {
    app,
    config,
    downloader,
    downloadQueue,
    startServer,
    shutdown,
    fetchMissiveMessage,
    extractDownloadUrl,
    determineWebhookConfig,
    processDownloadAsync,
    contentTypeForFile,
    validateWexDownloadUrl
};
