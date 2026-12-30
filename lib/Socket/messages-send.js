import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import { createHash, randomBytes } from 'crypto';
import { proto } from '../../WAProto/index.js';
import { DEFAULT_CACHE_TTLS, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';
import { aggregateMessageKeysNotFromMe, assertMediaContent, assertMeId, bindWaitForEvent, decryptMediaRetryData, DEF_MEDIA_HOST, delay, encodeNewsletterMessage, encodeSignedDeviceIdentity, encodeWAMessage, encryptMediaRetryRequest, extractDeviceJids, generateMessageIDV2, generateParticipantHashV2, generateWAMessage, generateWAMessageFromContent, getStatusCodeForMediaRetry, getUrlFromDirectPath, getWAUploadToServer, hasValidAlbumMedia, MessageRetryManager, normalizeMessageContent, parseAndInjectE2ESessions, shouldIncludeBizBinaryNode, unixTimestampSeconds, validateAlbumContent } from '../Utils/index.js';
import { AssociationType } from '../Types/index.js';
import { getUrlInfo } from '../Utils/link-preview.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, resolveIssuanceJid, resolveTcTokenJid, shouldSendNewTcToken, storeTcTokensFromIqResult } from '../Utils/tc-token-utils.js';
import { areJidsSameUser, getBinaryNodeChild, getBinaryNodeChildren, getBizBinaryNode, isHostedLidUser, isHostedPnUser, isJidBot, isJidGroup, isJidMetaAI, isJidNewsletter, isLidUser, isPnUser, jidDecode, jidEncode, jidNormalizedUser, PSA_WID, S_WHATSAPP_NET } from '../WABinary/index.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { deviceCacheKey, excludeSendingDevice, matchesDeviceRoster } from './device-cache.js';
import { makeNewsletterSocket } from './newsletter.js';
import { createMessageFramework } from '../Utils/message-framework.js';
import { normalizeToPipelineError } from '../Utils/message-error.js';
import { createGroupEphemeralMetadataCache, isPositiveFiniteEphemeralDuration, resolveGroupEphemeralOptions } from '../Utils/group-ephemeral.js';
import { assertValidMessageId, generateWAMessageFromImagePoll } from '../Utils/messages.js';
import { sendInlineWebUI } from '../Utils/rich-webui.js';
import { buildRichMenuMessage } from '../Utils/rich-menu.js';
import { sendA2UIWidget } from '../Utils/a2ui.js';
import { clearChatTheme as relayClearChatTheme, setChatTheme as relaySetChatTheme } from '../Utils/chat-theme.js';
import { encryptRecipientsWithRetry } from '../Utils/send-reliability.js';
import { assertAudioStickerContent, createStickerAudio, isAudioStickerContent } from '../Utils/sticker-audio.js';
export const makeMessagesSocket = (config) => {
    const { logger, linkPreviewImageThumbnailWidth, generateHighQualityLinkPreview, options: httpRequestOptions, patchMessageBeforeSending, cachedGroupMetadata, enableRecentMessageCache, maxMsgRetryCount, autoGroupEphemeral } = config;
    // Deterministic child ids: retrying a send with the same parent
    // messageId reuses the same album/mention/option ids (idempotent).
    const deriveMessageId = (baseId, label) =>
        '3EB0' + createHash('sha256').update(`${baseId}\0${label}`).digest('hex').slice(0, 18).toUpperCase();
    const resolveMessageId = (options, userJid) =>
        assertValidMessageId(options?.messageId) || generateMessageIDV2(userJid);
    const sock = makeNewsletterSocket(config);
    const { ev, authState, messageMutex, signalRepository, upsertMessage, query, fetchPrivacySettings, sendNode, groupMetadata, groupToggleEphemeral, registerSocketEndHandler } = sock;
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    /**
     * Set of tctoken storage JIDs with a fire-and-forget `issuePrivacyTokens` IQ in flight.
     * Prevents duplicate IQs from rapid back-to-back sends before `senderTimestamp` persists.
     * Entries are always removed in `.finally()`, so the set is bounded by concurrency.
     */
    const inFlightTcTokenIssuance = new Set();
    const noSelfSyncMessageIds = new Map();
    const userDevicesCache = config.userDevicesCache ||
        new NodeCache({
            stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES, // 5 minutes
            useClones: false
        });
    /** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
    const devicesMutex = makeMutex();
    // Initialize message retry manager if enabled
    const messageRetryManager = enableRecentMessageCache ? new MessageRetryManager(logger, maxMsgRetryCount) : null;
    // Keep the opt-in metadata lookup bounded per socket. This cache is only
    // used to resolve an inherited expiration; relay still owns its normal
    // participant metadata behavior.
    const groupEphemeralMetadataCache = createGroupEphemeralMetadataCache();
    const getGroupMetadataForEphemeral = jid => groupEphemeralMetadataCache.get(jid, async () => {
        let metadata;
        try {
            metadata = cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined;
        }
        catch (error) {
            logger.debug?.({ jid, error }, 'cached group metadata unavailable for ephemeral inheritance');
        }
        if (metadata) {
            return metadata;
        }
        try {
            return await groupMetadata(jid);
        }
        catch (error) {
            logger.debug?.({ jid, error }, 'group metadata unavailable for ephemeral inheritance');
            return undefined;
        }
    });
    // Prevent race conditions in Signal session encryption by user
    const encryptionMutex = makeKeyedMutex();
    // Prevent race conditions in media connection refresh
    const mediaConnMutex = makeKeyedMutex();
    let mediaConn;
    /** Per-socket media host; updated whenever media_conn is fetched. Defaults to the public WhatsApp host. */
    let mediaHost = DEF_MEDIA_HOST;
    const refreshMediaConn = async (forceGet = false) => {
        return mediaConnMutex.mutex('media-conn', async () => {
            let media;
            try {
                media = await mediaConn;
            } catch {
                media = undefined; // a failed fetch must not poison later retries
                mediaConn = undefined;
            }
            if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
                const pending = (async () => {
                    const result = await query({
                        tag: 'iq',
                        attrs: {
                            type: 'set',
                            xmlns: 'w:m',
                            to: S_WHATSAPP_NET
                        },
                        content: [{ tag: 'media_conn', attrs: {} }]
                    });
                    const mediaConnNode = getBinaryNodeChild(result, 'media_conn');
                    if (!mediaConnNode?.attrs?.auth) {
                        throw new Boom('media_conn response missing auth', { statusCode: 502 });
                    }
                    // Only trust WhatsApp media hosts from the server reply;
                    // anything else is dropped, never used for upload/download.
                    const hosts = getBinaryNodeChildren(mediaConnNode, 'host')
                        .map(({ attrs }) => ({
                            hostname: String(attrs.hostname || '').toLowerCase(),
                            maxContentLengthBytes: +attrs.maxContentLengthBytes
                        }))
                        .filter(({ hostname }) => hostname === 'whatsapp.net' || hostname.endsWith('.whatsapp.net'))
                        .slice(0, 8);
                    if (!hosts.length) {
                        throw new Boom('media_conn response has no usable WhatsApp hosts', { statusCode: 502 });
                    }
                    const ttl = Math.min(Math.max(+mediaConnNode.attrs.ttl || 0, 60), 24 * 60 * 60);
                    const node = {
                        hosts,
                        auth: mediaConnNode.attrs.auth,
                        ttl,
                        fetchDate: new Date()
                    };
                    logger.debug('fetched media conn');
                    mediaHost = hosts[0].hostname;
                    return node;
                })();
                mediaConn = pending;
                try {
                    return await pending;
                } catch (err) {
                    if (mediaConn === pending) mediaConn = undefined;
                    throw err;
                }
            }
            return media;
        });
    };
    /**
     * generic send receipt function
     * used for receipts of phone call, read, delivery etc.
     * */
    const sendReceipt = async (jid, participant, messageIds, type) => {
        if (!messageIds || messageIds.length === 0) {
            throw new Boom('missing ids in receipt');
        }
        const node = {
            tag: 'receipt',
            attrs: {
                id: messageIds[0]
            }
        };
        const isReadReceipt = type === 'read' || type === 'read-self';
        if (isReadReceipt) {
            node.attrs.t = unixTimestampSeconds().toString();
        }
        if (type === 'sender' && (isPnUser(jid) || isLidUser(jid) || isHostedPnUser(jid) || isHostedLidUser(jid))) {
            node.attrs.recipient = jidNormalizedUser(jid);
            node.attrs.to = participant;
        }
        else {
            node.attrs.to = jid;
            if (participant) {
                node.attrs.participant = participant;
            }
        }
        if (type) {
            node.attrs.type = type;
        }
        const remainingMessageIds = messageIds.slice(1);
        if (remainingMessageIds.length) {
            node.content = [
                {
                    tag: 'list',
                    attrs: {},
                    content: remainingMessageIds.map(id => ({
                        tag: 'item',
                        attrs: { id }
                    }))
                }
            ];
        }
        logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages');
        await sendNode(node);
    };
    /** Correctly bulk send receipts to multiple chats, participants */
    const sendReceipts = async (keys, type) => {
        const recps = aggregateMessageKeysNotFromMe(keys);
        for (const { jid, participant, messageIds } of recps) {
            await sendReceipt(jid, participant, messageIds, type);
        }
    };
    /** Bulk read messages. Keys can be from different chats & participants */
    const readMessages = async (keys) => {
        const privacySettings = await fetchPrivacySettings();
        // based on privacy settings, we have to change the read type
        const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self';
        await sendReceipts(keys, readType);
    };
    /** Fetch all the devices we've to send a message to */
    const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
        const deviceResults = [];
        if (!useCache) {
            logger.debug('not using cache for devices');
        }
        const toFetch = [];
        // Rosters are keyed by full account JID: a phone number and a
        // LID with the same digits are different accounts (#3203).
        const seenKeys = new Set();
        const requests = jids
            .map(jid => {
            const decoded = jidDecode(jid);
            const user = decoded?.user;
            const device = decoded?.device;
            const isExplicitDevice = typeof device === 'number' && device >= 0;
            if (isExplicitDevice && user) {
                deviceResults.push({
                    user,
                    device,
                    jid
                });
                return null;
            }
            if (!decoded || !user) {
                return null;
            }
            const key = deviceCacheKey(decoded);
            if (seenKeys.has(key)) {
                return null;
            }
            seenKeys.add(key);
            return { jid: jidNormalizedUser(jid), key };
        })
            .filter(jid => jid !== null);
        let mgetDevices;
        if (useCache && userDevicesCache.mget) {
            mgetDevices = await userDevicesCache.mget(requests.map(j => j.key));
        }
        for (const { jid, key } of requests) {
            if (useCache) {
                const devices = mgetDevices?.[key] ||
                    (userDevicesCache.mget ? undefined : (await userDevicesCache.get(key)));
                if (devices && matchesDeviceRoster(key, devices)) {
                    const devicesWithJid = devices.map(d => ({
                        ...d,
                        jid: jidEncode(d.user, d.server, d.device)
                    }));
                    deviceResults.push(...devicesWithJid);
                    logger.trace({ key }, 'using cache for devices');
                }
                else {
                    toFetch.push(jid);
                }
            }
            else {
                toFetch.push(jid);
            }
        }
        if (!toFetch.length) {
            return deviceResults;
        }
        const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();
        for (const jid of toFetch) {
            query.withUser(new USyncUser().withId(jid)); // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
        }
        const result = await sock.executeUSyncQuery(query);
        if (result) {
            // TODO: LID MAP this stuff (lid protocol will now return lid with devices)
            const lidResults = result.list.filter(a => !!a.lid);
            if (lidResults.length > 0) {
                // Only pairs with both a LID side and a PN side can map.
                // LID-addressed queries echo the same LID back without a PN;
                // those are already-addressed LIDs, not new mappings, and
                // must not force an identity session refresh.
                const isLid = jid => isLidUser(jid) || isHostedLidUser(jid);
                const isPn = jid => isPnUser(jid) || isHostedPnUser(jid);
                const lidPnPairs = [];
                const echoLids = [];
                for (const item of lidResults) {
                    if (isLid(item.lid) && isPn(item.id)) {
                        lidPnPairs.push({ lid: item.lid, pn: item.id });
                    }
                    else if (isPn(item.lid) && isLid(item.id)) {
                        lidPnPairs.push({ lid: item.id, pn: item.lid });
                    }
                    else {
                        echoLids.push(item.lid);
                    }
                }
                let stored = [];
                if (lidPnPairs.length > 0) {
                    logger.trace('Storing LID maps from device call');
                    stored = await signalRepository.lidMapping.storeLIDPNMappings(lidPnPairs);
                }
                const newLidUsers = new Set((stored || []).map(pair => pair.lidUser));
                const pairLids = lidPnPairs.map(p => p.lid);
                const isNewlyMapped = lid => newLidUsers.has(jidDecode(lid)?.user ?? '');
                const newLids = pairLids.filter(isNewlyMapped);
                const knownLids = [...pairLids.filter(lid => !isNewlyMapped(lid)), ...echoLids];
                // Force-refresh only newly mapped LIDs; forcing known LIDs replaced
                // the open session on almost every device-cache miss.
                if (newLids.length) {
                    try {
                        await assertSessions(newLids, true);
                    }
                    catch (e) {
                        logger.warn({ e, count: newLids.length }, 'failed to assert sessions for newly mapped LIDs');
                    }
                }
                if (knownLids.length) {
                    try {
                        await assertSessions(knownLids);
                    }
                    catch (e) {
                        logger.warn({ e, count: knownLids.length }, 'failed to assert sessions for known LIDs');
                    }
                }
            }
            const extracted = extractDeviceJids(result?.list, authState.creds.me.id, authState.creds.me.lid, ignoreZeroDevices);
            const deviceMap = {};
            for (const item of extracted) {
                const key = deviceCacheKey(item);
                deviceMap[key] = deviceMap[key] || [];
                deviceMap[key].push(item);
                deviceResults.push({
                    ...item,
                    jid: jidEncode(item.user, item.server, item.device)
                });
            }
            await devicesMutex.mutex(async () => {
                if (userDevicesCache.mset) {
                    // if the cache supports mset, we can set all devices in one go
                    await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })));
                }
                else {
                    for (const key in deviceMap) {
                        if (deviceMap[key])
                            await userDevicesCache.set(key, deviceMap[key]);
                    }
                }
            });
            const userDeviceUpdates = {};
            // Bulk LID migration looks up device-list by phone number
            // only; a LID roster cannot authoritatively replace that
            // inventory, so only PN rosters are stored (#3203).
            for (const [key, devices] of Object.entries(deviceMap)) {
                const first = devices[0];
                if (first && isPnUser(key)) {
                    userDeviceUpdates[first.user] = devices.map(d => String(d.device ?? 0));
                }
            }
            if (Object.keys(userDeviceUpdates).length > 0) {
                try {
                    await authState.keys.set({ 'device-list': userDeviceUpdates });
                    logger.debug({ userCount: Object.keys(userDeviceUpdates).length }, 'stored user device lists for bulk migration');
                }
                catch (error) {
                    logger.warn({ error }, 'failed to store user device lists');
                }
            }
        }
        return deviceResults;
    };
    /**
     * Update Member Label
     */
    const updateMemberLabel = (jid, memberLabel, options) => {
        const label = typeof memberLabel === 'string' ? memberLabel : memberLabel?.label;
        const showAdminBadge = typeof options === 'boolean' ? options : options?.showAdminBadge ?? memberLabel?.showAdminBadge;
        return relayMessage(jid, {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: {
                    label: label?.slice(0, 30),
                    labelTimestamp: unixTimestampSeconds(),
                    ...(showAdminBadge != null ? { showAdminBadge: Boolean(showAdminBadge) } : {})
                }
            }
        }, {
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        tag_reason: label ? 'user_update' : 'user_delete',
                        appdata: 'member_tag'
                    },
                    content: undefined
                }
            ]
        });
    };
    const assertSessions = async (jids, force) => {
        let didFetchNewSession = false;
        const uniqueJids = [...new Set(jids)];
        const jidsRequiringFetch = [];
        logger.debug({ jids }, 'assertSessions call with jids');
        for (const jid of uniqueJids) {
            if (!force) {
                const sessionValidation = await signalRepository.validateSession(jid);
                if (sessionValidation.exists) {
                    continue;
                }
            }
            jidsRequiringFetch.push(jid);
        }
        if (jidsRequiringFetch.length) {
            // LID if mapped, otherwise original
            const wireJids = [
                ...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)),
                ...((await signalRepository.lidMapping.getLIDsForPNs(jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid)))) || []).map(a => a.lid)
            ];
            logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions');
            const result = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'encrypt',
                    type: 'get',
                    to: S_WHATSAPP_NET
                },
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: wireJids.map(jid => {
                            const attrs = { jid };
                            if (force)
                                attrs.reason = 'identity';
                            return { tag: 'user', attrs };
                        })
                    }
                ]
            });
            await parseAndInjectE2ESessions(result, signalRepository);
            didFetchNewSession = true;
        }
        return didFetchNewSession;
    };
    // Fetch sessions for a fan-out send without letting one refused device
    // (e.g. a removed companion) block delivery to the rest. Returns the
    // session error so the caller can rethrow it if nobody was reachable.
    const assertSessionsForSend = async (jids) => {
        try {
            await assertSessions(jids);
            return undefined;
        }
        catch (err) {
            logger.warn({ err, jids }, 'failed to fetch some sessions, sending to reachable devices');
            return err;
        }
    };
    const sendPeerDataOperationMessage = async (pdoMessage) => {
        //TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
        if (!authState.creds.me?.id) {
            throw new Boom('Not authenticated');
        }
        const protocolMessage = {
            protocolMessage: {
                peerDataOperationRequestMessage: pdoMessage,
                type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
            }
        };
        const meJid = jidNormalizedUser(authState.creds.me.id);
        const msgId = await relayMessage(meJid, protocolMessage, {
            additionalAttributes: {
                category: 'peer',
                push_priority: 'high_force'
            },
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: { appdata: 'default' }
                }
            ]
        });
        return msgId;
    };
    const isOwnDevice = (deviceJid) => {
        const meLid = authState.creds.me?.lid;
        return isLidUser(deviceJid) || isHostedLidUser(deviceJid)
            ? !!meLid && areJidsSameUser(deviceJid, meLid)
            : areJidsSameUser(deviceJid, authState.creds.me.id);
    };
    const createParticipantNodes = async (recipientJids, message, extraAttrs, dsmMessage, optional = false) => {
        if (!recipientJids.length) {
            return { nodes: [], shouldIncludeDeviceIdentity: false, ready: [], failed: [] };
        }
        const patched = await patchMessageBeforeSending(message, recipientJids);
        const patchedMessages = Array.isArray(patched)
            ? patched
            : recipientJids.map(jid => ({ recipientJid: jid, message: patched }));
        let shouldIncludeDeviceIdentity = false;
        const meId = authState.creds.me.id;
        const meLid = authState.creds.me?.lid;
        const entries = patchedMessages
            .filter(({ recipientJid }) => !!recipientJid)
            .map(({ recipientJid: jid, message: patchedMessage }) => ({ jid, message: patchedMessage }));
        const encryptOne = async ({ jid, message: patchedMessage }) => {
            let msgToEncrypt = patchedMessage;
            if (dsmMessage) {
                const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                if (isOwnDevice(jid) && !isExactSenderDevice) {
                    msgToEncrypt = dsmMessage;
                    logger.debug({ jid }, 'Using DSM for own device');
                }
            }
            const bytes = encodeWAMessage(msgToEncrypt);
            return encryptionMutex.mutex(jid, async () => {
                const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
                if (type === 'pkmsg') {
                    shouldIncludeDeviceIdentity = true;
                }
                return {
                    tag: 'to',
                    attrs: { jid },
                    content: [
                        {
                            tag: 'enc',
                            attrs: { v: '2', type, ...(extraAttrs || {}) },
                            content: ciphertext
                        }
                    ]
                };
            });
        };
        // #3458 anti false-success: a device whose session vanished used
        // to be dropped silently while the send reported success. Now
        // failed devices get one forced session refresh + one
        // re-encrypt; required recipients that still fail throw (with
        // the partial ready set on err.data), optional ones are
        // reported in `failed` instead of vanishing.
        let result;
        try {
            result = await encryptRecipientsWithRetry({
                entries,
                encryptOne,
                refreshSessions: failedJids => assertSessions(failedJids, true),
                optional,
                logger
            });
        } catch (err) {
            if (err?.data) err.data.shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity;
            await evictDeviceCachesForFailed(err?.data?.failedJids || []);
            throw err;
        }
        if (result.failed.length) {
            await evictDeviceCachesForFailed(result.failed.map(f => f.jid));
        }
        return { ...result, shouldIncludeDeviceIdentity };
    };
    // A device that cannot be encrypted for may be gone from the
    // account; evict its roster so the next send re-enumerates instead
    // of failing (or silently skipping) forever on a stale cache.
    const evictDeviceCachesForFailed = async (failedJids) => {
        const keys = new Set();
        for (const jid of failedJids) {
            const decoded = jidDecode(jid);
            if (decoded?.user && decoded?.server) keys.add(deviceCacheKey(decoded));
        }
        for (const key of keys) {
            try {
                await userDevicesCache.del(key);
            } catch (err) {
                logger.debug({ err, key }, 'failed to evict device cache after encryption failure');
            }
        }
    };
    const relayMessage = async (jid, message, { messageId: msgId, participant, additionalAttributes, additionalNodes, useUserDevicesCache, useCachedGroupMetadata, addBizAttributes, statusJidList, noSelfSync = false, groupMetadata: providedGroupMetadata }) => {
        const meId = assertMeId(authState.creds);
        const meLid = authState.creds.me?.lid;
        const isRetryResend = Boolean(participant?.jid);
        let shouldIncludeDeviceIdentity = isRetryResend;
        const statusJid = 'status@broadcast';
        const { user, server } = jidDecode(jid);
        const isGroup = server === 'g.us';
        const isStatus = jid === statusJid;
        const isLid = server === 'lid';
        const isNewsletter = server === 'newsletter';
        const isGroupOrStatus = isGroup || isStatus;
        const finalJid = jid;
        msgId = assertValidMessageId(msgId) || generateMessageIDV2(meId);
        if (additionalAttributes) {
            // Stanza identity fields are owned by relayMessage; caller attrs
            // must not override id/to/type/from/participant/recipient.
            const reserved = new Set(['id', 'to', 'type', 'from', 'participant', 'recipient']);
            additionalAttributes = Object.fromEntries(
                Object.entries(additionalAttributes)
                    .filter(([key, value]) => !reserved.has(key) && /^[A-Za-z0-9_-]+$/.test(key) &&
                        ['string', 'number', 'boolean'].includes(typeof value))
                    .map(([key, value]) => [key, String(value)])
            );
        }
        const retrySuppressionExpiry = noSelfSyncMessageIds.get(msgId);
        if (retrySuppressionExpiry && retrySuppressionExpiry > Date.now() && isRetryResend &&
            isOwnDevice(participant.jid)) {
            logger.debug({ msgId, retryJid: participant.jid }, 'skipping noSelfSync retry to an own device');
            return;
        }
        if (retrySuppressionExpiry && retrySuppressionExpiry <= Date.now()) noSelfSyncMessageIds.delete(msgId);
        if (noSelfSync) {
            noSelfSyncMessageIds.set(msgId, Date.now() + 24 * 60 * 60 * 1000);
            while (noSelfSyncMessageIds.size > 2000) noSelfSyncMessageIds.delete(noSelfSyncMessageIds.keys().next().value);
        }
        useUserDevicesCache = useUserDevicesCache !== false;
        useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
        const participants = [];
        const destinationJid = !isStatus ? finalJid : statusJid;
        const binaryNodeContent = [];
        const devices = [];
        let reportingMessage;
        const meMsg = {
            deviceSentMessage: {
                destinationJid,
                message
            },
            messageContextInfo: message.messageContextInfo
        };
        const extraAttrs = {};
        if (participant && !isGroup && !isStatus) {
            // Retry resend: the requester is encrypted for exactly once in
            // the retry block below. Putting them in the fan-out as well
            // produced a duplicate <enc> that the server rejects (479).
            additionalAttributes = { ...additionalAttributes, device_fanout: 'false' };
        }
        await authState.keys.transaction(async () => {
            const innerMessage = normalizeMessageContent(message);
            const mediaType = getMediaType(innerMessage);
            if (mediaType) {
                extraAttrs['mediatype'] = mediaType;
            }
            if (isNewsletter) {
                const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message;
                const bytes = encodeNewsletterMessage(patched);
                if (additionalNodes && additionalNodes.length > 0) {
                    ;
                    binaryNodeContent.push(...additionalNodes);
                }
                binaryNodeContent.push({
                    tag: 'plaintext',
                    attrs: extraAttrs,
                    content: bytes
                });
                const stanza = {
                    tag: 'message',
                    attrs: {
                        to: jid,
                        id: msgId,
                        type: getMessageType(innerMessage),
                        ...(additionalAttributes || {})
                    },
                    content: binaryNodeContent
                };
                logger.debug({ msgId }, `sending newsletter message to ${jid}`);
                await sendNode(stanza);
                return;
            }
            const isNeedMetaAttrs = innerMessage?.pinInChatMessage || innerMessage?.keepInChatMessage || innerMessage?.reactionMessage;
            const isGroupStatus = message?.groupStatusMessage || message?.groupStatusMessageV2;
            const isPollUpdate = innerMessage?.pollUpdateMessage;
            if (isNeedMetaAttrs || isGroupStatus || isPollUpdate) {
                const metaAttrs = {};
                if (isNeedMetaAttrs) {
                    metaAttrs.content_type = 'add_on';
                }
                if (isPollUpdate && !isGroupStatus) {
                    metaAttrs.polltype = 'vote';
                }
                if (isGroupStatus) {
                    metaAttrs.is_group_status = 'true';
                }
                binaryNodeContent.push({
                    tag: 'meta',
                    attrs: metaAttrs,
                    content: undefined
                });
            }
            const viewOnceInner = innerMessage?.ephemeralMessage?.message ?? innerMessage;
            const viewOnceWrapped = (viewOnceInner?.viewOnceMessage || viewOnceInner?.viewOnceMessageV2 || viewOnceInner?.viewOnceMessageV2Extension)?.message;
            if (viewOnceWrapped?.imageMessage || viewOnceWrapped?.videoMessage || viewOnceWrapped?.ptvMessage || viewOnceWrapped?.audioMessage) {
                binaryNodeContent.push({ tag: 'meta', attrs: { view_once: 'true' } });
            }
            if (isNeedMetaAttrs || innerMessage?.protocolMessage?.memberLabel || innerMessage?.protocolMessage?.editedMessage || innerMessage?.protocolMessage?.mediaNotifyMessage) {
                extraAttrs['decrypt-fail'] = 'hide'; // todo: expand for reactions and other types
            }
            if (innerMessage?.interactiveResponseMessage?.nativeFlowResponseMessage) {
                extraAttrs['native_flow_name'] = innerMessage.interactiveResponseMessage.nativeFlowResponseMessage.name;
            }
            if (isGroupOrStatus && !isRetryResend) {
                const [groupData, senderKeyMap] = await Promise.all([
                    (async () => {
                        let groupData = providedGroupMetadata || (useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined); // todo: should we rely on the cache specially if the metadata is outdated and the metadata has new fields?
                        if (groupData && Array.isArray(groupData?.participants)) {
                            logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
                        }
                        else if (!isStatus) {
                            groupData = await groupMetadata(jid); // TODO: start storing group participant list + addr mode in Signal & stop relying on this
                        }
                        return groupData;
                    })(),
                    (async () => {
                        if (!participant && !isStatus) {
                            // what if sender memory is less accurate than the cached metadata
                            // on participant change in group, we should do sender memory manipulation
                            const result = await authState.keys.get('sender-key-memory', [jid]); // TODO: check out what if the sender key memory doesn't include the LID stuff now?
                            return result[jid] || {};
                        }
                        return {};
                    })()
                ]);
                let participantsList = groupData ? groupData.participants.map(p => p.id) : [];
                if (isPositiveFiniteEphemeralDuration(groupData?.ephemeralDuration)) {
                    additionalAttributes = {
                        ...additionalAttributes,
                        expiration: groupData.ephemeralDuration.toString()
                    };
                }
                if (isStatus && statusJidList) {
                    participantsList.push(...statusJidList);
                }
                if (noSelfSync && !isStatus) {
                    participantsList = participantsList.filter(candidate => !isOwnDevice(candidate));
                }
                const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);
                // Fresh USync results exclude the sending device, but a
                // cached roster (or explicit device) can still contain
                // it; never distribute the sender key to ourselves.
                // Our primary phone and other linked devices stay in.
                devices.push(...excludeSendingDevice(additionalDevices, meId, meLid));
                if (isGroup) {
                    additionalAttributes = {
                        ...additionalAttributes,
                        addressing_mode: groupData?.addressingMode || 'lid'
                    };
                }
                const patched = await patchMessageBeforeSending(message);
                if (Array.isArray(patched)) {
                    throw new Boom('Per-jid patching is not supported in groups');
                }
                const bytes = encodeWAMessage(patched);
                reportingMessage = patched;
                const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid';
                const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId;
                const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
                    group: destinationJid,
                    data: bytes,
                    meId: groupSenderIdentity
                });
                const senderKeyRecipients = [];
                const anyDeviceHasKey = devices.some(device => !!senderKeyMap[device.jid]);
                for (const device of devices) {
                    const deviceJid = device.jid;
                    const hasKey = !!senderKeyMap[deviceJid];
                    if ((!hasKey || !!participant) &&
                        !isHostedLidUser(deviceJid) &&
                        !isHostedPnUser(deviceJid) &&
                        device.device !== 99) {
                        //todo: revamp all this logic
                        // the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
                        senderKeyRecipients.push(deviceJid);
                        senderKeyMap[deviceJid] = true;
                    }
                }
                if (senderKeyRecipients.length) {
                    logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key');
                    const senderKeyMsg = {
                        senderKeyDistributionMessage: {
                            axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
                            groupId: destinationJid
                        }
                    };
                    const senderKeySessionTargets = senderKeyRecipients;
                    const sessionError = await assertSessionsForSend(senderKeySessionTargets);
                    let result;
                    try {
                        result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs);
                    }
                    catch (err) {
                        const partialNodes = err?.data?.nodes || [];
                        if (!anyDeviceHasKey && !partialNodes.length) {
                            throw sessionError ?? err;
                        }
                        // Some devices already hold the sender key or
                        // just received it in this batch, so the group
                        // message can still go out to them. The devices
                        // that failed stay unmarked (below) and are
                        // reported, never silently counted as reached.
                        logger.warn({ err, jid: destinationJid, failedJids: err?.data?.failedJids }, 'sender key distribution partially failed, sending to reachable devices');
                        ev.emit('yowtech.send-partial', {
                            jid: destinationJid,
                            messageId: msgId,
                            failedJids: err?.data?.failedJids || []
                        });
                        result = {
                            nodes: partialNodes,
                            shouldIncludeDeviceIdentity: err?.data?.shouldIncludeDeviceIdentity || false
                        };
                    }
                    // Only devices that actually received the distribution
                    // may stay marked as holding the key.
                    const distributedTo = new Set(result.nodes.map(node => node.attrs.jid));
                    for (const recipientJid of senderKeyRecipients) {
                        if (!distributedTo.has(recipientJid)) {
                            delete senderKeyMap[recipientJid];
                        }
                    }
                    shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
                    participants.push(...result.nodes);
                }
                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: { v: '2', type: 'skmsg', ...extraAttrs },
                    content: ciphertext
                });
                await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } });
            }
            else {
                // ADDRESSING CONSISTENCY: Match own identity to conversation context
                // TODO: investigate if this is true
                let ownId = meId;
                if (isLid && meLid) {
                    ownId = meLid;
                    logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation');
                }
                else {
                    logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation');
                }
                const { user: ownUser } = jidDecode(ownId);
                if (!participant) {
                    const patchedForReporting = await patchMessageBeforeSending(message, [jid]);
                    reportingMessage = Array.isArray(patchedForReporting)
                        ? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
                        : patchedForReporting;
                }
                if (!isRetryResend) {
                    const targetUserServer = isLid ? 'lid' : 's.whatsapp.net';
                    devices.push({
                        user,
                        device: 0,
                        jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
                    });
                    if (user !== ownUser) {
                        const ownUserServer = isLid ? 'lid' : 's.whatsapp.net';
                        const ownUserForAddressing = isLid && meLid ? jidDecode(meLid).user : jidDecode(meId).user;
                        devices.push({
                            user: ownUserForAddressing,
                            device: 0,
                            jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
                        });
                    }
                    if (additionalAttributes?.['category'] !== 'peer') {
                        // Clear placeholders and enumerate actual devices
                        devices.length = 0;
                        // Use conversation-appropriate sender identity
                        const senderIdentity = isLid && meLid
                            ? jidEncode(jidDecode(meLid)?.user, 'lid', undefined)
                            : jidEncode(jidDecode(meId)?.user, 's.whatsapp.net', undefined);
                        // Enumerate devices for sender and target with consistent addressing
                        const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false);
                        devices.push(...sessionDevices);
                        logger.debug({
                            deviceCount: devices.length,
                            devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
                        }, 'Device enumeration complete with unified addressing');
                    }
                }
                const allRecipients = [];
                const meRecipients = [];
                const otherRecipients = [];
                const { user: mePnUser } = jidDecode(meId);
                const { user: meLidUser } = meLid ? jidDecode(meLid) : { user: null };
                const isSelfSend = isOwnDevice(jid);
                for (const { user, jid } of devices) {
                    const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                    if (isExactSenderDevice) {
                        logger.debug({ jid, meId, meLid }, 'Skipping exact sender device');
                        continue;
                    }
                    // Check if this is our device (could match either PN or LID user)
                    const isMe = isOwnDevice(jid);
                    if (noSelfSync && isMe && !isSelfSend) {
                        continue;
                    }
                    if (isMe) {
                        meRecipients.push(jid);
                    }
                    else {
                        otherRecipients.push(jid);
                    }
                    allRecipients.push(jid);
                }
                const sessionError = await assertSessionsForSend(allRecipients);
                const [meResult, otherResult] = await Promise.all([
                    // For own devices: use DSM if available (1:1 chats only).
                    // The self copy is optional while a real recipient exists.
                    createParticipantNodes(meRecipients, additionalAttributes?.['category'] === 'peer' ? message : meMsg || message, extraAttrs, undefined, !!otherRecipients.length),
                    createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)
                ]).catch(err => {
                    throw sessionError ?? err;
                });
                const { nodes: meNodes, shouldIncludeDeviceIdentity: s1 } = meResult;
                const { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 } = otherResult;
                if (meResult.failed?.length) {
                    // Optional self-copy devices that stayed unreachable
                    // after the retry: reported, not silently skipped.
                    ev.emit('yowtech.send-partial', {
                        jid: destinationJid,
                        messageId: msgId,
                        failedJids: meResult.failed.map(f => f.jid)
                    });
                }
                if (isLid && !isSelfSend && additionalAttributes?.['category'] !== 'peer' && !participant) {
                    const hasDestination = otherNodes.some(node => jidDecode(node.attrs?.jid || '')?.user === user && node.content?.some(child => child.tag === 'enc' && child.content?.length));
                    if (!hasDestination) {
                        throw new Boom('LID recipient has no encrypted destination device', { statusCode: 422 });
                    }
                }
                participants.push(...meNodes);
                participants.push(...otherNodes);
                // phash covers the ready set (devices actually
                // encrypted for), not the intended recipient list.
                const readyRecipients = [...(meResult.ready || []), ...(otherResult.ready || [])];
                if (readyRecipients.length > 0) {
                    extraAttrs['phash'] = generateParticipantHashV2(readyRecipients);
                }
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
            }
            if (isRetryResend) {
                const isMe = isOwnDevice(participant.jid);
                let messageToSend = message;
                if (isGroupOrStatus) {
                    let groupSenderIdentity;
                    if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
                        groupSenderIdentity = meLid;
                    }
                    else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
                        groupSenderIdentity = meId;
                    }
                    if (groupSenderIdentity) {
                        try {
                            const skdm = await signalRepository.getSenderKeyDistributionMessage({
                                group: destinationJid,
                                meId: groupSenderIdentity
                            });
                            messageToSend = {
                                ...message,
                                senderKeyDistributionMessage: {
                                    groupId: destinationJid,
                                    axolotlSenderKeyDistributionMessage: skdm
                                }
                            };
                        }
                        catch (err) {
                            logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it');
                        }
                    }
                }
                const encodedMessageToSend = isMe
                    ? encodeWAMessage({
                        deviceSentMessage: {
                            destinationJid,
                            message: messageToSend
                        }
                    })
                    : encodeWAMessage(messageToSend);
                await assertSessions([participant.jid]);
                const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
                    data: encodedMessageToSend,
                    jid: participant.jid
                });
                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: {
                        v: '2',
                        type,
                        count: (participant.count || 0).toString()
                    },
                    content: encryptedContent
                });
            }
            if (participants.length) {
                if (additionalAttributes?.['category'] === 'peer') {
                    const peerNode = participants[0]?.content?.[0];
                    if (peerNode) {
                        binaryNodeContent.push(peerNode); // push only enc
                    }
                }
                else {
                    binaryNodeContent.push({
                        tag: 'participants',
                        attrs: {},
                        content: participants
                    });
                }
            }
            const stanza = {
                tag: 'message',
                attrs: {
                    id: msgId,
                    to: destinationJid,
                    type: getMessageType(innerMessage),
                    ...(additionalAttributes || {})
                },
                content: binaryNodeContent
            };
            // if the participant to send to is explicitly specified (generally retry recp)
            // ensure the message is only sent to that person
            // if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
            if (participant) {
                if (isJidGroup(destinationJid)) {
                    stanza.attrs.to = destinationJid;
                    stanza.attrs.participant = participant.jid;
                }
                else if (isOwnDevice(participant.jid)) {
                    stanza.attrs.to = participant.jid;
                    stanza.attrs.recipient = destinationJid;
                }
                else {
                    stanza.attrs.to = participant.jid;
                }
            }
            else {
                stanza.attrs.to = destinationJid;
            }
            if (shouldIncludeDeviceIdentity) {
                ;
                stanza.content.push({
                    tag: 'device-identity',
                    attrs: {},
                    content: encodeSignedDeviceIdentity(authState.creds.account, true)
                });
                logger.debug({ jid }, 'adding device identity');
            }
            if (!isNewsletter &&
                !isRetryResend &&
                reportingMessage?.messageContextInfo?.messageSecret &&
                shouldIncludeReportingToken(reportingMessage)) {
                try {
                    const encoded = encodeWAMessage(reportingMessage);
                    const reportingKey = {
                        id: msgId,
                        fromMe: true,
                        remoteJid: destinationJid,
                        participant: participant?.jid
                    };
                    const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey);
                    if (reportingNode) {
                        ;
                        stanza.content.push(reportingNode);
                        logger.trace({ jid }, 'added reporting token to message');
                    }
                }
                catch (error) {
                    logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token');
                }
            }
            // WA Web never attaches tctoken to peer (AppStateSync) messages — server rejects with 479
            const isPeerMessage = additionalAttributes?.['category'] === 'peer';
            const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage;
            // Resolve destination to LID for tctoken storage — matches Signal session key pattern
            const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid;
            const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {};
            const existingTokenEntry = contactTcTokenData[tcTokenJid];
            let tcTokenBuffer = existingTokenEntry?.token;
            // Treat expired tokens the same as missing — clear from cache
            if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
                logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing');
                tcTokenBuffer = undefined;
                // Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
                const cleared = existingTokenEntry?.senderTimestamp !== undefined
                    ? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
                    : null;
                try {
                    await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } });
                }
                catch (err) {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup');
                }
            }
            if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
                ;
                stanza.content.push({
                    tag: 'tctoken',
                    attrs: {},
                    content: tcTokenBuffer
                });
            }
            let alreadyHasBizNode = false;
            if (additionalNodes && additionalNodes.length > 0) {
                ;
                stanza.content.push(...additionalNodes);
                alreadyHasBizNode = !addBizAttributes &&
                    additionalNodes.some(node => node.tag === 'biz');
            }
            if ((!alreadyHasBizNode && shouldIncludeBizBinaryNode(innerMessage)) || addBizAttributes) {
                const bizNode = getBizBinaryNode(innerMessage);
                stanza.content.push(bizNode);
            }
            logger.debug({ msgId }, `sending message to ${participants.length} devices`);
            await sendNode(stanza);
            // Fire-and-forget: issue our token to the contact AFTER message send.
            // WA Web skips protocol messages and PSA/bot contacts (TcTokenChatAction: isRegularUser)
            const isProtocolMsg = !!innerMessage?.protocolMessage;
            const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid);
            if (is1on1Send &&
                !isProtocolMsg &&
                !isBotOrPSA &&
                shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
                !inFlightTcTokenIssuance.has(tcTokenJid)) {
                inFlightTcTokenIssuance.add(tcTokenJid);
                const issueTimestamp = unixTimestampSeconds();
                const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
                resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID)
                    .then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
                    .then(async (result) => {
                    await storeTcTokensFromIqResult({
                        result,
                        fallbackJid: tcTokenJid,
                        keys: authState.keys,
                        getLIDForPN
                    });
                    const currentData = await authState.keys.get('tctoken', [tcTokenJid]);
                    const currentEntry = currentData[tcTokenJid];
                    const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid]);
                    await authState.keys.set({
                        tctoken: {
                            [tcTokenJid]: {
                                token: Buffer.alloc(0),
                                ...currentEntry,
                                senderTimestamp: issueTimestamp
                            },
                            ...indexWrite
                        }
                    });
                })
                    .catch(err => {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed');
                })
                    .finally(() => {
                    inFlightTcTokenIssuance.delete(tcTokenJid);
                });
            }
            // Add message to retry cache if enabled
            if (messageRetryManager && !participant) {
                messageRetryManager.addRecentMessage(destinationJid, msgId, message);
            }
        }, meId);
        return msgId;
    };
    const getMessageType = (message) => {
        if (!message)
            return 'text';
        if (message.reactionMessage || message.encReactionMessage) {
            return 'reaction';
        }
        if (message.pollCreationMessage ||
            message.pollCreationMessageV2 ||
            message.pollCreationMessageV3 ||
            message.pollCreationMessageV5 ||
            message.pollCreationMessageV6 ||
            message.pollUpdateMessage) {
            return 'poll';
        }
        if (message.eventMessage) {
            return 'event';
        }
        if (getMediaType(message) !== '') {
            return 'media';
        }
        return 'text';
    };
    const getMediaType = (message) => {
        if (message.imageMessage) {
            return 'image';
        }
        else if (message.videoMessage) {
            return message.videoMessage.gifPlayback ? 'gif' : 'video';
        }
        else if (message.stickerMessage) {
            return message.stickerMessage.isLottie ? '1p_sticker' : message.stickerMessage.isAvatar ? 'avatar_sticker' : 'sticker';
        }
        else if (message.audioMessage) {
            return message.audioMessage.ptt ? 'ptt' : 'audio';
        }
        else if (message.albumMessage) {
            return 'collection';
        }
        else if (message.contactMessage) {
            return 'vcard';
        }
        else if (message.documentMessage) {
            return 'document';
        }
        else if (message.contactsArrayMessage) {
            return 'contact_array';
        }
        else if (message.liveLocationMessage) {
            return 'livelocation';
        }
        else if (message.stickerPackMessage) {
            return 'sticker_pack';
        }
        else if (message.listMessage) {
            return 'list';
        }
        else if (message.listResponseMessage) {
            return 'list_response';
        }
        else if (message.buttonsResponseMessage) {
            return 'buttons_response';
        }
        else if (message.orderMessage) {
            return 'order';
        }
        else if (message.productMessage) {
            return 'product';
        }
        else if (message.interactiveResponseMessage) {
            return 'native_flow_response';
        }
        else if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) {
            return 'url';
        }
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/c/')) {
            return 'cataloglink';
        }
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/p/')) {
            return 'productlink';
        }
        return '';
    };
    const issuePrivacyTokens = async (jids, timestamp) => {
        const t = (timestamp ?? unixTimestampSeconds()).toString();
        const result = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'privacy'
            },
            content: [
                {
                    tag: 'tokens',
                    attrs: {},
                    content: jids.map(jid => ({
                        tag: 'token',
                        attrs: {
                            jid: jidNormalizedUser(jid),
                            t,
                            type: 'trusted_contact'
                        }
                    }))
                }
            ]
        });
        return result;
    };
    const waUploadToServer = getWAUploadToServer(config, refreshMediaConn);
    // Audio-sticker content key { sticker, audio }: explicit caller
    // opt-in per message, routed through the existing stickerAudio
    // system (STICKER_ANNOTATION associated child + child-only retry).
    // The sock.yowtech.stickerAudio API keeps its own default-OFF gate;
    // this instance only ever runs for the explicit content key.
    let audioStickerSystem = null;
    const getAudioStickerSystem = () => {
        if (!audioStickerSystem) {
            audioStickerSystem = createStickerAudio({
                waUploadToServer,
                relayMessage,
                get user() { return authState.creds.me; },
                logger
            });
            audioStickerSystem.enable(true);
        }
        return audioStickerSystem;
    };

    // ── Yowtech MessageFramework Init ────────────────────────────────────
    const _framework = createMessageFramework(config);

    /** Wrapper relayMessage dengan pipeline support */
    const relayMessageWithPipeline = async (jid, message, opts = {}) => {
        const ctx = _framework.createContext({
            jid,
            metadata: {
                msgId: opts.messageId,
                isGroup: jid?.endsWith('@g.us'),
                isStatus: jid === 'status@broadcast',
                isNewsletter: jid?.endsWith('@newsletter'),
            },
        });
        return _framework.runSendPipeline(
            () => relayMessage(jid, message, opts),
            ctx
        );
    };
    const relayFeatureMessage = async (jid, message, opts = {}, webMessage) => {
        await relayMessageWithPipeline(jid, message, opts);
        if (config.emitOwnEvents && webMessage) {
            process.nextTick(async () => {
                await messageMutex.mutex(() => upsertMessage(webMessage, 'append'));
            });
        }
    };

    // Attach framework ke sock (partial) agar hook ev bisa terpasang
    try { _framework.attach(sock); } catch (_) {}
    const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update');
    registerSocketEndHandler(async () => {
        try { await _framework.teardown(); } catch(_) {}
        if (!config.userDevicesCache && userDevicesCache.close) {
            userDevicesCache.close();
        }
        mediaConn = undefined;
        if (messageRetryManager) {
            messageRetryManager.clear();
        }
    });
    return {
        ...sock,
        framework: _framework,
        relayMessageWithPipeline,
        userDevicesCache,
        devicesMutex,
        issuePrivacyTokens,
        assertSessions,
        relayMessage,
        sendReceipt,
        sendReceipts,
        readMessages,
        refreshMediaConn,
        // Function (not getter) so the spread in chats.ts preserves the live closure binding.
        getMediaHost: () => mediaHost,
        waUploadToServer,
        fetchPrivacySettings,
        sendPeerDataOperationMessage,
        createParticipantNodes,
        getUSyncDevices,
        messageRetryManager,
        updateMemberLabel,
        setChatTheme: (jid, theme, options = {}) =>
            relaySetChatTheme({ relayMessage }, jid, theme, options),
        clearChatTheme: (jid, options = {}) =>
            relayClearChatTheme({ relayMessage }, jid, options),
        updateMediaMessage: async (message) => {
            const content = assertMediaContent(message.message);
            const mediaKey = content.mediaKey;
            const meId = authState.creds.me.id;
            const node = encryptMediaRetryRequest(message.key, mediaKey, meId);
            let error = undefined;
            await Promise.all([
                sendNode(node),
                waitForMsgMediaUpdate(async (update) => {
                    const result = update.find(c => c.key.id === message.key.id);
                    if (result) {
                        if (result.error) {
                            error = result.error;
                        }
                        else {
                            try {
                                const media = decryptMediaRetryData(result.media, mediaKey, result.key.id);
                                if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
                                    const resultStr = proto.MediaRetryNotification.ResultType[media.result];
                                    throw new Boom(`Media re-upload failed by device (${resultStr})`, {
                                        data: media,
                                        statusCode: getStatusCodeForMediaRetry(media.result) || 404
                                    });
                                }
                                content.directPath = media.directPath;
                                content.url = getUrlFromDirectPath(content.directPath, mediaHost);
                                logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful');
                            }
                            catch (err) {
                                error = err;
                            }
                        }
                        return true;
                    }
                })
            ]);
            if (error) {
                throw error;
            }
            ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }]);
            return message;
        },
        sendImagePoll: async (jid, content, options = {}) => {
            const userJid = authState.creds.me.id;
            return generateWAMessageFromImagePoll(jid, content, relayFeatureMessage, {
                ...options,
                logger,
                userJid,
                tenantId: userJid,
                upload: waUploadToServer,
                mediaCache: config.mediaCache,
                options: config.options,
                messageId: resolveMessageId(options, userJid)
            });
        },
        sendInlineWebUI: (jid, html, title = 'WebUI', options = {}) =>
            sendInlineWebUI({ relayMessage: relayFeatureMessage, user: authState.creds.me }, jid, html, title, options),
        richMenu: async (jid, content = {}, options = {}) => {
            const waMessage = generateWAMessageFromContent(jid, buildRichMenuMessage(content), {
                userJid: authState.creds.me.id,
                quoted: options.quoted,
                messageId: options.messageId
            });
            await relayFeatureMessage(jid, waMessage.message, { messageId: waMessage.key.id }, waMessage);
            return waMessage;
        },
        sendA2UI: (jid, options = {}) => sendA2UIWidget({
            relayMessage: relayFeatureMessage,
            user: authState.creds.me
        }, jid, { ...options, userJid: authState.creds.me.id }),
        sendMessage: async (jid, content, options = {}) => {
            const userJid = authState.creds.me.id;
            // Fail fast on an invalid album item, before the parent
            // albumMessage is generated or relayed (no half-sent albums).
            if (content && typeof content === 'object' && 'album' in content && content.album != null) {
                validateAlbumContent(content.album);
            }
            if (isAudioStickerContent(content)) {
                if (Array.isArray(jid)) {
                    throw new Boom('sendMessage { sticker, audio } tidak didukung untuk status broadcast', { statusCode: 400 });
                }
                const audioStickerOptions = assertAudioStickerContent(content);
                const result = await getAudioStickerSystem().send(jid, content.sticker, content.audio, {
                    ...audioStickerOptions,
                    messageId: resolveMessageId(options, userJid),
                    quoted: options.quoted,
                    ephemeralExpiration: options.ephemeralExpiration
                });
                if (config.emitOwnEvents) {
                    process.nextTick(async () => {
                        await messageMutex.mutex(() => upsertMessage(result.sticker, 'append'));
                    });
                }
                return { ...result.sticker, audioChild: result.audio, audioAttempts: result.audioAttempts };
            }
            if (Array.isArray(jid)) {
                const { delayMs = 1500 } = options;
                const allUsers = new Set();
                const fullMsg = await generateWAMessage('status@broadcast', content, {
                    ...options,
                    logger,
                    userJid,
                    tenantId: userJid,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    messageId: resolveMessageId(options, userJid)
                });
                for (const id of jid) {
                    if (isJidGroup(id)) {
                        try {
                            const groupData = (cachedGroupMetadata ? await cachedGroupMetadata(id) : null) || await groupMetadata(id);
                            for (const participant of groupData.participants) {
                                if (allUsers.has(participant.id))
                                    continue;
                                allUsers.add(participant.id);
                            }
                        }
                        catch (error) {
                            logger.error(`Error getting metadata group from ${id}: ${error}`);
                        }
                    }
                    else if (!allUsers.has(id)) {
                        allUsers.add(id);
                    }
                }
                await relayMessage('status@broadcast', fullMsg.message, {
                    messageId: fullMsg.key.id,
                    statusJidList: Array.from(allUsers),
                    additionalNodes: [
                        {
                            tag: 'meta',
                            attrs: {},
                            content: [
                                {
                                    tag: 'mentioned_users',
                                    attrs: {},
                                    content: jid.map(id => ({
                                        tag: 'to',
                                        attrs: { jid: id },
                                        content: undefined
                                    }))
                                }
                            ]
                        }
                    ]
                });
                if (config.emitOwnEvents) {
                    process.nextTick(async () => {
                        await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                    });
                }
                for (const id of jid) {
                    const isGroup = isJidGroup(id);
                    const sendType = isGroup ? 'groupStatusMentionMessage' : 'statusMentionMessage';
                    const mentionMsg = generateWAMessageFromContent(id, {
                        messageContextInfo: {
                            messageSecret: randomBytes(32)
                        },
                        [sendType]: {
                            message: {
                                protocolMessage: {
                                    key: fullMsg.key,
                                    type: 25
                                }
                            }
                        }
                    }, {
                        userJid,
                        messageId: deriveMessageId(fullMsg.key.id, `status-mention:${id}`)
                    });
                    await relayMessage(id, mentionMsg.message, {
                        messageId: mentionMsg.key.id,
                        additionalNodes: [
                            {
                                tag: 'meta',
                                attrs: isGroup ?
                                    { is_group_status_mention: 'true' } :
                                    { is_status_mention: 'true' },
                                content: undefined
                            }
                        ]
                    });
                    if (config.emitOwnEvents) {
                        process.nextTick(async () => {
                            await messageMutex.mutex(() => upsertMessage(mentionMsg, 'append'));
                        });
                    }
                    await delay(delayMs);
                }
                return fullMsg;
            }
            else if ('disappearingMessagesInChat' in content && isJidGroup(jid)) {
                const { disappearingMessagesInChat } = content;
                const value = typeof disappearingMessagesInChat === 'boolean'
                    ? disappearingMessagesInChat
                        ? WA_DEFAULT_EPHEMERAL
                        : 0
                    : disappearingMessagesInChat;
                await groupToggleEphemeral(jid, value);
            }
            else {
                let effectiveOptions = options;
                let inheritedGroupMetadata;
                const hasExplicitEphemeralExpiration = Object.prototype.hasOwnProperty.call(options, 'ephemeralExpiration');
                if (autoGroupEphemeral === true && isJidGroup(jid) && !hasExplicitEphemeralExpiration) {
                    inheritedGroupMetadata = await getGroupMetadataForEphemeral(jid);
                    effectiveOptions = resolveGroupEphemeralOptions({
                        enabled: true,
                        isGroup: true,
                        options,
                        ephemeralDuration: inheritedGroupMetadata?.ephemeralDuration
                    });
                }
                // Caller options first; socket-owned fields (upload, cache,
                // http/media options, tenant, messageId) always win so a
                // tenant cannot override the upload pipeline or its opt-ins.
                const fullMsg = await generateWAMessage(jid, content, {
                    ...effectiveOptions,
                    logger,
                    userJid,
                    tenantId: userJid,
                    getUrlInfo: text => getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: {
                            timeout: 3000,
                            ...(httpRequestOptions || {})
                        },
                        logger,
                        uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
                    }),
                    getProfilePicUrl: sock.profilePictureUrl,
                    getCallLink: sock.createCallLink,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    messageId: resolveMessageId(effectiveOptions, userJid)
                });
                const isNewsletter = isJidNewsletter(jid);
                const isEventMsg = 'event' in content && !!content.event;
                const isDeleteMsg = 'delete' in content && !!content.delete;
                const isEditMsg = 'edit' in content && !!content.edit;
                const isPinMsg = 'pin' in content && !!content.pin;
                const isKeepMsg = 'keep' in content && !!content.keep;
                const isPollMsg = 'poll' in content && !!content.poll;
                const isQuizMsg = 'poll' in content && !!content.poll.pollType;
                const isAiMsg = 'ai' in content && !!content.ai;
                const isNeedBizAttrs = 'secureMetaServiceLabel' in content && !!content.secureMetaServiceLabel;
                const additionalAttributes = { ...(effectiveOptions.additionalAttributes || {}) };
                const additionalNodes = [...(effectiveOptions.additionalNodes || [])];
                // required for delete
                if (isDeleteMsg || isKeepMsg) {
                    // if the chat is a group, and I am not the author, then delete the message as an admin
                    if (isJidGroup(content.delete?.remoteJid) && !content.delete?.fromMe) {
                        additionalAttributes.edit = '8';
                    }
                    else {
                        additionalAttributes.edit = '7';
                    }
                }
                else if (isEditMsg) {
                    additionalAttributes.edit = isNewsletter ? '3' : '1';
                }
                else if (isPinMsg) {
                    additionalAttributes.edit = '2';
                }
                else if (isPollMsg) {
                    if (!isNewsletter && isQuizMsg) {
                        throw new Boom('Quiz are only allowed for newsletter', { statusCode: 400 });
                    }
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            polltype: isQuizMsg ? 'quiz_creation' : 'creation',
                            contenttype: isPollMsg && isNewsletter ? 'text' : undefined
                        },
                        content: undefined
                    });
                }
                else if (isEventMsg) {
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            event_type: 'creation'
                        },
                        content: undefined
                    });
                }
                else if (isAiMsg) {
                    if (!(isPnUser(jid) || isLidUser(jid))) {
                        throw new Boom('AI icon on message are only allowed in private chat', { statusCode: 400 });
                    }
                    additionalNodes.push({
                        tag: 'bot',
                        attrs: {
                            biz_bot: '1'
                        },
                        content: undefined
                    });
                    delete content.ai;
                }
                await relayMessage(jid, fullMsg.message, {
                    messageId: fullMsg.key.id,
                    useCachedGroupMetadata: effectiveOptions.useCachedGroupMetadata,
                    addBizAttributes: isNeedBizAttrs,
                    statusJidList: effectiveOptions.statusJidList,
                    noSelfSync: effectiveOptions.noSelfSync === true,
                    groupMetadata: inheritedGroupMetadata,
                    additionalAttributes,
                    additionalNodes
                });
                if (config.emitOwnEvents) {
                    process.nextTick(async () => {
                        await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                    });
                }
                if ('album' in content) {
                    const { delayMs = 1500 } = effectiveOptions;
                    for (let albumIndex = 0; albumIndex < content.album.length; albumIndex++) {
                        const albumMedia = content.album[albumIndex];
                        const albumMsg = await generateWAMessage(jid, albumMedia, {
                            ...effectiveOptions,
                            logger,
                            userJid,
                            tenantId: userJid,
                            upload: waUploadToServer,
                            mediaCache: config.mediaCache,
                            options: config.options,
                            messageId: deriveMessageId(fullMsg.key.id, `album:${albumIndex}`)
                        });
                        if (!hasValidAlbumMedia(normalizeMessageContent(albumMsg.message))) {
                            throw new Boom('Invalid message type for album', { statusCode: 400 });
                        }
                        albumMsg.message.messageContextInfo ||= {};
                        albumMsg.message.messageContextInfo.messageAssociation = {
                            parentMessageKey: fullMsg.key,
                            associationType: AssociationType.MEDIA_ALBUM
                        };
                        await relayMessage(jid, albumMsg.message, {
                            messageId: albumMsg.key.id,
                            useCachedGroupMetadata: effectiveOptions.useCachedGroupMetadata,
                            addBizAttributes: isNeedBizAttrs,
                            statusJidList: effectiveOptions.statusJidList,
                            noSelfSync: effectiveOptions.noSelfSync === true,
                            groupMetadata: inheritedGroupMetadata,
                            additionalAttributes,
                            additionalNodes
                        });
                        if (config.emitOwnEvents) {
                            process.nextTick(async () => {
                                await messageMutex.mutex(() => upsertMessage(albumMsg, 'append'));
                            });
                        }
                        await delay(delayMs);
                    }
                }
                return fullMsg;
            }
        }
    };
};
//# sourceMappingURL=messages-send.js.map
