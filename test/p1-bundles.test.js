import assert from 'node:assert/strict';
import test from 'node:test';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';
import { getPairingCodePlatform } from '../lib/Utils/companion-reg-client-utils.js';
import { MessageRetryManager } from '../lib/Utils/message-retry-manager.js';
import { parseAndInjectE2ESessions } from '../lib/Utils/signal.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('pairing code platform is normalized to a known OS/browser', () => {
    assert.deepEqual(getPairingCodePlatform(['Yowtech', 'Chrome', '2.0.0']), { id: '1', display: 'Chrome (Mac OS)' });
    assert.deepEqual(getPairingCodePlatform(['Ubuntu', 'My App']), { id: '1', display: 'Chrome (Ubuntu)' });
    assert.deepEqual(getPairingCodePlatform(['Ubuntu', 'constructor']), { id: '1', display: 'Chrome (Ubuntu)' });
    assert.deepEqual(getPairingCodePlatform(['Windows', 'Firefox']), { id: '3', display: 'Firefox (Windows)' });
    assert.deepEqual(getPairingCodePlatform(['Mac OS', 'Desktop']), { id: '7', display: 'Desktop (Mac OS)' });
    assert.deepEqual(getPairingCodePlatform(['Chrome', 'Android', '']), { id: '9', display: 'Android (Chrome)' });
});

test('hosted and reversed LID/PN mappings are stored the right way round', async () => {
    const data = {};
    const keys = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => data[id]).map(id => [id, data[id]]));
        },
        async set(values) {
            Object.assign(data, values['lid-mapping']);
        },
        async transaction(fn) {
            await fn();
        }
    };
    const store = new LIDMappingStore(keys, logger, async () => null);
    await store.storeLIDPNMappings([{ lid: '900:99@hosted.lid', pn: '111@s.whatsapp.net' }]);
    assert.equal(data['111'], '900');
    assert.equal(data['900_reverse'], '111');
    // Reversed pair must not be stored swapped.
    await store.storeLIDPNMappings([{ lid: '222@s.whatsapp.net', pn: '901@lid' }]);
    assert.equal(data['222'], '901');
    assert.equal(data['901_reverse'], '222');
    // Hosted pair.
    await store.storeLIDPNMappings([{ lid: '902@hosted.lid', pn: '333@hosted' }]);
    assert.equal(data['333'], '902');
    // Invalid pairs are rejected.
    await store.storeLIDPNMappings([{ lid: '903@lid', pn: '904@lid' }]);
    assert.equal(data['904'], undefined);
    // Hosted LID reverse lookup resolves from the stored mapping.
    const resolved = await store.getPNsForLIDs(['900@hosted.lid']);
    assert.equal(resolved?.[0]?.pn, '111:0@hosted');
});

test('group retry payload survives a successful resend, 1:1 payload is cleaned', () => {
    const manager = new MessageRetryManager(logger, 5);
    manager.addRecentMessage('120363@g.us', 'G1', { conversation: 'hi' });
    manager.markRetrySuccess({ remoteJid: '120363@g.us', id: 'G1', participant: '111:2@s.whatsapp.net' }, '120363@g.us');
    assert.ok(manager.getRecentMessage('120363@g.us', 'G1'), 'group payload kept for other devices');

    manager.addRecentMessage('111@s.whatsapp.net', 'P1', { conversation: 'hi' });
    manager.markRetrySuccess({ remoteJid: '111@s.whatsapp.net', id: 'P1', participant: '111:2@s.whatsapp.net' }, '111@s.whatsapp.net');
    assert.equal(manager.getRecentMessage('111@s.whatsapp.net', 'P1'), undefined, '1:1 payload removed');
});

test('restoreRetryCount only raises the counter', () => {
    const manager = new MessageRetryManager(logger, 3);
    const key = { remoteJid: '111@s.whatsapp.net', id: 'M1', participant: '111@s.whatsapp.net' };
    assert.equal(manager.restoreRetryCount(key, 2), 2);
    assert.equal(manager.incrementRetryCount(key), 3);
    assert.equal(manager.hasExceededMaxRetries(key), true);
    assert.equal(manager.restoreRetryCount(key, 1), 3, 'never lowered');
});

test('one refused pre-key user does not block injecting the rest', async () => {
    const injected = [];
    const repository = {
        async injectE2ESession({ jid }) {
            injected.push(jid);
        }
    };
    const userNode = (jid, withError) => ({
        tag: 'user',
        attrs: { jid },
        content: [
            ...(withError ? [{ tag: 'error', attrs: { code: '401', text: 'refused' }, content: undefined }] : []),
            { tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) },
            { tag: 'identity', attrs: {}, content: Buffer.alloc(32, 1) },
            {
                tag: 'skey',
                attrs: {},
                content: [
                    { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
                    { tag: 'value', attrs: {}, content: Buffer.alloc(32, 2) },
                    { tag: 'signature', attrs: {}, content: Buffer.alloc(64, 3) }
                ]
            }
        ]
    });
    const node = {
        tag: 'iq',
        attrs: {},
        content: [{
            tag: 'list',
            attrs: {},
            content: [userNode('111:1@s.whatsapp.net', true), userNode('111:2@s.whatsapp.net', false)]
        }]
    };
    await assert.rejects(parseAndInjectE2ESessions(node, repository));
    assert.deepEqual(injected, ['111:2@s.whatsapp.net']);
});
