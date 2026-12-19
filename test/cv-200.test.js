import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { prepareWAMessageMedia } from '../lib/Utils/messages.js'

const webp = (animated) => {
    const vp8x = Buffer.alloc(8 + 10)
    vp8x.write('VP8X', 0, 'ascii')
    vp8x.writeUInt32LE(10, 4)
    vp8x[8] = animated ? 0x02 : 0x00
    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), vp8x])
    const riff = Buffer.alloc(8)
    riff.write('RIFF', 0, 'ascii')
    riff.writeUInt32LE(body.length, 4)
    return Buffer.concat([riff, body])
}

const upload = async () => ({ mediaUrl: 'https://example.invalid/media', directPath: '/media' })

test('2.0.0-cv flags animated single stickers automatically', async () => {
    const animated = await prepareWAMessageMedia({ sticker: webp(true) }, { upload })
    assert.equal(animated.stickerMessage.isAnimated, true)
    const still = await prepareWAMessageMedia({ sticker: webp(false) }, { upload })
    assert.equal(still.stickerMessage.isAnimated, false)
    const explicit = await prepareWAMessageMedia({ sticker: webp(true), isAnimated: false }, { upload })
    assert.equal(explicit.stickerMessage.isAnimated, false)
})

test('2.0.0-cv drops music-metadata and bumps version', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    assert.match(pkg.version, /^2\.(0\.0-cv|[1-9]\d*\.\d+-(rv|mv|cv))$/)
    assert.equal(pkg.dependencies['music-metadata'], undefined)
    const media = await readFile(new URL('../lib/Utils/messages-media.js', import.meta.url), 'utf8')
    assert.doesNotMatch(media, /import\(['"]music-metadata['"]\)/)
})
