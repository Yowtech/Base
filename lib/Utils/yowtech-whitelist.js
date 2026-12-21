// Yowtech whitelist features (opt-in, bounded, non-breaking).
// Factories are pure/local until installYowtechCompatibility wires them to
// socket events; nothing here runs by default and nothing sends chat on its
// own except the explicit send/undo/capsule/retry calls the owner enables.

import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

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
export function normalizeYowtechWhitelistEntry(value) {
    if (typeof value !== "string") return null
    const v = value.trim()
    if (!v || v.length > 256) return null
    if (/^\d{5,20}$/.test(v)) return `${v}@s.whatsapp.net`
    if (/^[\w.-]+@[\w.-]+$/.test(v)) return v
    return null
}
function whitelistSet(list) {
    return new Set((Array.isArray(list) ? list : []).map(normalizeYowtechWhitelistEntry).filter(Boolean))
}
function keyMatches(set, key) {
    if (!set.size) return true
    return [key?.remoteJid, key?.remoteJidAlt, key?.participant, key?.participantAlt]
        .some(jid => typeof jid === "string" && set.has(jid))
}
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
export function yowtechMessageText(message) {
    const c = unwrap(message)
    const text = c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption ||
        c.videoMessage?.caption || c.documentMessage?.caption || ""
    return typeof text === "string" ? text.slice(0, 100000) : ""
}
function evict(map, cap) { while (map.size > cap) map.delete(map.keys().next().value) }

// 1. Anti-delete vault -------------------------------------------------------
/** Captures messages (whitelist chats if given) and, when a REVOKE protocol
 * message arrives, moves the original into a bounded vault + emits
 * yowtech.antidelete. list()/get() expose vault entries to the owner only. */
export function createAntiDeleteVault(options = {}) {
    const opts = assertOptions(options, "antiDeleteVault options")
    const whitelist = whitelistSet(opts.whitelist)
    const maxCaptured = boundedInteger(opts.maxCaptured, "maxCaptured", { min: 10, max: 100000, fallback: 2000 })
    const maxVault = boundedInteger(opts.maxVault, "maxVault", { min: 1, max: 100000, fallback: 500 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const captured = new Map(), vault = new Map()
    let deleted = 0, missed = 0, stopped = false
    const idOf = key => `${key?.remoteJid || ""}:${key?.id || ""}`
    return {
        whitelist: [...whitelist],
        handle(message) {
            if (stopped || !message?.key?.remoteJid || !message.key.id) return null
            const content = unwrap(message)
            const proto = content.protocolMessage
            const isRevoke = proto && (proto.type === 0 || proto.type === "REVOKE") && proto.key?.id
            if (isRevoke) {
                const targetKey = { remoteJid: proto.key.remoteJid || message.key.remoteJid, id: proto.key.id }
                if (!keyMatches(whitelist, targetKey) && !keyMatches(whitelist, message.key)) return null
                const original = captured.get(idOf(targetKey))
                if (!original) { missed += 1; return null }
                const entry = { key: targetKey, message: original, deletedBy: message.key.participant || message.key.remoteJid, deletedAt: now(), text: yowtechMessageText(original) }
                vault.delete(idOf(targetKey)); vault.set(idOf(targetKey), entry); evict(vault, maxVault)
                deleted += 1
                try { opts.onDeleted?.(entry) } catch {}
                try { sock?.ev?.emit?.("yowtech.antidelete", entry) } catch {}
                return entry
            }
            if (message.key.fromMe && opts.includeOwn !== true) return null
            if (!keyMatches(whitelist, message.key)) return null
            captured.delete(idOf(message.key)); captured.set(idOf(message.key), message); evict(captured, maxCaptured)
            return null
        },
        list(limit = 50) { return [...vault.values()].slice(-boundedInteger(limit, "limit", { min: 0, max: 10000, fallback: 50 })) },
        get(chatJid, id) { return vault.get(`${chatJid}:${id}`) || null },
        clear() { const n = vault.size; vault.clear(); captured.clear(); return n },
        stop() { stopped = true },
        stats() { return { captured: captured.size, vault: vault.size, deleted, missed, maxCaptured, maxVault, whitelist: [...whitelist], stopped } }
    }
}

// 2. Group metadata cache ----------------------------------------------------
/** TTL cache over sock.groupMetadata with event invalidation
 * (groups.update / group-participants.update wired by compat layer). */
export function createGroupMetadataCache(options = {}) {
    const opts = assertOptions(options, "groupMetadataCache options")
    const ttlMs = boundedInteger(opts.ttlMs, "ttlMs", { min: 0, max: 86400000, fallback: 5 * 60 * 1000 })
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 100000, fallback: 500 })
    const sock = opts.sock || null
    const fetcher = typeof opts.fetch === "function" ? opts.fetch : (jid => sock.groupMetadata(jid))
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const cache = new Map(), inflight = new Map()
    let hits = 0, misses = 0, invalidations = 0, stopped = false
    return {
        async get(jid, { force = false } = {}) {
            if (typeof jid !== "string" || !jid.endsWith("@g.us")) throw new TypeError("groupMetadataCache.get memerlukan JID grup")
            if (stopped) throw new Error("groupMetadataCache sudah stop")
            const hit = cache.get(jid)
            if (!force && hit && (ttlMs === 0 || hit.at + ttlMs > now())) { hits += 1; cache.delete(jid); cache.set(jid, hit); return hit.metadata }
            if (inflight.has(jid)) return inflight.get(jid)
            misses += 1
            const run = Promise.resolve().then(() => fetcher(jid)).then(metadata => {
                cache.delete(jid); cache.set(jid, { metadata, at: now() }); evict(cache, maxEntries)
                return metadata
            }).finally(() => inflight.delete(jid))
            inflight.set(jid, run)
            return run
        },
        peek(jid) { const hit = cache.get(jid); return hit && (ttlMs === 0 || hit.at + ttlMs > now()) ? hit.metadata : null },
        invalidate(jid) {
            if (jid === undefined) { const n = cache.size; cache.clear(); invalidations += n; return n }
            const had = cache.delete(jid); if (had) invalidations += 1; return had ? 1 : 0
        },
        handleEvent(event) { // groups.update array or group-participants.update
            const items = Array.isArray(event) ? event : [event]
            let n = 0
            for (const item of items) { const jid = item?.id || item?.jid; if (typeof jid === "string") n += this.invalidate(jid) }
            return n
        },
        isAdmin(metadata, jid) {
            const p = metadata?.participants?.find(x => x.id === jid || x.phoneNumber === jid || x.lid === jid)
            return metadata?.owner === jid || p?.admin === "admin" || p?.admin === "superadmin"
        },
        stop() { stopped = true; cache.clear() },
        stats() { return { entries: cache.size, hits, misses, invalidations, ttlMs, maxEntries, stopped } }
    }
}

// 3. Retry receipt tracker ---------------------------------------------------
/** Tracks sent messages until delivery/read receipt (messages.update
 * status >= 3). sweep() retries overdue entries via onRetry or resend
 * content through sock, up to maxRetries, then reports failed. */
export function createReceiptTracker(options = {}) {
    const opts = assertOptions(options, "receiptTracker options")
    const timeoutMs = boundedInteger(opts.timeoutMs, "timeoutMs", { min: 1000, max: 86400000, fallback: 60000 })
    const maxRetries = boundedInteger(opts.maxRetries, "maxRetries", { min: 0, max: 20, fallback: 2 })
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 100000, fallback: 1000 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const pending = new Map()
    let delivered = 0, retried = 0, failed = 0, stopped = false, timer = null
    const idOf = key => `${key?.remoteJid || ""}:${key?.id || ""}`
    const tracker = {
        track(key, content) {
            if (!key?.remoteJid || !key?.id) throw new TypeError("receiptTracker.track memerlukan key {remoteJid,id}")
            pending.delete(idOf(key))
            pending.set(idOf(key), { key, content, sentAt: now(), retries: 0 })
            evict(pending, maxEntries)
            return pending.get(idOf(key))
        },
        handleUpdate(update) {
            const items = Array.isArray(update) ? update : [update]
            let acked = 0
            for (const item of items) {
                const key = item?.key, status = Number(item?.update?.status ?? item?.status)
                if (key && status >= 3 && pending.delete(idOf(key))) { delivered += 1; acked += 1 }
            }
            return acked
        },
        async sweep(at = now()) {
            const results = { retried: 0, failed: 0, pending: 0 }
            for (const [id, entry] of [...pending]) {
                if (entry.sentAt + timeoutMs > at) { results.pending += 1; continue }
                if (entry.retries >= maxRetries) {
                    pending.delete(id); failed += 1; results.failed += 1
                    try { opts.onFailed?.(entry) } catch {}
                    try { sock?.ev?.emit?.("yowtech.receipt-failed", entry) } catch {}
                    continue
                }
                entry.retries += 1; entry.sentAt = at; retried += 1; results.retried += 1
                try {
                    if (typeof opts.onRetry === "function") await opts.onRetry(entry)
                    else if (entry.content !== undefined && sock?.sendMessage) {
                        const sent = await sock.sendMessage(entry.key.remoteJid, entry.content)
                        if (sent?.key?.id && sent.key.id !== entry.key.id) {
                            pending.delete(id); entry.key = sent.key; pending.set(idOf(sent.key), entry)
                        }
                    }
                } catch { /* next sweep retries/fails */ }
            }
            return results
        },
        pending() { return [...pending.values()] },
        start(intervalMs = 30000) {
            if (timer) return tracker
            timer = setInterval(() => tracker.sweep().catch(() => {}), boundedInteger(intervalMs, "intervalMs", { min: 1000, max: 3600000, fallback: 30000 }))
            timer.unref?.()
            return tracker
        },
        stop() { stopped = true; if (timer) clearInterval(timer); timer = null },
        stats() { return { pending: pending.size, delivered, retried, failed, timeoutMs, maxRetries, stopped } }
    }
    if (opts.autoSweep) tracker.start(opts.autoSweep === true ? undefined : opts.autoSweep)
    return tracker
}

// 4. Undo send ---------------------------------------------------------------
/** Remembers recently sent messages; undo() deletes-for-everyone within
 * windowMs (default 10s). send() wraps sock.sendMessage + registers. */
export function createUndoSend(options = {}) {
    const opts = assertOptions(options, "undoSend options")
    const windowMs = boundedInteger(opts.windowMs, "windowMs", { min: 1000, max: 3600000, fallback: 10000 })
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 10000, fallback: 100 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const sent = []
    let undone = 0, stopped = false
    const prune = () => { const t = now(); while (sent.length && sent[0].at + windowMs <= t) sent.shift() }
    return {
        register(key) {
            if (!key?.remoteJid || !key?.id) throw new TypeError("undoSend.register memerlukan key {remoteJid,id}")
            sent.push({ key, at: now() }); while (sent.length > maxEntries) sent.shift()
            return key
        },
        async send(jid, content, sendOptions) {
            if (!sock?.sendMessage) throw new Error("undoSend.send memerlukan sock")
            const result = await sock.sendMessage(jid, content, sendOptions)
            if (result?.key) this.register(result.key)
            return result
        },
        async undo(key) {
            prune()
            const index = key ? sent.findIndex(e => e.key.remoteJid === key.remoteJid && e.key.id === key.id) : sent.length - 1
            if (index < 0) return { ok: false, reason: "expired-or-unknown" }
            const [entry] = sent.splice(index, 1)
            if (!sock?.sendMessage) throw new Error("undoSend.undo memerlukan sock")
            await sock.sendMessage(entry.key.remoteJid, { delete: entry.key })
            undone += 1
            return { ok: true, key: entry.key }
        },
        list() { prune(); return sent.map(e => ({ key: e.key, expiresInMs: Math.max(0, e.at + windowMs - now()) })) },
        stop() { stopped = true; sent.length = 0 },
        stats() { prune(); return { undoable: sent.length, undone, windowMs, stopped } }
    }
}

// 5. Chat time capsule -------------------------------------------------------
/** Local scheduled messages (no server scheduled_timestamp). Optional JSON
 * persistence path; content must be JSON-serializable when persisted. */
export function createTimeCapsule(options = {}) {
    const opts = assertOptions(options, "timeCapsule options")
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 10000, fallback: 200 })
    const path = typeof opts.path === "string" && opts.path ? opts.path : null
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const capsules = new Map()
    let sentCount = 0, failed = 0, stopped = false, timer = null
    async function persist() {
        if (!path) return
        await mkdir(dirname(path) || ".", { recursive: true }).catch(() => {})
        await writeFile(path, JSON.stringify([...capsules.values()]), "utf8").catch(() => {})
    }
    function arm() {
        if (timer) clearTimeout(timer)
        if (stopped || !capsules.size) return
        const next = Math.min(...[...capsules.values()].map(c => c.at))
        timer = setTimeout(() => capsule.runDue().catch(() => {}), Math.min(Math.max(0, next - now()), 2147483647))
        timer.unref?.()
    }
    const capsule = {
        async load() {
            if (!path) return 0
            try {
                const list = JSON.parse(await readFile(path, "utf8"))
                for (const c of Array.isArray(list) ? list.slice(-maxEntries) : []) {
                    if (c?.id && c?.jid && Number.isFinite(c.at)) capsules.set(c.id, c)
                }
            } catch {}
            arm()
            return capsules.size
        },
        async schedule(jid, content, when) {
            if (typeof jid !== "string" || !jid) throw new TypeError("timeCapsule.schedule memerlukan jid")
            const at = typeof when === "number" && when < 1e12 && when > 0 ? now() + when
                : when instanceof Date ? when.getTime() : Number(when)
            if (!Number.isFinite(at) || at <= now()) throw new TypeError("timeCapsule waktu harus di masa depan (timestamp ms, Date, atau delay ms <1e12)")
            if (capsules.size >= maxEntries) throw new RangeError(`timeCapsule penuh (maks ${maxEntries})`)
            const entry = { id: randomUUID(), jid, content: typeof content === "string" ? { text: content } : content, at, createdAt: now() }
            capsules.set(entry.id, entry)
            await persist(); arm()
            return entry
        },
        async cancel(id) { const had = capsules.delete(id); if (had) { await persist(); arm() } return had },
        list() { return [...capsules.values()].sort((a, b) => a.at - b.at) },
        async runDue(at = now()) {
            const due = capsule.list().filter(c => c.at <= at)
            const results = []
            for (const entry of due) {
                capsules.delete(entry.id)
                try {
                    if (typeof opts.onSend === "function") await opts.onSend(entry)
                    else if (sock?.sendMessage) await sock.sendMessage(entry.jid, entry.content)
                    else throw new Error("timeCapsule memerlukan sock atau onSend")
                    sentCount += 1; results.push({ id: entry.id, ok: true })
                } catch (error) {
                    failed += 1; results.push({ id: entry.id, ok: false, error: String(error?.message || error).slice(0, 200) })
                    try { opts.onError?.(error, entry) } catch {}
                }
            }
            if (due.length) await persist()
            arm()
            return results
        },
        stop() { stopped = true; if (timer) clearTimeout(timer); timer = null },
        stats() { return { pending: capsules.size, sent: sentCount, failed, maxEntries, path, stopped } }
    }
    if (path) capsule.load().catch(() => {})
    return capsule
}

// 6. Auto-quote archive ------------------------------------------------------
/** Counts replies quoting a message; archives it once replies reach
 * threshold. Whitelist chats optional. */
export function createQuoteArchive(options = {}) {
    const opts = assertOptions(options, "quoteArchive options")
    const whitelist = whitelistSet(opts.whitelist)
    const threshold = boundedInteger(opts.threshold, "threshold", { min: 1, max: 1000, fallback: 3 })
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 100000, fallback: 500 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const counts = new Map(), archive = new Map()
    let stopped = false
    return {
        whitelist: [...whitelist],
        handle(message) {
            if (stopped || !message?.key?.remoteJid || !keyMatches(whitelist, message.key)) return null
            const content = unwrap(message)
            const ctx = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo ||
                content.videoMessage?.contextInfo || content.documentMessage?.contextInfo
            const stanzaId = ctx?.stanzaId
            if (!stanzaId) return null
            const id = `${message.key.remoteJid}:${stanzaId}`
            const entry = counts.get(id) || { chatJid: message.key.remoteJid, messageId: stanzaId, quoted: ctx.quotedMessage || null, participant: ctx.participant || null, replies: 0, firstAt: now() }
            entry.replies += 1; entry.lastAt = now()
            counts.delete(id); counts.set(id, entry); evict(counts, maxEntries * 4)
            if (entry.replies >= threshold && !archive.has(id)) {
                archive.set(id, entry); evict(archive, maxEntries)
                try { opts.onArchived?.(entry) } catch {}
                try { sock?.ev?.emit?.("yowtech.quote-archive", entry) } catch {}
                return entry
            }
            return null
        },
        list(limit = 50) { return [...archive.values()].sort((a, b) => b.replies - a.replies).slice(0, boundedInteger(limit, "limit", { min: 0, max: 10000, fallback: 50 })) },
        stop() { stopped = true },
        stats() { return { tracked: counts.size, archived: archive.size, threshold, whitelist: [...whitelist], stopped } }
    }
}

// 7. Silent poll -------------------------------------------------------------
/** Anonymous polls: votes recorded by voter (one per voter, changeable),
 * results only returned by explicit results() call (owner-side API). */
export function createSilentPoll(options = {}) {
    const opts = assertOptions(options, "silentPoll options")
    const maxPolls = boundedInteger(opts.maxPolls, "maxPolls", { min: 1, max: 10000, fallback: 100 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const polls = new Map()
    let stopped = false
    return {
        create(question, choices, meta = {}) {
            if (typeof question !== "string" || !question.trim()) throw new TypeError("silentPoll question wajib")
            if (!Array.isArray(choices) || choices.length < 2 || choices.length > 12 || choices.some(c => typeof c !== "string" || !c.trim())) {
                throw new TypeError("silentPoll choices harus 2-12 string")
            }
            if (polls.size >= maxPolls) polls.delete(polls.keys().next().value)
            const poll = { id: randomUUID(), question: question.slice(0, 500), choices: choices.map(c => c.slice(0, 100)), chatJid: meta.chatJid || null, createdAt: now(), closed: false, votes: new Map() }
            polls.set(poll.id, poll)
            return { id: poll.id, question: poll.question, choices: poll.choices, chatJid: poll.chatJid }
        },
        vote(pollId, voter, choice) {
            const poll = polls.get(pollId)
            if (!poll || poll.closed || stopped) return { ok: false, reason: poll ? "closed" : "unknown-poll" }
            if (typeof voter !== "string" || !voter) throw new TypeError("silentPoll voter wajib")
            const index = typeof choice === "number" ? choice - 1 : poll.choices.findIndex(c => c.toLowerCase() === String(choice).trim().toLowerCase())
            if (index < 0 || index >= poll.choices.length) return { ok: false, reason: "invalid-choice" }
            poll.votes.set(voter, index)
            return { ok: true, pollId, choice: index + 1 }
        },
        /** Parse a chat reply like "2" against the newest open poll in chat. */
        handle(message) {
            const text = yowtechMessageText(message).trim()
            if (!/^\d{1,2}$/.test(text) || !message?.key?.remoteJid) return null
            const poll = [...polls.values()].reverse().find(p => !p.closed && (!p.chatJid || p.chatJid === message.key.remoteJid))
            if (!poll) return null
            const voter = message.key.participant || message.key.remoteJid
            const result = this.vote(poll.id, voter, Number(text))
            return result.ok ? result : null
        },
        results(pollId) {
            const poll = polls.get(pollId)
            if (!poll) return null
            const counts = poll.choices.map((choice, i) => ({ choice, votes: [...poll.votes.values()].filter(v => v === i).length }))
            return { id: poll.id, question: poll.question, closed: poll.closed, totalVotes: poll.votes.size, counts }
        },
        close(pollId) { const poll = polls.get(pollId); if (!poll) return null; poll.closed = true; return this.results(pollId) },
        list() { return [...polls.values()].map(p => ({ id: p.id, question: p.question, chatJid: p.chatJid, closed: p.closed, totalVotes: p.votes.size })) },
        stop() { stopped = true },
        stats() { return { polls: polls.size, maxPolls, stopped } }
    }
}

// 8. Keyword sentinel --------------------------------------------------------
/** Watches whitelisted chats (or all if no whitelist) for keywords; hits are
 * bounded, emitted as yowtech.keyword, never replied to in chat. */
export function createKeywordSentinel(options = {}) {
    const opts = assertOptions(options, "keywordSentinel options")
    const keywords = (Array.isArray(opts.keywords) ? opts.keywords : [])
        .filter(k => typeof k === "string" && k.trim()).map(k => k.trim().slice(0, 100))
    if (!keywords.length) throw new TypeError("keywordSentinel.keywords wajib diisi (array kata)")
    const whitelist = whitelistSet(opts.whitelist)
    const maxHits = boundedInteger(opts.maxHits, "maxHits", { min: 1, max: 100000, fallback: 500 })
    const sock = opts.sock || null
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const hits = []
    let stopped = false
    return {
        keywords, whitelist: [...whitelist],
        handle(message) {
            if (stopped || !message?.key?.remoteJid || message.key.fromMe) return null
            if (!keyMatches(whitelist, message.key)) return null
            const text = yowtechMessageText(message)
            if (!text) return null
            const lower = text.toLowerCase()
            const keyword = keywords.find(k => lower.includes(k.toLowerCase()))
            if (!keyword) return null
            const hit = { keyword, chatJid: message.key.remoteJid, senderJid: message.key.participant || message.key.remoteJid, messageId: message.key.id, text: text.slice(0, 500), at: now() }
            hits.push(hit); while (hits.length > maxHits) hits.shift()
            try { opts.onHit?.(hit) } catch {}
            try { sock?.ev?.emit?.("yowtech.keyword", hit) } catch {}
            return hit
        },
        list(limit = 50) { return hits.slice(-boundedInteger(limit, "limit", { min: 0, max: 10000, fallback: 50 })) },
        clear() { const n = hits.length; hits.length = 0; return n },
        stop() { stopped = true },
        stats() { return { hits: hits.length, keywords, whitelist: [...whitelist], maxHits, stopped } }
    }
}

// 9. Media fingerprint -------------------------------------------------------
/** Detects repeated media by content hash (buffer) or WhatsApp fileSha256
 * metadata, bounded LRU. check() reports first-seen vs duplicate + count. */
export function createMediaFingerprint(options = {}) {
    const opts = assertOptions(options, "mediaFingerprint options")
    const maxEntries = boundedInteger(opts.maxEntries, "maxEntries", { min: 1, max: 1000000, fallback: 5000 })
    const now = typeof opts.now === "function" ? opts.now : Date.now
    const seen = new Map()
    let checks = 0, duplicates = 0, stopped = false
    function fingerprintOf(input) {
        if (input instanceof Uint8Array) return createHash("sha256").update(input).digest("hex")
        const content = unwrap(input)
        const media = content.imageMessage || content.videoMessage || content.audioMessage ||
            content.documentMessage || content.stickerMessage
        const hash = media?.fileSha256 || media?.fileEncSha256
        if (hash instanceof Uint8Array && hash.length) return Buffer.from(hash).toString("hex")
        if (typeof hash === "string" && hash) return hash
        return null
    }
    return {
        fingerprintOf,
        check(input, meta = {}) {
            if (stopped) return null
            const fingerprint = fingerprintOf(input)
            if (!fingerprint) return null
            checks += 1
            const existing = seen.get(fingerprint)
            if (existing) {
                existing.count += 1; existing.lastAt = now()
                if (meta.chatJid) existing.chats.add(meta.chatJid)
                seen.delete(fingerprint); seen.set(fingerprint, existing)
                duplicates += 1
                return { fingerprint, duplicate: true, count: existing.count, firstAt: existing.firstAt, chats: [...existing.chats] }
            }
            const entry = { count: 1, firstAt: now(), lastAt: now(), chats: new Set(meta.chatJid ? [meta.chatJid] : []) }
            seen.set(fingerprint, entry); evict(seen, maxEntries)
            return { fingerprint, duplicate: false, count: 1, firstAt: entry.firstAt, chats: [...entry.chats] }
        },
        handle(message) {
            return this.check(message, { chatJid: message?.key?.remoteJid })
        },
        clear() { const n = seen.size; seen.clear(); return n },
        stop() { stopped = true },
        stats() { return { entries: seen.size, checks, duplicates, maxEntries, stopped } }
    }
}
