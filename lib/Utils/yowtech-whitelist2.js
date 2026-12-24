// Yowtech whitelist wave 2 (opt-in, bounded, non-breaking).
// Factories are pure/local until installYowtechCompatibility wires them;
// nothing runs by default and nothing sends chat on its own.

import { createHash } from "node:crypto"
import { appendFile, mkdir, readdir, rename, stat, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { gzip } from "node:zlib"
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
            const raw = Math.min(maxMs, baseMs * factor ** attempts)
            attempts += 1
            const jitter = raw * jitterRatio * (random() * 2 - 1)
            return Math.max(0, Math.round(raw + jitter))
        },
        onOpen() { openedAt = now() },
        onClose() {
            if (openedAt !== null && now() - openedAt >= stableMs) attempts = 0
            openedAt = null
            return attempts
        },
        reset() { attempts = 0; openedAt = null },
        stats() { return { attempts, baseMs, maxMs, factor, stopped } },
        stop() { stopped = true }
    }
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
 * reads the declared fileLength from the media node; assertUpload(input)
 * accepts a Buffer/Uint8Array, a { fileLength|size } object, or a local
 * file path string (stat'ed). Oversize throws a named
 * MediaSizeGuardError. When a sock is supplied, sock.waUploadToServer is
 * wrapped so real uploads are checked before they start; stop()
 * restores the original. Nothing is wrapped or checked while disabled. */
export class MediaSizeGuardError extends Error {
    constructor(bytes, maxBytes, direction) {
        super(`mediaSizeGuard: media ${direction} ${bytes} byte melebihi batas ${maxBytes} byte`)
        this.name = "MediaSizeGuardError"
        this.code = "MEDIA_SIZE_GUARD"
        this.bytes = bytes
        this.maxBytes = maxBytes
        this.direction = direction
    }
}
const MEDIA_NODE_KEYS = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"]
function declaredMediaBytes(message) {
    const content = unwrap(message)
    for (const key of MEDIA_NODE_KEYS) {
        const node = content?.[key]
        const raw = node?.fileLength
        const bytes = typeof raw?.toNumber === "function" ? raw.toNumber() : Number(raw)
        if (Number.isFinite(bytes) && bytes > 0) return { bytes, kind: key.replace("Message", "") }
    }
    return null
}
export function createMediaSizeGuard(options = {}) {
    const opts = assertOptions(options, "mediaSizeGuard options")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: 64 * 1024 * 1024 })
    const maxDownloadBytes = boundedInteger(opts.maxDownloadBytes, "maxDownloadBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: maxBytes })
    const maxUploadBytes = boundedInteger(opts.maxUploadBytes, "maxUploadBytes", { min: 1024, max: 2 * 1024 * 1024 * 1024, fallback: maxBytes })
    const sock = opts.sock || null
    let checked = 0, rejected = 0, stopped = false
    function gate(bytes, limit, direction) {
        checked += 1
        if (Number.isFinite(bytes) && bytes > limit) {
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
            gate(declared.bytes, maxDownloadBytes, "download")
            return declared
        },
        async assertUpload(input) {
            if (stopped) return null
            let bytes = null
            if (Buffer.isBuffer(input) || input instanceof Uint8Array) bytes = input.byteLength
            else if (typeof input === "string") {
                try { bytes = (await stat(input)).size } catch { bytes = null }
            } else if (input && typeof input === "object") {
                const raw = input.fileLength ?? input.size ?? input.byteLength
                const n = typeof raw?.toNumber === "function" ? raw.toNumber() : Number(raw)
                if (Number.isFinite(n)) bytes = n
            }
            if (bytes === null) return null
            gate(bytes, maxUploadBytes, "upload")
            return bytes
        },
        check(bytes, direction = "download") {
            if (stopped) return bytes
            return gate(Number(bytes), direction === "upload" ? maxUploadBytes : maxDownloadBytes, direction)
        },
        stats() { return { checked, rejected, maxDownloadBytes, maxUploadBytes, stopped } },
        stop() {
            stopped = true
            if (sock && originalUpload && sock.waUploadToServer === wrappedUpload) {
                sock.waUploadToServer = originalUpload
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
    return guard
}

// 9. Stanza size monitor ----------------------------------------------------
/** Opt-in observer for outgoing stanza sizes. observe(node, bytes?)
 * estimates the encoded size with a bounded walk (tag/attr names and
 * content lengths only — values and bodies are never stored or logged).
 * Only oversize stanzas are kept in a bounded ring and reported via
 * onOversize / yowtech.stanza-oversize. When a sock is supplied,
 * sock.sendNode is wrapped; stop() restores it. No timers are used. */
function estimateNodeBytes(node, budget = { nodes: 2000 }) {
    if (!node || typeof node !== "object" || budget.nodes-- <= 0) return 0
    let size = String(node.tag || "").length + 2
    for (const [key, value] of Object.entries(node.attrs || {})) {
        size += key.length + String(value ?? "").length + 2
    }
    const content = node.content
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) size += content.byteLength
    else if (typeof content === "string") size += Buffer.byteLength(content)
    else if (Array.isArray(content)) {
        for (const child of content.slice(0, 500)) size += estimateNodeBytes(child, budget)
    }
    return size
}
export function createStanzaSizeMonitor(options = {}) {
    const opts = assertOptions(options, "stanzaSizeMonitor options")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 256, max: 64 * 1024 * 1024, fallback: 256 * 1024 })
    const maxTags = boundedInteger(opts.maxTags, "maxTags", { min: 1, max: 10000, fallback: 200 })
    const maxOversize = boundedInteger(opts.maxOversize, "maxOversize", { min: 1, max: 10000, fallback: 100 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const perTag = new Map()
    const oversizeRing = []
    let observed = 0, oversize = 0, largest = 0, stopped = false
    const monitor = {
        observe(node, bytes) {
            if (stopped || !node || typeof node.tag !== "string" || !node.tag) return null
            const tag = node.tag.slice(0, 128)
            const size = Number.isFinite(Number(bytes)) && Number(bytes) > 0
                ? Math.trunc(Number(bytes)) : estimateNodeBytes(node)
            observed += 1
            if (size > largest) largest = size
            const entry = perTag.get(tag) || { tag, count: 0, oversize: 0, largest: 0, lastSeen: 0 }
            entry.count += 1
            entry.largest = Math.max(entry.largest, size)
            entry.lastSeen = now()
            perTag.set(tag, entry)
            evict(perTag, maxTags)
            if (size <= maxBytes) return { tag, bytes: size, oversize: false }
            oversize += 1
            entry.oversize += 1
            const record = { tag, bytes: size, maxBytes, at: now() }
            oversizeRing.push(record)
            while (oversizeRing.length > maxOversize) oversizeRing.shift()
            try { sock?.ev?.emit?.("yowtech.stanza-oversize", record) } catch {}
            try { opts.onOversize?.(record) } catch {}
            if (typeof opts.logger?.warn === "function") {
                try { opts.logger.warn(`stanzaSizeMonitor: stanza ${tag} ${size} byte > batas ${maxBytes} byte`) } catch {}
            }
            return { tag, bytes: size, oversize: true }
        },
        list() { return [...perTag.values()].map(e => ({ ...e })) },
        oversize() { return [...oversizeRing] },
        stats() { return { observed, oversize, largest, maxBytes, tags: perTag.size, stopped } },
        stop() {
            stopped = true
            if (sock && originalSendNode && sock.sendNode === wrappedSendNode) {
                sock.sendNode = originalSendNode
            }
        }
    }
    let originalSendNode = null, wrappedSendNode = null
    if (sock && typeof sock.sendNode === "function" && opts.wrapSendNode !== false) {
        originalSendNode = sock.sendNode
        wrappedSendNode = frame => {
            try { monitor.observe(frame) } catch {}
            return originalSendNode(frame)
        }
        sock.sendNode = wrappedSendNode
    }
    return monitor
}
