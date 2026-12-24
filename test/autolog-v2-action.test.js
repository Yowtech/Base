import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import {
    createAutoLogMessages,
    createAutoLogMessagesV2Action,
    classifyAutoLogScope,
    autoLogChatFileStem
} from '../lib/Utils/yowtech-features.js'

const fakeSock = () => ({ ev: new EventEmitter(), sendMessage: async () => ({ key: { id: 'x' } }) })
const msg = (remoteJid, id, message, extra = {}) => ({
    key: { remoteJid, id, ...(extra.participant ? { participant: extra.participant } : {}), ...(extra.fromMe ? { fromMe: true } : {}) },
    pushName: extra.pushName, messageTimestamp: 1797840000, message
})

test('classifyAutoLogScope + autoLogChatFileStem', () => {
    assert.equal(classifyAutoLogScope('6281@s.whatsapp.net'), 'private')
    assert.equal(classifyAutoLogScope('123@lid'), 'private')
    assert.equal(classifyAutoLogScope('123@g.us'), 'group')
    assert.equal(classifyAutoLogScope('status@broadcast'), 'status')
    assert.equal(classifyAutoLogScope('123@newsletter'), 'newsletter')
    assert.equal(classifyAutoLogScope('123@broadcast'), 'broadcast')
    assert.equal(autoLogChatFileStem('6281:12@s.whatsapp.net'), '6281')
    assert.equal(autoLogChatFileStem('123@lid'), '123.lid')
    assert.equal(autoLogChatFileStem('120363@g.us'), '120363')
    assert.ok(!autoLogChatFileStem('../../etc/passwd@g.us').includes('/'))
    assert.ok(autoLogChatFileStem('..@g.us').startsWith('unknown-'))
})

test('autoLogMessages v1: per-chat files, groups and privates never mix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logv1-'))
    const logger = createAutoLogMessages({ path: join(dir, 'messages.txt'), flushMs: 0 })
    logger.log(msg('6281@s.whatsapp.net', 'p1', { conversation: 'halo private satu' }, { pushName: 'Dev' }))
    logger.log(msg('6282@s.whatsapp.net', 'p2', { conversation: 'halo private dua' }, { pushName: 'A' }))
    logger.log(msg('999@g.us', 'g1', { conversation: 'halo grup satu' }, { participant: '6281@s.whatsapp.net', pushName: 'Dev' }))
    logger.log(msg('888@g.us', 'g2', { conversation: 'halo grup dua' }, { participant: '6281@s.whatsapp.net', pushName: 'Dev' }))
    logger.log(msg('status@broadcast', 's1', { imageMessage: { url: 'https://x', caption: 'sw' } }, { participant: '6281@s.whatsapp.net' }))
    await logger.stop()
    const priv1 = await readFile(join(dir, 'messages', 'private', '6281.txt'), 'utf8')
    const priv2 = await readFile(join(dir, 'messages', 'private', '6282.txt'), 'utf8')
    const group1 = await readFile(join(dir, 'messages', 'group', '999.txt'), 'utf8')
    const group2 = await readFile(join(dir, 'messages', 'group', '888.txt'), 'utf8')
    const status = await readFile(join(dir, 'messages', 'status', '6281.txt'), 'utf8')
    assert.match(priv1, /halo private satu/); assert.ok(!priv1.includes('dua') && !priv1.includes('grup'))
    assert.match(priv2, /halo private dua/); assert.ok(!priv2.includes('satu'))
    assert.match(group1, /halo grup satu/); assert.ok(!group1.includes('grup dua') && !group1.includes('private'))
    assert.match(group2, /halo grup dua/); assert.ok(!group2.includes('grup satu'))
    assert.match(status, /\[gambar : https:\/\/x\] sw/)
    assert.equal(logger.pathFor('999@g.us'), join(dir, 'messages', 'group', '999.txt'))
    assert.equal(logger.stats().written, 5)
    assert.equal(logger.stats().files, 5)
    await rm(dir, { recursive: true, force: true })
})

test('autoLog bounds: maxFiles prunes oldest chat files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logbound-'))
    const logger = createAutoLogMessages({ path: join(dir, 'messages.txt'), flushMs: 0, maxFiles: 2 })
    for (const id of ['111', '222', '333']) {
        logger.log(msg(`${id}@g.us`, `g${id}`, { conversation: `grup ${id}` }, { participant: '6281@s.whatsapp.net' }))
        await logger.flush()
        await new Promise(r => setTimeout(r, 5))
    }
    await logger.stop()
    const names = await readdir(join(dir, 'messages', 'group'))
    assert.equal(names.length, 2)
    assert.ok(!names.includes('111.txt'), 'oldest pruned')
    assert.ok(names.includes('333.txt'), 'newest kept')
    assert.ok(logger.stats().pruned >= 1)
    await rm(dir, { recursive: true, force: true })
})

test('autoLogMessagesV2Action: actions separated by scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logv2-'))
    const log = createAutoLogMessagesV2Action({ dir, flushMs: 0 })
    log.handleMessage(msg('6281@s.whatsapp.net', 'p1', { conversation: 'chat private' }, { pushName: 'Dev' }))
    log.handleMessage(msg('999@g.us', 'g1', { conversation: 'chat grup' }, { participant: '6282@s.whatsapp.net', pushName: 'A' }))
    log.handleMessage(msg('999@g.us', 'g2', { reactionMessage: { text: '🔥', key: { id: 'g1' } } }, { participant: '6282@s.whatsapp.net' }))
    log.handleMessage(msg('6281@s.whatsapp.net', 'p2', { protocolMessage: { type: 0, key: { id: 'p1' } } }))
    log.handleMessage(msg('999@g.us', 'g3', { editedMessage: { message: { conversation: 'suntingan' } } }, { participant: '6282@s.whatsapp.net' }))
    log.handleMessage(msg('999@g.us', 'g4', { pollUpdateMessage: { pollCreationMessageKey: { id: 'poll1' } } }, { participant: '6282@s.whatsapp.net' }))
    log.handleReaction([{ key: { remoteJid: '6281@s.whatsapp.net', id: 'p1' }, reaction: { text: '❤️' } }])
    log.handlePresence({ id: '6281@s.whatsapp.net', presences: { '6281@s.whatsapp.net': { lastKnownPresence: 'composing' } } })
    log.handlePresence({ id: '6281@s.whatsapp.net', presences: { '6281@s.whatsapp.net': { lastKnownPresence: 'composing' } } }) // dedupe
    log.handleGroupParticipants({ id: '999@g.us', participants: ['6283@s.whatsapp.net'], action: 'add', author: '6282@s.whatsapp.net' })
    log.handleDelete({ keys: [{ remoteJid: '999@g.us', id: 'g9', participant: '6282@s.whatsapp.net' }] })
    await log.stop()
    const priv = await readFile(join(dir, 'private', '6281.txt'), 'utf8')
    const group = await readFile(join(dir, 'group', '999.txt'), 'utf8')
    assert.match(priv, /\[private\] \[message\] chat=6281@s\.whatsapp\.net sender=Dev <6281@s\.whatsapp\.net> id=p1 chat private/)
    assert.match(priv, /\[private\] \[delete\].*id=p1/)
    assert.match(priv, /\[private\] \[reaction\].*❤️/)
    assert.equal((priv.match(/\[presence\]/g) || []).length, 1)
    assert.ok(!priv.includes('chat grup'))
    assert.match(group, /\[group\] \[message\].*chat grup/)
    assert.match(group, /\[group\] \[reaction\].*id=g1.*🔥/)
    assert.match(group, /\[group\] \[edit\].*suntingan/)
    assert.match(group, /\[group\] \[poll-vote\].*id=poll1/)
    assert.match(group, /\[group\] \[group-participants\].*\[add\] 6283@s\.whatsapp\.net/)
    assert.match(group, /\[group\] \[delete\].*id=g9/)
    assert.ok(!group.includes('chat private'))
    assert.equal(log.stats().byAction.message, 2)
    await rm(dir, { recursive: true, force: true })
})

test('autoLog v1+v2 via sock.yowtech: default OFF writes nothing, opt-in works, dispose cleans', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logsock-'))
    const off = fakeSock()
    installYowtechCompatibility(off)
    off.ev.emit('messages.upsert', { type: 'notify', messages: [msg('6281@s.whatsapp.net', 'p1', { conversation: 'off' })] })
    off.ev.emit('presence.update', { id: '6281@s.whatsapp.net', presences: { '6281@s.whatsapp.net': { lastKnownPresence: 'available' } } })
    off.yowtech.dispose()
    assert.deepEqual(await readdir(dir), [])

    const sock = fakeSock()
    installYowtechCompatibility(sock, {
        autoLogMessages: { path: join(dir, 'messages.txt'), flushMs: 0 },
        autoLogMessagesV2Action: { dir: join(dir, 'actions'), flushMs: 0 }
    })
    sock.ev.emit('messages.upsert', { type: 'notify', messages: [
        msg('6281@s.whatsapp.net', 'p1', { conversation: 'private on' }),
        msg('999@g.us', 'g1', { conversation: 'group on' }, { participant: '6282@s.whatsapp.net' })
    ] })
    sock.ev.emit('group-participants.update', { id: '999@g.us', participants: ['6283@s.whatsapp.net'], action: 'remove', author: '6282@s.whatsapp.net' })
    const stopped = await sock.yowtech.autoLogMessagesV2Action(false)
    assert.equal(stopped.written, 3)
    await sock.yowtech.autoLogMessages(false)
    assert.match(await readFile(join(dir, 'messages', 'private', '6281.txt'), 'utf8'), /private on/)
    assert.match(await readFile(join(dir, 'messages', 'group', '999.txt'), 'utf8'), /group on/)
    assert.match(await readFile(join(dir, 'actions', 'private', '6281.txt'), 'utf8'), /\[message\].*private on/)
    assert.match(await readFile(join(dir, 'actions', 'group', '999.txt'), 'utf8'), /group-participants/)
    sock.yowtech.dispose()
    assert.equal(sock.ev.listenerCount('messages.upsert'), 0)
    assert.equal(sock.ev.listenerCount('presence.update'), 0)
    assert.equal(sock.ev.listenerCount('group-participants.update'), 0)
    await rm(dir, { recursive: true, force: true })
})

test('autoLog review fixes: unknown scope, stem collisions, log injection', async () => {
    assert.equal(classifyAutoLogScope('123@bot'), 'unknown')
    assert.equal(classifyAutoLogScope('123@hosted'), 'unknown')
    assert.equal(classifyAutoLogScope('no-at-sign'), 'unknown')
    assert.equal(classifyAutoLogScope(''), 'unknown')
    assert.equal(classifyAutoLogScope('6281@c.us'), 'private')
    // sanitization collisions get distinct hash-suffixed stems
    assert.notEqual(autoLogChatFileStem('a/b@g.us'), autoLogChatFileStem('a_b@g.us'))
    assert.notEqual(autoLogChatFileStem('123.lid@s.whatsapp.net'), autoLogChatFileStem('123@lid'))
    const longA = `${'1'.repeat(130)}a@g.us`, longB = `${'1'.repeat(130)}b@g.us`
    assert.notEqual(autoLogChatFileStem(longA), autoLogChatFileStem(longB))
    assert.equal(autoLogChatFileStem('6281@s.whatsapp.net'), '6281')
    assert.equal(autoLogChatFileStem('123@lid'), '123.lid')

    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logfix-'))
    const log = createAutoLogMessagesV2Action({ dir, flushMs: 0 })
    log.handleMessage(msg('123@bot', 'u1', { conversation: 'dari domain asing' }, { pushName: 'Evil\n[forged] line' }))
    log.handleMessage(msg('6281@s.whatsapp.net', 'p1', { conversation: 'halo\r\n[private] [message] palsu\u0007\u2028baris' }, { pushName: 'A\nB' }))
    await log.stop()
    const unknown = await readFile(join(dir, 'unknown', `${autoLogChatFileStem('123@bot')}.txt`), 'utf8')
    assert.match(unknown, /\[unknown\] \[message\].*dari domain asing/)
    assert.equal(unknown.trim().split('\n').length, 1, 'pushName newline cannot forge a line')
    const priv = await readFile(join(dir, 'private', '6281.txt'), 'utf8')
    assert.equal(priv.trim().split('\n').length, 1, 'body/control chars cannot forge a line')
    assert.ok(!priv.includes('\u0007') && !priv.includes('\u2028'))
    await rm(dir, { recursive: true, force: true })
})

test('autoLog review fixes: tail rotation + strict burst bounds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logrot-'))
    const { mkdir, writeFile, stat } = await import('node:fs/promises')
    await mkdir(join(dir, 'messages', 'group'), { recursive: true })
    const big = Array.from({ length: 2000 }, (_, i) => `baris lama ${i} ${'x'.repeat(40)}`).join('\n') + '\n'
    await writeFile(join(dir, 'messages', 'group', '999.txt'), big)
    const logger = createAutoLogMessages({ path: join(dir, 'messages.txt'), flushMs: 0, maxBytes: 4096 })
    logger.log(msg('999@g.us', 'g1', { conversation: 'baris baru sesudah rotasi' }, { participant: '6281@s.whatsapp.net' }))
    await logger.stop()
    const rotated = await readFile(join(dir, 'messages', 'group', '999.txt'), 'utf8')
    assert.ok(Buffer.byteLength(rotated) <= 4096, `rotated size ${Buffer.byteLength(rotated)}`)
    assert.match(rotated, /baris baru sesudah rotasi/)
    assert.match(rotated, /baris lama 1999/, 'tail preserved')
    assert.ok(!rotated.includes('baris lama 0 '), 'head dropped')
    assert.ok(logger.stats().rotations >= 1)

    // burst: many chats at once, bounds strict at rest
    const burst = createAutoLogMessages({ path: join(dir, 'burst.txt'), flushMs: 0, maxFiles: 3, maxTotalBytes: 2048, maxBytes: 1024 })
    for (let i = 0; i < 12; i++) {
        burst.log(msg(`${1000 + i}@g.us`, `b${i}`, { conversation: `burst ${i} ${'y'.repeat(80)}` }, { participant: '6281@s.whatsapp.net' }))
    }
    await burst.stop()
    const names = await readdir(join(dir, 'burst', 'group'))
    assert.ok(names.length <= 3, `maxFiles strict: ${names.length}`)
    let total = 0
    for (const name of names) total += (await stat(join(dir, 'burst', 'group', name))).size
    assert.ok(total <= 2048, `maxTotalBytes strict: ${total}`)
    await rm(dir, { recursive: true, force: true })
})

test('autoLog review fixes: toggle race replace/disable/enable/dispose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-logtoggle-'))
    const sock = fakeSock()
    installYowtechCompatibility(sock)
    const opts = { path: join(dir, 'messages.txt'), flushMs: 5 }
    sock.yowtech.autoLogMessages(opts)
    sock.ev.emit('messages.upsert', { messages: [msg('6281@s.whatsapp.net', 'a', { conversation: 'satu' })] })
    // replace before previous flush fires, then disable+enable rapidly
    sock.yowtech.autoLogMessages(opts)
    sock.ev.emit('messages.upsert', { messages: [msg('6281@s.whatsapp.net', 'b', { conversation: 'dua' })] })
    const disabling = sock.yowtech.autoLogMessages(false)
    sock.yowtech.autoLogMessages(opts)
    sock.ev.emit('messages.upsert', { messages: [msg('6281@s.whatsapp.net', 'c', { conversation: 'tiga' })] })
    await disabling
    const stopped = await sock.yowtech.autoLogMessages(false)
    assert.ok(stopped.written >= 1)
    const content = await readFile(join(dir, 'messages', 'private', '6281.txt'), 'utf8')
    for (const word of ['satu', 'dua', 'tiga']) {
        assert.equal(content.split(word).length - 1, 1, `${word} exactly once`)
    }
    const capturedToggle = sock.yowtech.autoLogMessages
    sock.yowtech.dispose()
    assert.equal(sock.ev.listenerCount('messages.upsert'), 0)
    // captured toggle after dispose must not resurrect a logger/listeners
    assert.equal(capturedToggle(opts), null)
    assert.equal(sock.ev.listenerCount('messages.upsert'), 0)
    await rm(dir, { recursive: true, force: true })
})

test('autoLog docs describe per-ID layout, bounds, unknown bucket', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
    const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
    assert.match(readme, /unknown\/<id>\.txt/)
    assert.match(readme, /maxFiles/)
    assert.match(readme, /logs\/messages\/group\/<groupId>\.txt/)
    assert.match(changelog, /bucket `unknown\/`/)
})

test('autolog listeners are lazy: nothing attached while disabled', async () => {
    const { EventEmitter } = await import('node:events')
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { installYowtechCompatibility } = await import('../lib/Socket/yowtech-compat.js')
    const features = await import('../lib/Utils/yowtech-features.js')
    assert.equal('autoLogScopePath' in features, false)
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-lazy-'))
    const sock = { ev: new EventEmitter(), sendMessage: async () => ({}) }
    installYowtechCompatibility(sock)
    const count = name => sock.ev.listenerCount(name)
    const baseUpsert = count('messages.upsert')
    assert.equal(count('messages.reaction'), 0)
    assert.equal(count('newsletter.reaction'), 0)
    sock.yowtech.autoLogMessages({ path: join(dir, 'messages.txt'), flushMs: 0 })
    assert.equal(count('messages.upsert'), baseUpsert + 1)
    sock.yowtech.autoLogMessagesV2Action({ dir: join(dir, 'actions'), flushMs: 0 })
    assert.equal(count('messages.reaction'), 1)
    assert.equal(count('newsletter.reaction'), 1)
    await sock.yowtech.autoLogMessages(false)
    await sock.yowtech.autoLogMessagesV2Action(false)
    assert.equal(count('messages.upsert'), baseUpsert)
    assert.equal(count('messages.reaction'), 0)
    assert.equal(count('newsletter.reaction'), 0)
    sock.yowtech.dispose()
    await rm(dir, { recursive: true, force: true })
})
