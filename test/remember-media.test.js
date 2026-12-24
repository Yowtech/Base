import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRememberMedia } from '../lib/Utils/remember-media.js'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'

const mediaRaw = (id, extra = {}) => ({
    key: { remoteJid: '6281234567890@s.whatsapp.net', id },
    message: {
        imageMessage: {
            url: 'https://mmg.whatsapp.net/secret-url',
            directPath: '/v/secret-path',
            mediaKey: Buffer.from('media-key-bytes'),
            fileEncSha256: Buffer.from('enc-hash'),
            fileSha256: Buffer.from('hash'),
            fileLength: 12345,
            mimetype: 'image/jpeg',
            caption: 'halo',
            ...extra
        }
    }
})
const fakeSock = () => ({
    ev: new EventEmitter(),
    user: { id: '628999888777@s.whatsapp.net' },
    async sendMessage() { return { key: { id: 's' } } }
})

test('rememberMedia buffer mode: copy in/out, recall by id, content()', () => {
    const cache = createRememberMedia()
    const buf = Buffer.from('gambar')
    assert.equal(cache.remember(buf, { id: 'M1', kind: 'image', mimetype: 'image/jpeg', caption: 'cap' }), 'M1')
    buf.fill(0) // caller mutation must not corrupt the copy
    const got = cache.recall('M1')
    assert.equal(got.buffer.toString(), 'gambar')
    got.buffer.fill(0)
    assert.equal(cache.recall('M1').buffer.toString(), 'gambar')
    assert.equal(got.content().image.toString(), 'gambar')
    assert.equal(cache.recall('tidak-ada'), null)
    assert.equal(cache.stats().hits, 2)
})

test('rememberMedia descriptor mode: redacted list/stats, recall content', () => {
    const cache = createRememberMedia()
    const key = cache.remember(mediaRaw('D1'))
    assert.equal(key, '6281234567890@s.whatsapp.net:D1')
    const got = cache.recall('D1') // bare id, unique match
    assert.equal(got.kind, 'image')
    assert.equal(got.mode, 'descriptor')
    assert.equal(got.caption, 'halo')
    const content = got.content()
    assert.equal(content.image.directPath, '/v/secret-path')
    assert.ok(Buffer.isBuffer(content.image.mediaKey))
    const listed = JSON.stringify(cache.list())
    assert.ok(!listed.includes('secret'))
    assert.ok(!JSON.stringify(cache.stats()).includes('secret'))
    assert.equal(cache.remember({ key: { remoteJid: 'x@s.whatsapp.net', id: 'T1' }, message: { conversation: 'teks' } }), false)
})

test('rememberMedia bounds enforced: entry/total caps, LRU, TTL', () => {
    let at = 0
    const cache = createRememberMedia({ maxEntries: 2, maxBytes: 10, maxEntryBytes: 6, ttlMs: 100, now: () => at })
    assert.equal(cache.remember(Buffer.alloc(7), { id: 'big' }), false) // > maxEntryBytes
    assert.equal(cache.remember(Buffer.alloc(6), { id: 'a' }), 'a')
    assert.equal(cache.remember(Buffer.alloc(6), { id: 'b' }), 'b') // evicts a (total cap)
    assert.equal(cache.has('a'), false)
    assert.equal(cache.has('b'), true)
    assert.ok(cache.stats().bytes <= 10)
    assert.equal(cache.remember(Buffer.alloc(1), { id: 'c' }), 'c')
    assert.equal(cache.remember(Buffer.alloc(1), { id: 'd' }), 'd') // evicts b (entry cap, LRU)
    assert.equal(cache.stats().entries, 2)
    at += 101
    assert.equal(cache.recall('d'), null) // TTL expired
    assert.equal(cache.stats().entries, 0)
})

test('rememberMedia compat: default OFF, auto only when opted in', () => {
    const off = fakeSock()
    installYowtechCompatibility(off)
    const before = off.ev.listenerCount('messages.upsert')
    off.ev.emit('messages.upsert', { type: 'notify', messages: [mediaRaw('X1')] })
    const manual = off.yowtech.rememberMedia(true)
    assert.equal(off.ev.listenerCount('messages.upsert'), before) // no auto listener
    assert.equal(manual.recall('X1'), null) // nothing captured while off
    assert.equal(manual.remember(mediaRaw('X2')), '6281234567890@s.whatsapp.net:X2')
    assert.ok(manual.recall('X2'))
    const stopped = off.yowtech.rememberMedia(false)
    assert.equal(stopped.entries, 0)
    off.yowtech.dispose()

    const on = fakeSock()
    installYowtechCompatibility(on, { rememberMedia: { auto: true, maxEntries: 5 } })
    assert.ok(on.ev.listenerCount('messages.upsert') > before)
    on.ev.emit('messages.upsert', { type: 'notify', messages: [mediaRaw('Y1')] })
    const instance = on.yowtech.rememberMedia({ auto: true, maxEntries: 5 })
    // Re-enabling replaces the instance; capture again on the new one.
    on.ev.emit('messages.upsert', { type: 'notify', messages: [mediaRaw('Y2')] })
    assert.ok(instance.recall('Y2'))
    on.yowtech.dispose()
    assert.equal(on.yowtech, undefined)
})
