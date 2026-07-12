#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const {
    WexBrowserDownloader,
    redactUrl,
    sanitizeFileName
} = require('../wex-browser-downloader');

function printUsage() {
    console.log([
        'Usage:',
        '  node scripts/verify-live.js [options] <WEX URL> [WEX URL ...]',
        '',
        'Options:',
        '  -o, --output <directory>    Destination directory (default: ./wex-downloads)',
        '      --retries <count>        Retries after the first attempt (default: 3)',
        '      --timeout-ms <ms>        Per-attempt browser timeout (default: 60000)',
        '      --idle-ms <ms>           Browser idle shutdown delay (default: 30000)',
        '  -h, --help                  Show this help',
        '',
        'The URL query values are always redacted from console output.'
    ].join('\n'));
}

function parseNonNegativeInteger(option, rawValue, { minimum = 0 } = {}) {
    if (!/^\d+$/.test(rawValue || '')) {
        throw new Error(`${option} requires a whole number`);
    }
    const value = Number(rawValue);
    if (!Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`${option} must be at least ${minimum}`);
    }
    return value;
}

function takeOptionValue(argumentsList, index, option) {
    if (index + 1 >= argumentsList.length) {
        throw new Error(`${option} requires a value`);
    }
    return argumentsList[index + 1];
}

function parseArguments(argumentsList) {
    const options = {
        outputDirectory: path.resolve(process.cwd(), 'wex-downloads'),
        retries: 3,
        timeoutMs: 60_000,
        idleMs: 30_000,
        urls: [],
        help: false
    };

    for (let index = 0; index < argumentsList.length; index += 1) {
        const argument = argumentsList[index];
        if (argument === '-h' || argument === '--help') {
            options.help = true;
        } else if (argument === '-o' || argument === '--output') {
            options.outputDirectory = path.resolve(
                takeOptionValue(argumentsList, index, argument)
            );
            index += 1;
        } else if (argument.startsWith('--output=')) {
            options.outputDirectory = path.resolve(argument.slice('--output='.length));
        } else if (argument === '--retries') {
            options.retries = parseNonNegativeInteger(
                argument,
                takeOptionValue(argumentsList, index, argument)
            );
            index += 1;
        } else if (argument.startsWith('--retries=')) {
            options.retries = parseNonNegativeInteger(
                '--retries',
                argument.slice('--retries='.length)
            );
        } else if (argument === '--timeout-ms') {
            options.timeoutMs = parseNonNegativeInteger(
                argument,
                takeOptionValue(argumentsList, index, argument),
                { minimum: 1 }
            );
            index += 1;
        } else if (argument.startsWith('--timeout-ms=')) {
            options.timeoutMs = parseNonNegativeInteger(
                '--timeout-ms',
                argument.slice('--timeout-ms='.length),
                { minimum: 1 }
            );
        } else if (argument === '--idle-ms') {
            options.idleMs = parseNonNegativeInteger(
                argument,
                takeOptionValue(argumentsList, index, argument)
            );
            index += 1;
        } else if (argument.startsWith('--idle-ms=')) {
            options.idleMs = parseNonNegativeInteger(
                '--idle-ms',
                argument.slice('--idle-ms='.length)
            );
        } else if (argument.startsWith('-')) {
            throw new Error(`Unknown option: ${argument}`);
        } else {
            options.urls.push(argument);
        }
    }

    return options;
}

function createLogger() {
    return (level, message, details = {}) => {
        const timestamp = new Date().toISOString();
        const suffix = Object.keys(details).length > 0
            ? ` ${JSON.stringify(details)}`
            : '';
        console.log(`${timestamp} [${level.toUpperCase()}] ${message}${suffix}`);
    };
}

async function writeUniqueFile(outputDirectory, fileName, buffer) {
    const safeName = sanitizeFileName(fileName);
    const extension = path.extname(safeName);
    const stem = extension ? safeName.slice(0, -extension.length) : safeName;

    for (let suffix = 0; suffix < 10_000; suffix += 1) {
        const candidateName = suffix === 0
            ? safeName
            : `${stem} (${suffix + 1})${extension}`;
        const candidatePath = path.join(outputDirectory, candidateName);
        try {
            await fs.writeFile(candidatePath, buffer, { flag: 'wx' });
            return candidatePath;
        } catch (error) {
            if (error.code !== 'EEXIST') {
                throw error;
            }
        }
    }

    throw new Error(`Unable to choose a unique filename for ${safeName}`);
}

async function main() {
    let options;
    try {
        options = parseArguments(process.argv.slice(2));
    } catch (error) {
        console.error(`Argument error: ${error.message}`);
        printUsage();
        process.exitCode = 2;
        return;
    }

    if (options.help) {
        printUsage();
        return;
    }
    if (options.urls.length === 0) {
        console.error('At least one WEX download URL is required.');
        printUsage();
        process.exitCode = 2;
        return;
    }

    await fs.mkdir(options.outputDirectory, { recursive: true });
    console.log(`Output directory: ${options.outputDirectory}`);
    console.log(`Downloads requested: ${options.urls.length}`);

    const downloader = new WexBrowserDownloader({
        maxRetries: options.retries,
        downloadTimeoutMs: options.timeoutMs,
        idleTimeoutMs: options.idleMs,
        logger: createLogger()
    });
    const successes = [];
    const failures = [];

    try {
        for (let index = 0; index < options.urls.length; index += 1) {
            const rawUrl = options.urls[index];
            const safeUrl = redactUrl(rawUrl);
            console.log(`\n[${index + 1}/${options.urls.length}] ${safeUrl}`);

            try {
                const result = await downloader.download(rawUrl);
                const destination = await writeUniqueFile(
                    options.outputDirectory,
                    result.fileName,
                    result.buffer
                );
                const sha256 = crypto.createHash('sha256').update(result.buffer).digest('hex');
                const summary = {
                    url: safeUrl,
                    destination,
                    fileName: path.basename(destination),
                    bytes: result.buffer.length,
                    format: result.format,
                    contentType: result.contentType,
                    attempts: result.attempts,
                    retries: result.retries,
                    sha256
                };
                successes.push(summary);
                console.log(`PASS ${JSON.stringify(summary)}`);
            } catch (error) {
                const failure = {
                    url: safeUrl,
                    code: error.code || 'UNKNOWN_ERROR',
                    message: error.message
                };
                failures.push(failure);
                console.error(`FAIL ${JSON.stringify(failure)}`);
            }
        }
    } finally {
        await downloader.close();
    }

    console.log('\nVerification summary');
    console.log(`  Passed: ${successes.length}`);
    console.log(`  Failed: ${failures.length}`);
    for (const success of successes) {
        console.log(
            `  ✓ ${success.fileName} | ${success.bytes} bytes | ${success.format.toUpperCase()} | ` +
            `${success.attempts} attempt(s) | sha256 ${success.sha256}`
        );
    }
    for (const failure of failures) {
        console.log(`  ✗ ${failure.url} | ${failure.code} | ${failure.message}`);
    }

    if (failures.length > 0) {
        process.exitCode = 1;
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(`Fatal verification error: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    parseArguments,
    writeUniqueFile
};
