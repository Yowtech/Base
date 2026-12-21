import { isHostedLidUser, isHostedPnUser, isJidGroup, jidNormalizedUser } from '../WABinary/jid-utils.js'

const PN_DOMAIN = '@s.whatsapp.net'
const LID_DOMAIN = '@lid'
const MAX_CANDIDATES = 100
const MAX_PARTICIPANTS = 10_000

const isString = value => typeof value === 'string' && value.trim().length > 0
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// WhatsApp phone numbers are country-code prefixed. Keep a small allowance
// below the usual E.164 minimum for test/legacy identifiers, but reject
// one-digit guesses and overlong digit strings.
const isValidPhoneDigits = digits => /^(?!0)\d{2,15}$/.test(digits)
const isValidLidDigits = digits => /^\d{2,20}$/.test(digits)

const userPart = jid => jid.split('@')[0].split(':')[0].split('.')[0]

const asPN = value => {
    if (!isString(value)) return null
    const jid = value.trim()
    if (/^\d+$/.test(jid)) {
        return isValidPhoneDigits(jid) ? `${jid}${PN_DOMAIN}` : null
    }
    if (!jid.endsWith(PN_DOMAIN) && !isHostedPnUser(jid)) return null
    if (!isValidPhoneDigits(userPart(jid))) return null
    const normalized = jidNormalizedUser(jid)
    return normalized.endsWith(PN_DOMAIN) || isHostedPnUser(normalized) ? normalized : null
}

const asLID = value => {
    if (!isString(value)) return null
    const jid = value.trim()
    if (!jid.endsWith(LID_DOMAIN) && !isHostedLidUser(jid)) return null
    if (!isValidLidDigits(userPart(jid))) return null
    const normalized = jidNormalizedUser(jid)
    return normalized.endsWith(LID_DOMAIN) || isHostedLidUser(normalized) ? normalized : null
}

const pushCandidate = (candidates, seen, value) => {
    if (!isString(value) || candidates.length >= MAX_CANDIDATES) return
    const candidate = value.trim()
    if (seen.has(candidate)) return
    seen.add(candidate)
    candidates.push(candidate)
}

const pushCandidateList = (candidates, seen, value) => {
    if (Array.isArray(value)) {
        for (const item of value) pushCandidate(candidates, seen, item)
    } else {
        pushCandidate(candidates, seen, value)
    }
}

const getContextInfos = message => {
    const contexts = []
    const add = value => {
        if (isRecord(value) && !contexts.includes(value)) contexts.push(value)
    }
    add(message?.contextInfo)
    if (isRecord(message?.message)) {
        for (const content of Object.values(message.message)) {
            if (isRecord(content)) add(content.contextInfo)
        }
    }
    return contexts
}

const getCandidates = message => {
    const candidates = []
    const seen = new Set()
    pushCandidateList(candidates, seen, message?.mentionedJid)
    pushCandidateList(candidates, seen, message?.mentionedJids)
    pushCandidateList(candidates, seen, message?.mentions)

    const quoted = message?.quoted ?? message?.quotedMessage ?? message?.contextInfo?.quotedMessage
    if (isRecord(quoted)) {
        pushCandidate(candidates, seen, quoted.sender)
        pushCandidate(candidates, seen, quoted.participant)
        pushCandidate(candidates, seen, quoted.key?.participant)
        pushCandidate(candidates, seen, quoted.key?.remoteJid)
    }

    for (const contextInfo of getContextInfos(message)) {
        pushCandidateList(candidates, seen, contextInfo.mentionedJid)
        pushCandidateList(candidates, seen, contextInfo.mentionedJids)
        pushCandidate(candidates, seen, contextInfo.participant)
    }

    pushCandidate(candidates, seen, message?.sender)
    pushCandidate(candidates, seen, message?.participant)
    pushCandidate(candidates, seen, message?.key?.participant)
    pushCandidate(candidates, seen, message?.jid)
    pushCandidate(candidates, seen, message?.key?.remoteJid)
    return candidates
}

const createResolveContext = () => ({
    native: new Map(),
    metadata: new Map()
})

const getPNFromNativeMapping = async (conn, lid, context) => {
    if (context.native.has(lid)) return context.native.get(lid)
    const promise = (async () => {
        const getPNForLID = conn?.signalRepository?.lidMapping?.getPNForLID
        if (typeof getPNForLID !== 'function') return null
        try {
            return asPN(await getPNForLID.call(conn.signalRepository.lidMapping, lid))
        } catch {
            return null
        }
    })()
    context.native.set(lid, promise)
    return promise
}

const getGroupMetadata = async (conn, chat, context) => {
    if (context.metadata.has(chat)) return context.metadata.get(chat)
    const promise = (async () => {
        const groupMetadata = conn?.groupMetadata
        if (typeof groupMetadata !== 'function') return null
        try {
            return await groupMetadata.call(conn, chat)
        } catch {
            return null
        }
    })()
    context.metadata.set(chat, promise)
    return promise
}

const getPNFromMetadata = async (conn, message, lid, context) => {
    const chat = message?.chat ?? message?.key?.remoteJid
    if (!isString(chat) || !isJidGroup(chat.trim())) return null
    const metadata = await getGroupMetadata(conn, chat.trim(), context)
    const participants = Array.isArray(metadata?.participants)
        ? metadata.participants.slice(0, MAX_PARTICIPANTS)
        : []
    const participant = participants.find(entry => {
        if (!isRecord(entry)) return false
        return [entry.id, entry.lid, entry.phoneNumber].some(value => asLID(value) === lid)
    })
    if (!participant) return null
    return asPN(participant.phoneNumber) ?? asPN(participant.id)
}

const resolveCandidate = async (conn, message, candidate, context) => {
    const pn = asPN(candidate)
    if (pn) return pn
    const lid = asLID(candidate)
    if (!lid) return null
    return await getPNFromNativeMapping(conn, lid, context)
        ?? await getPNFromMetadata(conn, message, lid, context)
}

const resolveWithContext = async (conn, message, target, context) => {
    // An explicit target is fail-closed: never fall back to a mention,
    // quoted sender, or message sender when the caller named a recipient.
    if (target !== undefined && target !== null) {
        if (!isString(target)) return null
        return resolveCandidate(conn, message, target.trim(), context)
    }
    for (const candidate of getCandidates(message)) {
        const resolved = await resolveCandidate(conn, message, candidate, context)
        if (resolved) return resolved
    }
    return null
}

/**
 * Resolve a message target to its phone-number JID.
 * If target is provided, only that target is considered.
 */
export const resolveJid = async (conn, message, target) => {
    return resolveWithContext(conn, message, target, createResolveContext())
}

/**
 * Resolve multiple explicit targets while preserving input order.
 * Duplicate targets share one lookup and concurrency is bounded.
 */
export const resolveJids = async (conn, message, targets = [], options = {}) => {
    if (!Array.isArray(targets)) return []
    if (!isRecord(options)) throw new TypeError('resolveJids options must be an object')
    const maxTargets = options.maxTargets === undefined ? 1_000 : options.maxTargets
    if (!Number.isSafeInteger(maxTargets) || maxTargets < 0 || maxTargets > 10_000) {
        throw new RangeError('maxTargets must be an integer between 0 and 10000')
    }
    if (targets.length > maxTargets) {
        throw new RangeError(`targets must contain no more than ${maxTargets} entries`)
    }
    const requestedConcurrency = options.concurrency === undefined ? 8 : options.concurrency
    if (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1 || requestedConcurrency > 64) {
        throw new RangeError('concurrency must be an integer between 1 and 64')
    }

    const context = createResolveContext()
    const uniqueTargets = []
    const seen = new Map()
    for (const target of targets) {
        const key = typeof target === 'string' ? `string:${target.trim()}` : target
        if (!seen.has(key)) {
            seen.set(key, uniqueTargets.length)
            uniqueTargets.push(target)
        }
    }

    const uniqueResults = new Array(uniqueTargets.length)
    let nextIndex = 0
    const workers = Array.from(
        { length: Math.min(requestedConcurrency, uniqueTargets.length) },
        async () => {
            while (nextIndex < uniqueTargets.length) {
                const index = nextIndex++
                uniqueResults[index] = await resolveWithContext(conn, message, uniqueTargets[index], context)
            }
        }
    )
    await Promise.all(workers)
    return targets.map(target => {
        const key = typeof target === 'string' ? `string:${target.trim()}` : target
        return uniqueResults[seen.get(key)]
    })
}

/**
 * Reverse direction of resolveJid: resolve a phone-number JID (or bare
 * number) to its LID via signalRepository.lidMapping.getLIDForPN.
 * A LID input is returned normalized; anything unresolvable is null.
 */
export const resolveLid = async (conn, target) => {
    if (!isString(target)) return null
    const lid = asLID(target.trim())
    if (lid) return lid
    const pn = asPN(target.trim())
    if (!pn) return null
    const getLIDForPN = conn?.signalRepository?.lidMapping?.getLIDForPN
    if (typeof getLIDForPN !== 'function') return null
    try {
        return asLID(await getLIDForPN.call(conn.signalRepository.lidMapping, pn))
    } catch {
        return null
    }
}
