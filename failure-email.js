'use strict';

const nodemailer = require('nodemailer');

function createFailureNotifier(options = {}) {
    const host = options.host || '';
    const port = Number(options.port || 0);
    const user = options.user || '';
    const password = options.password || '';
    const from = options.from || '';
    const to = options.to || '';
    const enabled = Boolean(host && port && user && password && from && to);

    const transporter = enabled
        ? (options.transporter || nodemailer.createTransport({
            host,
            port,
            secure: options.secure === true,
            auth: { user, pass: password },
            connectionTimeout: options.timeoutMs || 15_000,
            greetingTimeout: options.timeoutMs || 15_000,
            socketTimeout: options.timeoutMs || 15_000
        }))
        : null;

    async function notify({ errorMessage, messageId, conversationId, timestamp }) {
        if (!enabled) {
            return { sent: false, reason: 'not-configured' };
        }

        const occurredAt = timestamp || new Date().toISOString();
        const conversationUrl = conversationId
            ? `https://mail.missiveapp.com/#inbox/conversations/${encodeURIComponent(conversationId)}`
            : 'Not available';
        const text = [
            'A WEX report could not be downloaded or forwarded after all retries.',
            '',
            `Failure: ${errorMessage}`,
            `Time: ${occurredAt}`,
            `Missive conversation: ${conversationUrl}`,
            `Missive message ID: ${messageId || 'Not available'}`,
            '',
            'The sensitive WEX download URL has intentionally been omitted.'
        ].join('\n');

        const info = await transporter.sendMail({
            from,
            to,
            subject: 'WEX report download failed',
            text
        });

        return { sent: true, messageId: info.messageId || '' };
    }

    return { enabled, notify };
}

module.exports = { createFailureNotifier };
