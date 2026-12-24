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

import { appendFile, mkdir, open as openFs, readdir as readdirFs, stat, unlink, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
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
// One action = one physical line: newlines collapse to a marker and every
// other control / line-separator character is stripped, so a hostile
// pushName/caption/id can never forge extra log lines.
const cleanLine = v => String(v ?? "")
    .replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ⏎ ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .trim()
const jidLabel = jid => cleanLine(String(jid || "?").split("@")[0]) || "?"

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
            const url = typeof media.url === "string" && media.url ? cleanLine(media.url) : "tanpa-url"
            body = `[${label} : ${url}]` + (media.caption ? ` ${cleanLine(media.caption)}` : "")
            break
        }
    }
    if (!body && content.documentMessage) {
        const doc = content.documentMessage
        body = `[dokumen : ${cleanLine(doc.fileName || doc.url || "tanpa-nama")}${doc.fileName && doc.url ? ` ${cleanLine(doc.url)}` : ""}]` +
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

// --- Scope separation shared by autoLogMessages v1 + V2 action log -------
// Private and group never mix: every line is routed by chat scope to its
// own file. Scopes: private (@s.whatsapp.net/@lid/@c.us), group (@g.us),
// status (status@broadcast / group-status), newsletter (@newsletter),
// broadcast (other @broadcast). Anything unrecognized (unknown domain,
// missing "@", empty) goes to its own "unknown" bucket — it is NEVER
// silently filed as private.
export const AUTO_LOG_SCOPES = ["private", "group", "status", "newsletter", "broadcast", "unknown"]

export function classifyAutoLogScope(remoteJid, message) {
    const jid = String(remoteJid || "")
    if (jid === "status@broadcast") return "status"
    if (jid.endsWith("@g.us")) {
        const content = message ? unwrapForLog(message) : {}
        return content.groupStatusMessage || content.groupStatusMessageV2 ? "status" : "group"
    }
    if (jid.endsWith("@newsletter")) return "newsletter"
    if (jid.endsWith("@broadcast")) return "broadcast"
    if (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid") || jid.endsWith("@c.us")) return "private"
    return "unknown"
}

// logs/messages.txt -> logs/messages/group/<groupId>.txt etc: every chat
// gets its OWN file per chat ID (each group separate, each private separate).
export function autoLogScopePath(basePath, scope) {
    const base = String(basePath || "")
    const dot = base.lastIndexOf(".")
    const slash = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"))
    const root = dot > slash ? base.slice(0, dot) : base.replace(/\/+$/, "")
    return `${root}/${scope}`
}

// Sanitize a chat JID into a safe per-chat file stem. Device suffix
// (6281:12@s.whatsapp.net) collapses to the account; LID chats keep a
// ".lid" marker so a LID never collides with a phone number of same digits.
// Anything outside [A-Za-z0-9._-] becomes "_"; empty/dot-only ids fall back
// to a short hash of the raw JID. No path separators can survive.
const AUTO_LOG_KNOWN_DOMAINS = new Set(["s.whatsapp.net", "lid", "c.us", "g.us", "newsletter", "broadcast"])
export function autoLogChatFileStem(chatJid) {
    const raw = String(chatJid || "")
    const at = raw.lastIndexOf("@")
    const localRaw = at >= 0 ? raw.slice(0, at) : raw
    const domain = at >= 0 ? raw.slice(at + 1) : ""
    const local = String(localRaw || "").split(":")[0]
    const hash = () => createHash("sha256").update(`${local}@${domain}`).digest("hex").slice(0, 12)
    // Clean ids keep their readable stem (6281, 120363, 123.lid). Anything
    // sanitization had to alter — replaced/stripped chars, dots that could
    // fake the ".lid" marker, over-long ids truncation could merge, or an
    // unknown domain — gets a hash suffix of the full id so two different
    // chats can never collide into one file (a/b vs a_b, 123.lid@pn vs
    // 123@lid, long ids differing only past the truncation point).
    const clean = /^[A-Za-z0-9_-]+$/.test(local) && local.length <= 100 &&
        AUTO_LOG_KNOWN_DOMAINS.has(domain)
    if (clean) return domain === "lid" ? `${local}.lid` : local
    let stem = local.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").replace(/\.+$/, "")
    if (!stem) return `unknown-${hash()}`
    stem = stem.slice(0, 100)
    if (domain === "lid") stem = `${stem}.lid`
    return `${stem}-${hash()}`
}

// Which chat a line belongs to, for per-chat filing. Status posts file
// under the poster; group-status under the group; everything else under
// the chat JID itself.
function autoLogChatIdFor(scope, chatJid, message) {
    if (scope === "status" && chatJid === "status@broadcast") {
        return message?.key?.participant || chatJid
    }
    return chatJid
}

// Bounded per-chat ring writer: one file per (scope, chatId) under
// <rootDir>/<scope>/<stem><ext>. Bounds: per-file ring maxBytes, at most
// maxFiles files and maxTotalBytes across the tree (oldest pruned first,
// never the file just written), and a bounded in-memory queue.
function createPerChatLogWriter({ rootDir, ext = ".txt", maxBytes, flushMs, maxFiles, maxTotalBytes, maxQueueBytes, gate = null }) {
    const root = String(rootDir).replace(/\/+$/, "")
    const files = new Map() // path -> {queue, queueBytes, currentSize, lastWrite}
    let timer = null
    let chain = Promise.resolve()
    let written = 0, rotations = 0, pruned = 0, prunedQueued = 0, lastError = null, stopped = false, stopPromise = null
    let queueTotalBytes = 0, scanned = false
    const pathFor = (scope, chatJid, message) =>
        `${root}/${scope}/${autoLogChatFileStem(autoLogChatIdFor(scope, chatJid, message))}${ext}`
    const stateFor = path => {
        if (!files.has(path)) files.set(path, { queue: [], queueBytes: 0, currentSize: null, lastWrite: 0 })
        return files.get(path)
    }
    async function scanExisting() {
        if (scanned) return
        scanned = true
        for (const scope of AUTO_LOG_SCOPES) {
            let names = []
            try { names = await readdirFs(`${root}/${scope}`) } catch { continue }
            for (const name of names.slice(0, 100000)) {
                if (!name.endsWith(ext)) continue
                const path = `${root}/${scope}/${name}`
                if (files.has(path)) continue
                try {
                    const st = await stat(path)
                    if (st.isFile()) files.set(path, { queue: [], queueBytes: 0, currentSize: st.size, lastWrite: st.mtimeMs })
                } catch { /* raced delete */ }
            }
        }
    }
    // Read only the last `budget` bytes of a file (rotation tail) instead
    // of loading the whole file and slicing it per character.
    async function readTail(path, size, budget) {
        if (budget <= 0 || size <= 0) return ""
        const length = Math.min(size, budget)
        const handle = await openFs(path, "r")
        try {
            const buffer = Buffer.alloc(length)
            const { bytesRead } = await handle.read(buffer, 0, length, size - length)
            let tail = buffer.subarray(0, bytesRead).toString("utf8")
            if (size > length) {
                const nl = tail.indexOf("\n")
                tail = nl >= 0 ? tail.slice(nl + 1) : ""
            }
            return tail
        } finally { await handle.close().catch(() => {}) }
    }
    async function truncateToTail(path, st, budget) {
        const tail = await readTail(path, st.currentSize || 0, budget)
        await writeFile(path, tail, "utf8")
        st.currentSize = Buffer.byteLength(tail)
        rotations += 1
    }
    // Strict bounds even under burst: queued-but-unflushed files count
    // toward maxFiles/maxTotalBytes (estimated size), oldest first; a
    // pruned file's queued lines are dropped and counted, never silently
    // kept past the bound. The file just written is pruned last, and if
    // it alone exceeds maxTotalBytes it is tail-truncated to fit.
    async function pruneBounds(keepPath) {
        await scanExisting()
        const entries = [...files.entries()]
            .filter(([, st]) => st.currentSize !== null || st.queue.length)
            .sort((a, b) => (a[1].lastWrite - b[1].lastWrite) || (a[0] === keepPath ? 1 : b[0] === keepPath ? -1 : 0))
        const sizeOf = st => (st.currentSize || 0) + st.queueBytes
        let total = entries.reduce((sum, [, st]) => sum + sizeOf(st), 0)
        let count = entries.length
        for (const [path, st] of entries) {
            if (count <= maxFiles && total <= maxTotalBytes) break
            if (path === keepPath && count <= maxFiles) break
            if (path === keepPath && entries.length > 1 && count > maxFiles) {
                // keepPath is not exempt from maxFiles when it is the
                // oldest; fall through and prune it like any other file.
            } else if (path === keepPath) break
            if (st.queue.length) {
                prunedQueued += st.queue.length
                queueTotalBytes -= st.queueBytes
                st.queue = []; st.queueBytes = 0
            }
            try { await unlink(path) } catch { /* already gone */ }
            total -= sizeOf(st)
            count -= 1
            pruned += 1
            files.delete(path)
        }
        if (total > maxTotalBytes && keepPath && files.has(keepPath)) {
            const st = files.get(keepPath)
            const excess = total - maxTotalBytes
            const target = Math.max(0, (st.currentSize || 0) - excess)
            try { await truncateToTail(keepPath, st, target) } catch (e) { lastError = String(e?.message || e) }
        }
    }
    async function flushFile(path) {
        const st = stateFor(path)
        if (!st.queue.length) return
        let lines = st.queue; let bytes = st.queueBytes
        st.queue = []; st.queueBytes = 0; queueTotalBytes -= bytes
        if (bytes > maxBytes) {
            const kept = []; let keptBytes = 0
            for (let i = lines.length - 1; i >= 0; i--) {
                const b = Buffer.byteLength(lines[i]) + 1
                if (keptBytes + b > Math.floor(maxBytes * 0.8)) break
                kept.unshift(lines[i]); keptBytes += b
            }
            lines = kept; bytes = keptBytes; rotations += 1
        }
        if (st.currentSize === null) {
            try { st.currentSize = (await stat(path)).size } catch { st.currentSize = 0 }
            await mkdir(dirname(path) || ".", { recursive: true }).catch(() => {})
        }
        if (st.currentSize + bytes > maxBytes && st.currentSize > 0) {
            const budget = Math.max(0, Math.floor(maxBytes * 0.8) - bytes)
            try { await truncateToTail(path, st, budget) } catch { st.currentSize = 0 }
        }
        const chunk = lines.join("\n") + "\n"
        await appendFile(path, chunk, "utf8")
        st.currentSize += Buffer.byteLength(chunk)
        st.lastWrite = Date.now()
        written += lines.length
        await pruneBounds(path)
    }
    async function flushAll() {
        if (gate) { try { await gate } catch { /* previous logger stop failed; proceed */ } }
        // Drain lines queued while flushing (bounded passes; stop() blocks
        // new writes so the final drain always terminates).
        for (let pass = 0; pass < 20; pass++) {
            for (const path of [...files.keys()]) {
                try { await flushFile(path) } catch (e) { lastError = String(e?.message || e) }
            }
            if (![...files.values()].some(st => st.queue.length)) break
        }
        await pruneBounds(null).catch(e => { lastError = String(e?.message || e) })
    }
    function enqueueFlush() {
        chain = chain.then(flushAll).catch(e => { lastError = String(e?.message || e) })
    }
    function schedule() {
        if (flushMs === 0) { enqueueFlush(); return }
        if (timer) return
        // Ref'd on purpose (no unref): a pending flush must not be cancelled
        // by an idle event loop on Node 22; stop()/flush() clear it.
        timer = setTimeout(() => { timer = null; enqueueFlush() }, flushMs)
    }
    return {
        rootDir: root, pathFor,
        write(scope, chatJid, line, message) {
            if (stopped || !AUTO_LOG_SCOPES.includes(scope) || !chatJid) return false
            line = String(line).replace(/[\r\n\u2028\u2029]+/g, " ⏎ ")
                .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
            const bytes = Buffer.byteLength(line) + 1
            if (queueTotalBytes + bytes > maxQueueBytes) return false
            const path = pathFor(scope, chatJid, message)
            const st = stateFor(path)
            st.queue.push(line)
            st.queueBytes += bytes
            queueTotalBytes += bytes
            if (queueTotalBytes >= 64 * 1024) {
                if (timer) { clearTimeout(timer); timer = null }
                enqueueFlush()
            } else schedule()
            return true
        },
        async flush() {
            if (timer) { clearTimeout(timer); timer = null }
            chain = chain.catch(() => {}).then(flushAll)
            await chain
        },
        async stop() {
            if (stopPromise) return stopPromise
            stopped = true
            stopPromise = this.flush().catch(e => { lastError = String(e?.message || e) })
            return stopPromise
        },
        stats() {
            const sizes = {}; let queued = 0, fileCount = 0, totalBytes = 0
            for (const [path, st] of files) {
                queued += st.queue.length
                if (st.currentSize !== null) { fileCount += 1; totalBytes += st.currentSize }
                sizes[path.slice(root.length + 1)] = st.currentSize
            }
            return { sizes, queued, written, rotations, pruned, prunedQueued, files: fileCount, totalBytes, lastError, stopped }
        }
    }
}

function autoLogBounds(opts) {
    return {
        maxBytes: boundedInteger(opts.maxBytes, "maxBytes", { min: 1024, max: 1024 * 1024 * 1024, fallback: 5 * 1024 * 1024 }),
        flushMs: boundedInteger(opts.flushMs, "flushMs", { min: 0, max: 60000, fallback: 250 }),
        maxFiles: boundedInteger(opts.maxFiles, "maxFiles", { min: 1, max: 100000, fallback: 500 }),
        maxTotalBytes: boundedInteger(opts.maxTotalBytes, "maxTotalBytes", { min: 1024, max: 1024 * 1024 * 1024, fallback: 100 * 1024 * 1024 }),
        maxQueueBytes: boundedInteger(opts.maxQueueBytes, "maxQueueBytes", { min: 1024, max: 64 * 1024 * 1024, fallback: 1024 * 1024 })
    }
}

/**
 * Opt-in transcript logger. Default OFF: nothing is written until
 * sock.yowtech.autoLogMessages({ path }) or yowtechCompat.autoLogMessages
 * is set. One readable txt line per message; media as [gambar : url].
 * Per-chat files: `path` is the base (default logs/messages.txt) and its
 * stem becomes the root dir — logs/messages/private/<number>.txt,
 * logs/messages/group/<groupId>.txt, logs/messages/status/<poster>.txt,
 * logs/messages/newsletter/<id>.txt, logs/messages/broadcast/<id>.txt,
 * logs/messages/unknown/<id>.txt for unrecognized chat domains (never
 * silently filed as private) — every group and every private chat has
 * its own file, nothing mixes. Sanitized/ambiguous ids get a hash suffix
 * so distinct chats cannot collide into one file.
 * Writes are async + buffered, one physical line per message (control
 * characters stripped). Bounds are strict even under burst, queued files
 * included: each file rings at maxBytes (default 5MB, tail-read
 * rotation), at most maxFiles files (default 500) and maxTotalBytes
 * (default 100MB) across the tree, oldest pruned first (a pruned file's
 * queued lines are dropped and counted in stats().prunedQueued);
 * in-memory queue capped at maxQueueBytes (default 1MB).
 * exclude: chat/sender JIDs to skip.
 */
export function createAutoLogMessages(options = {}) {
    const opts = assertOptions(options, "autoLogMessages options")
    const path = typeof opts.path === "string" && opts.path ? opts.path : "logs/messages.txt"
    if (path.length > 4096) throw new TypeError("autoLogMessages.path terlalu panjang")
    const bounds = autoLogBounds(opts)
    const { maxBytes } = bounds
    const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.filter(v => typeof v === "string") : [])
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const dot = path.lastIndexOf(".")
    const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    const rootDir = dot > slash ? path.slice(0, dot) : path
    const ext = dot > slash ? path.slice(dot) : ".txt"
    const paths = Object.fromEntries(AUTO_LOG_SCOPES.map(scope => [scope, `${rootDir}/${scope}`]))
    const writer = createPerChatLogWriter({ rootDir, ext, ...bounds, gate: typeof opts._gate?.then === "function" ? opts._gate : null })
    let dropped = 0
    return {
        path, paths, rootDir, maxBytes, maxFiles: bounds.maxFiles, maxTotalBytes: bounds.maxTotalBytes,
        pathFor: (chatJid, message) => writer.pathFor(classifyAutoLogScope(chatJid, message), chatJid, message),
        log(message) {
            const key = message?.key || {}
            if (!key.remoteJid || exclude.has(key.remoteJid) || exclude.has(key.participant)) { dropped += 1; return false }
            const scope = classifyAutoLogScope(key.remoteJid, message)
            if (!writer.write(scope, key.remoteJid, formatAutoLogLine(message, now), message)) { dropped += 1; return false }
            return true
        },
        flush: () => writer.flush(),
        stop: () => writer.stop(),
        stats() {
            const s = writer.stats()
            return { path, paths, rootDir, maxBytes, maxFiles: bounds.maxFiles, maxTotalBytes: bounds.maxTotalBytes, sizes: s.sizes, files: s.files, totalBytes: s.totalBytes, pruned: s.pruned, prunedQueued: s.prunedQueued, queued: s.queued, written: s.written, dropped, rotations: s.rotations, lastError: s.lastError, stopped: s.stopped }
        }
    }
}

// ---------------------------------------------------------------------------
// autoLogMessagesV2Action: opt-in per-action log, scope-separated files
// ---------------------------------------------------------------------------

const AUTO_LOG_ACTIONS = ["message", "reaction", "edit", "delete", "poll-vote", "presence", "group-participants", "newsletter-reaction"]

function compactActionBody(message) {
    const content = unwrapForLog(message)
    const text = content.conversation || content.extendedTextMessage?.text ||
        content.buttonsMessage?.contentText || content.listMessage?.description || ""
    if (text) return cleanLine(text).slice(0, 500)
    for (const [field, label] of AUTO_LOG_MEDIA) {
        const media = content[field]
        if (media) return `[${label}]` + (media.caption ? ` ${cleanLine(media.caption).slice(0, 200)}` : "")
    }
    if (content.documentMessage) return `[dokumen : ${cleanLine(content.documentMessage.fileName || "tanpa-nama")}]`
    if (content.locationMessage) return `[lokasi : ${content.locationMessage.degreesLatitude},${content.locationMessage.degreesLongitude}]`
    if (content.contactMessage) return `[kontak : ${cleanLine(content.contactMessage.displayName || "")}]`
    if (content.pollCreationMessage) return `[polling : ${cleanLine(content.pollCreationMessage.name || "")}]`
    const type = Object.keys(content).find(k => k.endsWith("Message")) || "pesan"
    return `[${type.replace(/Message$/, "")}]`
}

export function formatAutoLogActionLine({ action, scope, chatJid, senderJid, messageId, pushName, detail, at }, now = Date.now) {
    const d = new Date(at || now())
    const pad = n => String(n).padStart(2, "0")
    const when = `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    const who = pushName ? `${cleanLine(pushName)} <${cleanLine(senderJid) || "?"}>` : (cleanLine(senderJid) || "?")
    return `[${when}] [${cleanLine(scope)}] [${cleanLine(action)}] chat=${cleanLine(chatJid) || "?"} sender=${who}${messageId ? ` id=${cleanLine(messageId)}` : ""}${detail ? ` ${cleanLine(detail)}` : ""}`
}

/**
 * Opt-in action logger (v2). Default OFF. Records every user action —
 * message, reaction, edit, delete/revoke, poll-vote, presence/typing,
 * group participant changes, newsletter reactions — into per-chat files
 * under `dir` (default logs/actions): private/<number>.txt,
 * group/<groupId>.txt, status/<poster>.txt, newsletter/<id>.txt,
 * broadcast/<id>.txt, unknown/<id>.txt for unrecognized chat domains
 * (never silently filed as private). Every group and private chat has
 * its own file; sanitized/ambiguous ids get a hash suffix against
 * collisions. One physical line per action (control characters in
 * pushName/summary/ids stripped).
 * Bounds as v1, strict under burst: per-file ring maxBytes (5MB),
 * maxFiles (500), maxTotalBytes (100MB), queue maxQueueBytes (1MB).
 * options: { dir,
 * maxBytes, maxFiles, maxTotalBytes, maxQueueBytes, flushMs, exclude,
 * actions (subset to record), now }.
 * No media URLs/tokens are logged, only a compact content summary.
 */
export function createAutoLogMessagesV2Action(options = {}) {
    const opts = assertOptions(options, "autoLogMessagesV2Action options")
    const dir = typeof opts.dir === "string" && opts.dir ? opts.dir : "logs/actions"
    if (dir.length > 4096) throw new TypeError("autoLogMessagesV2Action.dir terlalu panjang")
    const bounds = autoLogBounds(opts)
    const { maxBytes } = bounds
    const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.filter(v => typeof v === "string") : [])
    const actions = new Set(Array.isArray(opts.actions) && opts.actions.length
        ? opts.actions.filter(a => AUTO_LOG_ACTIONS.includes(a)) : AUTO_LOG_ACTIONS)
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const rootDir = dir.replace(/\/+$/, "")
    const paths = Object.fromEntries(AUTO_LOG_SCOPES.map(scope => [scope, `${rootDir}/${scope}`]))
    const writer = createPerChatLogWriter({ rootDir, ext: ".txt", ...bounds, gate: typeof opts._gate?.then === "function" ? opts._gate : null })
    const presenceState = new Map()
    let dropped = 0
    const byAction = {}

    function record(action, chatJid, senderJid, messageId, pushName, detail, message) {
        if (!actions.has(action) || !chatJid || exclude.has(chatJid) || exclude.has(senderJid)) { dropped += 1; return false }
        const scope = classifyAutoLogScope(chatJid, message)
        const line = formatAutoLogActionLine({ action, scope, chatJid, senderJid, messageId, pushName, detail }, now)
        if (!writer.write(scope, chatJid, line, message)) { dropped += 1; return false }
        byAction[action] = (byAction[action] || 0) + 1
        return true
    }
    const senderOf = key => key?.fromMe ? "Bot" : (key?.participant || key?.remoteJid)
    const tsOf = message => Number(message?.messageTimestamp) > 0 ? Number(message.messageTimestamp) * 1000 : undefined

    return {
        dir, paths, rootDir, maxBytes, maxFiles: bounds.maxFiles, maxTotalBytes: bounds.maxTotalBytes,
        pathFor: (chatJid, message) => writer.pathFor(classifyAutoLogScope(chatJid, message), chatJid, message),
        /** messages.upsert message: message/reaction/edit/delete/poll-vote. */
        handleMessage(message) {
            const key = message?.key || {}
            if (!key.remoteJid) { dropped += 1; return false }
            const content = unwrapForLog(message)
            const proto = content.protocolMessage
            let action = "message", detail = compactActionBody(message), targetId = key.id
            if (content.reactionMessage) {
                action = "reaction"
                targetId = content.reactionMessage.key?.id || key.id
                detail = `[reaksi : ${cleanLine(content.reactionMessage.text || "(dihapus)")}]`
            } else if (proto && (proto.type === 0 || proto.type === "REVOKE")) {
                action = "delete"; targetId = proto.key?.id || key.id; detail = "[revoke]"
            } else if (content.editedMessage || (proto && (proto.type === 14 || proto.type === "MESSAGE_EDIT"))) {
                action = "edit"
                targetId = proto?.key?.id || key.id
                detail = compactActionBody(content.editedMessage || proto?.editedMessage || message)
            } else if (content.pollUpdateMessage) {
                action = "poll-vote"
                targetId = content.pollUpdateMessage.pollCreationMessageKey?.id || key.id
                detail = "[vote]"
            }
            const at = tsOf(message)
            if (!actions.has(action) || exclude.has(key.remoteJid) || exclude.has(key.participant)) { dropped += 1; return false }
            const scope = classifyAutoLogScope(key.remoteJid, message)
            const line = formatAutoLogActionLine({
                action, scope, chatJid: key.remoteJid, senderJid: senderOf(key),
                messageId: targetId, pushName: key.fromMe ? null : message?.pushName, detail, at
            }, now)
            if (!writer.write(scope, key.remoteJid, line, message)) { dropped += 1; return false }
            byAction[action] = (byAction[action] || 0) + 1
            return true
        },
        /** messages.reaction entries: [{ key, reaction: { text, key } }] */
        handleReaction(entries) {
            let ok = false
            for (const entry of (Array.isArray(entries) ? entries : []).slice(0, 1000)) {
                const key = entry?.key || {}
                const text = entry?.reaction?.text
                ok = record("reaction", key.remoteJid, senderOf(key), key.id, null,
                    `[reaksi : ${cleanLine(text || "(dihapus)")}]`) || ok
            }
            return ok
        },
        /** messages.update entries: edits/deletes arriving as updates. */
        handleUpdate(updates) {
            let ok = false
            for (const update of (Array.isArray(updates) ? updates : []).slice(0, 1000)) {
                const key = update?.key || {}
                const msg = update?.update?.message
                if (!key.remoteJid || !msg) continue
                const content = unwrapForLog({ message: msg })
                const proto = content.protocolMessage
                if (content.editedMessage || (proto && (proto.type === 14 || proto.type === "MESSAGE_EDIT"))) {
                    ok = record("edit", key.remoteJid, senderOf(key), proto?.key?.id || key.id, null,
                        compactActionBody(content.editedMessage || proto?.editedMessage || { message: msg })) || ok
                } else if (proto && (proto.type === 0 || proto.type === "REVOKE")) {
                    ok = record("delete", key.remoteJid, senderOf(key), proto.key?.id || key.id, null, "[revoke]") || ok
                }
            }
            return ok
        },
        /** messages.delete: { keys } or { jid, all: true } */
        handleDelete(event) {
            let ok = false
            if (event?.all && event?.jid) {
                return record("delete", event.jid, "Bot", null, null, "[hapus semua]")
            }
            for (const key of (event?.keys || []).slice(0, 1000)) {
                ok = record("delete", key?.remoteJid, senderOf(key), key?.id, null, "[dihapus]") || ok
            }
            return ok
        },
        /** presence.update: { id, presences: { [jid]: { lastKnownPresence } } } — changes only. */
        handlePresence(event) {
            let ok = false
            const chatJid = event?.id
            if (!chatJid || !event?.presences) return false
            for (const [jid, presence] of Object.entries(event.presences).slice(0, 100)) {
                const state = presence?.lastKnownPresence || presence?.presence || "unknown"
                const mapKey = `${chatJid}|${jid}`
                if (presenceState.get(mapKey) === state) continue
                if (presenceState.size >= 10000) presenceState.delete(presenceState.keys().next().value)
                presenceState.set(mapKey, state)
                ok = record("presence", chatJid, jid, null, null, `[${cleanLine(state)}]`) || ok
            }
            return ok
        },
        /** group-participants.update: { id, participants, action, author } */
        handleGroupParticipants(event) {
            if (!event?.id) return false
            const participants = (event.participants || []).slice(0, 100)
                .map(p => typeof p === "string" ? p : (p?.id || p?.jid || "?")).join(",")
            return record("group-participants", event.id, event.author || "?", null, null,
                `[${cleanLine(event.action || "?")}] ${participants}`)
        },
        /** newsletter.reaction: { id, serverId, reaction: { code, count } } */
        handleNewsletterReaction(event) {
            if (!event?.id) return false
            const code = event.reaction?.code || ""
            return record("newsletter-reaction", event.id, "?", event.serverId ? String(event.serverId) : null, null,
                `[reaksi : ${cleanLine(code || "(dihapus)")}]`)
        },
        flush: () => writer.flush(),
        stop: () => writer.stop(),
        stats() {
            const s = writer.stats()
            return { dir, paths, rootDir, maxBytes, maxFiles: bounds.maxFiles, maxTotalBytes: bounds.maxTotalBytes, sizes: s.sizes, files: s.files, totalBytes: s.totalBytes, pruned: s.pruned, prunedQueued: s.prunedQueued, queued: s.queued, written: s.written, dropped, byAction: { ...byAction }, rotations: s.rotations, lastError: s.lastError, stopped: s.stopped }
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
