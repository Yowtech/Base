/**
 * Chat theme helpers over the existing proto surface:
 * Message.ProtocolMessage { type: CHAT_THEME_SETTING (34),
 * chatThemeSetting: Message.ChatThemeSetting }.
 *
 * A theme is a color scheme (preset) and/or one wallpaper variant
 * (default / solidColor / stockImage / customImage), or clearTheme.
 * Ids are opaque WhatsApp identifiers supplied by the caller; this
 * module validates shape only and never invents preset/stock ids.
 */
import { proto } from '../../WAProto/index.js';

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const COLOR_PATTERN = /^[#A-Za-z0-9._-]{1,32}$/;
const JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid|g\.us)$/;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function assertId(value, field) {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
        throw new TypeError(`${field} harus berupa id string yang valid (maks 128 karakter)`);
    }
    return value;
}

function assertDimLevel(value, field = 'dimLevel') {
    if (value === undefined || value === null) return undefined;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 10) {
        throw new TypeError(`${field} harus berupa angka terbatas 0-10`);
    }
    return num;
}

function assertBytes32(value, field) {
    let bytes = value;
    if (typeof value === 'string') {
        // Accept base64 (standard or url-safe) for caller convenience.
        if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value) || value.length > 128) {
            throw new TypeError(`${field} harus berupa bytes 32 byte atau base64-nya`);
        }
        bytes = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    }
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
        throw new TypeError(`${field} harus berupa bytes 32 byte atau base64-nya`);
    }
    return Buffer.from(bytes);
}

function normalizeWallpaper(input) {
    const variants = [];
    if (input.default !== undefined && input.default !== null && input.default !== false) variants.push('default');
    if (input.stock !== undefined && input.stock !== null) variants.push('stock');
    if (input.stockImageId !== undefined && input.stockImageId !== null) variants.push('stock');
    if (input.solid !== undefined && input.solid !== null) variants.push('solid');
    if (input.custom !== undefined && input.custom !== null) variants.push('custom');
    const unique = [...new Set(variants)];
    if (unique.length > 1) {
        throw new TypeError(`chatTheme hanya boleh memuat satu wallpaper (${unique.join(' + ')})`);
    }
    switch (unique[0]) {
        case 'default': {
            const opts = isPlainObject(input.default) ? input.default : {};
            const doodle = opts.doodle ?? opts.isDoodleEnabled ?? input.doodle;
            return {
                defaultWallpaper: doodle === undefined || doodle === null
                    ? {}
                    : { isDoodleEnabled: Boolean(doodle) }
            };
        }
        case 'stock': {
            const stock = isPlainObject(input.stock) ? input.stock : {};
            const id = typeof input.stock === 'string' ? input.stock
                : stock.id ?? stock.stockImageId ?? input.stockImageId;
            const dimLevel = assertDimLevel(stock.dimLevel ?? input.dimLevel, 'stock.dimLevel');
            return {
                stockImage: {
                    stockImageId: assertId(id, 'stock id'),
                    ...(dimLevel !== undefined ? { dimLevel } : {})
                }
            };
        }
        case 'solid': {
            if (!isPlainObject(input.solid)) throw new TypeError('solid harus berupa object { light, dark, doodle? }');
            const color = (value, field) => {
                if (value === undefined || value === null) return undefined;
                if (typeof value !== 'string' || !COLOR_PATTERN.test(value)) {
                    throw new TypeError(`${field} tidak valid`);
                }
                return value;
            };
            const colorLight = color(input.solid.light ?? input.solid.colorLight, 'solid.light');
            const colorDark = color(input.solid.dark ?? input.solid.colorDark, 'solid.dark');
            if (!colorLight && !colorDark) throw new TypeError('solid memerlukan light dan/atau dark');
            const doodle = input.solid.doodle ?? input.solid.isDoodleEnabled;
            return {
                solidColor: {
                    ...(colorLight ? { colorLight } : {}),
                    ...(colorDark ? { colorDark } : {}),
                    ...(doodle !== undefined && doodle !== null ? { isDoodleEnabled: Boolean(doodle) } : {})
                }
            };
        }
        case 'custom': {
            if (!isPlainObject(input.custom)) {
                throw new TypeError('custom harus berupa object { directPath, mediaKey, fileEncSha256, fileSha256, dimLevel? }');
            }
            const { directPath } = input.custom;
            if (typeof directPath !== 'string' || !directPath || directPath.length > 2048 || /\s/.test(directPath)) {
                throw new TypeError('custom.directPath harus berupa string non-kosong tanpa spasi');
            }
            const dimLevel = assertDimLevel(input.custom.dimLevel, 'custom.dimLevel');
            return {
                customImage: {
                    directPath,
                    mediaKey: assertBytes32(input.custom.mediaKey, 'custom.mediaKey'),
                    fileEncSha256: assertBytes32(input.custom.fileEncSha256, 'custom.fileEncSha256'),
                    fileSha256: assertBytes32(input.custom.fileSha256, 'custom.fileSha256'),
                    ...(dimLevel !== undefined ? { dimLevel } : {})
                }
            };
        }
        default:
            return {};
    }
}

/**
 * Normalize a chat-theme input into a ChatThemeSetting proto object.
 *
 * Accepted inputs:
 * - 'clear' | { clear: true }                      -> clearTheme
 * - 'default' | { default: true | { doodle } }     -> default wallpaper
 * - '<presetId>' | { preset: '<id>' }              -> colorSchemeId
 * - { stock: '<id>' | { id, dimLevel } }           -> stock wallpaper
 * - { solid: { light, dark, doodle? } }            -> solid wallpaper
 * - { custom: { directPath, mediaKey, ... } }      -> custom wallpaper
 * Preset may combine with one wallpaper variant. Clear is exclusive.
 */
export function buildChatThemeSetting(input, { timestampMs } = {}) {
    if (typeof input === 'string') {
        input = input === 'clear' ? { clear: true }
            : input === 'default' ? { default: true }
            : { preset: input };
    }
    if (!isPlainObject(input)) {
        throw new TypeError('chatTheme harus berupa string preset/"default"/"clear" atau object tema');
    }
    const ts = timestampMs ?? input.timestampMs ?? Date.now();
    if (!Number.isSafeInteger(ts) || ts <= 0) {
        throw new TypeError('timestampMs harus berupa integer positif');
    }
    const preset = input.preset ?? input.colorSchemeId;
    const wallpaper = normalizeWallpaper(input);
    const hasWallpaper = Object.keys(wallpaper).length > 0;
    if (input.clear) {
        if (preset !== undefined && preset !== null || hasWallpaper) {
            throw new TypeError('chatTheme clear tidak dapat digabung dengan preset/wallpaper');
        }
        return { settingTimestampMs: ts, clearTheme: true };
    }
    if ((preset === undefined || preset === null) && !hasWallpaper) {
        throw new TypeError('chatTheme memerlukan preset, stock, default, solid, custom, atau clear');
    }
    return {
        settingTimestampMs: ts,
        ...(preset !== undefined && preset !== null
            ? { colorSchemeId: assertId(preset, 'preset/colorSchemeId') }
            : {}),
        ...wallpaper
    };
}

/** Build the full protocol message content for a chat theme. */
export function buildChatThemeMessage(input, options = {}) {
    return {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
            chatThemeSetting: buildChatThemeSetting(input, options)
        }
    };
}

function assertChatJid(jid) {
    if (typeof jid !== 'string' || !JID_PATTERN.test(jid)) {
        throw new TypeError('jid chat theme harus berupa JID pengguna/grup yang valid');
    }
    return jid;
}

/**
 * Relay a chat theme to a chat. `client` only needs relayMessage(),
 * so this works with a socket or a test double.
 */
export async function setChatTheme(client, jid, theme, options = {}) {
    if (!client || typeof client.relayMessage !== 'function') {
        throw new TypeError('Socket harus menyediakan relayMessage()');
    }
    assertChatJid(jid);
    const { timestampMs, ...relayOptions } = options || {};
    return client.relayMessage(jid, buildChatThemeMessage(theme, { timestampMs }), relayOptions);
}

/** Clear a chat's theme (back to the account default). */
export async function clearChatTheme(client, jid, options = {}) {
    return setChatTheme(client, jid, 'clear', options);
}

export default { buildChatThemeSetting, buildChatThemeMessage, setChatTheme, clearChatTheme };
