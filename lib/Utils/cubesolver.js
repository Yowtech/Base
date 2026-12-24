// CubeSolver — Yowtech's LID <-> phone-number identity map.
//
// Pair to CubeLens (Conan's JidResolver + MentionJid): it learns
// LID/phone pairs from server-set alt fields (key.remoteJidAlt,
// key.participantAlt, the bot's own user id/lid, explicit group
// participants) so a later LID-only message still resolves m.number to
// the real 62... number. Opt-in, default OFF, bounded LRU, in-memory
// only (export/restore for caller-owned persistence).
//
// Anti-poisoning: a pair is accepted only when one side is a valid LID
// JID and the other a valid phone-number JID, learning sources are
// server-set key fields (never message content/contextInfo, which the
// sender controls), and a conflicting pair never overwrites a known
// mapping unless the caller explicitly opts into trust: "latest".

const LID_DOMAINS = new Set(["lid", "hosted.lid"])
const PHONE_DOMAINS = new Set(["s.whatsapp.net", "c.us", "hosted", "pn"])

function boundedInteger(value, name, { min, max, fallback }) {
    if (value === undefined) return fallback
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new RangeError(`${name} harus integer ${min}..${max}`)
    }
    return value
}

function parseJid(jid) {
    if (typeof jid !== "string") return null
    const trimmed = jid.trim()
    const at = trimmed.lastIndexOf("@")
    if (at <= 0) return null
    const user = trimmed.slice(0, at).split(":")[0].split(".")[0]
    const domain = trimmed.slice(at + 1).toLowerCase()
    if (!/^\d+$/.test(user)) return null
    return { user, domain }
}

/** Valid LID JID -> "123@lid", else null. */
export function cubeSolverLidJid(jid) {
    const parsed = parseJid(jid)
    if (!parsed || !LID_DOMAINS.has(parsed.domain)) return null
    if (!/^\d{5,20}$/.test(parsed.user)) return null
    return `${parsed.user}@lid`
}

/** Valid phone-number JID (or bare number) -> "62...@s.whatsapp.net", else null. */
export function cubeSolverPhoneJid(jid) {
    if (typeof jid === "string" && /^[1-9]\d{6,14}$/.test(jid.trim())) {
        return `${jid.trim()}@s.whatsapp.net`
    }
    const parsed = parseJid(jid)
    if (!parsed || !PHONE_DOMAINS.has(parsed.domain)) return null
    if (!/^[1-9]\d{6,14}$/.test(parsed.user)) return null
    return `${parsed.user}@s.whatsapp.net`
}

const USER_JID_SUFFIX = /@(s\.whatsapp\.net|c\.us|lid|pn|alt)$/i

/** Strip device suffix and domain: "6281:12@s.whatsapp.net" -> "6281". */
export function cubeSolverNormalize(jid = "") {
    return String(jid ?? "").split(":")[0]
        .replace(/@(s\.whatsapp\.net|c\.us|lid|pn|alt)$/i, "").trim()
}

export function preserveMentionJid(value) {
    if (typeof value !== "string") return null
    const jid = value.trim()
    if (!jid || !USER_JID_SUFFIX.test(jid)) return null
    const [user, domain] = jid.split("@")
    return `${user.split(":")[0].split(".")[0]}@${domain.toLowerCase()}`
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
    const digits = raw.split("@")[0].split(":")[0].replace(/\D/g, "")
    if (digits.length < 7 || digits.length > 15) return null
    if (digits.startsWith("0")) return `62${digits.slice(1)}`
    if (digits.startsWith("62")) return digits
    return `62${digits}`
}

export function phoneJid(value) {
    const digits = phoneDigits(value)
    return digits ? `${digits}@s.whatsapp.net` : null
}

export function createCubeSolver(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("createCubeSolver options harus object")
    }
    const maxEntries = boundedInteger(options.maxEntries, "maxEntries", { min: 1, max: 100_000, fallback: 5000 })
    const ttlMs = boundedInteger(options.ttlMs, "ttlMs", { min: 0, max: 365 * 24 * 60 * 60 * 1000, fallback: 30 * 24 * 60 * 60 * 1000 })
    const trust = options.trust ?? "first"
    if (trust !== "first" && trust !== "latest") throw new TypeError('trust harus "first" atau "latest"')
    const now = typeof options.now === "function" ? options.now : Date.now
    let nativeSock = options.sock ?? null

    // lidJid -> { phoneJid, expiresAt }; phoneJid -> lidJid (reverse index)
    const byLid = new Map()
    const byPhone = new Map()
    let learned = 0
    let conflicts = 0
    let rejected = 0
    let evictions = 0

    function remove(lidJid) {
        const entry = byLid.get(lidJid)
        if (!entry) return false
        byLid.delete(lidJid)
        if (byPhone.get(entry.phoneJid) === lidJid) byPhone.delete(entry.phoneJid)
        return true
    }
    function pruneExpired(at) {
        if (!ttlMs) return
        for (const [lidJid, entry] of byLid) {
            if (entry.expiresAt <= at) remove(lidJid)
        }
    }
    function touch(lidJid, entry) {
        byLid.delete(lidJid)
        byLid.set(lidJid, entry)
    }

    function learn(a, b) {
        const lidJid = cubeSolverLidJid(a) || cubeSolverLidJid(b)
        const phoneJid = cubeSolverPhoneJid(a) || cubeSolverPhoneJid(b)
        // Both sides must validate, one LID one phone; anything else
        // (group/newsletter/broadcast/malformed/same-side) is refused.
        if (!lidJid || !phoneJid) { rejected += 1; return false }
        const at = now()
        pruneExpired(at)
        const existing = byLid.get(lidJid)
        const reverse = byPhone.get(phoneJid)
        if (existing?.phoneJid === phoneJid && reverse === lidJid) {
            touch(lidJid, existing)
            if (ttlMs) existing.expiresAt = at + ttlMs
            return true
        }
        if ((existing && existing.phoneJid !== phoneJid) || (reverse && reverse !== lidJid)) {
            conflicts += 1
            if (trust !== "latest") return false
            if (existing) remove(lidJid)
            if (reverse) remove(reverse)
        }
        while (byLid.size >= maxEntries) {
            const oldest = byLid.keys().next().value
            if (oldest === undefined) break
            remove(oldest)
            evictions += 1
        }
        byLid.set(lidJid, { phoneJid, expiresAt: ttlMs ? at + ttlMs : Infinity })
        byPhone.set(phoneJid, lidJid)
        learned += 1
        return true
    }

    function learnFromMessage(raw) {
        const key = raw?.key
        if (!key || typeof key !== "object") return 0
        let count = 0
        // Server-set key pairs only. contextInfo/quoted/mentions are
        // sender-controlled content and are never learned from.
        if (key.remoteJid && key.remoteJidAlt && learn(key.remoteJid, key.remoteJidAlt)) count += 1
        if (key.participant && key.participantAlt && learn(key.participant, key.participantAlt)) count += 1
        return count
    }

    function learnFromParticipants(participants) {
        if (!Array.isArray(participants)) return 0
        let count = 0
        for (const p of participants.slice(0, 10_000)) {
            if (!p || typeof p !== "object") continue
            const lid = p.lid || (cubeSolverLidJid(p.id) ? p.id : null)
            const phone = p.phoneNumber || (cubeSolverPhoneJid(p.id) ? p.id : null)
            if (lid && phone && learn(lid, phone)) count += 1
        }
        return count
    }

    function phoneJidFor(jid) {
        const phone = cubeSolverPhoneJid(jid)
        if (phone) return phone
        const lid = cubeSolverLidJid(jid)
        if (!lid) return null
        const entry = byLid.get(lid)
        if (!entry) return null
        if (ttlMs && entry.expiresAt <= now()) { remove(lid); return null }
        touch(lid, entry)
        return entry.phoneJid
    }
    function lidJidFor(jid) {
        const lid = cubeSolverLidJid(jid)
        if (lid) return lid
        const phone = cubeSolverPhoneJid(jid)
        if (!phone) return null
        const mapped = byPhone.get(phone)
        if (!mapped) return null
        const entry = byLid.get(mapped)
        if (!entry || (ttlMs && entry.expiresAt <= now())) { remove(mapped); return null }
        touch(mapped, entry)
        return mapped
    }

    const solver = {
        learn,
        learnFromMessage,
        learnFromParticipants,
        /** Attach a sock for its own id/lid pair + native lidMapping lookups. */
        attach(sock) {
            nativeSock = sock ?? null
            if (sock?.user?.id && sock?.user?.lid) learn(sock.user.id, sock.user.lid)
            return solver
        },
        /** "62..." for a LID/phone JID or bare number, else null. Sync, map only. */
        numberFor(jid) {
            const phoneJid = phoneJidFor(jid)
            return phoneJid ? phoneJid.split("@")[0] : null
        },
        phoneJidFor,
        lidJidFor,
        /**
         * JID to put in mentionedJid for a target: prefer phone JID
         * (default) or LID when known; unknown targets pass through
         * cleaned, never invented.
         */
        mentionJid(target, { prefer = "pn" } = {}) {
            if (prefer === "lid") return lidJidFor(target) || phoneJidFor(target) || null
            return phoneJidFor(target) || lidJidFor(target) || null
        },
        mentions(targets, opts) {
            const list = Array.isArray(targets) ? targets : [targets]
            return [...new Set(list.map(t => solver.mentionJid(t, opts)).filter(Boolean))]
        },
        /**
         * Async resolve: map first, then the sock's native signal
         * lidMapping store when attached (local store lookup, no
         * metadata fetch). Learned native pairs are validated too.
         */
        async resolve(jid) {
            const known = phoneJidFor(jid)
            if (known) return known
            const lid = cubeSolverLidJid(jid)
            const getPNForLID = nativeSock?.signalRepository?.lidMapping?.getPNForLID
            if (lid && typeof getPNForLID === "function") {
                try {
                    const pn = await getPNForLID.call(nativeSock.signalRepository.lidMapping, lid)
                    if (pn && learn(lid, pn)) return phoneJidFor(lid)
                } catch { /* native store is best-effort */ }
            }
            return null
        },
        async resolveLid(jid) {
            const known = lidJidFor(jid)
            if (known) return known
            const phone = cubeSolverPhoneJid(jid)
            const getLIDForPN = nativeSock?.signalRepository?.lidMapping?.getLIDForPN
            if (phone && typeof getLIDForPN === "function") {
                try {
                    const lid = await getLIDForPN.call(nativeSock.signalRepository.lidMapping, phone)
                    if (lid && learn(lid, phone)) return lidJidFor(phone)
                } catch { /* best-effort */ }
            }
            return null
        },
        /** Snapshot for caller-owned persistence: [[lidJid, phoneJid], ...]. */
        entries() {
            pruneExpired(now())
            return [...byLid].map(([lidJid, entry]) => [lidJid, entry.phoneJid])
        },
        /** Restore a snapshot; every pair is re-validated/conflict-checked. */
        restore(entries) {
            if (!Array.isArray(entries)) throw new TypeError("restore memerlukan array pasangan [lid, phone]")
            let count = 0
            for (const pair of entries.slice(0, maxEntries)) {
                if (Array.isArray(pair) && learn(pair[0], pair[1])) count += 1
            }
            return count
        },
        delete(jid) {
            const lid = cubeSolverLidJid(jid) || lidJidFor(jid)
            return lid ? remove(lid) : false
        },
        clear() {
            byLid.clear()
            byPhone.clear()
        },
        stats() {
            pruneExpired(now())
            return { entries: byLid.size, size: byLid.size, maxEntries, ttlMs, trust, learned, conflicts, rejected, evictions }
        },
        // Aliases (Conan JidResolver/MentionJid naming).
        learnPair: learn,
        remember: learnFromMessage,
        phoneFor: jid => solver.numberFor(jid),
        getPhone: jid => solver.numberFor(jid),
        lidFor: lidJidFor,
        jidFor: target => solver.mentionJid(target),
        toJid: target => solver.mentionJid(target),
        identityFor: jid => solver.numberFor(jid) || String(jid || "").split("@")[0].split(":")[0],
        getIdentity: jid => solver.identityFor(jid),
        usernameFor: () => null,
        getUsername: () => null,
        has: jid => Boolean(phoneJidFor(jid) || lidJidFor(jid)),
        normalize: cubeSolverNormalize,
        preserveMentionJid,
        uniqueMentionJids,
        mentionToken,
        phoneDigits,
        phoneJid
    }
    if (nativeSock) solver.attach(nativeSock)
    return solver
}
