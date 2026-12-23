import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareWAMessageMedia } from '../lib/Utils/messages.js'
import { createMediaCache } from '../lib/Utils/yowtech-features.js'

// Upstream WhiskeySockets/Baileys #3307: a media-cache hit must not inherit
// per-message fields (caption, mentions, viewOnce, ptt, gifPlayback) from
// the message that uploaded the file first.
const makeUpload = () => {
    let uploads = 0
    return {
        count: () => uploads,
        upload: async () => {
            uploads += 1
            return { mediaUrl: 'https://example.invalid/media', directPath: `/media/${uploads}` }
        }
    }
}

test('cache hit does not leak caption/contextInfo/viewOnce to the next image', async () => {
    const { upload, count } = makeUpload()
    const mediaCache = createMediaCache()
    const image = Buffer.from('fake-jpeg-3307')
    const base = { image, jpegThumbnail: Buffer.from([1]), width: 1, height: 1, mimetype: 'image/jpeg' }
    const first = await prepareWAMessageMedia(
        { ...base, caption: 'for Alice', viewOnce: true, contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'], isForwarded: true } },
        { upload, mediaCache, tenantId: 't1' }
    )
    assert.equal(first.imageMessage.caption, 'for Alice')
    const second = await prepareWAMessageMedia(base, { upload, mediaCache, tenantId: 't1' })
    assert.equal(count(), 1)
    assert.equal(second.imageMessage.directPath, first.imageMessage.directPath)
    assert.ok(!second.imageMessage.caption)
    assert.ok(!second.imageMessage.viewOnce)
    assert.ok(!second.imageMessage.contextInfo?.mentionedJid?.length)
    assert.ok(!second.imageMessage.contextInfo?.isForwarded)
    // the new message's own caption still applies
    const third = await prepareWAMessageMedia({ ...base, caption: 'for Bob' }, { upload, mediaCache, tenantId: 't1' })
    assert.equal(third.imageMessage.caption, 'for Bob')
})

test('cache hit does not turn plain audio into a voice note', async () => {
    const { upload, count } = makeUpload()
    const mediaCache = createMediaCache()
    const audio = Buffer.from('fake-ogg-3307')
    const base = { audio, mimetype: 'audio/ogg; codecs=opus', seconds: 1 }
    const first = await prepareWAMessageMedia({ ...base, ptt: true, waveform: new Uint8Array(64) }, { upload, mediaCache, tenantId: 't1' })
    assert.equal(first.audioMessage.ptt, true)
    const second = await prepareWAMessageMedia(base, { upload, mediaCache, tenantId: 't1' })
    assert.equal(count(), 1)
    assert.ok(!second.audioMessage.ptt)
})

test('cache hit keeps video/ptv shape per message and drops gifPlayback', async () => {
    const { upload, count } = makeUpload()
    const mediaCache = createMediaCache()
    const video = Buffer.from('fake-mp4-3307')
    const base = { video, jpegThumbnail: Buffer.from([1]), seconds: 1, width: 1, height: 1, mimetype: 'video/mp4' }
    const first = await prepareWAMessageMedia({ ...base, ptv: true, gifPlayback: true }, { upload, mediaCache, tenantId: 't1' })
    assert.ok(first.ptvMessage?.directPath)
    assert.ok(!first.videoMessage)
    const second = await prepareWAMessageMedia(base, { upload, mediaCache, tenantId: 't1' })
    assert.equal(count(), 1)
    assert.ok(second.videoMessage?.directPath)
    assert.ok(!second.ptvMessage)
    assert.ok(!second.videoMessage.gifPlayback)
    const third = await prepareWAMessageMedia({ ...base, ptv: true }, { upload, mediaCache, tenantId: 't1' })
    assert.ok(third.ptvMessage?.directPath)
    assert.ok(!third.videoMessage)
})
