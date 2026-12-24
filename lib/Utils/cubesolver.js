// CubeSolver — Yowtech's LID <-> phone-number identity map.
//
// CubeLens reads one message; CubeSolver remembers identity pairs seen
// across messages. WhatsApp often carries both forms once
// (participant + participantAlt, remoteJid + remoteJidAlt), then later
// messages may carry only the LID. Learning the pair once lets
// m.number resolve to the real 62... number afterwards instead of
// falling back to the LID id. Pairs are only ever learned from data
// WhatsApp actually sent — a number is never invented/guessed.
//
// Opt-in and bounded: per-socket instance (no global map), capped
// entries with LRU eviction, TTL expiry, device suffixes stripped.

const PHONE_DOMAINS = new Set(["s.whatsapp.net", "c.us", "pn", "alt"])
const USER_JID_SUFFIX = /@(s\.whatsapp\.net|c\.us|lid|pn|alt)$/i
const DEFAULT_MAX_ENTRIES = 10000
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_SCAN_NODES = 2000
const MAX_SCAN_DEPTH = 8

/** Strip device/agent suffix and domain: "6281:12@s.whatsapp.net" -> "6281". */
export function cubeSolverNormalize(jid = "") {
    return String(jid ?? "")
        .split(":")[0]
        .replace(/@(s\.whatsapp\.net|c\.us|lid|pn|alt)$/i, "")
        .trim()
}

function cleanJid(value) {
    if (typeof value !== "string" || !value) return ""
    const [user, domain] = value.trim().split("@")
    if (!domain) return ""
    return `${user.split(":")[0].split(".")[0]}@${domain.toLowerCase()}`
}

function domainOf(jid) {
    return cleanJid(jid).split("@")[1] || ""
}

function phoneDigitsOf(value) {
    // A phone side may arrive as a phone-domain JID or bare digits
    // (phoneNumber fields). LID/alt-user ids are never a phone.
    if (value == null) return null
    const raw = String(value).trim()
    if (!raw) return null
    if (raw.includes("@")) {
        if (!PHONE_DOMAINS.has(domainOf(raw))) return null
        const digits = cubeSolverNormalize(raw).replace(/\D/g, "")
        return digits.length >= 7 && digits.length <= 15 ? digits : null
    }
    const digits = raw.replace(/\D/g, "")
    return digits.length >= 7 && digits.length <= 15 ? digits : null
}

// --- Mention helpers (Conan MentionJid parity) ---

export function preserveMentionJid(value) {
    if (typeof value !== "string") return null
    const jid = value.trim()
    return jid && USER_JID_SUFFIX.test(jid) ? cleanJid(jid) : null
}

export function uniqueMentionJids(values) {
    if (!Array.isArray(values)) return []
    const result = []
    const seen = new Set()
    for (const value of values) {
        const jid = preserveMentionJid(value)
        if (!jid || seen.has(jid)) continue
        seen.add(jid)
        result.push(jid)
    }
    return result
}

export function mentionToken(value) {
    const jid = preserveMentionJid(value)
    if (!jid) return null
    const userId = jid.split("@")[0]
    return userId ? `@${userId}` : null
}

/** Conan parity: bare/local numbers are read as Indonesian (62). */
export function phoneDigits(value) {
    if (value == null) return null
    const raw = String(value).trim()
    if (!raw || /@(lid|alt)$/i.test(raw)) return null
    const local = raw.split("@")[0].split(":")[0]
    const digits = local.replace(/\D/g, "")
    if (digits.length < 7 || digits.length > 15) return null
    if (digits.startsWith("0")) return `62${digits.slice(1)}`
    if (digits.startsWith("62")) return digits
    return `62${digits}`
}

export function phoneJid(value) {
    const digits = phoneDigits(value)
    return digits ? `${digits}@s.whatsapp.net` : null
}

/**
 * Create a CubeSolver identity map.
 * options: { maxEntries = 10000, ttlMs = 30d, now = Date.now }
 */
export function createCubeSolver(options = {}) {
    const maxEntries = Math.max(1, Math.min(100000, Math.trunc(Number(options.maxEntries)) || DEFAULT_MAX_ENTRIES))
    const ttlMs = options.ttlMs === undefined
        ? DEFAULT_TTL_MS
        : Math.max(0, Number(options.ttlMs) || 0)
    const now = typeof options.now === "function" ? options.now : Date.now
    // lidJid -> { phone, username, at } ; insertion order = LRU order.
    const byLid = new Map()
    const lidByPhone = new Map()
    let learned = 0

    function expired(entry) {
        return ttlMs > 0 && now() - entry.at > ttlMs
    }

    function drop(lidJid) {
        const entry = byLid.get(lidJid)
        if (entry?.phone && lidByPhone.get(entry.phone) === lidJid) lidByPhone.delete(entry.phone)
        byLid.delete(lidJid)
    }

    function prune() {
        if (ttlMs > 0) {
            for (const [lidJid, entry] of byLid) if (expired(entry)) drop(lidJid)
        }
        while (byLid.size > maxEntries) drop(byLid.keys().next().value)
    }

    function ensure(lidJid) {
        let entry = byLid.get(lidJid)
        if (entry && expired(entry)) { drop(lidJid); entry = null }
        if (!entry) {
            entry = { phone: null, username: null, at: now() }
            byLid.set(lidJid, entry)
        } else {
            // Refresh LRU position + TTL on re-learn.
            byLid.delete(lidJid)
            entry.at = now()
            byLid.set(lidJid, entry)
        }
        return entry
    }

    /** Learn one explicit pair; either order (lid, phone) or (phone, lid). */
    function learnPair(a, b) {
        const ja = cleanJid(typeof a === "string" ? a : "")
        const jb = cleanJid(typeof b === "string" ? b : "")
        let lidJid = null
        let phone = null
        if (domainOf(ja) === "lid") { lidJid = ja; phone = phoneDigitsOf(b) }
        else if (domainOf(jb) === "lid") { lidJid = jb; phone = phoneDigitsOf(a) }
        if (!lidJid || !phone) return false
        const entry = ensure(lidJid)
        if (entry.phone && entry.phone !== phone && lidByPhone.get(entry.phone) === lidJid) {
            lidByPhone.delete(entry.phone)
        }
        if (entry.phone !== phone) learned += 1
        entry.phone = phone
        lidByPhone.set(phone, lidJid)
        prune()
        return true
    }

    function learnUsername(lidValue, username) {
        const lidJid = cleanJid(typeof lidValue === "string" ? lidValue : "")
        if (domainOf(lidJid) !== "lid" || !username) return false
        ensure(lidJid).username = String(username).replace(/^@/, "").trim() || null
        prune()
        return true
    }

    /**
     * Deep-scan message/key/context objects for identity pairs
     * (Conan JidResolver.remember parity, bounded scan).
     * Returns how many pairs were learned/refreshed.
     */
    function learn(...sources) {
        const visited = new WeakSet()
        let nodes = 0
        let pairs = 0
        const pair = (x, y) => { if (learnPair(x, y)) pairs += 1 }
        function scan(value, depth) {
            if (!value || typeof value !== "object" || depth > MAX_SCAN_DEPTH) return
            if (visited.has(value)) return
            visited.add(value)
            if (++nodes > MAX_SCAN_NODES) return
            pair(value.participant, value.participantAlt)
            pair(value.remoteJid, value.remoteJidAlt)
            pair(value.sender, value.senderAlt)
            pair(value.id, value.phoneNumber)
            pair(value.jid, value.phoneNumber)
            pair(value.lid, value.phoneNumber)
            if (value.username) {
                learnUsername(value.id, value.username)
                learnUsername(value.lid, value.username)
                learnUsername(value.participant, value.username)
            }
            for (const item of Object.values(value)) {
                if (item && typeof item === "object") scan(item, depth + 1)
                if (nodes > MAX_SCAN_NODES) return
            }
        }
        for (const source of sources) scan(source, 0)
        return pairs
    }

    function entryFor(jid) {
        const clean = cleanJid(typeof jid === "string" ? jid : "")
        if (domainOf(clean) !== "lid") return null
        const entry = byLid.get(clean)
        if (!entry) return null
        if (expired(entry)) { drop(clean); return null }
        return entry
    }

    /** Phone digits for a JID, or null when unknown (never invented). */
    function phoneFor(jid) {
        const entry = entryFor(jid)
        if (entry?.phone) return entry.phone
        return phoneDigitsOf(jid)
    }

    /** Conan resolve()/number() parity: phone when known, else bare id. */
    function resolve(jid = "") {
        return phoneFor(jid) ?? cubeSolverNormalize(jid)
    }

    function usernameFor(jid) {
        return entryFor(jid)?.username ?? null
    }

    function identityFor(jid = "") {
        const entry = entryFor(jid)
        return entry?.username ?? entry?.phone ?? cubeSolverNormalize(jid)
    }

    /** LID JID paired with a phone number/JID, or null. */
    function lidFor(value) {
        const phone = phoneDigitsOf(value)
        if (!phone) return null
        const lidJid = lidByPhone.get(phone)
        if (!lidJid) return null
        if (!entryFor(lidJid)) return null
        return lidJid
    }

    /**
     * Best JID for a target: phone JID when the number is known,
     * otherwise the cleaned original JID (an unknown LID stays LID —
     * unlike Conan toJid, no phone domain is invented for it).
     */
    function jidFor(value) {
        const phone = phoneFor(value)
        if (phone) return `${phone}@s.whatsapp.net`
        return cleanJid(typeof value === "string" ? value : "") || null
    }

    function has(jid) {
        return Boolean(entryFor(jid))
    }

    function clear() {
        byLid.clear()
        lidByPhone.clear()
    }

    function stats() {
        prune()
        return { size: byLid.size, maxEntries, ttlMs, learned }
    }

    return {
        learn,
        remember: learn,
        learnPair,
        learnUsername,
        resolve,
        numberFor: resolve,
        number: resolve,
        phoneFor,
        getPhone: phoneFor,
        usernameFor,
        getUsername: usernameFor,
        identityFor,
        getIdentity: identityFor,
        lidFor,
        jidFor,
        toJid: jidFor,
        has,
        clear,
        stats,
        normalize: cubeSolverNormalize,
        preserveMentionJid,
        uniqueMentionJids,
        mentionToken,
        phoneDigits,
        phoneJid
    }
}
