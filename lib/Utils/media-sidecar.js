import * as Crypto from 'crypto';
// Adapted from WhiskeySockets/Baileys media-sidecar (MIT): first-frame
// sidecar for encrypted animated WebP stickers. Without it WhatsApp
// clients can show an untappable "download" placeholder for the sticker
// even after the file has downloaded, because they cannot verify and
// render the first frame from a partial download.
const AES_BLOCK_SIZE = 16;
const SIDECAR_ENTRY_LENGTH = 10;
const WEBP_HEADER_LENGTH = 30;
const WEBP_CHUNK_HEADER_LENGTH = 8;
const WEBP_VP8X_SIZE = 10;
const WEBP_ANIM_SIZE = 6;
const WEBP_ANMF_MIN_SIZE = 16;
const isAnimatedWebpHeader = (header) => header.length >= WEBP_HEADER_LENGTH &&
    header.toString('latin1', 0, 4) === 'RIFF' &&
    header.toString('latin1', 8, 12) === 'WEBP' &&
    header.toString('latin1', 12, 16) === 'VP8X' &&
    header.readUInt32LE(16) === WEBP_VP8X_SIZE &&
    (header[20] & 0x02) !== 0;
/**
 * Computes firstFrameLength and firstFrameSidecar for an encrypted
 * animated WebP sticker while it streams through encryptedStream.
 * Feed every plaintext chunk to feedPlaintext (before encrypting it)
 * and every ciphertext chunk to feedCipher, then call
 * finalize(fileLength). Returns undefined for static or malformed
 * WebP, matching WAWebWebpParseWebp / WAWebCryptoCalculateFirstFrameSidecar:
 * firstFrameLength is the plaintext offset just past the first ANMF
 * chunk, and the sidecar is the first 10 bytes of
 * HMAC-SHA256(macKey, iv || ciphertext[0 .. ceil(firstFrameLength/16)*16)).
 */
export const createFirstFrameSidecar = (macKey, iv) => {
    let active = true;
    let animated = false;
    let animSeen = false;
    let pos = 0;
    let riffEnd = Number.POSITIVE_INFINITY;
    let skip = 0;
    let header = Buffer.alloc(0);
    let firstFrameLength;
    let target = 0;
    let captured = 0;
    let hmac;
    const pendingCipher = [];
    const fail = () => {
        active = false;
        pendingCipher.length = 0;
    };
    const feedCipher = (buff) => {
        if (!active || buff.length === 0)
            return;
        if (!animated) {
            // Animation is decided within the first 30 plaintext bytes, so
            // at most one AES block can queue here.
            pendingCipher.push(buff);
            return;
        }
        hmac ??= Crypto.createHmac('sha256', macKey).update(iv);
        const limit = firstFrameLength !== undefined ? Math.max(target - captured, 0) : buff.length;
        if (limit === 0)
            return;
        const taken = buff.subarray(0, limit);
        hmac.update(taken);
        captured += taken.length;
    };
    const parseChunkHeader = () => {
        if (!animated) {
            const declaredEnd = 8 + header.readUInt32LE(4);
            if (!isAnimatedWebpHeader(header) || declaredEnd < pos) {
                fail();
                return;
            }
            riffEnd = declaredEnd;
            animated = true;
            for (const pending of pendingCipher.splice(0)) {
                feedCipher(pending);
            }
            return;
        }
        const chunkSize = header.readUInt32LE(4);
        const paddedSize = chunkSize + (chunkSize % 2);
        if (paddedSize > riffEnd - pos) {
            fail();
            return;
        }
        const chunkType = header.toString('latin1', 0, 4);
        if (chunkType === 'ANIM') {
            if (animSeen || firstFrameLength !== undefined || chunkSize !== WEBP_ANIM_SIZE) {
                fail();
                return;
            }
            animSeen = true;
        }
        else if (chunkType === 'ANMF') {
            if (!animSeen || chunkSize < WEBP_ANMF_MIN_SIZE) {
                fail();
                return;
            }
            if (firstFrameLength === undefined) {
                firstFrameLength = pos + paddedSize;
                target = Math.ceil(firstFrameLength / AES_BLOCK_SIZE) * AES_BLOCK_SIZE;
            }
        }
        skip = paddedSize;
    };
    const feedPlaintext = (buff) => {
        if (!active)
            return;
        try {
            let index = 0;
            while (active && pos < riffEnd && index < buff.length) {
                if (skip > 0) {
                    const taken = Math.min(skip, buff.length - index);
                    skip -= taken;
                    index += taken;
                    pos += taken;
                    continue;
                }
                const needed = animated ? WEBP_CHUNK_HEADER_LENGTH : WEBP_HEADER_LENGTH;
                const taken = Math.min(needed - header.length, buff.length - index);
                header = Buffer.concat([header, buff.subarray(index, index + taken)]);
                index += taken;
                pos += taken;
                if (header.length < needed)
                    return;
                parseChunkHeader();
                header = Buffer.alloc(0);
            }
        }
        catch {
            fail();
        }
    };
    const finalize = (fileLength) => {
        if (!active ||
            firstFrameLength === undefined ||
            fileLength !== riffEnd ||
            pos !== riffEnd ||
            skip !== 0 ||
            header.length !== 0 ||
            captured !== target ||
            !hmac) {
            return undefined;
        }
        return {
            firstFrameSidecar: hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH),
            firstFrameLength
        };
    };
    return { feedPlaintext, feedCipher, finalize };
};
