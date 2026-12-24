// rememberMedia — Yowtech's bounded media recall cache (MediaCache).
//
// Opt-in, default OFF, in-memory only. Remembers media the bot has seen
// or sent so a plugin can reuse it (resend/quote/download again)
// without re-downloading. Two explicit storage modes:
//
// - buffer: caller hands over bytes (Buffer/Uint8Array); a copy is
//   stored and copies are returned.
// - descriptor: caller hands over a raw message; only the fields
//   needed to re-send are kept (kind, mimetype, caption, fileLength,
//   url, directPath, mediaKey, hashes). Those fields include media
//   credentials, so descriptors stay in memory only, expire on TTL
//   (default 1h, matching media URL lifetime), are never logged, and
//   stats()/list() never expose them.
//
// Bounds are enforced for real: maxEntries, maxBytes (total, counting
// descriptor JSON size), maxEntryBytes, TTL expiry, LRU eviction.
// Oversize entries are refused, never partially stored.

const MEDIA_KINDS = {
    imageMessage: "image",
    videoMessage: "video",
    ptvMessage: "video",
    audioMessage: "audio",
    documentMessage: "document",
    stickerMessage: "sticker"
}
const DESCRIPTOR_FIELDS = [
    "url", "directPath", "mediaKey", "fileEncSha256", "fileSha256",
    "fileLength", "mimetype", "caption", "fileName", "seconds",
    "width", "height", "ptt", "gifPlayback", "isAnimated"
]

function boundedInteger(value, name, { min, max, fallback }) {
    if (value === undefined) return fallback
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new RangeError(`${name} harus integer ${min}..${max}`)
    }
    return value
}

function unwrap(message) {
    let current = message || {}
    for (let depth = 0; depth < 8; depth += 1) {
        const wrapped = current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message ||
            current.documentWithCaptionMessage?.message
        if (!wrapped) break
        current = wrapped
    }
    return current
}

function descriptorOf(raw) {
    const message = unwrap(raw?.message ?? raw)
    for (const [type, kind] of Object.entries(MEDIA_KINDS)) {
        const content = message?.[type]
        if (!content || typeof content !== "object") continue
        const descriptor = { kind, type }
        for (const field of DESCRIPTOR_FIELDS) {
            const value = content[field]
            if (value === undefined || value === null) continue
            // Binary credential fields are stored base64 so the entry
            // size accounting and copies stay honest.
            descriptor[field] = value instanceof Uint8Array
                ? Buffer.from(value).toString("base64")
                : typeof value?.toNumber === "function" ? value.toNumber()
                : value
        }
        return descriptor
    }
    return null
}

function descriptorBytes(descriptor) {
    return Buffer.byteLength(JSON.stringify(descriptor), "utf8")
}

export function createRememberMedia(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("createRememberMedia options harus object")
    }
    const maxEntries = boundedInteger(options.maxEntries, "maxEntries", { min: 1, max: 100_000, fallback: 200 })
    const maxBytes = boundedInteger(options.maxBytes, "maxBytes", { min: 1, max: 4 * 1024 * 1024 * 1024, fallback: 64 * 1024 * 1024 })
    const maxEntryBytes = boundedInteger(options.maxEntryBytes, "maxEntryBytes", { min: 1, max: 4 * 1024 * 1024 * 1024, fallback: 16 * 1024 * 1024 })
    const ttlMs = boundedInteger(options.ttlMs, "ttlMs", { min: 0, max: 30 * 24 * 60 * 60 * 1000, fallback: 60 * 60 * 1000 })
    const now = typeof options.now === "function" ? options.now : Date.now

    const entries = new Map() // key -> entry (LRU order)
    let totalBytes = 0
    let hits = 0
    let misses = 0
    let evictions = 0
    let refused = 0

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
    function store(key, entry) {
        if (entry.bytes > maxEntryBytes || entry.bytes > maxBytes) { refused += 1; return false }
        pruneExpired(now())
        remove(key)
        while (entries.size >= maxEntries || totalBytes + entry.bytes > maxBytes) {
            const oldest = entries.keys().next().value
            if (oldest === undefined) break
            remove(oldest)
            evictions += 1
        }
        entries.set(key, entry)
        totalBytes += entry.bytes
        return true
    }
    function keyOf(input, opts) {
        if (typeof opts.id === "string" && opts.id) return opts.id.slice(0, 512)
        const chat = input?.key?.remoteJid
        const id = input?.key?.id
        if (typeof id === "string" && id) return chat ? `${chat}:${id}`.slice(0, 512) : id
        return null
    }
    function find(key) {
        if (typeof key !== "string" || !key) return null
        let entry = entries.get(key)
        let foundKey = key
        if (!entry) {
            // Recall by bare message id when it matches exactly one entry.
            const matches = [...entries.keys()].filter(k => k.endsWith(`:${key}`))
            if (matches.length === 1) { foundKey = matches[0]; entry = entries.get(foundKey) }
        }
        if (!entry) return null
        if (ttlMs && entry.expiresAt <= now()) { remove(foundKey); return null }
        entries.delete(foundKey) // LRU refresh
        entries.set(foundKey, entry)
        return { key: foundKey, entry }
    }
    function publicEntry(key, entry) {
        const out = {
            key,
            kind: entry.kind,
            mimetype: entry.mimetype || "",
            caption: entry.caption || "",
            bytes: entry.bytes,
            mode: entry.mode,
            storedAt: entry.storedAt,
            expiresAt: entry.expiresAt === Infinity ? null : entry.expiresAt
        }
        if (entry.mode === "buffer") out.buffer = Buffer.from(entry.buffer)
        if (entry.mode === "descriptor") out.descriptor = { ...entry.descriptor }
        out.content = (extra = {}) => {
            if (entry.mode === "buffer") {
                return { [entry.kind]: Buffer.from(entry.buffer), mimetype: entry.mimetype, caption: entry.caption || undefined, ...extra }
            }
            const d = { ...entry.descriptor }
            const type = d.type
            delete d.kind
            delete d.type
            for (const field of ["mediaKey", "fileEncSha256", "fileSha256"]) {
                if (typeof d[field] === "string") d[field] = Buffer.from(d[field], "base64")
            }
            return { [entry.kind]: d, ...extra, _rememberedType: type }
        }
        return out
    }

    const cache = {
        /**
         * remember(buffer, { id, kind, mimetype, caption }) or
         * remember(rawMessage, { id? }) for descriptor mode.
         * Returns the key, or false when refused (oversize/no media).
         */
        remember(input, opts = {}) {
            if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
                throw new TypeError("remember options harus object")
            }
            const key = keyOf(input, opts)
            if (!key) { refused += 1; return false }
            const at = now()
            const expiresAt = ttlMs ? at + ttlMs : Infinity
            if (input instanceof Uint8Array) {
                const buffer = Buffer.from(input)
                const entry = {
                    mode: "buffer",
                    kind: typeof opts.kind === "string" && opts.kind ? opts.kind : "document",
                    mimetype: typeof opts.mimetype === "string" ? opts.mimetype.slice(0, 128) : "",
                    caption: typeof opts.caption === "string" ? opts.caption.slice(0, 4096) : "",
                    buffer,
                    bytes: buffer.byteLength,
                    storedAt: at,
                    expiresAt
                }
                return store(key, entry) ? key : false
            }
            const descriptor = descriptorOf(input)
            if (!descriptor) { refused += 1; return false }
            const entry = {
                mode: "descriptor",
                kind: descriptor.kind,
                mimetype: descriptor.mimetype || "",
                caption: typeof descriptor.caption === "string" ? descriptor.caption.slice(0, 4096) : "",
                descriptor,
                bytes: descriptorBytes(descriptor),
                storedAt: at,
                expiresAt
            }
            return store(key, entry) ? key : false
        },
        /** Auto-capture helper for messages.upsert payloads (opt-in wiring). */
        rememberUpsert(event) {
            let count = 0
            for (const message of (event?.messages || []).slice(0, 1000)) {
                if (cache.remember(message)) count += 1
            }
            return count
        },
        recall(key) {
            const found = find(key)
            if (!found) { misses += 1; return null }
            hits += 1
            return publicEntry(found.key, found.entry)
        },
        has(key) {
            return Boolean(find(key))
        },
        delete(key) {
            const found = find(key)
            return found ? remove(found.key) : false
        },
        clear() {
            entries.clear()
            totalBytes = 0
        },
        /** Redacted listing: no buffers, no descriptor credentials. */
        list() {
            pruneExpired(now())
            return [...entries].map(([key, entry]) => ({
                key,
                kind: entry.kind,
                mimetype: entry.mimetype || "",
                bytes: entry.bytes,
                mode: entry.mode,
                storedAt: entry.storedAt,
                expiresAt: entry.expiresAt === Infinity ? null : entry.expiresAt
            }))
        },
        stats() {
            pruneExpired(now())
            return {
                entries: entries.size, bytes: totalBytes,
                maxEntries, maxBytes, maxEntryBytes, ttlMs,
                hits, misses, evictions, refused
            }
        },
        stop() {
            cache.clear()
            return cache.stats()
        }
    }
    return cache
}
