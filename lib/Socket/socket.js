import { Boom } from '@hapi/boom';
import { randomBytes } from 'crypto';
import { URL } from 'url';
import { promisify } from 'util';
import { proto } from '../../WAProto/index.js';
import { DEF_CALLBACK_PREFIX, DEF_TAG_PREFIX, INITIAL_PREKEY_COUNT, MIN_PREKEY_COUNT, NOISE_WA_HEADER, PROCESSABLE_HISTORY_TYPES, TimeMs, UPLOAD_TIMEOUT } from '../Defaults/index.js';
import { QueryIds, ReachoutTimelockEnforcementType } from '../Types/index.js';
import { DisconnectReason, XWAPaths } from '../Types/index.js';
import { createCallStanzaLogger } from '../Utils/call-stanza-logger.js';
import { addTransactionCapability, aesEncryptCTR, bindWaitForConnectionUpdate, buildPairingQRData, bytesToCrockford, configureSuccessfulPairing, Curve, derivePairingCodeKey, generateLoginNode, generateMdTagPrefix, generateRegistrationNode, getCodeFromWSError, getPairingCodePlatform, getErrorCodeFromStreamError, getNextPreKeysNode, makeEventBuffer, makeNoiseHandler, promiseTimeout, signedKeyPair, xmppSignedPreKey } from '../Utils/index.js';
import { assertNodeErrorFree, binaryNodeToString, encodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, isLidUser, jidDecode, jidEncode, S_WHATSAPP_NET } from '../WABinary/index.js';
import { BinaryInfo } from '../WAM/BinaryInfo.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { WebSocketClient } from './Client/index.js';
import { executeWMexQuery } from './mex.js';
import { createInFlightRegistry, createPendingRetry, IN_FLIGHT_DRAIN_DEADLINE_MS, withTimeout } from '../Utils/inflight.js';
/**
 * Connects to WA servers and performs:
 * - simple queries (no retry mechanism, wait for connection establishment)
 * - listen to messages and emit events
 * - query phone connection
 */
export const makeSocket = (config) => {
    const { waWebSocketUrl, connectTimeoutMs, logger, keepAliveIntervalMs, browser, auth: authState, printQRInTerminal, defaultQueryTimeoutMs, transactionOpts, qrTimeout, makeSignalRepository } = config;
    const publicWAMBuffer = new BinaryInfo();
    let serverTimeOffsetMs = 0;
    const uqTagId = generateMdTagPrefix();
    const generateMessageTag = () => `${uqTagId}${epoch++}`;
    if (printQRInTerminal) {
        logger.warn({}, '⚠️ The printQRInTerminal option has been deprecated. You will no longer receive QR codes in the terminal automatically. Please listen to the connection.update event yourself and handle the QR your way. You can remove this message by removing this opttion. This message will be removed in a future version.');
    }
    if (browser[1].toLocaleLowerCase().includes('android')) {
        logger.warn('⚠️ Using the Android browser is experimental and may lead to unexpected behavior. Use at your own risk.');
    }
    const syncDisabled = PROCESSABLE_HISTORY_TYPES.map(syncType => config.shouldSyncHistoryMessage({ syncType })).filter(x => x === false)
        .length === PROCESSABLE_HISTORY_TYPES.length;
    if (syncDisabled) {
        logger.warn('⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS');
    }
    const url = new URL(waWebSocketUrl);
    if (config.mobile || url.protocol === 'tcp:') {
        throw new Boom('Mobile API is not supported anymore', { statusCode: DisconnectReason.loggedOut });
    }
    const route = authState?.creds?.routingInfo;
    if (url.href === 'wss://web.whatsapp.com/ws/chat' && Buffer.isBuffer(route) && route.length) {
        url.searchParams.set('ED', route.toString('base64url'));
    }
    /** ephemeral key pair used to encrypt/decrypt communication. Unique for each connection */
    const ephemeralKeyPair = Curve.generateKeyPair();
    /** WA noise protocol wrapper */
    const noise = makeNoiseHandler({
        keyPair: ephemeralKeyPair,
        NOISE_HEADER: NOISE_WA_HEADER,
        logger,
        routingInfo: authState?.creds?.routingInfo
    });
    const ws = new WebSocketClient(url, config);
    ws.connect();
    const sendPromise = promisify(ws.send);
    /** send a raw buffer */
    const sendRawMessage = async (data) => {
        if (!ws.isOpen) {
            throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed });
        }
        const bytes = noise.encodeFrame(data);
        await promiseTimeout(connectTimeoutMs, async (resolve, reject) => {
            try {
                await sendPromise.call(ws, bytes);
                resolve();
            }
            catch (error) {
                reject(error);
            }
        });
    };
    /** send a binary node */
    // Opt-in call-stanza research logger (observer only, never acks/mutates).
    const callStanzaLogger = createCallStanzaLogger(
        config.callStanzaLogger && typeof config.callStanzaLogger === 'object' && !config.callStanzaLogger.logger
            ? { ...config.callStanzaLogger, logger }
            : config.callStanzaLogger === true ? { enabled: true, logger } : config.callStanzaLogger
    );
    const setCallStanzaLogger = (next) => {
        if (next && typeof next === 'object' && !next.logger && next.enabled !== false)
            next = { ...next, logger };
        else if (next === true)
            next = { enabled: true, logger };
        callStanzaLogger.configure(next);
        return callStanzaLogger.stats();
    };
    const sendNode = (frame) => {
        callStanzaLogger.log('out', frame);
        // Opt-in stanzaSizeMonitor hook (shared ev object survives the
        // socket-layer spreads); observer only, never blocks sending.
        try { ev.__yowtechStanzaMonitor?.(frame, 'out'); } catch { }
        if (logger.level === 'trace' && frame?.tag !== 'call') {
            // <call> frames carry encrypted call keys; the opt-in call-stanza
            // logger above is the redacted path for them.
            logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' });
        }
        const buff = encodeBinaryNode(frame);
        return sendRawMessage(buff);
    };
    /**
     * Wait for a message with a certain tag to be received
     * @param msgId the message tag to await
     * @param timeoutMs timeout after which the promise will reject
     */
    const waitForMessage = async (msgId, timeoutMs = defaultQueryTimeoutMs) => {
        let onRecv;
        let onErr;
        try {
            const result = await promiseTimeout(timeoutMs, (resolve, reject) => {
                onRecv = data => {
                    resolve(data);
                };
                onErr = err => {
                    reject(err ||
                        new Boom('Connection Closed', {
                            statusCode: DisconnectReason.connectionClosed
                        }));
                };
                ws.on(`TAG:${msgId}`, onRecv);
                ws.on('close', onErr);
                ws.on('error', onErr);
                return () => reject(new Boom('Query Cancelled'));
            });
            return result;
        }
        catch (error) {
            // Catch timeout and return undefined instead of throwing
            if (error instanceof Boom && error.output?.statusCode === DisconnectReason.timedOut) {
                logger?.warn?.({ msgId }, 'timed out waiting for message');
                return undefined;
            }
            throw error;
        }
        finally {
            if (onRecv)
                ws.off(`TAG:${msgId}`, onRecv);
            if (onErr) {
                ws.off('close', onErr);
                ws.off('error', onErr);
            }
        }
    };
    /** send a query, and wait for its response. auto-generates message ID if not provided */
    const query = async (node, timeoutMs) => {
        if (!node.attrs.id) {
            node.attrs.id = generateMessageTag();
        }
        const msgId = node.attrs.id;
        const result = await promiseTimeout(timeoutMs, async (resolve, reject) => {
            const result = waitForMessage(msgId, timeoutMs).catch(reject);
            sendNode(node)
                .then(async () => resolve(await result))
                .catch(reject);
        });
        if (result && 'tag' in result) {
            if (node.tag === 'call')
                callStanzaLogger.log('in', result, { queryResponse: true });
            assertNodeErrorFree(result);
        }
        return result;
    };
    // Validate current key-bundle on server; on failure, trigger pre-key upload and rethrow
    const digestKeyBundle = async () => {
        const res = await query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'encrypt' },
            content: [{ tag: 'digest', attrs: {} }]
        });
        const digestNode = getBinaryNodeChild(res, 'digest');
        if (!digestNode) {
            await uploadPreKeys();
            throw new Error('encrypt/get digest returned no digest node');
        }
    };
    // Rotate our signed pre-key on server; on failure, run digest as fallback and rethrow
    const rotateSignedPreKey = async () => {
        const newId = (creds.signedPreKey.keyId || 0) + 1;
        const skey = await signedKeyPair(creds.signedIdentityKey, newId);
        await query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'encrypt' },
            content: [
                {
                    tag: 'rotate',
                    attrs: {},
                    content: [xmppSignedPreKey(skey)]
                }
            ]
        });
        // Persist new signed pre-key in creds
        ev.emit('creds.update', { signedPreKey: skey });
    };
    const executeUSyncQuery = async (usyncQuery) => {
        if (usyncQuery.protocols.length === 0) {
            throw new Boom('USyncQuery must have at least one protocol');
        }
        // todo: validate users, throw WARNING on no valid users
        // variable below has only validated users
        const validUsers = usyncQuery.users;
        const userNodes = validUsers.map(user => {
            return {
                tag: 'user',
                attrs: {
                    jid: !user.phone ? user.id : undefined
                },
                content: usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
            };
        });
        const listNode = {
            tag: 'list',
            attrs: {},
            content: userNodes
        };
        const queryNode = {
            tag: 'query',
            attrs: {},
            content: usyncQuery.protocols.map(a => a.getQueryElement())
        };
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'usync'
            },
            content: [
                {
                    tag: 'usync',
                    attrs: {
                        context: usyncQuery.context,
                        mode: usyncQuery.mode,
                        sid: generateMessageTag(),
                        last: 'true',
                        index: '0'
                    },
                    content: [queryNode, listNode]
                }
            ]
        };
        const result = await query(iq);
        return usyncQuery.parseUSyncQueryResult(result);
    };
    const onWhatsApp = async (...phoneNumber) => {
        let usyncQuery = new USyncQuery();
        let contactEnabled = false;
        for (const jid of phoneNumber) {
            if (isLidUser(jid)) {
                logger?.warn('LIDs are not supported with onWhatsApp');
                continue;
            }
            else {
                if (!contactEnabled) {
                    contactEnabled = true;
                    usyncQuery = usyncQuery.withContactProtocol();
                }
                const phone = `+${jid.replace('+', '').split('@')[0]?.split(':')[0]}`;
                usyncQuery.withUser(new USyncUser().withPhone(phone));
            }
        }
        if (usyncQuery.users.length === 0) {
            return []; // return early without forcing an empty query
        }
        const results = await executeUSyncQuery(usyncQuery);
        if (results) {
            return results.list.filter(a => !!a.contact).map(({ contact, id }) => ({ jid: id, exists: contact }));
        }
    };
    const pnFromLIDUSync = async (jids) => {
        const usyncQuery = new USyncQuery().withLIDProtocol().withContext('background');
        for (const jid of jids) {
            if (isLidUser(jid)) {
                logger?.warn('LID user found in LID fetch call');
                continue;
            }
            else {
                usyncQuery.withUser(new USyncUser().withId(jid));
            }
        }
        if (usyncQuery.users.length === 0) {
            return []; // return early without forcing an empty query
        }
        const results = await executeUSyncQuery(usyncQuery);
        if (results) {
            return results.list.filter(a => !!a.lid).map(({ lid, id }) => ({ pn: id, lid: lid }));
        }
        return [];
    };
    const ev = makeEventBuffer(logger);
    const { creds } = authState;
    // add transaction capability
    const keys = addTransactionCapability(authState.keys, logger, transactionOpts);
    const signalRepository = makeSignalRepository({ creds, keys }, logger, pnFromLIDUSync);
    let lastDateRecv;
    let epoch = 1;
    let keepAliveReq;
    let keepAliveGeneration = 0;
    let qrTimer;
    let closed = false;
    let connectionOpen = false;
    const socketEndHandlers = [];
    // Work that must not be dropped by end() -> ev.destroy(): message
    // handling mid-decrypt / mid key-store (upstream #3591). Layers
    // above register via trackInFlight; end() drains with a deadline.
    const inFlight = createInFlightRegistry({ logger });
    const trackInFlight = (work, label) => inFlight.track(work, label);
    let didStartBuffer = false;
    // Buffered events were already acked, so the server will not send them
    // again on the next connection; release them before reporting close
    // (upstream WhiskeySockets/Baileys #3317).
    const releaseBufferedEvents = () => {
        if (!didStartBuffer) {
            return;
        }
        didStartBuffer = false;
        try {
            ev.flush();
        }
        catch (err) {
            // a listener threw; the close still has to be reported
            logger.error({ err }, 'error in releasing buffered events');
        }
    };
    /** log & process any unexpected errors */
    const onUnexpectedError = (err, msg) => {
        logger.error({ err }, `unexpected error in '${msg}'`);
    };
    /** await the next incoming message */
    const awaitNextMessage = async (sendMsg) => {
        if (!ws.isOpen) {
            throw new Boom('Connection Closed', {
                statusCode: DisconnectReason.connectionClosed
            });
        }
        let onOpen;
        let onClose;
        const result = promiseTimeout(connectTimeoutMs, (resolve, reject) => {
            onOpen = resolve;
            onClose = mapWebSocketError(reject);
            ws.on('frame', onOpen);
            ws.on('close', onClose);
            ws.on('error', onClose);
        }).finally(() => {
            ws.off('frame', onOpen);
            ws.off('close', onClose);
            ws.off('error', onClose);
        });
        if (sendMsg) {
            sendRawMessage(sendMsg).catch(onClose);
        }
        return result;
    };
    /** connection handshake */
    const validateConnection = async () => {
        let helloMsg = {
            clientHello: { ephemeral: ephemeralKeyPair.public }
        };
        helloMsg = proto.HandshakeMessage.fromObject(helloMsg);
        logger.info({ browser, helloMsg }, 'connected to WA');
        const init = proto.HandshakeMessage.encode(helloMsg).finish();
        const result = await awaitNextMessage(init);
        const handshake = proto.HandshakeMessage.decode(result);
        logger.trace({ handshake }, 'handshake recv from WA');
        const keyEnc = noise.processHandshake(handshake, creds.noiseKey);
        let node;
        if (!creds.me) {
            node = generateRegistrationNode(creds, config);
            logger.info({ node }, 'not logged in, attempting registration...');
        }
        else {
            node = generateLoginNode(creds.me.id, config);
            logger.info({ node }, 'logging in...');
        }
        const payloadEnc = noise.encrypt(proto.ClientPayload.encode(node).finish());
        await sendRawMessage(proto.HandshakeMessage.encode({
            clientFinish: {
                static: keyEnc,
                payload: payloadEnc
            }
        }).finish());
        await noise.finishInit();
        startKeepAliveRequest();
    };
    const getAvailablePreKeysOnServer = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                id: generateMessageTag(),
                xmlns: 'encrypt',
                type: 'get',
                to: S_WHATSAPP_NET
            },
            content: [{ tag: 'count', attrs: {} }]
        });
        const countChild = getBinaryNodeChild(result, 'count');
        return +countChild.attrs.value;
    };
    // WAWeb has no time throttle here; the server drives uploads via PreKeyLow notifications.
    let uploadPreKeysPromise = null;
    // Marker for a pre-key check/upload that could not finish at login:
    // retried after a delay, bounded attempts (upstream #3450), cleared
    // on end(). Defined below once the check function exists.
    let pendingPreKeyUpload = null;
    /** generates and uploads a set of pre-keys to the server */
    const uploadPreKeys = async (count = MIN_PREKEY_COUNT) => {
        if (uploadPreKeysPromise) {
            logger.debug('Pre-key upload already in progress, waiting for completion');
            await withTimeout(uploadPreKeysPromise, UPLOAD_TIMEOUT, new Boom('Pre-key upload timeout', { statusCode: 408 }));
            return;
        }
        const deadline = Date.now() + UPLOAD_TIMEOUT;
        const uploadLogic = async (retryCount) => {
            logger.info({ count, retryCount }, 'uploading pre-keys');
            // Generate and save pre-keys atomically (prevents ID collisions on retry)
            const node = await keys.transaction(async () => {
                logger.debug({ requestedCount: count }, 'generating pre-keys with requested count');
                const { update, node } = await getNextPreKeysNode({ creds, keys }, count);
                // Update credentials immediately to prevent duplicate IDs on retry
                ev.emit('creds.update', update);
                return node;
            }, creds?.me?.id || 'upload-pre-keys');
            // Upload to server (outside transaction, can fail without affecting local keys)
            try {
                await query(node);
                logger.info({ count }, 'uploaded pre-keys successfully');
            }
            catch (uploadError) {
                logger.error({ uploadError: uploadError.toString(), count }, 'Failed to upload pre-keys to server');
                // Recurse into uploadLogic; calling uploadPreKeys would await its own in-flight promise.
                // Never retry past the upload deadline (#3450): a timed-out
                // upload must not keep retrying in the background.
                if (retryCount < 3 && Date.now() < deadline) {
                    const backoffDelay = Math.min(1000 * Math.pow(2, retryCount), 10000);
                    logger.info(`Retrying pre-key upload in ${backoffDelay}ms`);
                    await new Promise(resolve => setTimeout(resolve, backoffDelay));
                    return uploadLogic(retryCount + 1);
                }
                throw uploadError;
            }
        };
        // Timeout protection for the caller, but the in-flight promise
        // is retained until the logic actually settles (#3450): clearing
        // it on timeout let the next caller start a second, parallel
        // upload while the first was still retrying in the background.
        const promise = uploadLogic(0);
        uploadPreKeysPromise = promise;
        const clearIfCurrent = () => {
            if (uploadPreKeysPromise === promise) {
                uploadPreKeysPromise = null;
            }
        };
        promise.then(clearIfCurrent, clearIfCurrent);
        try {
            await withTimeout(promise, UPLOAD_TIMEOUT, new Boom('Pre-key upload timeout', { statusCode: 408 }));
        }
        catch (error) {
            if (error?.output?.statusCode === 408) {
                pendingPreKeyUpload?.schedule();
            }
            throw error;
        }
    };
    const verifyCurrentPreKeyExists = async () => {
        const currentPreKeyId = creds.nextPreKeyId - 1;
        if (currentPreKeyId <= 0) {
            return { exists: false, currentPreKeyId: 0 };
        }
        const preKeys = await keys.get('pre-key', [currentPreKeyId.toString()]);
        const exists = !!preKeys[currentPreKeyId.toString()];
        return { exists, currentPreKeyId };
    };
    const checkAndUploadPreKeys = async () => {
        let count = 0;
        const preKeyCount = await getAvailablePreKeysOnServer();
        if (preKeyCount === 0)
            count = INITIAL_PREKEY_COUNT;
        else
            count = MIN_PREKEY_COUNT;
        const { exists: currentPreKeyExists, currentPreKeyId } = await verifyCurrentPreKeyExists();
        logger.info(`${preKeyCount} pre-keys found on server`);
        logger.info(`Current prekey ID: ${currentPreKeyId}, exists in storage: ${currentPreKeyExists}`);
        const lowServerCount = preKeyCount <= count;
        const missingCurrentPreKey = !currentPreKeyExists && currentPreKeyId > 0;
        const shouldUpload = lowServerCount || missingCurrentPreKey;
        if (shouldUpload) {
            const reasons = [];
            if (lowServerCount)
                reasons.push(`server count low (${preKeyCount})`);
            if (missingCurrentPreKey)
                reasons.push(`current prekey ${currentPreKeyId} missing from storage`);
            logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`);
            await uploadPreKeys(count);
        }
        else {
            logger.info(`PreKey validation passed - Server: ${preKeyCount}, Current prekey ${currentPreKeyId} exists`);
        }
    };
    let preKeyCheckPromise = null;
    pendingPreKeyUpload = createPendingRetry({
        run: () => uploadPreKeysToServerIfRequired({ fromPendingRetry: true }),
        maxAttempts: 3,
        delaysMs: [30000, 60000, 120000],
        logger,
        label: 'pendingPreKeyUpload'
    });
    const uploadPreKeysToServerIfRequired = async ({ fromPendingRetry = false } = {}) => {
        // Cap the login-time check at 60s (#3450) so a hung count query
        // cannot stall connection open indefinitely; on cap/failure the
        // pending marker retries later with a delay, bounded attempts.
        if (!preKeyCheckPromise) {
            const promise = checkAndUploadPreKeys();
            preKeyCheckPromise = promise;
            const clearIfCurrent = () => {
                if (preKeyCheckPromise === promise) {
                    preKeyCheckPromise = null;
                }
            };
            promise.then(clearIfCurrent, clearIfCurrent);
        }
        try {
            await withTimeout(preKeyCheckPromise, config.preKeyLoginCheckTimeoutMs ?? 60000, new Boom('Pre-key login check timeout', { statusCode: 408 }));
            pendingPreKeyUpload.clear();
        }
        catch (error) {
            logger.error({ error }, 'Failed to check/upload pre-keys during initialization');
            if (fromPendingRetry) {
                // Let the marker reschedule (bounded attempts) instead
                // of scheduling from inside its own run.
                throw error;
            }
            pendingPreKeyUpload.schedule();
            // Don't throw - allow connection to continue even if pre-key check fails
        }
    };
    const onMessageReceived = async (data) => {
        await noise.decodeFrame(data, frame => {
            // reset ping timeout
            lastDateRecv = new Date();
            let anyTriggered = false;
            anyTriggered = ws.emit('frame', frame);
            if (!(frame instanceof Uint8Array)) {
                try { ev.__yowtechStanzaMonitor?.(frame, 'in'); } catch { }
            }
            // if it's a binary node
            if (!(frame instanceof Uint8Array)) {
                const msgId = frame.attrs.id;
                if (logger.level === 'trace') {
                    logger.trace({ xml: binaryNodeToString(frame), msg: 'recv xml' });
                }
                /* Check if this is a response to a message we sent */
                anyTriggered = ws.emit(`${DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered;
                /* Check if this is a response to a message we are expecting */
                const l0 = frame.tag;
                const l1 = frame.attrs || {};
                const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : '';
                for (const key of Object.keys(l1)) {
                    anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered;
                    anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered;
                    anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered;
                }
                anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered;
                anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered;
                if (!anyTriggered && logger.level === 'debug') {
                    logger.debug({ unhandled: true, msgId, fromMe: false, frame }, 'communication recv');
                }
            }
        });
    };
    const end = async (error) => {
        if (closed) {
            logger.trace({ trace: error?.stack }, 'connection already closed');
            return;
        }
        closed = true;
        connectionOpen = false;
        logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed');
        keepAliveGeneration++;
        clearInterval(keepAliveReq);
        clearTimeout(qrTimer);
        pendingPreKeyUpload?.clear();
        ws.removeAllListeners('close');
        ws.removeAllListeners('open');
        ws.removeAllListeners('message');
        // Drain in-flight message handling before closing anything it
        // needs (#3591): a message mid-decrypt / mid key-store used to
        // lose its emit (and possibly its key mutation) when ev was
        // destroyed under it. Draining while ws is still open also lets
        // its receipt/ack actually answer before close (#3558). Hard
        // deadline so a wedged handler cannot hang shutdown forever.
        await inFlight.drain(config.inFlightDrainDeadlineMs ?? IN_FLIGHT_DRAIN_DEADLINE_MS);
        signalRepository.close?.();
        if (!ws.isClosed && !ws.isClosing) {
            try {
                await ws.close();
            }
            catch { }
        }
        for (const handler of socketEndHandlers) {
            try {
                await handler(error);
            }
            catch (err) {
                logger.error({ err }, 'error in socket end handler');
            }
        }
        releaseBufferedEvents();
        ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: {
                error,
                date: new Date()
            }
        });
        ev.removeAllListeners('connection.update');
        ev.destroy();
    };
    const waitForSocketOpen = async () => {
        if (ws.isOpen) {
            return;
        }
        if (ws.isClosed || ws.isClosing) {
            throw new Boom('Connection Closed', { statusCode: DisconnectReason.connectionClosed });
        }
        let onOpen;
        let onClose;
        await new Promise((resolve, reject) => {
            onOpen = () => resolve(undefined);
            onClose = mapWebSocketError(reject);
            ws.on('open', onOpen);
            ws.on('close', onClose);
            ws.on('error', onClose);
        }).finally(() => {
            ws.off('open', onOpen);
            ws.off('close', onClose);
            ws.off('error', onClose);
        });
    };
    const startKeepAliveRequest = () => {
        clearInterval(keepAliveReq);
        const generation = ++keepAliveGeneration;
        keepAliveReq = setInterval(() => {
            if (!lastDateRecv) {
                lastDateRecv = new Date();
            }
            const diff = Date.now() - lastDateRecv.getTime();
            /*
                check if it's been a suspicious amount of time since the server responded with our last seen
                it could be that the network is down
            */
            if (diff > keepAliveIntervalMs + 5000) {
                void end(new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost }));
            }
            else if (ws.isOpen) {
                // A ping that fails to send or goes unanswered means the
                // connection is dead even if other frames keep arriving.
                // Any reply (result or error) proves it is alive, so wait
                // for the stanza directly instead of query(), which throws
                // on error replies. waitForMessage resolves undefined on
                // timeout locally, so treat that as failure too.
                const id = generateMessageTag();
                const ping = {
                    tag: 'iq',
                    attrs: {
                        id,
                        to: S_WHATSAPP_NET,
                        type: 'get',
                        xmlns: 'w:p'
                    },
                    content: [{ tag: 'ping', attrs: {} }]
                };
                Promise.all([waitForMessage(id, keepAliveIntervalMs + 5000), sendNode(ping)])
                    .then(([result]) => {
                    if (!result) {
                        throw new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost });
                    }
                })
                    .catch(err => {
                    logger.error({ trace: err.stack }, 'error in sending keep alive');
                    if (generation === keepAliveGeneration && !closed) {
                        void end(new Boom('Connection was lost', { statusCode: DisconnectReason.connectionLost }));
                    }
                });
            }
            else {
                logger.warn('keep alive called when WS not open');
            }
        }, keepAliveIntervalMs);
    };
    /** i have no idea why this exists. pls enlighten me */
    const sendPassiveIq = (tag) => query({
        tag: 'iq',
        attrs: {
            to: S_WHATSAPP_NET,
            xmlns: 'passive',
            type: 'set'
        },
        content: [{ tag, attrs: {} }]
    });
    /** logout & invalidate connection */
    const logout = async (msg) => {
        const jid = authState.creds.me?.id;
        if (jid) {
            await sendNode({
                tag: 'iq',
                attrs: {
                    to: S_WHATSAPP_NET,
                    type: 'set',
                    id: generateMessageTag(),
                    xmlns: 'md'
                },
                content: [
                    {
                        tag: 'remove-companion-device',
                        attrs: {
                            jid,
                            reason: 'user_initiated'
                        }
                    }
                ]
            });
        }
        void end(new Boom(msg || 'Intentional Logout', { statusCode: DisconnectReason.loggedOut }));
    };
    const requestPairingCode = async (phoneNumber, customPairingCode) => {
        const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5));
        if (customPairingCode && customPairingCode?.length !== 8) {
            throw new Error('Custom pairing code must be exactly 8 chars');
        }
        authState.creds.pairingCode = pairingCode;
        authState.creds.me = {
            id: jidEncode(phoneNumber, 's.whatsapp.net'),
            name: '~'
        };
        ev.emit('creds.update', authState.creds);
        await sendNode({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                id: generateMessageTag(),
                xmlns: 'md'
            },
            content: [
                {
                    tag: 'link_code_companion_reg',
                    attrs: {
                        jid: authState.creds.me.id,
                        stage: 'companion_hello',
                        should_show_push_notification: 'true'
                    },
                    content: [
                        {
                            tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
                            attrs: {},
                            content: await generatePairingKey()
                        },
                        {
                            tag: 'companion_server_auth_key_pub',
                            attrs: {},
                            content: authState.creds.noiseKey.public
                        },
                        {
                            tag: 'companion_platform_id',
                            attrs: {},
                            content: getPairingCodePlatform(browser).id
                        },
                        {
                            tag: 'companion_platform_display',
                            attrs: {},
                            content: getPairingCodePlatform(browser).display
                        },
                        {
                            tag: 'link_code_pairing_nonce',
                            attrs: {},
                            content: '0'
                        }
                    ]
                }
            ]
        });
        return authState.creds.pairingCode;
    };
    async function generatePairingKey() {
        const salt = randomBytes(32);
        const randomIv = randomBytes(16);
        const key = await derivePairingCodeKey(authState.creds.pairingCode, salt);
        const ciphered = aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv);
        return Buffer.concat([salt, randomIv, ciphered]);
    }
    const sendWAMBuffer = (wamBuffer) => {
        return query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                id: generateMessageTag(),
                xmlns: 'w:stats'
            },
            content: [
                {
                    tag: 'add',
                    attrs: { t: Math.round(Date.now() / 1000) + '' },
                    content: wamBuffer
                }
            ]
        });
    };
    ws.on('message', onMessageReceived);
    ws.on('open', async () => {
        try {
            await validateConnection();
        }
        catch (err) {
            logger.error({ err }, 'error in validating connection');
            void end(err);
        }
    });
    ws.on('error', mapWebSocketError(end));
    ws.on('close', () => void end(new Boom('Connection Terminated', { statusCode: DisconnectReason.connectionClosed })));
    // the server terminated the connection
    ws.on('CB:xmlstreamend', () => void end(new Boom('Connection Terminated by Server', { statusCode: DisconnectReason.connectionClosed })));
    // Answer server-initiated pings; unanswered server pings cause
    // <stream:error><ping/></stream:error> kicks (upstream #3310).
    ws.on('CB:iq,xmlns:urn:xmpp:ping', async (stanza) => {
        if (stanza.attrs.type !== 'get') {
            return;
        }
        await sendNode({
            tag: 'iq',
            attrs: {
                to: stanza.attrs.from || S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id || generateMessageTag()
            }
        }).catch(err => {
            logger.warn({ err, id: stanza.attrs.id }, 'failed to reply to server ping');
        });
    });
    // QR gen
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id
            }
        };
        await sendNode(iq);
        const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
        const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
        const advB64 = creds.advSecretKey;
        let qrMs = qrTimeout || 60000; // time to let a QR live
        const genPairQR = () => {
            if (!ws.isOpen) {
                return;
            }
            const refNode = refNodes.shift();
            if (!refNode) {
                void end(new Boom('QR refs attempts ended', { statusCode: DisconnectReason.timedOut }));
                return;
            }
            const ref = refNode.content.toString('utf-8');
            const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);
            ev.emit('connection.update', { qr });
            qrTimer = setTimeout(genPairQR, qrMs);
            qrMs = qrTimeout || 20000; // shorter subsequent qrs
        };
        genPairQR();
    });
    // device paired for the first time
    // if device pairs successfully, the server asks to restart the connection
    ws.on('CB:iq,,pair-success', async (stanza) => {
        logger.debug('pair success recv');
        try {
            updateServerTimeOffset(stanza);
            const { reply, creds: updatedCreds } = configureSuccessfulPairing(stanza, creds);
            logger.info({ me: updatedCreds.me, platform: updatedCreds.platform }, 'pairing configured successfully, expect to restart the connection...');
            ev.emit('creds.update', updatedCreds);
            ev.emit('connection.update', { isNewLogin: true, qr: undefined });
            await sendNode(reply);
            void sendUnifiedSession();
        }
        catch (error) {
            logger.info({ trace: error.stack }, 'error in pairing');
            void end(error);
        }
    });
    // login complete
    ws.on('CB:success', async (node) => {
        try {
            updateServerTimeOffset(node);
            await uploadPreKeysToServerIfRequired();
            await sendPassiveIq('active');
            // After successful login, validate our key-bundle against server
            try {
                await digestKeyBundle();
            }
            catch (e) {
                logger.warn({ e }, 'failed to run digest after login');
            }
        }
        catch (err) {
            logger.warn({ err }, 'failed to send initial passive iq');
        }
        logger.info('opened connection to WA');
        clearTimeout(qrTimer); // will never happen in all likelyhood -- but just in case WA sends success on first try
        ev.emit('creds.update', { me: { ...authState.creds.me, lid: node.attrs.lid } });
        connectionOpen = true;
        ev.emit('connection.update', { connection: 'open' });
        void sendUnifiedSession();
        if (node.attrs.lid && authState.creds.me?.id) {
            const myLID = node.attrs.lid;
            process.nextTick(async () => {
                try {
                    const myPN = authState.creds.me.id;
                    // Store our own LID-PN mapping
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }]);
                    // Create device list for our own user (needed for bulk migration)
                    const { user, device } = jidDecode(myPN);
                    await authState.keys.set({
                        'device-list': {
                            [user]: [device?.toString() || '0']
                        }
                    });
                    // migrate our own session
                    await signalRepository.migrateSession(myPN, myLID);
                    logger.info({ myPN, myLID }, 'Own LID session created successfully');
                }
                catch (error) {
                    logger.error({ error, lid: myLID }, 'Failed to create own LID session');
                }
            });
        }
    });
    ws.on('CB:stream:error', (node) => {
        const [reasonNode] = getAllBinaryNodeChildren(node);
        logger.error({ reasonNode, fullErrorNode: node }, 'stream errored out');
        const { reason, statusCode } = getErrorCodeFromStreamError(node);
        void end(new Boom(`Stream Errored (${reason})`, { statusCode, data: reasonNode || node }));
    });
    // stream fail, possible logout
    ws.on('CB:failure', (node) => {
        const reason = +(node.attrs.reason || 500);
        void end(new Boom('Connection Failure', { statusCode: reason, data: node.attrs }));
    });
    ws.on('CB:ib,,downgrade_webclient', () => {
        void end(new Boom('Multi-device beta not joined', { statusCode: DisconnectReason.multideviceMismatch }));
    });
    ws.on('CB:ib,,offline_preview', async (node) => {
        logger.info({ offlinePreview: node.attrs }, 'offline preview received');
        await sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
    });
    ws.on('CB:ib,,edge_routing', (node) => {
        const edgeRoutingNode = getBinaryNodeChild(node, 'edge_routing');
        const routingInfo = getBinaryNodeChild(edgeRoutingNode, 'routing_info');
        if (routingInfo?.content) {
            authState.creds.routingInfo = Buffer.from(routingInfo?.content);
            ev.emit('creds.update', authState.creds);
        }
    });
    process.nextTick(() => {
        if (creds.me?.id) {
            // start buffering important events
            // if we're logged in
            ev.buffer();
            didStartBuffer = true;
        }
        ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined });
    });
    // called when all offline notifs are handled
    ws.on('CB:ib,,offline', (node) => {
        const child = getBinaryNodeChild(node, 'offline');
        const offlineNotifs = +(child?.attrs.count || 0);
        logger.info(`handled ${offlineNotifs} offline messages/notifications`);
        if (didStartBuffer) {
            didStartBuffer = false;
            ev.flush();
            logger.trace('flushed events for initial buffer');
        }
        ev.emit('connection.update', { receivedPendingNotifications: true });
    });
    // update credentials when required
    ev.on('creds.update', update => {
        const name = update.me?.name;
        // if name has just been received
        if (name && creds.me?.name !== name) {
            logger.debug({ name }, 'updated pushName');
            sendNode({
                tag: 'presence',
                attrs: { name: name }
            }).catch(err => {
                logger.warn({ trace: err.stack }, 'error in sending presence update on name change');
            });
        }
        Object.assign(creds, update);
    });
    const updateServerTimeOffset = ({ attrs }) => {
        const tValue = attrs?.t;
        if (!tValue) {
            return;
        }
        const parsed = Number(tValue);
        if (Number.isNaN(parsed) || parsed <= 0) {
            return;
        }
        const localMs = Date.now();
        serverTimeOffsetMs = parsed * 1000 - localMs;
        logger.debug({ offset: serverTimeOffsetMs }, 'calculated server time offset');
    };
    const getUnifiedSessionId = () => {
        const offsetMs = 3 * TimeMs.Day;
        const now = Date.now() + serverTimeOffsetMs;
        const id = (now + offsetMs) % TimeMs.Week;
        return id.toString();
    };
    const sendUnifiedSession = async () => {
        if (!ws.isOpen) {
            return;
        }
        const node = {
            tag: 'ib',
            attrs: {},
            content: [
                {
                    tag: 'unified_session',
                    attrs: {
                        id: getUnifiedSessionId()
                    }
                }
            ]
        };
        try {
            await sendNode(node);
        }
        catch (error) {
            logger.debug({ error }, 'failed to send unified_session telemetry');
        }
    };
    const registerSocketEndHandler = (handler) => {
        socketEndHandlers.push(handler);
    };
    /**
     * Fetches your account's standing when it comes to restrictions.
     * @returns Returns the state of the restrictions.
     */
    const fetchAccountReachoutTimelock = async () => {
        const queryResult = await executeWMexQuery({}, QueryIds.REACHOUT_TIMELOCK, XWAPaths.xwa2_fetch_account_reachout_timelock, query, generateMessageTag);
        const result = {
            isActive: !!queryResult?.is_active,
            timeEnforcementEnds: queryResult?.time_enforcement_ends && queryResult?.time_enforcement_ends !== '0'
                ? new Date(parseInt(queryResult.time_enforcement_ends, 10) * 1000)
                : undefined,
            enforcementType: queryResult?.enforcement_type ?? ReachoutTimelockEnforcementType.DEFAULT
        };
        ev.emit('connection.update', { reachoutTimeLock: result });
        return result;
    };
    /**
     * Fetches your account's new chat limits.
     * @returns Returns the quota and the usage.
     */
    const fetchNewChatMessageCap = async () => {
        return executeWMexQuery({ input: { type: 'INDIVIDUAL_NEW_CHAT_MSG' } }, QueryIds.MESSAGE_CAPPING_INFO, XWAPaths.xwa2_message_capping_info, query, generateMessageTag);
    };
    return {
        type: 'md',
        ws,
        ev,
        authState: { creds, keys },
        signalRepository,
        get user() {
            return authState.creds.me;
        },
        generateMessageTag,
        query,
        waitForMessage,
        waitForSocketOpen,
        sendRawMessage,
        sendNode,
        logger,
        callStanzaLogger,
        setCallStanzaLogger,
        getCallStanzaLog: () => callStanzaLogger.entries(),
        clearCallStanzaLog: () => callStanzaLogger.clear(),
        logout,
        end,
        registerSocketEndHandler,
        trackInFlight,
        onUnexpectedError,
        uploadPreKeys,
        uploadPreKeysToServerIfRequired,
        digestKeyBundle,
        rotateSignedPreKey,
        requestPairingCode,
        updateServerTimeOffset,
        sendUnifiedSession,
        wamBuffer: publicWAMBuffer,
        /** Waits for the connection to WA to reach a state */
        waitForConnectionUpdate: bindWaitForConnectionUpdate(ev),
        sendWAMBuffer,
        executeUSyncQuery,
        onWhatsApp,
        fetchAccountReachoutTimelock,
        fetchNewChatMessageCap,
        /** Connection status for calling plugins (baileys-voip host contract): 'open' only after login completes. */
        getStatus: () => closed ? 'closed' : connectionOpen ? 'open' : 'connecting'
    };
};
/**
 * map the websocket error to the right type
 * so it can be retried by the caller
 * */
function mapWebSocketError(handler) {
    return (error) => {
        handler(new Boom(`WebSocket Error (${error?.message})`, { statusCode: getCodeFromWSError(error), data: error }));
    };
}
//# sourceMappingURL=socket.js.map