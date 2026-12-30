import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import { randomBytes } from 'crypto';
import Long from 'long';
import { proto } from '../../WAProto/index.js';
import { DEFAULT_CACHE_TTLS, KEY_BUNDLE_TYPE, MIN_PREKEY_COUNT, PLACEHOLDER_MAX_AGE_SECONDS, STATUS_EXPIRY_SECONDS } from '../Defaults/index.js';
import { ReachoutTimelockEnforcementType, WAMessageStatus, WAMessageStubType } from '../Types/index.js';
import { ACCOUNT_RESTRICTED_TEXT, aesDecryptCTR, aesEncryptGCM, cleanMessage, Curve, decodeMediaRetryNode, decodeMessageNode, decryptMessageNode, delay, derivePairingCodeKey, encodeBigEndian, encodeSignedDeviceIdentity, extractAddressingContext, extractE2ESessionFromRetryReceipt, getCallStatusFromNode, getHistoryMsg, getNextPreKeys, getStatusFromReceiptType, handleIdentityChange, hkdf, MISSING_KEYS_ERROR_TEXT, NACK_REASONS, NO_MESSAGE_FOUND_ERROR_TEXT, SERVER_ERROR_CODES, toNumber, unixTimestampSeconds, xmppPreKey, xmppSignedPreKey } from '../Utils/index.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { makeOfflineNodeProcessor } from '../Utils/offline-node-processor.js';
import { buildAckStanza } from '../Utils/stanza-ack.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, readTcTokenIndex, resolveIssuanceJid, resolveTcTokenJid, storeTcTokensFromIqResult, TC_TOKEN_INDEX_KEY } from '../Utils/tc-token-utils.js';
import { binaryNodeToString, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildBuffer, getBinaryNodeChildren, getBinaryNodeChildString, getBinaryNodeChildUInt, isHostedLidUser, isHostedPnUser, isJidBroadcast, isJidGroup, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, jidDecode, jidNormalizedUser, S_WHATSAPP_NET } from '../WABinary/index.js';
import { parseMexGroupEvent } from '../Utils/mex-group-events.js';
import { deviceCacheKey, matchesDeviceRoster } from './device-cache.js';
import { extractGroupMetadata } from './groups.js';
import { makeMessagesSocket } from './messages-send.js';
import { attachStatusAckHandler, createSentAckDedupe } from './status-ack.js';
import { createGroupStatusHandler, isGroupStatusStanza } from './group-status.js';
import { normalizeToPipelineError } from '../Utils/message-error.js';
import { createPhashAckHandler } from '../Utils/send-reliability.js';
import { answerBeforeClose } from '../Utils/inflight.js';
const ENFORCEMENT_TYPE_VALUES = new Set(Object.values(ReachoutTimelockEnforcementType));
function isValidEnforcementType(value) {
    return typeof value === 'string' && ENFORCEMENT_TYPE_VALUES.has(value);
}
const MAX_RETRY_IDS = 100;
const MAX_PLACEHOLDER_REQUESTS = 1000;
const MAX_MEX_JSON_BYTES = 1024 * 1024;
const placeholderCacheKey = (key) => [key?.remoteJid || '', key?.id || '', key?.fromMe ? '1' : '0', key?.participant || ''].join('\u0000');
const validMessageId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id);
const validJid = (jid) => typeof jid === 'string' && jid.length <= 128 && /^[^@\s]+@[^@\s]+$/.test(jid);
/**
 * Namespace-aware account comparison: same user digits in the PN and LID
 * namespaces are different accounts. deviceCacheKey canonicalises the
 * server (hosted/c.us -> PN, hosted.lid -> LID), so equality of cache
 * keys is equality of accounts, ignoring device/agent parts.
 */
export const areJidsSameAccount = (jid1, jid2) => {
    const a = jid1 ? jidDecode(jid1) : undefined;
    const b = jid2 ? jidDecode(jid2) : undefined;
    return !!a?.user && !!b?.user && deviceCacheKey(a) === deviceCacheKey(b);
};
/**
 * Whether `jid` is a current member of a group participant roster.
 * Entries may carry the account as id (addressing-mode JID) plus the
 * alternate lid/phoneNumber; every field is compared namespace-aware.
 */
export const isGroupMember = (participants, jid) => Array.isArray(participants) &&
    participants.some(p => !!p && [p.id, p.lid, p.phoneNumber].some(candidate => areJidsSameAccount(candidate, jid)));
export const makeMessagesRecvSocket = (config) => {
    const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation } = config;
    const sock = makeMessagesSocket(config);

    // ── Yowtech Framework (dari messages-send) ───────────────────────────
    const { framework: _framework, relayMessageWithPipeline } = sock;
    const { callStanzaLogger, userDevicesCache, devicesMutex, ev, authState, ws, messageMutex, notificationMutex, receiptMutex, signalRepository, query, upsertMessage, resyncAppState, onUnexpectedError, assertSessions, sendNode, relayMessage, sendReceipt, uploadPreKeys, sendPeerDataOperationMessage, messageRetryManager, registerSocketEndHandler, issuePrivacyTokens, fetchAccountReachoutTimelock, placeholderResendCache, groupMetadata, trackInFlight } = sock;
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    // Register stanza handling as in-flight so end() drains it before
    // ev.destroy() instead of dropping a mid-decrypt message (#3591).
    const trackStanzaWork = typeof trackInFlight === 'function'
        ? trackInFlight
        : (work) => (typeof work === 'function' ? work() : work);
    // Bound a receipt/ack answer by socket close + a short timeout so a
    // dead transport cannot block emitting the decrypted message
    // (#3558/#3576(a)). Never rejects; resolves the outcome.
    const answerStanza = (send, label) => answerBeforeClose(send, {
        isOpen: () => ws.isOpen,
        closeSignal: ws,
        timeoutMs: config.answerBeforeCloseTimeoutMs,
        logger,
        label
    });
    // Calling-plugin hook (baileys-voip host contract): one handler sees every
    // <call> stanza synchronously on arrival, before parsing; it may take
    // over the ack by resolving { ack: 'handled' }. Anything else (including
    // a throw) falls back to the generic ack below.
    let callStanzaHandler;
    const callHandlerAcks = new WeakMap();
    const setCallStanzaHandler = (handler) => {
        callStanzaHandler = typeof handler === 'function' ? handler : undefined;
    };
    const runCallStanzaHandler = (node) => {
        const handler = callStanzaHandler;
        if (!handler)
            return undefined;
        try {
            return Promise.resolve(handler(node)).then(
                decision => !!decision && typeof decision === 'object' && decision.ack === 'handled',
                err => { logger.error({ err }, 'call stanza handler failed'); return false; }
            );
        }
        catch (err) {
            logger.error({ err }, 'call stanza handler failed');
            return Promise.resolve(false);
        }
    };
    /** this mutex ensures that each retryRequest will wait for the previous one to finish */
    const retryMutex = makeMutex();
    const retryBudgetLocks = makeKeyedMutex();

    // ── Framework Receive Hooks ───────────────────────────────────────────────
    if (_framework) {
        // Hook: setiap pesan masuk dicatat ke metrics
        _framework.hooks.on('message.receive', async (ctx) => {
            _framework.metrics?.inc('recv.hook.fired');
        });
    }

    /** Wrapper decode dengan pipeline support */
    const decodeNodeWithPipeline = async (decodeFn, node) => {
        if (!_framework) return decodeFn();
        const ctx = _framework.createContext({
            jid: node?.attrs?.from ?? node?.attrs?.participant ?? 'unknown',
            metadata: { nodeTag: node?.tag, nodeId: node?.attrs?.id },
        });
        return _framework.runDecodePipeline(decodeFn, ctx);
    };
    const msgRetryCache = config.msgRetryCounterCache ||
        new NodeCache({
            stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY, // 1 hour
            useClones: false
        });
    const callOfferCache = config.callOfferCache ||
        new NodeCache({
            stdTTL: DEFAULT_CACHE_TTLS.CALL_OFFER, // 5 mins
            useClones: false
        });
    // Debounce identity-change session refreshes per JID to avoid bursts
    const identityAssertDebounce = new NodeCache({ stdTTL: 5, useClones: false });
    let sendActiveReceipts = false;
    const fetchMessageHistory = async (count, oldestMsgKey, oldestMsgTimestamp) => {
        if (!authState.creds.me?.id) {
            throw new Boom('Not authenticated');
        }
        const pdoMessage = {
            historySyncOnDemandRequest: {
                chatJid: oldestMsgKey.remoteJid,
                oldestMsgFromMe: oldestMsgKey.fromMe,
                oldestMsgId: oldestMsgKey.id,
                oldestMsgTimestampMs: oldestMsgTimestamp,
                onDemandMsgCount: count
            },
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
        };
        return sendPeerDataOperationMessage(pdoMessage);
    };
    const placeholderInFlight = new Map();
    const requestPlaceholderResend = async (messageKey, msgData) => {
        if (!authState.creds.me?.id) throw new Boom('Not authenticated');
        if (!validJid(messageKey?.remoteJid) || !validMessageId(messageKey?.id) ||
            (messageKey.participant && !validJid(messageKey.participant))) {
            throw new Boom('Invalid placeholder message key', { statusCode: 400 });
        }
        const cacheKey = placeholderCacheKey(messageKey);
        if (placeholderInFlight.has(cacheKey)) return placeholderInFlight.get(cacheKey);
        if (placeholderInFlight.size >= MAX_PLACEHOLDER_REQUESTS) {
            logger.warn({ messageKey }, 'placeholder resend limit reached');
            return undefined;
        }
        const task = (async () => {
            if (await placeholderResendCache.get(cacheKey)) {
                logger.debug({ messageKey }, 'already requested resend');
                return undefined;
            }
            const cached = msgData || { key: messageKey };
            await placeholderResendCache.set(cacheKey, cached);
            await placeholderResendCache.set(placeholderCacheKey({ ...messageKey, participant: undefined }), cached);
            await delay(2000);
            if (!(await placeholderResendCache.get(cacheKey))) {
                logger.debug({ messageKey }, 'message received while resend requested');
                return 'RESOLVED';
            }
            const pdoMessage = {
                placeholderMessageResendRequest: [{ messageKey }],
                peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
            };
            const timeout = setTimeout(async () => {
                if (await placeholderResendCache.get(cacheKey)) {
                    logger.debug({ messageKey }, 'PDO message without response after 8 seconds. Phone possibly offline');
                    await placeholderResendCache.del(cacheKey);
                    await placeholderResendCache.del(placeholderCacheKey({ ...messageKey, participant: undefined }));
                }
            }, 8000);
            timeout.unref?.();
            return sendPeerDataOperationMessage(pdoMessage);
        })();
        placeholderInFlight.set(cacheKey, task);
        try { return await task; }
        finally { placeholderInFlight.delete(cacheKey); }
    };
    const handleMexNotification = async (node) => {
        const updateNode = getBinaryNodeChild(node, 'update');
        if (updateNode) {
            const opName = updateNode.attrs?.op_name;
            if (!opName) {
                logger.warn({ node: binaryNodeToString(node) }, 'mex notification missing op_name, fallback to legacy');
                await handleLegacyMexNewsletterNotification(node);
                return;
            }
            let mexResponse;
            try {
                if (!updateNode.content || updateNode.content.length > MAX_MEX_JSON_BYTES) throw new Error('MEX notification too large');
                mexResponse = JSON.parse(updateNode.content.toString());
                if (!mexResponse || typeof mexResponse !== 'object' || Array.isArray(mexResponse)) throw new Error('invalid MEX notification');
            }
            catch (error) {
                logger.error({ err: error, opName }, 'failed to parse mex notification JSON');
                return;
            }
            if (mexResponse.errors?.length) {
                logger.warn({ errors: mexResponse.errors, opName }, 'mex notification has GQL errors');
                return;
            }
            const data = mexResponse.data;
            if (!data) {
                logger.warn({ opName }, 'mex notification has null data');
                return;
            }
            logger.debug({ opName }, 'processing mex notification');
            switch (opName) {
                case 'NotificationUserReachoutTimelockUpdate':
                    handleReachoutTimelockNotification(data);
                    break;
                case 'MessageCappingInfoNotification':
                    handleMessageCappingNotification(data);
                    break;
                case 'NotificationGroupLimitSharingPropertyUpdate':
                case 'NotificationCommunityOwnerUpdate':
                    handleGroupMexNotification(opName, data, node);
                    break;
                // newsletter ops still use the legacy <mex> child structure
                case 'NotificationNewsletterUpdate':
                case 'NotificationLinkedProfilesUpdates':
                case 'NotificationNewsletterAdminPromote':
                case 'NotificationNewsletterAdminDemote':
                case 'NotificationNewsletterUserSettingChange':
                case 'NotificationNewsletterJoin':
                case 'NotificationNewsletterLeave':
                case 'NotificationNewsletterStateChange':
                case 'NotificationNewsletterAdminMetadataUpdate':
                case 'NotificationNewsletterOwnerUpdate':
                case 'NotificationNewsletterAdminInviteRevoke':
                case 'NotificationNewsletterWamoSubStatusChange':
                case 'NotificationNewsletterBlockUser':
                case 'NotificationNewsletterPaidPartnership':
                case 'NotificationNewsletterMilestone':
                case 'NewsletterResponseStateUpdate':
                    await handleLegacyMexNewsletterNotification(node);
                    break;
                default:
                    logger.debug({ opName }, 'unhandled mex notification');
                    break;
            }
            return;
        }
        await handleLegacyMexNewsletterNotification(node);
    };
    const handleReachoutTimelockNotification = (data) => {
        const payload = data.xwa2_notify_account_reachout_timelock;
        if (!payload) {
            logger.warn('reachout timelock notification missing payload');
            return;
        }
        if (!payload.is_active) {
            logger.info('reachout timelock restriction lifted');
            ev.emit('connection.update', {
                reachoutTimeLock: {
                    isActive: false,
                    enforcementType: ReachoutTimelockEnforcementType.DEFAULT
                }
            });
            return;
        }
        // WA Web defaults to now+60s when the server omits the expiry
        const timeEnforcementEnds = payload.time_enforcement_ends
            ? new Date(parseInt(payload.time_enforcement_ends, 10) * 1000)
            : new Date(Date.now() + 60000);
        const enforcementType = isValidEnforcementType(payload.enforcement_type)
            ? payload.enforcement_type
            : ReachoutTimelockEnforcementType.DEFAULT;
        logger.info({ enforcementType, timeEnforcementEnds }, 'reachout timelock restriction set');
        ev.emit('connection.update', {
            reachoutTimeLock: {
                isActive: true,
                timeEnforcementEnds,
                enforcementType
            }
        });
    };
    const handleMessageCappingNotification = (data) => {
        const payload = data.xwa2_notify_new_chat_messages_capping_info_update;
        if (!payload) {
            logger.warn('message capping notification missing payload');
            return;
        }
        logger.info({ payload }, 'received message capping update');
        ev.emit('message-capping.update', payload);
    };
    const handleGroupMexNotification = (operation, data, node) => {
        const parsed = parseMexGroupEvent(operation, data, node?.attrs?.from);
        if (!parsed) {
            logger.warn({ operation }, 'invalid mex group notification payload');
            return;
        }
        ev.emit(parsed.event, parsed.update);
    };
    const handleLegacyMexNewsletterNotification = async (node) => {
        const mexNode = getBinaryNodeChild(node, 'mex');
        const updateNode = mexNode?.content ? null : getBinaryNodeChild(node, 'update') || getAllBinaryNodeChildren(node)[0];
        const payloadNode = mexNode?.content ? mexNode : updateNode;
        if (!payloadNode?.content) {
            logger.warn({ node: binaryNodeToString(node) }, 'invalid mex newsletter notification');
            return;
        }
        let data;
        try {
            const payloadContent = payloadNode.content;
            if (Array.isArray(payloadContent)) {
                logger.warn({ payloadNode }, 'invalid mex newsletter notification payload format');
                return;
            }
            const contentBuf = typeof payloadContent === 'string' ? Buffer.from(payloadContent, 'binary') : Buffer.from(payloadContent);
            if (contentBuf.length > MAX_MEX_JSON_BYTES) throw new Error('MEX notification too large');
            data = JSON.parse(contentBuf.toString());
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid MEX notification');
        }
        catch (error) {
            logger.error({ err: error, node: binaryNodeToString(node) }, 'failed to parse mex newsletter notification');
            return;
        }
        const operation = data?.operation ?? payloadNode?.attrs?.op_name;
        let updates = data?.updates;
        if (!updates) {
            const linkedProfiles = data?.data?.xwa2_notify_linked_profiles;
            if (linkedProfiles) {
                updates = [linkedProfiles];
            }
        }
        if (!updates || !operation) {
            logger.warn({ data }, 'invalid mex newsletter notification content');
            return;
        }
        logger.info({ operation, updates }, 'got mex newsletter notification');
        switch (operation) {
            case 'NotificationNewsletterUpdate':
                for (const update of updates) {
                    if (update.jid && update.settings && Object.keys(update.settings).length > 0) {
                        ev.emit('newsletter-settings.update', {
                            id: update.jid,
                            update: update.settings
                        });
                    }
                }
                break;
            case 'NotificationNewsletterAdminPromote':
                for (const update of updates) {
                    if (update.jid && update.user) {
                        ev.emit('newsletter-participants.update', {
                            id: update.jid,
                            author: node.attrs.from,
                            user: update.user,
                            new_role: 'ADMIN',
                            action: 'promote'
                        });
                    }
                }
                break;
            case 'NotificationLinkedProfilesUpdates':
                for (const update of updates) {
                    const lid = update?.jid;
                    const addedProfiles = Array.isArray(update?.added_profiles) ? update.added_profiles : [];
                    const mappings = [];
                    for (const profile of addedProfiles) {
                        const pn = typeof profile === 'string' ? profile : (profile?.pn ?? profile?.jid ?? null);
                        if (lid && pn) {
                            mappings.push({ lid, pn });
                        }
                    }
                    // Store first, emit after (#3578): emitting first
                    // announced a mapping that was not persisted yet
                    // (and, inside a transaction, might roll back).
                    await signalRepository.lidMapping.storeLIDPNMappings(mappings);
                    const emitMappings = () => {
                        for (const mapping of mappings) {
                            ev.emit('lid-mapping.update', mapping);
                        }
                    };
                    if (typeof authState.keys.onTransactionCommit === 'function') {
                        authState.keys.onTransactionCommit(emitMappings);
                    }
                    else {
                        emitMappings();
                    }
                }
                break;
            default:
                logger.info({ operation, data }, 'unhandled mex newsletter notification');
                break;
        }
    };
    // Handles newsletter notifications
    const handleNewsletterNotification = async (node) => {
        const from = node.attrs.from;
        const children = getAllBinaryNodeChildren(node);
        const author = node.attrs.participant;
        for (const child of children) {
            logger.debug({ from, child }, 'got newsletter notification');
            switch (child.tag) {
                case 'reaction': {
                    const reactionUpdate = {
                        id: from,
                        server_id: child.attrs.message_id,
                        reaction: {
                            code: getBinaryNodeChildString(child, 'reaction'),
                            count: 1
                        }
                    };
                    ev.emit('newsletter.reaction', reactionUpdate);
                    break;
                }
                case 'view': {
                    const viewUpdate = {
                        id: from,
                        server_id: child.attrs.message_id,
                        count: parseInt(child.content?.toString() || '0', 10)
                    };
                    ev.emit('newsletter.view', viewUpdate);
                    break;
                }
                case 'participant': {
                    const participantUpdate = {
                        id: from,
                        author,
                        user: child.attrs.jid,
                        action: child.attrs.action,
                        new_role: child.attrs.role
                    };
                    ev.emit('newsletter-participants.update', participantUpdate);
                    break;
                }
                case 'update': {
                    const settingsNode = getBinaryNodeChild(child, 'settings');
                    if (settingsNode) {
                        const update = {};
                        const nameNode = getBinaryNodeChild(settingsNode, 'name');
                        if (nameNode?.content)
                            update.name = nameNode.content.toString();
                        const descriptionNode = getBinaryNodeChild(settingsNode, 'description');
                        if (descriptionNode?.content)
                            update.description = descriptionNode.content.toString();
                        ev.emit('newsletter-settings.update', {
                            id: from,
                            update
                        });
                    }
                    break;
                }
                case 'message': {
                    const plaintextNode = getBinaryNodeChild(child, 'plaintext');
                    if (plaintextNode?.content) {
                        try {
                            const contentBuf = typeof plaintextNode.content === 'string'
                                ? Buffer.from(plaintextNode.content, 'binary')
                                : Buffer.from(plaintextNode.content);
                            const messageProto = proto.Message.decode(contentBuf).toJSON();
                            const fullMessage = proto.WebMessageInfo.fromObject({
                                key: {
                                    remoteJid: from,
                                    id: child.attrs.message_id || child.attrs.server_id,
                                    fromMe: false // TODO: is this really true though
                                },
                                message: messageProto,
                                messageTimestamp: +child.attrs.t
                            }).toJSON();
                            await upsertMessage(fullMessage, 'append');
                            logger.debug('Processed plaintext newsletter message');
                        }
                        catch (error) {
                            logger.error({ error }, 'Failed to decode plaintext newsletter message');
                        }
                    }
                    break;
                }
                default:
                    logger.warn({ node, child }, 'Unknown newsletter notification child');
                    break;
            }
        }
    };
    // Suppress duplicate acks for the same stanza (multiple handlers
    // can ack one node); a failed send releases the claim for retry.
    const sentAckDedupe = createSentAckDedupe(new NodeCache({
        stdTTL: 60,
        useClones: false,
        maxKeys: 5000
    }));
    const sendMessageAck = async (node, errorCode) => {
        const claim = sentAckDedupe.claim(node, errorCode);
        if (claim.duplicate) {
            logger.debug({ tag: node.tag, id: node.attrs.id }, 'skipping duplicate ack');
            return 'duplicate';
        }
        let stanza;
        try {
            stanza = buildAckStanza(node, errorCode, authState.creds.me.id);
        }
        catch (error) {
            claim.release();
            logger.error({ error, tag: node.tag, id: node.attrs.id }, 'failed to build ack stanza');
            return 'failed';
        }
        logger.debug({ recv: { tag: node.tag, attrs: node.attrs }, sent: stanza.attrs }, 'sent ack');
        // Answer before close (#3558): bounded by the close signal and
        // a short timeout, never throws — callers awaiting this before
        // emitting (newsletter posts, stubs) must not hang or lose the
        // emit on a dead transport. A non-sent outcome releases the
        // dedupe claim so a later handler can retry the ack.
        const outcome = await answerStanza(() => sendNode(stanza), `ack:${node.tag}:${node.attrs.id}`);
        if (outcome !== 'sent') {
            claim.release();
        }
        return outcome;
    };
    const rejectCall = async (callId, callFrom) => {
        const stanza = {
            tag: 'call',
            attrs: {
                from: authState.creds.me.id,
                to: callFrom
            },
            content: [
                {
                    tag: 'reject',
                    attrs: {
                        'call-id': callId,
                        'call-creator': callFrom,
                        count: '0'
                    },
                    content: undefined
                }
            ]
        };
        await query(stanza);
    };
    const sendRetryRequest = async (node, forceIncludeKeys = false, decryptError = undefined) => {
        const { fullMessage } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '');
        const { key: msgKey } = fullMessage;
        const msgId = msgKey.id;
        const retryParticipant = msgKey?.participant ?? msgKey?.remoteJid ?? node.attrs.from;
        const key = `${msgId}:${retryParticipant}`;
        // Charge the retry budget once, under a per-message lock, and use
        // the incremented count directly. Re-reading the cache afterwards
        // raced with concurrent requests and reset the count on a miss;
        // clearing an exhausted counter let the budget restart.
        const retryCount = await retryBudgetLocks.mutex(key, async () => {
            if (messageRetryManager) {
                messageRetryManager.restoreRetryCount(msgKey, (await msgRetryCache.get(key)) ?? 0);
                if (messageRetryManager.hasExceededMaxRetries(msgKey)) {
                    logger.debug({ msgId }, 'reached retry limit with new retry manager');
                    messageRetryManager.markRetryFailed(msgKey);
                    return undefined;
                }
                const next = messageRetryManager.incrementRetryCount(msgKey);
                await msgRetryCache.set(key, next);
                return next;
            }
            const current = (await msgRetryCache.get(key)) ?? 0;
            if (current >= maxMsgRetryCount) {
                logger.debug({ retryCount: current, msgId }, 'reached retry limit');
                return undefined;
            }
            const next = current + 1;
            await msgRetryCache.set(key, next);
            return next;
        });
        if (retryCount === undefined) {
            return;
        }
        const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds;
        const fromJid = node.attrs.from;
        // Check if we should recreate the session
        let shouldRecreateSession = false;
        let recreateReason = '';
        if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
            try {
                // Check if we have a session with this JID
                const sessionId = signalRepository.jidToSignalProtocolAddress(fromJid);
                const hasSession = await signalRepository.validateSession(fromJid);
                const result = messageRetryManager.shouldRecreateSession(fromJid, hasSession.exists);
                shouldRecreateSession = result.recreate;
                recreateReason = result.reason;
                if (shouldRecreateSession) {
                    logger.debug({ fromJid, retryCount, reason: recreateReason }, 'recreating session for retry');
                    // Delete existing session to force recreation
                    await authState.keys.set({ session: { [sessionId]: null } });
                    forceIncludeKeys = true;
                }
            }
            catch (error) {
                logger.warn({ error, fromJid }, 'failed to check session recreation');
            }
        }
        if (retryCount <= 2) {
            // Use new retry manager for phone requests if available
            if (messageRetryManager) {
                // Schedule phone request with delay
                messageRetryManager.schedulePhoneRequest(msgKey, async () => {
                    try {
                        const requestId = await requestPlaceholderResend(msgKey);
                        logger.debug(`sendRetryRequest: requested placeholder resend (${requestId}) for message ${msgId} (scheduled)`);
                    }
                    catch (error) {
                        logger.warn({ error, msgId }, 'failed to send scheduled phone request');
                    }
                });
            }
            else {
                // Fallback to immediate request
                const msgId = await requestPlaceholderResend(msgKey);
                logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`);
            }
        }
        const deviceIdentity = encodeSignedDeviceIdentity(account, true);
        await authState.keys.transaction(async () => {
            const receipt = {
                tag: 'receipt',
                attrs: {
                    id: msgId,
                    type: 'retry',
                    to: node.attrs.from
                },
                content: [
                    {
                        tag: 'retry',
                        attrs: {
                            count: retryCount.toString(),
                            id: node.attrs.id,
                            t: node.attrs.t,
                            v: '1',
                            // Report the real decryption error code when known
                            error: String(decryptError?.output?.statusCode || decryptError?.statusCode || decryptError?.code || (String(decryptError || '').match(/^\d+$/)?.[0]) || '0')
                        }
                    },
                    {
                        tag: 'registration',
                        attrs: {},
                        content: encodeBigEndian(authState.creds.registrationId)
                    }
                ]
            };
            if (node.attrs.recipient) {
                receipt.attrs.recipient = node.attrs.recipient;
            }
            if (node.attrs.participant) {
                receipt.attrs.participant = node.attrs.participant;
            }
            if (retryCount > 1 || forceIncludeKeys || shouldRecreateSession) {
                const { update, preKeys } = await getNextPreKeys(authState, 1);
                const [keyId] = Object.keys(preKeys);
                const key = preKeys[+keyId];
                const content = receipt.content;
                content.push({
                    tag: 'keys',
                    attrs: {},
                    content: [
                        { tag: 'type', attrs: {}, content: Buffer.from(KEY_BUNDLE_TYPE) },
                        { tag: 'identity', attrs: {}, content: identityKey.public },
                        xmppPreKey(key, +keyId),
                        xmppSignedPreKey(signedPreKey),
                        { tag: 'device-identity', attrs: {}, content: deviceIdentity }
                    ]
                });
                ev.emit('creds.update', update);
            }
            await sendNode(receipt);
            logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt');
        }, authState?.creds?.me?.id || 'sendRetryRequest');
    };
    // Mirrors WAWeb/Handle/PreKeyLow.js: skip a re-issued notification with the same stanza id.
    const inFlightPreKeyLow = new Set();
    /**
     * Fire-and-forget tctoken re-issuance after a peer's device identity changed.
     * Mirrors WAWebSendTcTokenWhenDeviceIdentityChange — runs in parallel with
     * the session refresh (not after it).
     */
    const reissueTcTokenAfterIdentityChange = (from) => {
        void (async () => {
            const normalizedJid = jidNormalizedUser(from);
            const tcJid = await resolveTcTokenJid(normalizedJid, getLIDForPN);
            const tcTokenData = await authState.keys.get('tctoken', [tcJid]);
            const senderTs = tcTokenData?.[tcJid]?.senderTimestamp;
            if (senderTs === null || senderTs === undefined || isTcTokenExpired(senderTs)) {
                return;
            }
            logger.debug({ jid: normalizedJid, senderTimestamp: senderTs }, 'identity changed, re-issuing tctoken');
            const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
            const issueJid = await resolveIssuanceJid(normalizedJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID);
            const result = await issuePrivacyTokens([issueJid], senderTs);
            await storeTcTokensFromIqResult({
                result,
                fallbackJid: tcJid,
                keys: authState.keys,
                getLIDForPN,
                onNewJidStored: trackTcTokenJid
            });
        })().catch(err => {
            logger.debug({ jid: from, err: err?.message }, 'failed to re-issue tctoken after identity change');
        });
    };
    const handleEncryptNotification = async (node) => {
        const from = node.attrs.from;
        if (from === S_WHATSAPP_NET) {
            const stanzaId = node.attrs.id;
            if (stanzaId && inFlightPreKeyLow.has(stanzaId)) {
                return;
            }
            const countChild = getBinaryNodeChild(node, 'count');
            const count = +countChild.attrs.value;
            const shouldUploadMorePreKeys = count < MIN_PREKEY_COUNT;
            logger.debug({ count, shouldUploadMorePreKeys }, 'recv pre-key count');
            if (shouldUploadMorePreKeys) {
                if (stanzaId)
                    inFlightPreKeyLow.add(stanzaId);
                try {
                    await uploadPreKeys();
                }
                finally {
                    if (stanzaId)
                        inFlightPreKeyLow.delete(stanzaId);
                }
            }
        }
        else {
            const result = await handleIdentityChange(node, {
                meId: authState.creds.me?.id,
                meLid: authState.creds.me?.lid,
                validateSession: signalRepository.validateSession,
                assertSessions,
                debounceCache: identityAssertDebounce,
                logger,
                onBeforeSessionRefresh: reissueTcTokenAfterIdentityChange
            });
            if (result.action === 'no_identity_node') {
                logger.info({ node }, 'unknown encrypt notification');
            }
        }
    };
    const handleGroupNotification = (fullNode, child, msg) => {
        // TODO: Support PN/LID (Here is only LID now)
        const actingParticipantLid = fullNode.attrs.participant;
        const actingParticipantPn = fullNode.attrs.participant_pn;
        const actingParticipantUsername = fullNode.attrs.participant_username;
        const affectedParticipantLid = getBinaryNodeChild(child, 'participant')?.attrs?.jid || actingParticipantLid;
        const affectedParticipantPn = getBinaryNodeChild(child, 'participant')?.attrs?.phone_number || actingParticipantPn;
        switch (child?.tag) {
            case 'create':
                const metadata = extractGroupMetadata(child);
                msg.messageStubType = WAMessageStubType.GROUP_CREATE;
                msg.messageStubParameters = [metadata.subject];
                msg.key = { participant: metadata.owner, participantAlt: metadata.ownerPn };
                ev.emit('chats.upsert', [
                    {
                        id: metadata.id,
                        name: metadata.subject,
                        conversationTimestamp: metadata.creation
                    }
                ]);
                ev.emit('groups.upsert', [
                    {
                        ...metadata,
                        author: actingParticipantLid,
                        authorPn: actingParticipantPn,
                        authorUsername: actingParticipantUsername
                    }
                ]);
                break;
            case 'ephemeral':
            case 'not_ephemeral':
                msg.message = {
                    protocolMessage: {
                        type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
                        ephemeralExpiration: +(child.attrs.expiration || 0)
                    }
                };
                break;
            case 'modify':
                const oldNumber = getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid);
                msg.messageStubParameters = oldNumber || [];
                msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER;
                break;
            case 'promote':
            case 'demote':
            case 'remove':
            case 'add':
            case 'leave':
                const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`;
                msg.messageStubType = WAMessageStubType[stubType];
                const participants = getBinaryNodeChildren(child, 'participant').map(({ attrs }) => {
                    // TODO: Store LID MAPPINGS
                    return {
                        id: attrs.jid,
                        phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
                        lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
                        username: attrs.participant_username || attrs.username || undefined,
                        admin: (attrs.type || null)
                    };
                });
                if (participants.length === 1 &&
                    // if recv. "remove" message and sender removed themselves
                    // mark as left
                    (areJidsSameAccount(participants[0].id, actingParticipantLid) ||
                        areJidsSameAccount(participants[0].id, actingParticipantPn)) &&
                    child.tag === 'remove') {
                    msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_LEAVE;
                }
                msg.messageStubParameters = participants.map(a => JSON.stringify(a));
                break;
            case 'subject':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_SUBJECT;
                msg.messageStubParameters = [child.attrs.subject];
                break;
            case 'description':
                const description = getBinaryNodeChild(child, 'body')?.content?.toString();
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_DESCRIPTION;
                msg.messageStubParameters = description ? [description] : undefined;
                break;
            case 'announcement':
            case 'not_announcement':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_ANNOUNCE;
                msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off'];
                break;
            case 'locked':
            case 'unlocked':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_RESTRICT;
                msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off'];
                break;
            case 'invite':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_INVITE_LINK;
                msg.messageStubParameters = [child.attrs.code];
                break;
            case 'member_add_mode':
                const addMode = child.content;
                if (addMode) {
                    msg.messageStubType = WAMessageStubType.GROUP_MEMBER_ADD_MODE;
                    msg.messageStubParameters = [addMode.toString()];
                }
                break;
            case 'membership_approval_mode':
                const approvalMode = getBinaryNodeChild(child, 'group_join');
                if (approvalMode) {
                    msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE;
                    msg.messageStubParameters = [approvalMode.attrs.state];
                }
                break;
            case 'created_membership_requests':
                msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
                msg.messageStubParameters = [
                    JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
                    'created',
                    child.attrs.request_method
                ];
                break;
            case 'revoked_membership_requests':
                const isDenied = areJidsSameAccount(affectedParticipantLid, actingParticipantLid);
                // TODO: LIDMAPPING SUPPORT
                msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
                msg.messageStubParameters = [
                    JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
                    isDenied ? 'revoked' : 'rejected'
                ];
                break;
        }
        const notify = fullNode.attrs.notify;
        if (notify && (msg.messageStubType || msg.message)) {
            msg.pushName = notify;
        }
    };
    const handleDevicesNotification = async (node) => {
        const [child] = getAllBinaryNodeChildren(node);
        const from = jidNormalizedUser(node.attrs.from);
        if (!child) {
            logger.debug({ from }, 'devices notification missing child, skipping');
            return;
        }
        const tag = child.tag;
        const deviceHash = child.attrs.device_hash;
        const devices = getBinaryNodeChildren(child, 'device');
        const ownId = isLidUser(from) || isHostedLidUser(from) ? authState.creds.me.lid : authState.creds.me.id;
        if (ownId && areJidsSameAccount(from, ownId)) {
            const deviceJids = devices.map(d => d.attrs.jid);
            logger.info({ deviceJids }, 'got my own devices');
        }
        if (!devices.length) {
            logger.debug({ from, tag }, 'no devices in notification, skipping');
            return;
        }
        const decoded = [];
        for (const d of devices) {
            const jid = d.attrs.jid;
            if (!jid)
                continue;
            const parts = jidDecode(jid);
            if (!parts) {
                logger.debug({ jid }, 'failed to decode device jid, skipping');
                continue;
            }
            decoded.push({ jid, user: parts.user, server: parts.server, device: parts.device });
        }
        if (!decoded.length)
            return;
        await devicesMutex.mutex(async () => {
            const byUser = new Map();
            for (const d of decoded) {
                // Keyed by full account JID, matching getUSyncDevices:
                // PN and LID rosters with the same digits stay separate.
                const key = deviceCacheKey(d);
                const list = byUser.get(key) || [];
                list.push(d);
                byUser.set(key, list);
            }
            for (const [user, entries] of byUser) {
                if (tag === 'update') {
                    logger.debug({ user }, `${user}'s device list updated, dropping cached devices`);
                    await userDevicesCache?.del(user);
                    continue;
                }
                if (tag === 'remove') {
                    await signalRepository.deleteSession(entries.map(e => e.jid));
                }
                const existingCache = (await userDevicesCache?.get(user)) || [];
                if (!existingCache.length || !matchesDeviceRoster(user, existingCache)) {
                    // No baseline yet; skip applying the delta so getUSyncDevices can
                    // later fetch the full device list. Caching just the notification
                    // entries would make a partial list look authoritative.
                    logger.debug({ user, tag }, 'device list not cached, deferring to USync refresh');
                    continue;
                }
                const affected = new Set(entries.map(e => e.device));
                let updatedDevices;
                switch (tag) {
                    case 'add':
                        logger.info({ deviceHash, count: entries.length }, 'devices added');
                        updatedDevices = [
                            ...existingCache.filter(d => !affected.has(d.device)),
                            ...entries.map(e => ({ user: e.user, server: e.server, device: e.device }))
                        ];
                        break;
                    case 'remove':
                        logger.info({ deviceHash, count: entries.length }, 'devices removed');
                        updatedDevices = existingCache.filter(d => !affected.has(d.device));
                        break;
                    default:
                        logger.debug({ tag }, 'Unknown device list change tag');
                        continue;
                }
                if (updatedDevices.length === 0) {
                    await userDevicesCache?.del(user);
                }
                else {
                    await userDevicesCache?.set(user, updatedDevices);
                }
            }
        });
    };
    const processNotification = async (node) => {
        const result = {};
        const [child] = getAllBinaryNodeChildren(node);
        const nodeType = node.attrs.type;
        const from = jidNormalizedUser(node.attrs.from);
        switch (nodeType) {
            case 'newsletter':
                await handleNewsletterNotification(node);
                break;
            case 'mex':
                await handleMexNotification(node);
                break;
            case 'w:gp2':
                // TODO: HANDLE PARTICIPANT_PN
                handleGroupNotification(node, child, result);
                break;
            case 'mediaretry':
                const event = decodeMediaRetryNode(node);
                ev.emit('messages.media-update', [event]);
                break;
            case 'encrypt':
                await handleEncryptNotification(node);
                break;
            case 'devices':
                try {
                    await handleDevicesNotification(node);
                }
                catch (error) {
                    logger.error({ error, node }, 'failed to handle devices notification');
                }
                break;
            case 'server_sync':
                const update = getBinaryNodeChild(node, 'collection');
                if (update) {
                    const name = update.attrs.name;
                    await resyncAppState([name], false);
                }
                break;
            case 'picture':
                const setPicture = getBinaryNodeChild(node, 'set');
                const delPicture = getBinaryNodeChild(node, 'delete');
                // TODO: WAJIDHASH stuff proper support inhouse
                ev.emit('contacts.update', [
                    {
                        id: jidNormalizedUser(node?.attrs?.from) || (setPicture || delPicture)?.attrs?.hash || '',
                        imgUrl: setPicture ? 'changed' : 'removed'
                    }
                ]);
                if (isJidGroup(from)) {
                    const node = setPicture || delPicture;
                    result.messageStubType = WAMessageStubType.GROUP_CHANGE_ICON;
                    if (setPicture) {
                        result.messageStubParameters = [setPicture.attrs.id];
                    }
                    result.participant = node?.attrs.author;
                    result.key = {
                        ...(result.key || {}),
                        participant: setPicture?.attrs.author
                    };
                }
                break;
            case 'account_sync':
                if (child.tag === 'disappearing_mode') {
                    const newDuration = +child.attrs.duration;
                    const timestamp = +child.attrs.t;
                    logger.info({ newDuration }, 'updated account disappearing mode');
                    ev.emit('creds.update', {
                        accountSettings: {
                            ...authState.creds.accountSettings,
                            defaultDisappearingMode: {
                                ephemeralExpiration: newDuration,
                                ephemeralSettingTimestamp: timestamp
                            }
                        }
                    });
                }
                else if (child.tag === 'blocklist') {
                    const blocklists = getBinaryNodeChildren(child, 'item');
                    for (const { attrs } of blocklists) {
                        const blocklist = [attrs.jid];
                        const type = attrs.action === 'block' ? 'add' : 'remove';
                        ev.emit('blocklist.update', { blocklist, type });
                    }
                }
                break;
            case 'link_code_companion_reg':
                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');
                const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));
                const primaryIdentityPublicKey = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub'));
                const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub'));
                const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped);
                const companionSharedKey = Curve.sharedKey(authState.creds.pairingEphemeralKeyPair.private, codePairingPublicKey);
                const random = randomBytes(32);
                const linkCodeSalt = randomBytes(32);
                const linkCodePairingExpanded = hkdf(companionSharedKey, 32, {
                    salt: linkCodeSalt,
                    info: 'link_code_pairing_key_bundle_encryption_key'
                });
                const encryptPayload = Buffer.concat([
                    Buffer.from(authState.creds.signedIdentityKey.public),
                    primaryIdentityPublicKey,
                    random
                ]);
                const encryptIv = randomBytes(12);
                const encrypted = aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0));
                const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted]);
                const identitySharedKey = Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey);
                const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random]);
                authState.creds.advSecretKey = Buffer.from(hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64');
                await query({
                    tag: 'iq',
                    attrs: {
                        to: S_WHATSAPP_NET,
                        type: 'set',
                        id: sock.generateMessageTag(),
                        xmlns: 'md'
                    },
                    content: [
                        {
                            tag: 'link_code_companion_reg',
                            attrs: {
                                jid: authState.creds.me.id,
                                stage: 'companion_finish'
                            },
                            content: [
                                {
                                    tag: 'link_code_pairing_wrapped_key_bundle',
                                    attrs: {},
                                    content: encryptedPayload
                                },
                                {
                                    tag: 'companion_identity_public',
                                    attrs: {},
                                    content: authState.creds.signedIdentityKey.public
                                },
                                {
                                    tag: 'link_code_pairing_ref',
                                    attrs: {},
                                    content: ref
                                }
                            ]
                        }
                    ]
                });
                authState.creds.registered = true;
                ev.emit('creds.update', authState.creds);
                break;
            case 'privacy_token':
                await handlePrivacyTokenNotification(node);
                break;
        }
        if (Object.keys(result).length) {
            return result;
        }
    };
    /**
     * In-memory cache of storage JIDs with stored tctokens, seeded from the persisted index.
     * Used to coalesce writes during a session; pruning always re-reads the persisted index
     * to cover writes made by other layers (e.g. history sync).
     */
    const tcTokenKnownJids = new Set();
    const tcTokenIndexLoaded = (async () => {
        try {
            const jids = await readTcTokenIndex(authState.keys);
            for (const jid of jids)
                tcTokenKnownJids.add(jid);
            logger.debug({ count: tcTokenKnownJids.size }, 'loaded tctoken index');
        }
        catch (err) {
            logger.warn({ err: err?.message }, 'failed to load tctoken index');
        }
    })();
    let tcTokenIndexTimer;
    async function flushTcTokenIndex() {
        if (tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
            tcTokenIndexTimer = undefined;
        }
        // Merge with whatever is already persisted so we don't clobber writes from other
        // paths (history sync, concurrent sessions on the same store).
        const write = await buildMergedTcTokenIndexWrite(authState.keys, tcTokenKnownJids);
        return authState.keys.set({ tctoken: write });
    }
    function scheduleTcTokenIndexSave() {
        if (tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
        }
        tcTokenIndexTimer = setTimeout(() => {
            tcTokenIndexTimer = undefined;
            flushTcTokenIndex().catch(err => {
                logger.warn({ err: err?.message }, 'failed to save tctoken index');
            });
        }, 5000);
    }
    function trackTcTokenJid(jid) {
        if (jid && jid !== TC_TOKEN_INDEX_KEY && !tcTokenKnownJids.has(jid)) {
            tcTokenKnownJids.add(jid);
            scheduleTcTokenIndexSave();
        }
    }
    const handlePrivacyTokenNotification = async (node) => {
        const tokensNode = getBinaryNodeChild(node, 'tokens');
        if (!tokensNode)
            return;
        const from = jidNormalizedUser(node.attrs.from);
        // WA Web uses: senderLid ?? toLid(from) for the storage key
        // The sender_lid attribute provides the LID directly when available
        const senderLid = node.attrs.sender_lid && isLidUser(jidNormalizedUser(node.attrs.sender_lid))
            ? jidNormalizedUser(node.attrs.sender_lid)
            : undefined;
        const fallbackJid = senderLid ?? (await resolveTcTokenJid(from, getLIDForPN));
        logger.debug({ from, storageJid: fallbackJid }, 'processing privacy token notification');
        await storeTcTokensFromIqResult({
            result: node,
            fallbackJid,
            keys: authState.keys,
            getLIDForPN,
            onNewJidStored: trackTcTokenJid
        });
    };
    async function decipherLinkPublicKey(data) {
        const buffer = toRequiredBuffer(data);
        const salt = buffer.slice(0, 32);
        const secretKey = await derivePairingCodeKey(authState.creds.pairingCode, salt);
        const iv = buffer.slice(32, 48);
        const payload = buffer.slice(48, 80);
        return aesDecryptCTR(payload, secretKey, iv);
    }
    function toRequiredBuffer(data) {
        if (data === undefined) {
            throw new Boom('Invalid buffer', { statusCode: 400 });
        }
        return data instanceof Buffer ? data : Buffer.from(data);
    }
    const willSendMessageAgain = async (id, participant) => {
        const key = `${id}:${participant}`;
        const retryCount = (await msgRetryCache.get(key)) ?? 0;
        return retryCount < maxMsgRetryCount;
    };
    const updateSendMessageAgainCount = async (id, participant) => {
        const key = `${id}:${participant}`;
        const newValue = ((await msgRetryCache.get(key)) ?? 0) + 1;
        await msgRetryCache.set(key, newValue);
    };
    // Check and charge each id in a retry receipt once, up front, so an
    // exhausted first id does not block the rest of the batch.
    const acceptRetryIds = async (ids, participant) => {
        const accepted = [];
        for (const id of ids) {
            if (await willSendMessageAgain(id, participant)) {
                await updateSendMessageAgainCount(id, participant);
                accepted.push(id);
            }
        }
        return accepted;
    };
    const sendMessagesAgain = async (key, requestedIds, retryNode, receiptNode) => {
        const ids = [...new Set((Array.isArray(requestedIds) ? requestedIds : []).filter(validMessageId))].slice(0, MAX_RETRY_IDS);
        if (!key?.fromMe || !validJid(key.remoteJid) || !ids.length) return;
        const remoteJid = key.remoteJid;
        const participant = key.participant || remoteJid;
        // GHSA-x2pr-g2wh-m7pq: a retry receipt is unauthenticated input.
        // The resend below encrypts the message (plus the sender-key
        // distribution for group/status) directly to `participant`, so a
        // spoofed receipt naming a non-member would leak the content.
        // Verify the requester is a legitimate recipient before fetching
        // the message, injecting any bundled session, or relaying.
        const isOwnParticipant = areJidsSameAccount(participant, authState.creds.me?.id) ||
            areJidsSameAccount(participant, authState.creds.me?.lid);
        if (!isOwnParticipant) {
            let allowed = false;
            if (isJidGroup(remoteJid)) {
                let participants;
                try {
                    // Fresh roster first: a stale cache could still list a
                    // removed member. Cache is only an offline fallback.
                    participants = (await groupMetadata(remoteJid))?.participants;
                }
                catch (error) {
                    logger.warn({ error, remoteJid, participant }, 'group metadata unavailable for retry membership check, trying cache');
                    try {
                        const cached = config.cachedGroupMetadata ? await config.cachedGroupMetadata(remoteJid) : undefined;
                        participants = Array.isArray(cached?.participants) ? cached.participants : undefined;
                    }
                    catch { /* fail closed below */ }
                }
                allowed = isGroupMember(participants, participant);
            }
            else if (isJidStatusBroadcast(remoteJid)) {
                // No status audience roster is kept; the sender-key memory
                // records exactly the devices the status sender key was
                // distributed to, which is the audience proof available.
                try {
                    const memory = (await authState.keys.get('sender-key-memory', [remoteJid]))?.[remoteJid] || {};
                    allowed = Object.keys(memory).some(deviceJid => areJidsSameAccount(deviceJid, participant));
                }
                catch (error) {
                    logger.warn({ error, remoteJid, participant }, 'sender-key memory unavailable for status retry check');
                }
            }
            else if (!isJidBroadcast(remoteJid) && !isJidNewsletter(remoteJid)) {
                // 1:1 chat: only the peer themselves may request a resend.
                allowed = areJidsSameAccount(participant, remoteJid);
            }
            else {
                allowed = true;
            }
            if (!allowed) {
                logger.warn({ remoteJid, participant }, 'rejecting retry resend to non-member recipient');
                return;
            }
        }
        const retryCount = +retryNode.attrs.count || 1;
        const msgId = ids[0];
        // Try to get messages from cache first, then fallback to getMessage
        const msgs = [];
        for (const id of ids) {
            let msg;
            // Try to get from retry cache first if enabled
            if (messageRetryManager) {
                const cachedMsg = messageRetryManager.getRecentMessage(remoteJid, id, { fromMe: true, participant: authState.creds.me?.id });
                if (cachedMsg) {
                    msg = cachedMsg.message;
                    logger.debug({ jid: remoteJid, id }, 'found message in retry cache');
                }
            }
            // Fallback to getMessage if not found in cache
            if (!msg) {
                msg = await getMessage({ ...key, id });
                if (msg) logger.debug({ jid: remoteJid, id }, 'found message via getMessage');
            }
            msgs.push(msg);
        }
        // if it's the primary jid sending the request
        // just re-send the message to everyone
        // prevents the first message decryption failure
        const sendToAll = !jidDecode(participant)?.device;
        const sessionId = signalRepository.jidToSignalProtocolAddress(participant);
        let injectedFromBundle = false;
        const bundle = extractE2ESessionFromRetryReceipt(receiptNode);
        if (bundle) {
            try {
                await signalRepository.injectE2ESession({ jid: participant, session: bundle });
                injectedFromBundle = true;
                logger.debug({ participant, retryCount }, 'injected session from retry receipt key bundle');
            }
            catch (error) {
                logger.warn({ error, participant }, 'failed to inject session from retry receipt');
            }
        }
        if (!injectedFromBundle) {
            const receivedRegId = getBinaryNodeChildUInt(receiptNode, 'registration', 4);
            if (typeof receivedRegId === 'number' && Number.isInteger(receivedRegId)) {
                const info = await signalRepository.getSessionInfo(participant);
                if (info && info.registrationId !== 0 && info.registrationId !== receivedRegId) {
                    logger.info({ participant, stored: info.registrationId, received: receivedRegId }, 'reg id mismatch on retry without bundle, deleting session');
                    await authState.keys.set({ session: { [sessionId]: null } });
                }
            }
        }
        const BASE_KEY_CHECK_RETRY = 2;
        if (msgId && messageRetryManager) {
            const info = await signalRepository.getSessionInfo(participant);
            if (info) {
                if (retryCount === BASE_KEY_CHECK_RETRY) {
                    messageRetryManager.saveBaseKey(sessionId, msgId, info.baseKey);
                }
                else if (retryCount > BASE_KEY_CHECK_RETRY) {
                    if (messageRetryManager.hasSameBaseKey(sessionId, msgId, info.baseKey)) {
                        logger.warn({ participant, retryCount }, 'base key collision on retry, forcing fresh session');
                        await authState.keys.set({ session: { [sessionId]: null } });
                    }
                    messageRetryManager.deleteBaseKey(sessionId, msgId);
                }
            }
        }
        let shouldRecreateSession = false;
        let recreateReason = '';
        if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1 && !injectedFromBundle) {
            try {
                const hasSession = await signalRepository.validateSession(participant);
                const result = messageRetryManager.shouldRecreateSession(participant, hasSession.exists);
                shouldRecreateSession = result.recreate;
                recreateReason = result.reason;
                if (shouldRecreateSession) {
                    logger.debug({ participant, retryCount, reason: recreateReason }, 'recreating session for outgoing retry');
                    await authState.keys.set({ session: { [sessionId]: null } });
                }
            }
            catch (error) {
                logger.warn({ error, participant }, 'failed to check session recreation for outgoing retry');
            }
        }
        if (!injectedFromBundle) {
            await assertSessions([participant], true);
        }
        if (isJidGroup(remoteJid)) {
            await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } });
        }
        logger.debug({ participant, sendToAll, shouldRecreateSession, recreateReason, injectedFromBundle }, 'prepared session for retry resend');
        for (const [i, msg] of msgs.entries()) {
            if (!ids[i])
                continue;
            if (msg) {
                const msgRelayOpts = { messageId: ids[i] };
                if (sendToAll) {
                    msgRelayOpts.useUserDevicesCache = false;
                }
                else {
                    msgRelayOpts.participant = {
                        jid: participant,
                        count: +retryNode.attrs.count
                    };
                }
                await relayMessage(key.remoteJid, msg, msgRelayOpts);
                messageRetryManager?.markRetrySuccess({ ...key, id: ids[i] }, remoteJid);
            }
            else {
                logger.debug({ jid: key.remoteJid, id: ids[i] }, 'recv retry request, but message not available');
            }
        }
    };
    const handleReceipt = async (node) => {
        const { attrs, content } = node;
        const receiptSender = attrs.participant || attrs.from;
        const isLid = isLidUser(receiptSender) || isHostedLidUser(receiptSender);
        const isNodeFromMe = areJidsSameAccount(receiptSender, isLid ? authState.creds.me?.lid : authState.creds.me?.id);
        const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient;
        const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe);
        const key = {
            remoteJid,
            id: '',
            fromMe,
            participant: attrs.participant
        };
        const rawIds = [attrs.id];
        if (Array.isArray(content) && content[0]) {
            const items = getBinaryNodeChildren(content[0], 'item').slice(0, MAX_RETRY_IDS);
            rawIds.push(...items.map(i => i.attrs.id));
        }
        const ids = [...new Set(rawIds.filter(validMessageId))].slice(0, MAX_RETRY_IDS);
        try {
            await Promise.all([
                receiptMutex.mutex(async () => {
                    const status = getStatusFromReceiptType(attrs.type);
                    if (typeof status !== 'undefined' &&
                        // basically, we only want to know when a message from us has been delivered to/read by the other person
                        // or another device of ours has read some messages
                        (status >= proto.WebMessageInfo.Status.SERVER_ACK || !isNodeFromMe)) {
                        if (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid)) {
                            if (attrs.participant) {
                                const updateKey = status === proto.WebMessageInfo.Status.DELIVERY_ACK ? 'receiptTimestamp' : 'readTimestamp';
                                ev.emit('message-receipt.update', ids.map(id => ({
                                    key: { ...key, id },
                                    receipt: {
                                        userJid: jidNormalizedUser(attrs.participant),
                                        [updateKey]: +attrs.t
                                    }
                                })));
                            }
                        }
                        else {
                            ev.emit('messages.update', ids.map(id => ({
                                key: { ...key, id },
                                update: { status, messageTimestamp: toNumber(+(attrs.t ?? 0)) }
                            })));
                        }
                    }
                    if (attrs.type === 'retry') {
                        // correctly set who is asking for the retry
                        key.participant = key.participant || attrs.from;
                        const retryNode = getBinaryNodeChild(node, 'retry');
                        if (!key.fromMe) {
                            logger.info({ attrs, key }, 'recv retry for not fromMe message');
                        }
                        else if (ids.length && key.participant) {
                            const acceptedIds = await acceptRetryIds(ids, key.participant);
                            if (acceptedIds.length) {
                                try {
                                    logger.debug({ attrs, key }, 'recv retry request');
                                    await sendMessagesAgain(key, acceptedIds, retryNode, node);
                                }
                                catch (error) {
                                    logger.error({ key, ids: acceptedIds, trace: error instanceof Error ? error.stack : 'Unknown error' }, 'error in sending message again');
                                }
                            }
                            else {
                                logger.info({ attrs, key }, 'will not send message again, as sent too many times');
                            }
                        }
                        else {
                            logger.info({ attrs, key }, 'will not send message again, as sent too many times');
                        }
                    }
                })
            ]);
        }
        finally {
            await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack receipt'));
        }
    };
    const handleNotification = async (node) => {
        const remoteJid = node.attrs.from;
        try {
            await Promise.all([
                notificationMutex.mutex(async () => {
                    const msg = await processNotification(node);
                    if (msg) {
                        const fromMe = areJidsSameAccount(node.attrs.participant || remoteJid, authState.creds.me.id) ||
                            areJidsSameAccount(node.attrs.participant || remoteJid, authState.creds.me.lid);
                        const { senderAlt: participantAlt, addressingMode } = extractAddressingContext(node);
                        msg.key = {
                            remoteJid,
                            fromMe,
                            participant: node.attrs.participant,
                            participantAlt,
                            participantUsername: node.attrs.participant_username,
                            addressingMode,
                            id: node.attrs.id,
                            ...(msg.key || {})
                        };
                        msg.participant ?? (msg.participant = node.attrs.participant);
                        msg.messageTimestamp = +node.attrs.t;
                        const fullMsg = proto.WebMessageInfo.fromObject(msg);
                        await upsertMessage(fullMsg, 'append');
                    }
                })
            ]);
        }
        finally {
            await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack notification'));
        }
    };
    const handleMessage = async (node) => {
        const encNode = getBinaryNodeChild(node, 'enc');
        // TODO: temporary fix for crashes and issues resulting of failed msmsg decryption
        if (encNode?.attrs.type === 'msmsg') {
            logger.debug({ key: node.attrs.key }, 'ignored msmsg');
            await sendMessageAck(node, NACK_REASONS.MissingMessageSecret);
            return;
        }
        let acked = false;
        try {
            const { fullMessage: msg, category, author, decrypt } = decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger);
            const alt = msg.key.participantAlt || msg.key.remoteJidAlt;
            // store new mappings we didn't have before
            if (!!alt && validJid(alt)) {
                const altServer = jidDecode(alt)?.server;
                const primaryJid = msg.key.participant || msg.key.remoteJid;
                const primaryServer = jidDecode(primaryJid)?.server;
                const altUser = jidDecode(alt)?.user || '';
                const primaryUser = jidDecode(primaryJid)?.user || '';
                const validPair = /^\d{5,20}$/.test(altUser) && /^\d{5,20}$/.test(primaryUser) &&
                    ((altServer === 'lid' && primaryServer === 's.whatsapp.net') ||
                     (altServer === 's.whatsapp.net' && primaryServer === 'lid'));
                if (!validPair) {
                    logger.warn({ alt, primaryJid }, 'ignoring invalid LID/PN mapping');
                }
                else if (altServer === 'lid') {
                    if (!(await signalRepository.lidMapping.getPNForLID(alt))) {
                        await signalRepository.lidMapping.storeLIDPNMappings([{ lid: alt, pn: primaryJid }]);
                        await signalRepository.migrateSession(primaryJid, alt);
                    }
                }
                else {
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid: primaryJid, pn: alt }]);
                    await signalRepository.migrateSession(alt, primaryJid);
                }
            }
            await messageMutex.mutex(async () => {
                await decrypt();
                if (msg.key?.remoteJid && msg.key?.id && msg.message && messageRetryManager) {
                    if (msg.key.fromMe) messageRetryManager.addRecentMessage(msg.key.remoteJid, msg.key.id, msg.message, { fromMe: true, participant: msg.key.participant });
                }
                // message failed to decrypt
                if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
                    if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {
                        acked = true;
                        return sendMessageAck(node, NACK_REASONS.ParsingError);
                    }
                    if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {
                        // Message arrived without encryption (e.g. CTWA ads messages).
                        // Check if this is eligible for placeholder resend (matching WA Web filters).
                        const unavailableNode = getBinaryNodeChild(node, 'unavailable');
                        const unavailableType = unavailableNode?.attrs?.type;
                        if (unavailableType === 'sender_drop') {
                            // Restricted chat: the phone never answers a
                            // placeholder request. Emit the stub as-is.
                            msg.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT, unavailableType];
                            acked = true;
                            await sendMessageAck(node);
                        }
                        else if (unavailableType === 'bot_unavailable_fanout' ||
                            unavailableType === 'hosted_unavailable_fanout' ||
                            unavailableType === 'view_once_unavailable_fanout') {
                            logger.debug({ msgId: msg.key.id, unavailableType }, 'skipping placeholder resend for excluded unavailable type');
                            acked = true;
                            return sendMessageAck(node);
                        }
                        else {
                        const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp);
                        if (messageAge > PLACEHOLDER_MAX_AGE_SECONDS) {
                            logger.debug({ msgId: msg.key.id, messageAge }, 'skipping placeholder resend for old message');
                            acked = true;
                            return sendMessageAck(node);
                        }
                        // Request the real content from the phone via placeholder resend PDO.
                        // Upsert the CIPHERTEXT stub as a placeholder (like WA Web's processPlaceholderMsg),
                        // and store the requestId in stubParameters[1] so users can correlate
                        // with the incoming PDO response event.
                        const cleanKey = {
                            remoteJid: msg.key.remoteJid,
                            fromMe: msg.key.fromMe,
                            id: msg.key.id,
                            participant: msg.key.participant
                        };
                        // Cache the original message metadata so the PDO response handler
                        // can preserve key fields (LID details etc.) that the phone may omit
                        const msgData = {
                            key: msg.key,
                            messageTimestamp: msg.messageTimestamp,
                            pushName: msg.pushName,
                            participant: msg.participant,
                            verifiedBizName: msg.verifiedBizName
                        };
                        requestPlaceholderResend(cleanKey, msgData)
                            .then(requestId => {
                            if (requestId && requestId !== 'RESOLVED') {
                                logger.debug({ msgId: msg.key.id, requestId }, 'requested placeholder resend for unavailable message');
                                ev.emit('messages.update', [
                                    {
                                        key: msg.key,
                                        update: { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, requestId] }
                                    }
                                ]);
                            }
                        })
                            .catch(err => {
                            logger.warn({ err, msgId: msg.key.id }, 'failed to request placeholder resend for unavailable message');
                        });
                        acked = true;
                        await sendMessageAck(node);
                        // Don't return — fall through to upsertMessage so the stub is emitted
                        }
                    }
                    else {
                        // Skip retry for expired status messages (>24h old)
                        if (isJidStatusBroadcast(msg.key.remoteJid)) {
                            const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp);
                            if (messageAge > STATUS_EXPIRY_SECONDS) {
                                logger.debug({ msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid }, 'skipping retry for expired status message');
                                acked = true;
                                return sendMessageAck(node);
                            }
                        }
                        logger.debug('[handleMessage] Attempting retry request for failed decryption');
                        // WAWeb only retry-receipts here; server emits PreKeyLow if prekeys run low.
                        await retryMutex.mutex(async () => {
                            try {
                                if (!ws.isOpen) {
                                    logger.debug({ node }, 'Connection closed, skipping retry');
                                    return;
                                }
                                const encNode = getBinaryNodeChild(node, 'enc');
                                await sendRetryRequest(node, !encNode, msg.messageStubParameters?.[0]);
                                if (retryRequestDelayMs) {
                                    await delay(retryRequestDelayMs);
                                }
                            }
                            catch (err) {
                                logger.error({ err }, 'Failed to send retry');
                            }
                            // Retry receipt already sent; do not NACK 500 after it
                            acked = true;
                            await sendMessageAck(node);
                        });
                    }
                }
                else {
                    if (messageRetryManager && msg.key.id) {
                        messageRetryManager.cancelPendingPhoneRequest(msg.key);
                    }
                    const isNewsletter = isJidNewsletter(msg.key.remoteJid);
                    if (!isNewsletter) {
                        // no type in the receipt => message delivered
                        let type = undefined;
                        let participant = msg.key.participant;
                        if (category === 'peer') {
                            // special peer message
                            type = 'peer_msg';
                        }
                        else if (msg.key.fromMe) {
                            // message was sent by us from a different device
                            type = 'sender';
                            if (isPnUser(msg.key.remoteJid) || isLidUser(msg.key.remoteJid) ||
                                isHostedPnUser(msg.key.remoteJid) || isHostedLidUser(msg.key.remoteJid)) {
                                participant = author;
                            }
                        }
                        else if (!sendActiveReceipts) {
                            type = 'inactive';
                        }
                        acked = true;
                        // Answer before close (#3558): the ratchet has
                        // already advanced, so this ciphertext cannot be
                        // decrypted again on redelivery. A receipt hanging
                        // on a dead transport must not block the emit
                        // below; bound it by close + timeout, ack plainly
                        // if it did not get out, and emit regardless.
                        const receiptOutcome = await answerStanza(
                            () => sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type),
                            `receipt:${msg.key.id}`
                        );
                        if (receiptOutcome !== 'sent') {
                            logger.warn({ msgId: msg.key.id, receiptOutcome }, 'delivery receipt not answered before close, acking instead');
                            if (ws.isOpen) {
                                await sendMessageAck(node);
                            }
                        }
                        // send ack for history message
                        const isAnyHistoryMsg = getHistoryMsg(msg.message);
                        if (isAnyHistoryMsg) {
                            const jid = jidNormalizedUser(msg.key.remoteJid);
                            await answerStanza(
                                () => sendReceipt(jid, undefined, [msg.key.id], 'hist_sync'),
                                `hist_sync receipt:${msg.key.id}`
                            );
                        }
                    }
                    else {
                        acked = true;
                        await sendMessageAck(node);
                        logger.debug({ key: msg.key }, 'processed newsletter message without receipts');
                    }
                }
                cleanMessage(msg, authState.creds.me.id, authState.creds.me.lid);
                await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');
            });
        }
        catch (error) {
            logger.error({ error, node: binaryNodeToString(node) }, 'error in handling message');
            if (!acked && ws.isOpen) {
                await sendMessageAck(node, NACK_REASONS.UnhandledError).catch(ackErr => logger.error({ ackErr }, 'failed to ack message after error'));
            }
        }
    };
    // Group status arrives as a top-level <status> stanza from the
    // group (enc pkmsg/msg/skmsg), not as <message>: decrypt it through
    // the group-message path and upsert it marked isGroupStatus, or
    // consumers (e.g. anti-group-status moderation) never see it.
    const handleGroupStatus = createGroupStatusHandler({
        decryptStanza: node => decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger),
        cleanMessage: msg => cleanMessage(msg, authState.creds.me.id, authState.creds.me.lid),
        upsertMessage,
        sendAck: node => sendMessageAck(node),
        shouldIgnoreJid,
        logger
    });
    const handleCall = async (node) => {
        try {
            const { attrs } = node;
            const [infoChild] = getAllBinaryNodeChildren(node);
            if (!infoChild) {
                throw new Boom('Missing call info in call node');
            }
            const status = getCallStatusFromNode(infoChild);
            const callId = infoChild.attrs['call-id'];
            const from = infoChild.attrs.from || infoChild.attrs['call-creator'];
            const call = {
                chatId: attrs.from,
                from,
                callerPn: infoChild.attrs['caller_pn'],
                id: callId,
                date: new Date(+attrs.t * 1000),
                offline: !!attrs.offline,
                status
            };
            if (status === 'relaylatency') {
                const latencyValue = infoChild.attrs.latency || infoChild.attrs['latency_ms'] || infoChild.attrs['latency-ms'];
                const latencyMs = latencyValue ? Number(latencyValue) : undefined;
                if (Number.isFinite(latencyMs)) {
                    call.latencyMs = latencyMs;
                }
            }
            if (status === 'offer') {
                call.isVideo = !!getBinaryNodeChild(infoChild, 'video');
                call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid'];
                call.groupJid = infoChild.attrs['group-jid'];
                await callOfferCache.set(call.id, call);
            }
            const existingCall = await callOfferCache.get(call.id);
            // use existing call info to populate this event
            if (existingCall) {
                call.isVideo = existingCall.isVideo;
                call.isGroup = existingCall.isGroup;
                call.callerPn = call.callerPn || existingCall.callerPn;
            }
            // delete data once call has ended
            if (status === 'reject' || status === 'accept' || status === 'timeout' || status === 'terminate') {
                await callOfferCache.del(call.id);
            }
            ev.emit('call', [call]);
        }
        catch (error) {
            logger.error({ error, node: binaryNodeToString(node) }, 'error in handling call');
        }
        finally {
            const handlerOwnsAck = await callHandlerAcks.get(node)?.catch(() => false);
            callHandlerAcks.delete(node);
            if (!handlerOwnsAck) {
                await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack call'));
            }
        }
    };
    // #3483 phash ack: the server's participant hash differs from ours,
    // i.e. a device we did not know about missed the message. Stage A
    // (always): evict the recipient + own device rosters so the next
    // send re-enumerates, and emit 'yowtech.phash-mismatch'. A
    // hash-only ack is not an error and must not mark the message
    // failed. Stage B (config.phashResend === true, opt-in default
    // OFF): resend the original message once per message id with fresh
    // device enumeration; the once-guard in createPhashAckHandler is
    // the anti-loop brake the old commented-out upstream block lacked.
    const handlePhashAck = createPhashAckHandler({
        evictDeviceCaches: async (from) => {
            const keys = new Set();
            for (const jid of [from, authState.creds.me?.id, authState.creds.me?.lid]) {
                const decoded = jid ? jidDecode(jid) : undefined;
                if (decoded?.user && decoded?.server) keys.add(deviceCacheKey(decoded));
            }
            for (const key of keys) {
                await userDevicesCache?.del(key);
            }
        },
        emit: (event, payload) => ev.emit(event, payload),
        // Recent-message cache first (same source as retry receipts),
        // then the caller's getMessage store.
        getMessage: async (key) => {
            const cached = messageRetryManager?.getRecentMessage(key.remoteJid, key.id, {
                fromMe: true,
                participant: authState.creds.me?.id
            });
            if (cached?.message) return cached.message;
            return typeof getMessage === 'function' ? getMessage(key) : undefined;
        },
        relayMessage,
        logger,
        resendEnabled: config.phashResend === true
    });
    const handleBadAck = async ({ attrs }) => {
        const key = { remoteJid: attrs.from, fromMe: true, id: attrs.id };
        if (attrs.phash) {
            await handlePhashAck(attrs);
            if (!attrs.error) {
                return;
            }
        }
        // error in acknowledgement,
        // device could not display the message
        if (attrs.error) {
            const isReachoutTimelocked = attrs.error === String(NACK_REASONS.SenderReachoutTimelocked);
            if (attrs.error === SERVER_ERROR_CODES.MessageAccountRestriction) {
                // 463 = 1:1 message missing privacy token (tctoken). Usually means the
                // account is restricted: WhatsApp blocks starting new chats but preserves
                // existing ones, since established chats already carry a tctoken.
                // WA Web prevents this client-side (disables the compose bar).
                // No retry — retrying counts as another "reach out" and worsens the restriction.
                logger.warn({ msgId: attrs.id, from: attrs.from }, 'error 463: account restricted or missing tctoken for contact');
                const ackFrom = attrs.from;
                if (ackFrom && !inFlight463Recoveries.has(ackFrom)) {
                    inFlight463Recoveries.add(ackFrom);
                    void (async () => {
                        try {
                            const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
                            const tcStorageJid = await resolveTcTokenJid(ackFrom, getLIDForPN);
                            const issueJid = await resolveIssuanceJid(ackFrom, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID);
                            const result = await issuePrivacyTokens([issueJid], unixTimestampSeconds());
                            await storeTcTokensFromIqResult({
                                result,
                                fallbackJid: tcStorageJid,
                                keys: authState.keys,
                                getLIDForPN,
                                onNewJidStored: trackTcTokenJid
                            });
                            logger.debug({ from: ackFrom }, 'completed 463 token recovery issuance');
                        }
                        catch (err) {
                            logger.debug({ from: ackFrom, err: err?.message }, 'failed 463 token recovery issuance');
                        }
                        finally {
                            inFlight463Recoveries.delete(ackFrom);
                        }
                    })();
                }
            }
            else if (attrs.error === SERVER_ERROR_CODES.SmaxInvalid) {
                logger.warn({ msgId: attrs.id, from: attrs.from }, 'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing');
            }
            else if (isReachoutTimelocked) {
                // user is temporarily restricted, fetch current restriction details
                await fetchAccountReachoutTimelock().catch(err => logger.warn({ err }, 'failed to fetch reachout timelock'));
                logger.warn({ attrs }, 'received error in ack');
            }
            else {
                logger.warn({ attrs }, 'received error in ack');
            }
            ev.emit('messages.update', [
                {
                    key,
                    update: {
                        status: WAMessageStatus.ERROR,
                        messageStubParameters: isReachoutTimelocked ? [attrs.error, ACCOUNT_RESTRICTED_TEXT] : [attrs.error]
                    }
                }
            ]);
        }
    };
    /// processes a node with the given function
    /// and adds the task to the existing buffer if we're buffering events
    const processNodeWithBuffer = async (node, identifier, exec) => {
        ev.buffer();
        await execTask();
        ev.flush();
        function execTask() {
            // Tracked so end() drains mid-decrypt handling before
            // ev.destroy() (#3591).
            return trackStanzaWork(
                () => exec(node, false).catch(err => onUnexpectedError(err, identifier)),
                identifier
            );
        }
    };
    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification],
        ['status', handleGroupStatus]
    ]), {
        isWsOpen: () => ws.isOpen,
        onUnexpectedError,
        // Track the handler actually running so end() drains it (#3591);
        // queued-but-unstarted nodes stay unacked and redeliver.
        track: (work, type) => trackStanzaWork(work, `offline ${type}`),
        yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve))
    });
    const processNode = async (type, node, identifier, exec) => {
        if (type === 'call' || type === 'notification') {
            // Observer only, before ignore-filter/parsing/VoIP handler; never acks.
            callStanzaLogger?.log('in', node);
        }
        // Fast path: ack and drop ignored JIDs before entering the buffer/queue
        const from = node.attrs.from;
        let ignoreJid = from;
        if ((type === 'receipt' || type === 'message') && from) {
            const attrs = node.attrs;
            const senderJid = type === 'receipt' ? attrs.participant || from : from;
            const isLid = isLidUser(senderJid) || isHostedLidUser(senderJid);
            const isNodeFromMe = areJidsSameAccount(senderJid, isLid ? authState.creds.me?.lid : authState.creds.me?.id);
            if (type === 'receipt') {
                ignoreJid = !isNodeFromMe || isJidGroup(from) ? from : attrs.recipient;
            }
            else if (isNodeFromMe) {
                // Own-device messages are judged by their recipient, so an
                // ignore/allowlist config cannot drop peer PDO recovery or
                // DSM/retry traffic. Peer messages are never ignored.
                if (attrs.category === 'peer') {
                    ignoreJid = undefined;
                }
                else if (attrs.recipient && !isJidMetaAI(attrs.recipient)) {
                    ignoreJid = attrs.recipient;
                }
            }
        }
        if (ignoreJid && ignoreJid !== S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
            await sendMessageAck(node, type === 'message' ? NACK_REASONS.UnhandledError : undefined);
            return;
        }
        if (type === 'call') {
            const ackDecision = runCallStanzaHandler(node);
            if (ackDecision)
                callHandlerAcks.set(node, ackDecision);
        }
        const isOffline = !!node.attrs.offline;
        if (isOffline) {
            offlineNodeProcessor.enqueue(type, node);
        }
        else {
            await processNodeWithBuffer(node, identifier, exec);
        }
    };
    // recv a message
    ws.on('CB:message', async (node) => {
        await processNode('message', node, 'processing message', handleMessage);
    });
    ws.on('CB:call', async (node) => {
        await processNode('call', node, 'handling call', handleCall);
    });
    ws.on('CB:receipt', async (node) => {
        await processNode('receipt', node, 'handling receipt', handleReceipt);
    });
    ws.on('CB:notification', async (node) => {
        await processNode('notification', node, 'handling notification', handleNotification);
    });
    // Group-status <status> stanzas get decrypted + upserted (and acked
    // by that handler afterwards); every other top-level <status> is
    // acked here, since unacked they end the stream with an ack
    // stream:error (remapped to 428 in generics).
    ws.on('CB:status', async (node) => {
        if (!isGroupStatusStanza(node)) return;
        await processNode('status', node, 'processing group status', handleGroupStatus);
    });
    attachStatusAckHandler(ws, sendMessageAck, logger, binaryNodeToString, node => !isGroupStatusStanza(node));
    ws.on('CB:ack,class:message', (node) => {
        handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));
    });
    ev.on('call', async ([call]) => {
        if (!call) {
            return;
        }
        // missed call + group call notification message generation
        if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
            const msg = {
                key: {
                    remoteJid: call.chatId,
                    id: call.id,
                    fromMe: false
                },
                messageTimestamp: unixTimestampSeconds(call.date)
            };
            if (call.status === 'timeout') {
                if (call.isGroup) {
                    msg.messageStubType = call.isVideo
                        ? WAMessageStubType.CALL_MISSED_GROUP_VIDEO
                        : WAMessageStubType.CALL_MISSED_GROUP_VOICE;
                }
                else {
                    msg.messageStubType = call.isVideo ? WAMessageStubType.CALL_MISSED_VIDEO : WAMessageStubType.CALL_MISSED_VOICE;
                }
            }
            else {
                msg.message = { call: { callKey: Buffer.from(call.id) } };
            }
            const protoMsg = proto.WebMessageInfo.fromObject(msg);
            await upsertMessage(protoMsg, call.offline ? 'append' : 'notify');
        }
    });
    /** timestamp of last tctoken prune run — throttles to once per 24h */
    let lastTcTokenPruneTs = 0;
    /** dedupe in-flight 463 recovery token issuance by target JID */
    const inFlight463Recoveries = new Set();
    ev.on('connection.update', ({ isOnline, connection }) => {
        if (typeof isOnline !== 'undefined') {
            sendActiveReceipts = isOnline;
            logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`);
        }
        // Flush pending tctoken index save on disconnect to avoid writing after close
        if (connection === 'close' && tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
            tcTokenIndexTimer = undefined;
            // Best-effort flush — may fail if store is already closed
            try {
                void Promise.resolve(flushTcTokenIndex()).catch(() => { });
            }
            catch {
                /* ignore sync errors */
            }
        }
        // Prune expired tctokens when coming online, at most once per 24 hours
        // Matches WA Web's CLEAN_TC_TOKENS task
        // Note: don't gate on tcTokenKnownJids.size — the index may still be loading
        if (isOnline) {
            const now = Date.now();
            const DAY_MS = 24 * 60 * 60 * 1000;
            if (now - lastTcTokenPruneTs >= DAY_MS) {
                lastTcTokenPruneTs = now;
                void pruneExpiredTcTokens();
            }
        }
    });
    registerSocketEndHandler(() => {
        if (!config.msgRetryCounterCache && msgRetryCache.close) {
            msgRetryCache.close();
        }
        if (!config.callOfferCache && callOfferCache.close) {
            callOfferCache.close();
        }
        identityAssertDebounce.close();
        sendActiveReceipts = false;
    });
    async function pruneExpiredTcTokens() {
        try {
            await tcTokenIndexLoaded;
            // Union with the persisted index picks up JIDs added by other layers
            // (history sync) without needing inter-module wiring.
            const persisted = await readTcTokenIndex(authState.keys);
            const allJids = new Set(tcTokenKnownJids);
            for (const jid of persisted)
                allJids.add(jid);
            if (!allJids.size)
                return;
            const jids = [...allJids];
            const allTokens = await authState.keys.get('tctoken', jids);
            const writes = {};
            const survivors = new Set();
            let mutated = 0;
            for (const jid of jids) {
                const entry = allTokens[jid];
                if (!entry) {
                    // Tracked but nothing in store — drop from index.
                    mutated++;
                    continue;
                }
                const hasPeerToken = !!entry.token?.length;
                const peerTokenExpired = hasPeerToken && isTcTokenExpired(entry.timestamp);
                const hasSenderTs = entry.senderTimestamp !== undefined;
                const senderTsExpired = hasSenderTs && isTcTokenExpired(entry.senderTimestamp);
                const keepPeerToken = hasPeerToken && !peerTokenExpired;
                const keepSenderTs = hasSenderTs && !senderTsExpired;
                if (!keepPeerToken && !keepSenderTs) {
                    writes[jid] = null;
                    mutated++;
                }
                else if (peerTokenExpired && keepSenderTs) {
                    writes[jid] = { token: Buffer.alloc(0), senderTimestamp: entry.senderTimestamp };
                    survivors.add(jid);
                    mutated++;
                }
                else {
                    survivors.add(jid);
                }
            }
            if (mutated === 0)
                return;
            await authState.keys.set({
                tctoken: {
                    ...writes,
                    [TC_TOKEN_INDEX_KEY]: {
                        token: Buffer.from(JSON.stringify([...survivors]))
                    }
                }
            });
            tcTokenKnownJids.clear();
            for (const jid of survivors)
                tcTokenKnownJids.add(jid);
            logger.debug({ mutated, remaining: survivors.size }, 'pruned expired tctokens');
        }
        catch (err) {
            logger.warn({ err: err?.message }, 'failed to prune expired tctokens');
        }
    }
    return {
        ...sock,
        framework: _framework,
        relayMessageWithPipeline,
        decodeNodeWithPipeline,
        sendMessageAck,
        sendRetryRequest,
        rejectCall,
        setCallStanzaHandler,
        fetchMessageHistory,
        requestPlaceholderResend,
        messageRetryManager
    };
};
//# sourceMappingURL=messages-recv.js.map
