import test from 'node:test';
import assert from 'node:assert/strict';
import { aesDecryptGCM, aesEncryptGCM } from '../lib/Utils/crypto.js';
import { unpadRandomMax16, writeRandomPadMax16 } from '../lib/Utils/generics.js';
import { decodeMexArgo, isBinaryArgoPayload } from '../lib/Socket/mex-argo.js';
import { executeWMexQuery } from '../lib/Socket/mex.js';

// Upstream WhiskeySockets/Baileys #3234
test('aesDecryptGCM round-trips and rejects truncated tag', () => {
    const key = Buffer.alloc(32, 0x11), iv = Buffer.alloc(12, 0x22), aad = Buffer.from('aad');
    const sealed = aesEncryptGCM(Buffer.from('hello whatsapp'), key, iv, aad);
    assert.equal(aesDecryptGCM(sealed, key, iv, aad).toString(), 'hello whatsapp');
    assert.throws(() => aesDecryptGCM(sealed.subarray(0, 8), key, iv, aad), /at least 16 bytes/);
    assert.throws(() => aesDecryptGCM(sealed.subarray(0, sealed.length - 1), key, iv, aad));
});

// Upstream #3239
test('unpadRandomMax16 validates PKCS#7 padding', () => {
    assert.deepEqual(unpadRandomMax16(writeRandomPadMax16(Buffer.from('hello'))), new Uint8Array(Buffer.from('hello')));
    assert.throws(() => unpadRandomMax16(new Uint8Array([1, 2, 0])), /pad is 0/);
    assert.throws(() => unpadRandomMax16(new Uint8Array([1, 2, 3])), /invalid padding byte/);
    assert.throws(() => unpadRandomMax16(new Uint8Array([])), /empty/);
});

// Upstream #3161 fixtures
const METADATA_ARGO_HEX = '0440313230333633303030303030303030303030406e6577736c65747465723233310c414354495645a6013137303030303030303054657374204368616e6e656c313730303030303030302f762f707265766965772e6a70674368616e6e656c206465736372697074696f6e3137303030303030303041624364456634320e5052455649455714554e564552494649454406414c4c064f464614535542534352494245524000003a000c0014000218140100020e1c000226140c0304140000060006140003';
const ERROR_ARGO_HEX = '041a6261646572726f725f636f646504a606160102060300000402140c03';

test('Argo decoder: metadata fixture + error fixture + detection', () => {
    const meta = Buffer.from(METADATA_ARGO_HEX, 'hex');
    assert.equal(isBinaryArgoPayload(meta), true);
    assert.equal(isBinaryArgoPayload(Buffer.from('{"data":{}}')), false);
    const decoded = decodeMexArgo(meta, '6563316087068696');
    assert.equal(decoded.hasEnvelope, true);
    assert.ok(JSON.stringify(decoded.data).includes('Test Channel'));
    const err = decodeMexArgo(Buffer.from(ERROR_ARGO_HEX, 'hex'), '6563316087068696');
    assert.ok(err.errors.length > 0);
});

test('executeWMexQuery decodes Argo reply and keeps JSON path', async () => {
    const argoNode = { tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: { format: 'argo' }, content: Buffer.from(METADATA_ARGO_HEX, 'hex') }] };
    const out = await executeWMexQuery({}, '6563316087068696', 'xwa2_newsletter', async () => argoNode, () => '1');
    assert.ok(JSON.stringify(out).includes('Test Channel'));
    const jsonNode = { tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { x: 1 } })) }] };
    assert.deepEqual(await executeWMexQuery({}, '1', 'x', async () => jsonNode, () => '1'), 1);
});
