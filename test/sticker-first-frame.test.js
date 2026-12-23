import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { prepareWAMessageMedia } from '../lib/Utils/messages.js'
import { getMediaKeys } from '../lib/Utils/messages-media.js'
import { createFirstFrameSidecar } from '../lib/Utils/media-sidecar.js'

const chunk = (type, payload) => {
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32LE(payload.length, 4)
    return Buffer.concat([head, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

// Animated WebP: VP8X (anim flag) + ANIM + ANMF + ANMF + EXIF
const animatedWebp = () => {
    const vp8x = Buffer.alloc(10)
    vp8x[0] = 0x02
    vp8x.writeUIntLE(511, 4, 3)
    vp8x.writeUIntLE(511, 7, 3)
    const anmf = (fill, size) => {
        const payload = Buffer.alloc(size, fill)
        payload.writeUIntLE(100, 12, 3) // duration ms
        return chunk('ANMF', payload)
    }
    const body = Buffer.concat([
        Buffer.from('WEBP', 'ascii'),
        chunk('VP8X', vp8x),
        chunk('ANIM', Buffer.alloc(6)),
        anmf(0xaa, 40),
        anmf(0xbb, 33),
        chunk('EXIF', Buffer.from('{"sticker-pack-id":"test"}'))
    ])
    const riff = Buffer.alloc(8)
    riff.write('RIFF', 0, 'ascii')
    riff.writeUInt32LE(body.length, 4)
    return Buffer.concat([riff, body])
}

const staticWebp = () => {
    const vp8x = Buffer.alloc(10)
    vp8x.writeUIntLE(511, 4, 3)
    vp8x.writeUIntLE(511, 7, 3)
    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk('VP8X', vp8x), chunk('VP8L', Buffer.alloc(20, 1))])
    const riff = Buffer.alloc(8)
    riff.write('RIFF', 0, 'ascii')
    riff.writeUInt32LE(body.length, 4)
    return Buffer.concat([riff, body])
}

// 12 RIFF/WEBP + 18 VP8X + 14 ANIM + (8 + 40) first ANMF = 92
const FIRST_FRAME_LENGTH = 92

test('animated sticker carries firstFrameLength + firstFrameSidecar', async () => {
    let encBytes
    const upload = async (filePath) => {
        encBytes = await readFile(filePath)
        return { mediaUrl: 'https://example.invalid/media', directPath: '/media' }
    }
    const { stickerMessage } = await prepareWAMessageMedia(
        { sticker: animatedWebp(), width: 512, height: 512, firstFrameLength: 1, firstFrameSidecar: Buffer.alloc(10, 9) },
        { upload }
    )
    assert.equal(stickerMessage.isAnimated, true)
    assert.equal(stickerMessage.firstFrameLength, FIRST_FRAME_LENGTH)
    assert.equal(stickerMessage.firstFrameSidecar.length, 10)
    assert.ok(stickerMessage.stickerSentTs > 0)
    // Independently verify: HMAC(macKey, iv || ciphertext[0..ceil(92/16)*16))
    const { iv, macKey } = await getMediaKeys(stickerMessage.mediaKey, 'sticker')
    const expected = createHmac('sha256', macKey)
        .update(iv)
        .update(encBytes.subarray(0, Math.ceil(FIRST_FRAME_LENGTH / 16) * 16))
        .digest()
        .subarray(0, 10)
    assert.deepEqual(Buffer.from(stickerMessage.firstFrameSidecar), expected)
})

test('static sticker carries no first-frame sidecar', async () => {
    const upload = async () => ({ mediaUrl: 'https://example.invalid/media', directPath: '/media' })
    const { stickerMessage } = await prepareWAMessageMedia({ sticker: staticWebp() }, { upload })
    assert.equal(stickerMessage.isAnimated, false)
    assert.ok(!stickerMessage.firstFrameLength)
    assert.ok(!stickerMessage.firstFrameSidecar)
})

test('sidecar tracker survives 1-byte chunk feeding', () => {
    const plain = animatedWebp()
    const macKey = Buffer.alloc(32, 3)
    const iv = Buffer.alloc(16, 4)
    const cipher = Buffer.alloc(plain.length + 16, 7)
    const tracker = createFirstFrameSidecar(macKey, iv)
    for (const byte of plain) tracker.feedPlaintext(Buffer.from([byte]))
    for (const byte of cipher) tracker.feedCipher(Buffer.from([byte]))
    const result = tracker.finalize(plain.length)
    assert.equal(result.firstFrameLength, FIRST_FRAME_LENGTH)
    const expected = createHmac('sha256', macKey)
        .update(iv)
        .update(cipher.subarray(0, Math.ceil(FIRST_FRAME_LENGTH / 16) * 16))
        .digest()
        .subarray(0, 10)
    assert.deepEqual(result.firstFrameSidecar, expected)
})

test('malformed animated WebP yields no sidecar instead of a wrong one', () => {
    const plain = animatedWebp().subarray(0, 60) // truncated mid-ANMF
    const tracker = createFirstFrameSidecar(Buffer.alloc(32), Buffer.alloc(16))
    tracker.feedPlaintext(plain)
    tracker.feedCipher(Buffer.alloc(128, 1))
    assert.equal(tracker.finalize(plain.length), undefined)
})
