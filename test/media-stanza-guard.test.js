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
