// CubeLens: opt-in Conan-style message serializer.
//
// sock.yowtech.cubeLens(message) -> m, mirroring the field shape Conan's
// Cube/Lib/serialize produces (chat, sender, isGroup, text/body, quoted,
// type/mtype, mentionedJid, command parsing, media flags), so a bot base
// does not need to carry its own serializer.
//
// Boundaries:
// - Pure and synchronous: no listener is installed, nothing is captured,
//   and the default message path is untouched. Calling cubeLens is the
//   opt-in; there is no background state or cache to bound.
// - The original message object is never mutated. m is a fresh object;
//   m.message is the unwrapped content, m.rawMessage keeps the original
//   wrapper shape (e.g. viewOnce) for inspection.
// - Accessing any field/getter has no side effect. download(), reply(),
//   react(), send(), sendReply() and delete() act only when explicitly
//   called, and only through the sock passed at creation.

const WRAPPER_TYPES = new Set([
    "ephemeralMessage",
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension",
    "documentWithCaptionMessage"
])

const VIEW_ONCE_WRAPPERS = [
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension"
]

const DEFAULT_PREFIX = /^[./#!]/

function contentType(content) {
    if (!content || typeof content !== "object") return undefined
    return Object.keys(content).find(
        key => (key === "conversation" || key.includes("Message")) &&
            key !== "senderKeyDistributionMessage"
    )
}

function unwrap(content) {
    let current = content && typeof content === "object" ? content : {}
    for (let depth = 0; depth < 5; depth += 1) {
        const type = contentType(current)
        if (!type || !WRAPPER_TYPES.has(type)) break
        const inner = current[type]?.message
        if (!inner || typeof inner !== "object") break
        current = inner
    }
    return current
}

function numberOf(jid) {
    if (typeof jid !== "string") return ""
    return jid.split("@")[0].split(":")[0]
}

function isPnJid(jid) {
    return typeof jid === "string" && jid.endsWith("@s.whatsapp.net")
}

function uniqueJids(list) {
    if (!Array.isArray(list)) return []
    return [...new Set(list.filter(jid => typeof jid === "string" && jid))]
}

function bodyOf(message, content) {
    const body =
        message.conversation ??
        content.text ??
        content.caption ??
        content.selectedButtonId ??
        content.selectedId ??
        content.singleSelectReply?.selectedRowId ??
        content.listResponseMessage?.singleSelectReply?.selectedRowId ??
        content.nativeFlowResponseMessage?.paramsJson ??
        ""
    return typeof body === "string" ? body : String(body ?? "")
}

function mediaFlags(type) {
    return {
        isImage: type === "imageMessage",
        isVideo: type === "videoMessage",
        isAudio: type === "audioMessage",
        isSticker: type === "stickerMessage",
        isDocument: type === "documentMessage"
    }
}

function parseCommand(text, prefixOption) {
    const none = { isCmd: false, prefix: "", command: "", args: [], arg: "" }
    if (!text || prefixOption === false) return none
    const prefix = prefixOption ?? DEFAULT_PREFIX
    let found = null
    if (prefix instanceof RegExp) found = text.match(prefix)?.[0] ?? null
    else if (Array.isArray(prefix)) found = prefix.find(p => typeof p === "string" && p && text.startsWith(p)) ?? null
    else if (typeof prefix === "string" && prefix) found = text.startsWith(prefix) ? prefix : null
    if (!found) return none
    const rest = text.slice(found.length).trim()
    const match = rest.match(/^(\S+)([\s\S]*)$/)
    if (!match) return none
    const arg = match[2].trim()
    return {
        isCmd: true,
        prefix: found,
        command: match[1].toLowerCase(),
        args: arg ? arg.split(/\s+/) : [],
        arg
    }
}

function serializeQuoted(context, chat, download) {
    if (!context?.quotedMessage) return null
    const quotedMessage = unwrap(context.quotedMessage)
    const type = contentType(quotedMessage)
    const content = type ? quotedMessage[type] ?? {} : {}
    const sender = context.participant || context.participantAlt || ""
    const text = bodyOf(quotedMessage, content)
    const quoted = {
        id: context.stanzaId ?? null,
        chat,
        sender,
        senderAlt: context.participantAlt ?? null,
        number: numberOf(sender),
        phone: isPnJid(sender) ? numberOf(sender) : null,
        username: null,
        identity: sender || null,
        type: type ?? null,
        mtype: type ?? null,
        message: quotedMessage,
        msg: content,
        mimetype: typeof content.mimetype === "string" ? content.mimetype : "",
        text: text.trim(),
        body: text,
        ...mediaFlags(type)
    }
    quoted.download = () => download({
        key: { remoteJid: chat, id: context.stanzaId, participant: sender || undefined },
        message: context.quotedMessage
    })
    return quoted
}

/**
 * Create a CubeLens serializer bound to a sock (used only by the explicit
 * download/reply/react/send/delete helpers). Without a sock those helpers
 * throw a clear error when called; field access never needs one.
 */
export function createCubeLens(sock = null, defaults = {}) {
    async function download(message) {
        const { downloadMediaMessage } = await import("./messages.js")
        return downloadMediaMessage(message, "buffer", {}, {
            logger: defaults.logger,
            reuploadRequest: sock?.updateMediaMessage
        })
    }
    function requireSock(method) {
        if (!sock?.sendMessage) {
            throw new TypeError(`CubeLens ${method} memerlukan sock: pakai sock.yowtech.cubeLens(message)`)
        }
        return sock
    }

    return function cubeLens(raw, options = {}) {
        if (!raw || typeof raw !== "object") {
            throw new TypeError("cubeLens memerlukan object pesan (WAMessage)")
        }
        const key = raw.key ?? {}
        const rawMessage = raw.message ?? {}
        const hasViewOnceWrapper = VIEW_ONCE_WRAPPERS.some(name => rawMessage?.[name]?.message)
        const message = unwrap(rawMessage)
        const type = contentType(message)
        const content = type ? message[type] ?? {} : {}
        const context = content.contextInfo ?? {}
        const chat = key.remoteJid ?? ""
        const sender = key.participant || key.participantAlt || key.remoteJid || ""
        const senderAlt = key.participantAlt ?? null
        const phoneJid = isPnJid(sender) ? sender : isPnJid(senderAlt) ? senderAlt : null
        const body = bodyOf(message, content)
        const text = body.trim()
        const mentionedJid = uniqueJids(context.mentionedJid)
        const botJid = sock?.user?.id ?? null
        const timestampRaw = typeof raw.messageTimestamp?.toNumber === "function"
            ? raw.messageTimestamp.toNumber()
            : Number(raw.messageTimestamp)

        const m = {
            ...raw,
            key,
            id: key.id ?? null,
            chat,
            sender,
            senderAlt,
            addressingMode: key.addressingMode ?? "pn",
            number: numberOf(sender),
            phone: phoneJid ? numberOf(phoneJid) : null,
            username: null,
            identity: sender || null,
            bot: botJid,
            botNumber: botJid ? numberOf(botJid) : "",
            fromMe: key.fromMe === true,
            isGroup: typeof chat === "string" && chat.endsWith("@g.us"),
            isStatus: chat === "status@broadcast",
            isNewsletter: typeof chat === "string" && chat.endsWith("@newsletter"),
            isBaileys: typeof key.id === "string" && (key.id.startsWith("BAE5") || key.id.startsWith("3EB0")),
            pushName: raw.pushName ?? "Unknown",
            type: type ?? null,
            mtype: type ?? null,
            msg: content,
            message,
            rawMessage,
            isViewOnce: Boolean(key.isViewOnce || hasViewOnceWrapper || content.viewOnce === true),
            body,
            text,
            timestamp: Number.isFinite(timestampRaw) ? timestampRaw : Math.floor(Date.now() / 1000),
            contextInfo: context,
            mentionedJid,
            mentionedNumber: mentionedJid.map(numberOf),
            mentionedIdentity: mentionedJid.map(jid => jid || null),
            mimetype: typeof content.mimetype === "string" ? content.mimetype : "",
            ...mediaFlags(type),
            ...parseCommand(text, options.prefix ?? defaults.prefix),
            quoted: serializeQuoted(context, chat, download),
            download: () => download({ key, message }),
            reply: (replyText, replyOptions = {}) =>
                requireSock("reply").sendMessage(chat, { text: String(replyText) }, { quoted: raw, ...replyOptions }),
            send: (sendContent, sendOptions = {}) =>
                requireSock("send").sendMessage(chat, sendContent, sendOptions),
            sendReply: (sendContent, sendOptions = {}) =>
                requireSock("sendReply").sendMessage(
                    chat,
                    typeof sendContent === "string" ? { text: sendContent } : sendContent,
                    { quoted: raw, ...sendOptions }
                ),
            react: emoji =>
                requireSock("react").sendMessage(chat, { react: { text: String(emoji), key } }),
            delete: () =>
                requireSock("delete").sendMessage(chat, { delete: key })
        }
        return m
    }
}

/** Standalone CubeLens without a sock: fields only, helpers throw if called. */
export const cubeLens = createCubeLens()
