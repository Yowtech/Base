import { LRUCache } from 'lru-cache';
import { isJidGroup } from '../WABinary/index.js';
/** Number of sent messages to cache in memory for handling retry receipts */
const RECENT_MESSAGES_SIZE = 1024;
const MESSAGE_KEY_SEPARATOR = '\u0000';
/** Timeout for session recreation - 1 hour */
const RECREATE_SESSION_TIMEOUT = 60 * 60 * 1000; // 1 hour in milliseconds
const PHONE_REQUEST_DELAY = 3000;
const MAX_RETRY_COUNTERS = 4096;
const MAX_SESSION_RECREATE_HISTORY = 1024;
const MAX_PENDING_PHONE_REQUESTS = 1024;
const SESSION_RECREATE_MIN_INTERVAL_MS = 30 * 1000;
const SESSION_RECREATE_GLOBAL_LIMIT = 30;
const SESSION_RECREATE_GLOBAL_WINDOW_MS = 60 * 1000;
// Retry reason codes matching WhatsApp Web's Signal error codes.
export var RetryReason;
(function (RetryReason) {
    RetryReason[RetryReason["UnknownError"] = 0] = "UnknownError";
    RetryReason[RetryReason["SignalErrorNoSession"] = 1] = "SignalErrorNoSession";
    RetryReason[RetryReason["SignalErrorInvalidKey"] = 2] = "SignalErrorInvalidKey";
    RetryReason[RetryReason["SignalErrorInvalidKeyId"] = 3] = "SignalErrorInvalidKeyId";
    /** MAC verification failed - most common cause of decryption failures */
    RetryReason[RetryReason["SignalErrorInvalidMessage"] = 4] = "SignalErrorInvalidMessage";
    RetryReason[RetryReason["SignalErrorInvalidSignature"] = 5] = "SignalErrorInvalidSignature";
    RetryReason[RetryReason["SignalErrorFutureMessage"] = 6] = "SignalErrorFutureMessage";
    /** Explicit MAC failure - session is definitely out of sync */
    RetryReason[RetryReason["SignalErrorBadMac"] = 7] = "SignalErrorBadMac";
    RetryReason[RetryReason["SignalErrorInvalidSession"] = 8] = "SignalErrorInvalidSession";
    RetryReason[RetryReason["SignalErrorInvalidMsgKey"] = 9] = "SignalErrorInvalidMsgKey";
    RetryReason[RetryReason["BadBroadcastEphemeralSetting"] = 10] = "BadBroadcastEphemeralSetting";
    RetryReason[RetryReason["UnknownCompanionNoPrekey"] = 11] = "UnknownCompanionNoPrekey";
    RetryReason[RetryReason["AdvFailure"] = 12] = "AdvFailure";
    RetryReason[RetryReason["StatusRevokeDelay"] = 13] = "StatusRevokeDelay";
})(RetryReason || (RetryReason = {}));
/** Error codes that indicate a MAC failure and require immediate session recreation */
const MAC_ERROR_CODES = new Set([RetryReason.SignalErrorInvalidMessage, RetryReason.SignalErrorBadMac]);
export class MessageRetryManager {
    constructor(logger, maxMsgRetryCount, options = {}) {
        this.options = options || {};
        this.logger = logger;
        this.recentMessagesMap = new LRUCache({
            max: RECENT_MESSAGES_SIZE,
            ttl: 5 * 60 * 1000,
            ttlAutopurge: true,
            dispose: (_value, key) => {
                const ids = this.messageKeyIndex.get(key?.split(MESSAGE_KEY_SEPARATOR)[2]);
                ids?.delete(key);
                if (ids && !ids.size)
                    this.messageKeyIndex.delete(key.split(MESSAGE_KEY_SEPARATOR)[2]);
            }
        });
        this.messageKeyIndex = new Map();
        this.sessionRecreateHistory = new LRUCache({
            max: MAX_SESSION_RECREATE_HISTORY,
            ttl: RECREATE_SESSION_TIMEOUT * 2,
            ttlAutopurge: true
        });
        this.sessionRecreateTimestamps = [];
        this.retryCounters = new LRUCache({
            max: MAX_RETRY_COUNTERS,
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true,
            updateAgeOnGet: true
        }); // 15 minutes TTL
        this.baseKeys = new LRUCache({
            max: 1024,
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true
        });
        this.pendingPhoneRequests = new Map();
        this.maxMsgRetryCount = 5;
        this.statistics = {
            totalRetries: 0,
            successfulRetries: 0,
            failedRetries: 0,
            mediaRetries: 0,
            sessionRecreations: 0,
            phoneRequests: 0
        };
        this.maxMsgRetryCount = maxMsgRetryCount;
    }
    /**
     * Add a recent message to the cache for retry handling
     */
    normalizeIdentity(value) {
        if (value && typeof value === 'object') {
            return {
                remoteJid: value.remoteJid || value.to || '',
                id: value.id || value.messageId || '',
                participant: value.participant || value.authorParticipant || '',
                fromMe: value.fromMe
            };
        }
        return { remoteJid: '', id: String(value || ''), participant: '', fromMe: undefined };
    }
    identityKey(value) {
        const identity = this.normalizeIdentity(value);
        return [identity.remoteJid, identity.fromMe === false ? '0' : '1', identity.id, identity.participant].join(MESSAGE_KEY_SEPARATOR);
    }
    counterKey(value) {
        const identity = this.normalizeIdentity(value);
        return [identity.remoteJid, identity.id, identity.participant].join(MESSAGE_KEY_SEPARATOR);
    }
    addRecentMessage(to, id, message, metadata = {}) {
        const identity = typeof to === 'object' && to !== null
            ? this.normalizeIdentity(to)
            : { remoteJid: to, id, participant: metadata.participant || metadata.authorParticipant || '', fromMe: metadata.fromMe };
        const content = typeof to === 'object' && to !== null ? id : message;
        // Retry cache is an outgoing-message cache. Legacy send-path callers do
        // not pass metadata and are outgoing by construction; any explicit
        // incoming message is rejected so it can never be relayed as ours.
        if (!identity.remoteJid || !identity.id || identity.fromMe === false || !content) {
            return false;
        }
        identity.fromMe = true;
        const keyStr = this.identityKey(identity);
        this.recentMessagesMap.set(keyStr, {
            message: content,
            timestamp: Date.now(),
            key: { remoteJid: identity.remoteJid, id: identity.id, participant: identity.participant || undefined, fromMe: true }
        });
        let keys = this.messageKeyIndex.get(identity.id);
        if (!keys) {
            keys = new Set();
            this.messageKeyIndex.set(identity.id, keys);
        }
        keys.add(keyStr);
        this.logger.debug(`Added message to retry cache: ${identity.remoteJid}/${identity.id}`);
        return true;
    }
    getRecentMessage(to, id, metadata = {}) {
        const identity = typeof to === 'object' && to !== null
            ? this.normalizeIdentity(to)
            : { remoteJid: to, id, participant: metadata.participant || metadata.authorParticipant || '', fromMe: metadata.fromMe };
        if (!identity.remoteJid || !identity.id || identity.fromMe === false) {
            return undefined;
        }
        identity.fromMe = true;
        const exact = this.recentMessagesMap.get(this.identityKey(identity));
        if (exact)
            return exact;
        // The send path may not know the author participant (it is this
        // account), while a received own-device copy does. Accept only a
        // unique outgoing entry for the same chat/id in that case.
        const candidates = [...(this.messageKeyIndex.get(identity.id) || [])]
            .map(key => this.recentMessagesMap.get(key))
            .filter(entry => entry?.key?.remoteJid === identity.remoteJid && entry.key.fromMe === true &&
                (!identity.participant || !entry.key.participant ||
                    String(entry.key.participant).split('@')[0].split(':')[0] === String(identity.participant).split('@')[0].split(':')[0]));
        return candidates.length === 1 ? candidates[0] : undefined;
    }
    /**
     * Check if a session should be recreated based on retry count, history, and error code.
     * MAC errors (codes 4 and 7) trigger immediate session recreation regardless of timeout.
     */
    canRecreateSession(jid, now = Date.now()) {
        const minInterval = this.options.sessionRecreateMinIntervalMs ?? SESSION_RECREATE_MIN_INTERVAL_MS;
        const globalLimit = this.options.sessionRecreateGlobalLimit ?? SESSION_RECREATE_GLOBAL_LIMIT;
        const prevTime = this.sessionRecreateHistory.get(jid);
        if (prevTime && now - prevTime < minInterval)
            return false;
        this.sessionRecreateTimestamps = this.sessionRecreateTimestamps.filter(ts => now - ts < SESSION_RECREATE_GLOBAL_WINDOW_MS);
        return this.sessionRecreateTimestamps.length < globalLimit;
    }
    recordSessionRecreation(jid, now = Date.now()) {
        this.sessionRecreateHistory.set(jid, now);
        this.sessionRecreateTimestamps.push(now);
        this.statistics.sessionRecreations++;
    }
    shouldRecreateSession(jid, hasSession, errorCode) {
        // If we don't have a session, always recreate
        if (!hasSession) {
            if (!this.canRecreateSession(jid)) {
                return { reason: 'session recreation rate limit', recreate: false };
            }
            this.recordSessionRecreation(jid);
            return {
                reason: "we don't have a Signal session with them",
                recreate: true
            };
        }
        // IMMEDIATE recreation for MAC errors - session is definitely out of sync
        if (errorCode !== undefined && MAC_ERROR_CODES.has(errorCode)) {
            if (!this.canRecreateSession(jid)) {
                return { reason: 'session recreation rate limit', recreate: false };
            }
            this.recordSessionRecreation(jid);
            this.logger.warn({ jid, errorCode: RetryReason[errorCode] }, 'MAC error detected, forcing immediate session recreation');
            return {
                reason: `MAC error (code ${errorCode}: ${RetryReason[errorCode]}), immediate session recreation`,
                recreate: true
            };
        }
        const now = Date.now();
        const prevTime = this.sessionRecreateHistory.get(jid);
        // If no previous recreation or it's been more than an hour
        if (!prevTime || now - prevTime > RECREATE_SESSION_TIMEOUT) {
            if (!this.canRecreateSession(jid, now)) {
                return { reason: 'session recreation rate limit', recreate: false };
            }
            this.recordSessionRecreation(jid, now);
            return {
                reason: 'retry count > 1 and over an hour since last recreation',
                recreate: true
            };
        }
        return { reason: '', recreate: false };
    }
    /**
     * Parse error code from retry receipt's retry node.
     * Returns undefined if no error code is present.
     */
    parseRetryErrorCode(errorAttr) {
        if (errorAttr === undefined || errorAttr === '') {
            return undefined;
        }
        const code = parseInt(errorAttr, 10);
        if (Number.isNaN(code)) {
            return undefined;
        }
        // Validate it's a known RetryReason
        if (code >= RetryReason.UnknownError && code <= RetryReason.StatusRevokeDelay) {
            return code;
        }
        return RetryReason.UnknownError;
    }
    /**
     * Check if an error code indicates a MAC failure
     */
    isMacError(errorCode) {
        return errorCode !== undefined && MAC_ERROR_CODES.has(errorCode);
    }
    /**
     * Increment retry counter for a message
     */
    incrementRetryCount(messageId) {
        const key = this.counterKey(messageId);
        const next = (this.retryCounters.get(key) || 0) + 1;
        this.retryCounters.set(key, next);
        this.statistics.totalRetries++;
        return next;
    }
    getRetryCount(messageId) {
        return this.retryCounters.get(this.counterKey(messageId)) || 0;
    }
    /** Raise the in-memory counter to a persisted count (never lower it),
     * so the retry budget survives reconnects with a durable cache. */
    restoreRetryCount(messageId, count) {
        const key = this.counterKey(messageId);
        const restored = Math.max(this.retryCounters.get(key) || 0, Number(count) || 0);
        if (restored > 0) {
            this.retryCounters.set(key, restored);
        }
        return restored;
    }
    hasExceededMaxRetries(messageId) {
        return this.getRetryCount(messageId) >= this.maxMsgRetryCount;
    }
    markRetrySuccess(messageId, destination) {
        this.statistics.successfulRetries++;
        this.retryCounters.delete(this.counterKey(messageId));
        this.cancelPendingPhoneRequest(messageId);
        const identity = this.normalizeIdentity(messageId);
        const dest = destination ?? identity.remoteJid;
        if (!dest) {
            this.removeRecentMessage(messageId);
        }
        else if (!isJidGroup(dest)) {
            // Other devices in a group can request the same message
            // independently, so group payloads stay until TTL/LRU.
            this.deleteRecentMessage(dest, identity.id);
        }
    }
    /** Delete cached payloads for one chat + id, whatever participant
     * variant they were stored under. */
    deleteRecentMessage(destination, id) {
        const keys = [...(this.messageKeyIndex.get(id) || [])];
        for (const keyStr of keys) {
            const entry = this.recentMessagesMap.get(keyStr);
            if (entry && entry.key?.remoteJid !== destination) {
                continue;
            }
            this.recentMessagesMap.delete(keyStr);
            const indexed = this.messageKeyIndex.get(id);
            indexed?.delete(keyStr);
            if (indexed && !indexed.size)
                this.messageKeyIndex.delete(id);
        }
    }
    markRetryFailed(messageId) {
        this.statistics.failedRetries++;
        // Keep the counter until TTL. Deleting it here allowed a fresh retry
        // cycle immediately after the maximum had been reached.
        this.cancelPendingPhoneRequest(messageId);
        this.removeRecentMessage(messageId);
    }
    schedulePhoneRequest(messageId, callback, delay = PHONE_REQUEST_DELAY) {
        const key = this.counterKey(messageId);
        this.cancelPendingPhoneRequest(messageId);
        if (this.pendingPhoneRequests.size >= MAX_PENDING_PHONE_REQUESTS) {
            this.logger.warn({ messageId: this.normalizeIdentity(messageId).id }, 'pending phone request limit reached');
            return false;
        }
        const timeout = setTimeout(() => {
            this.pendingPhoneRequests.delete(key);
            this.statistics.phoneRequests++;
            callback();
        }, Math.max(0, Math.min(Number(delay) || 0, 60000)));
        timeout.unref?.();
        this.pendingPhoneRequests.set(key, timeout);
        this.logger.debug(`Scheduled phone request for message ${this.normalizeIdentity(messageId).id} with ${delay}ms delay`);
        return true;
    }
    cancelPendingPhoneRequest(messageId) {
        const key = this.counterKey(messageId);
        const timeout = this.pendingPhoneRequests.get(key);
        if (timeout) {
            clearTimeout(timeout);
            this.pendingPhoneRequests.delete(key);
            this.logger.debug(`Cancelled pending phone request for message ${this.normalizeIdentity(messageId).id}`);
        }
    }
    clear() {
        this.recentMessagesMap.clear();
        this.messageKeyIndex.clear();
        this.sessionRecreateHistory.clear();
        this.retryCounters.clear();
        this.baseKeys.clear();
        for (const timeout of this.pendingPhoneRequests.values()) {
            clearTimeout(timeout);
        }
        this.pendingPhoneRequests.clear();
        this.sessionRecreateTimestamps = [];
        this.statistics = {
            totalRetries: 0,
            successfulRetries: 0,
            failedRetries: 0,
            mediaRetries: 0,
            sessionRecreations: 0,
            phoneRequests: 0
        };
    }
    saveBaseKey(addr, msgId, baseKey) {
        this.baseKeys.set(`${addr}:${msgId}`, baseKey);
    }
    hasSameBaseKey(addr, msgId, baseKey) {
        const stored = this.baseKeys.get(`${addr}:${msgId}`);
        if (!stored || stored.length !== baseKey.length) {
            return false;
        }
        for (let i = 0; i < stored.length; i++) {
            if (stored[i] !== baseKey[i])
                return false;
        }
        return true;
    }
    deleteBaseKey(addr, msgId) {
        this.baseKeys.delete(`${addr}:${msgId}`);
    }
    keyToString(key) {
        return this.identityKey(key);
    }
    removeRecentMessage(messageId) {
        const identity = this.normalizeIdentity(messageId);
        const keys = identity.remoteJid
            ? [this.identityKey({ ...identity, fromMe: true })]
            : [...(this.messageKeyIndex.get(identity.id) || [])];
        for (const keyStr of keys) {
            this.recentMessagesMap.delete(keyStr);
            const indexed = this.messageKeyIndex.get(identity.id);
            indexed?.delete(keyStr);
            if (indexed && !indexed.size)
                this.messageKeyIndex.delete(identity.id);
        }
    }

}
//# sourceMappingURL=message-retry-manager.js.map