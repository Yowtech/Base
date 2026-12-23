import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import NodeCache from '@cacheable/node-cache';
import { extractDeviceJids } from '../lib/Utils/signal.js';
import { getErrorCodeFromStreamError } from '../lib/Utils/generics.js';
import { deviceCacheKey, excludeSendingDevice, isSendingDevice, matchesDeviceRoster } from '../lib/Socket/device-cache.js';
import { ackDedupeKey, attachStatusAckHandler, createSentAckDedupe } from '../lib/Socket/status-ack.js';

// Sending account: phone 11111, LID 22222, linked device slot 5.
const ME_PN = '11111:5@s.whatsapp.net';
const ME_LID = '22222:5@lid';

const roster = (id, slots) => ({
    id,
    devices: { deviceList: slots.map(slot => typeof slot === 'number' ? { id: slot, keyIndex: 1 } : slot) }
});
const slotsOf = devices => devices.map(d => `${d.user}@${d.server}:${d.device}`);

test('extractDeviceJids excludes the sending device from a PN audience, keeps primary and other linked devices', () => {
    const extracted = extractDeviceJids([roster('11111@s.whatsapp.net', [0, 5, 7])], ME_PN, ME_LID, false);
    assert.deepEqual(slotsOf(extracted), ['11111@s.whatsapp.net:0', '11111@s.whatsapp.net:7']);
});

test('extractDeviceJids excludes the sending device from a LID audience (myLid is a full JID)', () => {
    const extracted = extractDeviceJids([roster('22222@lid', [0, 5, 7])], ME_PN, ME_LID, false);
    assert.deepEqual(slotsOf(extracted), ['22222@lid:0', '22222@lid:7']);
});

test('extractDeviceJids does not skip another account sharing digits across PN/LID namespaces', () => {
    // Another account's LID digits equal our phone number, and another
    // account's phone digits equal our LID: slot 5 of each stays.
    const extracted = extractDeviceJids([
        roster('11111@lid', [5]),
        roster('22222@s.whatsapp.net', [5])
    ], ME_PN, ME_LID, false);
    assert.deepEqual(slotsOf(extracted), ['11111@lid:5', '22222@s.whatsapp.net:5']);
});

test('extractDeviceJids treats a sender without a device suffix as the primary device', () => {
    const extracted = extractDeviceJids([roster('11111@s.whatsapp.net', [0, 5])], '11111@s.whatsapp.net', '22222@lid', false);
    assert.deepEqual(slotsOf(extracted), ['11111@s.whatsapp.net:5']);
});

test('extractDeviceJids hosted domain type does not leak onto following devices', () => {
    const extracted = extractDeviceJids([
        roster('33333@s.whatsapp.net', [{ id: 9, keyIndex: 1, isHosted: true }, { id: 10, keyIndex: 1 }]),
        roster('44444@lid', [{ id: 9, keyIndex: 1, isHosted: true }, { id: 10, keyIndex: 1 }])
    ], ME_PN, ME_LID, false);
    assert.deepEqual(slotsOf(extracted), [
        '33333@hosted:9', '33333@s.whatsapp.net:10',
        '44444@hosted.lid:9', '44444@lid:10'
    ]);
});

test('deviceCacheKey separates PN and LID rosters with the same digits and normalizes hosted/c.us', () => {
    assert.equal(deviceCacheKey({ user: '11111', server: 's.whatsapp.net' }), '11111@s.whatsapp.net');
    assert.equal(deviceCacheKey({ user: '11111', server: 'lid' }), '11111@lid');
    assert.equal(deviceCacheKey({ user: '11111', server: 'hosted' }), '11111@s.whatsapp.net');
    assert.equal(deviceCacheKey({ user: '11111', server: 'c.us' }), '11111@s.whatsapp.net');
    assert.equal(deviceCacheKey({ user: '22222', server: 'hosted.lid' }), '22222@lid');
});

test('matchesDeviceRoster rejects cross-namespace and malformed rosters, accepts empty and hosted entries', () => {
    assert.equal(matchesDeviceRoster('11111@s.whatsapp.net', [{ user: '11111', server: 's.whatsapp.net', device: 0 }]), true);
    assert.equal(matchesDeviceRoster('11111@s.whatsapp.net', [{ user: '11111', server: 'hosted', device: 9 }]), true);
    assert.equal(matchesDeviceRoster('11111@s.whatsapp.net', [{ user: '11111', server: 'lid', device: 0 }]), false);
    assert.equal(matchesDeviceRoster('11111@lid', [{ user: '11111', server: 's.whatsapp.net', device: 0 }]), false);
    assert.equal(matchesDeviceRoster('11111@lid', []), true);
    assert.equal(matchesDeviceRoster('11111@lid', undefined), false);
    assert.equal(matchesDeviceRoster('11111@lid', [null]), false);
    assert.equal(matchesDeviceRoster('11111@lid', [{ user: '11111' }]), false);
});

test('excludeSendingDevice drops only the sending device from a cached roster', () => {
    const devices = [
        { user: '11111', server: 's.whatsapp.net', device: 0 },
        { user: '11111', server: 's.whatsapp.net', device: 5 },
        { user: '22222', server: 'lid', device: 5 },
        { user: '11111', server: 'lid', device: 5 },
        { user: '22222', server: 's.whatsapp.net', device: 5 },
        { user: '33333', server: 's.whatsapp.net', device: 5 }
    ];
    assert.deepEqual(slotsOf(excludeSendingDevice(devices, ME_PN, ME_LID)), [
        '11111@s.whatsapp.net:0',
        '11111@lid:5',
        '22222@s.whatsapp.net:5',
        '33333@s.whatsapp.net:5'
    ]);
});

test('isSendingDevice handles explicit-device entries and missing device as primary', () => {
    assert.equal(isSendingDevice({ user: '11111', device: 5, jid: '11111:5@s.whatsapp.net' }, ME_PN, ME_LID), true);
    assert.equal(isSendingDevice({ user: '22222', device: 5, jid: '22222:5@lid' }, ME_PN, ME_LID), true);
    assert.equal(isSendingDevice({ user: '11111', server: 's.whatsapp.net' }, '11111@s.whatsapp.net', '22222@lid'), true);
    assert.equal(isSendingDevice({ user: '11111', server: 's.whatsapp.net' }, ME_PN, ME_LID), false);
    assert.equal(isSendingDevice(null, ME_PN, ME_LID), false);
});

test('stream error ack 500 is transient connectionClosed (428), not badSession', () => {
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: { code: '500' }, content: [{ tag: 'ack', attrs: {} }] }),
        { reason: 'ack', statusCode: 428 }
    );
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: {}, content: [{ tag: 'ack', attrs: {} }] }),
        { reason: 'ack', statusCode: 428 }
    );
});

test('other stream errors keep their status code', () => {
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: {}, content: [{ tag: 'conflict', attrs: {} }] }),
        { reason: 'conflict', statusCode: 440 }
    );
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: { code: '500' }, content: [] }),
        { reason: 'unknown', statusCode: 500 }
    );
    // A non-500 ack stream error is not remapped.
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: { code: '401' }, content: [{ tag: 'ack', attrs: {} }] }),
        { reason: 'ack', statusCode: 401 }
    );
    assert.deepEqual(
        getErrorCodeFromStreamError({ tag: 'stream:error', attrs: { code: '515' }, content: [] }),
        { reason: 'restart required', statusCode: 515 }
    );
});

test('CB:status stanza is acknowledged once; id/from-less stanzas are skipped; detach works', async () => {
    const ws = new EventEmitter();
    const acked = [];
    const detach = attachStatusAckHandler(ws, node => { acked.push(node); }, { debug() { }, error() { } });
    const status = { tag: 'status', attrs: { from: '120363@newsletter', id: 'STATUS1', server_id: '175' } };
    ws.emit('CB:status', status);
    ws.emit('CB:status', { tag: 'status', attrs: { from: '120363@newsletter' } });
    ws.emit('CB:status', { tag: 'status', attrs: { id: 'STATUS2' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(acked, [status]);
    detach();
    ws.emit('CB:status', status);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(acked.length, 1);
});

test('CB:status ack failure is logged without unhandled rejection', async () => {
    const ws = new EventEmitter();
    const errors = [];
    attachStatusAckHandler(ws, () => { throw new Error('send failed'); }, {
        debug() { },
        error(...args) { errors.push(args); }
    });
    ws.emit('CB:status', { tag: 'status', attrs: { from: '120363@newsletter', id: 'STATUS-ERR' } });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(errors.length, 1);
});

const fakeCache = () => {
    const map = new Map();
    return {
        map,
        has: key => map.has(key),
        get: key => map.get(key),
        set: (key, value) => map.set(key, value),
        del: key => map.delete(key)
    };
};
const ackNode = attrs => ({ tag: 'message', attrs: { id: 'ABC', from: '11111@s.whatsapp.net', ...attrs } });

test('ack dedupe suppresses the same ack but not a distinct participant/type/error ack', () => {
    const dedupe = createSentAckDedupe(fakeCache());
    assert.equal(dedupe.claim(ackNode()).duplicate, false);
    assert.equal(dedupe.claim(ackNode()).duplicate, true);
    assert.equal(dedupe.claim(ackNode({ participant: '33333@s.whatsapp.net' })).duplicate, false);
    assert.equal(dedupe.claim(ackNode({ recipient: '33333@s.whatsapp.net' })).duplicate, false);
    assert.equal(dedupe.claim(ackNode({ type: 'text' })).duplicate, false);
    assert.equal(dedupe.claim(ackNode(), 487).duplicate, false);
    assert.equal(dedupe.claim({ tag: 'status', attrs: { id: 'ABC', from: '11111@s.whatsapp.net' } }).duplicate, false);
});

test('ack dedupe release after a failed send allows retry and cannot delete a newer claim', () => {
    const cache = fakeCache();
    const dedupe = createSentAckDedupe(cache);
    const first = dedupe.claim(ackNode());
    first.release();
    assert.equal(dedupe.claim(ackNode()).duplicate, false);
    // Simulate expiry + a newer claim, then the old claim releasing late.
    const key = ackDedupeKey(ackNode());
    const stale = dedupe.claim(ackNode({ id: 'XYZ' }));
    cache.map.set(ackDedupeKey(ackNode({ id: 'XYZ' })), {});
    stale.release();
    assert.equal(cache.has(ackDedupeKey(ackNode({ id: 'XYZ' }))), true);
    assert.equal(cache.has(key), true);
});

test('ack dedupe fails open when the cache is full and never dedupes id/from-less stanzas', () => {
    const cache = new NodeCache({ stdTTL: 60, useClones: false, maxKeys: 1 });
    const dedupe = createSentAckDedupe(cache);
    assert.equal(dedupe.claim(ackNode()).duplicate, false);
    // Cache full: this ack must still be sent, not thrown or suppressed.
    assert.equal(dedupe.claim(ackNode({ id: 'OTHER' })).duplicate, false);
    assert.equal(ackDedupeKey({ tag: 'message', attrs: { from: '11111@s.whatsapp.net' } }), undefined);
    assert.equal(dedupe.claim({ tag: 'message', attrs: { from: '11111@s.whatsapp.net' } }).duplicate, false);
    assert.equal(dedupe.claim({ tag: 'message', attrs: { from: '11111@s.whatsapp.net' } }).duplicate, false);
});

test('socket wiring: device-cache rekey, relay exclusion, status ack and dedupe are connected', () => {
    const send = readFileSync(new URL('../lib/Socket/messages-send.js', import.meta.url), 'utf8');
    assert.match(send, /deviceCacheKey\(decoded\)/);
    assert.match(send, /matchesDeviceRoster\(key, devices\)/);
    assert.match(send, /excludeSendingDevice\(additionalDevices, meId, meLid\)/);
    assert.match(send, /isPnUser\(key\)/);
    assert.doesNotMatch(send, /requestedLidUsers/);
    const recv = readFileSync(new URL('../lib/Socket/messages-recv.js', import.meta.url), 'utf8');
    assert.match(recv, /attachStatusAckHandler\(ws, sendMessageAck, logger, binaryNodeToString, node => !isGroupStatusStanza\(node\)\)/);
    assert.match(recv, /createSentAckDedupe\(new NodeCache\(/);
    assert.match(recv, /deviceCacheKey\(d\)/);
    assert.match(recv, /matchesDeviceRoster\(user, existingCache\)/);
});
