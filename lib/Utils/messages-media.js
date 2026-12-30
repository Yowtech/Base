import { Boom } from '@hapi/boom';
import { spawn } from 'child_process';
import * as Crypto from 'crypto';
import { lookup as dnsLookup } from 'dns';
import { once } from 'events';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import { isIP } from 'net';
import { tmpdir } from 'os';
import { join, resolve as resolvePath, sep } from 'path';
import { Readable, Transform } from 'stream';
import { URL, fileURLToPath } from 'url';
import { proto } from '../../WAProto/index.js';
import { DEFAULT_ORIGIN, MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP, NEWSLETTER_MEDIA_PATH_MAP } from '../Defaults/index.js';
import { getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary/index.js';
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto.js';
import { createFirstFrameSidecar } from './media-sidecar.js';

/*
 * Media input boundary (secure defaults, explicit opt-ins):
 * - Remote media must be https:// on a public host. Plain http requires
 *   { allowInsecureHttp: true }; private/reserved/loopback destinations
 *   (literal or DNS-resolved) require { allowPrivateNetwork: true }.
 * - Local files ({ url: '/path' }, { url: 'file:///path' }, { path }) require
 *   { allowLocalFile: true } (optionally confined with localFileBaseDir).
 * - WhatsApp media download/upload hosts are allowlisted to *.whatsapp.net;
 *   anything else requires { allowCustomDownloadHost: true } (download) or an
 *   explicit customUploadHosts config entry (upload).
 * - Every fetch/upload/download is bounded by a deadline and a byte cap.
 * Options travel via config.options (socket) / options.options (message
 * generation), which callers of sendMessage cannot override.
 */
export const DEF_MEDIA_HOST = 'mmg.whatsapp.net';
const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_MEDIA_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const MAX_UPLOAD_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const WHATSAPP_HOST_SUFFIX = '.whatsapp.net';

const clampPositiveInt = (value, fallback, max) => {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num <= 0) return fallback;
    return Math.min(Math.floor(num), max);
};
const timeoutFrom = (opts, fallback) =>
    clampPositiveInt(opts?.timeoutMs ?? opts?.timeout, fallback, 15 * 60_000);
const maxBytesFrom = (opts, fallback = DEFAULT_MAX_MEDIA_BYTES) =>
    clampPositiveInt(opts?.maxBytes ?? opts?.maxContentLength, fallback, 4 * 1024 * 1024 * 1024);

/* ---------------------------------- hosts --------------------------------- */

const isPrivateIPv4 = (ip) => {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
        (a === 169 && b === 254) || // link-local
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 0 || b === 88 || b === 168)) ||
        (a === 198 && (b === 18 || b === 19 || b === 51)) ||
        (a === 203 && b === 0); // TEST-NET-3 203.0.113/24 (b===0 covers 203.0.x conservatively)
};
const isPrivateIP = (ip) => {
    const kind = isIP(ip);
    if (kind === 4) return isPrivateIPv4(ip);
    if (kind !== 6) return true;
    const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
    if (lower === '::' || lower === '::1') return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]);
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const lo = parseInt(mappedHex[2], 16);
        return isPrivateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (lower.startsWith('2001:db8:') || lower.startsWith('64:ff9b:') || lower.startsWith('100::')) return true;
    return false;
};
const isWhatsAppHost = (hostname) =>
    typeof hostname === 'string' &&
    (hostname === 'whatsapp.net' || hostname.endsWith(WHATSAPP_HOST_SUFFIX));
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const assertPublicHostname = (hostname, opts = {}) => {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!host) throw new Boom('Missing host', { statusCode: 400 });
    if (isIP(host)) {
        if (isPrivateIP(host) && !opts.allowPrivateNetwork) {
            throw new Boom(`Refusing private/reserved IP destination: ${host}`, { statusCode: 403 });
        }
        return host;
    }
    if (!opts.allowPrivateNetwork &&
        (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
         host.endsWith('.internal') || host.endsWith('.home.arpa') || host.endsWith('.lan'))) {
        throw new Boom(`Refusing local-network hostname: ${host}`, { statusCode: 403 });
    }
    if (!HOSTNAME_RE.test(host) && !(opts.allowPrivateNetwork && /^[a-z0-9-]+$/i.test(host))) {
        throw new Boom(`Invalid hostname: ${host}`, { statusCode: 400 });
    }
    return host;
};
/** Resolve and reject if any answer is private/reserved (SSRF guard). */
const assertResolvesPublic = async (hostname, opts = {}) => {
    if (opts.allowPrivateNetwork || opts.dispatcher || isIP(hostname)) return;
    // Allowlisted WhatsApp hosts are Meta-operated; skip the extra lookup so
    // download keeps working with fetch dispatchers/proxies and offline DNS.
    if (isWhatsAppHost(hostname)) return;
    let records;
    try {
        records = await fsLookupAll(hostname);
    } catch (err) {
        throw new Boom(`DNS lookup failed for ${hostname}: ${err?.code || err?.message || err}`, { statusCode: 502 });
    }
    if (!records.length || records.some(r => isPrivateIP(r.address))) {
        throw new Boom(`Refusing host resolving to a private/reserved address: ${hostname}`, { statusCode: 403 });
    }
};
const fsLookupAll = (hostname) => new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) =>
        err ? reject(err) : resolve(addresses || []));
});
/** dns.lookup replacement for Node http(s) that pins a validated address. */
const pinnedLookup = (allowPrivateNetwork) => (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (err) return callback(err);
        const usable = (addresses || []).filter(a => allowPrivateNetwork || !isPrivateIP(a.address));
        if (!usable.length) {
            return callback(new Boom(`Refusing host resolving to a private/reserved address: ${hostname}`, { statusCode: 403 }));
        }
        if (options?.all) return callback(null, usable);
        return callback(null, usable[0].address, usable[0].family);
    });
};

const parseFetchUrl = (rawUrl, opts = {}) => {
    let url;
    try {
        url = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl));
    } catch {
        throw new Boom('Invalid media URL', { statusCode: 400 });
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && opts.allowInsecureHttp)) {
        throw new Boom(`Refusing non-https media URL (set allowInsecureHttp to opt in): ${url.protocol}`, { statusCode: 403 });
    }
    if (url.username || url.password) {
        throw new Boom('Refusing media URL with embedded credentials', { statusCode: 400 });
    }
    const validatedHost = assertPublicHostname(url.hostname, opts);
    if (isIP(validatedHost) !== 6) url.hostname = validatedHost;
    if (Array.isArray(opts.allowedHostSuffixes) && opts.allowedHostSuffixes.length &&
        !opts.allowedHostSuffixes.some(suffix => url.hostname === suffix.replace(/^\./, '') || url.hostname.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`))) {
        throw new Boom(`Host not in allowlist: ${url.hostname}`, { statusCode: 403 });
    }
    return url;
};
const FORBIDDEN_HEADERS = new Set([
    'host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive',
    'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade', 'expect'
]);
const sanitizeHeaders = (headers, { crossHost = false } = {}) => {
    const entries = !headers ? [] :
        Array.isArray(headers) ? headers :
        typeof headers.entries === 'function' ? [...headers.entries()] : Object.entries(headers);
    const out = {};
    for (const [name, value] of entries) {
        const key = String(name).toLowerCase();
        if (FORBIDDEN_HEADERS.has(key)) continue;
        if (crossHost && (key === 'authorization' || key === 'cookie')) continue;
        if (value === undefined || value === null) continue;
        out[key] = String(value);
    }
    return out;
};

/* ------------------------------- stream caps ------------------------------ */

const cappedStream = (source, maxBytes, label = 'media') => {
    let seen = 0;
    const counter = new Transform({
        transform(chunk, _enc, callback) {
            seen += chunk.length;
            if (seen > maxBytes) {
                callback(new Boom(`${label} exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 }));
                source.destroy?.();
                return;
            }
            callback(null, chunk);
        }
    });
    source.on?.('error', err => counter.destroy(err));
    counter.on('close', () => { if (!source.destroyed) source.destroy?.(); });
    source.pipe(counter);
    return counter;
};
export const toReadable = (buffer) => {
    const readable = new Readable({ read: () => { } });
    readable.push(buffer);
    readable.push(null);
    return readable;
};
export const toBuffer = async (stream, maxBytesOrOpts = DEFAULT_MAX_BUFFER_BYTES) => {
    const maxBytes = typeof maxBytesOrOpts === 'object' && maxBytesOrOpts !== null
        ? maxBytesFrom(maxBytesOrOpts, DEFAULT_MAX_BUFFER_BYTES)
        : clampPositiveInt(maxBytesOrOpts, DEFAULT_MAX_BUFFER_BYTES, 4 * 1024 * 1024 * 1024);
    const chunks = [];
    let total = 0;
    try {
        for await (const chunk of stream) {
            total += chunk.length;
            if (total > maxBytes) {
                throw new Boom(`Stream exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
            }
            chunks.push(chunk);
        }
    } finally {
        stream.destroy?.();
    }
    return Buffer.concat(chunks, total);
};

/* ------------------------------- temp files ------------------------------- */

const safeTempPrefix = (mediaType) =>
    `wa-media-${String(mediaType || 'media').replace(/[^a-z0-9-]/gi, '').slice(0, 32) || 'media'}-`;
/** Create a private (0600, O_EXCL) temp file; caller owns cleanup. */
const createPrivateTempFile = async (mediaType, suffix = '') => {
    for (let attempt = 0; attempt < 8; attempt++) {
        const filePath = join(tmpdir(), `${safeTempPrefix(mediaType)}${Crypto.randomBytes(16).toString('hex')}${suffix}`);
        try {
            const handle = await fs.open(filePath, 'wx', 0o600);
            const stream = handle.createWriteStream({ autoClose: true });
            return { filePath, stream };
        } catch (err) {
            if (err?.code !== 'EEXIST') throw err;
        }
    }
    throw new Boom('Could not allocate a private temp file', { statusCode: 500 });
};
const unlinkQuiet = async (filePath) => {
    if (!filePath) return;
    try { await fs.unlink(filePath); } catch { /* already gone */ }
};
const writeChunk = async (stream, chunk) => {
    if (!stream.write(chunk)) await once(stream, 'drain');
};
const finishStream = async (stream) => {
    if (!stream || stream.writableEnded) return;
    const done = once(stream, 'finish');
    stream.end();
    await done;
};
const destroyAndWaitClose = async (stream) => {
    if (!stream || stream.closed) return;
    const closed = once(stream, 'close').catch(() => { });
    stream.destroy();
    await closed;
};

let imageProcessingLibrary;
export const getImageProcessingLibrary = async () => {
    if (imageProcessingLibrary) {
        return imageProcessingLibrary;
    }
    const [sharp, image, jimp] = await Promise.all([
        import('sharp').catch(() => { }),
        import('@napi-rs/image').catch(() => { }),
        import('jimp').catch(() => { })
    ]);
    if (sharp) {
        imageProcessingLibrary = { sharp };
    }
    else if (image) {
        imageProcessingLibrary = { image };
    }
    else if (jimp) {
        imageProcessingLibrary = { jimp };
    }
    else {
        throw new Boom('No image processing library available');
    }
    return imageProcessingLibrary;
};
export const hkdfInfoKey = (type) => {
    const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type];
    if (hkdfInfo === undefined) {
        throw new Boom(`Unknown media type: ${String(type)}`, { statusCode: 400 });
    }
    return `WhatsApp ${hkdfInfo} Keys`;
};
const assertDimension = (value, label) => {
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1 || num > 4096) {
        throw new Boom(`${label} must be an integer between 1 and 4096`, { statusCode: 400 });
    }
    return num;
};
const assertLocalFileAllowed = (opts, what = 'Local file media') => {
    if (opts?.allowLocalFile !== true) {
        throw new Boom(`${what} requires explicit opt-in ({ allowLocalFile: true })`, { statusCode: 403 });
    }
};
const resolveLocalPath = (rawPath, opts = {}) => {
    assertLocalFileAllowed(opts);
    const filePath = resolvePath(String(rawPath));
    if (opts.localFileBaseDir) {
        const base = resolvePath(String(opts.localFileBaseDir));
        if (filePath !== base && !filePath.startsWith(base + sep)) {
            throw new Boom('Local file is outside localFileBaseDir', { statusCode: 403 });
        }
    }
    return filePath;
};

export const getRawMediaUploadData = async (media, mediaType, logger, opts = {}) => {
    const maxBytes = maxBytesFrom(opts);
    const { stream } = await getStream(media, { ...opts, maxBytes });
    logger?.debug('got stream for raw upload');
    const hasher = Crypto.createHash('sha256');
    const { filePath, stream: fileWriteStream } = await createPrivateTempFile(mediaType);
    let fileLength = 0;
    try {
        for await (const data of stream) {
            fileLength += data.length;
            if (fileLength > maxBytes) {
                throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
            }
            hasher.update(data);
            await writeChunk(fileWriteStream, data);
        }
        await finishStream(fileWriteStream);
        const fileSha256 = hasher.digest();
        logger?.debug('hashed data for raw upload');
        return { filePath, fileSha256, fileLength };
    }
    catch (error) {
        await destroyAndWaitClose(fileWriteStream);
        await unlinkQuiet(filePath);
        throw error;
    }
    finally {
        stream.destroy?.();
    }
};
/** generates all the keys required to encrypt/decrypt & sign a media message */
export async function getMediaKeys(buffer, mediaType) {
    if (!buffer) {
        throw new Boom('Cannot derive from empty media key');
    }
    if (typeof buffer === 'string') {
        buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64');
    }
    buffer = Buffer.from(buffer);
    if (buffer.length < 16) {
        throw new Boom('Media key is too short', { statusCode: 400 });
    }
    const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) });
    return {
        iv: expandedMediaKey.slice(0, 16),
        cipherKey: expandedMediaKey.slice(16, 48),
        macKey: expandedMediaKey.slice(48, 80)
    };
}
const assertFfmpegTime = (time) => {
    if (typeof time === 'number') {
        if (!Number.isFinite(time) || time < 0 || time > 86_400) {
            throw new Boom('Invalid ffmpeg seek time', { statusCode: 400 });
        }
        return String(time);
    }
    if (typeof time === 'string' && /^(?:\d{1,3}:)?[0-5]?\d:[0-5]\d(?:\.\d{1,3})?$/.test(time)) {
        return time;
    }
    throw new Boom('Invalid ffmpeg seek time', { statusCode: 400 });
};
/** Extracts video thumb using FFMPEG. Local path requires allowLocalFile. */
export const extractVideoThumb = async (path, time, size, opts = {}) => {
    const width = assertDimension(size?.width ?? 32, 'Thumbnail width');
    const seek = assertFfmpegTime(time ?? '00:00:00');
    if (typeof path !== 'string' || !path || path.includes('\0') || path.startsWith('-')) {
        throw new Boom('Invalid video path', { statusCode: 400 });
    }
    const inputPath = resolveLocalPath(path, opts);
    const timeoutMs = clampPositiveInt(opts.timeoutMs, 30_000, 300_000);
    const maxOutputBytes = clampPositiveInt(opts.maxBytes, 8 * 1024 * 1024, 64 * 1024 * 1024);
    const ffmpeg = spawn('ffmpeg', [
        '-nostdin',
        '-loglevel', 'error',
        '-protocol_whitelist', 'file',
        // GHSA-7jgx-6q7c-cxq7: only plain media containers may be probed;
        // playlist/concat-style demuxers (hls, dash, concat, ...) can pull
        // in referenced local files/URLs from attacker-supplied media.
        '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,mpeg,mpegts,flv,ogg,gif',
        '-ss', seek,
        '-i', inputPath,
        '-an', '-sn', '-dn',
        '-map_metadata', '-1',
        '-vf', `scale=${width}:-1`,
        '-frames:v', '1',
        '-c:v', 'mjpeg',
        '-f', 'image2pipe',
        'pipe:1'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    return new Promise((resolve, reject) => {
        const chunks = [];
        const stderrChunks = [];
        let outputBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        const timer = setTimeout(() => {
            ffmpeg.kill('SIGKILL');
            settle(new Boom(`FFmpeg timed out after ${timeoutMs}ms`, { statusCode: 504 }));
        }, timeoutMs);
        timer.unref?.();
        const settle = (err, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err); else resolve(value);
        };
        ffmpeg.stdout.on('data', (chunk) => {
            outputBytes += chunk.length;
            if (outputBytes > maxOutputBytes) {
                ffmpeg.kill('SIGKILL');
                settle(new Boom('FFmpeg thumbnail output exceeds size cap', { statusCode: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        ffmpeg.stderr.on('data', (chunk) => {
            if (stderrBytes < 64 * 1024) {
                stderrChunks.push(chunk.subarray(0, 64 * 1024 - stderrBytes));
                stderrBytes += chunk.length;
            }
        });
        ffmpeg.on('error', err => settle(err));
        ffmpeg.on('close', (code) => {
            if (code !== 0) {
                settle(new Boom(`FFmpeg failed (code ${code}):\n` + Buffer.concat(stderrChunks).toString('utf8')));
            } else {
                settle(null, Buffer.concat(chunks));
            }
        });
    });
};
export const extractImageThumb = async (bufferOrFilePath, width = 32, opts = {}) => {
    width = assertDimension(width, 'Thumbnail width');
    if (bufferOrFilePath instanceof Readable) {
        bufferOrFilePath = await toBuffer(bufferOrFilePath, maxBytesFrom(opts, 64 * 1024 * 1024));
    }
    else if (typeof bufferOrFilePath === 'string') {
        bufferOrFilePath = resolveLocalPath(bufferOrFilePath, opts);
    }
    const lib = await getImageProcessingLibrary();
    if ('sharp' in lib && lib.sharp?.default) {
        const img = lib.sharp.default(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer();
        return { buffer, original: { width: dimensions.width, height: dimensions.height } };
    }
    else if ('image' in lib && lib.image?.Transformer) {
        if (!Buffer.isBuffer(bufferOrFilePath)) {
            bufferOrFilePath = await fs.readFile(bufferOrFilePath);
        }
        const img = new lib.image.Transformer(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width, undefined, 0).jpeg(50);
        return { buffer, original: { width: dimensions.width, height: dimensions.height } };
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(bufferOrFilePath);
        const dimensions = { width: jimp.width, height: jimp.height };
        const buffer = await jimp
            .resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
            .getBuffer('image/jpeg', { quality: 50 });
        return { buffer, original: dimensions };
    }
    else {
        throw new Boom('No image processing library available');
    }
};
export const encodeBase64EncodedStringForUpload = (b64) => encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''));
export const generateProfilePicture = async (mediaUpload, dimensions, opts = {}) => {
    let buffer;
    const w = assertDimension(dimensions?.width ?? 720, 'Profile picture width');
    const h = assertDimension(dimensions?.height ?? 720, 'Profile picture height');
    if (Buffer.isBuffer(mediaUpload)) {
        buffer = mediaUpload;
    }
    else {
        const { stream } = await getStream(mediaUpload, opts);
        buffer = await toBuffer(stream, maxBytesFrom(opts, 64 * 1024 * 1024));
    }
    const lib = await getImageProcessingLibrary();
    let img;
    if ('sharp' in lib && lib.sharp?.default) {
        img = lib.sharp.default(buffer).resize(w, h).jpeg({ quality: 80 }).toBuffer();
    }
    else if ('image' in lib && lib.image?.Transformer) {
        img = new lib.image.Transformer(buffer).resize(w, h, 0).jpeg(80);
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(buffer);
        const min = Math.min(jimp.width, jimp.height);
        const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min });
        img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 80 });
    }
    else {
        throw new Boom('No image processing library available');
    }
    return { img: await img };
};
/** gets the SHA256 of the given media message */
export const mediaMessageSHA256B64 = (message) => {
    const media = Object.values(message || {})[0];
    return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64');
};
export async function getAudioDuration(buffer, opts = {}) {
    // music-metadata was dropped in 2.0.0-cv to keep the package light.
    // Duration now comes from the optional audio-decode peer (already used
    // for waveforms); without it the caller simply sends no `seconds`.
    let audioData;
    if (Buffer.isBuffer(buffer) || buffer instanceof Uint8Array) {
        audioData = Buffer.from(buffer);
    }
    else if (typeof buffer === 'string') {
        audioData = await toBuffer(createReadStream(resolveLocalPath(buffer, opts)), maxBytesFrom(opts));
    }
    else {
        audioData = await toBuffer(buffer, maxBytesFrom(opts));
    }
    const { default: decoder } = await import('audio-decode');
    const audioBuffer = await decoder(audioData);
    return audioBuffer.duration;
}
export async function getAudioWaveform(buffer, logger, opts = {}) {
    try {
        const { default: decoder } = await import('audio-decode');
        let audioData;
        if (Buffer.isBuffer(buffer) || buffer instanceof Uint8Array) {
            audioData = Buffer.from(buffer);
        }
        else if (typeof buffer === 'string') {
            audioData = await toBuffer(createReadStream(resolveLocalPath(buffer, opts)), maxBytesFrom(opts));
        }
        else {
            audioData = await toBuffer(buffer, maxBytesFrom(opts));
        }
        const audioBuffer = await decoder(audioData);
        const rawData = audioBuffer.getChannelData(0);
        const samples = 64;
        const blockSize = Math.floor(rawData.length / samples);
        if (!blockSize) return undefined;
        const filteredData = [];
        for (let i = 0; i < samples; i++) {
            const blockStart = blockSize * i;
            let sum = 0;
            for (let j = 0; j < blockSize; j++) {
                sum = sum + Math.abs(rawData[blockStart + j]);
            }
            filteredData.push(sum / blockSize);
        }
        const multiplier = Math.pow(Math.max(...filteredData), -1);
        const normalizedData = filteredData.map(n => n * multiplier);
        return new Uint8Array(normalizedData.map(n => Math.floor(100 * n)));
    }
    catch (e) {
        logger?.debug('Failed to generate waveform: ' + e);
    }
}
const DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(;charset=[^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/i;
export const getStream = async (item, opts = {}) => {
    const maxBytes = maxBytesFrom(opts);
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
        const buffer = Buffer.from(item);
        if (buffer.length > maxBytes) {
            throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
        }
        return { stream: toReadable(buffer), type: 'buffer' };
    }
    if (!item || typeof item !== 'object') {
        throw new Boom('Invalid media input: expected Buffer, { stream }, { url } or { path }', { statusCode: 400 });
    }
    if ('stream' in item) {
        if (!item.stream || typeof item.stream.pipe !== 'function') {
            throw new Boom('Invalid media stream', { statusCode: 400 });
        }
        return { stream: cappedStream(item.stream, maxBytes), type: 'readable' };
    }
    if ('path' in item && item.path !== undefined) {
        const filePath = resolveLocalPath(item.path, opts);
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) throw new Boom('Local media path is not a regular file', { statusCode: 400 });
        if (stat.size > maxBytes) throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
        return { stream: cappedStream(createReadStream(filePath), maxBytes), type: 'file' };
    }
    if (!('url' in item) || item.url === undefined || item.url === null || String(item.url) === '') {
        throw new Boom('Invalid media input: missing url', { statusCode: 400 });
    }
    const urlStr = item.url.toString();
    if (urlStr.startsWith('data:')) {
        const match = DATA_URL_RE.exec(urlStr);
        if (!match) throw new Boom('Invalid data: media URL (base64 required)', { statusCode: 400 });
        const buffer = Buffer.from(match[3].replace(/\s/g, ''), 'base64');
        if (buffer.length > maxBytes) {
            throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
        }
        return { stream: toReadable(buffer), type: 'buffer' };
    }
    if (/^https?:\/\//i.test(urlStr)) {
        return { stream: await getHttpStream(item.url, { ...opts, maxBytes }), type: 'remote' };
    }
    // Anything else is treated as a local filesystem path (legacy shape) and
    // therefore needs the explicit opt-in; file:// URLs likewise.
    let localPath = urlStr;
    if (/^file:/i.test(urlStr)) {
        const parsed = new URL(urlStr);
        if (parsed.hostname && parsed.hostname !== 'localhost') {
            throw new Boom('Refusing file:// media URL with a remote host', { statusCode: 403 });
        }
        localPath = fileURLToPath(parsed);
    }
    const filePath = resolveLocalPath(localPath, opts);
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Boom('Local media path is not a regular file', { statusCode: 400 });
    if (stat.size > maxBytes) throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
    return { stream: cappedStream(createReadStream(filePath), maxBytes), type: 'file' };
};
/** generates a thumbnail for a given media, if required */
export async function generateThumbnail(file, mediaType, options = {}) {
    let thumbnail;
    let originalImageDimensions;
    // `file` here is our own private temp file (see encryptedStream), so the
    // local-file opt-in is asserted by construction, not by the caller.
    const internalOpts = { ...options?.options, allowLocalFile: true };
    if (mediaType === 'image') {
        const { buffer, original } = await extractImageThumb(file, 32, internalOpts);
        thumbnail = buffer.toString('base64');
        if (original.width && original.height) {
            originalImageDimensions = { width: original.width, height: original.height };
        }
    }
    else if (mediaType === 'video') {
        try {
            const buff = await extractVideoThumb(file, '00:00:00', { width: 32, height: 32 }, internalOpts);
            thumbnail = buff.toString('base64');
        }
        catch (err) {
            options.logger?.debug('could not generate video thumb: ' + err);
        }
    }
    return { thumbnail, originalImageDimensions };
}

/**
 * Fetch a remote stream with SSRF guards, manual redirect validation, an
 * overall deadline (headers + body) and a byte cap.
 * Note: with the global fetch transport, DNS is validated immediately before
 * connecting; a hostile authoritative server could still rebind between the
 * check and the connect (TOCTOU). Supplying a dispatcher/agent that pins
 * resolution, or restricting to allowlisted hosts, closes that residual gap.
 */
export const getHttpStream = async (url, options = {}) => {
    const timeoutMs = timeoutFrom(options, DEFAULT_FETCH_TIMEOUT_MS);
    const maxBytes = maxBytesFrom(options);
    const maxRedirects = Math.min(clampPositiveInt(options.maxRedirects, MAX_REDIRECTS, MAX_REDIRECTS), MAX_REDIRECTS);
    const deadline = Date.now() + timeoutMs;
    let current = parseFetchUrl(url, options);
    let headers = sanitizeHeaders(options.headers);
    for (let redirectCount = 0; ; redirectCount++) {
        await assertResolvesPublic(current.hostname, options);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Boom('Media fetch timed out', { statusCode: 504 });
        const controller = new AbortController();
        const onExternalAbort = () => controller.abort(options.signal?.reason);
        if (options.signal) {
            if (options.signal.aborted) controller.abort(options.signal.reason);
            else options.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
        const timer = setTimeout(() => controller.abort(new Boom('Media fetch timed out', { statusCode: 504 })), remaining);
        timer.unref?.();
        let response;
        try {
            response = await fetch(current.toString(), {
                ...(options.dispatcher ? { dispatcher: options.dispatcher } : {}),
                method: 'GET',
                headers,
                redirect: 'manual',
                signal: controller.signal
            });
        } catch (err) {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
            if (controller.signal.aborted && controller.signal.reason instanceof Boom) throw controller.signal.reason;
            throw err;
        }
        if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
            await response.body?.cancel?.().catch(() => { });
            if (redirectCount >= maxRedirects) {
                throw new Boom('Too many redirects fetching media', { statusCode: 502 });
            }
            const next = parseFetchUrl(new URL(response.headers.get('location'), current), options);
            if (current.protocol === 'https:' && next.protocol !== 'https:') {
                throw new Boom('Refusing https -> http redirect downgrade', { statusCode: 403 });
            }
            headers = sanitizeHeaders(headers, { crossHost: next.hostname !== current.hostname });
            current = next;
            continue;
        }
        if (!response.ok) {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
            await response.body?.cancel?.().catch(() => { });
            throw new Boom(`Failed to fetch stream from ${current.origin}${current.pathname}`, {
                statusCode: response.status,
                data: { status: response.status }
            });
        }
        const contentLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
            await response.body?.cancel?.().catch(() => { });
            throw new Boom(`Remote media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
        }
        if (!response.body) {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
            return toReadable(Buffer.alloc(0));
        }
        const nodeStream = response.body instanceof Readable ? response.body : Readable.fromWeb(response.body);
        const capped = cappedStream(nodeStream, maxBytes, 'Remote media');
        const cleanup = () => {
            clearTimeout(timer);
            options.signal?.removeEventListener?.('abort', onExternalAbort);
        };
        capped.on('close', cleanup);
        capped.on('error', cleanup);
        return capped;
    }
};
export const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts, mediaKey: suppliedMediaKey } = {}) => {
    const maxBytes = maxBytesFrom(opts);
    const { stream } = await getStream(media, { ...opts, maxBytes });
    logger?.debug('fetched media stream');
    let mediaKey;
    if (suppliedMediaKey !== undefined) {
        mediaKey = Buffer.from(suppliedMediaKey);
        if (mediaKey.length !== 32) throw new Boom('Supplied mediaKey must contain 32 bytes', { statusCode: 400 });
    } else {
        mediaKey = Crypto.randomBytes(32);
    }
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType);
    const enc = await createPrivateTempFile(mediaType, '-enc');
    const encFilePath = enc.filePath;
    const encFileWriteStream = enc.stream;
    let originalFileStream;
    let originalFilePath;
    if (saveOriginalFileIfRequired) {
        const original = await createPrivateTempFile(mediaType, '-original');
        originalFilePath = original.filePath;
        originalFileStream = original.stream;
    }
    let fileLength = 0;
    const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const hmac = Crypto.createHmac('sha256', macKey).update(iv);
    const sha256Plain = Crypto.createHash('sha256');
    const sha256Enc = Crypto.createHash('sha256');
    // Animated stickers need a first-frame sidecar or clients may show
    // an untappable download placeholder; it can only be computed here,
    // while encrypting with this upload's mediaKey.
    const firstFrame = mediaType === 'sticker' ? createFirstFrameSidecar(macKey, iv) : undefined;
    const onChunk = async (buff) => {
        if (!buff.length) return;
        sha256Enc.update(buff);
        hmac.update(buff);
        firstFrame?.feedCipher(buff);
        await writeChunk(encFileWriteStream, buff);
    };
    try {
        for await (const data of stream) {
            fileLength += data.length;
            if (fileLength > maxBytes) {
                throw new Boom(`Media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
            }
            if (originalFileStream) await writeChunk(originalFileStream, data);
            sha256Plain.update(data);
            firstFrame?.feedPlaintext(data);
            await onChunk(aes.update(data));
        }
        await onChunk(aes.final());
        const mac = hmac.digest().slice(0, 10);
        sha256Enc.update(mac);
        const fileSha256 = sha256Plain.digest();
        const fileEncSha256 = sha256Enc.digest();
        await writeChunk(encFileWriteStream, mac);
        await finishStream(encFileWriteStream);
        if (originalFileStream) await finishStream(originalFileStream);
        logger?.debug('encrypted data successfully');
        const firstFrameDetails = firstFrame?.finalize(fileLength);
        return {
            mediaKey, originalFilePath, encFilePath, mac, fileEncSha256, fileSha256, fileLength,
            firstFrameSidecar: firstFrameDetails?.firstFrameSidecar,
            firstFrameLength: firstFrameDetails?.firstFrameLength
        };
    }
    catch (error) {
        aes.destroy();
        await Promise.allSettled([
            destroyAndWaitClose(encFileWriteStream),
            destroyAndWaitClose(originalFileStream)
        ]);
        await Promise.allSettled([unlinkQuiet(encFilePath), unlinkQuiet(originalFilePath)]);
        throw error;
    }
    finally {
        stream.destroy?.();
    }
};

const AES_CHUNK_SIZE = 16;
const toSmallestChunkSize = (num) => Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE;
const assertDownloadHost = (hostname, opts = {}) => {
    const host = assertPublicHostname(hostname, opts);
    if (host === 'a.whatsapp.net') return DEF_MEDIA_HOST; // placeholder host in protos
    if (!isWhatsAppHost(host) && opts.allowCustomDownloadHost !== true) {
        throw new Boom(`Refusing media download from non-WhatsApp host: ${host} (set allowCustomDownloadHost to opt in)`, { statusCode: 403 });
    }
    return host;
};
export const validateDirectPath = (directPath) => {
    if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//') ||
        directPath.length > 4096 || /[\s\\<>"\u0000-\u001f\u007f]/.test(directPath) || directPath.includes('#')) {
        throw new Boom('Invalid media directPath', { statusCode: 400 });
    }
    const pathOnly = directPath.split('?')[0];
    for (const segment of pathOnly.split('/')) {
        let decoded = segment;
        try { decoded = decodeURIComponent(segment); } catch {
            throw new Boom('Invalid media directPath encoding', { statusCode: 400 });
        }
        if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) {
            throw new Boom('Invalid media directPath segment', { statusCode: 400 });
        }
    }
    return directPath;
};
export const getUrlFromDirectPath = (directPath, host = DEF_MEDIA_HOST) =>
    `https://${assertDownloadHost(host)}${validateDirectPath(directPath)}`;
const extractHost = (url) => {
    if (!url) return undefined;
    try { return new URL(url).hostname; } catch { return undefined; }
};
const normalizeHash = (value, label) => {
    if (value === undefined || value === null || value === '') return undefined;
    const buffer = typeof value === 'string' ? Buffer.from(value, 'base64') : Buffer.from(value);
    if (buffer.length !== 32) throw new Boom(`Invalid ${label} in media message`, { statusCode: 400 });
    return buffer;
};
const normalizeFileLength = (value) => {
    if (value === undefined || value === null) return undefined;
    const num = typeof value === 'object' && typeof value.toNumber === 'function' ? value.toNumber() : Number(value);
    if (!Number.isSafeInteger(num) || num < 0) throw new Boom('Invalid fileLength in media message', { statusCode: 400 });
    return num;
};
export const downloadContentFromMessage = async (message, type, opts = {}) => {
    const { mediaKey, directPath, url } = message || {};
    if (!mediaKey) throw new Boom('No mediaKey present in message', { statusCode: 400 });
    let downloadUrl;
    if (directPath) {
        const host = assertDownloadHost(opts.host ?? extractHost(url) ?? DEF_MEDIA_HOST, opts);
        downloadUrl = `https://${host}${validateDirectPath(directPath)}`;
    } else if (url) {
        const parsed = parseFetchUrl(url, opts);
        parsed.hostname = assertDownloadHost(parsed.hostname, opts);
        downloadUrl = parsed.toString();
    } else {
        throw new Boom('No valid media URL or directPath present in message', { statusCode: 400 });
    }
    const keys = await getMediaKeys(mediaKey, type);
    return downloadEncryptedContent(downloadUrl, keys, {
        ...opts,
        fileSha256: opts.fileSha256 ?? message.fileSha256,
        fileEncSha256: opts.fileEncSha256 ?? message.fileEncSha256,
        fileLength: opts.fileLength ?? message.fileLength
    });
};
/**
 * Decrypts and downloads an AES256-CBC encrypted file given the keys.
 * Full downloads verify the trailing 10-byte MAC, the encrypted SHA-256
 * (when supplied) and the plaintext SHA-256/length (when supplied); a
 * mismatch errors the stream instead of emitting trusted plaintext.
 * Ranged downloads cannot verify whole-file hashes and only enforce caps.
 */
export const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv, macKey }, opts = {}) => {
    const { startByte, endByte, options } = opts;
    for (const [label, value] of [['startByte', startByte], ['endByte', endByte]]) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
            throw new Boom(`Invalid ${label}`, { statusCode: 400 });
        }
    }
    if (startByte !== undefined && endByte !== undefined && endByte <= startByte) {
        throw new Boom('endByte must be greater than startByte', { statusCode: 400 });
    }
    const isRange = Boolean(startByte || endByte);
    const expectedPlainSha256 = isRange ? undefined : normalizeHash(opts.fileSha256, 'fileSha256');
    const expectedEncSha256 = isRange ? undefined : normalizeHash(opts.fileEncSha256, 'fileEncSha256');
    const expectedFileLength = isRange ? undefined : normalizeFileLength(opts.fileLength);
    const expectedEncLength = expectedFileLength === undefined ? undefined :
        (Math.floor(expectedFileLength / AES_CHUNK_SIZE) + 1) * AES_CHUNK_SIZE + 10;
    const maxBytes = Math.min(
        maxBytesFrom({ ...options, ...opts }, DEFAULT_MAX_MEDIA_BYTES),
        expectedEncLength ?? Number.MAX_SAFE_INTEGER,
        isRange ? (endByte ? endByte - (startByte || 0) + 2 * AES_CHUNK_SIZE + 10 : DEFAULT_MAX_MEDIA_BYTES) : Number.MAX_SAFE_INTEGER
    );
    let bytesFetched = 0;
    let startChunk = 0;
    let firstBlockIsIV = false;
    if (startByte) {
        const chunk = toSmallestChunkSize(startByte);
        if (chunk) {
            startChunk = chunk - AES_CHUNK_SIZE;
            bytesFetched = chunk;
            firstBlockIsIV = true;
        }
    }
    const endChunk = endByte ? toSmallestChunkSize(endByte) + AES_CHUNK_SIZE : undefined;
    const headers = {
        ...sanitizeHeaders(options?.headers),
        Origin: DEFAULT_ORIGIN
    };
    if (startChunk || endChunk) {
        headers.Range = `bytes=${startChunk}-` + (endChunk ? String(endChunk) : '');
    }
    const fetched = await getHttpStream(downloadUrl, {
        ...(options || {}),
        headers,
        timeoutMs: timeoutFrom({ ...options, ...opts }, DEFAULT_DOWNLOAD_TIMEOUT_MS),
        maxBytes,
        allowedHostSuffixes: opts.allowCustomDownloadHost ? undefined : [WHATSAPP_HOST_SUFFIX, 'whatsapp.net']
    });
    let remainingBytes = Buffer.from([]);
    let aes;
    let encBytesSeen = 0;
    const encHasher = expectedEncSha256 ? Crypto.createHash('sha256') : undefined;
    const plainHasher = expectedPlainSha256 ? Crypto.createHash('sha256') : undefined;
    const hmac = (!isRange && macKey) ? Crypto.createHmac('sha256', macKey).update(iv) : undefined;
    let macHoldback = Buffer.alloc(0);
    let plainBytesSeen = 0;
    const pushBytes = (bytes, push) => {
        if (!bytes.length) return;
        if (startByte || endByte) {
            const start = bytesFetched >= (startByte || 0) ? undefined : Math.max((startByte || 0) - bytesFetched, 0);
            const end = endByte === undefined || bytesFetched + bytes.length < endByte ? undefined : Math.max(endByte - bytesFetched, 0);
            const sliced = bytes.slice(start, end);
            if (sliced.length) push(sliced);
            bytesFetched += bytes.length;
        } else {
            plainHasher?.update(bytes);
            plainBytesSeen += bytes.length;
            push(bytes);
        }
    };
    const output = new Transform({
        transform(chunk, _enc, callback) {
            try {
                encBytesSeen += chunk.length;
                if (encBytesSeen > maxBytes) {
                    throw new Boom(`Encrypted media exceeds maximum size of ${maxBytes} bytes`, { statusCode: 413 });
                }
                encHasher?.update(chunk);
                if (hmac) {
                    // Hold back the trailing 10-byte MAC from the HMAC input.
                    const combined = macHoldback.length ? Buffer.concat([macHoldback, chunk]) : chunk;
                    if (combined.length > 10) {
                        hmac.update(combined.subarray(0, combined.length - 10));
                        macHoldback = Buffer.from(combined.subarray(combined.length - 10));
                    } else {
                        macHoldback = Buffer.from(combined);
                    }
                }
                let data = remainingBytes.length ? Buffer.concat([remainingBytes, chunk]) : chunk;
                const decryptLength = toSmallestChunkSize(data.length);
                remainingBytes = data.slice(decryptLength);
                data = data.slice(0, decryptLength);
                if (!aes) {
                    let ivValue = iv;
                    if (firstBlockIsIV) {
                        if (data.length < AES_CHUNK_SIZE) { remainingBytes = Buffer.concat([data, remainingBytes]); return callback(); }
                        ivValue = data.slice(0, AES_CHUNK_SIZE);
                        data = data.slice(AES_CHUNK_SIZE);
                    }
                    aes = Crypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue);
                    if (endByte) aes.setAutoPadding(false);
                }
                if (data.length) pushBytes(aes.update(data), b => this.push(b));
                callback();
            } catch (error) {
                callback(error);
            }
        },
        final(callback) {
            try {
                if (!aes) throw new Boom('Empty encrypted media download', { statusCode: 502 });
                if (!isRange) {
                    if (remainingBytes.length !== 10) {
                        throw new Boom('Encrypted media is truncated or missing its MAC', { statusCode: 502 });
                    }
                    if (hmac) {
                        const expectedMac = hmac.digest().subarray(0, 10);
                        if (macHoldback.length !== 10 || !Crypto.timingSafeEqual(expectedMac, macHoldback)) {
                            throw new Boom('Media MAC verification failed', { statusCode: 502 });
                        }
                    }
                    if (expectedEncLength !== undefined && encBytesSeen !== expectedEncLength) {
                        throw new Boom(`Encrypted media length mismatch: got ${encBytesSeen}, expected ${expectedEncLength}`, { statusCode: 502 });
                    }
                    if (encHasher && !Crypto.timingSafeEqual(encHasher.digest(), expectedEncSha256)) {
                        throw new Boom('Encrypted media SHA-256 verification failed', { statusCode: 502 });
                    }
                }
                pushBytes(aes.final(), b => this.push(b));
                if (!isRange) {
                    if (expectedFileLength !== undefined && plainBytesSeen !== expectedFileLength) {
                        throw new Boom(`Media length mismatch: got ${plainBytesSeen}, expected ${expectedFileLength}`, { statusCode: 502 });
                    }
                    if (plainHasher && !Crypto.timingSafeEqual(plainHasher.digest(), expectedPlainSha256)) {
                        throw new Boom('Media SHA-256 verification failed', { statusCode: 502 });
                    }
                }
                callback();
            } catch (error) {
                callback(error);
            }
        }
    });
    fetched.on('error', err => output.destroy(err));
    output.on('close', () => { if (!fetched.destroyed) fetched.destroy(); });
    return fetched.pipe(output, { end: true });
};
export function extensionForMediaMessage(message) {
    const getExtension = (mimetype) => {
        const ext = typeof mimetype === 'string' ? mimetype.split(';')[0]?.split('/')[1] : undefined;
        return ext && /^[a-z0-9.+-]{1,32}$/i.test(ext) ? ext : undefined;
    };
    const type = Object.keys(message || {})[0];
    if (!type) return undefined;
    if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
        return '.jpeg';
    }
    return getExtension(message[type]?.mimetype);
}

const isNodeRuntime = () => {
    return (typeof process !== 'undefined' &&
        process.versions?.node !== null &&
        typeof process.versions.bun === 'undefined' &&
        typeof globalThis.Deno === 'undefined');
};
const assertUploadUrl = (rawUrl, opts = {}) => {
    const url = parseFetchUrl(rawUrl, opts);
    if (!opts.allowCustomUploadHost && !isWhatsAppHost(url.hostname)) {
        throw new Boom(`Refusing media upload to non-WhatsApp host: ${url.hostname}`, { statusCode: 403 });
    }
    return url;
};
const parseUploadBody = (body, statusCode) => {
    if (statusCode < 200 || statusCode >= 300) {
        throw new Boom(`Media upload failed with HTTP ${statusCode}`, { statusCode, data: { status: statusCode } });
    }
    if (!body) throw new Boom('Media upload returned an empty response', { statusCode: 502 });
    try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
        return parsed;
    } catch {
        throw new Boom('Media upload returned a non-JSON response', { statusCode: 502 });
    }
};
export const uploadWithNodeHttp = async (params, redirectCount = 0, deadline) => {
    const { url, filePath, headers, agent } = params;
    const timeoutMs = timeoutFrom(params, DEFAULT_UPLOAD_TIMEOUT_MS);
    deadline = deadline ?? (Date.now() + timeoutMs);
    if (redirectCount > 3) throw new Boom('Too many redirects uploading media', { statusCode: 502 });
    const parsedUrl = assertUploadUrl(url, params);
    const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http');
    const fileStats = await fs.stat(filePath);
    if (!fileStats.isFile()) throw new Boom('Upload path is not a regular file', { statusCode: 400 });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Boom('Media upload timed out', { statusCode: 504 });
    return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (err, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadlineTimer);
            if (err) reject(err); else resolve(value);
        };
        const req = httpModule.request({
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'POST',
            headers: { ...sanitizeHeaders(headers), 'Content-Length': fileStats.size },
            agent,
            // Pin a DNS-validated address unless a proxy agent owns resolution.
            ...(!agent && !isIP(parsedUrl.hostname) ? { lookup: pinnedLookup(params.allowPrivateNetwork) } : {}),
            ...(parsedUrl.protocol === 'https:' && !isIP(parsedUrl.hostname) ? { servername: parsedUrl.hostname } : {}),
            timeout: remaining
        }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                let next;
                try {
                    next = assertUploadUrl(new URL(res.headers.location, parsedUrl), params);
                    if (parsedUrl.protocol === 'https:' && next.protocol !== 'https:') {
                        throw new Boom('Refusing https -> http redirect downgrade', { statusCode: 403 });
                    }
                    if (next.hostname !== parsedUrl.hostname && !isWhatsAppHost(next.hostname)) {
                        throw new Boom(`Refusing upload redirect to foreign host: ${next.hostname}`, { statusCode: 403 });
                    }
                } catch (err) {
                    return settle(err);
                }
                const nextHeaders = sanitizeHeaders(headers, { crossHost: next.hostname !== parsedUrl.hostname });
                settle(null, uploadWithNodeHttp({ ...params, url: next.toString(), headers: nextHeaders }, redirectCount + 1, deadline));
                return;
            }
            const chunks = [];
            let bodyBytes = 0;
            res.on('data', chunk => {
                bodyBytes += chunk.length;
                if (bodyBytes > MAX_UPLOAD_RESPONSE_BYTES) {
                    req.destroy();
                    settle(new Boom('Media upload response exceeds size cap', { statusCode: 502 }));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                try { settle(null, parseUploadBody(Buffer.concat(chunks).toString('utf8'), res.statusCode)); }
                catch (err) { settle(err); }
            });
            res.on('error', err => settle(err));
        });
        const deadlineTimer = setTimeout(() => {
            req.destroy();
            settle(new Boom('Media upload timed out', { statusCode: 504 }));
        }, remaining);
        deadlineTimer.unref?.();
        req.on('error', err => settle(err));
        req.on('timeout', () => {
            req.destroy();
            settle(new Boom('Media upload timed out', { statusCode: 504 }));
        });
        const stream = createReadStream(filePath);
        stream.on('error', err => {
            req.destroy();
            settle(err);
        });
        stream.pipe(req);
    });
};
const uploadWithFetch = async (params) => {
    const { filePath, headers, agent } = params;
    const timeoutMs = timeoutFrom(params, DEFAULT_UPLOAD_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const dispatcher = typeof agent?.dispatch === 'function' ? agent : undefined;
    let current = assertUploadUrl(params.url, params);
    let currentHeaders = sanitizeHeaders(headers);
    const fileStats = await fs.stat(filePath);
    if (!fileStats.isFile()) throw new Boom('Upload path is not a regular file', { statusCode: 400 });
    for (let redirectCount = 0; ; redirectCount++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Boom('Media upload timed out', { statusCode: 504 });
        await assertResolvesPublic(current.hostname, { ...params, dispatcher });
        const nodeStream = createReadStream(filePath);
        const response = await fetch(current.toString(), {
            ...(dispatcher ? { dispatcher } : {}),
            method: 'POST',
            body: Readable.toWeb(nodeStream),
            headers: currentHeaders,
            duplex: 'half',
            redirect: 'manual',
            signal: AbortSignal.timeout(remaining)
        });
        if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
            await response.body?.cancel?.().catch(() => { });
            nodeStream.destroy();
            if (redirectCount >= 3) throw new Boom('Too many redirects uploading media', { statusCode: 502 });
            const next = assertUploadUrl(new URL(response.headers.get('location'), current), params);
            if (current.protocol === 'https:' && next.protocol !== 'https:') {
                throw new Boom('Refusing https -> http redirect downgrade', { statusCode: 403 });
            }
            if (next.hostname !== current.hostname && !isWhatsAppHost(next.hostname)) {
                throw new Boom(`Refusing upload redirect to foreign host: ${next.hostname}`, { statusCode: 403 });
            }
            currentHeaders = sanitizeHeaders(currentHeaders, { crossHost: next.hostname !== current.hostname });
            current = next;
            continue;
        }
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > MAX_UPLOAD_RESPONSE_BYTES) {
            await response.body?.cancel?.().catch(() => { });
            throw new Boom('Media upload response exceeds size cap', { statusCode: 502 });
        }
        const bodyStream = response.body ? Readable.fromWeb(response.body) : toReadable(Buffer.alloc(0));
        const body = await toBuffer(bodyStream, MAX_UPLOAD_RESPONSE_BYTES);
        return parseUploadBody(body.toString('utf8'), response.status);
    }
};
/**
 * Uploads media to WhatsApp servers. Node uses https directly (undici fetch
 * buffers streamed request bodies); other runtimes use fetch. Both paths
 * enforce the same host/redirect/status/body/deadline rules.
 */
const uploadMedia = async (params, logger) => {
    if (isNodeRuntime()) {
        logger?.debug('Using Node.js https module for upload (avoids undici buffering bug)');
        return uploadWithNodeHttp(params);
    }
    logger?.debug('Using web-standard Fetch API for upload');
    return uploadWithFetch(params);
};
const normalizeUploadHosts = (hosts, { custom = false } = {}) => {
    const seen = new Set();
    const out = [];
    for (const entry of hosts || []) {
        const hostname = typeof entry === 'string' ? entry : entry?.hostname;
        if (typeof hostname !== 'string' || !hostname) continue;
        let host;
        try {
            host = assertPublicHostname(hostname, { allowPrivateNetwork: custom });
        } catch {
            continue; // skip malformed server-supplied hosts rather than trusting them
        }
        if (!custom && !isWhatsAppHost(host)) continue;
        if (seen.has(host)) continue;
        seen.add(host);
        out.push({ hostname: host, custom });
        if (out.length >= 8) break;
    }
    return out;
};
export const getWAUploadToServer = ({ customUploadHosts = [], fetchAgent, logger, options } = {}, refreshMediaConn) => {
    if (typeof refreshMediaConn !== 'function') {
        throw new Boom('getWAUploadToServer requires a refreshMediaConn function', { statusCode: 500 });
    }
    return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter } = {}) => {
        const mediaPathMap = newsletter ? NEWSLETTER_MEDIA_PATH_MAP : MEDIA_PATH_MAP;
        const mediaPath = mediaPathMap[mediaType];
        if (!mediaPath) throw new Boom(`Unknown media type for upload: ${String(mediaType)}`, { statusCode: 400 });
        const hashBuffer = typeof fileEncSha256B64 === 'string' ? Buffer.from(fileEncSha256B64, 'base64') : Buffer.alloc(0);
        if (hashBuffer.length !== 32) throw new Boom('fileEncSha256B64 must encode 32 bytes', { statusCode: 400 });
        const encodedHash = encodeBase64EncodedStringForUpload(fileEncSha256B64);
        // PPS cover uploads need a media_id or the business_profile IQ
        // rejects the upload receipt as bad-request (upstream #3225).
        const mediaId = mediaType === 'biz-cover-photo' ? `&media_id=${Crypto.randomInt(0, 281474976710655)}` : '';
        const deadline = Date.now() + timeoutFrom({ timeoutMs }, DEFAULT_UPLOAD_TIMEOUT_MS);
        const customHeaders = sanitizeHeaders(options?.headers);
        const headers = {
            ...customHeaders,
            'Content-Type': 'application/octet-stream',
            Origin: DEFAULT_ORIGIN
        };
        let lastError;
        // One recovery pass: if every host fails (stale auth/hosts are the
        // usual cause), force-refresh media_conn and rebuild the host list.
        for (let attempt = 0; attempt < 2; attempt++) {
            let uploadInfo;
            try {
                uploadInfo = await refreshMediaConn(attempt > 0);
            } catch (err) {
                lastError = err;
                break;
            }
            if (!uploadInfo?.auth || typeof uploadInfo.auth !== 'string') {
                lastError = new Boom('media_conn returned no auth token', { statusCode: 502 });
                continue;
            }
            const hosts = [
                ...normalizeUploadHosts(customUploadHosts, { custom: true }),
                ...normalizeUploadHosts(uploadInfo.hosts)
            ].filter((host, index, all) => all.findIndex(h => h.hostname === host.hostname) === index).slice(0, 8);
            if (!hosts.length) {
                lastError = new Boom('media_conn returned no usable upload hosts', { statusCode: 502 });
                continue;
            }
            for (const { hostname, custom } of hosts) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) throw new Boom('Media upload timed out', { statusCode: 504 });
                logger?.debug(`uploading to "${hostname}"`);
                const auth = encodeURIComponent(uploadInfo.auth);
                const serverThumb = newsletter ? '&server_thumb_gen=1' : '';
                const url = `https://${hostname}${mediaPath}/${encodedHash}?auth=${auth}&token=${encodedHash}${serverThumb}${mediaId}`;
                try {
                    const result = await uploadMedia({
                        url,
                        filePath,
                        headers,
                        timeoutMs: remaining,
                        agent: fetchAgent,
                        allowCustomUploadHost: custom,
                        allowPrivateNetwork: custom && options?.allowPrivateNetwork === true
                    }, logger);
                    if (!result?.url && !result?.direct_path) {
                        throw new Boom(`Upload response missing url/direct_path: ${JSON.stringify(result).slice(0, 256)}`, { statusCode: 502 });
                    }
                    if (result.direct_path) validateDirectPath(result.direct_path);
                    if (result.url) {
                        const parsed = parseFetchUrl(result.url, {});
                        if (!custom && !isWhatsAppHost(parsed.hostname)) {
                            throw new Boom(`Upload returned non-WhatsApp media URL host: ${parsed.hostname}`, { statusCode: 502 });
                        }
                    }
                    return {
                        mediaUrl: result.url,
                        directPath: result.direct_path,
                        meta_hmac: result.meta_hmac,
                        fbid: result.fbid,
                        ts: result.ts,
                        thumbnailDirectPath: result.thumbnail_info?.thumbnail_direct_path,
                        thumbnailSha256: result.thumbnail_info?.thumbnail_sha256
                    };
                } catch (error) {
                    lastError = error;
                    logger?.warn({ err: error?.message, hostname }, 'Error uploading media, trying next host/recovery');
                }
            }
        }
        throw new Boom(`Media upload failed on all hosts: ${lastError?.message || 'unknown error'}`, {
            statusCode: lastError?.output?.statusCode || 500
        });
    };
};

const getMediaRetryKey = (mediaKey) => hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
export const encryptMediaRetryRequest = (key, mediaKey, meId) => {
    if (!key?.id || !key?.remoteJid || !mediaKey || !meId) {
        throw new Boom('Media retry request requires key.id, key.remoteJid, mediaKey and meId', { statusCode: 400 });
    }
    const recp = { stanzaId: key.id };
    const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish();
    const iv = Crypto.randomBytes(12);
    const retryKey = getMediaRetryKey(mediaKey);
    const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id));
    return {
        tag: 'receipt',
        attrs: {
            id: key.id,
            to: jidNormalizedUser(meId),
            type: 'server-error'
        },
        content: [
            {
                tag: 'encrypt',
                attrs: {},
                content: [
                    { tag: 'enc_p', attrs: {}, content: ciphertext },
                    { tag: 'enc_iv', attrs: {}, content: iv }
                ]
            },
            {
                tag: 'rmr',
                attrs: {
                    jid: key.remoteJid,
                    from_me: (!!key.fromMe).toString(),
                    participant: key.participant || undefined
                }
            }
        ]
    };
};
export const decodeMediaRetryNode = (node) => {
    const rmrNode = getBinaryNodeChild(node, 'rmr');
    if (!node?.attrs?.id || !rmrNode?.attrs?.jid) {
        throw new Boom('Malformed media retry node', { statusCode: 400 });
    }
    const event = {
        key: {
            id: node.attrs.id,
            remoteJid: rmrNode.attrs.jid,
            fromMe: rmrNode.attrs.from_me === 'true',
            participant: rmrNode.attrs.participant
        }
    };
    const errorNode = getBinaryNodeChild(node, 'error');
    if (errorNode) {
        const errorCode = +errorNode.attrs.code;
        event.error = new Boom(`Failed to re-upload media (${errorCode})`, {
            data: errorNode.attrs,
            statusCode: getStatusCodeForMediaRetry(errorCode) || 502
        });
    }
    else {
        const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt');
        const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p');
        const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv');
        if (ciphertext && iv) {
            event.media = { ciphertext, iv };
        }
        else {
            event.error = new Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 });
        }
    }
    return event;
};
export const decryptMediaRetryData = ({ ciphertext, iv }, mediaKey, msgId) => {
    const retryKey = getMediaRetryKey(mediaKey);
    const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId));
    return proto.MediaRetryNotification.decode(plaintext);
};
export const getStatusCodeForMediaRetry = (code) => MEDIA_RETRY_STATUS_MAP[code];
const MEDIA_RETRY_STATUS_MAP = {
    [proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
    [proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
    [proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
    [proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
};
