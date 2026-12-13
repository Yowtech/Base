import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readViewOnce, unwrapViewOnceMessage } from '../lib/Utils/view-once.js';

const key = { remoteJid: '6281234567890@s.whatsapp.net', id: 'VO1', participant: '6281234567890@s.whatsapp.net' };
const imageVO = (overrides = {}) => ({
    key,
    message: {
        viewOnceMessageV2: {
            message: {
                imageMessage: {
                    url: 'https://mmg.whatsapp.net/v/t62.7118-24/vo.enc',
                    directPath: '/v/t62.7118-24/vo.enc',
                    mediaKey: Buffer.alloc(32, 1),
                    mimetype: 'image/jpeg',
                    caption: 'halo',
                    fileLength: 4,
                    viewOnce: true,
                    ...overrides
                }
            }
        }
    }
});
const fakeDownload = (bytes = Buffer.from('jpeg')) => async () => Readable.from([bytes]);

test('unwrapViewOnceMessage peels V2 and ephemeral envelopes', () => {
    const found = unwrapViewOnceMessage({
        ephemeralMessage: { message: imageVO().message }
    });
    assert.equal(found.viewOnce, true);
    assert.equal(found.type, 'image');
    assert.equal(found.media.caption, 'halo');
});

test('readViewOnce downloads media from a complete quoted message', async () => {
    const seen = [];
    const result = await readViewOnce(null, imageVO(), {
        downloadContentFromMessage: async (media, type) => { seen.push(type); return Readable.from([Buffer.from('jpeg')]); }
    });
    assert.deepEqual(seen, ['image']);
    assert.equal(result.buffer.toString(), 'jpeg');
    assert.equal(result.type, 'image');
    assert.equal(result.caption, 'halo');
    assert.equal(result.viewOnce, true);
});

test('readViewOnce prefers the store copy when the quoted copy is stripped', async () => {
    const stripped = {
        key,
        message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } } } }
    };
    const calls = [];
    const store = {
        loadMessage: async (jid, id) => { calls.push([jid, id]); return imageVO(); }
    };
    const result = await readViewOnce(null, stripped, { store, downloadContentFromMessage: fakeDownload() });
    assert.deepEqual(calls, [[key.remoteJid, key.id]]);
    assert.equal(result.buffer.toString(), 'jpeg');
});

test('readViewOnce asks for a re-upload when url/directPath are missing', async () => {
    const noUrl = imageVO({ url: undefined, directPath: undefined });
    let retries = 0;
    const sock = {
        updateMediaMessage: async (message) => {
            retries += 1;
            message.message.viewOnceMessageV2.message.imageMessage.directPath = '/v/t62.7118-24/fresh.enc';
            return message;
        }
    };
    const result = await readViewOnce(sock, noUrl, { downloadContentFromMessage: fakeDownload() });
    assert.equal(retries, 1);
    assert.equal(result.buffer.toString(), 'jpeg');
});

test('readViewOnce retries once after a 404 download', async () => {
    let downloads = 0;
    let retries = 0;
    const sock = { updateMediaMessage: async (message) => { retries += 1; return message; } };
    const result = await readViewOnce(sock, imageVO(), {
        downloadContentFromMessage: async () => {
            downloads += 1;
            if (downloads === 1) throw Object.assign(new Error('gone'), { status: 404 });
            return Readable.from([Buffer.from('jpeg')]);
        }
    });
    assert.equal(downloads, 2);
    assert.equal(retries, 1);
    assert.equal(result.buffer.toString(), 'jpeg');
});

test('readViewOnce returns text View Once without downloading', async () => {
    const result = await readViewOnce(null, {
        key,
        message: { viewOnceMessage: { message: { conversation: 'rahasia' } } }
    }, { downloadContentFromMessage: async () => { throw new Error('must not download'); } });
    assert.equal(result.type, 'text');
    assert.equal(result.text, 'rahasia');
    assert.equal(result.buffer, undefined);
});

test('readViewOnce keeps ptv type and flag', async () => {
    const result = await readViewOnce(null, {
        key,
        message: {
            viewOnceMessageV2Extension: {
                message: {
                    ptvMessage: {
                        directPath: '/v/t62.7161-24/ptv.enc',
                        mediaKey: Buffer.alloc(32, 2),
                        mimetype: 'video/mp4',
                        viewOnce: true
                    }
                }
            }
        }
    }, { downloadContentFromMessage: fakeDownload(Buffer.from('mp4!')) });
    assert.equal(result.type, 'ptv');
    assert.equal(result.ptv, true);
});

test('readViewOnce rejects non-View-Once, missing mediaKey, and oversize media with reasons', async () => {
    await assert.rejects(
        readViewOnce(null, { key, message: { imageMessage: { mediaKey: Buffer.alloc(32), directPath: '/x' } } }),
        (error) => error.data?.reason === 'not-view-once'
    );
    await assert.rejects(
        readViewOnce(null, imageVO({ mediaKey: undefined })),
        (error) => error.data?.reason === 'missing-media-key'
    );
    await assert.rejects(
        readViewOnce(null, imageVO({ fileLength: 10_000 }), { maxBytes: 100, downloadContentFromMessage: fakeDownload() }),
        (error) => error.data?.reason === 'too-large' && error.output?.statusCode === 413
    );
});

test('readViewOnce is exported from the package entry', async () => {
    const entry = await import('../lib/index.js');
    assert.equal(typeof entry.readViewOnce, 'function');
    assert.equal(typeof entry.unwrapViewOnceMessage, 'function');
});
