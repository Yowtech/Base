// CubeLens — Yowtech's built-in message serializer.
//
// Turns a raw WhatsApp message into a clean `m` object (Conan-style field
// names) so plugins never re-parse sender/target identity by hand:
// LID vs phone-number JIDs, device suffixes, mentions and quoted targets
// all come out clean. Opt-in: calling cubeLens() is explicit, and the
// automatic messages.upsert serialization event only runs when enabled
// via yowtechCompat.cubeLens. No database/settings access — owner/premium/
// role data comes from caller options/callbacks only.

const VIEW_ONCE_WRAPPERS = ["viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension"]
const WRAPPERS = ["ephemeralMessage", ...VIEW_ONCE_WRAPPERS, "documentWithCaptionMessage", "editedMessage"]
const PHONE_DOMAINS = new Set(["s.whatsapp.net", "c.us", "pn", "alt"])

/** Strip device/agent suffix: "6281:12@s.whatsapp.net" -> "6281@s.whatsapp.net". */
export function cubeLensCleanJid(jid) {
    if (typeof jid !== "string" || !jid) return ""
    const [user, domain] = jid.split("@")
    const cleanUser = user.split(":")[0].split(".")[0]
    return domain ? `${cleanUser}@${domain}` : cleanUser
}

function parseIdentity(jid, altJid, username, solver) {
    const clean = cubeLensCleanJid(jid)
    const cleanAlt = cubeLensCleanJid(altJid) || null
    const [user = "", domain = ""] = clean.split("@")
    const [altUser = "", altDomain = ""] = (cleanAlt || "").split("@")
    const isLid = domain === "lid"
    // CubeSolver (opt-in): a pair learned from an earlier message fills
    // the phone when this message carries only the LID. Without a
    // solver this is exactly the previous behavior.
    const solvedPhone = solver && isLid ? (solver.numberFor?.(clean) ?? solver.phoneFor?.(clean) ?? null) : null
    const phone = PHONE_DOMAINS.has(domain) ? user
        : PHONE_DOMAINS.has(altDomain) ? altUser
        : solvedPhone
    const lid = isLid ? user : altDomain === "lid" ? altUser : null
    return {
        jid: clean,
        alt: cleanAlt || (solvedPhone ? `${solvedPhone}@s.whatsapp.net` : null),
        isLid,
        phone,
        lid,
        // Conan parity: number falls back to the LID id when no phone known.
        number: phone || user || "",
        identity: lid || phone || user || "",
        username: typeof username === "string" && username
            ? username.replace(/^@/, "")
            : solver && isLid ? solver.usernameFor?.(clean) ?? null : null
    }
}

function contentTypeOf(message) {
    if (!message || typeof message !== "object") return undefined
    return Object.keys(message).find(k => (k === "conversation" || k.includes("Message")) && k !== "senderKeyDistributionMessage")
}

function unwrap(raw) {
    let message = raw || {}
    for (let depth = 0; depth < 8; depth += 1) {
        const type = contentTypeOf(message)
        if (!type || !WRAPPERS.includes(type) || !message[type]?.message) break
        message = message[type].message
    }
    return message
}

function bodyOf(message, content) {
    const body = message?.conversation ??
        content?.text ??
        content?.caption ??
        content?.selectedButtonId ??
        content?.selectedId ??
        content?.singleSelectReply?.selectedRowId ??
        content?.listResponseMessage?.singleSelectReply?.selectedRowId ??
        content?.nativeFlowResponseMessage?.paramsJson ??
        ""
    return typeof body === "string" ? body : String(body ?? "")
}

function cleanNumberList(list) {
    const values = Array.isArray(list) ? list : list == null ? [] : [list]
    return values.filter(Boolean).map(v => parseIdentity(String(v)).number).filter(Boolean)
}

function parseCommand(m, prefixes) {
    m.isCmd = false
    m.prefix = ""
    m.command = ""
    m.args = []
    m.arg = ""
    if (!m.text) return
    let found = null
    if (prefixes instanceof RegExp) found = m.text.match(prefixes)?.[0] || null
    else if (Array.isArray(prefixes)) found = prefixes.find(p => p && m.text.startsWith(p)) || null
    else if (typeof prefixes === "string" && prefixes) found = m.text.startsWith(prefixes) ? prefixes : null
    if (!found) return
    const rest = m.text.slice(found.length).trim()
    const match = rest.match(/^(\S+)([\s\S]*)$/)
    if (!match) return
    m.isCmd = true
    m.prefix = found
    m.command = match[1].toLowerCase()
    m.arg = match[2].trim()
    m.args = m.arg ? m.arg.split(/\s+/) : []
}

/**
 * Create a CubeLens serializer bound to a socket.
 * defaults: { prefixes, owners, delegatedOwners, premium, ownerMode,
 *             roles, groupMetadata, logger, downloadImpl }
 */
export function createCubeLens(sock, defaults = {}) {
    async function cubeLens(rawMessage, options = {}) {
        if (!rawMessage || typeof rawMessage !== "object" || !rawMessage.key) {
            throw new TypeError("cubeLens memerlukan pesan mentah dengan key")
        }
        const opts = { ...defaults, ...options }
        const solver = opts.solver && (typeof opts.solver.learnFromMessage === "function" || typeof opts.solver.learn === "function") ? opts.solver : null
        if (solver) {
            try {
                // Server-set key pairs only (anti-poisoning): never learn
                // identity pairs from sender-controlled message content.
                if (typeof solver.learnFromMessage === "function") solver.learnFromMessage(rawMessage)
                else solver.learn(rawMessage)
            } catch { /* identity learning is best-effort */ }
        }
        const key = rawMessage.key
        const rawContent = rawMessage.message ?? {}
        const hasViewOnceWrapper = VIEW_ONCE_WRAPPERS.some(k => rawContent?.[k]?.message)
        const message = unwrap(rawContent)
        const type = contentTypeOf(message)
        const content = type ? message[type] ?? {} : {}
        const context = content?.contextInfo ?? {}

        const chat = cubeLensCleanJid(key.remoteJid)
        const isGroup = chat.endsWith("@g.us")
        const senderRaw = key.participant || key.participantAlt || key.remoteJid
        const senderAltRaw = key.participant ? key.participantAlt : key.remoteJidAlt
        const senderId = parseIdentity(senderRaw, senderAltRaw, key.username || key.participantUsername, solver)
        const botId = parseIdentity(sock?.user?.lid || sock?.user?.id || "", sock?.user?.id)

        const m = { ...rawMessage }
        m.key = key
        m.id = key.id
        m.chat = chat
        m.sender = senderId.jid
        m.senderAlt = senderId.alt
        m.addressingMode = key.addressingMode ?? (senderId.isLid ? "lid" : "pn")
        m.phone = senderId.phone
        m.number = senderId.number
        m.identity = senderId.identity
        m.username = senderId.username
        m.isLid = senderId.isLid
        m.bot = botId.jid || null
        m.botNumber = botId.number || ""
        m.fromMe = Boolean(key.fromMe)
        m.isGroup = isGroup
        m.isStatus = chat === "status@broadcast"
        m.isNewsletter = chat.endsWith("@newsletter")
        m.isBaileys = Boolean(m.id?.startsWith("BAE5") || m.id?.startsWith("3EB0"))
        m.pushName = rawMessage.pushName ?? "Unknown"
        m.type = type
        m.mtype = type
        m.msg = content
        m.message = message
        m.rawMessage = rawContent
        m.isViewOnce = Boolean(key.isViewOnce || hasViewOnceWrapper || content?.viewOnce === true)
        m.body = bodyOf(message, content)
        m.text = m.body.trim()
        const ts = typeof rawMessage.messageTimestamp?.toNumber === "function"
            ? rawMessage.messageTimestamp.toNumber()
            : Number(rawMessage.messageTimestamp)
        m.timestamp = Number.isFinite(ts) && ts > 0 ? ts : Math.floor(Date.now() / 1000)
        m.contextInfo = context

        const mentioned = [...new Set((Array.isArray(context.mentionedJid) ? context.mentionedJid : [])
            .map(j => cubeLensCleanJid(j)).filter(Boolean))]
        m.mentionedJid = mentioned
        m.mentionedNumber = mentioned.map(j => parseIdentity(j, null, null, solver).number)
        m.mentionedIdentity = mentioned.map(j => parseIdentity(j, null, null, solver).identity)

        m.mimetype = content?.mimetype || ""
        m.isImage = type === "imageMessage"
        m.isVideo = type === "videoMessage" || type === "ptvMessage"
        m.isAudio = type === "audioMessage"
        m.isSticker = type === "stickerMessage"
        m.isDocument = type === "documentMessage"

        const downloadImpl = opts.downloadImpl || (async (msg, kind, dlOpts, ctx) => {
            const { downloadMediaMessage } = await import("./messages.js")
            return downloadMediaMessage(msg, kind, dlOpts, ctx)
        })
        m.download = (kind = "buffer", dlOpts = {}) => downloadImpl(
            { key, message }, kind, dlOpts,
            { logger: opts.logger, reuploadRequest: sock?.updateMediaMessage }
        )

        if (context.quotedMessage) {
            const quotedMessage = unwrap(context.quotedMessage)
            const quotedType = contentTypeOf(quotedMessage)
            const quotedContent = quotedType ? quotedMessage[quotedType] ?? {} : {}
            const quotedId = parseIdentity(
                context.participant || context.participantAlt || "",
                context.participant ? context.participantAlt : null,
                null,
                solver
            )
            const quotedBody = bodyOf(quotedMessage, quotedContent)
            m.quoted = {
                id: context.stanzaId,
                chat,
                sender: quotedId.jid,
                senderAlt: quotedId.alt,
                number: quotedId.number,
                phone: quotedId.phone,
                username: quotedId.username,
                identity: quotedId.identity,
                isLid: quotedId.isLid,
                type: quotedType,
                mtype: quotedType,
                message: context.quotedMessage,
                msg: quotedContent,
                mimetype: quotedContent?.mimetype || "",
                text: quotedBody,
                body: quotedBody,
                isImage: quotedType === "imageMessage",
                isVideo: quotedType === "videoMessage" || quotedType === "ptvMessage",
                isAudio: quotedType === "audioMessage",
                isSticker: quotedType === "stickerMessage",
                isDocument: quotedType === "documentMessage",
                download: (kind = "buffer", dlOpts = {}) => downloadImpl(
                    {
                        key: { remoteJid: chat, id: context.stanzaId, participant: quotedId.jid || undefined },
                        message: context.quotedMessage
                    },
                    kind, dlOpts,
                    { logger: opts.logger, reuploadRequest: sock?.updateMediaMessage }
                )
            }
        } else {
            m.quoted = null
        }

        // Ownership/access from caller options only — no DB/settings reads.
        const owners = cleanNumberList(opts.owners)
        const delegated = cleanNumberList(opts.delegatedOwners)
        const premium = cleanNumberList(opts.premium)
        m.isRealOwner = m.fromMe || owners.includes(m.number) || (m.phone ? owners.includes(m.phone) : false)
        const ownerMode = opts.ownerMode ?? "owner"
        m.isOwner = ownerMode === "owner"
            ? m.isRealOwner || delegated.includes(m.number)
            : false
        m.isPremium = m.isOwner || premium.includes(m.number)
        m.roles = []
        m.isPartner = false
        if (opts.roles !== undefined) {
            const roles = typeof opts.roles === "function" ? await opts.roles(m) : opts.roles
            m.roles = Array.isArray(roles) ? roles : []
            m.isPartner = m.roles.includes("partner")
            m.isPremium = m.isPremium || m.roles.includes("premium")
        }

        // Group admin flags only when metadata is available/opted in.
        m.isAdmin = false
        m.isBotAdmin = false
        m.metadata = null
        m.subject = null
        m.participants = []
        if (isGroup && opts.groupMetadata) {
            try {
                let metadata = sock?.groupMetadataCache?.get?.(chat)
                if (!metadata && opts.groupMetadata === "fetch" && typeof sock?.groupMetadata === "function") {
                    metadata = await sock.groupMetadata(chat)
                    if (metadata) sock?.groupMetadataCache?.set?.(chat, metadata)
                }
                if (metadata?.participants) {
                    m.metadata = metadata
                    m.subject = metadata.subject ?? null
                    m.participants = metadata.participants
                    const match = jidNumber => p =>
                        cubeLensCleanJid(p.id) === cubeLensCleanJid(jidNumber.jid) ||
                        (p.phoneNumber && parseIdentity(p.phoneNumber).number === jidNumber.number) ||
                        (p.lid && cubeLensCleanJid(p.lid) === cubeLensCleanJid(jidNumber.alt || ""))
                    const participant = metadata.participants.find(match(senderId))
                    const botParticipant = metadata.participants.find(match(botId))
                    m.isAdmin = ["admin", "superadmin"].includes(participant?.admin)
                    m.isBotAdmin = ["admin", "superadmin"].includes(botParticipant?.admin)
                }
            } catch { /* metadata is best-effort, like Conan */ }
        }

        parseCommand(m, opts.prefixes ?? opts.prefix ?? /^[./#!]/)

        const requireSock = method => {
            if (!sock?.sendMessage) {
                throw new TypeError(`CubeLens ${method} memerlukan sock: pakai sock.yowtech.cubeLens(message)`)
            }
            return sock
        }
        m.reply = (text, replyOptions = {}) =>
            requireSock("reply").sendMessage(chat, { text: String(text), ...replyOptions }, { quoted: rawMessage })
        m.react = emoji => requireSock("react").sendMessage(chat, { react: { text: String(emoji), key } })
        m.send = (sendContent, sendOptions = {}) => requireSock("send").sendMessage(chat, sendContent, sendOptions)
        m.sendReply = (sendContent, sendOptions = {}) =>
            requireSock("sendReply").sendMessage(
                chat,
                typeof sendContent === "string" ? { text: sendContent } : sendContent,
                { quoted: rawMessage, ...sendOptions }
            )
        m.delete = () => requireSock("delete").sendMessage(chat, { delete: key })

        return m
    }
    return cubeLens
}

/** Standalone CubeLens without a sock: fields only, send helpers throw if called. */
export const cubeLens = createCubeLens(null)
