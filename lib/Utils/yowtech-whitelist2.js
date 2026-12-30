// Yowtech whitelist wave 2 (opt-in, bounded, non-breaking).
// Factories are pure/local until installYowtechCompatibility wires them;
// nothing runs by default and nothing sends chat on its own.

import { createHash } from "node:crypto"
import { appendFile, mkdir, readdir, rename, stat, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gzip } from "node:zlib"
import { Transform } from "node:stream"
import { promisify } from "node:util"

const gzipAsync = promisify(gzip)

function boundedInteger(value, field, { min, max, fallback }) {
    if (value === undefined || value === null) return fallback
    const number = Number(value)
    if (!Number.isFinite(number)) throw new TypeError(`${field} harus berupa angka`)
    return Math.min(max, Math.max(min, Math.trunc(number)))
}
function assertOptions(options, field) {
    if (options === undefined || options === null) return {}
    if (typeof options !== "object" || Array.isArray(options)) throw new TypeError(`${field} harus berupa object`)
    return options
}
function evict(map, cap) { while (map.size > cap) map.delete(map.keys().next().value) }
function unwrap(message) {
    let current = message?.message || message || {}
    for (let d = 0; d < 5; d++) {
        const w = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message
        if (!w) break
        current = w
    }
    return current
}
function textOf(message) {
    const c = unwrap(message)
    const text = c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption ||
        c.videoMessage?.caption || c.documentMessage?.caption || ""
    return typeof text === "string" ? text.slice(0, 100000) : ""
}

// 1. Stanza diff recorder ---------------------------------------------------
/** Records the shape (tag + attr names + child tags, no values) of binary
 * nodes fed via record(node), keyed by tag. diff() reports shapes seen
 * after a baseline snapshot: new tags/attrs/children = protocol change. */
export function createStanzaDiffRecorder(options = {}) {
    const opts = assertOptions(options, "stanzaDiffRecorder options")
    const maxTags = boundedInteger(opts.maxTags, "maxTags", { min: 1, max: 10000, fallback: 500 })
    const maxShapesPerTag = boundedInteger(opts.maxShapesPerTag, "maxShapesPerTag", { min: 1, max: 1000, fallback: 50 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const shapes = new Map() // tag -> Map(hash -> {attrs, children, count, firstSeen, lastSeen})
    let baseline = null, recorded = 0, stopped = false
    function shapeOf(node) {
        const attrs = Object.keys(node?.attrs || {}).sort()
        const children = (Array.isArray(node?.content) ? node.content : [])
            .map(c => (c && typeof c === "object" && typeof c.tag === "string" ? c.tag : "?")).sort()
        return { attrs, children }
    }
    return {
        record(node) {
            if (stopped || !node || typeof node.tag !== "string" || !node.tag) return null
            const tag = node.tag.slice(0, 128)
            const shape = shapeOf(node)
            const hash = createHash("sha256").update(JSON.stringify(shape)).digest("hex").slice(0, 16)
            if (!shapes.has(tag)) { shapes.set(tag, new Map()); evict(shapes, maxTags) }
            const perTag = shapes.get(tag)
            const existing = perTag.get(hash)
            if (existing) { existing.count += 1; existing.lastSeen = now() }
            else {
                perTag.set(hash, { ...shape, count: 1, firstSeen: now(), lastSeen: now() })
                evict(perTag, maxShapesPerTag)
            }
            recorded += 1
            return { tag, hash, isNew: !existing }
        },
        snapshot() {
            baseline = new Map([...shapes].map(([tag, perTag]) => [tag, new Set(perTag.keys())]))
            return { tags: baseline.size, at: now() }
        },
        diff() {
            if (!baseline) throw new TypeError("stanzaDiffRecorder: panggil snapshot() dulu sebagai baseline")
            const changes = []
            for (const [tag, perTag] of shapes) {
                const known = baseline.get(tag)
                for (const [hash, shape] of perTag) {
                    if (!known?.has(hash)) changes.push({ tag, hash, attrs: shape.attrs, children: shape.children, count: shape.count, firstSeen: shape.firstSeen })
                }
            }
            return changes
        },
        list() {
            return [...shapes].map(([tag, perTag]) => ({
                tag, shapes: [...perTag].map(([hash, s]) => ({ hash, attrs: s.attrs, children: s.children, count: s.count }))
            }))
        },
        stats() { return { recorded, tags: shapes.size, hasBaseline: Boolean(baseline), stopped } },
        stop() { stopped = true }
    }
}

// 2. Download queue ---------------------------------------------------------
/** Bounded concurrency queue for download jobs: enqueue(fn, {label})
 * returns a promise; at most maxConcurrent run at once, queue capped. */
export function createDownloadQueue(options = {}) {
    const opts = assertOptions(options, "downloadQueue options")
    const maxConcurrent = boundedInteger(opts.maxConcurrent, "maxConcurrent", { min: 1, max: 32, fallback: 3 })
    const maxQueued = boundedInteger(opts.maxQueued, "maxQueued", { min: 1, max: 10000, fallback: 100 })
    const queue = []
    let running = 0, done = 0, failed = 0, stopped = false
    function pump() {
        while (!stopped && running < maxConcurrent && queue.length) {
            const job = queue.shift()
            running += 1
            Promise.resolve().then(job.fn).then(
                value => { done += 1; job.resolve(value) },
                error => { failed += 1; job.reject(error) }
            ).finally(() => { running -= 1; pump() })
        }
    }
    return {
        enqueue(fn, { label } = {}) {
            if (stopped) return Promise.reject(new Error("downloadQueue sudah stop"))
            if (typeof fn !== "function") return Promise.reject(new TypeError("downloadQueue.enqueue memerlukan fungsi"))
            if (queue.length >= maxQueued) return Promise.reject(new Error(`downloadQueue penuh (maks ${maxQueued} antre)`))
            return new Promise((resolve, reject) => {
                queue.push({ fn, label: typeof label === "string" ? label.slice(0, 128) : undefined, resolve, reject })
                pump()
            })
        },
        pending() { return queue.map(j => j.label).filter(Boolean) },
        stats() { return { running, queued: queue.length, done, failed, maxConcurrent, stopped } },
        stop() {
            stopped = true
            while (queue.length) queue.shift().reject(new Error("downloadQueue di-stop"))
        }
    }
}

// 3. Device watcher ---------------------------------------------------------
/** Watches the account's device list (fed via check(devices) or polled
 * through opts.fetchDevices). First check is the baseline; a device id
 * not in the baseline emits yowtech.device-new and calls onNewDevice. */
export function createDeviceWatcher(options = {}) {
    const opts = assertOptions(options, "deviceWatcher options")
    const maxKnown = boundedInteger(opts.maxKnown, "maxKnown", { min: 1, max: 1000, fallback: 100 })
    const sock = opts.sock || null
    const onNewDevice = typeof opts.onNewDevice === "function" ? opts.onNewDevice : null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const known = new Map()
    let baselineDone = false, checks = 0, alerts = 0, stopped = false
    const idOf = d => String(typeof d === "string" ? d : d?.id ?? d?.device ?? "").slice(0, 128)
    return {
        check(devices) {
            if (stopped || !Array.isArray(devices)) return []
            checks += 1
            const fresh = []
            for (const device of devices.slice(0, maxKnown)) {
                const id = idOf(device)
                if (!id) continue
                if (!known.has(id)) {
                    known.set(id, { id, firstSeen: now(), info: typeof device === "object" ? device : undefined })
                    evict(known, maxKnown)
                    if (baselineDone) fresh.push(known.get(id))
                }
            }
            if (!baselineDone) { baselineDone = true; return [] }
            for (const device of fresh) {
                alerts += 1
                try { sock?.ev?.emit?.("yowtech.device-new", device) } catch {}
                try { onNewDevice?.(device) } catch {}
            }
            return fresh
        },
        async poll() {
            if (typeof opts.fetchDevices !== "function") {
                throw new TypeError("deviceWatcher.poll memerlukan options.fetchDevices")
            }
            return this.check(await opts.fetchDevices())
        },
        known() { return [...known.values()] },
        stats() { return { checks, alerts, known: known.size, baselineDone, stopped } },
        stop() { stopped = true }
    }
}

// 4. Reconnect backoff ------------------------------------------------------
/** Adaptive reconnect delay: exponential backoff with jitter, resets
 * after a connection stays open past stableMs. nextDelay() is pure math;
 * wiring decides when to reconnect. */
export function createReconnectBackoff(options = {}) {
    const opts = assertOptions(options, "reconnectBackoff options")
    const baseMs = boundedInteger(opts.baseMs, "baseMs", { min: 100, max: 600000, fallback: 2000 })
    const maxMs = boundedInteger(opts.maxMs, "maxMs", { min: baseMs, max: 3600000, fallback: 120000 })
    const factor = Math.min(10, Math.max(1, Number(opts.factor) || 2))
    const jitterRatio = Math.min(1, Math.max(0, Number(opts.jitterRatio ?? 0.3)))
    const stableMs = boundedInteger(opts.stableMs, "stableMs", { min: 0, max: 3600000, fallback: 60000 })
    const random = typeof opts.random === "function" ? opts.random : Math.random
    const now = typeof opts.now === "function" ? opts.now : Date.now
    let attempts = 0, openedAt = null, stopped = false
    return {
        nextDelay() {
            if (stopped) return null
            const raw = Math.min(maxMs, baseMs * factor ** attempts)
            attempts += 1
            const jitter = raw * jitterRatio * (random() * 2 - 1)
            return Math.max(0, Math.round(raw + jitter))
        },
        onOpen() { if (!stopped) openedAt = now() },
        onClose() {
            if (stopped) return attempts
            if (openedAt !== null && now() - openedAt >= stableMs) attempts = 0
            openedAt = null
            return attempts
        },
        reset() { attempts = 0; openedAt = null },
        stats() { return { attempts, baseMs, maxMs, factor, stopped } },
        stop() { stopped = true }
    }
}

// 4b. Reconnect manager -----------------------------------------------------
/** Opt-in reconnect wiring on top of createReconnectBackoff: subscribes
 * to sock.ev 'connection.update' (when a sock is given) and schedules
 * the caller's reconnect() after a backoff+jitter delay. The library
 * cannot recreate the caller's socket, so reconnect() is required and
 * owns building the new socket (typically makeWASocket again + rewire).
 *
 * Guards against reconnect loops:
 *  - fatal disconnect codes (401/403/405/411/440/500, mirroring
 *    describeDisconnect's shouldReconnect=false set) never schedule;
 *  - maxAttempts bounds one disconnect streak (reset after a connection
 *    stays open past stableMs);
 *  - a circuit breaker trips after `circuitBreakerThreshold`
 *    consecutive 408 (connectionLost/timeout) closes: the next attempt
 *    is delayed by circuitBreakerCooldownMs as a half-open probe, and
 *    duplicate close events while an attempt is pending are ignored;
 *  - stop() is terminal for the instance: it clears the pending timer,
 *    unsubscribes, and every later update/schedule is a no-op. Recreate
 *    via sock.yowtech.reconnectManager({...}) to re-enable.
 */
const RECONNECT_FATAL_CODES = new Set([401, 403, 405, 411, 440, 500])
function disconnectCodeOf(update) {
    const candidates = [
        update?.lastDisconnect?.error?.output?.statusCode,
        update?.lastDisconnect?.error?.output?.payload?.statusCode,
        update?.lastDisconnect?.error?.statusCode,
        update?.error?.output?.statusCode,
        update?.error?.statusCode,
        update?.statusCode,
        update?.code
    ]
    for (const candidate of candidates) {
        if (typeof candidate === "number" && Number.isFinite(candidate)) return Math.trunc(candidate)
        if (typeof candidate === "string" && /^\d{3}$/.test(candidate.trim())) return Number(candidate.trim())
    }
    return null
}
export function createReconnectManager(options = {}) {
    const opts = assertOptions(options, "reconnectManager options")
    if (typeof opts.reconnect !== "function") {
        throw new TypeError(
            "reconnectManager memerlukan options.reconnect (fungsi pembuat socket baru); " +
            "library tidak bisa membuat ulang socket caller sendiri")
    }
    const sock = opts.sock || null
    const reconnect = opts.reconnect
    const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const setTimer = typeof opts.setTimeoutFn === "function" ? opts.setTimeoutFn : setTimeout
    const clearTimer = typeof opts.clearTimeoutFn === "function" ? opts.clearTimeoutFn : clearTimeout
    const maxAttempts = boundedInteger(opts.maxAttempts, "maxAttempts", { min: 1, max: 1000, fallback: 10 })
    const breakerThreshold = boundedInteger(
        opts.circuitBreakerThreshold, "circuitBreakerThreshold", { min: 1, max: 100, fallback: 5 })
    const breakerCooldownMs = boundedInteger(
        opts.circuitBreakerCooldownMs, "circuitBreakerCooldownMs", { min: 0, max: 3600000, fallback: 300000 })
    const stableMs = boundedInteger(opts.stableMs, "stableMs", { min: 0, max: 3600000, fallback: 60000 })
    const backoff = createReconnectBackoff({ ...opts, stableMs, now })
    let stopped = false
    let timer = null
    let attempts = 0          // attempts scheduled in the current streak
    let consecutive408 = 0
    let breakerOpenUntil = 0
    let openedAt = null
    let totalScheduled = 0
    let totalReconnects = 0
    let lastDecision = null
    const decide = (action, extra = {}) => {
        lastDecision = { action, at: now(), attempts, consecutive408, ...extra }
        try { onEvent?.({ ...lastDecision }) } catch { /* listener errors are not reconnect errors */ }
        try { sock?.ev?.emit?.("yowtech.reconnect", { ...lastDecision }) } catch { /* optional event */ }
        return { ...lastDecision }
    }
    const schedule = (delayMs, reason, code) => {
        if (stopped) return decide("stopped", { code })
        if (timer !== null) return decide("already-scheduled", { code })
        attempts += 1
        totalScheduled += 1
        const decision = decide("scheduled", { code, delayMs, reason })
        timer = setTimer(() => {
            timer = null
            if (stopped) return
            totalReconnects += 1
            decide("reconnecting", { code, reason })
            Promise.resolve()
                // The manager is passed so the caller can feed the new
                // socket's connection.update events back into the same
                // streak/breaker state: newSock.ev.on('connection.update',
                // u => manager.handleConnectionUpdate(u)).
                .then(() => reconnect({ attempt: attempts, code, reason, manager: api }))
                .catch(error => {
                    decide("reconnect-failed", { code, error: String(error?.message || error) })
                    // A reconnect() that throws produced no socket and
                    // no close event will follow; schedule the next
                    // attempt through the same bounded path.
                    if (!stopped && attempts < maxAttempts) {
                        const delay = backoff.nextDelay()
                        if (delay !== null) schedule(delay, "reconnect-failed", code)
                    } else if (!stopped) {
                        decide("exhausted", { code })
                    }
                })
        }, delayMs)
        timer?.unref?.()
        return decision
    }
    const handleConnectionUpdate = update => {
        if (stopped) return decide("stopped")
        if (!update || typeof update !== "object") return null
        if (update.connection === "open") {
            openedAt = now()
            backoff.onOpen()
            return decide("open")
        }
        if (update.connection !== "close" && !update.lastDisconnect) return null
        const code = disconnectCodeOf(update)
        // A connection that stayed open past stableMs proves the streak
        // is over; reset attempts/breaker before judging this close.
        if (openedAt !== null && now() - openedAt >= stableMs) {
            attempts = 0
            consecutive408 = 0
            breakerOpenUntil = 0
            backoff.reset()
        }
        openedAt = null
        backoff.onClose()
        if (code !== null && RECONNECT_FATAL_CODES.has(code)) {
            return decide("fatal", { code })
        }
        if (timer !== null) return decide("already-scheduled", { code })
        if (attempts >= maxAttempts) return decide("exhausted", { code })
        if (code === 408) {
            consecutive408 += 1
            if (consecutive408 >= breakerThreshold) {
                breakerOpenUntil = now() + breakerCooldownMs
                return schedule(breakerCooldownMs, "circuit-breaker-cooldown", code)
            }
        } else if (code !== null) {
            consecutive408 = 0
        }
        const delay = backoff.nextDelay()
        if (delay === null) return decide("stopped", { code })
        return schedule(delay, "backoff", code)
    }
    if (sock?.ev?.on) sock.ev.on("connection.update", handleConnectionUpdate)
    const api = {
        handleConnectionUpdate,
        stats() {
            return {
                attempts, maxAttempts, consecutive408,
                breakerOpen: breakerOpenUntil > now(), breakerOpenUntil,
                pending: timer !== null, totalScheduled, totalReconnects,
                stopped, lastDecision: lastDecision ? { ...lastDecision } : null,
                backoff: backoff.stats()
            }
        },
        reset() {
            if (stopped) return this.stats()
            attempts = 0
            consecutive408 = 0
            breakerOpenUntil = 0
            backoff.reset()
            return this.stats()
        },
        stop() {
            stopped = true
            if (timer !== null) { clearTimer(timer); timer = null }
            backoff.stop()
            sock?.ev?.off?.("connection.update", handleConnectionUpdate)
            return this.stats()
        }
    }
    return api
}

// 5. Edit history -----------------------------------------------------------
/** Captures original message text and, on MESSAGE_EDIT protocol
 * messages, keeps bounded version history per message id. */
export function createEditHistory(options = {}) {
    const opts = assertOptions(options, "editHistory options")
    const maxMessages = boundedInteger(opts.maxMessages, "maxMessages", { min: 10, max: 100000, fallback: 2000 })
    const maxVersions = boundedInteger(opts.maxVersions, "maxVersions", { min: 1, max: 100, fallback: 10 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const entries = new Map()
    let edits = 0, stopped = false
    const idOf = key => `${key?.remoteJid || ""}:${key?.id || ""}`
    return {
        handle(message) {
            if (stopped || !message?.key?.remoteJid || !message.key.id) return null
            const content = unwrap(message)
            const proto = content.protocolMessage
            const isEdit = proto && (proto.type === 14 || proto.type === "MESSAGE_EDIT") && proto.key?.id
            if (isEdit) {
                const targetKey = { remoteJid: proto.key.remoteJid || message.key.remoteJid, id: proto.key.id }
                const editedText = textOf({ message: proto.editedMessage || {} })
                const entry = entries.get(idOf(targetKey)) || { key: targetKey, versions: [] }
                entry.versions.push({ text: editedText.slice(0, 10000), at: now(), edited: true })
                while (entry.versions.length > maxVersions) entry.versions.shift()
                entries.set(idOf(targetKey), entry)
                evict(entries, maxMessages)
                edits += 1
                const result = { key: targetKey, versions: [...entry.versions] }
                try { sock?.ev?.emit?.("yowtech.message-edit", result) } catch {}
                return result
            }
            const text = textOf(message)
            if (!text) return null
            const id = idOf(message.key)
            if (!entries.has(id)) {
                entries.set(id, { key: message.key, versions: [{ text: text.slice(0, 10000), at: now(), edited: false }] })
                evict(entries, maxMessages)
            }
            return null
        },
        history(remoteJid, id) {
            const entry = entries.get(`${remoteJid}:${id}`)
            return entry ? [...entry.versions] : null
        },
        stats() { return { tracked: entries.size, edits, stopped } },
        stop() { stopped = true }
    }
}

// 6. Log rotation -----------------------------------------------------------
/** Append-only log file with size rotation: when the file passes
 * maxBytes it is gzipped to <path>.<timestamp>.gz and old archives
 * beyond maxArchives are deleted. Writes are serialized. */
export function createLogRotation(options = {}) {
    const opts = assertOptions(options, "logRotation options")
    if (!opts.path || typeof opts.path !== "string") throw new TypeError("logRotation memerlukan options.path")
    const path = opts.path
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 1024 * 1024 * 1024, fallback: 5 * 1024 * 1024 })
    const maxArchives = boundedInteger(opts.maxArchives, "maxArchives", { min: 0, max: 100, fallback: 5 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    let chain = Promise.resolve(), written = 0, rotations = 0, stopped = false
    async function rotateIfNeeded() {
        let size = 0
        try { size = (await stat(path)).size } catch { return }
        if (size < maxBytes) return
        const { readFile } = await import("node:fs/promises")
        const data = await readFile(path)
        const archive = `${path}.${now()}.gz`
        const { writeFile } = await import("node:fs/promises")
        await writeFile(archive, await gzipAsync(data))
        await unlink(path).catch(() => {})
        rotations += 1
        const dir = dirname(path) || "."
        const base = path.split("/").pop()
        const archives = (await readdir(dir).catch(() => []))
            .filter(name => name.startsWith(`${base}.`) && name.endsWith(".gz")).sort()
        while (archives.length > maxArchives) {
            await unlink(join(dir, archives.shift())).catch(() => {})
        }
    }
    return {
        write(line) {
            if (stopped) return Promise.resolve(false)
            const text = `${String(line).slice(0, 100000)}\n`
            chain = chain.then(async () => {
                await mkdir(dirname(path) || ".", { recursive: true })
                await rotateIfNeeded()
                await appendFile(path, text)
                written += Buffer.byteLength(text)
                return true
            }).catch(() => false)
            return chain
        },
        async flush() { await chain },
        stats() { return { path, written, rotations, maxBytes, maxArchives, stopped } },
        stop() { stopped = true }
    }
}

// 7. Crash report -----------------------------------------------------------
/** Bundles a fatal error into a bounded, redacted report (message,
 * stack head, context counters) and optionally appends it as JSONL to
 * options.path / calls onReport. Never includes message contents. */
export function createCrashReport(options = {}) {
    const opts = assertOptions(options, "crashReport options")
    const maxReports = boundedInteger(opts.maxReports, "maxReports", { min: 1, max: 1000, fallback: 50 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const reports = []
    let stopped = false
    const redact = s => String(s || "")
        .replace(/\b\d{8,20}@(s\.whatsapp\.net|lid|g\.us)\b/g, "***@$1")
        .replace(/\b\d{10,16}\b/g, "***")
        .slice(0, 4000)
    return {
        report(error, context = {}) {
            if (stopped) return null
            const entry = {
                at: now(),
                name: String(error?.name || "Error").slice(0, 128),
                message: redact(error?.message || error),
                stack: redact(String(error?.stack || "").split("\n").slice(0, 12).join("\n")),
                context: Object.fromEntries(Object.entries(context || {}).slice(0, 20)
                    .map(([k, v]) => [String(k).slice(0, 64), typeof v === "number" || typeof v === "boolean" ? v : redact(v).slice(0, 256)]))
            }
            reports.push(entry)
            while (reports.length > maxReports) reports.shift()
            try { sock?.ev?.emit?.("yowtech.crash-report", entry) } catch {}
            try { opts.onReport?.(entry) } catch {}
            if (opts.path && typeof opts.path === "string") {
                appendFile(opts.path, `${JSON.stringify(entry)}\n`).catch(() => {})
            }
            return entry
        },
        list() { return [...reports] },
        stats() { return { reports: reports.length, maxReports, stopped } },
        stop() { stopped = true }
    }
}

// 8. Media size guard -------------------------------------------------------
/** Opt-in size gate for media download/upload. assertDownload(message)
 * reads the declared fileLength from the media node (strict by default:
 * a media node with missing/invalid declaration is rejected, plain
 * {low,high} Longs are parsed); download(message, type, options, ctx)
 * runs the real downloadMediaMessage with the guard limit forwarded as
 * maxBytes so the built-in streaming cap enforces it mid-stream.
 * assertUpload(input) accepts a Buffer/Uint8Array, a { fileLength|size }
 * object, or a local file path string (stat'ed, fail-closed unless
 * failOpen:true). Oversize/invalid throws a named MediaSizeGuardError.
 * When a sock is supplied, sock.waUploadToServer and (if present)
 * sock.downloadMediaMessage are wrapped; stop() restores originals.
 * Entry points guarded: guard.download() (buffer AND stream modes —
 * stream results are wrapped in a counting cap that errors past the
 * limit), guard.assertDownload/assertUpload/check, and external calls
 * through the wrapped sock.waUploadToServer / sock.downloadMediaMessage.
 * NOT guarded: direct imports of downloadMediaMessage /
 * downloadContentFromMessage, and internal media upload inside
 * sock.sendMessage (that closure never passes through the wrapped
 * sock.waUploadToServer). Nothing is checked while disabled. */
export class MediaSizeGuardError extends Error {
    constructor(bytes, maxBytes, direction, reason = "oversize") {
        super(reason === "oversize"
            ? `mediaSizeGuard: media ${direction} ${bytes} byte melebihi batas ${maxBytes} byte`
            : `mediaSizeGuard: ukuran media ${direction} tidak valid/tidak diketahui (batas ${maxBytes} byte)`)
        this.name = "MediaSizeGuardError"
        this.code = reason === "oversize" ? "MEDIA_SIZE_GUARD" : "MEDIA_SIZE_GUARD_INVALID"
        this.bytes = bytes
        this.maxBytes = maxBytes
        this.direction = direction
        this.reason = reason
    }
}
const MEDIA_NODE_KEYS = ["imageMessage", "videoMessage", "ptvMessage", "audioMessage", "documentMessage", "stickerMessage"]
function parseDeclaredBytes(raw) {
    if (raw === undefined || raw === null || raw === false || raw === "") return null
    if (typeof raw?.toNumber === "function") {
        const n = raw.toNumber()
        return Number.isFinite(n) && n > 0 ? n : null
    }
    if (typeof raw === "object") {
        // plain Long shape { low, high } without toNumber
        const { low, high } = raw
        if (Number.isInteger(low) && Number.isInteger(high)) {
            const n = (low >>> 0) + high * 4294967296
            return Number.isFinite(n) && n > 0 ? n : null
        }
        return null
    }
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
}
function declaredMediaBytes(message) {
    const content = unwrap(message)
    for (const key of MEDIA_NODE_KEYS) {
        const node = content?.[key]
        if (!node || typeof node !== "object") continue
        const bytes = parseDeclaredBytes(node.fileLength)
        if (bytes === null) return { bytes: null, kind: key.replace("Message", ""), invalid: true }
        return { bytes, kind: key.replace("Message", "") }
    }
    return null
}
function capDownloadStream(stream, limit, onReject) {
    if (!stream || typeof stream.pipe !== "function") return stream
    let seen = 0
    const cap = new Transform({
        transform(chunk, _enc, cb) {
            seen += chunk?.byteLength ?? chunk?.length ?? 0
            if (seen > limit) {
                onReject?.()
                cb(new MediaSizeGuardError(seen, limit, "download"))
                stream.destroy?.()
                return
            }
            cb(null, chunk)
        }
    })
    stream.on?.("error", err => cap.destroy(err))
    return stream.pipe(cap)
}
export function createMediaSizeGuard(options = {}) {
    const opts = assertOptions(options, "mediaSizeGuard options")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: 64 * 1024 * 1024 })
    const maxDownloadBytes = boundedInteger(opts.maxDownloadBytes, "maxDownloadBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: maxBytes })
    const maxUploadBytes = boundedInteger(opts.maxUploadBytes, "maxUploadBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: maxBytes })
    const strict = opts.strict !== false
    const failOpen = opts.failOpen === true
    const sock = opts.sock || null
    let checked = 0, rejected = 0, stopped = false
    function gate(bytes, limit, direction) {
        checked += 1
        if (!Number.isFinite(bytes) || bytes <= 0) {
            if (strict && !failOpen) { rejected += 1; throw new MediaSizeGuardError(bytes ?? null, limit, direction, "invalid") }
            return bytes
        }
        if (bytes > limit) {
            rejected += 1
            throw new MediaSizeGuardError(bytes, limit, direction)
        }
        return bytes
    }
    const guard = {
        assertDownload(message) {
            if (stopped) return null
            const declared = declaredMediaBytes(message)
            if (!declared) return null
            if (declared.invalid) {
                checked += 1
                if (strict) { rejected += 1; throw new MediaSizeGuardError(null, maxDownloadBytes, "download", "invalid") }
                return null
            }
            gate(declared.bytes, maxDownloadBytes, "download")
            return declared
        },
        async download(message, type = "buffer", downloadOptions = {}, ctx = sock) {
            if (!stopped) guard.assertDownload(message)
            const existing = Number(downloadOptions?.maxBytes ?? downloadOptions?.maxContentLength)
            const cap = stopped ? downloadOptions?.maxBytes
                : (Number.isFinite(existing) && existing > 0 ? Math.min(existing, maxDownloadBytes) : maxDownloadBytes)
            const downloadImpl = typeof opts.downloadImpl === "function"
                ? opts.downloadImpl
                : (await import("./messages.js")).downloadMediaMessage
            const result = await downloadImpl(message, type, { ...downloadOptions, ...(cap ? { maxBytes: cap } : {}) }, ctx)
            if (stopped) return result
            if (type === "buffer" && result && typeof result.byteLength === "number") {
                gate(result.byteLength, maxDownloadBytes, "download")
                return result
            }
            // stream mode: enforce the same limit on plaintext bytes as
            // they flow, not only via the forwarded maxBytes fetch cap.
            return capDownloadStream(result, maxDownloadBytes, () => { checked += 1; rejected += 1 })
        },
        async assertUpload(input) {
            if (stopped) return null
            let bytes = null
            if (Buffer.isBuffer(input) || input instanceof Uint8Array) bytes = input.byteLength
            else if (typeof input === "string") {
                try { bytes = (await stat(input)).size }
                catch {
                    checked += 1
                    if (!failOpen) { rejected += 1; throw new MediaSizeGuardError(null, maxUploadBytes, "upload", "invalid") }
                    return null
                }
            } else if (input && typeof input === "object") {
                bytes = parseDeclaredBytes(input.fileLength ?? input.size ?? input.byteLength)
            }
            if (bytes === null) {
                checked += 1
                if (!failOpen) { rejected += 1; throw new MediaSizeGuardError(null, maxUploadBytes, "upload", "invalid") }
                return null
            }
            gate(bytes, maxUploadBytes, "upload")
            return bytes
        },
        check(bytes, direction = "download") {
            if (stopped) return bytes
            const n = parseDeclaredBytes(bytes)
            return gate(n ?? NaN, direction === "upload" ? maxUploadBytes : maxDownloadBytes, direction)
        },
        stats() { return { checked, rejected, maxDownloadBytes, maxUploadBytes, strict, failOpen, stopped } },
        stop() {
            stopped = true
            if (sock && originalUpload && sock.waUploadToServer === wrappedUpload) {
                sock.waUploadToServer = originalUpload
            }
            if (sock && originalDownload && sock.downloadMediaMessage === wrappedDownload) {
                sock.downloadMediaMessage = originalDownload
            }
        }
    }
    let originalUpload = null, wrappedUpload = null
    if (sock && typeof sock.waUploadToServer === "function" && opts.wrapUpload !== false) {
        originalUpload = sock.waUploadToServer
        wrappedUpload = async (filePath, uploadOptions) => {
            await guard.assertUpload(filePath)
            return originalUpload(filePath, uploadOptions)
        }
        sock.waUploadToServer = wrappedUpload
    }
    let originalDownload = null, wrappedDownload = null
    if (sock && typeof sock.downloadMediaMessage === "function" && opts.wrapDownload !== false) {
        originalDownload = sock.downloadMediaMessage
        wrappedDownload = async (message, type = "buffer", downloadOptions = {}, ctx = sock) => {
            guard.assertDownload(message)
            const existing = Number(downloadOptions?.maxBytes ?? downloadOptions?.maxContentLength)
            const cap = Number.isFinite(existing) && existing > 0 ? Math.min(existing, maxDownloadBytes) : maxDownloadBytes
            const result = await originalDownload(message, type, { ...downloadOptions, maxBytes: cap }, ctx)
            if (type === "buffer") return result
            return capDownloadStream(result, maxDownloadBytes, () => { checked += 1; rejected += 1 })
        }
        sock.downloadMediaMessage = wrappedDownload
    }
    return guard
}

// 9. Stanza size monitor ----------------------------------------------------
/** Opt-in observer for stanza sizes, both directions. observe(node,
 * bytes?, direction?) estimates the encoded size with an early-exit
 * walk (tag/attr names and content lengths only — values and bodies
 * are never stored or logged; per-node/attr encoding overhead is
 * counted so the estimate does not systematically undercount). Only
 * oversize stanzas are kept in a bounded ring and reported via
 * onOversize / yowtech.stanza-oversize with direction "in"|"out".
 * Entry points monitored: incoming decoded stanzas at the real
 * receive point in lib/Socket/socket.js (onMessageReceived, via the
 * shared sock.ev hook; sock.ws 'frame' is a fallback for sock-like
 * objects without a real ev, deduped by node identity), outgoing
 * stanzas at the internal sendNode closure in socket.js (same ev
 * hook, so internal sends count too) plus external sock.sendNode
 * calls (wrapped, deduped). Raw pre-handshake encrypted frames are
 * not decoded stanzas and are not observed. Estimation work is
 * bounded (maxWork units, default 4096): an adversarial stanza
 * cannot force unbounded CPU; work-truncated stanzas are reported
 * as oversize with truncated:true. stop() removes all hooks.
 * No timers are used. */
function estimateNodeBytes(node, maxBytes, maxWork = 4096) {
    let size = 0, work = 0, truncated = false
    // Explicit iterator stack: children are visited lazily one by one,
    // never all pushed up front, and every node/attr/child step spends
    // from the same work budget.
    const stack = [{ node, childIndex: -1 }]
    while (stack.length) {
        if (++work > maxWork) { truncated = true; break }
        const frame = stack[stack.length - 1]
        const current = frame.node
        if (frame.childIndex === -1) {
            frame.childIndex = 0
            if (!current || typeof current !== "object") { stack.pop(); continue }
            size += Math.min(String(current.tag || "").length, 256) + 4
            const attrs = current.attrs && typeof current.attrs === "object" ? current.attrs : {}
            for (const key of Object.keys(attrs)) {
                if (++work > maxWork) { truncated = true; break }
                const value = attrs[key]
                size += Math.min(key.length, 256) +
                    Math.min(typeof value === "string" ? value.length : String(value ?? "").length, 4096) + 3
                if (size > maxBytes) break
            }
            const content = current.content
            if (Buffer.isBuffer(content) || content instanceof Uint8Array) size += content.byteLength + 2
            else if (typeof content === "string") size += Math.min(content.length, maxBytes + 1) + 2
            if (truncated || size > maxBytes) { truncated = truncated || stack.length > 1 || (Array.isArray(content) && content.length > 0); break }
            if (!Array.isArray(content) || content.length === 0) { stack.pop(); continue }
        }
        const children = current.content
        if (frame.childIndex >= children.length) { stack.pop(); continue }
        const child = children[frame.childIndex++]
        if (child && typeof child === "object") stack.push({ node: child, childIndex: -1 })
    }
    return { bytes: size, estimated: true, truncated, work: Math.min(work, maxWork + 1) }
}
export function createStanzaSizeMonitor(options = {}) {
    const opts = assertOptions(options, "stanzaSizeMonitor options")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 256, max: 64 * 1024 * 1024, fallback: 256 * 1024 })
    const maxTags = boundedInteger(opts.maxTags, "maxTags", { min: 1, max: 10000, fallback: 200 })
    const maxOversize = boundedInteger(opts.maxOversize, "maxOversize", { min: 1, max: 10000, fallback: 100 })
    const maxWork = boundedInteger(opts.maxWork, "maxWork", { min: 16, max: 100000, fallback: 4096 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const perTag = new Map()
    const oversizeRing = []
    let observed = 0, oversize = 0, largest = 0, stopped = false
    const byDirection = { in: { observed: 0, oversize: 0 }, out: { observed: 0, oversize: 0 } }
    const monitor = {
        observe(node, bytes, direction = "out") {
            if (stopped || !node || typeof node.tag !== "string" || !node.tag) return null
            const dir = direction === "in" ? "in" : "out"
            const tag = node.tag.slice(0, 128)
            const exact = Number.isFinite(Number(bytes)) && Number(bytes) > 0
            const est = exact ? { bytes: Math.trunc(Number(bytes)), estimated: false, truncated: false }
                : estimateNodeBytes(node, maxBytes, maxWork)
            const size = est.bytes
            observed += 1
            byDirection[dir].observed += 1
            if (size > largest) largest = size
            const entry = perTag.get(tag) || { tag, count: 0, oversize: 0, largest: 0, lastSeen: 0 }
            entry.count += 1
            entry.largest = Math.max(entry.largest, size)
            entry.lastSeen = now()
            perTag.set(tag, entry)
            evict(perTag, maxTags)
            if (size <= maxBytes && !est.truncated) return { tag, bytes: size, direction: dir, estimated: est.estimated, truncated: est.truncated, oversize: false }
            oversize += 1
            byDirection[dir].oversize += 1
            entry.oversize += 1
            const record = { tag, bytes: size, maxBytes, direction: dir, estimated: est.estimated, truncated: est.truncated, at: now() }
            oversizeRing.push(record)
            while (oversizeRing.length > maxOversize) oversizeRing.shift()
            try { sock?.ev?.emit?.("yowtech.stanza-oversize", record) } catch {}
            try { opts.onOversize?.(record) } catch {}
            if (typeof opts.logger?.warn === "function") {
                try { opts.logger.warn(`stanzaSizeMonitor: stanza ${dir} ${tag} ${size} byte > batas ${maxBytes} byte`) } catch {}
            }
            return { tag, bytes: size, direction: dir, estimated: est.estimated, truncated: est.truncated, oversize: true }
        },
        list() { return [...perTag.values()].map(e => ({ ...e })) },
        oversize() { return [...oversizeRing] },
        stats() { return { observed, oversize, largest, maxBytes, maxWork, tags: perTag.size, byDirection: { in: { ...byDirection.in }, out: { ...byDirection.out } }, stopped } },
        stop() {
            stopped = true
            if (sock && originalSendNode && sock.sendNode === wrappedSendNode) {
                sock.sendNode = originalSendNode
            }
            if (sock?.ws && frameHandler) {
                try { sock.ws.off?.("frame", frameHandler) ?? sock.ws.removeListener?.("frame", frameHandler) } catch {}
            }
        }
    }
    let originalSendNode = null, wrappedSendNode = null, frameHandler = null
    const seenNodes = new WeakSet()
    const observeOnce = (frame, direction) => {
        if (!frame || typeof frame !== "object" || frame instanceof Uint8Array) return
        if (seenNodes.has(frame)) return
        seenNodes.add(frame)
        try { monitor.observe(frame, undefined, direction) } catch {}
    }
    if (sock && typeof sock.sendNode === "function" && opts.wrapSendNode !== false) {
        originalSendNode = sock.sendNode
        wrappedSendNode = frame => {
            observeOnce(frame, "out")
            return originalSendNode(frame)
        }
        sock.sendNode = wrappedSendNode
    }
    // Primary wiring: shared sock.ev hook called from the real
    // receive/send points in lib/Socket/socket.js. This also catches
    // internal sends that bypass the wrapped sock.sendNode.
    let evHook = null, previousEvHook = null
    if (sock?.ev && typeof sock.ev === "object" && opts.watchIncoming !== false) {
        previousEvHook = sock.ev.__yowtechStanzaMonitor || null
        evHook = (frame, direction) => {
            observeOnce(frame, direction)
            try { previousEvHook?.(frame, direction) } catch {}
        }
        sock.ev.__yowtechStanzaMonitor = evHook
    }
    if (sock?.ws && typeof sock.ws.on === "function" && opts.watchIncoming !== false) {
        frameHandler = frame => observeOnce(frame, "in")
        sock.ws.on("frame", frameHandler)
    }
    const baseStop = monitor.stop
    monitor.stop = () => {
        baseStop()
        if (sock?.ev && evHook && sock.ev.__yowtechStanzaMonitor === evHook) {
            if (previousEvHook) sock.ev.__yowtechStanzaMonitor = previousEvHook
            else delete sock.ev.__yowtechStanzaMonitor
        }
    }
    return monitor
}
