// Sticker audio (opt-in, default OFF): send a sticker with an associated
// audio child message, plus an animated-sticker normalizer that fits an
// animated WebP into WhatsApp's sticker size budget without ffmpeg.
//
// Wire shape follows the album / image-poll association pattern already in
// this library (lib/Socket/messages-send.js, lib/Utils/messages.js):
//   1. the sticker is the parent message (stickerMessage), encrypted-uploaded
//      through prepareWAMessageMedia/generateWAMessage + waUploadToServer;
//   2. the audio is a child message wrapping the uploaded audioMessage in
//      associatedChildMessage, carrying
//      messageContextInfo.messageAssociation
//        { associationType: STICKER_ANNOTATION (11), parentMessageKey }
//      and is relayed after the parent via sock.relayMessage.
// Both media are uploaded before anything is relayed, so an audio upload
// failure never leaves a half-sent sticker behind.
//
// Nothing here runs unless the caller enables it (yowtechCompat
// { stickerAudio: true } or sock.yowtech.stickerAudio.enable(true));
// calling send/normalize while disabled throws and changes no defaults.

import { createHash } from 'crypto'
import { proto } from '../../WAProto/index.js'
import { AssociationType } from '../Types/index.js'
import { generateWAMessage, generateWAMessageFromContent, prepareWAMessageMedia } from './messages.js'
import { getImageProcessingLibrary } from './messages-media.js'

export const STICKER_ANNOTATION_ASSOCIATION_TYPE = AssociationType.STICKER_ANNOTATION // 11

const DEFAULT_MAX_BYTES = 500 * 1024
const DEFAULT_MAX_DURATION_MS = 10_000
const DEFAULT_MAX_FRAMES = 60
const MAX_INPUT_BYTES = 32 * 1024 * 1024
const STICKER_SIZE = 512
const CHAT_JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid|g\.us)$/

const deriveMessageId = (baseId, label) =>
    '3EB0' + createHash('sha256').update(`${baseId}\0${label}`).digest('hex').slice(0, 18).toUpperCase()

function assertBuffer(value, field) {
    if (!(value instanceof Uint8Array) || value.byteLength === 0) {
        throw new TypeError(`${field} harus berupa Buffer/Uint8Array non-kosong`)
    }
    if (value.byteLength > MAX_INPUT_BYTES) {
        throw new RangeError(`${field} melebihi batas ${MAX_INPUT_BYTES} byte`)
    }
    return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

function boundedNumber(value, field, { min, max, fallback }) {
    if (value === undefined || value === null) return fallback
    const number = Number(value)
    if (!Number.isFinite(number)) throw new TypeError(`${field} harus berupa angka`)
    return Math.min(max, Math.max(min, number))
}

/**
 * Build the associated audio child payload for a sticker parent.
 * Exported so callers/tests can inspect the exact proto shape.
 */
export function buildStickerAudioChildMessage({ audioMessage, parentMessageKey } = {}) {
    if (!audioMessage || typeof audioMessage !== 'object') {
        throw new TypeError('buildStickerAudioChildMessage memerlukan audioMessage hasil upload')
    }
    if (!parentMessageKey?.id || !parentMessageKey?.remoteJid) {
        throw new TypeError('buildStickerAudioChildMessage memerlukan parentMessageKey { remoteJid, id }')
    }
    return proto.Message.fromObject({
        associatedChildMessage: {
            message: { audioMessage }
        },
        messageContextInfo: {
            messageAssociation: {
                associationType: STICKER_ANNOTATION_ASSOCIATION_TYPE,
                parentMessageKey
            }
        }
    })
}

async function loadSharp() {
    let lib
    try {
        lib = await getImageProcessingLibrary()
    } catch {
        lib = null
    }
    const sharp = lib?.sharp?.default || lib?.sharp
    if (typeof sharp !== 'function') {
        throw new Error(
            'normalizeAnimatedSticker memerlukan peer opsional "sharp" (animated WebP); ' +
            'pasang sharp di SC/panel, tidak ada fallback ffmpeg/jimp untuk animasi'
        )
    }
    return sharp
}

/**
 * Normalize an animated (or static) sticker image to a 512x512 WebP that
 * fits maxBytes (default 500KB) and maxDuration ms (default 10000).
 * Frames are extracted per page with sharp and re-encoded as animated
 * WebP (tall raw stack + pageHeight); quality and frame rate are reduced
 * iteratively until the result fits. No ffmpeg.
 * Returns a Buffer. Throws RangeError if even the smallest ladder step
 * cannot fit maxBytes.
 */
export async function normalizeAnimatedSticker(buffer, options = {}) {
    const input = assertBuffer(buffer, 'buffer')
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('normalizeAnimatedSticker options harus berupa object')
    }
    const maxBytes = Math.trunc(boundedNumber(options.maxBytes, 'maxBytes', {
        min: 1024, max: 16 * 1024 * 1024, fallback: DEFAULT_MAX_BYTES
    }))
    const maxDuration = boundedNumber(options.maxDurationMs ?? options.maxDuration, 'maxDuration', {
        min: 100, max: 60_000, fallback: DEFAULT_MAX_DURATION_MS
    })
    const maxFrames = Math.trunc(boundedNumber(options.maxFrames, 'maxFrames', {
        min: 2, max: 120, fallback: DEFAULT_MAX_FRAMES
    }))
    const sharp = await loadSharp()

    const metadata = await sharp(input, { animated: true }).metadata()
    const pages = Math.max(1, Math.trunc(metadata.pages || 1))
    const rawDelays = Array.isArray(metadata.delay) ? metadata.delay : []
    let delays = Array.from({ length: pages }, (_, i) => {
        const delay = Number(rawDelays[i])
        return Number.isFinite(delay) && delay > 0 ? Math.min(5000, Math.max(20, Math.round(delay))) : 100
    })

    // Bound duration first: truncate the tail past maxDuration (keeping at
    // least 2 frames when the source is animated).
    let frameCount = pages
    if (pages > 1) {
        let total = 0
        let keep = 0
        for (const delay of delays) {
            if (keep >= 2 && total + delay > maxDuration) break
            total += delay
            keep += 1
        }
        frameCount = Math.max(2, Math.min(pages, keep))
    }
    delays = delays.slice(0, frameCount)

    // Bound frame count by even sampling; skipped frames' delays merge into
    // the kept frame so total duration is preserved.
    let indices = Array.from({ length: frameCount }, (_, i) => i)
    if (frameCount > maxFrames) {
        const sampled = []
        const sampledDelays = []
        for (let i = 0; i < maxFrames; i += 1) {
            const start = Math.floor((i * frameCount) / maxFrames)
            const end = Math.floor(((i + 1) * frameCount) / maxFrames)
            sampled.push(start)
            sampledDelays.push(delays.slice(start, Math.max(start + 1, end)).reduce((a, b) => a + b, 0))
        }
        indices = sampled
        delays = sampledDelays
    }

    // Extract each kept page as 512x512 RGBA (contain, transparent padding:
    // whole sticker visible, never cropped).
    const frames = []
    for (const page of indices) {
        const { data, info } = await sharp(input, { page, animated: false })
            .resize(STICKER_SIZE, STICKER_SIZE, {
                fit: 'contain',
                background: { r: 0, g: 0, b: 0, alpha: 0 }
            })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true })
        if (info.width !== STICKER_SIZE || info.height !== STICKER_SIZE || info.channels !== 4) {
            throw new Error('normalizeAnimatedSticker: frame hasil ekstraksi tidak 512x512 RGBA')
        }
        frames.push(data)
    }

    const encode = async (step, quality) => {
        const kept = []
        const keptDelays = []
        for (let i = 0; i < frames.length; i += step) {
            kept.push(frames[i])
            keptDelays.push(Math.min(5000, delays.slice(i, i + step).reduce((a, b) => a + b, 0)))
        }
        if (kept.length === 1) {
            return sharp(kept[0], { raw: { width: STICKER_SIZE, height: STICKER_SIZE, channels: 4 } })
                .webp({ quality, alphaQuality: quality, effort: 2 })
                .toBuffer()
        }
        const tall = Buffer.concat(kept)
        return sharp(tall, {
            raw: { width: STICKER_SIZE, height: STICKER_SIZE * kept.length, channels: 4, pageHeight: STICKER_SIZE }
        })
            .webp({
                quality,
                alphaQuality: quality,
                effort: 2,
                loop: Number.isInteger(metadata.loop) ? metadata.loop : 0,
                delay: keptDelays
            })
            .toBuffer()
    }

    // Iterative quality / frame-rate reduction, adaptive so a very noisy
    // sticker does not burn a dozen full encodes: each oversized result
    // estimates the next quality/step from its byte ratio. Bounded to
    // 8 encodes; frames are preserved first, then fps is traded.
    let smallest = null
    let step = 1
    let quality = 70
    const seen = new Set()
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const keptCount = Math.ceil(frames.length / step)
        if (frames.length > 1 && keptCount < 2) break
        const key = `${keptCount}:${quality}`
        if (seen.has(key)) {
            quality = Math.max(10, quality - 15)
            if (seen.has(`${keptCount}:${quality}`)) break
        }
        seen.add(`${keptCount}:${quality}`)
        const out = await encode(step, quality)
        if (!smallest || out.byteLength < smallest.byteLength) smallest = out
        if (out.byteLength <= maxBytes) return out
        const ratio = maxBytes / out.byteLength
        if (quality > 35 && ratio > 0.45) {
            // Close enough that quality alone can plausibly fit it.
            quality = Math.max(20, Math.floor(quality * ratio))
        } else {
            // Jump the frame step by the overshoot ratio (plus headroom),
            // restoring some quality since fewer frames carry the budget.
            const nextStep = Math.max(step + 1, Math.ceil(step / Math.max(ratio, 0.12) * 1.1))
            step = nextStep
            quality = Math.min(60, quality + 10)
            if (Math.ceil(frames.length / step) < 2 && frames.length > 1) {
                step = Math.ceil(frames.length / 2)
                quality = 20
            }
        }
    }
    throw new RangeError(
        `normalizeAnimatedSticker tidak bisa memuat stiker ke ${maxBytes} byte ` +
        `(terkecil ${smallest?.byteLength ?? 0} byte); naikkan maxBytes atau kurangi frame/durasi`
    )
}

/**
 * Whether a sendMessage content object is the audio-sticker content key:
 * { sticker, audio } together. Either key alone keeps its normal
 * single-media meaning; both together must never silently drop one.
 */
export function isAudioStickerContent(content) {
    return !!content && typeof content === 'object' && !Array.isArray(content) &&
        content.sticker !== undefined && content.sticker !== null &&
        content.audio !== undefined && content.audio !== null
}

/**
 * Validate the { sticker, audio } content key for sendMessage. The
 * stickerAudio system works on raw bytes (encrypted upload pipeline),
 * so URL/stream media is rejected honestly instead of being dropped.
 * Returns the send options mapped from the content key.
 */
export function assertAudioStickerContent(content) {
    if (!isAudioStickerContent(content)) {
        throw new TypeError('audioSticker content wajib { sticker, audio }')
    }
    const conflicting = ['text', 'caption', 'image', 'video', 'document', 'album',
        'buttons', 'nativeFlow', 'cards', 'sections', 'poll', 'react', 'delete', 'edit']
        .find((key) => content[key] !== undefined && content[key] !== null)
    if (conflicting) {
        throw new TypeError(`sendMessage { sticker, audio } tidak dapat digabung dengan "${conflicting}"`)
    }
    for (const field of ['sticker', 'audio']) {
        if (!(content[field] instanceof Uint8Array) || content[field].byteLength === 0) {
            throw new TypeError(
                `sendMessage { sticker, audio }: ${field} harus berupa Buffer/Uint8Array non-kosong ` +
                '(sistem stickerAudio mengupload byte mentah; URL/stream tidak didukung)'
            )
        }
    }
    return {
        ...(content.width ? { width: content.width } : {}),
        ...(content.height ? { height: content.height } : {}),
        ...(typeof content.isAnimated === 'boolean' ? { isAnimated: content.isAnimated } : {}),
        ...(content.normalize !== undefined ? { normalize: content.normalize } : {}),
        ...(content.seconds !== undefined ? { seconds: content.seconds } : {}),
        ...(content.ptt !== undefined ? { ptt: content.ptt === true } : {}),
        ...(content.mimetype ? { audioMimetype: content.mimetype } : {})
    }
}

/**
 * Create the per-socket sticker-audio system. Disabled by default:
 * send()/normalize() throw until enable(true) (or the yowtechCompat
 * { stickerAudio: true } option, wired in yowtech-compat.js).
 */
export function createStickerAudio(sock) {
    let enabled = false

    function assertEnabled() {
        if (!enabled) {
            throw new Error(
                'stickerAudio belum aktif (opt-in, default mati): aktifkan lewat ' +
                'yowtechCompat: { stickerAudio: true } atau sock.yowtech.stickerAudio.enable(true)'
            )
        }
    }

    async function send(chat, stickerBuffer, audioBuffer, options = {}) {
        assertEnabled()
        if (typeof chat !== 'string' || !CHAT_JID_PATTERN.test(chat)) {
            throw new TypeError('stickerAudio chat harus berupa JID pengguna/grup yang valid')
        }
        let sticker = assertBuffer(stickerBuffer, 'stickerBuffer')
        const audio = assertBuffer(audioBuffer, 'audioBuffer')
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('stickerAudio options harus berupa object')
        }
        if (typeof sock?.waUploadToServer !== 'function') {
            throw new Error('stickerAudio memerlukan sock.waUploadToServer (socket Yowtech penuh)')
        }
        if (typeof sock?.relayMessage !== 'function') {
            throw new Error('stickerAudio memerlukan sock.relayMessage (socket Yowtech penuh)')
        }
        const userJid = options.userJid || sock.user?.id || sock.authState?.creds?.me?.id
        if (!userJid) {
            throw new Error('stickerAudio memerlukan userJid (sock.user.id belum tersedia; socket belum login?)')
        }
        if (options.normalize) {
            sticker = await normalizeAnimatedSticker(
                sticker,
                options.normalize === true ? {} : options.normalize
            )
        }
        const upload = sock.waUploadToServer
        const logger = options.logger || sock.logger

        // 1) Parent sticker: encrypted upload via the normal media pipeline
        //    (first-frame sidecar for animated WebP included).
        const parent = await generateWAMessage(chat, {
            sticker,
            ...(options.width ? { width: options.width } : {}),
            ...(options.height ? { height: options.height } : {}),
            ...(typeof options.isAnimated === 'boolean' ? { isAnimated: options.isAnimated } : {})
        }, {
            logger,
            userJid,
            upload,
            messageId: options.messageId,
            quoted: options.quoted,
            ephemeralExpiration: options.ephemeralExpiration
        })

        // 2) Audio child media: encrypted upload before relaying anything,
        //    so a failure here sends nothing.
        const { audioMessage } = await prepareWAMessageMedia({
            audio,
            mimetype: options.audioMimetype || options.mimetype || 'audio/ogg; codecs=opus',
            ptt: options.ptt === true,
            ...(options.seconds !== undefined ? { seconds: options.seconds } : {})
        }, {
            logger,
            jid: chat,
            upload
        })
        if (!audioMessage) throw new Error('stickerAudio: upload audio tidak mengembalikan audioMessage')

        const childContent = buildStickerAudioChildMessage({
            audioMessage,
            parentMessageKey: parent.key
        })
        const child = generateWAMessageFromContent(chat, childContent, {
            userJid,
            messageId: deriveMessageId(parent.key.id, 'sticker-audio'),
            ephemeralExpiration: options.ephemeralExpiration
        })

        // 3) Relay parent first, then the associated child (album pattern).
        await sock.relayMessage(chat, parent.message, { messageId: parent.key.id })
        // Child-only retry: if the audio child relay fails, retry the
        // child once with the same deterministic id (never re-relay the
        // parent, which would duplicate the sticker). If it still
        // fails, throw honestly with both keys attached so the caller
        // knows the sticker went out without its audio.
        let audioAttempts = 1
        try {
            await sock.relayMessage(chat, child.message, { messageId: child.key.id })
        } catch (firstError) {
            audioAttempts = 2
            try {
                await sock.relayMessage(chat, child.message, { messageId: child.key.id })
            } catch (secondError) {
                const error = new Error(
                    'stickerAudio: stiker terkirim tetapi audio anak gagal dikirim ' +
                    `setelah retry (${secondError?.message || secondError})`
                )
                error.cause = secondError
                error.parentMessageKey = parent.key
                error.childMessageKey = child.key
                error.audioAttempts = audioAttempts
                throw error
            }
        }

        return { key: parent.key, sticker: parent, audio: child, audioAttempts }
    }

    async function normalize(buffer, options) {
        assertEnabled()
        return normalizeAnimatedSticker(buffer, options)
    }

    return {
        send,
        normalize,
        enable(value = true) {
            if (typeof value !== 'boolean') {
                throw new TypeError('stickerAudio.enable harus boolean (true/false)')
            }
            enabled = value
            return { active: enabled }
        },
        disable() {
            enabled = false
            return { active: enabled }
        },
        status() {
            return { active: enabled }
        },
        get enabled() {
            return enabled
        }
    }
}
