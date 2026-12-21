// Yowtech original feature helpers (opt-in, non-breaking).
//
// Everything here is pure/bounded and has no socket side effects on its
// own: installYowtechCompatibility wires these into sock.yowtech, and the
// factories can also be used standalone (e.g. createMediaCache() as
// config.mediaCache, createMessageStore() as a getMessage backing store).
//
// Bounds are deliberate: every map here evicts instead of growing without
// limit, so enabling a helper on a long-lived panel bot cannot leak memory.

function boundedInteger(value, field, { min, max, fallback }) {
    if (value === undefined || value === null) return fallback
    const number = Number(value)
    if (!Number.isFinite(number)) throw new TypeError(`${field} harus berupa angka`)
    return Math.min(max, Math.max(min, Math.trunc(number)))
}

function assertOptions(options, field) {
    if (options === undefined || options === null) return {}
    if (typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError(`${field} harus berupa object`)
    }
    return options
}

// ---------------------------------------------------------------------------
// Rate limit per JID (fixed window, opt-in: never touches sendMessage)
// ---------------------------------------------------------------------------

/**
 * Create a bounded per-key fixed-window rate limiter.
 * check(jid, { max, windowMs }) counts one attempt and reports whether it
 * is allowed. The window starts at the first attempt for a JID; later
 * calls in the same window keep the original resetAt even if they pass a
 * different windowMs (the latest max applies), so varying the options
 * cannot reset a bucket early.
 */
export function createRateLimiter(options = {}) {
    const opts = assertOptions(options, "createRateLimiter options")
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 1_000_000, fallback: 10_000 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const buckets = new Map()

    function pruneExpired(at) {
        for (const [key, bucket] of buckets) {
            if (bucket.resetAt <= at) buckets.delete(key)
        }
    }

    return {
        check(jid, checkOptions = {}) {
            if (typeof jid !== "string" || !jid || jid.length > 256) {
                throw new TypeError("jid harus berupa string non-kosong (maks 256 karakter)")
            }
            const { max, windowMs } = assertOptions(checkOptions, "rateLimit options")
            const limit = boundedInteger(max, "max", { min: 1, max: 1_000_000, fallback: 20 })
            const window = boundedInteger(windowMs, "windowMs", { min: 1, max: 24 * 60 * 60 * 1000, fallback: 60_000 })
            const at = now()
            let bucket = buckets.get(jid)
            if (!bucket || bucket.resetAt <= at) {
                if (buckets.size >= maxEntries) {
                    pruneExpired(at)
                    // Still full: evict oldest buckets (Map keeps insertion
                    // order; check() re-inserts on access, so the front is
                    // the least recently used).
                    while (buckets.size >= maxEntries) {
                        buckets.delete(buckets.keys().next().value)
                    }
                }
                bucket = { count: 0, resetAt: at + window }
            } else {
                buckets.delete(jid) // refresh LRU position
            }
            bucket.count += 1
            buckets.set(jid, bucket)
            const allowed = bucket.count <= limit
            return {
                allowed,
                remaining: Math.max(0, limit - bucket.count),
                retryAfterMs: allowed ? 0 : Math.max(0, bucket.resetAt - at),
                resetAt: bucket.resetAt,
                limit,
                count: bucket.count
            }
        },
        reset(jid) {
            if (jid === undefined || jid === null) {
                const cleared = buckets.size
                buckets.clear()
                return cleared
            }
            return buckets.delete(jid) ? 1 : 0
        },
        stats() {
            pruneExpired(now())
            return { entries: buckets.size, maxEntries }
        }
    }
}

// ---------------------------------------------------------------------------
// Media cache (bounded LRU, shape-compatible with config.mediaCache)
// ---------------------------------------------------------------------------

/**
 * In-memory LRU cache for prepareWAMessageMedia's config.mediaCache
 * ({ get(key), set(key, buffer) }). Values are copied in and out so a
 * caller mutating a buffer cannot corrupt a cached entry. Entries larger
 * than maxBytes are never stored. ttlMs 0 disables expiry; the default
 * 6h keeps cached upload fields (directPath/mediaKey) from outliving the
 * media URLs WhatsApp issued for them.
 */
export function createMediaCache(options = {}) {
    const opts = assertOptions(options, "createMediaCache options")
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 1_000_000, fallback: 500 })
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1, max: 4 * 1024 * 1024 * 1024, fallback: 64 * 1024 * 1024 })
    const ttlMs = boundedInteger(opts.ttlMs, "ttlMs", { min: 0, max: 30 * 24 * 60 * 60 * 1000, fallback: 6 * 60 * 60 * 1000 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const entries = new Map()
    let totalBytes = 0
    let hits = 0
    let misses = 0
    let evictions = 0

    function remove(key) {
        const entry = entries.get(key)
        if (!entry) return false
        entries.delete(key)
        totalBytes -= entry.bytes
        return true
    }

    function pruneExpired(at) {
        if (!ttlMs) return
        for (const [key, entry] of entries) {
            if (entry.expiresAt <= at) remove(key)
        }
    }

    return {
        get(key) {
            const entry = entries.get(key)
            if (!entry || (ttlMs && entry.expiresAt <= now())) {
                if (entry) remove(key)
                misses += 1
                return undefined
            }
            hits += 1
            entries.delete(key) // refresh LRU position
            entries.set(key, entry)
            return Buffer.from(entry.value)
        },
        set(key, value) {
            if (typeof key !== "string" || !key || key.length > 1024) {
                throw new TypeError("media cache key harus berupa string non-kosong (maks 1024 karakter)")
            }
            if (!(value instanceof Uint8Array)) {
                throw new TypeError("media cache value harus berupa Buffer/Uint8Array")
            }
            if (value.byteLength > maxBytes) return false
            pruneExpired(now())
            remove(key)
            while (entries.size >= maxEntries || totalBytes + value.byteLength > maxBytes) {
                const oldest = entries.keys().next().value
                if (oldest === undefined) break
                remove(oldest)
                evictions += 1
            }
            const stored = Buffer.from(value)
            entries.set(key, {
                value: stored,
                bytes: stored.byteLength,
                expiresAt: ttlMs ? now() + ttlMs : Infinity
            })
            totalBytes += stored.byteLength
            return true
        },
        delete(key) {
            return remove(key)
        },
        clear() {
            entries.clear()
            totalBytes = 0
        },
        stats() {
            pruneExpired(now())
            return { entries: entries.size, bytes: totalBytes, maxEntries, maxBytes, ttlMs, hits, misses, evictions }
        }
    }
}

// ---------------------------------------------------------------------------
// Disconnect diagnosis
// ---------------------------------------------------------------------------

const DISCONNECT_INFO = {
    401: ["loggedOut", false, "Sesi sudah logout. Jangan reconnect; hapus sesi lalu pairing ulang."],
    403: ["forbidden", false, "Nomor/akun ditolak WhatsApp (forbidden). Jangan reconnect otomatis; periksa status nomor, mungkin dibatasi/diblokir."],
    405: ["connectionFailure", false, "Koneksi ditolak server (405). Jangan reconnect beruntun; periksa sesi/pairing dan coba pairing ulang bila berulang."],
    408: ["connectionLost", true, "Koneksi terputus/timeout. Reconnect dengan backoff."],
    411: ["multideviceMismatch", false, "Versi multi-device tidak cocok. Jangan reconnect; perbarui library lalu pairing ulang bila perlu."],
    428: ["connectionClosed", true, "Koneksi ditutup server. Reconnect dengan backoff."],
    440: ["connectionReplaced", false, "Sesi digantikan koneksi lain (device/session lain aktif). Jangan reconnect, nanti saling menendang."],
    500: ["badSession", false, "Sesi rusak (bad session). Jangan reconnect dengan sesi yang sama; hapus sesi lalu pairing ulang."],
    503: ["unavailableService", true, "Layanan WhatsApp sedang tidak tersedia. Reconnect dengan backoff lebih lama."],
    515: ["restartRequired", true, "Server meminta restart koneksi. Reconnect segera (normal setelah pairing)."]
}

function extractDisconnectCode(input) {
    if (typeof input === "number" && Number.isFinite(input)) return Math.trunc(input)
    if (typeof input === "string" && /^\d{3}$/.test(input.trim())) return Number(input.trim())
    if (!input || typeof input !== "object") return null
    // connection.update / lastDisconnect wrappers
    const nested = input.lastDisconnect?.error ?? input.error
    if (nested && nested !== input) {
        const code = extractDisconnectCode(nested)
        if (code !== null) return code
    }
    for (const candidate of [
        input.output?.statusCode,
        input.output?.payload?.statusCode,
        input.statusCode,
        input.code,
        input.status
    ]) {
        if (typeof candidate === "number" && Number.isFinite(candidate)) return Math.trunc(candidate)
        if (typeof candidate === "string" && /^\d{3}$/.test(candidate.trim())) return Number(candidate.trim())
    }
    return null
}

/**
 * Describe a disconnect (error, Boom, connection.update payload,
 * lastDisconnect object, or bare numeric code) as a structured diagnosis.
 * Pure: no socket, no side effects. `action` is an Indonesian suggestion,
 * `shouldReconnect` is advice only — the caller still owns reconnecting.
 */
export function describeDisconnect(errorOrCode) {
    const code = extractDisconnectCode(errorOrCode)
    const rawMessage = errorOrCode?.lastDisconnect?.error?.message ??
        errorOrCode?.error?.message ??
        errorOrCode?.message
    const message = typeof rawMessage === "string" && rawMessage
        ? rawMessage.slice(0, 300)
        : undefined
    const info = code !== null ? DISCONNECT_INFO[code] : undefined
    if (!info) {
        return {
            code,
            name: "unknown",
            shouldReconnect: true,
            action: "Penyebab tidak dikenal. Reconnect dengan backoff terbatas dan berhenti bila berulang; cek log error aslinya.",
            ...(message ? { message } : {})
        }
    }
    const [name, shouldReconnect, action] = info
    return {
        code,
        name,
        shouldReconnect,
        action,
        ...(message ? { message } : {})
    }
}

// ---------------------------------------------------------------------------
// Plugin handler sandbox (timeout + error isolation)
// ---------------------------------------------------------------------------

/**
 * Wrap a plugin handler so a throw or a hang cannot take the socket down.
 * The wrapped function never throws (unless rethrow: true): it resolves
 * { ok: true, value } or { ok: false, error: { name, message }, timedOut }.
 * timeoutMs 0 disables the timeout. onError(error, { name, args }) is
 * called for failures; its own errors are swallowed unless rethrow.
 * Note: a timed-out handler keeps running in the background — the wrapper
 * only stops waiting for it.
 */
export function wrapHandler(fn, options = {}) {
    if (typeof fn !== "function") throw new TypeError("wrapHandler memerlukan fungsi handler")
    const opts = assertOptions(options, "wrapHandler options")
    const timeoutMs = boundedInteger(opts.timeoutMs, "timeoutMs", { min: 0, max: 10 * 60 * 1000, fallback: 30_000 })
    const name = typeof opts.name === "string" && opts.name ? opts.name.slice(0, 128) : (fn.name || "handler")
    const onError = typeof opts.onError === "function" ? opts.onError : null
    const rethrow = opts.rethrow === true

    const wrapped = async (...args) => {
        let timer
        try {
            const run = Promise.resolve().then(() => fn(...args))
            // A handler that settles after the timeout must not surface as
            // an unhandled rejection.
            run.catch(() => {})
            const value = timeoutMs > 0
                ? await Promise.race([
                    run,
                    new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            const error = new Error(`Handler ${name} timeout setelah ${timeoutMs}ms`)
                            error.name = "YowtechHandlerTimeout"
                            error.code = "YOWTECH_HANDLER_TIMEOUT"
                            reject(error)
                        }, timeoutMs)
                    })
                ])
                : await run
            return { ok: true, value }
        } catch (error) {
            if (onError) {
                try { await onError(error, { name, args }) } catch { /* reporter must not break isolation */ }
            }
            if (rethrow) throw error
            return {
                ok: false,
                name,
                timedOut: error?.code === "YOWTECH_HANDLER_TIMEOUT",
                error: {
                    name: typeof error?.name === "string" ? error.name : "Error",
                    message: String(error?.message || error).slice(0, 500),
                    ...(error?.code !== undefined ? { code: error.code } : {})
                }
            }
        } finally {
            if (timer) clearTimeout(timer)
        }
    }
    wrapped.handlerName = name
    return wrapped
}

// ---------------------------------------------------------------------------
// Bounded message store (retry/getMessage backing store)
// ---------------------------------------------------------------------------

/**
 * Bounded in-memory store of recent messages, keyed by chat JID + message
 * id. Holds references to the message objects it is given (no copies).
 * get() returns the full stored message; recent() is chronological
 * (oldest first). ttlMs 0 disables expiry.
 */
export function createMessageStore(options = {}) {
    const opts = assertOptions(options, "createMessageStore options")
    const maxPerChat = boundedInteger(opts.maxPerChat, "maxPerChat", { min: 1, max: 100_000, fallback: 200 })
    const maxChats = boundedInteger(opts.maxChats, "maxChats", { min: 1, max: 100_000, fallback: 500 })
    const ttlMs = boundedInteger(opts.ttlMs, "ttlMs", { min: 0, max: 30 * 24 * 60 * 60 * 1000, fallback: 24 * 60 * 60 * 1000 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const chats = new Map() // chatJid -> Map(id -> { message, storedAt })

    function pruneChat(chatJid, at) {
        const chat = chats.get(chatJid)
        if (!chat) return undefined
        if (ttlMs) {
            for (const [id, entry] of chat) {
                if (entry.storedAt + ttlMs <= at) chat.delete(id)
            }
        }
        if (chat.size === 0) {
            chats.delete(chatJid)
            return undefined
        }
        return chat
    }

    function pruneAll(at) {
        for (const chatJid of [...chats.keys()]) pruneChat(chatJid, at)
    }

    return {
        add(chatJidOrMessage, maybeMessage) {
            const message = maybeMessage !== undefined ? maybeMessage : chatJidOrMessage
            const chatJid = maybeMessage !== undefined
                ? chatJidOrMessage
                : message?.key?.remoteJid
            const id = message?.key?.id
            if (typeof chatJid !== "string" || !chatJid || chatJid.length > 256) return false
            if (typeof id !== "string" || !id || id.length > 256) return false
            if (!message || typeof message !== "object") return false
            const at = now()
            let chat = pruneChat(chatJid, at)
            if (!chat) {
                if (chats.size >= maxChats) {
                    pruneAll(at)
                    while (chats.size >= maxChats) {
                        chats.delete(chats.keys().next().value)
                    }
                }
                chat = new Map()
            } else {
                chats.delete(chatJid) // refresh LRU position
            }
            chat.delete(id)
            chat.set(id, { message, storedAt: at })
            while (chat.size > maxPerChat) {
                chat.delete(chat.keys().next().value)
            }
            chats.set(chatJid, chat)
            return true
        },
        get(chatJid, id) {
            if (typeof chatJid !== "string" || typeof id !== "string") return undefined
            const chat = pruneChat(chatJid, now())
            return chat?.get(id)?.message
        },
        recent(chatJid, limit = 50) {
            if (typeof chatJid !== "string") return []
            const cap = boundedInteger(limit, "limit", { min: 0, max: 100_000, fallback: 50 })
            if (cap === 0) return []
            const chat = pruneChat(chatJid, now())
            if (!chat) return []
            return [...chat.values()].slice(-cap).map(entry => entry.message)
        },
        clear(chatJid) {
            pruneAll(now())
            if (chatJid === undefined || chatJid === null) {
                let cleared = 0
                for (const chat of chats.values()) cleared += chat.size
                chats.clear()
                return cleared
            }
            const chat = chats.get(chatJid)
            if (!chat) return 0
            chats.delete(chatJid)
            return chat.size
        },
        stats() {
            pruneAll(now())
            let messages = 0
            for (const chat of chats.values()) messages += chat.size
            return { chats: chats.size, messages, maxPerChat, maxChats, ttlMs }
        }
    }
}

// ---------------------------------------------------------------------------
// Auth health fallback for non-SQLite auth states (creds-only, no secrets)
// ---------------------------------------------------------------------------

/**
 * Redacted health summary from an auth state that has no health() of its
 * own (e.g. config.auth { creds, keys } or a useMultiFileAuthState result).
 * Booleans only: never returns key material or the account JID.
 */
export function describeAuthCreds(authState) {
    const creds = authState?.state?.creds ?? authState?.creds ?? null
    const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
    const isKeyPair = value => isRecord(value) &&
        value.private instanceof Uint8Array && value.private.length === 32 &&
        value.public instanceof Uint8Array && value.public.length === 32
    const credsValid = isRecord(creds) &&
        isKeyPair(creds.noiseKey) &&
        isKeyPair(creds.signedIdentityKey) &&
        isRecord(creds.signedPreKey) &&
        isKeyPair(creds.signedPreKey.keyPair) &&
        Number.isSafeInteger(creds.registrationId)
    return {
        ok: credsValid,
        source: "creds-only",
        integrity: null,
        journalMode: null,
        counts: null,
        credsPresent: isRecord(creds),
        credsValid,
        registered: creds?.registered === true,
        mePresent: typeof creds?.me?.id === "string" && creds.me.id.length > 0,
        checkedAt: Date.now()
    }
}

// ---------------------------------------------------------------------------
// autoLogMessages: opt-in txt transcript log (default OFF)
// ---------------------------------------------------------------------------

import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

const AUTO_LOG_MEDIA = [
    ["imageMessage", "gambar"], ["videoMessage", "video"],
    ["audioMessage", "audio"], ["stickerMessage", "stiker"]
]

function unwrapForLog(message) {
    let current = message?.message || message || {}
    for (let d = 0; d < 5; d++) {
        const w = current.ephemeralMessage?.message || current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message || current.documentWithCaptionMessage?.message ||
            current.groupStatusMessageV2?.message || current.groupStatusMessage?.message
        if (!w) break
        current = w
    }
    return current
}
const cleanLine = v => String(v ?? "").replace(/\s*\r?\n\s*/g, " ⏎ ").trim()
const jidLabel = jid => String(jid || "?").split("@")[0]

export function formatAutoLogLine(message, now = Date.now) {
    const key = message?.key || {}
    const content = unwrapForLog(message)
    let body = ""
    const text = content.conversation || content.extendedTextMessage?.text ||
        content.buttonsMessage?.contentText || content.listMessage?.description ||
        content.templateMessage?.hydratedTemplate?.hydratedContentText || ""
    if (text) body = cleanLine(text)
    for (const [field, label] of AUTO_LOG_MEDIA) {
        const media = content[field]
        if (media) {
            const url = typeof media.url === "string" && media.url ? media.url : "tanpa-url"
            body = `[${label} : ${url}]` + (media.caption ? ` ${cleanLine(media.caption)}` : "")
            break
        }
    }
    if (!body && content.documentMessage) {
        const doc = content.documentMessage
        body = `[dokumen : ${cleanLine(doc.fileName || doc.url || "tanpa-nama")}${doc.fileName && doc.url ? ` ${doc.url}` : ""}]` +
            (doc.caption ? ` ${cleanLine(doc.caption)}` : "")
    }
    if (!body && content.locationMessage) {
        const loc = content.locationMessage
        body = `[lokasi : ${loc.degreesLatitude},${loc.degreesLongitude}]`
    }
    if (!body && content.contactMessage) body = `[kontak : ${cleanLine(content.contactMessage.displayName || "")}]`
    if (!body && content.reactionMessage) body = `[reaksi : ${cleanLine(content.reactionMessage.text || "")}]`
    if (!body && content.pollCreationMessage) body = `[polling : ${cleanLine(content.pollCreationMessage.name || "")}]`
    if (!body) {
        const type = Object.keys(content).find(k => k.endsWith("Message")) || "pesan"
        body = `[${type.replace(/Message$/, "")}]`
    }
    const ts = Number(message?.messageTimestamp) > 0 ? Number(message.messageTimestamp) * 1000 : now()
    const d = new Date(ts)
    const pad = n => String(n).padStart(2, "0")
    const when = `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    const sender = key.fromMe ? "Bot" : cleanLine(message?.pushName || jidLabel(key.participant || key.remoteJid))
    return `[${when}] ${jidLabel(key.remoteJid)} — ${sender}: ${body}`
}

/**
 * Opt-in transcript logger. Default OFF: nothing is written until
 * sock.yowtech.autoLogMessages({ path }) or yowtechCompat.autoLogMessages
 * is set. One readable txt line per message; media as [gambar : url].
 * Writes are async + buffered (never block the message handler). When the
 * file would exceed maxBytes (default 5MB) the oldest lines are dropped
 * and the newest tail is kept (ring), so the file never grows past the cap
 * by more than one line. exclude: array of chat/sender JIDs to skip.
 */
export function createAutoLogMessages(options = {}) {
    const opts = assertOptions(options, "autoLogMessages options")
    const path = typeof opts.path === "string" && opts.path ? opts.path : "logs/messages.txt"
    if (path.length > 4096) throw new TypeError("autoLogMessages.path terlalu panjang")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 1024 * 1024 * 1024, fallback: 5 * 1024 * 1024 })
    const flushMs = boundedInteger(opts.flushMs, "flushMs", { min: 0, max: 60000, fallback: 250 })
    const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.filter(v => typeof v === "string") : [])
    const now = typeof opts.now === "function" ? opts.now : Date.now
    let queue = []
    let queueBytes = 0
    let timer = null
    let chain = Promise.resolve()
    let currentSize = null
    let written = 0
    let dropped = 0
    let rotations = 0
    let lastError = null
    let stopped = false

    async function ensureSize() {
        if (currentSize !== null) return
        try { currentSize = (await stat(path)).size } catch { currentSize = 0 }
        await mkdir(dirname(path) || ".", { recursive: true }).catch(() => {})
    }
    async function rotate(incomingBytes) {
        // Keep the newest tail that fits in 80% of the cap.
        let existing = ""
        try { existing = await readFile(path, "utf8") } catch { /* new file */ }
        const budget = Math.max(0, Math.floor(maxBytes * 0.8) - incomingBytes)
        let tail = existing.slice(-budget)
        const nl = tail.indexOf("\n")
        if (nl >= 0) tail = tail.slice(nl + 1)
        await writeFile(path, tail, "utf8")
        currentSize = Buffer.byteLength(tail)
        rotations += 1
    }
    async function flushNow() {
        if (!queue.length) return
        let lines = queue; let bytes = queueBytes
        if (bytes > maxBytes) { // one huge burst: keep only the newest tail
            const kept = []
            let keptBytes = 0
            for (let i = lines.length - 1; i >= 0; i--) {
                const b = Buffer.byteLength(lines[i]) + 1
                if (keptBytes + b > Math.floor(maxBytes * 0.8)) break
                kept.unshift(lines[i]); keptBytes += b
            }
            lines = kept; bytes = keptBytes; rotations += 1
        }
        queue = []; queueBytes = 0
        await ensureSize()
        if (currentSize + bytes > maxBytes && currentSize > 0) await rotate(bytes)
        const chunk = lines.join("\n") + "\n"
        await appendFile(path, chunk, "utf8")
        currentSize += Buffer.byteLength(chunk)
        written += lines.length
    }
    function schedule() {
        if (timer || flushMs === 0) {
            if (flushMs === 0) chain = chain.then(flushNow).catch(e => { lastError = String(e?.message || e) })
            return
        }
        timer = setTimeout(() => {
            timer = null
            chain = chain.then(flushNow).catch(e => { lastError = String(e?.message || e) })
        }, flushMs)
        timer.unref?.()
    }
    return {
        path, maxBytes,
        log(message) {
            if (stopped) return false
            const key = message?.key || {}
            if (!key.remoteJid || exclude.has(key.remoteJid) || exclude.has(key.participant)) { dropped += 1; return false }
            const line = formatAutoLogLine(message, now)
            queue.push(line)
            queueBytes += Buffer.byteLength(line) + 1
            if (queueBytes >= 64 * 1024) {
                if (timer) { clearTimeout(timer); timer = null }
                chain = chain.then(flushNow).catch(e => { lastError = String(e?.message || e) })
            } else schedule()
            return true
        },
        async flush() {
            if (timer) { clearTimeout(timer); timer = null }
            chain = chain.then(flushNow)
            await chain
        },
        async stop() {
            stopped = true
            await this.flush().catch(e => { lastError = String(e?.message || e) })
        },
        stats() {
            return { path, maxBytes, size: currentSize, queued: queue.length, written, dropped, rotations, lastError, stopped }
        }
    }
}

// ---------------------------------------------------------------------------
// viewOnceAuto: opt-in, whitelist-only silent View Once saver (default OFF)
// ---------------------------------------------------------------------------

import { readdir, rm, writeFile as writeFileFs } from "node:fs/promises"
import { extname, join } from "node:path"
import { readViewOnce, unwrapViewOnceMessage } from "./view-once.js"

const VIEW_ONCE_EXT = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
    "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav",
    "audio/opus": "opus", "application/pdf": "pdf", "text/plain": "txt"
}
const VIEW_ONCE_TYPE_EXT = { image: "jpg", video: "mp4", ptv: "mp4", audio: "ogg", sticker: "webp", document: "bin", text: "txt" }

function normalizeWhitelistEntry(value) {
    if (typeof value !== "string") return null
    const v = value.trim()
    if (!v || v.length > 256) return null
    if (/^\d{5,20}$/.test(v)) return `${v}@s.whatsapp.net`
    if (/^[\w.-]+@[\w.-]+$/.test(v)) return v
    return null
}

function viewOnceExtension(result) {
    const mime = String(result?.mimetype || "").split(";")[0].trim().toLowerCase()
    if (VIEW_ONCE_EXT[mime]) return VIEW_ONCE_EXT[mime]
    const fromName = extname(String(result?.fileName || "")).slice(1).toLowerCase()
    if (/^[a-z0-9]{1,10}$/.test(fromName)) return fromName
    return VIEW_ONCE_TYPE_EXT[result?.type] || "bin"
}

/**
 * Silent View Once auto-saver. Whitelist is mandatory: only messages whose
 * chat JID or sender JID (participant / alt fields, bare numbers allowed)
 * is whitelisted are processed; everything else is ignored. Own messages
 * are skipped. Media is downloaded via the native readViewOnce and saved
 * as <dir>/<time>.<ext> (default .cache/ViewOnce, ext from mimetype).
 * Total folder size is capped (default 50MB): after each save the oldest
 * files are deleted until the folder fits. Nothing is sent back to chat.
 * options: { whitelist, dir, maxBytes, sock, onSaved, onError, now,
 *   readViewOnce (transport override for tests) }
 */
export function createViewOnceAuto(options = {}) {
    const opts = assertOptions(options, "viewOnceAuto options")
    const whitelist = new Set((Array.isArray(opts.whitelist) ? opts.whitelist : [])
        .map(normalizeWhitelistEntry).filter(Boolean))
    if (!whitelist.size) {
        throw new TypeError("viewOnceAuto.whitelist wajib diisi (array JID chat/pengirim atau nomor) — whitelist dulu, baru jalan")
    }
    const dir = typeof opts.dir === "string" && opts.dir ? opts.dir : ".cache/ViewOnce"
    if (dir.length > 4096) throw new TypeError("viewOnceAuto.dir terlalu panjang")
    const maxBytes = boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 1024 * 1024 * 1024, fallback: 50 * 1024 * 1024 })
    const sock = opts.sock || null
    const reader = typeof opts.readViewOnce === "function" ? opts.readViewOnce : readViewOnce
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const seen = new Set()
    let chain = Promise.resolve()
    let saved = 0, skipped = 0, failed = 0, pruned = 0, lastError = null, stopped = false, counter = 0

    const isWhitelisted = key => [key?.remoteJid, key?.remoteJidAlt, key?.participant, key?.participantAlt]
        .some(jid => typeof jid === "string" && whitelist.has(jid))

    async function prune() {
        let entries
        try { entries = await readdir(dir, { withFileTypes: true }) } catch { return 0 }
        const files = []
        for (const entry of entries) {
            if (!entry.isFile()) continue
            try {
                const st = await stat(join(dir, entry.name))
                files.push({ name: entry.name, size: st.size, mtimeMs: st.mtimeMs })
            } catch { /* vanished mid-prune */ }
        }
        let total = files.reduce((sum, f) => sum + f.size, 0)
        files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
        for (const file of files) {
            if (total <= maxBytes) break
            try { await rm(join(dir, file.name)); total -= file.size; pruned += 1 } catch { /* keep going */ }
        }
        return total
    }

    async function saveOne(message) {
        const key = message?.key || {}
        const result = await reader(sock, message, { maxBytes })
        const buffer = result?.buffer ? Buffer.from(result.buffer)
            : result?.text !== undefined ? Buffer.from(String(result.text), "utf8") : null
        if (!buffer?.length) throw new Error("viewOnceAuto: hasil readViewOnce kosong")
        if (buffer.length > maxBytes) throw new Error(`viewOnceAuto: media ${buffer.length} byte melebihi cap folder ${maxBytes}`)
        await mkdir(dir, { recursive: true })
        const d = new Date(now())
        const pad = (n, w = 2) => String(n).padStart(w, "0")
        const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
        const ext = viewOnceExtension(result)
        let name = `${stamp}.${ext}`
        // Same-millisecond saves must not overwrite each other.
        for (let i = 2; ; i += 1) {
            try { await stat(join(dir, name)); name = `${stamp}-${i}.${ext}` } catch { break }
        }
        const path = join(dir, name)
        await writeFileFs(path, buffer)
        saved += 1
        const totalBytes = await prune()
        const info = {
            path, fileName: name, bytes: buffer.length, totalBytes, maxBytes,
            type: result.type, mimetype: result.mimetype, caption: result.caption,
            chatJid: key.remoteJid, senderJid: key.participant || key.remoteJid, messageId: key.id
        }
        try { opts.onSaved?.(info) } catch { /* callback must not break saving */ }
        try { sock?.ev?.emit?.("yowtech.viewonce", info) } catch { /* optional event */ }
        return info
    }

    return {
        dir, maxBytes, whitelist: [...whitelist],
        /** Returns a Promise<info|null>; never throws, never sends chat. */
        handle(message) {
            if (stopped) return Promise.resolve(null)
            const key = message?.key || {}
            if (key.fromMe || !key.remoteJid || !isWhitelisted(key)) { skipped += 1; return Promise.resolve(null) }
            if (!unwrapViewOnceMessage(message?.message).viewOnce && !key.isViewOnce) { skipped += 1; return Promise.resolve(null) }
            const dedupeKey = `${key.remoteJid}:${key.id || ""}`
            if (key.id && seen.has(dedupeKey)) { skipped += 1; return Promise.resolve(null) }
            if (key.id) {
                seen.add(dedupeKey)
                if (seen.size > 1000) seen.delete(seen.values().next().value)
            }
            counter += 1
            const run = chain.then(() => saveOne(message)).catch(error => {
                failed += 1
                lastError = String(error?.message || error)
                try { opts.onError?.(error, message) } catch { /* silent */ }
                return null
            })
            chain = run.then(() => {})
            return run
        },
        async flush() { await chain },
        async stop() { stopped = true; await chain },
        stats() {
            return { dir, maxBytes, whitelist: [...whitelist], saved, skipped, failed, pruned, lastError, stopped }
        }
    }
}

// ---------------------------------------------------------------------------
// presenceDiary: opt-in, whitelist-only presence pattern log (default OFF)
// ---------------------------------------------------------------------------

const PRESENCE_STATES = new Set(["available", "unavailable", "composing", "recording", "paused"])

/**
 * Whitelist-only presence diary. Records presence.update events
 * (online/typing/recording/last-seen) for whitelisted contacts only into a
 * bounded local store (per-contact event cap + retention window, oldest
 * evicted). Nothing leaves the machine; no subscribe is sent on its own —
 * it only observes updates the socket already receives.
 * summary(jid) returns active-hour histogram, peak hours, last seen/online,
 * and a simple prediction of the most likely active hour.
 * options: { whitelist, maxEventsPerContact, retentionMs, now }
 */
export function createPresenceDiary(options = {}) {
    const opts = assertOptions(options, "presenceDiary options")
    const whitelist = new Set((Array.isArray(opts.whitelist) ? opts.whitelist : [])
        .map(normalizeWhitelistEntry).filter(Boolean))
    if (!whitelist.size) {
        throw new TypeError("presenceDiary.whitelist wajib diisi (array JID kontak atau nomor) — whitelist dulu, baru jalan")
    }
    const maxEvents = boundedInteger(opts.maxEventsPerContact, "maxEventsPerContact", { min: 10, max: 100_000, fallback: 2000 })
    const retentionMs = boundedInteger(opts.retentionMs, "retentionMs", { min: 60_000, max: 365 * 24 * 60 * 60 * 1000, fallback: 30 * 24 * 60 * 60 * 1000 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const contacts = new Map()
    let recorded = 0, skipped = 0, stopped = false

    const normalizeTarget = value => normalizeWhitelistEntry(value) || (typeof value === "string" ? value.trim() : null)

    function prune(contact, at) {
        const threshold = at - retentionMs
        while (contact.events.length && contact.events[0].at < threshold) contact.events.shift()
        while (contact.events.length > maxEvents) contact.events.shift()
    }

    return {
        whitelist: [...whitelist],
        /** Feed one presence.update event { id, presences }. Never throws. */
        record(event) {
            if (stopped) return 0
            let count = 0
            const at = now()
            for (const [jid, presence] of Object.entries(event?.presences || {})) {
                const target = whitelist.has(jid) ? jid
                    : whitelist.has(event?.id) && jid === event.id ? jid : null
                if (!target) { skipped += 1; continue }
                const state = PRESENCE_STATES.has(presence?.lastKnownPresence)
                    ? presence.lastKnownPresence : "available"
                let contact = contacts.get(target)
                if (!contact) { contact = { events: [], lastSeen: null, lastState: null }; contacts.set(target, contact) }
                const lastSeen = Number(presence?.lastSeen)
                if (Number.isFinite(lastSeen) && lastSeen > 0) {
                    contact.lastSeen = lastSeen < 1e12 ? lastSeen * 1000 : lastSeen
                }
                contact.lastState = state
                contact.events.push({ at, state, lastSeen: contact.lastSeen })
                prune(contact, at)
                recorded += 1; count += 1
            }
            return count
        },
        summary(jid) {
            const target = normalizeTarget(jid)
            const contact = target ? contacts.get(target) : null
            const activeHours = Array(24).fill(0)
            let online = 0, typing = 0, recording = 0, lastOnlineAt = null
            if (contact) {
                prune(contact, now())
                for (const e of contact.events) {
                    if (e.state === "available" || e.state === "composing" || e.state === "recording") {
                        activeHours[new Date(e.at).getHours()] += 1
                        lastOnlineAt = e.at
                    }
                    if (e.state === "available") online += 1
                    if (e.state === "composing") typing += 1
                    if (e.state === "recording") recording += 1
                }
            }
            const peakHours = activeHours
                .map((count, hour) => ({ hour, count }))
                .filter(h => h.count > 0)
                .sort((a, b) => b.count - a.count || a.hour - b.hour)
                .slice(0, 3)
            return {
                jid: target,
                tracked: Boolean(contact),
                whitelisted: target ? whitelist.has(target) : false,
                events: contact?.events.length || 0,
                online, typing, recording,
                currentState: contact?.lastState || null,
                lastSeen: contact?.lastSeen || null,
                lastOnlineAt,
                activeHours,
                peakHours,
                predictedActiveHour: peakHours[0]?.hour ?? null
            }
        },
        list() { return [...contacts.keys()] },
        clear(jid) {
            if (jid === undefined) { const n = contacts.size; contacts.clear(); return n }
            return contacts.delete(normalizeTarget(jid)) ? 1 : 0
        },
        stop() { stopped = true },
        stats() {
            return { whitelist: [...whitelist], contacts: contacts.size, recorded, skipped, maxEventsPerContact: maxEvents, retentionMs, stopped }
        }
    }
}
