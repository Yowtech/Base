import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import {
    createAntiDeleteVault, createGroupMetadataCache, createReceiptTracker,
    createUndoSend, createTimeCapsule, createQuoteArchive, createSilentPoll,
    createKeywordSentinel, createMediaFingerprint
} from '../lib/Utils/yowtech-whitelist.js'

const msg = (id, text, extra = {}) => ({
    key: { remoteJid: '123@g.us', id, participant: '6281@s.whatsapp.net', ...extra.key },
    message: extra.message || { conversation: text }
})

test('antiDeleteVault captures then vaults revoked message, whitelist enforced', () => {
    const vault = createAntiDeleteVault({ whitelist: ['123@g.us'] })
    vault.handle(msg('a1', 'rahasia'))
    const entry = vault.handle(msg('a2', '', { message: { protocolMessage: { type: 0, key: { remoteJid: '123@g.us', id: 'a1' } } } }))
    assert.equal(entry.text, 'rahasia')
    assert.equal(vault.list().length, 1)
    const other = createAntiDeleteVault({ whitelist: ['999@g.us'] })
    other.handle(msg('b1', 'x'))
    assert.equal(other.stats().captured, 0)
})

test('groupMetadataCache caches, invalidates on event, isAdmin', async () => {
    let calls = 0
    const cache = createGroupMetadataCache({ fetch: async () => ({ owner: '6281@s.whatsapp.net', participants: [{ id: '6282@s.whatsapp.net', admin: 'admin' }], n: ++calls }) })
    assert.equal((await cache.get('123@g.us')).n, 1)
    assert.equal((await cache.get('123@g.us')).n, 1)
    cache.handleEvent([{ id: '123@g.us' }])
    assert.equal((await cache.get('123@g.us')).n, 2)
    assert.equal(cache.isAdmin(await cache.get('123@g.us'), '6282@s.whatsapp.net'), true)
})

test('receiptTracker acks, retries overdue, fails after maxRetries', async () => {
    let t = 1000, retries = 0
    const tracker = createReceiptTracker({ timeoutMs: 1000, maxRetries: 1, now: () => t, onRetry: async () => { retries++ } })
    tracker.track({ remoteJid: '6281@s.whatsapp.net', id: 'm1' }, { text: 'hi' })
    tracker.track({ remoteJid: '6281@s.whatsapp.net', id: 'm2' }, { text: 'yo' })
    assert.equal(tracker.handleUpdate([{ key: { remoteJid: '6281@s.whatsapp.net', id: 'm1' }, update: { status: 3 } }]), 1)
    t += 2000; await tracker.sweep(t); assert.equal(retries, 1)
    t += 2000; const r = await tracker.sweep(t)
    assert.equal(r.failed, 1); assert.equal(tracker.stats().pending, 0)
})

test('undoSend deletes within window, expires after', async () => {
    const sent = []
    const sock = { sendMessage: async (jid, content) => { sent.push([jid, content]); return { key: { remoteJid: jid, id: 's1' } } } }
    let t = 0
    const undo = createUndoSend({ sock, windowMs: 10000, now: () => t })
    await undo.send('6281@s.whatsapp.net', { text: 'salah' })
    assert.equal((await undo.undo()).ok, true)
    assert.deepEqual(sent[1][1].delete.id, 's1')
    undo.register({ remoteJid: '6281@s.whatsapp.net', id: 's2' })
    t = 20000
    assert.equal((await undo.undo()).ok, false)
})

test('timeCapsule schedules, runs due, cancels', async () => {
    const sent = []
    let t = 100000
    const capsule = createTimeCapsule({ now: () => t, onSend: async e => sent.push(e) })
    const entry = await capsule.schedule('6281@s.whatsapp.net', 'halo masa depan', 5000)
    assert.equal(capsule.list().length, 1)
    t += 6000
    assert.equal((await capsule.runDue(t))[0].ok, true)
    assert.equal(sent[0].content.text, 'halo masa depan')
    const e2 = await capsule.schedule('6281@s.whatsapp.net', 'batal', 5000)
    assert.equal(await capsule.cancel(e2.id), true)
    await assert.rejects(() => capsule.schedule('6281@s.whatsapp.net', 'x', new Date(t - 1)), /masa depan/)
})

test('quoteArchive archives at threshold', () => {
    const archive = createQuoteArchive({ threshold: 2 })
    const reply = id => msg(id, 'setuju', { message: { extendedTextMessage: { text: 'setuju', contextInfo: { stanzaId: 'orig1', quotedMessage: { conversation: 'ide bagus' } } } } })
    assert.equal(archive.handle(reply('r1')), null)
    assert.equal(archive.handle(reply('r2')).replies, 2)
    assert.equal(archive.list().length, 1)
})

test('silentPoll votes anonymously, results owner-side, close', () => {
    const poll = createSilentPoll()
    const p = poll.create('Makan apa?', ['Nasi', 'Mie'], { chatJid: '123@g.us' })
    assert.equal(poll.handle(msg('v1', '2')).ok, true)
    poll.vote(p.id, '6282@s.whatsapp.net', 'Nasi')
    poll.vote(p.id, '6282@s.whatsapp.net', 2) // change vote
    const results = poll.close(p.id)
    assert.equal(results.totalVotes, 2)
    assert.equal(results.counts[1].votes, 2)
    assert.equal(poll.vote(p.id, '6283@s.whatsapp.net', 1).ok, false)
})

test('keywordSentinel requires keywords, hits bounded, whitelist', () => {
    assert.throws(() => createKeywordSentinel({}), /keywords wajib/)
    const sentinel = createKeywordSentinel({ keywords: ['darurat'], whitelist: ['123@g.us'] })
    assert.equal(sentinel.handle(msg('k1', 'ini DARURAT sekarang')).keyword, 'darurat')
    assert.equal(sentinel.handle(msg('k2', 'biasa aja')), null)
    assert.equal(sentinel.list().length, 1)
})

test('mediaFingerprint detects duplicate buffer and metadata hash', () => {
    const fp = createMediaFingerprint()
    assert.equal(fp.check(Buffer.from('gambar sama')).duplicate, false)
    assert.equal(fp.check(Buffer.from('gambar sama')).duplicate, true)
    const media = { message: { imageMessage: { fileSha256: Buffer.alloc(32, 7) } } }
    assert.equal(fp.handle({ key: { remoteJid: '123@g.us' }, ...media }).duplicate, false)
    assert.equal(fp.handle({ key: { remoteJid: '999@g.us' }, ...media }).count, 2)
})

test('compat wiring: opt-in via yowtechCompat, events routed, dispose stops', async () => {
    const ev = new EventEmitter()
    const sock = { ev, sendMessage: async () => ({ key: { id: 'x' } }), groupMetadata: async () => ({ participants: [] }) }
    installYowtechCompatibility(sock, {
        antiDeleteVault: { whitelist: ['123@g.us'] },
        keywordSentinel: { keywords: ['darurat'] },
        silentPoll: true
    })
    ev.emit('messages.upsert', { type: 'notify', messages: [msg('w1', 'darurat nih')] })
    const sentinel = sock.yowtech.keywordSentinel({ keywords: ['darurat'] }) // restart fresh
    ev.emit('messages.upsert', { type: 'notify', messages: [msg('w2', 'darurat lagi')] })
    assert.equal(sentinel.list().length, 1)
    const poll = sock.yowtech.silentPoll(true)
    const p = poll.create('Pilih', ['A', 'B'], { chatJid: '123@g.us' })
    ev.emit('messages.upsert', { type: 'notify', messages: [msg('w3', '1')] })
    assert.equal(poll.results(p.id).totalVotes, 1)
    sock.yowtech.dispose()
    assert.equal(sock.yowtech, undefined)
})
