import { isJidGroup } from '../WABinary/index.js';

/**
 * Group status does not arrive as a `<message>` stanza. WhatsApp sends
 * it as a top-level `<status>` stanza addressed from the group, with the
 * author in `participant` (plus `participant_pn`/`participant_lid`) and
 * the encrypted payload in an `<enc type="pkmsg|msg|skmsg">` child.
 * Acking it without decrypting (the old behaviour) meant consumers
 * never saw the status at all: no `messages.upsert`, nothing to
 * moderate. This handler decrypts it through the same
 * `decryptMessageNode` path as group messages, marks it, and upserts
 * it so `messages.upsert` listeners receive it like any group message.
 */
export const isGroupStatusStanza = (node) => {
    const attrs = node?.attrs || {};
    if (node?.tag !== 'status' || !attrs.id || !attrs.participant) return false;
    if (!isJidGroup(attrs.from)) return false;
    return Array.isArray(node.content) && node.content.some(child =>
        (child?.tag === 'enc' || child?.tag === 'plaintext')
        && child.content instanceof Uint8Array);
};

const participantAltOf = (attrs) => attrs.participant_pn || attrs.participant_lid || undefined;

export const createGroupStatusHandler = ({
    decryptStanza,
    upsertMessage,
    sendAck,
    shouldIgnoreJid = () => false,
    cleanMessage,
    logger,
    dedupeTtlMs = 10 * 60 * 1000,
    now = Date.now
}) => {
    // A redelivered pkmsg cannot be decrypted twice (the ratchet has
    // advanced), so claim each stanza before decrypting; duplicates
    // are acked without a second upsert.
    const claimed = new Map();
    const claim = (key) => {
        const at = now();
        for (const [k, t] of claimed) if (at - t > dedupeTtlMs) claimed.delete(k);
        if (claimed.has(key)) return false;
        claimed.set(key, at);
        return true;
    };
    return async (node) => {
        if (!isGroupStatusStanza(node)) return false;
        const attrs = node.attrs;
        const dedupeKey = [attrs.from, attrs.participant, attrs.id].join('|');
        const ack = async () => {
            try { await sendAck(node); }
            catch (error) { logger?.error?.({ error }, 'failed to ack group status stanza'); }
        };
        if (!claim(dedupeKey)) {
            logger?.debug?.({ id: attrs.id, from: attrs.from }, 'duplicate group status stanza, acking only');
            await ack();
            return true;
        }
        try {
            if (shouldIgnoreJid(attrs.from)) {
                await ack();
                return true;
            }
            let fullMessage;
            try {
                const decoded = decryptStanza(node);
                fullMessage = decoded.fullMessage;
                await decoded.decrypt();
            }
            catch (error) {
                // Even undecryptable, the stanza itself proves a group
                // status from this participant: emit a marked stub so
                // moderation can still act on it.
                logger?.error?.({ error, id: attrs.id, from: attrs.from }, 'failed to decrypt group status stanza');
                fullMessage = {
                    key: {
                        remoteJid: attrs.from,
                        fromMe: false,
                        id: attrs.id,
                        participant: attrs.participant,
                        participantAlt: participantAltOf(attrs)
                    },
                    messageTimestamp: +attrs.t || undefined,
                    messageStubParameters: [String(error?.message || error)]
                };
            }
            fullMessage.isGroupStatus = true;
            fullMessage.statusKind = 'group';
            cleanMessage?.(fullMessage);
            await upsertMessage(fullMessage, attrs.offline ? 'append' : 'notify');
        }
        catch (error) {
            // Upsert failed: release the claim so a redelivery can retry
            // (decrypt will fail then, but the stub path still emits).
            claimed.delete(dedupeKey);
            logger?.error?.({ error, id: attrs.id, from: attrs.from }, 'failed to process group status stanza');
        }
        await ack();
        return true;
    };
};
//# sourceMappingURL=group-status.js.map
