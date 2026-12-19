import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { decodeBinaryNode } from '../lib/WABinary/decode.js';
import { encodeBinaryNode } from '../lib/WABinary/encode.js';
import { TAGS, TOKEN_MAP } from '../lib/WABinary/constants.js';
import { generateRegistrationId } from '../lib/Utils/generics.js';
import { getAggregateVotesInPollMessage } from '../lib/Utils/messages.js';
import { getReportingTokenContent } from '../lib/Utils/reporting-utils.js';

// #3215 TOKEN_MAP null prototype
test('#3215 TOKEN_MAP does not expose Object.prototype properties', () => {
    assert.equal(Object.getPrototypeOf(TOKEN_MAP), null);
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'toLocaleString', '__proto__']) {
        assert.equal(TOKEN_MAP[key], undefined, key);
    }
});

test('#3215 prototype names round-trip as attr value, content, tag and attr key', async () => {
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'toLocaleString', '__proto__']) {
        const decoded = await decodeBinaryNode(encodeBinaryNode({ tag: 'iq', attrs: { id: '1', name: key }, content: key }));
        assert.equal(decoded.tag, 'iq');
        assert.equal(decoded.attrs.name, key);
        assert.deepEqual(decoded.content, Buffer.from(key, 'utf-8'));
    }
    const decoded = await decodeBinaryNode(encodeBinaryNode({
        tag: 'constructor',
        attrs: { toString: 'valueOf', hasOwnProperty: 'ok' }
    }));
    assert.equal(decoded.tag, 'constructor');
    assert.equal(decoded.attrs.toString, 'valueOf');
    assert.equal(decoded.attrs.hasOwnProperty, 'ok');
});

test('#3215 custom plain-object TOKEN_MAP ignores inherited properties', async () => {
    const decoded = await decodeBinaryNode(encodeBinaryNode(
        { tag: 'iq', attrs: { name: 'toString' } },
        { TAGS, TOKEN_MAP: { iq: { index: 1 } } }
    ));
    assert.equal(decoded.attrs.name, 'toString');
});

// #3206 lossless JID encoding
const roundTripAttr = async (value) => {
    const decoded = await decodeBinaryNode(encodeBinaryNode({ tag: 'iq', attrs: { to: value } }));
    return decoded.attrs.to;
};
const encodeAttr = (value) => [...encodeBinaryNode({ tag: 'iq', attrs: { to: value } })];

test('#3206 non-lossless JID-like strings are preserved verbatim', async () => {
    for (const value of [
        'user@', 'a@b@c', 'john_doe@gmail.com', '123_1@s.whatsapp.net', '123_1:5@s.whatsapp.net',
        '123:@s.whatsapp.net', '123:5@g.us', 'a:b@c', 'note: 5 @home', '123:300@s.whatsapp.net',
        '123:256@s.whatsapp.net', '123:4:5@s.whatsapp.net', '123:-1@s.whatsapp.net',
        '123:05@s.whatsapp.net', '123: 5@s.whatsapp.net', '123:1e1@s.whatsapp.net'
    ]) {
        assert.equal(await roundTripAttr(value), value, value);
    }
});

test('#3206 valid JIDs round-trip and keep JID_PAIR / AD_JID wire format', async () => {
    for (const value of [
        '123@s.whatsapp.net', '123:5@s.whatsapp.net', '123:5@lid', '123:5@hosted',
        '123:5@hosted.lid', '123:255@s.whatsapp.net', '12345@g.us', 'status@broadcast', '@s.whatsapp.net'
    ]) {
        assert.equal(await roundTripAttr(value), value, value);
    }
    for (const jid of ['123@s.whatsapp.net', '12345@g.us', 'status@broadcast', '@s.whatsapp.net']) {
        const bytes = encodeAttr(jid);
        assert.ok(bytes.includes(TAGS.JID_PAIR), jid);
        assert.ok(!bytes.includes(TAGS.AD_JID), jid);
    }
    for (const [jid, domain, device] of [
        ['123:5@s.whatsapp.net', 0, 5], ['123:5@lid', 1, 5], ['123:5@hosted', 128, 5],
        ['123:5@hosted.lid', 129, 5], ['123:0@s.whatsapp.net', 0, 0]
    ]) {
        const bytes = encodeAttr(jid);
        const idx = bytes.indexOf(TAGS.AD_JID);
        assert.ok(idx > -1, jid);
        assert.equal(bytes[idx + 1], domain, jid);
        assert.equal(bytes[idx + 2], device, jid);
    }
    // existing behaviour: :0 is AD_JID on the wire, decoder omits it
    assert.equal(await roundTripAttr('123:0@s.whatsapp.net'), '123@s.whatsapp.net');
    for (const jid of ['user@', 'a@b@c', 'john_doe@gmail.com', '123:5@g.us', '123:300@s.whatsapp.net']) {
        const bytes = encodeAttr(jid);
        assert.ok(!bytes.includes(TAGS.JID_PAIR), jid);
        assert.ok(!bytes.includes(TAGS.AD_JID), jid);
    }
});

// #3204 registrationId 14-bit
test('#3204 generateRegistrationId uses the full 14-bit range', () => {
    const ids = Array.from({ length: 2000 }, () => generateRegistrationId());
    for (const id of ids) {
        assert.ok(Number.isInteger(id) && id >= 0 && id <= 16383, String(id));
    }
    assert.ok(Math.max(...ids) > 255);
    assert.ok(ids.filter(id => id > 255).length > 2000 * 0.9);
    assert.ok(ids.some(id => (id & 0x2000) !== 0));
});

// #3207 poll hash base64 only (local { message, pollUpdates } shape unchanged)
test('#3207 poll votes match by base64 hash, incl. Uint8Array selectedOptions', () => {
    const pizzaHash = new Uint8Array(createHash('sha256').update('Pizza').digest());
    const votes = getAggregateVotesInPollMessage({
        message: { pollCreationMessage: { options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] } },
        pollUpdates: [{
            pollUpdateMessageKey: { remoteJid: '120363@g.us', id: 'VOTE', participant: '111@s.whatsapp.net' },
            vote: { selectedOptions: [pizzaHash] }
        }]
    });
    assert.deepEqual(votes, [
        { name: 'Pizza', voters: ['111@s.whatsapp.net'] },
        { name: 'Sushi', voters: [] }
    ]);
});

test('#3207 distinct non-UTF8 option hashes do not collide', () => {
    // 0xff and 0xfe both decode to U+FFFD as UTF-8, so utf8 keys would merge them
    const votes = getAggregateVotesInPollMessage({
        message: { pollCreationMessage: { options: [{ optionName: 'Pizza' }] } },
        pollUpdates: [
            { pollUpdateMessageKey: { remoteJid: '1@g.us', participant: '111@s.whatsapp.net' }, vote: { selectedOptions: [Buffer.from([0xff])] } },
            { pollUpdateMessageKey: { remoteJid: '1@g.us', participant: '222@s.whatsapp.net' }, vote: { selectedOptions: [Buffer.from([0xfe])] } }
        ]
    });
    assert.equal(votes.filter(v => v.name === 'Unknown').length, 2);
});

// #3208 reporting recursion / varint / export
const varint = (value) => {
    let v = BigInt(value);
    const parts = [];
    while (v > 0x7fn) {
        parts.push(Number(v & 0x7fn) | 0x80);
        v >>= 7n;
    }
    parts.push(Number(v));
    return Buffer.from(parts);
};
const tagOf = (field, wire) => varint((BigInt(field) << 3n) | BigInt(wire));
const lenField = (field, payload) => Buffer.concat([tagOf(field, 2), varint(payload.length), payload]);
const varintField = (field, value) => Buffer.concat([tagOf(field, 0), varint(value)]);
const conversation = (text) => lenField(1, Buffer.from(text));

test('#3208 getReportingTokenContent is exported and keeps wrapped (m:true) inner content', () => {
    assert.equal(typeof getReportingTokenContent, 'function');
    const wrappers = [
        inner => lenField(37, lenField(1, inner)), // viewOnceMessage
        inner => lenField(53, lenField(1, inner)), // documentWithCaptionMessage
        inner => lenField(55, lenField(1, inner)), // viewOnceMessageV2
        inner => lenField(58, lenField(1, inner)), // editedMessage
        inner => lenField(12, lenField(14, inner)) // protocolMessage.editedMessage
    ];
    for (const wrap of wrappers) {
        const a = getReportingTokenContent(wrap(conversation('one')));
        const b = getReportingTokenContent(wrap(conversation('two')));
        assert.ok(a && b);
        assert.notDeepEqual(a, b);
        assert.ok(a.includes(Buffer.from('one')));
    }
    const image = (caption) => lenField(3, lenField(3, Buffer.from(caption)));
    const a = getReportingTokenContent(lenField(37, lenField(1, image('a'))));
    const b = getReportingTokenContent(lenField(37, lenField(1, image('b'))));
    assert.ok(a);
    assert.notDeepEqual(a, b);
});

test('#3208 recursion limit: 50 wrappers ok, 51+ returns null without throwing', () => {
    const nest = (count) => {
        let msg = conversation('deep');
        for (let i = 0; i < count; i++) {
            msg = lenField(37, lenField(1, msg));
        }
        return msg;
    };
    assert.ok(getReportingTokenContent(nest(10)));
    assert.ok(getReportingTokenContent(nest(50))); // depth 100
    assert.equal(getReportingTokenContent(nest(51)), null); // depth 102
    assert.doesNotThrow(() => getReportingTokenContent(nest(150)));
    assert.equal(getReportingTokenContent(nest(150)), null);
});

test('#3208 64-bit varints preserved / skipped correctly', () => {
    const ts = varintField(15, 1700000000000);
    assert.equal(varint(1700000000000).length, 6);
    assert.deepEqual(getReportingTokenContent(lenField(12, ts)), lenField(12, ts));

    const negative = varintField(1, 0xffffffffffffffffn);
    assert.equal(negative.length, 11);
    assert.deepEqual(getReportingTokenContent(lenField(12, negative)), lenField(12, negative));

    const unknown = varintField(999, 0xffffffffffffffffn);
    assert.deepEqual(getReportingTokenContent(Buffer.concat([unknown, conversation('x')])), conversation('x'));

    const padded = Buffer.concat([tagOf(1, 2), Buffer.from([0x82, 0x80, 0x80, 0x80, 0x00]), Buffer.from('ok')]);
    assert.deepEqual(getReportingTokenContent(padded), padded);

    const maxVarint = Buffer.concat([Buffer.alloc(9, 0xff), Buffer.from([0x01])]);
    assert.deepEqual(
        getReportingTokenContent(Buffer.concat([tagOf(999, 0), maxVarint, conversation('x')])),
        conversation('x')
    );
    const known = Buffer.concat([tagOf(1, 0), maxVarint]);
    assert.deepEqual(getReportingTokenContent(known), known);

    const maxTag = varint(0xfffffff8n);
    assert.equal(maxTag.length, 5);
    assert.deepEqual(
        getReportingTokenContent(Buffer.concat([maxTag, varint(5), conversation('x')])),
        conversation('x')
    );
});

test('#3208 malformed input returns null', () => {
    const badLength = Buffer.concat([tagOf(1, 2), Buffer.from([0x80, 0x80, 0x80, 0x80, 0x08]), Buffer.from('abc')]);
    assert.equal(getReportingTokenContent(badLength), null);
    assert.equal(getReportingTokenContent(Buffer.concat([tagOf(1, 2), varint(10), Buffer.from('abc')])), null);
    assert.equal(getReportingTokenContent(Buffer.concat([tagOf(999, 0), Buffer.alloc(10, 0x80), Buffer.from([0x00])])), null);
    assert.equal(getReportingTokenContent(Buffer.concat([tagOf(999, 0), Buffer.alloc(9, 0xff), Buffer.from([0x02])])), null);
    assert.equal(getReportingTokenContent(Buffer.from([0x08, 0x80])), null);
    assert.equal(getReportingTokenContent(Buffer.concat([tagOf(0, 0), Buffer.from([0x01])])), null);
    assert.equal(getReportingTokenContent(Buffer.concat([varint(0x100000000n), Buffer.from([0x01])])), null);
});
