import { Boom } from '@hapi/boom';
import { createHash, randomBytes, randomFillSync } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { WA_WEB_VERSION } from '../Defaults/version.js';
const baileysVersion = WA_WEB_VERSION;
import { DisconnectReason } from '../Types/index.js';
import { getAllBinaryNodeChildren, jidDecode } from '../WABinary/index.js';
import { sha256 } from './crypto.js';
export const BufferJSON = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    replacer: (k, value) => {
        if (Buffer.isBuffer(value) || value instanceof Uint8Array || value?.type === 'Buffer') {
            return { type: 'Buffer', data: Buffer.from(value?.data || value).toString('base64') };
        }
        return value;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviver: (_, value) => {
        if (typeof value === 'object' && value !== null && value.type === 'Buffer' && typeof value.data === 'string') {
            return Buffer.from(value.data, 'base64');
        }
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            const keys = Object.keys(value);
            // Legacy serialized Uint8Array only: contiguous 0..n-1 keys with
            // byte values. Digit-prefixed keys (JID maps) stay plain objects.
            if (keys.length > 0 && keys.every((k, i) => k === String(i) && Number.isInteger(value[k]) && value[k] >= 0 && value[k] <= 255)) {
                return Buffer.from(keys.map(k => value[k]));
            }
        }
        return value;
    }
};
export const getKeyAuthor = (key, meId = 'me') => (key?.fromMe ? meId : key?.participantAlt || key?.remoteJidAlt || key?.participant || key?.remoteJid) || '';
export const isStringNullOrEmpty = (value) => 
// eslint-disable-next-line eqeqeq
value == null || value === '';
export const writeRandomPadMax16 = (msg) => {
    const pad = randomBytes(1);
    const padLength = (pad[0] & 0x0f) + 1;
    return Buffer.concat([msg, Buffer.alloc(padLength, padLength)]);
};
export const unpadRandomMax16 = (e) => {
    const t = new Uint8Array(e);
    if (0 === t.length) {
        throw new Error('unpadPkcs7 given empty bytes');
    }
    const r = t[t.length - 1];
    if (r === 0 || r > t.length) {
        throw new Error(`unpad given ${t.length} bytes, but pad is ${r}`);
    }
    for (let i = t.length - r; i < t.length - 1; i++) {
        if (t[i] !== r) {
            throw new Error(`unpadPkcs7 invalid padding byte at index ${i}`);
        }
    }
    return new Uint8Array(t.buffer, t.byteOffset, t.length - r);
};
export const generateParticipantHashV2 = (participants) => {
    participants.sort();
    const sha256Hash = sha256(Buffer.from(participants.join(''))).toString('base64');
    return '2:' + sha256Hash.slice(0, 6);
};
export const encodeWAMessage = (message) => writeRandomPadMax16(proto.Message.encode(message).finish());
export const generateRegistrationId = () => {
    return randomBytes(2).readUInt16LE(0) & 16383;
};
export const encodeBigEndian = (e, t = 4) => {
    let r = e;
    const a = new Uint8Array(t);
    for (let i = t - 1; i >= 0; i--) {
        a[i] = 255 & r;
        r >>>= 8;
    }
    return a;
};
export const toNumber = (t) => typeof t === 'object' && t ? ('toNumber' in t ? t.toNumber() : t.low) : t || 0;
/** unix timestamp of a date in seconds */
export const unixTimestampSeconds = (date = new Date()) => date.getTime() / 1000 | 0;
export const debouncedTimeout = (intervalMs = 1000, task) => {
    let timeout;
    return {
        start: (newIntervalMs, newTask) => {
            task = newTask || task;
            intervalMs = newIntervalMs || intervalMs;
            timeout && clearTimeout(timeout);
            timeout = setTimeout(() => task?.(), intervalMs);
        },
        cancel: () => {
            timeout && clearTimeout(timeout);
            timeout = undefined;
        },
        setTask: (newTask) => (task = newTask),
        setInterval: (newInterval) => (intervalMs = newInterval)
    };
};
export const delay = (ms) => delayCancellable(ms).delay;
export const delayCancellable = (ms) => {
    const stack = new Error().stack;
    let timeout;
    let reject;
    const delay = new Promise((resolve, _reject) => {
        timeout = setTimeout(resolve, ms);
        reject = _reject;
    });
    const cancel = () => {
        clearTimeout(timeout);
        reject(new Boom('Cancelled', {
            statusCode: 500,
            data: {
                stack
            }
        }));
    };
    return { delay, cancel };
};
export async function promiseTimeout(ms, promise) {
    if (!ms) {
        return new Promise(promise);
    }
    const stack = new Error().stack;
    // Create a promise that rejects in <ms> milliseconds
    const { delay, cancel } = delayCancellable(ms);
    const p = new Promise((resolve, reject) => {
        delay
            .then(() => reject(new Boom('Timed Out', {
            statusCode: DisconnectReason.timedOut,
            data: {
                stack
            }
        })))
            .catch(err => reject(err));
        promise(resolve, reject);
    }).finally(cancel);
    return p;
}
export const generateMessageIDV2 = (userId) => {
    const data = Buffer.allocUnsafe(44);
    data.writeBigUInt64BE(BigInt(Date.now() / 1000 | 0), 0);
    if (userId) {
        const userStr = userId.split('@')[0].split(':')[0];
        if (userStr) {
            const len = data.write(userStr, 8);
            data.write('@c.us', 8 + len);
        }
    }
    randomFillSync(data, 28, 16);
    const hash = createHash('sha256').update(data).digest();
    const hex = hash.toString('hex', 0, 9).toUpperCase();
    const baseId = '3EB0' + hex;
    const pos = 4 + (hash[0] & 15);
    return baseId.slice(0, pos) + 'STARFALL' + baseId.slice(pos);
};
// generate a random ID to attach to a message
export const generateMessageID = () => '3EB0' + randomBytes(18).toString('hex').toUpperCase();
export function bindWaitForEvent(ev, event) {
    return async (check, timeoutMs) => {
        let listener;
        let closeListener;
        await promiseTimeout(timeoutMs, (resolve, reject) => {
            closeListener = ({ connection, lastDisconnect }) => {
                if (connection === 'close') {
                    reject(lastDisconnect?.error || new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed }));
                }
            };
            ev.on('connection.update', closeListener);
            listener = async (update) => {
                if (await check(update)) {
                    resolve();
                }
            };
            ev.on(event, listener);
        }).finally(() => {
            ev.off(event, listener);
            ev.off('connection.update', closeListener);
        });
    };
}
export const bindWaitForConnectionUpdate = (ev) => bindWaitForEvent(ev, 'connection.update');
/**
 * Compare two WA Web version tuples [major, minor, revision].
 * Returns -1/0/1, or null when either side is not a valid tuple.
 */
export const compareWaWebVersions = (a, b) => {
    const valid = v => Array.isArray(v) && v.length === 3 &&
        v.every(n => Number.isSafeInteger(n) && n >= 0);
    if (!valid(a) || !valid(b)) return null;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
};
/**
 * Monotonic version resolution: a fetched WA Web version may only move
 * the client forward, never backward. A stale CDN/repo answer lower
 * than the bundled (or caller-current) version is clamped to that
 * floor instead of downgrading the connection (a downgraded revision
 * is rejected by the server with 405 on pairing).
 * Returns { version, isLatest, clamped }.
 */
export const resolveMonotonicWaWebVersion = (fetched, floor = baileysVersion) => {
    const cmp = compareWaWebVersions(fetched, floor);
    if (cmp === null) {
        return { version: [...floor], isLatest: false, clamped: true };
    }
    if (cmp < 0) {
        return { version: [...floor], isLatest: false, clamped: true };
    }
    return { version: [...fetched], isLatest: true, clamped: false };
};
const versionFloor = (options) => {
    // Caller may pass its current version; the floor is whichever of
    // bundled/current is higher, so resolution never goes below either.
    const current = options?.currentVersion;
    return compareWaWebVersions(current, baileysVersion) === 1 ? current : baileysVersion;
};
/**
 * A utility that fetches the latest web version of whatsapp.
 * Use to ensure your WA connection is always on the latest version.
 * The result is monotonic: it never returns a version lower than the
 * bundled WA_WEB_VERSION (or options.currentVersion when higher).
 * options.fetchFn may inject a fetch implementation (tests/proxies).
 */
export const fetchLatestWaWebVersion = async (options = {}) => {
    const floor = versionFloor(options);
    try {
        // Absolute minimal headers required to bypass anti-bot detection
        const defaultHeaders = {
            'sec-fetch-site': 'none',
            'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        };
        const headers = { ...defaultHeaders, ...options.headers };
        const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : fetch;
        const { fetchFn: _ignored, currentVersion: _ignoredCurrent, ...fetchOptions } = options;
        const response = await fetchFn('https://web.whatsapp.com/sw.js', {
            ...fetchOptions,
            method: 'GET',
            headers
        });
        if (!response.ok) {
            throw new Boom(`Failed to fetch sw.js: ${response.statusText}`, { statusCode: response.status });
        }
        const data = await response.text();
        if (data.length > 1024 * 1024) {
            throw new Error('sw.js response is too large');
        }
        const regex = /\\?"client_revision\\?":\s*(\d+)/;
        const match = data.match(regex);
        if (!match?.[1]) {
            return {
                version: [...floor],
                isLatest: false,
                error: {
                    message: 'Could not find client revision in the fetched content'
                }
            };
        }
        const fetched = [2, 3000, +match[1]];
        const resolved = resolveMonotonicWaWebVersion(fetched, floor);
        return {
            ...resolved,
            ...(resolved.clamped
                ? { error: { message: `Fetched WA Web version ${fetched.join('.')} is older than the bundled floor ${floor.join('.')}; keeping the floor` } }
                : {})
        };
    }
    catch (error) {
        return {
            version: [...floor],
            isLatest: false,
            error
        };
    }
};
/**
 * Fetches the latest Baileys/Yowtech WA Web version.
 *
 * This used to read lib/Defaults/version.js from the raw GitHub URL of
 * the (private) Yowtech/Base repository, which always 404s for
 * unauthenticated callers and silently fell back. The WA Web version
 * tuple is what the connection actually negotiates, so this now
 * resolves it from web.whatsapp.com (same source as
 * fetchLatestWaWebVersion) with the same monotonic floor.
 */
export const fetchLatestBaileysVersion = async (options = {}) => {
    return fetchLatestWaWebVersion(options);
};
/** unique message tag prefix for MD clients */
export const generateMdTagPrefix = () => {
    const bytes = randomBytes(4);
    return `${bytes.readUInt16BE()}.${bytes.readUInt16BE(2)}-`;
};
const STATUS_MAP = {
    sender: proto.WebMessageInfo.Status.SERVER_ACK,
    played: proto.WebMessageInfo.Status.PLAYED,
    read: proto.WebMessageInfo.Status.READ,
    'read-self': proto.WebMessageInfo.Status.READ
};
/**
 * Given a type of receipt, returns what the new status of the message should be
 * @param type type from receipt
 */
export const getStatusFromReceiptType = (type) => {
    const status = STATUS_MAP[type];
    if (typeof type === 'undefined') {
        return proto.WebMessageInfo.Status.DELIVERY_ACK;
    }
    return status;
};
const CODE_MAP = {
    conflict: DisconnectReason.connectionReplaced
};
/**
 * Stream errors generally provide a reason, map that to a baileys DisconnectReason
 * @param reason the string reason given, eg. "conflict"
 */
export const getErrorCodeFromStreamError = (node) => {
    const [reasonNode] = getAllBinaryNodeChildren(node);
    let reason = reasonNode?.tag || 'unknown';
    let statusCode = +(node.attrs?.code || CODE_MAP[reason] || DisconnectReason.badSession);
    if (reason === 'ack' && statusCode === DisconnectReason.badSession) {
        // Unacked stanzas (e.g. top-level <status>) end the stream with
        // <stream:error code="500"><ack/></stream:error>. That is a
        // transient connection drop, not a bad session: remap to
        // 428/connectionClosed so callers reconnect (Elaina Baileys).
        statusCode = DisconnectReason.connectionClosed;
    }
    if (statusCode === DisconnectReason.restartRequired) {
        reason = 'restart required';
    }
    return {
        reason,
        statusCode
    };
};
export const getCallStatusFromNode = ({ tag, attrs }) => {
    let status;
    switch (tag) {
        case 'offer':
        case 'offer_notice':
            status = 'offer';
            break;
        case 'terminate':
            if (attrs.reason === 'timeout') {
                status = 'timeout';
            }
            else {
                //fired when accepted/rejected/timeout/caller hangs up
                status = 'terminate';
            }
            break;
        case 'preaccept':
            status = 'preaccept';
            break;
        case 'transport':
            status = 'transport';
            break;
        case 'relaylatency':
            status = 'relaylatency';
            break;
        case 'reject':
            status = 'reject';
            break;
        case 'accept':
            status = 'accept';
            break;
        default:
            status = 'ringing';
            break;
    }
    return status;
};
const UNEXPECTED_SERVER_CODE_TEXT = 'Unexpected server response: ';
export const getCodeFromWSError = (error) => {
    let statusCode = 500;
    if (error?.message?.includes(UNEXPECTED_SERVER_CODE_TEXT)) {
        const code = +error?.message.slice(UNEXPECTED_SERVER_CODE_TEXT.length);
        if (!Number.isNaN(code) && code >= 400) {
            statusCode = code;
        }
    }
    else if (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    error?.code?.startsWith('E') ||
        error?.message?.includes('timed out')) {
        // handle ETIMEOUT, ENOTFOUND etc
        statusCode = 408;
    }
    return statusCode;
};
/**
 * Is the given platform WA business
 * @param platform AuthenticationCreds.platform
 */
export const isWABusinessPlatform = (platform) => {
    return platform === 'smbi' || platform === 'smba';
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function trimUndefined(obj) {
    for (const key in obj) {
        if (typeof obj[key] === 'undefined') {
            delete obj[key];
        }
    }
    return obj;
}
const CROCKFORD_CHARACTERS = '123456789ABCDEFGHJKLMNPQRSTVWXYZ';
export function bytesToCrockford(buffer) {
    let value = 0;
    let bitCount = 0;
    const crockford = [];
    for (const element of buffer) {
        value = (value << 8) | (element & 0xff);
        bitCount += 8;
        while (bitCount >= 5) {
            crockford.push(CROCKFORD_CHARACTERS.charAt((value >>> (bitCount - 5)) & 31));
            bitCount -= 5;
        }
    }
    if (bitCount > 0) {
        crockford.push(CROCKFORD_CHARACTERS.charAt((value << (5 - bitCount)) & 31));
    }
    return crockford.join('');
}
export function encodeNewsletterMessage(message) {
    return proto.Message.encode(message).finish();
}
//# sourceMappingURL=generics.js.map