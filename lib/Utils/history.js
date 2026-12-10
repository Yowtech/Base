import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { createInflate, inflate } from 'zlib';
import { proto } from '../../WAProto/index.js';
import { WAMessageStubType } from '../Types/index.js';
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser } from '../WABinary/index.js';
import { toNumber } from './generics.js';
import { normalizeMessageContent } from './messages.js';
import { downloadContentFromMessage } from './messages-media.js';
const inflatePromise = promisify(inflate);
export const HISTORY_LIMITS = Object.freeze({
    compressedBytes: 64 * 1024 * 1024,
    inflatedBytes: 128 * 1024 * 1024,
    conversations: 10000,
    messages: 100000,
    contacts: 50000,
    mappings: 50000,
    pastParticipantGroups: 10000,
    pastParticipants: 50000
});
const capped = (value, limit) => Array.isArray(value) ? value.slice(0, limit) : [];
const assertByteLimit = (size, limit, label) => {
    if (size > limit) throw new Error(`history ${label} exceeds ${limit} bytes`);
};
const extractPnFromMessages = (messages) => {
    for (const msgItem of messages) {
        const message = msgItem.message;
        // Only extract from outgoing messages (fromMe: true) in 1:1 chats
        // because userReceipt.userJid is the recipient's JID
        if (!message?.key?.fromMe || !message.userReceipt?.length) {
            continue;
        }
        const userJid = message.userReceipt[0]?.userJid;
        if (userJid && (isPnUser(userJid) || isHostedPnUser(userJid))) {
            return userJid;
        }
    }
    return undefined;
};
export const downloadHistory = async (msg, options) => {
    const stream = await downloadContentFromMessage(msg, 'md-msg-hist', { options });
    const inflater = createInflate();
    const chunks = [];
    let compressedBytes = 0;
    let inflatedBytes = 0;
    inflater.on('data', (chunk) => {
        inflatedBytes += chunk.length;
        if (inflatedBytes > HISTORY_LIMITS.inflatedBytes) {
            inflater.destroy(new Error(`history inflated payload exceeds ${HISTORY_LIMITS.inflatedBytes} bytes`));
            return;
        }
        chunks.push(chunk);
    });
    // Count ciphertext/plain compressed input as it flows; pipeline will
    // surface inflater errors, while the explicit checks bound memory.
    const countingStream = async function* () {
        for await (const chunk of stream) {
            compressedBytes += chunk.length;
            assertByteLimit(compressedBytes, HISTORY_LIMITS.compressedBytes, 'compressed payload');
            yield chunk;
        }
    };
    await pipeline(countingStream(), inflater);
    assertByteLimit(inflatedBytes, HISTORY_LIMITS.inflatedBytes, 'inflated payload');
    return proto.HistorySync.decode(Buffer.concat(chunks, inflatedBytes));
};
export const processHistoryMessage = (item, logger) => {
    const messages = [];
    const contacts = [];
    const chats = [];
    const lidPnMappings = [];
    logger?.trace({ progress: item.progress }, 'processing history of type ' + item.syncType?.toString());
    // Extract LID-PN mappings for all sync types
    const seenMappings = new Set();
    const addMapping = (lid, pn) => {
        if (!lid || !pn || lidPnMappings.length >= HISTORY_LIMITS.mappings) return;
        const key = `${lid}\u0000${pn}`;
        if (!seenMappings.has(key)) { seenMappings.add(key); lidPnMappings.push({ lid, pn }); }
    };
    for (const m of capped(item.phoneNumberToLidMappings, HISTORY_LIMITS.mappings)) {
        if (m.lidJid && m.pnJid) {
            addMapping(m.lidJid, m.pnJid);
        }
    }
    switch (item.syncType) {
        case proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP:
        case proto.HistorySync.HistorySyncType.RECENT:
        case proto.HistorySync.HistorySyncType.FULL:
        case proto.HistorySync.HistorySyncType.ON_DEMAND:
            for (const chat of capped(item.conversations, HISTORY_LIMITS.conversations)) {
                contacts.push({
                    id: chat.id,
                    name: chat.displayName || chat.name || chat.username || undefined,
                    username: chat.username || undefined,
                    lid: chat.lidJid || chat.accountLid || undefined,
                    phoneNumber: chat.pnJid || undefined
                });
                const chatId = chat.id;
                const isLid = isLidUser(chatId) || isHostedLidUser(chatId);
                const isPn = isPnUser(chatId) || isHostedPnUser(chatId);
                if (isLid && chat.pnJid) {
                    addMapping(chatId, chat.pnJid);
                }
                else if (isPn && chat.lidJid) {
                    addMapping(chat.lidJid, chatId);
                }
                else if (isLid && !chat.pnJid) {
                    // Fallback: extract PN from userReceipt in messages when pnJid is missing
                    const pnFromReceipt = extractPnFromMessages(chat.messages || []);
                    if (pnFromReceipt) {
                        addMapping(chatId, pnFromReceipt);
                    }
                }
                const remainingMessages = Math.max(0, HISTORY_LIMITS.messages - messages.length);
                const msgs = capped(chat.messages, remainingMessages);
                delete chat.messages;
                for (const item of msgs) {
                    const message = item.message;
                    messages.push(message);
                    if (!chat.messages?.length) {
                        // keep only the most recent message in the chat array
                        chat.messages = [{ message }];
                    }
                    if (!message.key.fromMe && !chat.lastMessageRecvTimestamp) {
                        chat.lastMessageRecvTimestamp = toNumber(message.messageTimestamp);
                    }
                    if ((message.messageStubType === WAMessageStubType.BIZ_PRIVACY_MODE_TO_BSP ||
                        message.messageStubType === WAMessageStubType.BIZ_PRIVACY_MODE_TO_FB) &&
                        message.messageStubParameters?.[0]) {
                        contacts.push({
                            id: message.key.participant || message.key.remoteJid,
                            verifiedName: message.messageStubParameters?.[0]
                        });
                    }
                }
                chats.push(chat);
            }
            break;
        case proto.HistorySync.HistorySyncType.PUSH_NAME:
            for (const c of capped(item.pushnames, HISTORY_LIMITS.contacts)) {
                contacts.push({ id: c.id, notify: c.pushname });
            }
            break;
    }
    return {
        chats: chats.slice(0, HISTORY_LIMITS.conversations),
        contacts: contacts.slice(0, HISTORY_LIMITS.contacts),
        messages,
        lidPnMappings,
        pastParticipants: capped(item.pastParticipants, HISTORY_LIMITS.pastParticipantGroups).map(entry => ({
            ...entry,
            pastParticipants: capped(entry?.pastParticipants, HISTORY_LIMITS.pastParticipants)
        })),
        syncType: item.syncType,
        progress: item.progress
    };
};
export const downloadAndProcessHistorySyncNotification = async (msg, options, logger) => {
    let historyMsg;
    if (msg.initialHistBootstrapInlinePayload) {
        const inlinePayload = msg.initialHistBootstrapInlinePayload;
        assertByteLimit(inlinePayload?.length || 0, HISTORY_LIMITS.compressedBytes, 'compressed payload');
        historyMsg = proto.HistorySync.decode(await inflatePromise(inlinePayload, { maxOutputLength: HISTORY_LIMITS.inflatedBytes }));
    }
    else {
        historyMsg = await downloadHistory(msg, options);
    }
    return processHistoryMessage(historyMsg, logger);
};
export const getHistoryMsg = (message) => {
    const normalizedContent = !!message ? normalizeMessageContent(message) : undefined;
    const anyHistoryMsg = normalizedContent?.protocolMessage?.historySyncNotification;
    return anyHistoryMsg;
};
//# sourceMappingURL=history.js.map