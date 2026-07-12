'use strict';

const { chromium } = require('playwright');

const DEFAULT_ALLOWED_HOSTS = Object.freeze([
    'manage.fleetone.com',
    'emgr.efsllc.com'
]);

class WexDownloaderError extends Error {
    constructor(message, code, details = {}) {
        super(message);
        this.name = this.constructor.name;
        this.code = code;
        Object.assign(this, details);
    }
}

class UrlValidationError extends WexDownloaderError {
    constructor(message) {
        super(message, 'INVALID_DOWNLOAD_URL');
    }
}

class FileValidationError extends WexDownloaderError {
    constructor(message) {
        super(message, 'INVALID_DOWNLOADED_FILE');
    }
}

class FileSizeLimitError extends WexDownloaderError {
    constructor(maxFileBytes) {
        super(
            `Downloaded file exceeds the ${maxFileBytes}-byte size limit`,
            'DOWNLOAD_TOO_LARGE',
            { maxFileBytes }
        );
    }
}

class DownloadTimeoutError extends WexDownloaderError {
    constructor(downloadTimeoutMs) {
        super(
            `Browser download stream did not finish within ${downloadTimeoutMs} ms`,
            'DOWNLOAD_TIMEOUT',
            { downloadTimeoutMs }
        );
    }
}

class BrowserBusyError extends WexDownloaderError {
    constructor(activeDownloads) {
        super(
            `Cannot restart the browser while ${activeDownloads} download(s) are active`,
            'BROWSER_BUSY',
            { activeDownloads }
        );
    }
}

function requireInteger(name, value, { min = 0 } = {}) {
    if (!Number.isInteger(value) || value < min) {
        throw new TypeError(`${name} must be an integer greater than or equal to ${min}`);
    }
    return value;
}

function validateDownloadUrl(rawUrl, options = {}) {
    const allowedHosts = options.allowedHosts || DEFAULT_ALLOWED_HOSTS;
    const allowInsecureHttp = options.allowInsecureHttp === true;
    let url;

    try {
        url = new URL(rawUrl);
    } catch {
        throw new UrlValidationError('Download URL is not a valid absolute URL');
    }

    if (url.username || url.password) {
        throw new UrlValidationError('Download URL must not contain embedded credentials');
    }

    const protocolAllowed = url.protocol === 'https:' || (
        allowInsecureHttp && url.protocol === 'http:'
    );
    if (!protocolAllowed) {
        throw new UrlValidationError('Download URL must use HTTPS');
    }

    const normalizedHosts = new Set(
        Array.from(allowedHosts, (host) => String(host).trim().toLowerCase())
    );
    if (!normalizedHosts.has(url.hostname.toLowerCase())) {
        throw new UrlValidationError('Download URL host is not allowed');
    }

    return url;
}

function redactUrl(rawUrl) {
    try {
        const url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
        const queryKeys = Array.from(new Set(url.searchParams.keys()));
        const query = queryKeys.length > 0
            ? `?${queryKeys.map((key) => `${encodeURIComponent(key)}=[redacted]`).join('&')}`
            : '';
        return `${url.origin}${url.pathname}${query}`;
    } catch {
        return '[invalid URL]';
    }
}

function redactErrorMessage(error) {
    const message = error && error.message ? error.message : String(error);
    return message.replace(/https?:\/\/[^\s\]})>'\"]+/gi, (match) => redactUrl(match));
}

function sanitizeFileName(fileName, fallback = 'wex-report') {
    let safeName = typeof fileName === 'string' ? fileName : '';
    safeName = safeName
        .normalize('NFKC')
        .replace(/[\/\\]/g, '_')
        .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
        .replace(/^\.+/, '')
        .replace(/[. ]+$/g, '')
        .trim();

    if (!safeName) {
        safeName = fallback;
    }

    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeName)) {
        safeName = `_${safeName}`;
    }

    if (safeName.length > 180) {
        const dotIndex = safeName.lastIndexOf('.');
        const extension = dotIndex > 0 && safeName.length - dotIndex <= 12
            ? safeName.slice(dotIndex)
            : '';
        safeName = `${safeName.slice(0, 180 - extension.length)}${extension}`;
    }

    return safeName;
}

function ensureExtension(fileName, extension) {
    if (fileName.toLowerCase().endsWith(extension)) {
        return fileName;
    }

    const dotIndex = fileName.lastIndexOf('.');
    const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
    return `${stem || 'wex-report'}${extension}`;
}

function hasPdfSignature(buffer) {
    const prefix = buffer.subarray(0, Math.min(buffer.length, 1024));
    const textPrefix = prefix.toString('latin1').trimStart().toLowerCase();
    if (
        textPrefix.startsWith('<!doctype html') ||
        textPrefix.startsWith('<html') ||
        textPrefix.startsWith('<head') ||
        textPrefix.startsWith('<body')
    ) {
        return false;
    }
    return prefix.indexOf(Buffer.from('%PDF-', 'ascii')) !== -1;
}

function countDelimiterOutsideQuotes(line, delimiter) {
    let count = 0;
    let inQuotes = false;

    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (character === '"') {
            if (inQuotes && line[index + 1] === '"') {
                index += 1;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (!inQuotes && character === delimiter) {
            count += 1;
        }
    }

    return count;
}

function isLikelyCsv(buffer) {
    if (buffer.length === 0 || buffer.includes(0)) {
        return false;
    }

    const sample = buffer.subarray(0, Math.min(buffer.length, 64 * 1024));
    const text = sample.toString('utf8').replace(/^\uFEFF/, '');
    const trimmed = text.trimStart();
    if (
        !trimmed ||
        /^(?:<!doctype\s+html|<html|<head|<body|<script|<\?xml\b)/i.test(trimmed)
    ) {
        return false;
    }

    let disallowedControls = 0;
    for (const character of text) {
        const code = character.charCodeAt(0);
        if (code < 32 && character !== '\r' && character !== '\n' && character !== '\t') {
            disallowedControls += 1;
        }
    }
    if (disallowedControls > Math.max(2, text.length * 0.005)) {
        return false;
    }

    const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 30);
    if (lines.length === 0) {
        return false;
    }

    return [',', '\t', ';'].some((delimiter) => {
        const counts = lines.map((line) => countDelimiterOutsideQuotes(line, delimiter));
        const expected = counts[0];
        if (expected < 1) {
            return false;
        }
        if (counts.length === 1) {
            return true;
        }

        const structurallyConsistent = counts.filter((count) => count === expected).length;
        return structurallyConsistent / counts.length >= 0.6;
    });
}

function validateDownloadedFile(buffer, suggestedFileName) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new FileValidationError('Downloaded file is empty');
    }

    const safeName = sanitizeFileName(suggestedFileName);
    const lowerName = safeName.toLowerCase();
    const pdf = hasPdfSignature(buffer);
    const csv = isLikelyCsv(buffer);

    if (lowerName.endsWith('.pdf') && !pdf) {
        throw new FileValidationError('Downloaded .pdf file does not contain a PDF signature');
    }
    if (lowerName.endsWith('.csv') && !csv) {
        throw new FileValidationError('Downloaded .csv file is not plausible CSV data');
    }

    if (pdf) {
        return {
            fileName: ensureExtension(safeName, '.pdf'),
            contentType: 'application/pdf',
            format: 'pdf'
        };
    }
    if (csv) {
        return {
            fileName: ensureExtension(safeName, '.csv'),
            contentType: 'text/csv',
            format: 'csv'
        };
    }

    throw new FileValidationError('Downloaded response is neither a valid PDF nor plausible CSV data');
}

function isDirectDownloadNavigationError(error) {
    const message = error && error.message ? error.message : String(error);
    return /Download is starting|net::ERR_ABORTED/i.test(message);
}

async function readDownloadToBuffer(download, maxFileBytes, downloadTimeoutMs) {
    let stream;
    let timeoutHandle;
    const timeoutError = new DownloadTimeoutError(downloadTimeoutMs);
    const timeoutPromise = new Promise((resolve, reject) => {
        timeoutHandle = setTimeout(() => {
            if (stream) {
                stream.destroy();
            }
            download.cancel().catch(() => {});
            reject(timeoutError);
        }, downloadTimeoutMs);
        timeoutHandle.unref?.();
    });

    const readPromise = (async () => {
        stream = await download.createReadStream();
        if (!stream) {
            throw new WexDownloaderError(
                'Browser did not provide a download stream',
                'DOWNLOAD_STREAM_UNAVAILABLE'
            );
        }

        const chunks = [];
        let totalBytes = 0;

        for await (const chunk of stream) {
            const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += bufferChunk.length;
            if (totalBytes > maxFileBytes) {
                stream.destroy();
                throw new FileSizeLimitError(maxFileBytes);
            }
            chunks.push(bufferChunk);
        }

        const failure = await download.failure();
        if (failure) {
            throw new WexDownloaderError(
                `Browser download failed: ${failure}`,
                'BROWSER_DOWNLOAD_FAILED'
            );
        }

        return Buffer.concat(chunks, totalBytes);
    })();

    try {
        return await Promise.race([readPromise, timeoutPromise]);
    } finally {
        clearTimeout(timeoutHandle);
    }
}

class WexBrowserDownloader {
    constructor(options = {}) {
        this.allowedHosts = Object.freeze(Array.from(
            options.allowedHosts || DEFAULT_ALLOWED_HOSTS,
            (host) => String(host).trim().toLowerCase()
        ));
        this.allowInsecureHttp = options.allowInsecureHttp === true;
        this.maxRetries = requireInteger('maxRetries', options.maxRetries ?? 3);
        this.retryDelayMs = requireInteger('retryDelayMs', options.retryDelayMs ?? 2_000);
        this.downloadTimeoutMs = requireInteger(
            'downloadTimeoutMs',
            options.downloadTimeoutMs ?? 60_000,
            { min: 1 }
        );
        this.maxFileBytes = requireInteger(
            'maxFileBytes',
            options.maxFileBytes ?? 50 * 1024 * 1024,
            { min: 1 }
        );
        this.browserIdleMs = requireInteger(
            'browserIdleMs',
            options.browserIdleMs ?? options.idleTimeoutMs ?? 30_000
        );
        this.idleTimeoutMs = this.browserIdleMs;
        this.launchOptions = Object.freeze({
            ...(options.launchOptions || {}),
            headless: true
        });
        this.logger = options.logger || null;

        this._browser = null;
        this._launchPromise = null;
        this._closePromise = null;
        this._idleTimer = null;
        this._activeDownloads = 0;
    }

    _log(level, message, details) {
        if (!this.logger) {
            return;
        }

        if (typeof this.logger === 'function') {
            this.logger(level, message, details);
            return;
        }

        const logFunction = this.logger[level] || this.logger.log;
        if (typeof logFunction === 'function') {
            if (details === undefined) {
                logFunction.call(this.logger, message);
            } else {
                logFunction.call(this.logger, message, details);
            }
        }
    }

    getStatus() {
        const connected = Boolean(this._browser && this._browser.isConnected());
        let state = 'stopped';
        if (this._closePromise) {
            state = 'stopping';
        } else if (this._launchPromise) {
            state = 'launching';
        } else if (connected) {
            state = 'running';
        }

        return {
            state,
            connected,
            activeDownloads: this._activeDownloads,
            idleShutdownScheduled: Boolean(this._idleTimer),
            browserIdleMs: this.browserIdleMs
        };
    }

    status() {
        return this.getStatus();
    }

    _clearIdleTimer() {
        if (this._idleTimer) {
            clearTimeout(this._idleTimer);
            this._idleTimer = null;
        }
    }

    _scheduleIdleClose() {
        this._clearIdleTimer();
        if (this._activeDownloads !== 0 || !this._browser) {
            return;
        }

        this._idleTimer = setTimeout(() => {
            this._idleTimer = null;
            if (this._activeDownloads === 0) {
                this._log('info', 'Closing idle Playwright browser');
                this.close().catch((error) => {
                    this._log('error', 'Failed to close idle browser', {
                        error: redactErrorMessage(error)
                    });
                });
            }
        }, this.browserIdleMs);
        this._idleTimer.unref?.();
    }

    async _getBrowser() {
        this._clearIdleTimer();

        if (this._closePromise) {
            await this._closePromise;
        }
        if (this._browser && this._browser.isConnected()) {
            return this._browser;
        }
        if (this._launchPromise) {
            return this._launchPromise;
        }

        this._log('info', 'Launching minimal Playwright Chromium headless shell');
        const launchPromise = chromium.launch(this.launchOptions)
            .then((browser) => {
                this._browser = browser;
                browser.on('disconnected', () => {
                    if (this._browser === browser) {
                        this._browser = null;
                    }
                    this._log('info', 'Playwright browser disconnected');
                });
                return browser;
            });
        this._launchPromise = launchPromise;

        try {
            return await launchPromise;
        } finally {
            if (this._launchPromise === launchPromise) {
                this._launchPromise = null;
            }
        }
    }

    async _downloadAttempt(context, url, attempt, totalAttempts) {
        const page = await context.newPage();
        try {
            this._log('info', `Download attempt ${attempt}/${totalAttempts}`, {
                url: redactUrl(url)
            });

            const downloadPromise = page.waitForEvent('download', {
                timeout: this.downloadTimeoutMs
            });
            const navigationPromise = page.goto(url.href, {
                // WEX's Imperva interstitial starts the attachment before its HTML
                // reaches DOMContentLoaded. Waiting for that later lifecycle event
                // discards a valid download after a full timeout.
                waitUntil: 'commit',
                timeout: this.downloadTimeoutMs
            }).catch((error) => {
                if (isDirectDownloadNavigationError(error)) {
                    return null;
                }
                throw error;
            });

            const [download] = await Promise.all([downloadPromise, navigationPromise]);
            const suggestedFileName = download.suggestedFilename();
            const buffer = await readDownloadToBuffer(
                download,
                this.maxFileBytes,
                this.downloadTimeoutMs
            );
            const validated = validateDownloadedFile(buffer, suggestedFileName);

            this._log('info', 'Browser download validated', {
                fileName: validated.fileName,
                format: validated.format,
                bytes: buffer.length
            });

            return {
                buffer,
                ...validated
            };
        } finally {
            await page.close({ runBeforeUnload: false }).catch(() => {});
        }
    }

    async download(rawUrl) {
        const url = validateDownloadUrl(rawUrl, {
            allowedHosts: this.allowedHosts,
            allowInsecureHttp: this.allowInsecureHttp
        });
        this._activeDownloads += 1;
        this._clearIdleTimer();

        let context;
        try {
            const browser = await this._getBrowser();
            context = await browser.newContext({ acceptDownloads: true });
            const totalAttempts = this.maxRetries + 1;
            let lastError;

            for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
                try {
                    const result = await this._downloadAttempt(context, url, attempt, totalAttempts);
                    return {
                        ...result,
                        attempts: attempt,
                        retries: attempt - 1
                    };
                } catch (error) {
                    lastError = error;
                    this._log('warn', `Download attempt ${attempt} failed`, {
                        error: redactErrorMessage(error)
                    });
                    if (attempt < totalAttempts && this.retryDelayMs > 0) {
                        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
                    }
                }
            }

            const safeMessage = redactErrorMessage(lastError);
            throw new WexDownloaderError(
                `WEX download failed after ${totalAttempts} attempt(s): ${safeMessage}`,
                'DOWNLOAD_FAILED',
                {
                    attempts: totalAttempts,
                    retries: this.maxRetries,
                    lastErrorCode: lastError && lastError.code ? lastError.code : undefined
                }
            );
        } finally {
            if (context) {
                await context.close().catch((error) => {
                    this._log('warn', 'Failed to close browser context', {
                        error: redactErrorMessage(error)
                    });
                });
            }
            this._activeDownloads -= 1;
            this._scheduleIdleClose();
        }
    }

    async close() {
        this._clearIdleTimer();
        if (this._closePromise) {
            return this._closePromise;
        }

        const closePromise = (async () => {
            let browser = this._browser;
            if (!browser && this._launchPromise) {
                browser = await this._launchPromise.catch(() => null);
            }
            if (!browser) {
                return;
            }

            if (this._browser === browser) {
                this._browser = null;
            }
            if (browser.isConnected()) {
                await browser.close();
            }
        })();
        this._closePromise = closePromise;

        try {
            await closePromise;
        } finally {
            if (this._closePromise === closePromise) {
                this._closePromise = null;
            }
        }
    }

    async restart() {
        if (this._activeDownloads > 0) {
            throw new BrowserBusyError(this._activeDownloads);
        }

        await this.close();
        await this._getBrowser();
        this._scheduleIdleClose();
        return this.getStatus();
    }
}

module.exports = {
    DEFAULT_ALLOWED_HOSTS,
    WexBrowserDownloader,
    WexDownloaderError,
    UrlValidationError,
    FileValidationError,
    FileSizeLimitError,
    DownloadTimeoutError,
    BrowserBusyError,
    validateDownloadUrl,
    validateDownloadedFile,
    sanitizeFileName,
    redactUrl
};
