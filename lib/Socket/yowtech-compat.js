// Yowtech compatibility helpers.
//
// Security/privacy defaults:
// - Status cache is bounded (count + TTL), skips own statuses unless opted
//   in, and list() returns redacted copies (no raw message/caption) unless
//   the caller explicitly asks for them. The raw message is retained only
//   internally so download() can work.
// - Bulk status reactions require explicit targets; there is no implicit
//   "react to every cached status".
// - The blocklist report redacts JIDs by default and refuses group /
//   broadcast destinations; revealing full JIDs needs an explicit opt-in.
// - Link detection parses hosts with URL instead of substring regexes, so
//   lookalike hosts (instagram.com.evil.example, evil.example/instagram.com)
//   are not misclassified.
// - Feature helpers (rateLimit, wrapHandler, lastDisconnect, resolveJid/
//   resolveLid, authHealth/snapshotAuth, messageStore/getMessage) are
//   opt-in per call and bounded; messageStore auto-capture is OFF unless
//   yowtechCompat.messageStore is true/options, because it retains message
//   objects in memory. Nothing here changes sendMessage defaults.

import {
    createAutoLogMessages,
    createAutoLogMessagesV2Action,
    createViewOnceAuto,
    createPresenceDiary,
    createMessageStore,
    createRateLimiter,
    describeAuthCreds,
    describeDisconnect,
    wrapHandler
} from "../Utils/yowtech-features.js"
import { resolveJid as resolveJidImpl, resolveLid as resolveLidImpl } from "../Utils/resolve-jid.js"
import { createCubeLens } from "../Utils/cubelens.js"
import { createCubeSolver } from "../Utils/cubesolver.js"
import { createStickerAudio } from "../Utils/sticker-audio.js"
import { createWave3 } from "../Utils/yowtech-wave3.js"
import { createRememberMedia } from "../Utils/remember-media.js"
import {
    createAntiDeleteVault, createGroupMetadataCache, createReceiptTracker,
    createUndoSend, createTimeCapsule, createQuoteArchive, createSilentPoll,
    createKeywordSentinel, createMediaFingerprint
} from "../Utils/yowtech-whitelist.js"
import {
    createStanzaDiffRecorder, createDownloadQueue, createDeviceWatcher,
    createReconnectBackoff, createReconnectManager, createEditHistory, createLogRotation, createCrashReport,
    createMediaSizeGuard, createStanzaSizeMonitor
} from "../Utils/yowtech-whitelist2.js"

const STATUS_MEDIA_KINDS = ["image", "video", "audio", "document", "sticker"]
const USER_JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid)$/
const GROUP_JID_PATTERN = /^[A-Za-z0-9._-]+@g\.us$/
const MAX_LIST_LIMIT = 1000
const MAX_APPLY_ENTRIES = 100
const MAX_DOWNLOAD_ENTRIES = 50
const DEFAULT_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024

function unwrapMessage(message) {
    let current = message?.message || message || {}
    for (let depth = 0; depth < 5; depth += 1) {
        const wrapped = current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.documentWithCaptionMessage?.message
        if (!wrapped) break
        current = wrapped
    }
    return current
}

function mediaKind(message) {
    const content = unwrapMessage(message)
    if (content.imageMessage) return "image"
    if (content.videoMessage) return "video"
    if (content.audioMessage) return "audio"
    if (content.documentMessage) return "document"
    if (content.stickerMessage) return "sticker"
    return null
}

function toSafeNumber(value) {
    if (value == null) return 0
    const number = typeof value?.toNumber === "function" ? value.toNumber() : Number(value)
    return Number.isFinite(number) ? number : 0
}

function boundedInteger(value, field, { min, max, fallback }) {
    if (value === undefined || value === null) return fallback
    const number = Number(value)
    if (!Number.isFinite(number)) throw new TypeError(`${field} harus berupa angka`)
    return Math.min(max, Math.max(min, Math.trunc(number)))
}

function assertUserJid(value, field) {
    if (typeof value !== "string" || !USER_JID_PATTERN.test(value)) {
        throw new TypeError(`${field} harus berupa JID pengguna yang valid`)
    }
    return value
}

function redactJid(jid) {
    const [user, domain] = String(jid).split("@")
    if (!domain) return "***"
    const visible = user.length <= 4 ? user.slice(0, 1) : user.slice(0, 4)
    return `${visible}***@${domain}`
}

export function parseCallLogRecord(record) {
    if (!record || typeof record !== "object" || !record.callId) return null
    const results = ["CONNECTED", "REJECTED", "CANCELLED", "ACCEPTEDELSEWHERE", "MISSED", "INVALID", "UNAVAILABLE", "UPCOMING", "FAILED", "ABANDONED", "ONGOING"]
    const types = ["REGULAR", "SCHEDULED_CALL", "VOICE_CHAT"]
    const enumAt = (list, value) => {
        if (value === undefined || value === null || value === "") return undefined
        const index = Number(value)
        return Number.isInteger(index) && index >= 0 && index < list.length ? list[index] : undefined
    }
    const shortString = value => typeof value === "string" && value ? value.slice(0, 256) : undefined
    const participants = Array.isArray(record.participants)
        ? record.participants.slice(0, 100).filter(item => item?.userJid).map(item => ({
            jid: String(item.userJid).slice(0, 256),
            ...(enumAt(results, item.callResult) ? { callResult: enumAt(results, item.callResult) } : {})
        }))
        : []
    return {
        callId: String(record.callId).slice(0, 256),
        ...(shortString(record.callCreatorJid) ? { creatorJid: shortString(record.callCreatorJid) } : {}),
        ...(shortString(record.groupJid) ? { groupJid: shortString(record.groupJid) } : {}),
        ...(record.startTime != null ? { startTime: toSafeNumber(record.startTime) } : {}),
        ...(record.duration != null ? { duration: toSafeNumber(record.duration) } : {}),
        ...(enumAt(results, record.callResult) ? { result: enumAt(results, record.callResult) } : {}),
        callType: enumAt(types, record.callType) || "REGULAR",
        isIncoming: record.isIncoming === true,
        isVideo: record.isVideo === true,
        isCallLink: record.isCallLink === true,
        isDndMode: record.isDndMode === true,
        ...(shortString(record.scheduledCallId) ? { scheduledCallId: shortString(record.scheduledCallId) } : {}),
        participants
    }
}

const KNOWN_LINK_HOSTS = [
    ["tiktok", ["tiktok.com"]],
    ["instagram", ["instagram.com"]],
    ["facebook", ["facebook.com", "fb.com"]],
    ["telegram", ["t.me", "telegram.me", "telegram.org"]]
]

function classifyParsedUrl(parsed) {
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "")
    const path = parsed.pathname || "/"
    if (parsed.username || parsed.password) return "generic"
    if (host === "chat.whatsapp.com") {
        return /^\/[A-Za-z0-9]{4,64}\/?$/.test(path) ? "whatsapp_group_invite" : "generic"
    }
    if (host === "whatsapp.com" || host === "www.whatsapp.com") {
        return /^\/channel\/[A-Za-z0-9]{4,64}\/?$/.test(path) ? "whatsapp_channel" : "generic"
    }
    for (const [kind, domains] of KNOWN_LINK_HOSTS) {
        // Exact host or a true subdomain only: "instagram.com.evil.example"
        // and "notinstagram.com" do not match "instagram.com".
        if (domains.some(domain => host === domain || host.endsWith(`.${domain}`))) return kind
    }
    return "generic"
}

export function findFirstYowtechLink(text) {
    const input = String(text || "").slice(0, 100000)
    // Candidate tokens: scheme URLs, whatsapp:// links, or bare known hosts.
    const candidatePattern = /(?:https?:\/\/|whatsapp:\/\/)[^\s<>"']+|(?:[a-z0-9-]+\.)+(?:tiktok\.com|instagram\.com|facebook\.com|fb\.com|t\.me|telegram\.me|telegram\.org|whatsapp\.com)(?:\/[^\s<>"']*)?/gi
    let match
    while ((match = candidatePattern.exec(input)) !== null) {
        // Strip trailing sentence punctuation / unbalanced closers.
        let raw = match[0].replace(/[.,;:!?]+$/, "")
        while (/[)\]}]$/.test(raw) && !raw.includes(raw.endsWith(")") ? "(" : raw.endsWith("]") ? "[" : "{")) {
            raw = raw.slice(0, -1)
        }
        if (!raw) continue
        if (/^whatsapp:\/\//i.test(raw)) {
            const channel = raw.match(/^whatsapp:\/\/(?:channel\/)?\/?([A-Za-z0-9]{4,64})\/?$/i)
            if (channel) return { kind: "whatsapp_channel", url: raw }
            continue
        }
        let parsed
        try {
            parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
        } catch {
            continue
        }
        if (!parsed.hostname.includes(".")) continue
        // Candidates are scanned left-to-right, so the first valid one is
        // the first link in the text (not the first by category).
        return { kind: classifyParsedUrl(parsed), url: raw }
    }
    return null
}

export function getYowtechMessageText(message) {
    const content = unwrapMessage(message)
    const text = content.conversation ||
        content.extendedTextMessage?.text ||
        content.imageMessage?.caption ||
        content.videoMessage?.caption ||
        content.documentMessage?.caption || ""
    return typeof text === "string" ? text.slice(0, 100000) : ""
}

export function installYowtechCompatibility(sock, {
    maxStatuses = 1000,
    statusTtlMs = 24 * 60 * 60 * 1000,
    includeOwnStatuses = false,
    authState: configuredAuthState = null,
    messageStore: messageStoreOption = false,
    autoLogMessages: autoLogOption = false,
    autoLogMessagesV2Action: autoLogV2Option = false,
    viewOnceAuto: viewOnceOption = false,
    presenceDiary: presenceDiaryOption = false,
    antiDeleteVault: antiDeleteOption = false,
    groupMetadataCache: groupCacheOption = false,
    receiptTracker: receiptOption = false,
    undoSend: undoOption = false,
    timeCapsule: capsuleOption = false,
    quoteArchive: quoteOption = false,
    silentPoll: pollOption = false,
    keywordSentinel: keywordOption = false,
    mediaFingerprint: fingerprintOption = false,
    stanzaDiffRecorder: stanzaDiffOption = false,
    downloadQueue: downloadQueueOption = false,
    deviceWatcher: deviceWatcherOption = false,
    reconnectBackoff: reconnectBackoffOption = false,
    reconnectManager: reconnectManagerOption = false,
    editHistory: editHistoryOption = false,
    logRotation: logRotationOption = false,
    crashReport: crashReportOption = false,
    mediaSizeGuard: mediaSizeGuardOption = false,
    stanzaSizeMonitor: stanzaSizeMonitorOption = false,
    cubeLens: cubeLensOption = false,
    cubeSolver: cubeSolverOption = false,
    mediaCache: mediaCacheOption = false,
    rememberMedia: rememberMediaOption = false,
    deadEvent: deadEventOption = false,
    stickerAudio: stickerAudioOption = false,
    aiRich: aiRichOption = false,
    aiRichCapture: aiRichCaptureOption = false,
    username: usernameOption = false,
    hdProfilePicture: hdProfilePictureOption = false,
    stickerPipeline: stickerPipelineOption = false,
    scheduler: schedulerOption = false,
    autoRejectCall: autoRejectCallOption = false,
    htmlApp: htmlAppOption = false,
    nativeFlow: nativeFlowOption = false,
    rateLimitMaxEntries
} = {}) {
    if (!sock?.sendMessage || !sock?.ev?.on) throw new TypeError("Socket Yowtech tidak valid.")
    const statusCap = boundedInteger(maxStatuses, "maxStatuses", { min: 0, max: 10000, fallback: 1000 })
    const ttlMs = boundedInteger(statusTtlMs, "statusTtlMs", { min: 0, max: 7 * 24 * 60 * 60 * 1000, fallback: 24 * 60 * 60 * 1000 })
    // Re-installing replaces the previous listeners instead of stacking them.
    if (sock.yowtech?.dispose) {
        try { sock.yowtech.dispose() } catch { /* previous install already gone */ }
    }
    const statuses = new Map()
    let disposed = false

    // deadEvent (opt-in, default OFF): while active, group-participants.update
    // triggers (welcome/goodbye/promote/demote/leave/modify) are not delivered
    // to SC/user listeners. Internal library consumers keep receiving them:
    // handlers tagged __yowtechDeadEventInternal (CubeSolver learning, AutoLog
    // V2 action recording, groupMetadataCache, in-memory store) are still
    // called, so identity learning, logging, and store state stay correct.
    // The emit wrapper is installed lazily on first enable; with deadEvent
    // never enabled, sock.ev.emit is untouched.
    let deadEventActive = false
    let deadEventSuppressed = 0
    let deadEventOriginalEmit = null
    let deadEventWrappedEmit = null
    const markDeadEventInternal = handler => { handler.__yowtechDeadEventInternal = true; return handler }
    function ensureDeadEventHook() {
        if (deadEventOriginalEmit || typeof sock.ev.emit !== "function") return
        deadEventOriginalEmit = sock.ev.emit
        deadEventWrappedEmit = function (event, ...args) {
            if (!deadEventActive || disposed || event !== "group-participants.update") {
                return deadEventOriginalEmit.call(this, event, ...args)
            }
            deadEventSuppressed += 1
            let delivered = false
            const listeners = typeof this.listeners === "function" ? this.listeners(event) : []
            for (const listener of listeners) {
                if (listener?.__yowtechDeadEventInternal) {
                    delivered = true
                    listener.apply(this, args)
                }
            }
            return delivered
        }
        sock.ev.emit = deadEventWrappedEmit
    }
    function deadEvent(options) {
        if (options === undefined) return { active: deadEventActive, suppressed: deadEventSuppressed }
        if (options !== true && options !== false) {
            throw new TypeError("deadEvent harus boolean (true/false) atau tanpa argumen untuk status")
        }
        if (options) ensureDeadEventHook()
        deadEventActive = options
        return { active: deadEventActive, suppressed: deadEventSuppressed }
    }
    if (deadEventOption !== false && deadEventOption !== undefined) deadEvent(deadEventOption)

    // stickerAudio (opt-in, default OFF): sticker + associated audio child
    // (STICKER_ANNOTATION) and normalizeAnimatedSticker. While disabled both
    // entry points throw; enabling is explicit via yowtechCompat
    // { stickerAudio: true } or sock.yowtech.stickerAudio.enable(true).
    // No listener, no sendMessage behavior change.
    const stickerAudioSystem = createStickerAudio(sock)
    if (stickerAudioOption !== false && stickerAudioOption !== undefined) {
        stickerAudioSystem.enable(stickerAudioOption)
    }
    const stickerAudio = (chat, stickerBuffer, audioBuffer, options) =>
        stickerAudioSystem.send(chat, stickerBuffer, audioBuffer, options)
    stickerAudio.enable = value => stickerAudioSystem.enable(value)
    stickerAudio.disable = () => stickerAudioSystem.disable()
    stickerAudio.status = () => stickerAudioSystem.status()
    const normalizeAnimatedSticker = (buffer, options) => stickerAudioSystem.normalize(buffer, options)
    // wave3 systems (opt-in, default OFF): aiRich composer/capture, username,
    // hdProfilePicture, stickerPipeline, scheduler, autoRejectCall, htmlApp,
    // nativeFlow. Gated inside createWave3; enabling is per-system explicit.
    const wave3 = createWave3(sock, {
        aiRich: aiRichOption, aiRichCapture: aiRichCaptureOption,
        username: usernameOption, hdProfilePicture: hdProfilePictureOption,
        stickerPipeline: stickerPipelineOption, scheduler: schedulerOption,
        autoRejectCall: autoRejectCallOption, htmlApp: htmlAppOption,
        nativeFlow: nativeFlowOption
    })

    function pruneStatuses() {
        const threshold = Date.now() - ttlMs
        for (const [key, item] of statuses) {
            if (item.timestampMs < threshold) statuses.delete(key)
        }
        while (statuses.size > statusCap) statuses.delete(statuses.keys().next().value)
    }

    const onUpsert = event => {
        const now = Date.now()
        for (const message of (event?.messages || []).slice(0, 1000)) {
            const key = message?.key || {}
            const remoteJid = key.remoteJid
            const content = unwrapMessage(message)
            const isStatus = remoteJid === "status@broadcast" ||
                Boolean(content.groupStatusMessage || content.groupStatusMessageV2)
            const kind = mediaKind(message)
            if (!isStatus || !kind || !key.id || typeof key.id !== "string") continue
            if (key.fromMe === true && !includeOwnStatuses) continue
            // An explicit owner is required: without a participant we cannot
            // attribute (or later target) the status, so do not cache it.
            const ownerJid = key.participant
            if (!ownerJid || typeof ownerJid !== "string") continue
            if (remoteJid !== "status@broadcast" && !GROUP_JID_PATTERN.test(remoteJid || "")) continue
            let timestampMs = toSafeNumber(message.messageTimestamp) * 1000 || now
            if (timestampMs > now) timestampMs = now
            if (timestampMs < now - ttlMs) continue
            const media = content[`${kind}Message`] || {}
            statuses.set(`${remoteJid}:${key.id}`, {
                id: key.id,
                chatJid: remoteJid,
                ownerJid,
                fromMe: key.fromMe === true,
                timestampMs,
                mediaKind: kind,
                mimetype: typeof media.mimetype === "string" ? media.mimetype.slice(0, 128) : undefined,
                caption: typeof media.caption === "string" ? media.caption.slice(0, 4096) : undefined,
                fileLength: toSafeNumber(media.fileLength) || undefined,
                message
            })
            if (statuses.size > statusCap) pruneStatuses()
        }
        pruneStatuses()
    }
    sock.ev.on("messages.upsert", onUpsert)

    function publicEntry(entry, { includeMessage = false, includeCaption = false } = {}) {
        const { message, caption, ...rest } = entry
        return {
            ...rest,
            ...(includeCaption && caption !== undefined ? { caption } : {}),
            ...(includeMessage ? { message } : {})
        }
    }

    const status = {
        list({ chatJid, chats, owner, kinds, since, limit = 100, includeMessage = false, includeCaption = false } = {}) {
            pruneStatuses()
            if (chats !== undefined && (!Array.isArray(chats) || chats.some(chat => typeof chat !== "string"))) {
                throw new TypeError("chats harus berupa array JID")
            }
            if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some(kind => !STATUS_MEDIA_KINDS.includes(kind)))) {
                throw new TypeError(`kinds harus subset dari ${STATUS_MEDIA_KINDS.join(", ")}`)
            }
            if (since !== undefined && !Number.isFinite(Number(since))) throw new TypeError("since harus berupa timestamp")
            const allowedChats = chats ? new Set(chats) : null
            const allowedKinds = kinds ? new Set(kinds) : null
            const maxItems = boundedInteger(limit, "limit", { min: 0, max: MAX_LIST_LIMIT, fallback: 100 })
            if (maxItems === 0) return []
            return [...statuses.values()]
                .filter(entry => (!chatJid || entry.chatJid === chatJid) &&
                    (!allowedChats || allowedChats.has(entry.chatJid)) &&
                    (!owner || entry.ownerJid === owner) &&
                    (!allowedKinds || allowedKinds.has(entry.mediaKind)) &&
                    (since === undefined || entry.timestampMs >= Number(since)))
                .slice(-maxItems)
                .map(entry => publicEntry(entry, { includeMessage, includeCaption }))
        },
        async react({ statusId, owner, chatJid = "status@broadcast", emoji, options } = {}) {
            if (!statusId || typeof statusId !== "string" || statusId.length > 256) {
                throw new TypeError("statusId wajib berupa string valid.")
            }
            if (typeof emoji !== "string" || emoji.length > 32) {
                throw new TypeError("emoji wajib berupa string (maks 32 karakter).")
            }
            if (chatJid !== "status@broadcast" && !GROUP_JID_PATTERN.test(chatJid || "")) {
                throw new TypeError("chatJid status harus status@broadcast atau JID grup.")
            }
            // Explicit target: a broadcast reaction must name its owner.
            if (chatJid === "status@broadcast") assertUserJid(owner, "owner")
            else if (owner !== undefined) assertUserJid(owner, "owner")
            if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options))) {
                throw new TypeError("options harus berupa object.")
            }
            if (options?.statusJidList !== undefined) {
                const list = options.statusJidList
                if (!Array.isArray(list) || list.length !== 1 || list[0] !== owner) {
                    throw new TypeError("options.statusJidList harus tepat berisi owner status.")
                }
            }
            const key = { remoteJid: chatJid, id: statusId, fromMe: false }
            if (owner) key.participant = owner
            const sendOptions = options || (chatJid === "status@broadcast" && owner ? { statusJidList: [owner] } : {})
            return sock.sendMessage(chatJid, {
                react: { key, text: emoji, senderTimestampMs: Date.now() }
            }, sendOptions)
        },
        async like(input = {}) {
            return status.react({ ...input, emoji: "❤️" })
        },
        async apply({ targets, action, emoji, chats = ["status@broadcast"], list: listOptions = {}, intervalMs = 0, options, maxEntries = MAX_APPLY_ENTRIES } = {}) {
            if (!action || !["react", "like"].includes(action)) throw new TypeError("action harus react atau like.")
            // Explicit targets only: no implicit bulk reaction to every
            // cached status.
            if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_APPLY_ENTRIES) {
                throw new TypeError(`targets wajib berupa array JID owner eksplisit (1-${MAX_APPLY_ENTRIES}).`)
            }
            targets.forEach(target => assertUserJid(target, "targets"))
            if (!Array.isArray(chats) || chats.length === 0 || chats.length > 20) {
                throw new TypeError("chats harus berupa array JID non-kosong (maks 20).")
            }
            const cap = boundedInteger(maxEntries, "maxEntries", { min: 1, max: MAX_APPLY_ENTRIES, fallback: MAX_APPLY_ENTRIES })
            const owners = new Set(targets)
            const entries = status.list({ chats, ...listOptions, limit: MAX_LIST_LIMIT })
                .filter(entry => owners.has(entry.ownerJid))
                .slice(-cap)
            const delayMs = boundedInteger(intervalMs, "intervalMs", { min: 0, max: 60000, fallback: 0 })
            const failed = []
            let reacted = 0
            for (let index = 0; index < entries.length; index += 1) {
                const entry = entries[index]
                try {
                    const input = { statusId: entry.id, owner: entry.ownerJid, chatJid: entry.chatJid, options }
                    if (action === "like") await status.like(input)
                    else await status.react({ ...input, emoji: emoji ?? "" })
                    reacted += 1
                } catch (error) {
                    failed.push({ statusId: entry.id, message: String(error?.message || error).slice(0, 200) })
                }
                if (delayMs > 0 && index < entries.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, delayMs))
                }
            }
            return { attempted: entries.length, reacted, failed }
        },
        async download({ chatJid, owner, kinds, limit = 100, maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES, maxTotalBytes = DEFAULT_MAX_DOWNLOAD_BYTES, all = false } = {}) {
            if (!chatJid || (chatJid !== "status@broadcast" && !GROUP_JID_PATTERN.test(chatJid))) {
                throw new TypeError("chatJid status harus status@broadcast atau JID grup.")
            }
            // Explicit target for the broadcast feed; `all: true` is the
            // deliberate opt-in to download across owners.
            if (chatJid === "status@broadcast" && !owner && all !== true) {
                throw new TypeError("download status@broadcast memerlukan owner eksplisit atau all: true.")
            }
            if (owner !== undefined) assertUserJid(owner, "owner")
            const perFileCap = boundedInteger(maxBytes, "maxBytes", { min: 1, max: 100 * 1024 * 1024, fallback: DEFAULT_MAX_DOWNLOAD_BYTES })
            const totalCap = boundedInteger(maxTotalBytes, "maxTotalBytes", { min: 1, max: 500 * 1024 * 1024, fallback: DEFAULT_MAX_DOWNLOAD_BYTES })
            const entryCap = Math.min(boundedInteger(limit, "limit", { min: 0, max: MAX_DOWNLOAD_ENTRIES, fallback: MAX_DOWNLOAD_ENTRIES }), MAX_DOWNLOAD_ENTRIES)
            pruneStatuses()
            const entries = [...statuses.values()]
                .filter(entry => entry.chatJid === chatJid &&
                    (!owner || entry.ownerJid === owner) &&
                    (!kinds || kinds.includes(entry.mediaKind)))
                .slice(-entryCap)
            const { downloadMediaMessage } = await import("../Utils/messages.js")
            const downloaded = []
            let totalBytes = 0
            for (const entry of entries) {
                // Reject oversized media from its declared length before
                // downloading it into memory.
                if (entry.fileLength && entry.fileLength > perFileCap) {
                    throw new RangeError(`Media status ${entry.id} melebihi batas ${perFileCap} byte.`)
                }
                const bytes = await downloadMediaMessage(entry.message, "buffer", {}, sock)
                const size = bytes?.byteLength ?? 0
                if (size > perFileCap) {
                    throw new RangeError(`Media status ${entry.id} melebihi batas ${perFileCap} byte.`)
                }
                totalBytes += size
                if (totalBytes > totalCap) {
                    throw new RangeError(`Total unduhan status melebihi batas ${totalCap} byte.`)
                }
                downloaded.push({ entry: publicEntry(entry), bytes })
            }
            return downloaded
        },
        async downloadGroup(groupJid, options = {}) {
            if (!GROUP_JID_PATTERN.test(groupJid || "")) throw new TypeError("groupJid harus berupa JID grup.")
            return status.download({ ...options, chatJid: groupJid })
        }
    }

    const group = {
        async deleteStatus({ groupJid, messageId, participant, fromMe, options } = {}) {
            if (!GROUP_JID_PATTERN.test(groupJid || "") || !messageId || typeof messageId !== "string") {
                throw new TypeError("groupJid dan messageId status wajib valid.")
            }
            if (participant !== undefined) assertUserJid(participant, "participant")
            return sock.sendMessage(groupJid, {
                delete: {
                    remoteJid: groupJid,
                    id: messageId,
                    fromMe: typeof fromMe === "boolean" ? fromMe : !participant,
                    ...(participant ? { participant } : {})
                }
            }, options)
        }
    }

    const privacy = {
        async sendBlockList({ to, title = "Blocked contacts", options, reveal = false, redact, maxEntries = 100 } = {}) {
            // Individual destination only: a blocklist must never be posted
            // to a group, broadcast list, or newsletter.
            assertUserJid(to, "to")
            if (typeof title !== "string" || title.length > 200) throw new TypeError("title harus berupa string (maks 200 karakter).")
            if (typeof sock.fetchBlocklist !== "function") throw new Error("fetchBlocklist tidak tersedia.")
            const blocked = await sock.fetchBlocklist()
            const rawList = Array.isArray(blocked) ? blocked : blocked?.jids || []
            const list = rawList.filter(jid => typeof jid === "string")
            const cap = boundedInteger(maxEntries, "maxEntries", { min: 0, max: 1000, fallback: 100 })
            const shown = list.slice(0, cap)
            // Redacted by default; full JIDs require reveal: true (or the
            // explicit redact: false) from the caller.
            const shouldRedact = redact !== undefined ? redact !== false : reveal !== true
            const text = [
                `*${title}*`,
                `Total: ${list.length}`,
                "",
                ...(shown.length
                    ? shown.map((jid, index) => `${index + 1}. ${shouldRedact ? redactJid(jid) : jid}`)
                    : ["No blocked contacts."]),
                ...(list.length > shown.length ? [`…dan ${list.length - shown.length} lainnya (dibatasi).`] : [])
            ].join("\n")
            return sock.sendMessage(to, { text }, options)
        }
    }

    const newsletter = {
        async uploadMedia({ filePath, mediaType, timeoutMs } = {}) {
            if ((!filePath || (typeof filePath !== "string" && !(filePath instanceof Uint8Array))) || !mediaType) {
                throw new TypeError("filePath dan mediaType wajib diisi.")
            }
            if (typeof filePath === "string" && filePath.length > 4096) throw new TypeError("filePath terlalu panjang.")
            if (!["image", "video", "audio", "gif"].includes(mediaType)) {
                throw new TypeError("mediaType harus image, video, audio, atau gif.")
            }
            const timeout = timeoutMs === undefined
                ? undefined
                : boundedInteger(timeoutMs, "timeoutMs", { min: 1000, max: 120000, fallback: 30000 })
            if (typeof sock.waUploadToServer !== "function") throw new Error("waUploadToServer tidak tersedia pada socket ini.")
            const uploaded = await sock.waUploadToServer(filePath, { mediaType, timeoutMs: timeout, newsletter: true })
            const mediaHandle = uploaded?.fbid ?? uploaded?.id
            if (mediaHandle === undefined || mediaHandle === null || mediaHandle === "") {
                throw new Error("Upload tidak mengembalikan media handle newsletter.")
            }
            return { ...uploaded, mediaHandle: String(mediaHandle) }
        },
        sendStatus: args => requireMethod(sock, "newsletterSendStatus", args),
        reactToStatus: args => requireMethod(sock, "newsletterReactStatus", args),
        revokeStatus: args => requireMethod(sock, "newsletterRevokeStatus", args),
        fetchStatuses: args => requireMethod(sock, "newsletterFetchStatuses", args)
    }

    const links = {
        async evaluateGroupLink(event, { kinds, deleteMessage = true, isAllowedSender } = {}) {
            const key = event?.key || event?.message?.key || {}
            const chatJid = key.remoteJid
            const sender = key.participant
            const ignored = { matched: false, action: "ignored" }
            if (!GROUP_JID_PATTERN.test(chatJid || "") || key.fromMe || !sender || !key.id) return ignored
            if (kinds !== undefined && !Array.isArray(kinds)) throw new TypeError("kinds harus berupa array.")
            if (isAllowedSender !== undefined && typeof isAllowedSender !== "function") {
                throw new TypeError("isAllowedSender harus berupa fungsi.")
            }
            const match = findFirstYowtechLink(getYowtechMessageText(event))
            if (!match || (kinds && !kinds.includes(match.kind))) return ignored
            try {
                let allowed
                if (isAllowedSender) {
                    allowed = await isAllowedSender(chatJid, sender)
                } else {
                    if (typeof sock.groupMetadata !== "function") throw new Error("groupMetadata tidak tersedia.")
                    const metadata = await sock.groupMetadata(chatJid)
                    const participant = metadata?.participants?.find(item => item.id === sender || item.phoneNumber === sender || item.lid === sender)
                    allowed = metadata?.owner === sender || participant?.admin === "admin" || participant?.admin === "superadmin"
                }
                if (allowed) return { matched: true, action: "allowed", kind: match.kind, url: match.url }
                if (!deleteMessage) return { matched: true, action: "delete_failed", kind: match.kind, url: match.url }
                await sock.sendMessage(chatJid, {
                    delete: { remoteJid: chatJid, id: key.id, fromMe: false, participant: sender }
                })
                return { matched: true, action: "deleted", kind: match.kind, url: match.url }
            } catch (error) {
                return { matched: true, action: "delete_failed", kind: match.kind, url: match.url, error: String(error?.message || error).slice(0, 200) }
            }
        },
        createAdminAllowList(loadMetadata) {
            if (typeof loadMetadata !== "function") throw new TypeError("loadMetadata harus berupa fungsi")
            return async (groupJid, senderJid) => {
                const metadata = await loadMetadata(groupJid)
                const participant = metadata?.participants?.find(item => item.id === senderJid || item.phoneNumber === senderJid || item.lid === senderJid)
                return metadata?.owner === senderJid || participant?.admin === "admin" || participant?.admin === "superadmin"
            }
        }
    }

    const onCallLog = event => {
        const parsed = parseCallLogRecord(event?.record || event)
        if (parsed) sock.ev.emit("yowtech.call-log", parsed)
    }
    sock.ev.on("call-log", onCallLog)

    // --- Feature helpers (all opt-in / bounded) ---------------------------
    if (messageStoreOption !== false && messageStoreOption !== true &&
        (messageStoreOption === null || typeof messageStoreOption !== "object" || Array.isArray(messageStoreOption))) {
        throw new TypeError("yowtechCompat.messageStore harus boolean atau object options")
    }
    const rateLimiter = createRateLimiter({ maxEntries: rateLimitMaxEntries })
    const messageStore = createMessageStore(
        messageStoreOption && typeof messageStoreOption === "object" ? messageStoreOption : {}
    )
    const captureMessages = messageStoreOption === true ||
        (messageStoreOption !== null && typeof messageStoreOption === "object")
    const onMessageStoreUpsert = event => {
        for (const message of (event?.messages || []).slice(0, 1000)) {
            messageStore.add(message)
        }
    }
    if (captureMessages) sock.ev.on("messages.upsert", onMessageStoreUpsert)

    // autoLogMessages: opt-in txt transcript, default OFF (records chats).
    // Toggle races are serialized: a replacement logger's first flush
    // waits (gate) for the previous logger's stop/flush to finish, so two
    // writers never rotate/prune the same per-chat files concurrently and
    // no queued line is lost or duplicated across enable/disable/dispose.
    let autoLogger = null
    let autoLogStopGate = null
    let autoLogListening = false
    const onAutoLogUpsert = event => {
        if (!autoLogger) return
        for (const message of (event?.messages || []).slice(0, 1000)) autoLogger.log(message)
    }
    // Listener is installed lazily: nothing is attached while disabled.
    const setAutoLogListening = on => {
        if (on === autoLogListening) return
        autoLogListening = on
        if (on) sock.ev.on("messages.upsert", onAutoLogUpsert)
        else sock.ev.off?.("messages.upsert", onAutoLogUpsert)
    }
    function autoLogMessages(options) {
        if (options === false) {
            const logger = autoLogger
            autoLogger = null
            setAutoLogListening(false)
            if (!logger) return null
            autoLogStopGate = logger.stop().catch(() => {})
            return autoLogStopGate.then(() => logger.stats())
        }
        if (options !== undefined && options !== true &&
            (options === null || typeof options !== "object" || Array.isArray(options))) {
            throw new TypeError("autoLogMessages harus boolean atau object options")
        }
        if (disposed) return null
        const previous = autoLogger
        if (previous) autoLogStopGate = previous.stop().catch(() => {})
        const opts = options === true || options === undefined ? {} : options
        autoLogger = createAutoLogMessages({ ...opts, _gate: autoLogStopGate })
        setAutoLogListening(true)
        return autoLogger
    }
    if (autoLogOption) autoLogMessages(autoLogOption)

    // autoLogMessagesV2Action: opt-in per-action log, per-chat files
    // (private/group/status/newsletter/broadcast/unknown). Default OFF.
    // Same toggle serialization as v1 (gate on previous stop).
    let actionLogger = null
    let actionLogStopGate = null
    const onActionUpsert = event => {
        if (!actionLogger) return
        for (const message of (event?.messages || []).slice(0, 1000)) actionLogger.handleMessage(message)
    }
    const onActionReaction = entries => { actionLogger?.handleReaction(entries) }
    const onActionUpdate = updates => { actionLogger?.handleUpdate(updates) }
    const onActionDelete = event => { actionLogger?.handleDelete(event) }
    const onActionPresence = event => { actionLogger?.handlePresence(event) }
    const onActionGroupParticipants = markDeadEventInternal(event => { actionLogger?.handleGroupParticipants(event) })
    const onActionNewsletterReaction = event => { actionLogger?.handleNewsletterReaction(event) }
    // Listeners are installed lazily: nothing is attached while disabled.
    let actionLogListening = false
    const actionLogEvents = [
        ["messages.upsert", onActionUpsert],
        ["messages.reaction", onActionReaction],
        ["messages.update", onActionUpdate],
        ["messages.delete", onActionDelete],
        ["presence.update", onActionPresence],
        ["group-participants.update", onActionGroupParticipants],
        ["newsletter.reaction", onActionNewsletterReaction]
    ]
    const setActionLogListening = on => {
        if (on === actionLogListening) return
        actionLogListening = on
        for (const [event, handler] of actionLogEvents) {
            if (on) sock.ev.on(event, handler)
            else sock.ev.off?.(event, handler)
        }
    }
    function autoLogMessagesV2Action(options) {
        if (options === false) {
            const logger = actionLogger
            actionLogger = null
            setActionLogListening(false)
            if (!logger) return null
            actionLogStopGate = logger.stop().catch(() => {})
            return actionLogStopGate.then(() => logger.stats())
        }
        if (options !== undefined && options !== true &&
            (options === null || typeof options !== "object" || Array.isArray(options))) {
            throw new TypeError("autoLogMessagesV2Action harus boolean atau object options")
        }
        if (disposed) return null
        const previous = actionLogger
        if (previous) actionLogStopGate = previous.stop().catch(() => {})
        const opts = options === true || options === undefined ? {} : options
        actionLogger = createAutoLogMessagesV2Action({ ...opts, _gate: actionLogStopGate })
        setActionLogListening(true)
        return actionLogger
    }
    if (autoLogV2Option) autoLogMessagesV2Action(autoLogV2Option)

    // viewOnceAuto: opt-in, whitelist-only, silent. Default OFF; only
    // live notify upserts are processed (no history-sync bulk download).
    let viewOnceSaver = null
    const onViewOnceUpsert = event => {
        if (!viewOnceSaver || (event?.type && event.type !== "notify")) return
        for (const message of (event?.messages || []).slice(0, 100)) viewOnceSaver.handle(message)
    }
    sock.ev.on("messages.upsert", onViewOnceUpsert)
    function viewOnceAuto(options) {
        if (options === false) {
            const saver = viewOnceSaver
            viewOnceSaver = null
            return saver ? saver.stop().then(() => saver.stats()) : null
        }
        if (!options || typeof options !== "object" || Array.isArray(options)) {
            throw new TypeError("viewOnceAuto harus object options dengan whitelist, atau false untuk stop")
        }
        if (viewOnceSaver) viewOnceSaver.stop().catch(() => {})
        viewOnceSaver = createViewOnceAuto({ ...options, sock })
        return viewOnceSaver
    }
    if (viewOnceOption) viewOnceAuto(viewOnceOption)

    // presenceDiary: opt-in, whitelist-only, local bounded store. Default
    // OFF; only observes presence.update the socket already receives.
    let diary = null
    const onPresenceUpdate = event => { if (diary) diary.record(event) }
    sock.ev.on("presence.update", onPresenceUpdate)
    function presenceDiary(options) {
        if (options === false) {
            const current = diary
            diary = null
            if (current) current.stop()
            return current ? current.stats() : null
        }
        if (!options || typeof options !== "object" || Array.isArray(options)) {
            throw new TypeError("presenceDiary harus object options dengan whitelist, atau false untuk stop")
        }
        if (diary) diary.stop()
        diary = createPresenceDiary(options)
        return diary
    }
    if (presenceDiaryOption) presenceDiary(presenceDiaryOption)
    function presenceSummary(jid) {
        if (!diary) throw new TypeError("presenceDiary belum aktif: panggil sock.yowtech.presenceDiary({ whitelist }) dulu")
        return diary.summary(jid)
    }


    // CubeSolver: opt-in LID<->phone identity map (Conan JidResolver +
    // MentionJid). Default OFF: no listener, CubeLens unchanged. When
    // enabled it learns pairs from messages.upsert / group participants
    // and CubeLens resolves LID-only sender/mention/quoted targets
    // through pairs learned earlier. Enable via yowtechCompat.cubeSolver,
    // yowtechCompat.cubeLens.solver, or sock.yowtech.cubeSolver(options).
    let solverInstance = null
    let solverListening = false
    const onSolverUpsert = event => {
        if (!solverInstance || disposed) return
        for (const message of (event?.messages || []).slice(0, 1000)) solverInstance.learnFromMessage(message)
    }
    const onSolverParticipants = markDeadEventInternal(event => {
        if (!solverInstance || disposed) return
        solverInstance.learnFromParticipants(event?.participants || [])
    })
    function setSolverListening(on) {
        if (on === solverListening) return
        solverListening = on
        if (on) {
            sock.ev.on("messages.upsert", onSolverUpsert)
            sock.ev.on("group-participants.update", onSolverParticipants)
        } else {
            sock.ev.off?.("messages.upsert", onSolverUpsert)
            sock.ev.off?.("group-participants.update", onSolverParticipants)
        }
    }
    function cubeSolver(options) {
        if (options === false) {
            const current = solverInstance
            solverInstance = null
            setSolverListening(false)
            return current ? current.stats() : null
        }
        if (options === undefined) return solverInstance
        if (options !== true && (options === null || typeof options !== "object" || Array.isArray(options))) {
            throw new TypeError("cubeSolver harus boolean atau object options")
        }
        if (typeof options.learn === "function" && typeof options.numberFor === "function") {
            solverInstance = options
            solverInstance.attach?.(sock)
        } else if (!solverInstance || options !== true) {
            solverInstance = createCubeSolver({ ...(options === true ? {} : options), sock })
        }
        setSolverListening(true)
        return solverInstance
    }
    // Helper delegation: sock.yowtech.cubeSolver.resolve(jid) etc.
    for (const name of ["learn", "learnFromMessage", "learnFromParticipants", "remember", "learnPair", "resolve", "resolveLid", "numberFor", "phoneFor", "phoneJidFor", "lidJidFor", "mentionJid", "mentions", "usernameFor", "identityFor", "lidFor", "jidFor", "entries", "restore", "has", "clear", "stats"]) {
        cubeSolver[name] = (...args) => {
            if (!solverInstance) throw new TypeError("cubeSolver belum aktif: aktifkan yowtechCompat.cubeSolver atau panggil sock.yowtech.cubeSolver(true) dulu")
            return solverInstance[name](...args)
        }
    }
    // Facade handed to CubeLens: inert while the solver is disabled,
    // so CubeLens without an enabled solver is byte-for-byte the old path.
    const solverFacade = {
        learnFromMessage: raw => solverInstance ? solverInstance.learnFromMessage(raw) : 0,
        numberFor: jid => solverInstance ? solverInstance.numberFor(jid) : null,
        usernameFor: () => null
    }

    // MediaCache (rememberMedia): opt-in bounded media recall cache
    // (Conan MediaCache). Default OFF: no listener, nothing retained.
    // When enabled, incoming media descriptors are remembered by
    // chat:id; recall via sock.yowtech.mediaCache.recall(keyOrId) or
    // recallMedia(chat, id). Single canonical implementation:
    // lib/Utils/remember-media.js.
    let mediaCacheInstance = null
    let mediaCacheListening = false
    const onMediaCacheUpsert = event => {
        if (!mediaCacheInstance || disposed) return
        mediaCacheInstance.rememberUpsert(event)
    }
    function adoptMediaCache(instance) {
        // Conan-style aliases on the canonical rememberMedia instance.
        instance.rememberMedia ??= (...args) => instance.remember(...args)
        instance.recallMedia ??= (chat, id) => instance.recall(id ? `${chat}:${id}` : chat)
        instance.forget ??= key => instance.delete(key)
        return instance
    }
    function setMediaCacheListening(on) {
        if (on === mediaCacheListening) return
        mediaCacheListening = on
        if (on) sock.ev.on("messages.upsert", onMediaCacheUpsert)
        else sock.ev.off?.("messages.upsert", onMediaCacheUpsert)
    }
    // rememberMedia is the canonical name; mediaCache is its alias.
    // Manual enable (rememberMedia(true)) installs no listener;
    // auto-capture only with { auto: true } (mediaCache enable
    // defaults auto on, { auto: false } opts back out).
    function mediaCacheToggle(options, autoDefault) {
        if (options === false) {
            const current = mediaCacheInstance
            mediaCacheInstance = null
            setMediaCacheListening(false)
            if (current) current.clear()
            return current ? current.stats() : null
        }
        if (options === undefined) return mediaCacheInstance
        if (options !== true && (options === null || typeof options !== "object" || Array.isArray(options))) {
            throw new TypeError("mediaCache/rememberMedia harus boolean atau object options")
        }
        const auto = options === true ? autoDefault : options.auto ?? autoDefault
        if (typeof options.remember === "function" && typeof options.recall === "function") {
            mediaCacheInstance = adoptMediaCache(options)
        } else {
            const { auto: _auto, ...cacheOptions } = options === true ? {} : options
            mediaCacheInstance = adoptMediaCache(createRememberMedia(cacheOptions))
        }
        setMediaCacheListening(Boolean(auto))
        return mediaCacheInstance
    }
    const rememberMedia = options => mediaCacheToggle(options, false)
    const mediaCache = options => mediaCacheToggle(options, true)
    for (const name of ["remember", "rememberMedia", "rememberUpsert", "recall", "recallMedia", "has", "forget", "delete", "list", "clear", "stats"]) {
        const delegate = (...args) => {
            if (!mediaCacheInstance) throw new TypeError("mediaCache/rememberMedia belum aktif: aktifkan yowtechCompat.mediaCache atau panggil sock.yowtech.rememberMedia(true) dulu")
            return mediaCacheInstance[name](...args)
        }
        mediaCache[name] = delegate
        rememberMedia[name] = delegate
    }
    if (rememberMediaOption) rememberMedia(rememberMediaOption)
    if (mediaCacheOption) mediaCache(mediaCacheOption)

    // CubeLens: Conan-style serializer. Manual sock.yowtech.cubeLens(msg)
    // is explicit per call; automatic serialization of messages.upsert
    // (emitted as "yowtech.cubelens") only runs when enabled via
    // yowtechCompat.cubeLens (true or { auto: true, ...defaults }).
    // Default OFF: no listener work, no behavior change.
    const cubeLensDefaults = cubeLensOption && typeof cubeLensOption === "object" ? { ...cubeLensOption } : {}
    if (cubeSolverOption) cubeSolver(cubeSolverOption)
    if (cubeLensDefaults.solver === true) cubeSolver(true)
    else if (cubeLensDefaults.solver && typeof cubeLensDefaults.solver === "object" &&
        typeof cubeLensDefaults.solver.numberFor !== "function") cubeSolver(cubeLensDefaults.solver)
    else if (cubeLensDefaults.solver && typeof cubeLensDefaults.solver.numberFor === "function") {
        cubeSolver(cubeLensDefaults.solver)
    }
    // Unless the caller explicitly passes solver: false per call, CubeLens
    // uses the (possibly disabled/inert) solver facade.
    if (cubeLensDefaults.solver !== false) cubeLensDefaults.solver = solverFacade
    const cubeLens = createCubeLens(sock, cubeLensDefaults)
    const cubeLensAuto = cubeLensOption === true || cubeLensDefaults.auto === true
    const onCubeLensUpsert = event => {
        if (!cubeLensAuto || disposed) return
        const messages = (event?.messages || []).slice(0, 1000)
        Promise.all(messages.map(message => cubeLens(message).catch(() => null)))
            .then(serialized => {
                const ok = serialized.filter(Boolean)
                if (ok.length && !disposed) {
                    sock.ev.emit("yowtech.cubelens", { messages: ok, type: event?.type })
                }
            })
            .catch(() => {})
    }
    if (cubeLensAuto) sock.ev.on("messages.upsert", onCubeLensUpsert)

    // Whitelist features: all opt-in, default OFF, bounded.
    const wl = {}
    const wlFactories = {
        antiDeleteVault: createAntiDeleteVault,
        groupMetadataCache: createGroupMetadataCache,
        receiptTracker: createReceiptTracker,
        undoSend: createUndoSend,
        timeCapsule: createTimeCapsule,
        quoteArchive: createQuoteArchive,
        silentPoll: createSilentPoll,
        keywordSentinel: createKeywordSentinel,
        mediaFingerprint: createMediaFingerprint,
        stanzaDiffRecorder: createStanzaDiffRecorder,
        downloadQueue: createDownloadQueue,
        deviceWatcher: createDeviceWatcher,
        reconnectBackoff: createReconnectBackoff,
        reconnectManager: createReconnectManager,
        editHistory: createEditHistory,
        logRotation: createLogRotation,
        crashReport: createCrashReport,
        mediaSizeGuard: createMediaSizeGuard,
        stanzaSizeMonitor: createStanzaSizeMonitor
    }
    const wlConfig = {
        antiDeleteVault: antiDeleteOption, groupMetadataCache: groupCacheOption,
        receiptTracker: receiptOption, undoSend: undoOption, timeCapsule: capsuleOption,
        quoteArchive: quoteOption, silentPoll: pollOption,
        keywordSentinel: keywordOption, mediaFingerprint: fingerprintOption,
        stanzaDiffRecorder: stanzaDiffOption, downloadQueue: downloadQueueOption,
        deviceWatcher: deviceWatcherOption, reconnectBackoff: reconnectBackoffOption,
        reconnectManager: reconnectManagerOption,
        editHistory: editHistoryOption, logRotation: logRotationOption,
        crashReport: crashReportOption,
        mediaSizeGuard: mediaSizeGuardOption,
        stanzaSizeMonitor: stanzaSizeMonitorOption
    }
    function wlToggle(name) {
        return options => {
            if (options === false) {
                const current = wl[name]; wl[name] = null
                if (current) current.stop()
                return current ? current.stats() : null
            }
            if (options !== undefined && options !== true &&
                (options === null || typeof options !== "object" || Array.isArray(options))) {
                throw new TypeError(`${name} harus boolean atau object options`)
            }
            if (wl[name]) wl[name].stop()
            wl[name] = wlFactories[name]({ ...(options === true || options === undefined ? {} : options), sock })
            return wl[name]
        }
    }
    const wlApi = {}
    for (const name of Object.keys(wlFactories)) {
        wlApi[name] = wlToggle(name)
        if (wlConfig[name]) wlApi[name](wlConfig[name])
    }
    const onWlUpsert = event => {
        if (!wl.antiDeleteVault && !wl.quoteArchive && !wl.keywordSentinel && !wl.silentPoll && !wl.mediaFingerprint && !wl.editHistory) return
        for (const message of (event?.messages || []).slice(0, 1000)) {
            wl.antiDeleteVault?.handle(message)
            wl.quoteArchive?.handle(message)
            wl.keywordSentinel?.handle(message)
            if (!event?.type || event.type === "notify") wl.silentPoll?.handle(message)
            wl.mediaFingerprint?.handle(message)
            wl.editHistory?.handle(message)
        }
    }
    sock.ev.on("messages.upsert", onWlUpsert)
    const onWlMessagesUpdate = update => { wl.receiptTracker?.handleUpdate(update) }
    sock.ev.on("messages.update", onWlMessagesUpdate)
    const onWlGroupsUpdate = markDeadEventInternal(event => { wl.groupMetadataCache?.handleEvent(event) })
    sock.ev.on("groups.update", onWlGroupsUpdate)
    sock.ev.on("group-participants.update", onWlGroupsUpdate)

    let lastDisconnectInfo = null
    const onConnectionUpdate = update => {
        if (update?.connection === "close" || update?.lastDisconnect) {
            lastDisconnectInfo = {
                ...describeDisconnect(update),
                at: Date.now()
            }
        }
    }
    sock.ev.on("connection.update", onConnectionUpdate)

    const pickAuthState = authState => authState ?? configuredAuthState

    const features = {
        // Auth anti-korup: delegates to useSqliteAuthState's health()/
        // snapshot() when available; otherwise a redacted creds-only
        // summary. Auth comes from the argument or yowtechCompat.authState
        // (makeWASocket also forwards config.auth / config.authState).
        async authHealth(authState) {
            const auth = pickAuthState(authState)
            if (!auth) {
                throw new TypeError("authHealth memerlukan authState: teruskan argumen atau yowtechCompat.authState")
            }
            if (typeof auth.health === "function") return auth.health()
            return describeAuthCreds(auth)
        },
        async snapshotAuth(destPath, authState) {
            // Accept snapshotAuth(authState, destPath) too.
            if (destPath && typeof destPath === "object" && typeof authState === "string") {
                const swapped = destPath
                destPath = authState
                authState = swapped
            }
            const auth = pickAuthState(authState)
            if (!auth || typeof auth.snapshot !== "function") {
                throw new TypeError("snapshotAuth memerlukan authState dengan snapshot() (mis. hasil useSqliteAuthState) via argumen atau yowtechCompat.authState")
            }
            return auth.snapshot(destPath)
        },
        rateLimit: (jid, options) => rateLimiter.check(jid, options),
        rateLimitReset: jid => rateLimiter.reset(jid),
        describeDisconnect,
        lastDisconnect: () => (lastDisconnectInfo ? { ...lastDisconnectInfo } : null),
        wrapHandler,
        // resolveJid(target) | resolveJid(message) | resolveJid(message, target)
        resolveJid: (targetOrMessage, maybeTarget) => {
            if (typeof targetOrMessage === "string") {
                return resolveJidImpl(sock, null, targetOrMessage)
            }
            return resolveJidImpl(sock, targetOrMessage, maybeTarget)
        },
        resolveLid: target => resolveLidImpl(sock, target),
        messageStore,
        autoLogMessages,
        autoLogMessagesV2Action,
        viewOnceAuto,
        presenceDiary,
        presenceSummary,
        cubeLens,
        cubeSolver,
        mediaCache,
        rememberMedia,
        deadEvent,
        stickerAudio,
        normalizeAnimatedSticker,
        wave3,
        aiRich: wave3.aiRich,
        richPost: wave3.aiRich.richPost,
        richReels: wave3.aiRich.richReels,
        resolveUsername: async (username, opts) => wave3.username().resolveUsername(username, opts),
        aiRichCapture: wave3.aiRichCapture,
        username: wave3.username,
        hdProfilePicture: wave3.hdProfilePicture,
        stickerPipeline: wave3.sticker,
        scheduler: wave3.scheduler,
        broadcastPaced: wave3.broadcastPaced,
        autoRejectCall: wave3.autoRejectCall,
        htmlApp: wave3.htmlApp,
        nativeFlow: wave3.nativeFlow,
        ...wlApi,
        // Retry helper shape: config.getMessage(key) wants message content.
        getMessage: key => {
            if (!key?.remoteJid || !key?.id) return undefined
            return messageStore.get(key.remoteJid, key.id)?.message
        }
    }

    // Merge into the shared Yowtech namespace (framework helpers such as
    // plugins/hooks live there too) instead of replacing it.
    const featureKeys = [
        "authHealth", "snapshotAuth", "rateLimit", "rateLimitReset",
        "describeDisconnect", "lastDisconnect", "wrapHandler",
        "resolveJid", "resolveLid", "messageStore", "getMessage", "autoLogMessages", "autoLogMessagesV2Action", "viewOnceAuto", "presenceDiary", "presenceSummary", "cubeLens", "cubeSolver", "mediaCache", "rememberMedia", "deadEvent", "stickerAudio", "normalizeAnimatedSticker", "wave3", "aiRich", "richPost", "richReels", "resolveUsername", "aiRichCapture", "username", "hdProfilePicture", "stickerPipeline", "scheduler", "broadcastPaced", "autoRejectCall", "htmlApp", "nativeFlow",
        ...Object.keys(wlFactories)
    ]
    const api = Object.assign(sock.yowtech ??= {}, {
        status,
        group,
        privacy,
        newsletter,
        links,
        parseCallLogRecord,
        ...features,
        dispose() {
            if (disposed) return
            disposed = true
            deadEventActive = false
            stickerAudioSystem.disable()
            wave3.dispose()
            if (deadEventOriginalEmit && sock.ev.emit === deadEventWrappedEmit) {
                sock.ev.emit = deadEventOriginalEmit
            }
            deadEventOriginalEmit = null
            deadEventWrappedEmit = null
            sock.ev.off?.("messages.upsert", onUpsert)
            sock.ev.off?.("messages.upsert", onMessageStoreUpsert)
            sock.ev.off?.("messages.upsert", onAutoLogUpsert)
            sock.ev.off?.("messages.upsert", onActionUpsert)
            sock.ev.off?.("messages.reaction", onActionReaction)
            sock.ev.off?.("messages.update", onActionUpdate)
            sock.ev.off?.("messages.delete", onActionDelete)
            sock.ev.off?.("presence.update", onActionPresence)
            sock.ev.off?.("group-participants.update", onActionGroupParticipants)
            sock.ev.off?.("newsletter.reaction", onActionNewsletterReaction)
            sock.ev.off?.("messages.upsert", onViewOnceUpsert)
            sock.ev.off?.("presence.update", onPresenceUpdate)
            sock.ev.off?.("messages.upsert", onCubeLensUpsert)
            setSolverListening(false)
            setMediaCacheListening(false)
            if (solverInstance) { solverInstance.clear(); solverInstance = null }
            if (mediaCacheInstance) { mediaCacheInstance.clear(); mediaCacheInstance = null }
            sock.ev.off?.("messages.upsert", onWlUpsert)
            sock.ev.off?.("messages.update", onWlMessagesUpdate)
            sock.ev.off?.("groups.update", onWlGroupsUpdate)
            sock.ev.off?.("group-participants.update", onWlGroupsUpdate)
            for (const name of Object.keys(wlFactories)) { if (wl[name]) { wl[name].stop(); wl[name] = null } }
            if (diary) { diary.stop(); diary = null }
            if (viewOnceSaver) { viewOnceSaver.stop().catch(() => {}); viewOnceSaver = null }
            setAutoLogListening(false)
            setActionLogListening(false)
            if (autoLogger) { autoLogStopGate = autoLogger.stop().catch(() => {}); autoLogger = null }
            if (actionLogger) { actionLogStopGate = actionLogger.stop().catch(() => {}); actionLogger = null }
            sock.ev.off?.("call-log", onCallLog)
            sock.ev.off?.("connection.update", onConnectionUpdate)
            rateLimiter.reset()
            messageStore.clear()
            statuses.clear()
            lastDisconnectInfo = null
            for (const key of ["status", "group", "privacy", "newsletter", "links", "parseCallLogRecord", ...featureKeys, "dispose"]) {
                delete api[key]
            }
            if (sock.yowtech === api && Object.keys(api).length === 0) delete sock.yowtech
        }
    })
    return api
}

function requireMethod(sock, name, args) {
    if (typeof sock[name] !== "function") throw new Error(`Metode ${name} belum tersedia. Pastikan SC memakai vendor/Yowtech yang sudah diperbarui.`)
    return sock[name](args)
}
