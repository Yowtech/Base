/**
 * Yowtech in-memory store (ESM).⁠つ
 */
import keyedDB from '@adiwajshing/keyed-db';
import { writeFileSync, readFileSync, existsSync, statSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync, chmodSync } from 'fs';
import { randomBytes } from 'crypto';
import { dirname, join } from 'path';
import { WAProto } from '../Types/index.js';
import { LabelAssociationType } from '../Types/LabelAssociation.js';
import { DEFAULT_CONNECTION_CONFIG } from '../Defaults/index.js';
import { md5, toNumber, updateMessageWithReceipt, updateMessageWithReaction } from '../Utils/index.js';
import { jidDecode, jidNormalizedUser } from '../WABinary/index.js';
import { makeOrderedDictionary } from './make-ordered-dictionary.js';
import { ObjectRepository } from './object-repository.js';
export const waChatKey = (pin) => ({
    key: (c) => (pin ? (c.pinned ? '1' : '0') : '') + (c.archived ? '0' : '1') + (c.conversationTimestamp ? c.conversationTimestamp.toString(16).padStart(8, '0') : '') + c.id,
    compare: (k1, k2) => k2.localeCompare(k1)
});
export const waMessageID = (m) => [m?.key?.remoteJid || '', m?.key?.id || '', m?.key?.fromMe ? '1' : '0', m?.key?.participant || '', m?.key?.participantAlt || ''].join('\u0000');
const messageIdentity = (key) => [key?.remoteJid || '', key?.id || '', key?.fromMe ? '1' : '0', key?.participant || '', key?.participantAlt || ''].join('\u0000');
export const waLabelAssociationKey = {
    key: (la) => (la.type === LabelAssociationType.Chat ? la.chatId + la.labelId : la.chatId + la.messageId + la.labelId),
    compare: (k1, k2) => k2.localeCompare(k1)
};
const makeMessagesDictionary = (maxSize) => makeOrderedDictionary(waMessageID, { maxSize });
export const makeInMemoryStore = (config = {}) => {
    const socket = config.socket;
    const chatKey = config.chatKey || waChatKey(true);
    const labelAssociationKey = config.labelAssociationKey || waLabelAssociationKey;
    const logger = config.logger || DEFAULT_CONNECTION_CONFIG.logger.child({ stream: 'in-mem-store' });
    const KeyedDB = keyedDB?.default ?? keyedDB; // Handle CJS ↔ ESM default export differences
    const limits = {
        maxChats: Math.max(1, Math.min(Number(config.maxChats) || 10000, 1000000)),
        maxContacts: Math.max(1, Math.min(Number(config.maxContacts) || 50000, 1000000)),
        maxMessageChats: Math.max(1, Math.min(Number(config.maxMessageChats) || 10000, 1000000)),
        maxMessagesPerChat: Math.max(1, Math.min(Number(config.maxMessagesPerChat) || 1000, 100000)),
        maxGroupMetadata: Math.max(1, Math.min(Number(config.maxGroupMetadata) || 10000, 1000000)),
        maxPresences: Math.max(1, Math.min(Number(config.maxPresences) || 10000, 1000000)),
        presenceTtlMs: Math.max(1000, Math.min(Number(config.presenceTtlMs) || 5 * 60 * 1000, 24 * 60 * 60 * 1000)),
        groupMetadataTtlMs: Math.max(1000, Math.min(Number(config.groupMetadataTtlMs) || 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000)),
        maxStoreFileBytes: Math.max(1024, Math.min(Number(config.maxStoreFileBytes) || 64 * 1024 * 1024, 1024 * 1024 * 1024))
    };
    const chats = new KeyedDB(chatKey, c => c.id);
    const messages = {};
    const contacts = {};
    const groupMetadata = {};
    const presences = {};
    const presenceUpdatedAt = new Map();
    const groupMetadataUpdatedAt = new Map();
    const boundEmitters = new WeakMap();
    const state = { connection: 'close' };
    const labels = new ObjectRepository({}, { maxSize: 1000 });
    const labelAssociations = new KeyedDB(labelAssociationKey, labelAssociationKey.key);
    const pruneObject = (obj, max, timestamps) => {
        const keys = Object.keys(obj);
        for (const key of keys.slice(0, Math.max(0, keys.length - max))) {
            delete obj[key];
            timestamps?.delete(key);
        }
    };
    const pruneChats = () => {
        const all = chats.all();
        for (const chat of all.slice(0, Math.max(0, all.length - limits.maxChats))) {
            try { chats.deleteById(chat.id, false); } catch {}
        }
    };
    const pruneExpired = () => {
        const now = Date.now();
        for (const [jid, ts] of presenceUpdatedAt) {
            if (now - ts > limits.presenceTtlMs) { delete presences[jid]; presenceUpdatedAt.delete(jid); }
        }
        for (const [jid, ts] of groupMetadataUpdatedAt) {
            if (now - ts > limits.groupMetadataTtlMs) { delete groupMetadata[jid]; groupMetadataUpdatedAt.delete(jid); }
        }
        pruneObject(contacts, limits.maxContacts);
        pruneObject(groupMetadata, limits.maxGroupMetadata, groupMetadataUpdatedAt);
        pruneObject(presences, limits.maxPresences, presenceUpdatedAt);
        pruneObject(messages, limits.maxMessageChats);
        pruneChats();
    };
    const assertMessageList = (jid) => {
        if (!jid || jid === '__proto__' || jid === 'constructor' || jid === 'prototype') return makeMessagesDictionary(limits.maxMessagesPerChat);
        if (!messages[jid]) {
            messages[jid] = makeMessagesDictionary(limits.maxMessagesPerChat);
            pruneObject(messages, limits.maxMessageChats);
            if (!messages[jid]) messages[jid] = makeMessagesDictionary(limits.maxMessagesPerChat);
        }
        return messages[jid];
    };
    const findMessage = (list, key) => {
        if (!list || !key) return undefined;
        if (typeof key === 'string') return list.array.find(m => m.key.id === key);
        return list.get(messageIdentity(key)) || list.array.find(m => m.key.id === key.id &&
            (key.fromMe === undefined || !!m.key.fromMe === !!key.fromMe) &&
            (!key.participant || m.key.participant === key.participant || m.key.participantAlt === key.participant));
    };
    const contactsUpsert = (newContacts) => {
        const oldContacts = new Set(Object.keys(contacts));
        for (const contact of newContacts) {
            if (!contact?.id || contact.id === '__proto__' || contact.id === 'constructor' || contact.id === 'prototype') continue;
            oldContacts.delete(contact.id);
            contacts[contact.id] = Object.assign(contacts[contact.id] || {}, contact);
        }
        pruneObject(contacts, limits.maxContacts);
        return oldContacts;
    };
    const labelsUpsert = (newLabels) => {
        for (const label of newLabels) {
            labels.upsertById(label.id, label);
        }
    };
    /**
     * binds to a BaileysEventEmitter.
     * It listens to all events and constructs a state that you can query accurate data from.
     * Eg. can use the store to fetch chats, contacts, messages etc.
     * @param ev typically the event emitter from the socket connection
     */
    const bind = (ev) => {
        if (!ev || typeof ev.on !== 'function') throw new TypeError('store.bind requires an event emitter');
        if (boundEmitters.has(ev)) return boundEmitters.get(ev);
        const handlers = [];
        const on = (event, handler) => {
            // deadEvent suppresses group-participants.update for SC/user
            // listeners only; the store is an internal consumer and must
            // keep receiving it so group metadata stays correct.
            if (event === 'group-participants.update') handler.__yowtechDeadEventInternal = true;
            handlers.push([event, handler]); ev.on(event, handler);
        };
        const unbind = () => {
            for (const [event, handler] of handlers) ev.off?.(event, handler);
            handlers.length = 0;
            boundEmitters.delete(ev);
        };
        boundEmitters.set(ev, unbind);
        on('connection.update', update => {
            Object.assign(state, update);
        });
        on('messaging-history.set', ({ chats: newChats, contacts: newContacts, messages: newMessages, isLatest, syncType }) => {
            if (syncType === WAProto.HistorySync.HistorySyncType.ON_DEMAND) {
                return; // FOR NOW,
                //TODO: HANDLE
            }
            if (isLatest) {
                chats.clear();
                for (const id in messages) {
                    delete messages[id];
                }
            }
            const chatsAdded = chats.insertIfAbsent(...newChats).length;
            logger.debug({ chatsAdded }, 'synced chats');
            const oldContacts = contactsUpsert(newContacts);
            if (isLatest) {
                for (const jid of oldContacts) {
                    delete contacts[jid];
                }
            }
            logger.debug({ deletedContacts: isLatest ? oldContacts.size : 0, newContacts }, 'synced contacts');
            for (const msg of newMessages) {
                const jid = msg.key.remoteJidAlt || msg.key.remoteJid;
                const list = assertMessageList(jid);
                list.upsert(msg, 'prepend');
            }
            pruneExpired();
            logger.debug({ messages: newMessages.length }, 'synced messages');
        });
        on('contacts.upsert', contacts => { contactsUpsert(contacts); });
        on('contacts.update', async (updates) => {
            var _a;
            for (const update of updates) {
                let contact;
                if (contacts[update.id]) {
                    contact = contacts[update.id];
                }
                else {
                    const contactHashes = await Promise.all(Object.keys(contacts).map(async (contactId) => {
                        const { user } = jidDecode(contactId);
                        return [contactId, (await md5(Buffer.from(user + 'WA_ADD_NOTIF', 'utf8'))).toString('base64').slice(0, 3)];
                    }));
                    contact = contacts[((_a = contactHashes.find(([, b]) => b === update.id)) === null || _a === void 0 ? void 0 : _a[0]) || '']; // find contact by attrs.hash, when user is not saved as a contact
                }
                if (contact) {
                    const { id: _ignoredId, imgUrl, ...fields } = update;
                    Object.assign(contact, fields);
                    if (imgUrl === 'changed') {
                        contact.imgUrl = socket ? await socket.profilePictureUrl(contact.id) : undefined;
                    }
                    else if (imgUrl === 'removed') {
                        delete contact.imgUrl;
                    }
                    else if (imgUrl !== undefined) {
                        contact.imgUrl = imgUrl;
                    }
                }
                else {
                    return logger.debug({ update }, 'got update for non-existant contact');
                }
                Object.assign(contacts[contact.id], contact);
            }
        });
        on('chats.upsert', newChats => { chats.upsert(...newChats); pruneChats(); });
        on('chats.update', updates => {
            for (let update of updates) {
                const result = chats.update(update.id, chat => {
                    if (update.unreadCount > 0) {
                        update = { ...update };
                        update.unreadCount = (chat.unreadCount || 0) + update.unreadCount;
                    }
                    Object.assign(chat, update);
                });
                if (!result) {
                    logger.debug({ update }, 'got update for non-existant chat');
                }
            }
        });
        on('labels.edit', (label) => {
            if (label.deleted) {
                return labels.deleteById(label.id);
            }
            // WhatsApp can store only up to 20 labels
            if (labels.count() < 20) {
                return labels.upsertById(label.id, label);
            }
            logger.error('Labels count exceed');
        });
        on('labels.association', ({ type, association }) => {
            switch (type) {
                case 'add':
                    labelAssociations.upsert(association);
                    break;
                case 'remove':
                    labelAssociations.delete(association);
                    break;
                default:
                    console.error(`unknown operation type [${type}]`);
            }
        });
        on('presence.update', ({ id, presences: update }) => {
            presences[id] = presences[id] || {};
            Object.assign(presences[id], update);
            presenceUpdatedAt.set(id, Date.now());
            pruneExpired();
        });
        on('chats.delete', deletions => {
            for (const item of deletions) {
                if (chats.get(item)) {
                    chats.deleteById(item);
                }
            }
        });
        on('messages.upsert', ({ messages: newMessages, type }) => {
            switch (type) {
                case 'append':
                case 'notify':
                    for (const msg of newMessages) {
                        const jid = jidNormalizedUser(msg.key.remoteJidAlt || msg.key.remoteJid);
                        const list = assertMessageList(jid);
                        list.upsert(msg, 'append');
                        if (type === 'notify' && !chats.get(jid)) {
                            ev.emit('chats.upsert', [
                                {
                                    id: jid,
                                    conversationTimestamp: toNumber(msg.messageTimestamp),
                                    unreadCount: 1
                                }
                            ]);
                        }
                    }
                    break;
            }
        });
        on('messages.update', updates => {
            var _a;
            for (const { update, key } of updates) {
                const list = messages[jidNormalizedUser(key.remoteJid)];
                if (!list) continue;
                if (update === null || update === void 0 ? void 0 : update.status) {
                    const listStatus = findMessage(list, key)?.status;
                    if (listStatus && (update === null || update === void 0 ? void 0 : update.status) <= listStatus) {
                        logger.debug({ update, storedStatus: listStatus }, 'status stored newer then update');
                        delete update.status;
                        logger.debug({ update }, 'new update object');
                    }
                }
                const existingMessage = findMessage(list, key);
                const result = existingMessage ? list.updateAssign(waMessageID(existingMessage), update) : false;
                if (!result) {
                    logger.debug({ update }, 'got update for non-existent message');
                }
            }
        });
        on('messages.delete', item => {
            if (!item) return;
            if ('all' in item && item.all) {
                const jids = item.jids?.length ? item.jids : [item.jid].filter(Boolean);
                for (const jid of jids) messages[jid]?.clear();
            }
            else if (Array.isArray(item.keys)) {
                const byChat = new Map();
                for (const key of item.keys) {
                    const jid = jidNormalizedUser(key.remoteJidAlt || key.remoteJid);
                    if (!jid || !key.id) continue;
                    if (!byChat.has(jid)) byChat.set(jid, []);
                    byChat.get(jid).push(key);
                }
                for (const [jid, keys] of byChat) {
                    const list = messages[jid];
                    if (!list) continue;
                    list.filter(m => !keys.some(key => m.key.id === key.id &&
                        (key.fromMe === undefined || !!m.key.fromMe === !!key.fromMe) &&
                        (!key.participant || m.key.participant === key.participant || m.key.participantAlt === key.participant)));
                }
            }
        });
        on('groups.update', updates => {
            for (const update of updates) {
                const id = update.id;
                if (groupMetadata[id]) {
                    Object.assign(groupMetadata[id], update);
                    groupMetadataUpdatedAt.set(id, Date.now());
                }
                else {
                    logger.debug({ update }, 'got update for non-existant group metadata');
                }
            }
        });
        on('group-participants.update', ({ id, participants, action }) => {
            const metadata = groupMetadata[id];
            if (metadata) {
                switch (action) {
                    case 'add':
                        for (const participant of participants) {
                            const existing = metadata.participants.find(p => (participant.id && p.id === participant.id) || (participant.phoneNumber && p.phoneNumber === participant.phoneNumber));
                            if (existing) Object.assign(existing, { id: participant.id || existing.id, phoneNumber: participant.phoneNumber || existing.phoneNumber, admin: participant.admin });
                            else metadata.participants.push({ id: participant.id, phoneNumber: participant.phoneNumber, admin: participant.admin });
                        }
                        metadata.participants = metadata.participants.slice(0, 10000);
                        break;
                    case 'demote':
                    case 'promote':
                        for (const participant of metadata.participants) {
                            for (const participantData of participants) {
                                if (participantData.id === participant.id || participantData.phoneNumber === participant.phoneNumber) {
                                    participant.admin = action === 'promote' && 'admin';
                                }
                            }
                        }
                        break;
                    case 'remove':
                        const removeSet = new Set();
                        for (const p of participants) {
                            if (p.id)
                                removeSet.add(p.id);
                            if (p.phoneNumber)
                                removeSet.add(p.phoneNumber);
                        }
                        metadata.participants = metadata.participants.reduce((acc, p) => {
                            if (!removeSet.has(p.id) && !removeSet.has(p.phoneNumber))
                                acc.push(p);
                            return acc;
                        }, []);
                        break;
                }
            }
        });
        on('message-receipt.update', updates => {
            for (const { key, receipt } of updates) {
                const obj = messages[key.remoteJidAlt || key.remoteJid];
                const msg = findMessage(obj, key);
                if (msg) {
                    updateMessageWithReceipt(msg, receipt);
                }
            }
        });
        on('messages.reaction', (reactions) => {
            for (const { key, reaction } of reactions) {
                const obj = messages[key.remoteJidAlt || key.remoteJid];
                const msg = findMessage(obj, key);
                if (msg) {
                    updateMessageWithReaction(msg, reaction);
                }
            }
        });
        return unbind;
    };
    const toJSON = () => ({
        chats,
        contacts,
        messages,
        labels,
        labelAssociations
    });
    const fromJSON = (json) => {
        if (!json || typeof json !== 'object' || Array.isArray(json)) throw new TypeError('invalid store JSON');
        const chatsJson = Array.isArray(json.chats) ? json.chats.slice(-limits.maxChats) : [];
        const labelAssociationsJson = Array.isArray(json.labelAssociations) ? json.labelAssociations.slice(-10000) : [];
        chats.upsert(...chatsJson.filter(chat => chat && typeof chat === 'object' && chat.id));
        labelAssociations.upsert(...labelAssociationsJson.filter(item => item && typeof item === 'object'));
        contactsUpsert(Object.values(json.contacts && typeof json.contacts === 'object' ? json.contacts : {}).slice(-limits.maxContacts).filter(contact => contact?.id));
        labelsUpsert(Object.values(json.labels && typeof json.labels === 'object' ? json.labels : {}).slice(-1000).filter(label => label?.id));
        const messageEntries = Object.entries(json.messages && typeof json.messages === 'object' ? json.messages : {}).slice(-limits.maxMessageChats);
        for (const [jid, msgs] of messageEntries) {
            if (!Array.isArray(msgs)) continue;
            const list = assertMessageList(jid);
            for (const msg of msgs.slice(-limits.maxMessagesPerChat)) {
                if (msg?.key?.id) list.upsert(WAProto.WebMessageInfo.fromObject(msg), 'append');
            }
        }
        pruneExpired();
    };
    const store = {
        chats,
        contacts,
        messages,
        groupMetadata,
        state,
        presences,
        labels,
        labelAssociations,
        bind,
        unbind: (ev) => ev ? boundEmitters.get(ev)?.() : undefined,
        /** loads messages from the store, if not found -- uses the legacy connection */
        loadMessages: async (jid, count, cursor) => {
            const list = assertMessageList(jid);
            const mode = !cursor || 'before' in cursor ? 'before' : 'after';
            const cursorKey = !!cursor ? ('before' in cursor ? cursor.before : cursor.after) : undefined;
            const safeCount = Math.max(0, Math.min(Number(count) || 0, limits.maxMessagesPerChat));
            const cursorValue = cursorKey ? findMessage(list, cursorKey) : undefined;
            let messages;
            if (list && mode === 'before' && (!cursorKey || cursorValue)) {
                if (cursorValue) {
                    const msgIdx = list.array.indexOf(cursorValue);
                    messages = list.array.slice(0, msgIdx);
                }
                else {
                    messages = list.array;
                }
                const diff = safeCount - messages.length;
                if (diff < 0) {
                    messages = messages.slice(-safeCount);
                }
            }
            else {
                messages = [];
            }
            return messages;
        },
        /**
         * Get all available labels for profile
         *
         * Keep in mind that the list is formed from predefined tags and tags
         * that were "caught" during their editing.
         */
        getLabels: () => {
            return labels;
        },
        /**
         * Get labels for chat
         *
         * @returns Label IDs
         **/
        getChatLabels: (chatId) => {
            return labelAssociations.filter((la) => la.chatId === chatId).all();
        },
        /**
         * Get labels for message
         *
         * @returns Label IDs
         **/
        getMessageLabels: (messageId) => {
            const associations = labelAssociations
                .filter((la) => la.messageId === messageId)
                .all();
            return associations.map(({ labelId }) => labelId);
        },
        loadMessage: async (jid, id, key) => findMessage(messages[jid], key || id),
        mostRecentMessage: async (jid) => {
            var _a;
            const message = (_a = messages[jid]) === null || _a === void 0 ? void 0 : _a.array.slice(-1)[0];
            return message;
        },
        fetchImageUrl: async (jid, sock) => {
            const contact = contacts[jid];
            if (!contact) {
                return sock === null || sock === void 0 ? void 0 : sock.profilePictureUrl(jid);
            }
            if (typeof contact.imgUrl === 'undefined') {
                contact.imgUrl = await (sock === null || sock === void 0 ? void 0 : sock.profilePictureUrl(jid));
            }
            return contact.imgUrl;
        },
        fetchGroupMetadata: async (jid, sock) => {
            pruneExpired();
            if (!groupMetadata[jid]) {
                const metadata = await sock?.groupMetadata(jid);
                if (metadata) {
                    groupMetadata[jid] = metadata;
                    groupMetadataUpdatedAt.set(jid, Date.now());
                    pruneExpired();
                }
            }
            return groupMetadata[jid];
        },
        fetchMessageReceipts: async (key) => {
            const list = messages[key.remoteJid];
            const msg = findMessage(list, key);
            return msg === null || msg === void 0 ? void 0 : msg.userReceipt;
        },
        toJSON,
        fromJSON,
        writeToFile: (path) => {
            const data = JSON.stringify(toJSON());
            if (Buffer.byteLength(data) > limits.maxStoreFileBytes) throw new Error('store JSON exceeds configured size limit');
            const tempPath = join(dirname(path), `.${randomBytes(12).toString('hex')}.tmp`);
            let fd;
            try {
                fd = openSync(tempPath, 'wx', 0o600);
                writeFileSync(fd, data, { encoding: 'utf-8' });
                fsyncSync(fd);
                closeSync(fd);
                fd = undefined;
                renameSync(tempPath, path);
                try { chmodSync(path, 0o600); } catch {}
            }
            catch (error) {
                if (fd !== undefined) try { closeSync(fd); } catch {}
                try { unlinkSync(tempPath); } catch {}
                throw error;
            }
        },
        readFromFile: (path) => {
            if (existsSync(path)) {
                const { size } = statSync(path);
                if (size > limits.maxStoreFileBytes) throw new Error('store file exceeds configured size limit');
                logger.debug({ path }, 'reading from file');
                const json = JSON.parse(readFileSync(path, { encoding: 'utf-8' }));
                fromJSON(json);
            }
        }
    };
    Object.defineProperty(store.contacts, 'getAll', {
        enumerable: false,
        value: async (limit) => {
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
                throw new Error(`invalid query limit: ${limit}`);
            }
            return Object.values(store.contacts).slice(0, limit);
        }
    });
    return store;
};
//# sourceMappingURL=make-in-memory-store.js.map
