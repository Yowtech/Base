import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMediaSizeGuard, createStanzaSizeMonitor, MediaSizeGuardError } from "../lib/Utils/yowtech-whitelist2.js"
import { installYowtechCompatibility } from "../lib/Socket/yowtech-compat.js"

test("mediaSizeGuard rejects oversize download/upload, passes under limit", async () => {
    const g = createMediaSizeGuard({ maxBytes: 1024 })
    assert.deepEqual(g.assertDownload({ message: { videoMessage: { fileLength: 512 } } }), { bytes: 512, kind: "video" })
    assert.throws(
        () => g.assertDownload({ message: { documentMessage: { fileLength: 2048 } } }),
        err => err instanceof MediaSizeGuardError && err.code === "MEDIA_SIZE_GUARD" && err.direction === "download"
    )
    assert.equal(await g.assertUpload(Buffer.alloc(100)), 100)
    await assert.rejects(() => g.assertUpload(Buffer.alloc(2048)), MediaSizeGuardError)
    assert.equal(g.stats().rejected, 2)
    g.stop()
    // stopped = disabled: no rejection
    assert.equal(g.assertDownload({ message: { videoMessage: { fileLength: 999999 } } }), null)
})

test("mediaSizeGuard wraps waUploadToServer and restores on stop", async () => {
    const calls = []
    const original = async (filePath) => { calls.push(filePath); return { ok: true } }
    const sock = { waUploadToServer: original }
    const g = createMediaSizeGuard({ maxUploadBytes: 1024, sock })
    assert.notEqual(sock.waUploadToServer, original)
    const dir = await mkdtemp(join(tmpdir(), "yowguard-"))
    const bigPath = join(dir, "big.bin"); await writeFile(bigPath, Buffer.alloc(2048))
    await assert.rejects(() => sock.waUploadToServer(bigPath), MediaSizeGuardError)
    assert.equal(calls.length, 0)
    const smallPath = join(dir, "small.bin"); await writeFile(smallPath, Buffer.alloc(10))
    assert.deepEqual(await sock.waUploadToServer(smallPath), { ok: true })
    g.stop()
    assert.equal(sock.waUploadToServer, original)
})

test("stanzaSizeMonitor counts oversize only, bounded, no bodies stored", () => {
    const seen = []
    const m = createStanzaSizeMonitor({ maxBytes: 256, maxOversize: 2, onOversize: r => seen.push(r) })
    assert.equal(m.observe({ tag: "iq", attrs: { id: "1" }, content: [] }).oversize, false)
    const big = { tag: "message", attrs: { id: "2" }, content: [{ tag: "enc", content: Buffer.alloc(1000) }] }
    assert.equal(m.observe(big).oversize, true)
    m.observe(big); m.observe(big)
    assert.equal(m.stats().oversize, 3)
    assert.equal(m.oversize().length, 2)
    assert.equal(seen.length, 3)
    assert.ok(!JSON.stringify(m.oversize()).includes("enc"))
    m.stop()
    assert.equal(m.observe(big), null)
})

test("stanzaSizeMonitor wraps sendNode and restores on stop", () => {
    const sent = []
    const original = frame => { sent.push(frame.tag); return "sent" }
    const sock = { sendNode: original }
    const m = createStanzaSizeMonitor({ maxBytes: 256, sock })
    assert.equal(sock.sendNode({ tag: "iq", attrs: {}, content: [] }), "sent")
    assert.equal(m.stats().observed, 1)
    m.stop()
    assert.equal(sock.sendNode, original)
})

test("compat: both systems default OFF, opt-in via yowtechCompat and toggle", async () => {
    const listeners = new Map()
    const sock = {
        sendMessage: async () => ({}),
        ev: {
            on: (name, fn) => listeners.set(name, fn),
            off: name => listeners.delete(name),
            emit: () => {}
        },
        waUploadToServer: async () => ({ ok: true }),
        sendNode: () => "sent"
    }
    const originalUpload = sock.waUploadToServer
    const originalSendNode = sock.sendNode
    installYowtechCompatibility(sock, {})
    // disabled: zero wrapping/behavior change
    assert.equal(sock.waUploadToServer, originalUpload)
    assert.equal(sock.sendNode, originalSendNode)
    const guard = sock.yowtech.mediaSizeGuard({ maxBytes: 1024 })
    assert.notEqual(sock.waUploadToServer, originalUpload)
    assert.throws(() => guard.check(2048), MediaSizeGuardError)
    sock.yowtech.mediaSizeGuard(false)
    assert.equal(sock.waUploadToServer, originalUpload)
    const monitor = sock.yowtech.stanzaSizeMonitor({ maxBytes: 256 })
    sock.sendNode({ tag: "iq", attrs: {}, content: [Buffer.alloc(1000)] })
    assert.equal(monitor.stats().observed, 1)
    sock.yowtech.dispose()
    assert.equal(sock.sendNode, originalSendNode)
})

test("mediaSizeGuard strict: invalid declarations rejected, plain Long parsed, ptv covered", async () => {
    const g = createMediaSizeGuard({ maxBytes: 1024 })
    for (const bad of [false, "", undefined, NaN, { low: "x", high: 0 }]) {
        assert.throws(
            () => g.assertDownload({ message: { imageMessage: { fileLength: bad } } }),
            err => err instanceof MediaSizeGuardError && err.code === "MEDIA_SIZE_GUARD_INVALID"
        )
    }
    // plain Long {low,high}: 2048 -> oversize; 512 -> ok
    assert.throws(() => g.assertDownload({ message: { videoMessage: { fileLength: { low: 2048, high: 0 } } } }), MediaSizeGuardError)
    assert.deepEqual(g.assertDownload({ message: { ptvMessage: { fileLength: 512 } } }), { bytes: 512, kind: "ptv" })
    assert.throws(() => g.assertDownload({ message: { ptvMessage: { fileLength: 4096 } } }), MediaSizeGuardError)
    assert.throws(() => g.check(NaN), MediaSizeGuardError)
    // non-media message: no-op
    assert.equal(g.assertDownload({ message: { conversation: "hi" } }), null)
    g.stop()
    const lax = createMediaSizeGuard({ maxBytes: 1024, strict: false })
    assert.equal(lax.assertDownload({ message: { imageMessage: {} } }), null)
    lax.stop()
})

test("mediaSizeGuard upload fail-closed on stat failure, failOpen opts out", async () => {
    const g = createMediaSizeGuard({ maxBytes: 1024 })
    await assert.rejects(() => g.assertUpload("/nonexistent/path/file.bin"),
        err => err instanceof MediaSizeGuardError && err.code === "MEDIA_SIZE_GUARD_INVALID")
    await assert.rejects(() => g.assertUpload({}), MediaSizeGuardError)
    g.stop()
    const open = createMediaSizeGuard({ maxBytes: 1024, failOpen: true })
    assert.equal(await open.assertUpload("/nonexistent/path/file.bin"), null)
    open.stop()
})

test("mediaSizeGuard wraps sock.downloadMediaMessage with cap, restores on stop", async () => {
    const seen = []
    const original = async (message, type, options) => { seen.push(options); return Buffer.alloc(10) }
    const sock = { downloadMediaMessage: original }
    const g = createMediaSizeGuard({ maxDownloadBytes: 1024, sock })
    assert.notEqual(sock.downloadMediaMessage, original)
    await assert.rejects(
        () => sock.downloadMediaMessage({ message: { videoMessage: { fileLength: 4096 } } }, "buffer", {}),
        MediaSizeGuardError
    )
    assert.equal(seen.length, 0)
    await sock.downloadMediaMessage({ message: { videoMessage: { fileLength: 512 } } }, "buffer", { maxBytes: 999999 })
    assert.equal(seen[0].maxBytes, 1024) // guard cap wins over larger caller cap
    g.stop()
    assert.equal(sock.downloadMediaMessage, original)
})

test("stanzaSizeMonitor incoming frames, >500 children, early-exit", async () => {
    const { EventEmitter } = await import("node:events")
    const ws = new EventEmitter()
    const sock = { ws, sendNode: () => "sent", ev: { emit: () => {} } }
    const m = createStanzaSizeMonitor({ maxBytes: 256, sock })
    const big = { tag: "message", attrs: { id: "9" }, content: [{ tag: "enc", content: Buffer.alloc(1000) }] }
    ws.emit("frame", big)
    ws.emit("frame", new Uint8Array([1, 2, 3])) // raw frame ignored
    assert.equal(m.stats().byDirection.in.observed, 1)
    assert.equal(m.stats().byDirection.in.oversize, 1)
    assert.equal(m.oversize()[0].direction, "in")
    // >500 children: old slice(0,500) undercounted; now detected
    const many = { tag: "iq", attrs: {}, content: Array.from({ length: 600 }, () => ({ tag: "item", content: Buffer.alloc(10) })) }
    const r = m.observe(many)
    assert.equal(r.oversize, true)
    assert.equal(r.estimated, true)
    // early-exit: huge tree returns truncated without walking everything
    const huge = { tag: "iq", attrs: {}, content: Array.from({ length: 5000 }, () => ({ tag: "item", content: Buffer.alloc(100) })) }
    const r2 = m.observe(huge)
    assert.equal(r2.oversize, true)
    assert.equal(r2.truncated, true)
    assert.ok(r2.bytes < 5000 * 100)
    m.stop()
    ws.emit("frame", big)
    assert.equal(m.stats().byDirection.in.observed, 1) // listener removed
})

test("mediaSizeGuard stream mode capped mid-stream, buffer unchanged", async () => {
    const { Readable } = await import("node:stream")
    const msg = { message: { videoMessage: { fileLength: 512 } } }
    // declared small, actual stream oversize: cap must error while flowing
    const g = createMediaSizeGuard({
        maxDownloadBytes: 1024,
        downloadImpl: async () => Readable.from([Buffer.alloc(600), Buffer.alloc(600), Buffer.alloc(600)])
    })
    const stream = await g.download(msg, "stream", {})
    await assert.rejects(async () => { for await (const _ of stream) {} }, MediaSizeGuardError)
    assert.equal(g.stats().rejected, 1)
    g.stop()
    // under limit stream passes intact; wrapped sock path also capped
    const sock = { downloadMediaMessage: async () => Readable.from([Buffer.alloc(2000)]) }
    const g2 = createMediaSizeGuard({ maxDownloadBytes: 1024, sock })
    const s2 = await sock.downloadMediaMessage(msg, "stream", {})
    await assert.rejects(async () => { for await (const _ of s2) {} }, MediaSizeGuardError)
    g2.stop()
})

test("stanzaSizeMonitor work bounded against adversarial stanza", () => {
    const m = createStanzaSizeMonitor({ maxBytes: 1024 * 1024, maxWork: 512 })
    // 200k tiny children + huge attr map: must not walk it all
    const evil = {
        tag: "iq",
        attrs: Object.fromEntries(Array.from({ length: 50000 }, (_, i) => [`a${i}`, "x".repeat(100)])),
        content: Array.from({ length: 200000 }, () => ({ tag: "i", attrs: {}, content: [] }))
    }
    const start = Date.now()
    const r = m.observe(evil)
    assert.ok(Date.now() - start < 1000, "estimate work must be bounded")
    assert.equal(r.truncated, true)
    assert.equal(r.oversize, true) // work-truncated reported, not silently passed
    m.stop()
})

test("stanzaSizeMonitor wired to real socket send/receive points, deduped", async () => {
    const { createServer } = await import("node:http")
    const { makeSocket } = await import("../lib/Socket/socket.js")
    const server = createServer()
    server.on("upgrade", () => {})
    await new Promise(r => server.listen(0, "127.0.0.1", r))
    const { port } = server.address()
    const logger = { level: "silent", debug() {}, info() {}, trace() {}, error() {}, warn() {}, child() { return this } }
    const sock = makeSocket({
        waWebSocketUrl: `ws://127.0.0.1:${port}/ws/chat`,
        connectTimeoutMs: 60_000, keepAliveIntervalMs: 60_000, defaultQueryTimeoutMs: 100,
        browser: ["Yowtech", "Chrome", "1"], logger, printQRInTerminal: false,
        shouldSyncHistoryMessage: () => true,
        transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
        auth: {
            creds: { me: { id: "15550000001:1@s.whatsapp.net", name: "me" } },
            keys: { get: async () => ({}), set: async () => {}, clear: async () => {} }
        },
        makeSignalRepository: () => ({ close() {}, lidMapping: { storeLIDPNMappings: async () => {} } })
    })
    try {
        const m = createStanzaSizeMonitor({ maxBytes: 256, sock })
        const big = { tag: "message", attrs: { id: "in1" }, content: [{ tag: "enc", attrs: {}, content: Buffer.alloc(1000) }] }
        // exact emitter onMessageReceived uses for decoded incoming stanzas
        sock.ws.emit("frame", big)
        assert.equal(m.stats().byDirection.in.observed, 1)
        assert.equal(m.stats().byDirection.in.oversize, 1)
        // outgoing through real sendNode closure (wrap + ev hook deduped to one)
        const out = { tag: "iq", attrs: { id: "out1", type: "get", xmlns: "w:p" }, content: [{ tag: "ping", attrs: {}, content: Buffer.alloc(1000) }] }
        await sock.sendNode(out).catch(() => {}) // socket not open; hook fires before send
        assert.equal(m.stats().byDirection.out.observed, 1)
        assert.equal(m.stats().byDirection.out.oversize, 1)
        m.stop()
        assert.equal(sock.ev.__yowtechStanzaMonitor, undefined)
    } finally {
        await sock.end(new Error("test end")).catch(() => {})
        server.close()
    }
})
