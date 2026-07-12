'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createFailureNotifier } = require('../failure-email');

test('failure notifier stays disabled until every SMTP setting is present', async () => {
    const notifier = createFailureNotifier({ host: 'smtp.test', port: 465 });
    assert.equal(notifier.enabled, false);
    assert.deepEqual(await notifier.notify({ errorMessage: 'failed' }), {
        sent: false,
        reason: 'not-configured'
    });
});

test('failure notifier includes the validated WEX URL', async () => {
    let mail;
    const transporter = {
        sendMail: async value => {
            mail = value;
            return { messageId: 'smtp-message-id' };
        }
    };
    const notifier = createFailureNotifier({
        host: 'smtp.test',
        port: 465,
        secure: true,
        user: 'user',
        password: 'password',
        from: 'automation@example.com',
        to: 'owner@example.com',
        transporter
    });

    const result = await notifier.notify({
        errorMessage: 'Downloaded file is empty',
        messageId: 'message-123',
        conversationId: 'conversation-456',
        downloadUrl: 'https://manage.fleetone.com/cards/CardsJob.action?getJobFile&fileId=test.jobdata',
        timestamp: '2026-07-12T14:00:00.000Z'
    });

    assert.equal(result.sent, true);
    assert.equal(mail.to, 'owner@example.com');
    assert.match(mail.text, /Downloaded file is empty/);
    assert.match(mail.text, /conversations\/conversation-456/);
    assert.match(mail.text, /message-123/);
    assert.match(mail.text, /getJobFile&fileId=test\.jobdata/i);
});
