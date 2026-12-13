import { Boom } from '@hapi/boom';
import { downloadContentFromMessage, toBuffer } from './messages-media.js';

/*
 * readViewOnce — Yowtech's own View Once reader.
 *
 * WhatsApp strips the media payload from the quoted copy of a View Once
 * message in many clients, so the full message usually has to come from a
 * store/cache that saw the original upsert. This helper therefore looks at
 * several candidates (store first, then the quoted message itself), picks
 * the most complete one, unwraps the View Once envelope, and downloads the
 * media. When the CDN copy is gone (no url/directPath, or a 404/410 on
 * download) it asks the sender's phone to re-upload once through the
 * socket's media-retry request (`updateMediaMessage`) before giving up.
 *
 * It never invents a payload: if no candidate carries a mediaKey, it
 * throws with a machine-readable `data.reason` instead of returning
 * partial data.
 */

const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const PLAIN_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage'];
const MEDIA_TYPES = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'ptv',
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker'
};
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const REUPLOAD_STATUS = [404, 410];

const fail = (message, statusCode, reason) => new Boom(message, { statusCode, data: { reason } });

/**
 * Unwrap View Once / ephemeral / document-with-caption envelopes.
 * Returns the inner content plus what was found inside it.
 */
export const unwrapViewOnceMessage = (content) => {
    let current = content;
    let viewOnce = false;
    for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
        const wrapper = [...VIEW_ONCE_WRAPPERS, ...PLAIN_WRAPPERS]
            .find(key => current[key]?.message && typeof current[key].message === 'object');
        if (!wrapper) break;
        if (VIEW_ONCE_WRAPPERS.includes(wrapper)) viewOnce = true;
        current = current[wrapper].message;
    }
    if (!current || typeof current !== 'object') {
        return { content: undefined, viewOnce, mediaKey: undefined, media: undefined, type: undefined, text: undefined };
    }
    const mediaKey = Object.keys(MEDIA_TYPES).find(key => current[key] && typeof current[key] === 'object');
    const media = mediaKey ? current[mediaKey] : undefined;
    if (media?.viewOnce) viewOnce = true;
    const text = typeof current.conversation === 'string'
        ? current.conversation
        : typeof current.extendedTextMessage?.text === 'string'
            ? current.extendedTextMessage.text
            : undefined;
    return {
        content: current,
        viewOnce,
        mediaKey,
        media,
        type: mediaKey ? MEDIA_TYPES[mediaKey] : (text !== undefined ? 'text' : undefined),
        text
    };
};

const declaredSize = (media) => {
    const raw = media?.fileLength;
    if (raw === undefined || raw === null) return undefined;
    const num = typeof raw === 'object' && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
};

/** Higher is more complete: downloadable media beats key-only beats bare media beats text. */
const candidateScore = (found) => {
    if (!found?.content) return -1;
    if (found.media?.mediaKey && (found.media.url || found.media.directPath)) return 4;
    if (found.media?.mediaKey) return 3;
    if (found.media) return 2;
    if (found.text !== undefined) return 1;
    return 0;
};

const asWebMessage = (value, fallbackKey) => {
    if (!value || typeof value !== 'object') return undefined;
    if (value.message && typeof value.message === 'object') {
        return { key: value.key || fallbackKey, message: value.message };
    }
    // Bare message content (no key/message envelope).
    return { key: fallbackKey, message: value };
};

async function loadFromStore(store, key) {
    if (!store || !key?.id) return undefined;
    const attempts = [];
    if (typeof store.loadMessage === 'function') {
        attempts.push(() => store.loadMessage(key.remoteJid, key.id));
        attempts.push(() => store.loadMessage(key.remoteJid, key.id, key));
        attempts.push(() => store.loadMessage(key));
    }
    if (typeof store.getMessage === 'function') {
        attempts.push(() => store.getMessage(key));
    }
    for (const attempt of attempts) {
        try {
            const found = asWebMessage(await attempt(), key);
            if (found && candidateScore(unwrapViewOnceMessage(found.message)) > 0) return found;
        }
        catch { /* try the next store shape */ }
    }
    return undefined;
}

/**
 * Read a View Once message and return its media buffer (or text).
 *
 * @param {object} sock socket used for the media-retry request; may be
 *   null when the caller knows no re-upload will be needed.
 * @param {object} quotedMsg `{ key, message }` of the quoted View Once
 *   message (bare message content is also accepted).
 * @param {object} [options]
 * @param {object} [options.store] store with `loadMessage(jid, id)` (or
 *   `getMessage(key)`) holding the original message; checked before the
 *   quoted copy, which often arrives stripped.
 * @param {Function} [options.getMessage] `(key) => message` lookup,
 *   alternative to `store`.
 * @param {Array} [options.candidates] extra `{ key, message }` copies to
 *   consider (e.g. a bot's own media cache).
 * @param {number} [options.maxBytes] download cap (default 100 MiB).
 * @param {boolean} [options.mediaRetry] set false to disable the
 *   re-upload request to the sender's phone.
 * @param {boolean} [options.allowNonViewOnce] read regular media too.
 * @param {object} [options.logger] passed to the downloader.
 * @param {Function} [options.downloadContentFromMessage] transport
 *   override, mainly for tests.
 * @returns {Promise<{buffer?: Buffer, text?: string, type: string,
 *   mediaType: string, mimetype?: string, caption?: string,
 *   fileName?: string, ptv: boolean, ptt: boolean, viewOnce: boolean,
 *   key: object, message: object, media?: object}>}
 */
export const readViewOnce = async (sock, quotedMsg, options = {}) => {
    const quoted = asWebMessage(quotedMsg, quotedMsg?.key);
    if (!quoted) {
        throw fail('readViewOnce requires a quoted message', 400, 'no-message');
    }
    const key = quoted.key || {};
    const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : DEFAULT_MAX_BYTES;

    const candidates = [];
    const fromGetter = typeof options.getMessage === 'function'
        ? asWebMessage(await options.getMessage(key).catch(() => undefined), key)
        : undefined;
    if (fromGetter) candidates.push(fromGetter);
    const fromStore = await loadFromStore(options.store || sock?.store, key);
    if (fromStore) candidates.push(fromStore);
    for (const extra of options.candidates || []) {
        const candidate = asWebMessage(extra, key);
        if (candidate) candidates.push(candidate);
    }
    candidates.push(quoted);

    let best;
    let bestFound;
    for (const candidate of candidates) {
        const found = unwrapViewOnceMessage(candidate.message);
        if (!best || candidateScore(found) > candidateScore(bestFound)) {
            best = candidate;
            bestFound = found;
        }
    }

    if (!bestFound.viewOnce && !best.key?.isViewOnce && !options.allowNonViewOnce) {
        throw fail('Quoted message is not a View Once message', 400, 'not-view-once');
    }

    if (!bestFound.media) {
        if (bestFound.text !== undefined) {
            return {
                text: bestFound.text,
                type: 'text',
                mediaType: 'text',
                caption: undefined,
                ptv: false,
                ptt: false,
                viewOnce: true,
                key: best.key,
                message: bestFound.content
            };
        }
        throw fail('View Once message carries no media or text payload', 400, 'no-media');
    }

    const download = options.downloadContentFromMessage || downloadContentFromMessage;
    let message = best;
    let found = bestFound;
    let retried = false;

    const tryDownload = async () => {
        const { media, type } = found;
        if (!media.mediaKey) {
            throw fail('View Once media has no mediaKey; the original message was not captured', 400, 'missing-media-key');
        }
        if (!media.url && !media.directPath) {
            throw fail('View Once media has no url or directPath', 404, 'missing-media-url');
        }
        const size = declaredSize(media);
        if (size !== undefined && size > maxBytes) {
            throw fail(`View Once media is ${size} bytes, over the ${maxBytes} byte limit`, 413, 'too-large');
        }
        const stream = await download(media, type, { logger: options.logger, maxBytes });
        const buffer = Buffer.isBuffer(stream) ? stream : await toBuffer(stream, maxBytes);
        if (!buffer.length) {
            throw fail('View Once media download returned no bytes', 502, 'empty-download');
        }
        return buffer;
    };

    let buffer;
    try {
        buffer = await tryDownload();
    }
    catch (error) {
        const status = error?.output?.statusCode ?? error?.status ?? error?.statusCode;
        const canRetry = !retried
            && options.mediaRetry !== false
            && typeof sock?.updateMediaMessage === 'function'
            && found.media?.mediaKey
            && (error?.data?.reason === 'missing-media-url' || REUPLOAD_STATUS.includes(Number(status)));
        if (!canRetry) throw error;
        retried = true;
        options.logger?.info?.({ key: message.key }, 'requesting View Once media re-upload');
        const updated = await sock.updateMediaMessage(message);
        const refreshed = asWebMessage(updated, message.key) || message;
        const refreshedFound = unwrapViewOnceMessage(refreshed.message);
        if (!refreshedFound.media?.url && !refreshedFound.media?.directPath) {
            throw error;
        }
        message = refreshed;
        found = refreshedFound;
        buffer = await tryDownload();
    }

    const { media, type } = found;
    return {
        buffer,
        type,
        mediaType: type,
        mimetype: media.mimetype,
        caption: media.caption,
        fileName: media.fileName,
        ptv: type === 'ptv' || Boolean(media.ptv),
        ptt: Boolean(media.ptt),
        viewOnce: true,
        key: message.key,
        message: found.content,
        media
    };
};
