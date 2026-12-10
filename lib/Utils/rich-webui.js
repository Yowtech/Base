import { randomUUID } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { generateMessageIDV2 } from './generics.js';
import { generateWAMessageFromContent } from './messages.js';

export const WEBUI_PRIMITIVE_TYPENAME = 'GenAIaeacdsnwHtmlPrimitive';
// Secure defaults: no fabricated Meta AI provenance. The message does not
// claim to be forwarded from the Meta AI bot unless... it never does: an
// explicit META_AI origin / Meta AI bot JID is rejected, not honoured.
export const DEFAULT_BOT_JID = '';
export const DEFAULT_FORWARD_ORIGIN = proto.ContextInfo.ForwardOrigin.UNKNOWN;
export const WEBUI_MAX_PAYLOAD_BYTES = 64 * 1024;

const META_AI_BOT_JID = '867051314767696@bot';
const JID_PATTERN = /^[A-Za-z0-9._-]+@(s\.whatsapp\.net|lid|g\.us|newsletter|bot)$/;

export const generateWebuiMessageId = () => generateMessageIDV2();

const normalizeForwardOrigin = (value) => {
    if (value === undefined || value === null) {
        return proto.ContextInfo.ForwardOrigin.UNKNOWN;
    }
    if (value === 'META_AI' || value === proto.ContextInfo.ForwardOrigin.META_AI) {
        throw new TypeError('forwardOrigin META_AI tidak diizinkan: asal Meta AI tidak boleh dipalsukan');
    }
    if (typeof value === 'string' && value in proto.ContextInfo.ForwardOrigin) {
        return proto.ContextInfo.ForwardOrigin[value];
    }
    if (typeof value === 'number' && Object.values(proto.ContextInfo.ForwardOrigin).includes(value)) {
        return value;
    }
    throw new TypeError('forwardOrigin harus bernilai enum ContextInfo.ForwardOrigin yang dikenal');
};

const normalizeBotJid = (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !JID_PATTERN.test(value)) {
        throw new TypeError('botJid harus berupa JID yang valid');
    }
    if (value === META_AI_BOT_JID) {
        throw new TypeError('botJid Meta AI tidak diizinkan: asal Meta AI tidak boleh dipalsukan');
    }
    return value;
};

/** Membuat payload Rich WebUI tanpa mengirimkannya. Format ini internal WhatsApp. */
export function buildWebuiMessage({ html, title = 'WebUI', botJid, forwardOrigin, responseId } = {}) {
    if (typeof html !== 'string' || html.length === 0) {
        throw new TypeError('buildWebuiMessage: html wajib berupa string non-kosong');
    }
    const htmlBytes = Buffer.byteLength(html, 'utf8');
    if (htmlBytes > WEBUI_MAX_PAYLOAD_BYTES) {
        throw new RangeError(`HTML melebihi batas ${WEBUI_MAX_PAYLOAD_BYTES} byte`);
    }
    if (typeof title !== 'string' || title.length > 200) {
        throw new TypeError('title harus berupa string (maks 200 karakter)');
    }
    if (responseId !== undefined && responseId !== null &&
        (typeof responseId !== 'string' || !responseId || responseId.length > 128)) {
        throw new TypeError('responseId harus berupa string non-kosong (maks 128 karakter)');
    }
    const cleanBotJid = normalizeBotJid(botJid);
    const cleanForwardOrigin = normalizeForwardOrigin(forwardOrigin);

    const uuid = responseId || randomUUID();
    const unifiedResponse = {
        response_id: uuid,
        sections: [{
            view_model: {
                primitive: {
                    __typename: WEBUI_PRIMITIVE_TYPENAME,
                    payload: html,
                    trusted_sources: []
                },
                __typename: 'GenAISingleLayoutViewModel'
            }
        }]
    };
    const unifiedBytes = Buffer.from(JSON.stringify(unifiedResponse), 'utf8');
    if (unifiedBytes.byteLength > WEBUI_MAX_PAYLOAD_BYTES + 1024) {
        throw new RangeError(`payload WebUI melebihi batas ${WEBUI_MAX_PAYLOAD_BYTES} byte`);
    }
    const contextInfo = {};
    if (cleanForwardOrigin !== proto.ContextInfo.ForwardOrigin.UNKNOWN) {
        contextInfo.forwardOrigin = cleanForwardOrigin;
    }
    if (cleanBotJid) {
        contextInfo.forwardedAiBotMessageInfo = { botJid: cleanBotJid };
    }
    const richResponseMessage = proto.AIRichResponseMessage.fromObject({
        messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
        submessages: [{
            messageType: proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TEXT,
            messageText: title
        }],
        unifiedResponse: { data: unifiedBytes },
        ...(Object.keys(contextInfo).length ? { contextInfo } : {})
    });

    return proto.Message.fromObject({
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            botMetadata: { botResponseId: uuid }
        },
        botForwardedMessage: { message: { richResponseMessage } }
    });
}

/** Membuat lalu mengirim Rich WebUI melalui relay socket; HTML hanya boleh dari sumber tepercaya. */
export async function sendInlineWebUI(sock, jid, html, title = 'WebUI', options = {}) {
    if (!sock || typeof sock.relayMessage !== 'function') {
        throw new TypeError('sendInlineWebUI: socket harus menyediakan relayMessage()');
    }
    if (typeof jid !== 'string' || !(JID_PATTERN.test(jid) || jid === 'status@broadcast')) {
        throw new TypeError('sendInlineWebUI: jid wajib berupa JID yang valid');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('sendInlineWebUI: options harus berupa object');
    }
    const { messageId: customMessageId, userJid, quoted, botJid, forwardOrigin, responseId } = options;
    if (customMessageId !== undefined &&
        (typeof customMessageId !== 'string' || !customMessageId || customMessageId.length > 128)) {
        throw new TypeError('messageId harus berupa string non-kosong (maks 128 karakter)');
    }
    const message = buildWebuiMessage({ html, title, botJid, forwardOrigin, responseId });
    const webMessage = generateWAMessageFromContent(jid, message, {
        userJid: userJid || sock.user?.id || sock.authState?.creds?.me?.id,
        quoted,
        messageId: customMessageId || generateWebuiMessageId()
    });
    await sock.relayMessage(jid, webMessage.message, { messageId: webMessage.key.id }, webMessage);
    return { messageId: webMessage.key.id, message: webMessage.message };
}

export default {
    buildWebuiMessage,
    sendInlineWebUI,
    generateWebuiMessageId,
    WEBUI_PRIMITIVE_TYPENAME,
    DEFAULT_BOT_JID,
    DEFAULT_FORWARD_ORIGIN,
    WEBUI_MAX_PAYLOAD_BYTES
};
