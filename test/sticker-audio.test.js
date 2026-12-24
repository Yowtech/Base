import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { proto } from '../WAProto/index.js'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import { prepareWAMessageMedia } from '../lib/Utils/messages.js'
import {
    STICKER_ANNOTATION_ASSOCIATION_TYPE,
    buildStickerAudioChildMessage
} from '../lib/Utils/sticker-audio.js'

const CHAT = '6281234567890@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

// Deterministic PRNG so the >500KB fixture size is stable across runs.
const mulberry32 = seed => () => {
    seed |= 0
    seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const loadSharp = async () => {
    try {
        return (await import('sharp')).default
    } catch {
        return null
    }
}

// 16 frames of 8x8 block noise at 512x512: animated WebP well over 500KB.
const makeOversizedAnimatedWebp = async sharp => {
    const W = 512
    const N = 16
    const B = 8
    const rand = mulberry32(0xC0FFEE)
    const frames = []
    for (let f = 0; f < N; f += 1) {
        const raw = Buffer.alloc(W * W * 4)
        for (let by = 0; by < W / B; by += 1) {
            for (let bx = 0; bx < W / B; bx += 1) {
                const r = Math.floor(rand() * 256)
                const g = Math.floor(rand() * 256)
                const b = Math.floor(rand() * 256)
                for (let y = 0; y < B; y += 1) {
                    for (let x = 0; x < B; x += 1) {
                        const o = ((by * B + y) * W + bx * B + x) * 4
                        raw[o] = r
                        raw[o + 1] = g
                        raw[o + 2] = b
                        raw[o + 3] = 255
                    }
                }
            }
        }
        frames.push(raw)
    }
    return sharp(Buffer.concat(frames), {
        raw: { width: W, height: W * N, channels: 4, pageHeight: W }
    }).webp({ quality: 92, loop: 0, delay: Array(N).fill(90), effort: 2 }).toBuffer()
}

const fakeSock = () => {
    const uploads = []
    const relays = []
    const sock = {
        ev: new EventEmitter(),
        user: { id: '628999888777:3@s.whatsapp.net' },
        async sendMessage() { return { key: { id: 'sent1' } } },
        async waUploadToServer(filePath, options) {
            const bytes = await readFile(filePath)
            uploads.push({ mediaType: options.mediaType, bytes })
            return {
                mediaUrl: `https://media.example/${options.mediaType}`,
                directPath: `/v/${options.mediaType}`
            }
        },
        async relayMessage(jid, message, options) {
            relays.push({ jid, message, options })
        }
    }
    return { sock, uploads, relays }
}

const stickerBytes = Buffer.from('RIFF....WEBPVP8 fake-sticker-bytes-for-encryption')
const audioBytes = Buffer.from('OggS fake-opus-audio-bytes-for-encryption')

test('stickerAudio disabled by default: send + normalize throw, explicit enable works', async () => {
    const { sock, relays } = fakeSock()
    installYowtechCompatibility(sock, {})
    assert.deepEqual(sock.yowtech.stickerAudio.status(), { active: false })
    await assert.rejects(
        () => sock.yowtech.stickerAudio(CHAT, stickerBytes, audioBytes, { seconds: 2 }),
        /stickerAudio belum aktif/
    )
    await assert.rejects(
        () => sock.yowtech.normalizeAnimatedSticker(stickerBytes),
        /stickerAudio belum aktif/
    )
    assert.equal(relays.length, 0)

    assert.deepEqual(sock.yowtech.stickerAudio.enable(true), { active: true })
    const result = await sock.yowtech.stickerAudio(CHAT, stickerBytes, audioBytes, { seconds: 2 })
    assert.equal(result.key.remoteJid, CHAT)
    assert.equal(relays.length, 2)
    sock.yowtech.stickerAudio.disable()
    await assert.rejects(
        () => sock.yowtech.stickerAudio(CHAT, stickerBytes, audioBytes, { seconds: 2 }),
        /stickerAudio belum aktif/
    )
    sock.yowtech.dispose()
})

test('stickerAudio payload: sticker parent, associatedChildMessage audio, associationType 11', async () => {
    const { sock, uploads, relays } = fakeSock()
    installYowtechCompatibility(sock, { stickerAudio: true })
    const result = await sock.yowtech.stickerAudio(GROUP, stickerBytes, audioBytes, { seconds: 3 })

    // Both media encrypted-uploaded (sticker first, then audio), ciphertext
    // is not the plaintext.
    assert.deepEqual(uploads.map(u => u.mediaType), ['sticker', 'audio'])
    for (const upload of uploads) {
        assert.ok(!upload.bytes.includes(stickerBytes))
        assert.ok(!upload.bytes.includes(audioBytes))
    }

    // Parent relayed first, child second.
    assert.equal(relays.length, 2)
    const [parentRelay, childRelay] = relays
    assert.equal(parentRelay.jid, GROUP)
    assert.ok(parentRelay.message.stickerMessage)
    assert.equal(parentRelay.message.stickerMessage.url, 'https://media.example/sticker')
    assert.equal(parentRelay.options.messageId, result.sticker.key.id)

    const child = childRelay.message
    assert.equal(childRelay.options.messageId, result.audio.key.id)
    assert.notEqual(result.audio.key.id, result.sticker.key.id)
    const association = child.messageContextInfo.messageAssociation
    assert.equal(association.associationType, 11)
    assert.equal(association.associationType, STICKER_ANNOTATION_ASSOCIATION_TYPE)
    assert.equal(
        association.associationType,
        proto.MessageAssociation.AssociationType.STICKER_ANNOTATION
    )
    assert.equal(association.parentMessageKey.id, result.sticker.key.id)
    assert.equal(association.parentMessageKey.remoteJid, GROUP)
    const childAudio = child.associatedChildMessage.message.audioMessage
    assert.ok(childAudio)
    assert.equal(childAudio.url, 'https://media.example/audio')
    assert.equal(childAudio.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(childAudio.seconds, 3)

    // The payload survives a proto encode/decode round-trip intact.
    const decoded = proto.Message.decode(proto.Message.encode(child).finish())
    assert.equal(decoded.messageContextInfo.messageAssociation.associationType, 11)
    assert.equal(decoded.messageContextInfo.messageAssociation.parentMessageKey.id, result.sticker.key.id)
    assert.ok(decoded.associatedChildMessage.message.audioMessage)

    // Builder rejects incomplete input instead of emitting a broken child.
    assert.throws(() => buildStickerAudioChildMessage({}), TypeError)
    assert.throws(
        () => buildStickerAudioChildMessage({ audioMessage: {}, parentMessageKey: {} }),
        TypeError
    )
    sock.yowtech.dispose()
})

test('normalizeAnimatedSticker fits >500KB animated WebP into 500KB at 512x512', async t => {
    const sharp = await loadSharp()
    if (!sharp) return t.skip('sharp peer not installed')
    const fixture = await makeOversizedAnimatedWebp(sharp)
    assert.ok(fixture.byteLength > 500 * 1024, `fixture ${fixture.byteLength} should exceed 500KB`)

    const { sock } = fakeSock()
    installYowtechCompatibility(sock, { stickerAudio: true })
    const out = await sock.yowtech.normalizeAnimatedSticker(fixture)
    assert.ok(Buffer.isBuffer(out))
    assert.ok(out.byteLength <= 500 * 1024, `normalized ${out.byteLength} should fit 500KB`)

    const metadata = await sharp(out, { animated: true }).metadata()
    assert.equal(metadata.format, 'webp')
    assert.equal(metadata.width, 512)
    assert.equal(metadata.pageHeight, 512)
    assert.ok(metadata.pages >= 2, 'still animated')
    const totalDelay = (metadata.delay || []).reduce((a, b) => a + b, 0)
    assert.ok(totalDelay <= 10_000, `duration ${totalDelay}ms within default budget`)

    // A tighter budget is honored too.
    const smaller = await sock.yowtech.normalizeAnimatedSticker(fixture, { maxBytes: 200 * 1024 })
    assert.ok(smaller.byteLength <= 200 * 1024)
    sock.yowtech.dispose()
})

test('first-frame sidecar still applied after normalize (prepareWAMessageMedia)', async t => {
    const sharp = await loadSharp()
    if (!sharp) return t.skip('sharp peer not installed')
    const fixture = await makeOversizedAnimatedWebp(sharp)

    const { sock } = fakeSock()
    installYowtechCompatibility(sock, { stickerAudio: true })
    const normalized = await sock.yowtech.normalizeAnimatedSticker(fixture)
    sock.yowtech.dispose()

    let encBytes
    const upload = async filePath => {
        encBytes = await readFile(filePath)
        return { mediaUrl: 'https://media.example/sticker', directPath: '/v/sticker' }
    }
    const { stickerMessage } = await prepareWAMessageMedia(
        { sticker: normalized, width: 512, height: 512 },
        { upload }
    )
    assert.equal(stickerMessage.isAnimated, true)
    assert.ok(stickerMessage.firstFrameLength > 0)
    assert.equal(stickerMessage.firstFrameSidecar.length, 10)
    assert.ok(encBytes.byteLength > normalized.byteLength) // encrypted + MAC
})
