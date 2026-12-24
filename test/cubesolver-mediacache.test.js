import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import { createCubeSolver } from '../lib/Utils/cubesolver.js'
import { createMediaCache } from '../lib/Utils/media-cache.js'

const fakeSock = () => ({
    ev: new EventEmitter(),
    user: { id: '628999:3@s.whatsapp.net', lid: '555@lid' },
    sent: [],
    async sendMessage(chat, content, options) {
        this.sent.push({ chat, content, options })
        return { key: { id: 'sent1', remoteJid: chat } }
    }
})
const raw = (key, message) => ({ key, pushName: 'Dev', messageTimestamp: 1797840000, message })

test('CubeSolver learns pair, later LID-only resolves to 62 number', () => {
    const solver = createCubeSolver()
    solver.learnFromMessage(raw(
        { remoteJid: '120363@g.us', id: 'G1', participant: '777777777777777:2@lid', participantAlt: '6281234567890@s.whatsapp.net' },
        { conversation: 'hai' }
    ))
    assert.equal(solver.phoneFor('777777777777777@lid'), '6281234567890')
    assert.equal(solver.numberFor('777777777777777:9@lid'), '6281234567890')
    assert.equal(solver.jidFor('777777777777777@lid'), '6281234567890@s.whatsapp.net')
    assert.equal(solver.lidFor('6281234567890'), '777777777777777@lid')
    // Unknown LID: never invent a number.
    assert.equal(solver.phoneFor('888888888888888@lid'), null)
    assert.equal(solver.numberFor('888888888888888@lid'), null)
    assert.equal(solver.jidFor('888888888888888@lid'), '888888888888888@lid')
    // Mention helpers (Conan parity).
    assert.deepEqual(solver.uniqueMentionJids(['777777777777777:2@lid', '777777777777777@lid', '6281234567890@s.whatsapp.net', 'x@g.us']),
        ['777777777777777@lid', '6281234567890@s.whatsapp.net'])
    assert.equal(solver.mentionToken('777777777777777:2@lid'), '@777777777777777')
    assert.equal(solver.phoneJid('081234567890'), '6281234567890@s.whatsapp.net')
})

test('CubeSolver bounds: maxEntries LRU + TTL expiry', () => {
    let t = 1000
    const solver = createCubeSolver({ maxEntries: 2, ttlMs: 100, now: () => t })
    solver.learnPair('111111111111111@lid', '628111111111@s.whatsapp.net')
    solver.learnPair('222222222222222@lid', '628222222222@s.whatsapp.net')
    solver.learnPair('333333333333333@lid', '628333333333@s.whatsapp.net')
    assert.equal(solver.stats().entries, 2)
    assert.equal(solver.phoneFor('111111111111111@lid'), null)
    assert.equal(solver.phoneFor('333333333333333@lid'), '628333333333')
    t += 101
    assert.equal(solver.phoneFor('333333333333333@lid'), null)
    assert.equal(solver.stats().entries, 0)
})

test('CubeLens + CubeSolver via compat: LID-only message resolves sender/mention/quoted', async () => {
    const sock = fakeSock()
    installYowtechCompatibility(sock, { cubeSolver: true, cubeLens: { auto: false } })
    // First message carries the pair; solver learns from upsert.
    sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [raw(
            { remoteJid: '120363@g.us', id: 'G1', participant: '777777777777777@lid', participantAlt: '6281234567890@s.whatsapp.net' },
            { conversation: 'hai' }
        )]
    })
    assert.equal(sock.yowtech.cubeSolver.numberFor('777777777777777@lid'), '6281234567890')
    // Later message: LID only everywhere.
    const m = await sock.yowtech.cubeLens(raw(
        { remoteJid: '120363@g.us', id: 'G2', participant: '777777777777777@lid', addressingMode: 'lid' },
        {
            extendedTextMessage: {
                text: 'cek @777',
                contextInfo: {
                    mentionedJid: ['777777777777777@lid'],
                    stanzaId: 'G1',
                    participant: '777777777777777@lid',
                    quotedMessage: { conversation: 'hai' }
                }
            }
        }
    ))
    assert.equal(m.number, '6281234567890')
    assert.equal(m.phone, '6281234567890')
    assert.deepEqual(m.mentionedNumber, ['6281234567890'])
    assert.equal(m.quoted.number, '6281234567890')
    assert.equal(m.quoted.phone, '6281234567890')
    sock.yowtech.dispose()
})

test('Disabled by default: no solver/mediaCache listener, CubeLens unchanged', async () => {
    const sock = fakeSock()
    installYowtechCompatibility(sock, {})
    assert.equal(sock.yowtech.cubeSolver(), null)
    assert.equal(sock.yowtech.mediaCache(), null)
    assert.throws(() => sock.yowtech.cubeSolver.numberFor('777777777777777@lid'), /belum aktif/)
    assert.throws(() => sock.yowtech.mediaCache.recall('6281@s.whatsapp.net', 'A1'), /belum aktif/)
    const before = sock.ev.listenerCount('messages.upsert')
    sock.ev.emit('messages.upsert', {
        type: 'notify',
        messages: [raw(
            { remoteJid: '120363@g.us', id: 'G1', participant: '777777777777777@lid', participantAlt: '6281234567890@s.whatsapp.net' },
            { conversation: 'hai' }
        )]
    })
    const m = await sock.yowtech.cubeLens(raw(
        { remoteJid: '120363@g.us', id: 'G2', participant: '777777777777777@lid' },
        { conversation: 'lagi' }
    ))
    // No solver: LID-only falls back to LID id, exactly as before.
    assert.equal(m.number, '777777777777777')
    assert.equal(m.phone, null)
    assert.ok(before >= 0)
    sock.yowtech.dispose()
})

test('MediaCache remember/recall incl alt key, wrapper unwrap, slim', () => {
    const cache = createMediaCache()
    const msg = raw(
        { remoteJid: '777777777777777@lid', remoteJidAlt: '6281234567890@s.whatsapp.net', id: 'M1' },
        {
            viewOnceMessageV2: {
                message: {
                    imageMessage: {
                        url: 'https://mmg.whatsapp.net/x', directPath: '/v/x',
                        mediaKey: 'k', jpegThumbnail: 'big', caption: 'cap', viewOnce: true
                    }
                }
            }
        }
    )
    const res = cache.remember(msg)
    assert.equal(res.stored, true)
    assert.equal(res.keys, 2)
    const byLid = cache.recall('777777777777777@lid', 'M1')
    const byPhone = cache.recall('6281234567890@s.whatsapp.net', 'M1')
    assert.ok(byLid && byPhone)
    assert.equal(byLid.viewOnce, true)
    assert.equal(byLid.message.imageMessage.directPath, '/v/x')
    assert.equal(byLid.message.imageMessage.jpegThumbnail, undefined)
    assert.equal(cache.recall('6281234567890@s.whatsapp.net', 'NOPE'), null)
    // Non-media / no download info are not stored.
    assert.equal(cache.remember('6281@s.whatsapp.net', 'T1', { conversation: 'hi' }).stored, false)
    assert.equal(cache.remember('6281@s.whatsapp.net', 'T2', { imageMessage: { caption: 'x' } }).reason, 'tanpa-url-directPath')
})

test('MediaCache bounds: maxEntries + TTL; compat auto-remember opt-in', () => {
    let t = 5000
    const cache = createMediaCache({ maxEntries: 2, ttlMs: 100, now: () => t })
    const img = id => raw(
        { remoteJid: '6281@s.whatsapp.net', id },
        { imageMessage: { url: 'https://mmg.whatsapp.net/x', directPath: '/v/x' } }
    )
    cache.remember(img('A')); cache.remember(img('B')); cache.remember(img('C'))
    assert.equal(cache.stats().size, 2)
    assert.equal(cache.recall('6281@s.whatsapp.net', 'A'), null)
    t += 101
    assert.equal(cache.recall('6281@s.whatsapp.net', 'C'), null)

    const sock = fakeSock()
    installYowtechCompatibility(sock, { mediaCache: true })
    sock.ev.emit('messages.upsert', { type: 'notify', messages: [img('Z1')] })
    assert.ok(sock.yowtech.mediaCache.recall('6281@s.whatsapp.net', 'Z1'))
    sock.yowtech.mediaCache(false)
    assert.equal(sock.yowtech.mediaCache(), null)
    sock.yowtech.dispose()
})
