import test from 'node:test';
import assert from 'node:assert/strict';
import { createCallStanzaLogger, redactCallStanza, formatCallStanza, isCallRelatedNotification } from '../lib/Utils/call-stanza-logger.js';

const offerNode = () => ({
    tag: 'call',
    attrs: { from: '62812@s.whatsapp.net', id: 'ABC', t: '1797315832' },
    content: [{
        tag: 'offer',
        attrs: { 'call-id': 'CALL1', 'call-creator': '62812@s.whatsapp.net', type: 'group', 'group-jid': '120363@g.us' },
        content: [
            { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
            { tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: Buffer.from([1, 2, 3, 4, 5]) },
            { tag: 'relay', attrs: { token: 'supersecrettokenvalue' } }
        ]
    }]
});

test('disabled by default: captures nothing', () => {
    const log = createCallStanzaLogger();
    assert.equal(log.log('in', offerNode()), undefined);
    assert.equal(log.entries().length, 0);
});

test('captures inbound group offer, redacts binary + token attrs', () => {
    const seen = [];
    const log = createCallStanzaLogger({ enabled: true, sink: e => seen.push(e) });
    const entry = log.log('in', offerNode());
    assert.equal(entry.status, 'offer');
    assert.equal(entry.callId, 'CALL1');
    assert.equal(entry.groupJid, '120363@g.us');
    assert.equal(seen.length, 1);
    assert.ok(!entry.xml.includes('supersecrettokenvalue'), 'token attr redacted');
    assert.ok(!entry.xml.includes('0102030405'), 'binary not logged raw');
    assert.match(entry.xml, /<binary 5 bytes sha256:[0-9a-f]{12}\/>/);
    assert.match(entry.xml, /<offer call-id='CALL1'/);
});

test('outbound link_create captured; non-call nodes ignored', () => {
    const log = createCallStanzaLogger(true);
    log.log('out', { tag: 'call', attrs: { id: '1', to: '@call' }, content: [{ tag: 'link_create', attrs: { media: 'audio' } }] });
    log.log('out', { tag: 'message', attrs: { to: '62812@s.whatsapp.net' }, content: [] });
    log.log('in', { tag: 'receipt', attrs: {} });
    assert.equal(log.entries().length, 1);
    assert.equal(log.entries()[0].status, 'link_create');
});

test('call-related notifications captured, others not', () => {
    const log = createCallStanzaLogger(true);
    log.log('in', { tag: 'notification', attrs: { type: 'call', from: '120363@g.us' }, content: [{ tag: 'offer_notice', attrs: {} }] });
    log.log('in', { tag: 'notification', attrs: { type: 'w:gp2', from: '120363@g.us' }, content: [{ tag: 'subject', attrs: {} }] });
    assert.equal(log.entries().length, 1);
    assert.equal(isCallRelatedNotification({ tag: 'notification', attrs: { type: 'x' }, content: [{ tag: 'voice_chat', attrs: {} }] }), true);
});

test('ring buffer bounded + throwing sink never propagates', () => {
    const log = createCallStanzaLogger({ enabled: true, maxEntries: 2, sink: () => { throw new Error('boom'); } });
    for (let i = 0; i < 5; i++)
        log.log('in', offerNode());
    const s = log.stats();
    assert.equal(s.buffered, 2);
    assert.equal(s.dropped, 3);
    assert.equal(s.sinkErrors, 5);
    log.clear();
    assert.equal(log.entries().length, 0);
});

test('configure toggles at runtime; redact/format standalone', () => {
    const log = createCallStanzaLogger();
    log.configure(true);
    assert.equal(log.enabled, true);
    log.log('in', offerNode());
    log.configure(false);
    log.log('in', offerNode());
    assert.equal(log.entries().length, 1);
    const xml = formatCallStanza(redactCallStanza(offerNode(), { includeBinary: true }));
    assert.match(xml, /hex:0102030405/);
});
