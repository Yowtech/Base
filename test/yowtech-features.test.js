import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import {
    createAutoLogMessages,
    createMediaCache,
    createMessageStore,
    createRateLimiter,
    createViewOnceAuto,
    describeDisconnect,
    formatAutoLogLine,
    wrapHandler
} from '../lib/Utils/yowtech-features.js'
import { useSqliteAuthState } from '../lib/Utils/use-sqlite-auth-state.js'
import { prepareWAMessageMedia } from '../lib/Utils/messages.js'

function createFakeSocket(extra = {}) {
    const ev = new EventEmitter()
    return {
        ev,
        sendMessage: async () => ({ key: { id: 'sent' } }),
        ...extra
    }
}

// 1. Auth anti-korup -------------------------------------------------------

test('sqlite auth health is redacted and snapshot is a safe VACUUM INTO backup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-auth-'))
    try {
        const dbPath = join(dir, 'auth.db')
        const auth = await useSqliteAuthState({ dbPath })
        auth.state.creds.registered = true
        auth.state.creds.me = { id: '628123456789@s.whatsapp.net', name: 'Dev' }
        await auth.saveCreds()
        await auth.state.keys.set({ 'pre-key': { 1: { public: Buffer.alloc(32), private: Buffer.alloc(32) } } })

        const health = await auth.health()
        assert.equal(health.ok, true)
        assert.equal(health.integrity, 'ok')
        assert.equal(health.journalMode, 'wal')
        assert.equal(health.synchronous, 'FULL')
        assert.deepEqual(health.counts, { creds: 1, keys: 1 })
        assert.equal(health.credsPresent, true)
        assert.equal(health.credsValid, true)
        assert.equal(health.registered, true)
        assert.equal(health.mePresent, true)
        // No secret material and no full JID anywhere in the report.
        assert.doesNotMatch(JSON.stringify(health), /628123456789|noiseKey|advSecretKey/)

        // Quote in the destination name exercises VACUUM INTO escaping.
        const snapPath = join(dir, "snap'backup.db")
        const snap = await auth.snapshot(snapPath)
        assert.equal(snap.path, snapPath)
        assert.ok(snap.bytes > 0)
        if (process.platform !== 'win32') {
            assert.equal((await stat(snapPath)).mode & 0o777, 0o600)
        }
        await assert.rejects(() => auth.snapshot(snapPath), /menolak menimpa/)
        await assert.rejects(() => auth.snapshot(dbPath), /tidak boleh sama/)

        // The snapshot is a usable auth database on its own.
        const restored = await useSqliteAuthState({ dbPath: snapPath })
        const restoredHealth = await restored.health()
        assert.equal(restoredHealth.ok, true)
        assert.equal(restoredHealth.mePresent, true)
        assert.deepEqual(restoredHealth.counts, { creds: 1, keys: 1 })
        await restored.close()
        await auth.close()

        const closedHealth = await auth.health()
        assert.equal(closedHealth.ok, false)
        assert.equal(closedHealth.closed, true)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite snapshot refuses :memory: and compat authHealth/snapshotAuth delegate', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-auth-'))
    try {
        const memory = await useSqliteAuthState({ dbPath: ':memory:' })
        await assert.rejects(() => memory.snapshot(join(dir, 'x.db')), /:memory:/)
        assert.equal((await memory.health()).storage, 'memory')
        await memory.close()

        const auth = await useSqliteAuthState({ dbPath: join(dir, 'auth.db') })
        await auth.saveCreds()
        const sock = createFakeSocket()
        installYowtechCompatibility(sock, { authState: auth })
        assert.equal((await sock.yowtech.authHealth()).integrity, 'ok')
        const snap = await sock.yowtech.snapshotAuth(join(dir, 'via-compat.db'))
        assert.ok(snap.bytes > 0)
        // Explicit argument wins / works without configured auth.
        const bare = createFakeSocket()
        installYowtechCompatibility(bare)
        assert.equal((await bare.yowtech.authHealth(auth)).source, 'sqlite')
        await assert.rejects(() => bare.yowtech.authHealth(), /memerlukan authState/)
        await assert.rejects(() => bare.yowtech.snapshotAuth(join(dir, 'no.db')), /snapshot\(\)/)
        // Creds-only fallback (config.auth shape): booleans, no JID leak.
        const credsOnly = await bare.yowtech.authHealth({ creds: auth.state.creds, keys: {} })
        assert.equal(credsOnly.source, 'creds-only')
        assert.equal(credsOnly.credsValid, true)
        sock.yowtech.dispose()
        bare.yowtech.dispose()
        await auth.close()
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

// 2. Rate limit per JID ----------------------------------------------------

test('rateLimit is a bounded fixed window per JID and resets cleanly', () => {
    const sock = createFakeSocket()
    installYowtechCompatibility(sock)
    const jid = '628123456789@s.whatsapp.net'
    const first = sock.yowtech.rateLimit(jid, { max: 2, windowMs: 60_000 })
    assert.deepEqual(
        { allowed: first.allowed, remaining: first.remaining, retryAfterMs: first.retryAfterMs },
        { allowed: true, remaining: 1, retryAfterMs: 0 }
    )
    assert.equal(sock.yowtech.rateLimit(jid, { max: 2, windowMs: 60_000 }).remaining, 0)
    const denied = sock.yowtech.rateLimit(jid, { max: 2, windowMs: 60_000 })
    assert.equal(denied.allowed, false)
    assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 60_000)
    assert.equal(denied.resetAt, first.resetAt)
    // Other JIDs have their own bucket.
    assert.equal(sock.yowtech.rateLimit('628999@s.whatsapp.net', { max: 2, windowMs: 60_000 }).allowed, true)
    assert.equal(sock.yowtech.rateLimitReset(jid), 1)
    assert.equal(sock.yowtech.rateLimit(jid, { max: 2, windowMs: 60_000 }).allowed, true)
    assert.ok(sock.yowtech.rateLimitReset() >= 2)
    assert.throws(() => sock.yowtech.rateLimit(''), TypeError)
    sock.yowtech.dispose()
    assert.equal(sock.yowtech, undefined)

    // Window expiry + entry cap eviction, with an injected clock.
    let now = 1_000
    const limiter = createRateLimiter({ maxEntries: 2, now: () => now })
    limiter.check('a@s.whatsapp.net', { max: 1, windowMs: 100 })
    assert.equal(limiter.check('a@s.whatsapp.net', { max: 1, windowMs: 100 }).allowed, false)
    now += 101
    assert.equal(limiter.check('a@s.whatsapp.net', { max: 1, windowMs: 100 }).allowed, true)
    limiter.check('b@s.whatsapp.net', { max: 1, windowMs: 100 })
    limiter.check('c@s.whatsapp.net', { max: 1, windowMs: 100 })
    assert.equal(limiter.stats().entries, 2)
})

// 3. Media cache dedup hash ------------------------------------------------

test('createMediaCache is a bounded LRU with TTL, byte cap, and copy isolation', () => {
    let now = 0
    const cache = createMediaCache({ maxEntries: 2, maxBytes: 10, ttlMs: 100, now: () => now })
    assert.equal(cache.set('a', Buffer.from('12345')), true)
    assert.equal(cache.set('b', Buffer.from('12345')), true)
    assert.equal(cache.get('a').toString(), '12345') // refresh a; b is now LRU
    cache.set('c', Buffer.from('xy'))
    assert.equal(cache.get('b'), undefined)
    assert.equal(cache.stats().evictions, 1)
    // Oversize values are never stored.
    assert.equal(cache.set('big', Buffer.alloc(11)), false)
    assert.equal(cache.get('big'), undefined)
    // Mutating a returned buffer does not corrupt the entry.
    const got = cache.get('a')
    got.fill(0)
    assert.equal(cache.get('a').toString(), '12345')
    now = 101
    assert.equal(cache.get('a'), undefined)
    assert.equal(cache.stats().entries, 0) // c expired too, pruned by stats
    cache.set('d', Buffer.from('z'))
    cache.clear()
    assert.equal(cache.stats().entries, 0)
    assert.throws(() => cache.set('x', 'not-bytes'), TypeError)
})

test('identical Buffer media uploads once per tenant via hash dedup', async () => {
    let uploads = 0
    const upload = async () => {
        uploads += 1
        return { mediaUrl: 'https://example.invalid/media', directPath: `/media/${uploads}` }
    }
    const mediaCache = createMediaCache()
    const bytes = Buffer.from('fake-jpeg-bytes-for-dedup')
    const message = caption => ({
        image: bytes,
        caption,
        jpegThumbnail: Buffer.from([1, 2, 3]),
        width: 1,
        height: 1,
        mimetype: 'image/jpeg'
    })
    const first = await prepareWAMessageMedia(message('satu'), { upload, mediaCache, tenantId: 'tenant-a' })
    assert.equal(uploads, 1)
    const second = await prepareWAMessageMedia(message('dua'), { upload, mediaCache, tenantId: 'tenant-a' })
    assert.equal(uploads, 1) // cache hit: no re-upload
    assert.equal(second.imageMessage.directPath, first.imageMessage.directPath)
    assert.equal(second.imageMessage.caption, 'dua') // caller fields still applied
    // Same bytes as a Uint8Array view hit the same entry.
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    await prepareWAMessageMedia({ ...message('tiga'), image: view }, { upload, mediaCache, tenantId: 'tenant-a' })
    assert.equal(uploads, 1)
    // Tenant isolation: another account must not reuse upload fields.
    await prepareWAMessageMedia(message('satu'), { upload, mediaCache, tenantId: 'tenant-b' })
    assert.equal(uploads, 2)
    // Different bytes upload again.
    await prepareWAMessageMedia(
        { ...message('lain'), image: Buffer.from('different-bytes') },
        { upload, mediaCache, tenantId: 'tenant-a' }
    )
    assert.equal(uploads, 3)
    // Without a mediaCache nothing is cached (unchanged default behaviour).
    await prepareWAMessageMedia(message('satu'), { upload })
    assert.equal(uploads, 4)
})

// 4. Reconnect diagnosis ---------------------------------------------------

test('describeDisconnect maps every known code plus unknown', () => {
    const expected = {
        401: ['loggedOut', false],
        403: ['forbidden', false],
        405: ['connectionFailure', false],
        408: ['connectionLost', true],
        411: ['multideviceMismatch', false],
        428: ['connectionClosed', true],
        440: ['connectionReplaced', false],
        500: ['badSession', false],
        503: ['unavailableService', true],
        515: ['restartRequired', true]
    }
    for (const [code, [name, shouldReconnect]] of Object.entries(expected)) {
        const info = describeDisconnect(Number(code))
        assert.equal(info.code, Number(code))
        assert.equal(info.name, name)
        assert.equal(info.shouldReconnect, shouldReconnect)
        assert.ok(info.action.length > 10)
    }
    const boom = describeDisconnect({ output: { statusCode: 401 }, message: 'logged out' })
    assert.equal(boom.name, 'loggedOut')
    assert.equal(boom.message, 'logged out')
    const update = describeDisconnect({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } })
    assert.equal(update.name, 'restartRequired')
    const unknown = describeDisconnect(999)
    assert.equal(unknown.name, 'unknown')
    assert.equal(unknown.code, 999)
    assert.equal(describeDisconnect(null).code, null)
})

test('lastDisconnect captures connection.update and dispose detaches it', () => {
    const sock = createFakeSocket()
    installYowtechCompatibility(sock)
    assert.equal(sock.yowtech.lastDisconnect(), null)
    sock.ev.emit('connection.update', { connection: 'open' })
    assert.equal(sock.yowtech.lastDisconnect(), null)
    const before = Date.now()
    sock.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 440 }, message: 'replaced' } }
    })
    const info = sock.yowtech.lastDisconnect()
    assert.equal(info.code, 440)
    assert.equal(info.name, 'connectionReplaced')
    assert.equal(info.shouldReconnect, false)
    assert.ok(info.at >= before)
    sock.yowtech.dispose()
    assert.equal(sock.ev.listenerCount('connection.update'), 0)
})

// 5. Plugin sandbox --------------------------------------------------------

test('wrapHandler isolates errors and timeouts without throwing', async () => {
    const ok = wrapHandler(async value => value * 2, { name: 'double' })
    assert.deepEqual(await ok(21), { ok: true, value: 42 })
    assert.equal(ok.handlerName, 'double')

    const seen = []
    const failing = wrapHandler(async () => { throw new Error('boom') }, {
        name: 'failing',
        onError: (error, info) => seen.push([error.message, info.name])
    })
    const failed = await failing()
    assert.equal(failed.ok, false)
    assert.equal(failed.timedOut, false)
    assert.equal(failed.error.message, 'boom')
    assert.deepEqual(seen, [['boom', 'failing']])

    const slow = wrapHandler(() => new Promise(resolve => setTimeout(() => resolve('late'), 200)), {
        name: 'slow',
        timeoutMs: 20
    })
    const timedOut = await slow()
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.timedOut, true)
    assert.equal(timedOut.error.code, 'YOWTECH_HANDLER_TIMEOUT')

    // Late rejection after a timeout is swallowed, not unhandled.
    const lateReject = wrapHandler(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('late boom')), 30)),
        { timeoutMs: 10 }
    )
    assert.equal((await lateReject()).timedOut, true)
    await new Promise(resolve => setTimeout(resolve, 60))

    const rethrowing = wrapHandler(async () => { throw new Error('again') }, { rethrow: true })
    await assert.rejects(() => rethrowing(), /again/)
    assert.throws(() => wrapHandler(null), TypeError)

    const sock = createFakeSocket()
    installYowtechCompatibility(sock)
    assert.equal(typeof sock.yowtech.wrapHandler, 'function')
    sock.yowtech.dispose()
})

// 6. LID-PN resolver publik ------------------------------------------------

test('sock.yowtech.resolveJid/resolveLid cover both directions', async () => {
    const sock = createFakeSocket({
        signalRepository: {
            lidMapping: {
                getPNForLID: async lid => (lid === '123456789012345@lid' ? '628123456789@s.whatsapp.net' : null),
                getLIDForPN: async pn => (pn === '628123456789@s.whatsapp.net' ? '123456789012345@lid' : null)
            }
        }
    })
    installYowtechCompatibility(sock)
    assert.equal(await sock.yowtech.resolveJid('123456789012345@lid'), '628123456789@s.whatsapp.net')
    assert.equal(await sock.yowtech.resolveJid('628123456789@s.whatsapp.net'), '628123456789@s.whatsapp.net')
    const message = { key: { remoteJid: '120363@g.us', participant: '123456789012345@lid', id: 'm1' } }
    assert.equal(await sock.yowtech.resolveJid(message), '628123456789@s.whatsapp.net')
    assert.equal(await sock.yowtech.resolveJid(message, '123456789012345@lid'), '628123456789@s.whatsapp.net')
    assert.equal(await sock.yowtech.resolveLid('628123456789@s.whatsapp.net'), '123456789012345@lid')
    assert.equal(await sock.yowtech.resolveLid('628123456789'), '123456789012345@lid')
    assert.equal(await sock.yowtech.resolveLid('123456789012345@lid'), '123456789012345@lid')
    assert.equal(await sock.yowtech.resolveLid('628000@s.whatsapp.net'), null)
    assert.equal(await sock.yowtech.resolveLid('bukan-jid'), null)
    sock.yowtech.dispose()
})

// 7. Message store ----------------------------------------------------------

test('createMessageStore is bounded per chat, per chat count, and by TTL', () => {
    let now = 0
    const store = createMessageStore({ maxPerChat: 2, maxChats: 2, ttlMs: 100, now: () => now })
    const msg = (chat, id) => ({ key: { remoteJid: chat, id }, message: { conversation: id } })
    assert.equal(store.add(msg('a@g.us', '1')), true)
    store.add(msg('a@g.us', '2'))
    store.add(msg('a@g.us', '3')) // evicts '1'
    assert.equal(store.get('a@g.us', '1'), undefined)
    assert.deepEqual(store.recent('a@g.us').map(m => m.key.id), ['2', '3'])
    assert.deepEqual(store.recent('a@g.us', 1).map(m => m.key.id), ['3'])
    store.add(msg('b@g.us', '1'))
    store.add(msg('c@g.us', '1')) // evicts oldest chat a@g.us
    assert.equal(store.get('a@g.us', '3'), undefined)
    assert.deepEqual(store.stats(), { chats: 2, messages: 2, maxPerChat: 2, maxChats: 2, ttlMs: 100 })
    assert.equal(store.add({ key: {} }), false)
    assert.equal(store.add('d@g.us', msg('ignored@g.us', '9')), true)
    assert.equal(store.get('d@g.us', '9').key.id, '9')
    now = 101
    assert.equal(store.get('b@g.us', '1'), undefined) // TTL expired
    assert.equal(store.clear(), 0) // everything expired by now
})

test('messageStore auto-capture is opt-in and getMessage serves retry content', () => {
    const message = {
        key: { remoteJid: '628123@s.whatsapp.net', id: 'm-1' },
        message: { conversation: 'halo' }
    }
    // Default: off, nothing retained.
    const off = createFakeSocket()
    installYowtechCompatibility(off)
    off.ev.emit('messages.upsert', { messages: [message] })
    assert.equal(off.yowtech.messageStore.stats().messages, 0)
    assert.equal(off.yowtech.getMessage(message.key), undefined)
    off.yowtech.dispose()

    // Opt-in via yowtechCompat.messageStore.
    const on = createFakeSocket()
    installYowtechCompatibility(on, { messageStore: { maxPerChat: 10 } })
    on.ev.emit('messages.upsert', { messages: [message] })
    assert.equal(on.yowtech.messageStore.stats().messages, 1)
    assert.deepEqual(on.yowtech.getMessage(message.key), { conversation: 'halo' })
    assert.equal(on.yowtech.messageStore.get('628123@s.whatsapp.net', 'm-1'), message)
    assert.deepEqual(on.yowtech.messageStore.recent('628123@s.whatsapp.net'), [message])
    on.yowtech.dispose()
    assert.equal(on.ev.listenerCount('messages.upsert'), 0)
})

// autoLogMessages
test("autoLogMessages format: text, media url, document, exclude, rotation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yowtech-log-"))
    const path = join(dir, "chat.txt")
    const logger = createAutoLogMessages({ path, maxBytes: 2048, flushMs: 0, exclude: ["skip@g.us"] })
    const base = { messageTimestamp: 1797840000 }
    assert.match(formatAutoLogLine({ ...base, key: { remoteJid: "123@g.us", participant: "6281@s.whatsapp.net" }, pushName: "Dev", message: { conversation: "halo" } }), /123 — Dev: halo$/)
    logger.log({ ...base, key: { remoteJid: "123@g.us", participant: "6281@s.whatsapp.net" }, pushName: "Dev", message: { imageMessage: { url: "https://mmg.whatsapp.net/x", caption: "foto" } } })
    logger.log({ ...base, key: { remoteJid: "123@g.us", fromMe: true }, message: { documentMessage: { fileName: "a.pdf", url: "https://mmg.whatsapp.net/y" } } })
    assert.equal(logger.log({ ...base, key: { remoteJid: "skip@g.us" }, message: { conversation: "x" } }), false)
    for (let i = 0; i < 60; i++) logger.log({ ...base, key: { remoteJid: "123@g.us", participant: "6281@s.whatsapp.net" }, pushName: "Dev", message: { conversation: `baris ${i} ${"x".repeat(40)}` } })
    await logger.stop()
    const groupFile = join(dir, "chat", "group", "123.txt")
    const content = await readFile(groupFile, "utf8")
    assert.ok((await stat(groupFile)).size <= 2048 + 200, "rotasi menjaga ukuran")
    assert.match(content, /baris 59/)
    assert.ok(!content.includes("skip"))
    assert.ok(logger.stats().rotations >= 1)
    const media = formatAutoLogLine({ ...base, key: { remoteJid: "1@s.whatsapp.net" }, message: { videoMessage: { url: "https://v" } } })
    assert.match(media, /\[video : https:\/\/v\]/)
})

// viewOnceAuto: whitelist-only, silent save, ext by format, 50MB-style prune
test("viewOnceAuto whitelist, save ext, prune oldest, dedupe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yowtech-vo-"))
    const vo = (id, jid, mime = "image/jpeg", participant) => ({
        key: { remoteJid: jid, id, ...(participant ? { participant } : {}) },
        message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: mime, viewOnce: true, mediaKey: Buffer.alloc(32), directPath: "/x" } } } }
    })
    assert.throws(() => createViewOnceAuto({ dir }), /whitelist wajib/)
    assert.throws(() => createViewOnceAuto({ dir, whitelist: [] }), /whitelist wajib/)
    let tick = 1797840000000
    const saver = createViewOnceAuto({
        dir, maxBytes: 2500, whitelist: ["628111", "999@g.us"], now: () => (tick += 1000),
        readViewOnce: async (sock, msg) => ({
            buffer: Buffer.alloc(1000, 7), type: "image",
            mimetype: msg.message.viewOnceMessageV2.message.imageMessage.mimetype, caption: "cap"
        })
    })
    // Not whitelisted + non-VO + own: ignored silently.
    assert.equal(await saver.handle(vo("a", "628222@s.whatsapp.net")), null)
    assert.equal(await saver.handle({ key: { remoteJid: "628111@s.whatsapp.net", id: "b" }, message: { conversation: "hi" } }), null)
    assert.equal(await saver.handle({ ...vo("c", "628111@s.whatsapp.net"), key: { remoteJid: "628111@s.whatsapp.net", id: "c", fromMe: true } }), null)
    // Whitelisted by bare number, by group, by participant.
    const first = await saver.handle(vo("1", "628111@s.whatsapp.net", "image/png"))
    assert.match(first.fileName, /^\d{8}-\d{6}-\d{3}\.png$/)
    assert.equal((await readFile(first.path)).length, 1000)
    await saver.handle(vo("2", "999@g.us", "video/mp4", "628333@s.whatsapp.net"))
    await saver.handle(vo("3", "888@g.us", "audio/ogg", "628111@s.whatsapp.net"))
    // Dedupe same id.
    assert.equal(await saver.handle(vo("3", "888@g.us", "audio/ogg", "628111@s.whatsapp.net")), null)
    await saver.flush()
    const files = await readdir(dir)
    const total = (await Promise.all(files.map(async f => (await stat(join(dir, f))).size))).reduce((a, b) => a + b, 0)
    assert.ok(total <= 2500, `folder ${total} <= cap`)
    assert.equal(files.length, 2, "tertua terhapus")
    assert.ok(files.some(f => f.endsWith(".ogg")), "terbaru disimpan")
    assert.equal(saver.stats().saved, 3)
    assert.ok(saver.stats().pruned >= 1)
    await saver.stop()
    await rm(dir, { recursive: true, force: true })
})

test("viewOnceAuto via sock.yowtech + yowtechCompat, notify only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yowtech-vo2-"))
    const sock = createFakeSocket()
    const events = []
    sock.ev.on("yowtech.viewonce", info => events.push(info))
    installYowtechCompatibility(sock, {
        viewOnceAuto: {
            dir, whitelist: ["628111@s.whatsapp.net"],
            readViewOnce: async () => ({ buffer: Buffer.from("img"), type: "image", mimetype: "image/jpeg" })
        }
    })
    const msg = {
        key: { remoteJid: "628111@s.whatsapp.net", id: "v1" },
        message: { viewOnceMessage: { message: { imageMessage: { mimetype: "image/jpeg", viewOnce: true } } } }
    }
    sock.ev.emit("messages.upsert", { type: "append", messages: [msg] }) // history: skip
    sock.ev.emit("messages.upsert", { type: "notify", messages: [{ ...msg, key: { ...msg.key, id: "v2" } }] })
    await new Promise(r => setTimeout(r, 50))
    assert.equal(events.length, 1)
    assert.match(events[0].fileName, /\.jpg$/)
    const stopped = await sock.yowtech.viewOnceAuto(false)
    assert.equal(stopped.saved, 1)
    sock.yowtech.dispose()
    await rm(dir, { recursive: true, force: true })
})

test("presenceDiary whitelist, summary jam aktif, bounded", async () => {
    const { createPresenceDiary } = await import("../lib/Utils/yowtech-features.js")
    assert.throws(() => createPresenceDiary({ whitelist: [] }), /whitelist wajib/)
    let clock = new Date(2026, 11, 21, 20, 0, 0).getTime()
    const diary = createPresenceDiary({ whitelist: ["628111"], maxEventsPerContact: 10, now: () => clock })
    diary.record({ id: "628999@s.whatsapp.net", presences: { "628999@s.whatsapp.net": { lastKnownPresence: "available" } } })
    diary.record({ id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "available", lastSeen: Math.floor(clock / 1000) } } })
    clock += 60_000
    diary.record({ id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "composing" } } })
    clock += 60_000
    diary.record({ id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "unavailable" } } })
    const s = diary.summary("628111")
    assert.equal(s.tracked, true)
    assert.equal(s.events, 3)
    assert.equal(s.online, 1)
    assert.equal(s.typing, 1)
    assert.equal(s.currentState, "unavailable")
    assert.equal(s.activeHours[20], 2)
    assert.equal(s.predictedActiveHour, 20)
    assert.ok(s.lastSeen > 0)
    assert.equal(diary.summary("628999").tracked, false)
    for (let i = 0; i < 20; i++) diary.record({ id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "available" } } })
    assert.equal(diary.summary("628111").events, 10)
    assert.equal(diary.stats().skipped, 1)
})

test("presenceDiary via sock.yowtech + yowtechCompat, default mati", () => {
    const sock = createFakeSocket()
    installYowtechCompatibility(sock)
    assert.throws(() => sock.yowtech.presenceSummary("628111"), /belum aktif/)
    sock.ev.emit("presence.update", { id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "available" } } })
    sock.yowtech.presenceDiary({ whitelist: ["628111@s.whatsapp.net"] })
    sock.ev.emit("presence.update", { id: "628111@s.whatsapp.net", presences: { "628111@s.whatsapp.net": { lastKnownPresence: "composing" } } })
    const s = sock.yowtech.presenceSummary("628111@s.whatsapp.net")
    assert.equal(s.events, 1)
    assert.equal(s.typing, 1)
    const stopped = sock.yowtech.presenceDiary(false)
    assert.equal(stopped.recorded, 1)
    sock.yowtech.dispose()
})
