import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeDecompressedBinaryNode } from '../lib/WABinary/decode.js';
import * as constants from '../lib/WABinary/constants.js';

const nodeWithBinary32 = (lengthBytes, payload = []) =>
    Buffer.from([248, 2, 252, 1, 120, 254, ...lengthBytes, ...payload]);

test('oversized BINARY_32 length throws end of stream without rewinding', () => {
    for (const bytes of [[255,255,255,255],[128,0,0,0],[127,255,255,255]]) {
        const indexRef = { index: 0 };
        assert.throws(
            () => decodeDecompressedBinaryNode(nodeWithBinary32(bytes), constants, indexRef),
            /end of stream/
        );
        assert.ok(indexRef.index >= 10);
    }
});

test('valid BINARY_32 content still decodes', () => {
    const node = decodeDecompressedBinaryNode(nodeWithBinary32([0,0,0,3],[1,2,3]), constants);
    assert.equal(node.tag, 'x');
    assert.deepEqual([...node.content], [1,2,3]);
});

test('peer sends use raw message and remote LID sends guard empty destination', () => {
    const source = readFileSync(new URL('../lib/Socket/messages-send.js', import.meta.url), 'utf8');
    assert.match(source, /category'\] === 'peer' \? message : meMsg/);
    assert.match(source, /LID recipient has no encrypted destination device/);
    assert.match(source, /statusCode: 422/);
});
