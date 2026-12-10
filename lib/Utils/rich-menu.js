import { randomBytes } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { generateMessageIDV2 } from './generics.js';
import { generateWAMessageFromContent } from './messages.js';
import { sanitizeRichContextInfo, validateRichUrl } from './rich-message-utils.js';

const IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
export const RICH_MENU_MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_BUTTONS_PER_WIDGET = 10;
const MAX_CARDS = 10;
const MAX_LABEL_LENGTH = 200;
const MAX_TOAST_LENGTH = 500;
const MAX_TITLE_LENGTH = 500;
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid|g\.us|newsletter|bot)$/;

const toolCallId = () => randomBytes(8).toString('hex');
const section = viewModel => ({ __typename: 'GenAIUnifiedResponseSection', view_model: viewModel });
const single = primitive => section({ __typename: 'GenAISingleLayoutViewModel', primitive });
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function optionalText(value, field, max) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string' || value.length > max) {
        throw new TypeError(`${field} harus berupa string (maks ${max} karakter)`);
    }
    return value;
}

function normalizeImage(image, field) {
    if (!isPlainObject(image)) throw new TypeError(`${field} harus berupa object`);
    const url = validateRichUrl(image.url, `${field}.url`);
    const mime = image.mime_type ?? 'image/png';
    if (!ALLOWED_IMAGE_MIME.has(mime)) {
        throw new TypeError(`${field}.mime_type harus salah satu dari ${[...ALLOWED_IMAGE_MIME].join(', ')}`);
    }
    const dimension = (value, name, fallback) => {
        if (value === undefined || value === null) return fallback;
        if (!Number.isInteger(value) || value < 1 || value > 4096) {
            throw new TypeError(`${field}.${name} harus berupa integer 1-4096`);
        }
        return value;
    };
    return { url, mime_type: mime, width: dimension(image.width, 'width'), height: dimension(image.height, 'height'), inline: image.inline === true };
}

const inlineImagePrimitive = (image, { width, height, padding }) => ({
    __typename: 'GenAIMarkdownTextUXPrimitive',
    text: '{{header}}.{{/header}}',
    inline_entities: [{
        __typename: 'GenAITextInlineEntity',
        key: 'header',
        metadata: {
            __typename: 'GenAILatexItem',
            latex_expression: '.',
            font_height: 24,
            padding,
            latex_image: {
                __typename: 'GenAIMediaItem',
                mime_type: image.mime_type,
                url: image.url,
                url_fallback: image.url,
                width: image.width || width,
                height: image.height || height,
                expiration_timestamp_ms: Date.now() + IMAGE_TTL_MS
            }
        }
    }]
});

const normalizeButton = (button, fallbackToast = '') => {
    const label = typeof button === 'string' ? button : (button?.label ?? button?.text ?? '');
    const toast = isPlainObject(button) && button.toast !== undefined ? button.toast : fallbackToast;
    if (typeof label !== 'string' || !label.trim() || label.length > MAX_LABEL_LENGTH) {
        throw new TypeError(`Setiap RichMenu button harus memiliki label/text non-kosong (maks ${MAX_LABEL_LENGTH} karakter)`);
    }
    if (typeof toast !== 'string' || toast.length > MAX_TOAST_LENGTH) {
        throw new TypeError(`toast button harus berupa string (maks ${MAX_TOAST_LENGTH} karakter)`);
    }
    return {
        label,
        state: 'PENDING',
        kind: 'OTHER',
        tool_call_id: toolCallId(),
        toast: { label: toast, __typename: 'GenAI3PExtWidgetToast' },
        __typename: 'GenAI3PExtWidgetCTA'
    };
};

const widgetPrimitive = (title, buttons = [], toast = '') => {
    if (!Array.isArray(buttons) || buttons.length > MAX_BUTTONS_PER_WIDGET) {
        throw new TypeError(`buttons harus berupa array (maks ${MAX_BUTTONS_PER_WIDGET})`);
    }
    return {
        __typename: 'GenAI3PExtWidgetPrimitive',
        header: { __typename: 'GenAI3PExtWidgetStandardHeader', title: optionalText(title, 'widget title', MAX_TITLE_LENGTH) },
        body: {
            __typename: 'GenAI3PExtCalendarEventList',
            ctas: buttons.map(button => normalizeButton(button, toast)),
            sections: []
        }
    };
};

/** Membangun content RichMenu; CTA di format internal ini bukan callback bot. */
export function buildRichMenuMessage(content = {}) {
    if (!isPlainObject(content)) {
        throw new TypeError('buildRichMenuMessage: content harus berupa object');
    }
    const { header, body, footer } = content;
    const sections = [];
    let messageContextInfo;

    if (header !== undefined && header !== null) {
        if (!isPlainObject(header)) throw new TypeError('header harus berupa object');
        const { disclaimer = false, disclaimerText = ' ', image, title = '' } = header;
        if (disclaimer) {
            messageContextInfo = { botMetadata: { messageDisclaimerText: optionalText(disclaimerText, 'disclaimerText', 1000) } };
        }
        const cleanTitle = optionalText(title, 'header.title', MAX_TITLE_LENGTH);
        if (cleanTitle) sections.push(single({ __typename: 'FOATextPrimitive', text: '# ' + cleanTitle }));
        if (image !== undefined && image !== null) {
            const cleanImage = normalizeImage(image, 'header.image');
            if (cleanImage.inline) {
                sections.push(single(inlineImagePrimitive(cleanImage, { width: 500, height: 500, padding: 4 })));
            }
            else {
                sections.push(single({
                    __typename: 'GenAIImagePrimitive',
                    preview_image: { __typename: 'GenAIMediaItem', mime_type: cleanImage.mime_type, url: cleanImage.url },
                    full_image: { __typename: 'GenAIMediaItem', mime_type: cleanImage.mime_type, url: cleanImage.url }
                }));
            }
        }
    }

    if (body !== undefined && body !== null) {
        if (!isPlainObject(body)) throw new TypeError('body harus berupa object');
        const { cards, buttons, title = '', toast = '', carousel = false, row = false } = body;
        const cleanToast = optionalText(toast, 'body.toast', MAX_TOAST_LENGTH);
        if (carousel || row) {
            if (cards !== undefined && cards !== null) {
                if (!Array.isArray(cards) || cards.length > MAX_CARDS) {
                    throw new TypeError(`cards harus berupa array (maks ${MAX_CARDS})`);
                }
                if (cards.length) {
                    sections.push(section({
                        __typename: carousel ? 'GenAIHScrollLayoutViewModel' : 'GenAIActionRowLayoutViewModel',
                        primitives: cards.map((card, index) => {
                            if (!isPlainObject(card)) throw new TypeError(`cards[${index}] harus berupa object`);
                            return widgetPrimitive(
                                card.title,
                                card.buttons ?? [],
                                optionalText(card.toast, `cards[${index}].toast`, MAX_TOAST_LENGTH) || cleanToast
                            );
                        })
                    }));
                }
            }
        }
        else if (buttons !== undefined && buttons !== null) {
            if (!Array.isArray(buttons)) throw new TypeError('buttons harus berupa array');
            if (buttons.length) {
                sections.push(single(widgetPrimitive(title, buttons, cleanToast)));
            }
        }
    }

    if (footer !== undefined && footer !== null) {
        if (!isPlainObject(footer)) throw new TypeError('footer harus berupa object');
        const { text = '', url = '', image } = footer;
        const primitives = [];
        if (url) {
            primitives.push({
                __typename: 'GenAIFooterActionPrimitive',
                cta_text: optionalText(text, 'footer.text', MAX_LABEL_LENGTH) || 'Open',
                cta_type: 'OPEN_URL',
                cta_url: validateRichUrl(url, 'footer.url')
            });
        }
        else if (text) {
            optionalText(text, 'footer.text', MAX_LABEL_LENGTH);
        }
        if (image !== undefined && image !== null) {
            primitives.push(inlineImagePrimitive(normalizeImage(image, 'footer.image'), { width: 100, height: 100, padding: -5 }));
        }
        if (primitives.length) sections.push({ view_model: { __typename: 'GenAIActionRowLayoutViewModel', primitives } });
    }

    if (!sections.length) {
        throw new TypeError('RichMenu kosong: isi header title/image, body buttons/cards, atau footer URL/image');
    }

    const data = Buffer.from(JSON.stringify({ sections }), 'utf8');
    if (data.byteLength > RICH_MENU_MAX_PAYLOAD_BYTES) {
        throw new RangeError(`RichMenu payload melebihi batas ${RICH_MENU_MAX_PAYLOAD_BYTES} byte`);
    }
    // No default isForwarded/META_AI origin, and caller contextInfo cannot
    // add provenance back (allowlist shared with rich-message-utils).
    const contextInfo = sanitizeRichContextInfo(content.contextInfo);
    const richResponseMessage = proto.AIRichResponseMessage.fromObject({
        unifiedResponse: { data },
        ...(contextInfo ? { contextInfo } : {})
    });
    return proto.Message.fromObject({
        ...(messageContextInfo ? { messageContextInfo } : {}),
        botForwardedMessage: { message: { richResponseMessage } }
    });
}

/** Membuat lalu merelay content RichMenu; hasil payload hanya dapat dirender oleh klien yang mendukung format ini. */
export async function sendRichMenu(sock, jid, content = {}, options = {}) {
    if (!sock || typeof sock.relayMessage !== 'function') {
        throw new TypeError('sendRichMenu: socket harus menyediakan relayMessage()');
    }
    if (typeof jid !== 'string' || !(JID_PATTERN.test(jid) || jid === 'status@broadcast')) {
        throw new TypeError('sendRichMenu: jid wajib berupa JID yang valid');
    }
    if (!isPlainObject(options)) throw new TypeError('sendRichMenu: options harus berupa object');
    if (options.messageId !== undefined &&
        (typeof options.messageId !== 'string' || !options.messageId || options.messageId.length > 128)) {
        throw new TypeError('messageId harus berupa string non-kosong (maks 128 karakter)');
    }
    const message = buildRichMenuMessage(content);
    const webMessage = generateWAMessageFromContent(jid, message, {
        userJid: options.userJid || sock.user?.id || sock.authState?.creds?.me?.id,
        quoted: options.quoted,
        messageId: options.messageId || generateMessageIDV2()
    });
    await sock.relayMessage(jid, webMessage.message, { messageId: webMessage.key.id }, webMessage);
    return { messageId: webMessage.key.id, message: webMessage.message };
}

export default { buildRichMenuMessage, sendRichMenu, RICH_MENU_MAX_PAYLOAD_BYTES };
