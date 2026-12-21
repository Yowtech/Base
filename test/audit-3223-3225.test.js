import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { promises as fs, readFileSync } from 'fs';
import { Readable } from 'stream';
import { uploadingNecessaryImages } from '../lib/Utils/business.js';

// Upstream WhiskeySockets/Baileys #3223: temp catalog image must be fully
// flushed/closed before upload, and cleaned up on success and failure.
test('uploadingNecessaryImages flushes full payload before upload and removes temp file', async () => {
    const chunks = Array.from({ length: 64 }, (_, i) => Buffer.alloc(64 * 1024, i & 0xff));
    const payload = Buffer.concat(chunks);
    const expectedSha = createHash('sha256').update(payload).digest('base64');
    let capturedPath = '';
    let uploadedBytes = Buffer.alloc(0);
    let capturedSha = '';
    const upload = async (filePath, opts) => {
        capturedPath = filePath;
        capturedSha = opts.fileEncSha256B64;
        uploadedBytes = await fs.readFile(filePath);
        return { directPath: '/v/t62.7161-24/catalog.jpg' };
    };
    const result = await uploadingNecessaryImages([{ stream: Readable.from(chunks) }], upload);
    assert.equal(capturedSha, expectedSha);
    assert.equal(uploadedBytes.equals(payload), true);
    assert.deepEqual(result, [{ url: 'https://mmg.whatsapp.net/v/t62.7161-24/catalog.jpg' }]);
    await assert.rejects(fs.access(capturedPath));
});

test('uploadingNecessaryImages cleans up temp file when upload rejects', async () => {
    let capturedPath = '';
    const upload = async (filePath) => {
        capturedPath = filePath;
        throw new Error('upload failed');
    };
    await assert.rejects(uploadingNecessaryImages([Buffer.from('catalog-image-bytes')], upload), /upload failed/);
    assert.notEqual(capturedPath, '');
    await assert.rejects(fs.access(capturedPath));
});

test('uploadingNecessaryImages skips URLs already hosted on .whatsapp.net', async () => {
    let called = false;
    const upload = async () => { called = true; return { directPath: '' }; };
    const existingUrl = 'https://mmg.whatsapp.net/v/t62.7161-24/already-uploaded.jpg';
    const result = await uploadingNecessaryImages([{ url: existingUrl }], upload);
    assert.equal(called, false);
    assert.deepEqual(result, [{ url: existingUrl }]);
});

// Upstream #3225: biz-cover-photo uploads carry a random media_id, other
// media types do not.
test('getWAUploadToServer adds media_id only for biz-cover-photo', () => {
    const src = readFileSync(new URL('../lib/Utils/messages-media.js', import.meta.url), 'utf8');
    assert.match(src, /mediaType === 'biz-cover-photo' \? `&media_id=\$\{Crypto\.randomInt\(0, 281474976710655\)\}` : ''/);
    assert.match(src, /\$\{serverThumb\}\$\{mediaId\}`/);
});
