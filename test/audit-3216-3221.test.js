import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BufferJSON } from '../lib/Utils/generics.js';

// Upstream WhiskeySockets/Baileys #3216: digit-prefixed keys are not bytes.
test('BufferJSON.reviver keeps JID-keyed maps as plain objects', () => {
    const jidMap = { '573001234567@s.whatsapp.net': 1, '120363012345678901@g.us': 42 };
    const revived = JSON.parse(JSON.stringify(jidMap), BufferJSON.reviver);
    assert.equal(Buffer.isBuffer(revived), false);
    assert.deepEqual(revived, jidMap);
});

test('BufferJSON.reviver keeps non-contiguous or non-byte objects plain', () => {
    for (const obj of [{ '1': 10, '2': 20 }, { '0': 1, '2': 3 }, { '0': 256 }, { '0': -1 }, { '0': 1.5 }]) {
        const revived = JSON.parse(JSON.stringify(obj), BufferJSON.reviver);
        assert.equal(Buffer.isBuffer(revived), false);
        assert.deepEqual(revived, obj);
    }
});

test('BufferJSON.reviver still revives legacy contiguous byte objects', () => {
    const revived = JSON.parse('{"0":72,"1":105}', BufferJSON.reviver);
    assert.equal(Buffer.isBuffer(revived), true);
    assert.equal(revived.toString(), 'Hi');
});

// Upstream #3221: LID echo without a PN side never reaches the mapping
// store and is treated as a known LID (no forced identity refresh).
test('getUSyncDevices filters LID-echo pairs before storing mappings', () => {
    const src = readFileSync(new URL('../lib/Socket/messages-send.js', import.meta.url), 'utf8');
    assert.match(src, /echoLids\.push\(item\.lid\)/);
    assert.match(src, /storeLIDPNMappings\(lidPnPairs\)/);
    assert.match(src, /knownLids = \[\.\.\.pairLids\.filter[^\]]*\.\.\.echoLids\]/);
    assert.doesNotMatch(src, /storeLIDPNMappings\(lidResults\.map/);
});
