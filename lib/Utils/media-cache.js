// MediaCache — remember raw incoming media so quoted/RVO downloads work.
//
// WhatsApp often strips url/directPath from quotedMessage media, so a
// download of a replied-to message fails with "No valid media URL or
// directPath present in message". The original message that arrived
// while the bot was online is still complete; remembering it (slimmed,
// in memory only) lets quoted/view-once downloads recall it later.
//
// Opt-in, per-socket instance (Conan used a global Symbol.for map;
// Yowtech keeps instances separate so sockets/JadiBot children never
// share entries unless the caller passes the same cache). Bounded:
// maxEntries (Conan default 300) + TTL (Conan default 24h), LRU evict.

const DEFAULT_MAX_ENTRIES = 300
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const WRAPPERS = ["ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension", "documentWithCaptionMessage"]
const MEDIA_TYPES = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage", "ptvMessage"]

/** Open ephemeral/view-once wrappers; note whether it was view-once. */
export function unwrapMedia(message) {
    let current = message
    let viewOnce = false
    for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
        const wrapper = WRAPPERS.find(key => current[key]?.message)
        if (!wrapper) break
        if (wrapper.startsWith("viewOnce")) viewOnce = true
        current = current[wrapper].message
    }
    return { message: current, viewOnce }
}

export function findMediaType(message) {
    return MEDIA_TYPES.find(key => message?.[key]) || null
}

export function hasDownloadInfo(message) {
    const type = findMediaType(message)
    const content = type ? message[type] : null
    return Boolean(content && (content.url || content.directPath))
}

/** Small diagnostic summary for logs (no URL, host only). */
export function describeMedia(message) {
    const { message: inner } = unwrapMedia(message)
    const type = findMediaType(inner)
    const content = type ? inner[type] : null
    let urlHost = "-"
    try { urlHost = content?.url ? new URL(content.url).hostname : "-" } catch { urlHost = "tidak valid" }
    return {
        type: type || "-",
        mediaKey: Boolean(content?.mediaKey),
        directPath: Boolean(content?.directPath),
        urlHost
    }
}

// Heavy fields are dropped so each entry stays small; everything a
// download needs (mediaKey, url, directPath, hashes) is kept.
function slim(message) {
    const type = findMediaType(message)
    if (!type) return null
    const { jpegThumbnail, contextInfo, thumbnailDirectPath, thumbnailSha256, thumbnailEncSha256, ...content } = message[type]
    return { [type]: content }
}

function cleanChat(chat) {
    if (typeof chat !== "string" || !chat) return ""
    const [user, domain] = chat.split("@")
    const cleanUser = user.split(":")[0].split(".")[0]
    return domain ? `${cleanUser}@${domain}` : cleanUser
}

export const MISSING_MEDIA_MESSAGE =
    "Media tidak dapat diunduh: WhatsApp tidak menyertakan data unduhan pada pesan yang di-reply, " +
    "dan pesan aslinya tidak tersimpan (kemungkinan masuk sebelum bot aktif/restart). " +
    "Kirim ulang media lalu balas dengan perintah, atau kirim perintah bersama medianya."

export function isMissingMediaError(error) {
    return /No valid media URL or directPath/i.test(String(error?.message || error || ""))
}

const OBSOLETE_HOSTS = new Set(["a.whatsapp.net", "web.whatsapp.net"])

/**
 * Media from WhatsApp Web/Desktop can carry a url on a host without
 * DNS (a.whatsapp.net / web.whatsapp.net) next to a valid directPath.
 * Returns the socket media host to use instead, or undefined.
 */
export function downloadHostFor(sock, content) {
    try {
        const host = new URL(String(content?.url || "")).hostname.toLowerCase()
        if (OBSOLETE_HOSTS.has(host)) return sock?.getMediaHost?.() || "mmg.whatsapp.net"
    } catch { /* not a URL: nothing to fix */ }
    return undefined
}

/**
 * Ask WhatsApp to re-upload media (media retry) via the primary phone.
 * Useful when url/directPath are gone but mediaKey remains.
 * Returns the refreshed media message, or null.
 */
export async function refreshMediaMessage(sock, key, message) {
    if (typeof sock?.updateMediaMessage !== "function") return null
    const { message: inner } = unwrapMedia(message)
    const type = findMediaType(inner)
    if (!type || !inner[type]?.mediaKey) return null
    try {
        const updated = await sock.updateMediaMessage({ key, message: inner })
        const result = updated?.message ? unwrapMedia(updated.message).message : null
        return result && hasDownloadInfo(result) ? result : null
    } catch {
        return null
    }
}

/**
 * Create a MediaCache instance.
 * options: { maxEntries = 300, ttlMs = 24h, now = Date.now }
 */
export function createMediaCache(options = {}) {
    const maxEntries = Math.max(1, Math.min(100000, Math.trunc(Number(options.maxEntries)) || DEFAULT_MAX_ENTRIES))
    const ttlMs = options.ttlMs === undefined
        ? DEFAULT_TTL_MS
        : Math.max(0, Number(options.ttlMs) || 0)
    const now = typeof options.now === "function" ? options.now : Date.now
    // `${chat}|${id}` -> { message, viewOnce, at } ; order = LRU.
    const entries = new Map()

    function prune() {
        if (ttlMs > 0) {
            for (const [key, entry] of entries) {
                if (now() - entry.at > ttlMs) entries.delete(key)
            }
        }
        while (entries.size > maxEntries) entries.delete(entries.keys().next().value)
    }

    /**
     * Remember raw media under chat+id. Extra alt chats (LID/phone
     * forms of the same chat) get their own keys pointing at the same
     * entry, so a later quoted reply in either form recalls it.
     * remember(chat, id, rawMessage, altChats?)
     * remember(rawMessageWithKey) also works.
     */
    function remember(chat, id, rawMessage, altChats) {
        if (chat && typeof chat === "object") {
            const raw = chat
            altChats = [raw.key?.remoteJidAlt].filter(Boolean)
            rawMessage = raw.message
            id = raw.key?.id
            chat = raw.key?.remoteJid
        }
        if (!chat || !id || !rawMessage) return { stored: false, reason: "tanpa-id" }
        const { message, viewOnce } = unwrapMedia(rawMessage)
        if (!findMediaType(message)) return { stored: false, reason: "bukan-media" }
        if (!hasDownloadInfo(message)) {
            return { stored: false, reason: "tanpa-url-directPath", info: describeMedia(message) }
        }
        const type = findMediaType(message)
        const entry = {
            message: slim(message),
            viewOnce: viewOnce || message[type]?.viewOnce === true,
            at: now()
        }
        const chats = [...new Set([chat, ...(Array.isArray(altChats) ? altChats : [])]
            .map(cleanChat).filter(Boolean))]
        for (const c of chats) {
            const key = `${c}|${id}`
            entries.delete(key)
            entries.set(key, entry)
        }
        prune()
        return { stored: true, reason: "ok", info: describeMedia(message), keys: chats.length }
    }

    /** Recall by chat+id (alt chat optional). Returns entry or null. */
    function recall(chat, id, altChat) {
        if (chat && typeof chat === "object") {
            altChat = chat.remoteJidAlt
            id = chat.id
            chat = chat.remoteJid
        }
        if (!chat || !id) return null
        for (const c of [chat, altChat]) {
            const clean = cleanChat(c)
            if (!clean) continue
            const key = `${clean}|${id}`
            const entry = entries.get(key)
            if (!entry) continue
            if (ttlMs > 0 && now() - entry.at > ttlMs) {
                entries.delete(key)
                continue
            }
            // Refresh LRU position on hit.
            entries.delete(key)
            entries.set(key, entry)
            return entry
        }
        return null
    }

    function has(chat, id, altChat) {
        return recall(chat, id, altChat) !== null
    }

    function forget(chat, id) {
        if (!chat || !id) return false
        return entries.delete(`${cleanChat(chat)}|${id}`)
    }

    function clear() {
        entries.clear()
    }

    function stats() {
        prune()
        return { size: entries.size, maxEntries, ttlMs }
    }

    return {
        remember,
        rememberMedia: remember,
        recall,
        recallMedia: recall,
        has,
        forget,
        clear,
        stats,
        unwrapMedia,
        findMediaType,
        hasDownloadInfo,
        describeMedia,
        isMissingMediaError,
        downloadHostFor,
        refreshMediaMessage: (sock, key, message) => refreshMediaMessage(sock, key, message),
        missingMediaMessage: MISSING_MEDIA_MESSAGE
    }
}
