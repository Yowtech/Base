import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    createStanzaDiffRecorder, createDownloadQueue, createDeviceWatcher,
    createReconnectBackoff, createEditHistory, createLogRotation, createCrashReport
} from "../lib/Utils/yowtech-whitelist2.js"

test("stanzaDiffRecorder diff vs baseline", () => {
    const r = createStanzaDiffRecorder()
    r.record({ tag: "message", attrs: { id: "1" }, content: [{ tag: "enc" }] })
    r.snapshot()
    assert.equal(r.diff().length, 0)
    r.record({ tag: "message", attrs: { id: "2", newattr: "x" }, content: [{ tag: "enc" }] })
    const d = r.diff()
    assert.equal(d.length, 1)
    assert.deepEqual(d[0].attrs, ["id", "newattr"])
})

test("downloadQueue concurrency cap", async () => {
    const q = createDownloadQueue({ maxConcurrent: 2, maxQueued: 10 })
    let running = 0, peak = 0
    const job = () => q.enqueue(async () => {
        running++; peak = Math.max(peak, running)
        await new Promise(r => setTimeout(r, 20)); running--; return 1
    })
    await Promise.all([job(), job(), job(), job(), job()])
    assert.equal(peak, 2)
    assert.equal(q.stats().done, 5)
})

test("deviceWatcher baseline then alert", () => {
    const seen = []
    const w = createDeviceWatcher({ onNewDevice: d => seen.push(d.id) })
    assert.deepEqual(w.check([{ id: "a" }]), [])
    assert.equal(w.check([{ id: "a" }, { id: "b" }]).length, 1)
    assert.deepEqual(seen, ["b"])
})

test("reconnectBackoff grows and resets after stable", () => {
    let t = 0
    const b = createReconnectBackoff({ baseMs: 1000, maxMs: 10000, jitterRatio: 0, stableMs: 5000, now: () => t })
    assert.equal(b.nextDelay(), 1000)
    assert.equal(b.nextDelay(), 2000)
    b.onOpen(); t += 6000; b.onClose()
    assert.equal(b.nextDelay(), 1000)
})

test("editHistory keeps versions", () => {
    const h = createEditHistory()
    h.handle({ key: { remoteJid: "1@g.us", id: "M1" }, message: { conversation: "halo" } })
    const r = h.handle({ key: { remoteJid: "1@g.us", id: "E1" }, message: { protocolMessage: {
        type: 14, key: { remoteJid: "1@g.us", id: "M1" }, editedMessage: { conversation: "halo edit" } } } })
    assert.equal(r.versions.length, 2)
    assert.equal(h.history("1@g.us", "M1")[1].text, "halo edit")
})

test("logRotation rotates and gzips", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yowlog-"))
    const path = join(dir, "bot.log")
    const log = createLogRotation({ path, maxBytes: 1024, maxArchives: 2 })
    for (let i = 0; i < 40; i++) await log.write("x".repeat(100))
    await log.flush()
    const files = await readdir(dir)
    assert.ok(files.some(f => f.endsWith(".gz")), files.join(","))
    assert.ok(log.stats().rotations >= 1)
})

test("crashReport redacts jids/numbers", () => {
    const c = createCrashReport()
    const entry = c.report(new Error("gagal ke 6281234567890@s.whatsapp.net"), { attempts: 3 })
    assert.ok(!entry.message.includes("6281234567890"))
    assert.equal(entry.context.attempts, 3)
})
