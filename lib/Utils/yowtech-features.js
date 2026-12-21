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
