/**
 * Ack top-level `<status>` stanzas (Elaina Baileys). Nothing else in
 * the socket acks them, so they pile up unacked until the server ends
 * the stream with `<stream:error><ack/></stream:error>` (code 500),
 * which `getErrorCodeFromStreamError` remaps to 428/connectionClosed
 * so the client reconnects instead of treating it as a bad session.
 * Acking each status stanza as it arrives prevents that cycle.
 *
 * Returns a detach function. Ack failures are logged, never thrown
 * into the ws emitter.
 */
export const attachStatusAckHandler = (ws, sendAck, logger, describeNode = node => node, shouldAck = () => true) => {
    const onStatus = node => {
        // Group-status stanzas are acked by their own handler after
        // decrypt/upsert; acking here first would lose them on crash
        // and race the pkmsg ratchet.
        if (!shouldAck(node)) return;
        if (!node?.attrs?.id || !node?.attrs?.from) {
            logger?.debug?.({ node: describeNode(node) }, 'status stanza without id/from, skipping ack');
            return;
        }
        void Promise.resolve()
            .then(() => sendAck(node))
            .catch(error => {
                logger?.error?.({ error, node: describeNode(node) }, 'failed to ack status stanza');
            });
    };
    ws.on('CB:status', onStatus);
    return () => ws.off?.('CB:status', onStatus);
};

/**
 * Identity of an outgoing ack: everything `buildAckStanza` puts on the
 * wire. Elaina keyed dedupe on tag/id/from/error only, which could
 * suppress a distinct ack for the same stanza id from a different
 * participant/recipient or with a different type. JSON encoding keeps
 * field boundaries unambiguous for ids containing separators.
 * Returns undefined when the stanza cannot be acked meaningfully
 * (no id/from); such acks are never deduped.
 */
export const ackDedupeKey = (node, errorCode) => {
    const attrs = node?.attrs;
    if (!node?.tag || !attrs?.id || !attrs?.from) {
        return undefined;
    }
    return JSON.stringify([
        node.tag,
        attrs.id,
        attrs.from,
        attrs.participant || '',
        attrs.recipient || '',
        attrs.type || '',
        errorCode || ''
    ]);
};

/**
 * Duplicate-ack suppression over a TTL cache (`has`/`get`/`set`/`del`,
 * e.g. NodeCache with a 60s TTL as in Elaina).
 *
 * `claim(node, errorCode)` is called before sending: the first claim
 * wins and concurrent/later duplicates within the TTL are reported so
 * the caller can skip re-acking the same stanza. Improvements over a
 * plain has/set check:
 * - the key covers the full ack identity (see `ackDedupeKey`);
 * - `release()` after a failed send only removes the entry if it is
 *   still this claim's token, so a slow failure cannot delete a newer
 *   claim made after the entry expired;
 * - a full cache (NodeCache `maxKeys`) fails open: the ack is sent
 *   without dedupe instead of throwing or being dropped.
 */
export const createSentAckDedupe = (cache) => ({
    claim(node, errorCode) {
        const key = ackDedupeKey(node, errorCode);
        if (!key) {
            return { duplicate: false, release() { } };
        }
        if (cache.has(key)) {
            return { duplicate: true, release() { } };
        }
        const token = {};
        try {
            cache.set(key, token);
        }
        catch {
            return { duplicate: false, release() { } };
        }
        return {
            duplicate: false,
            release() {
                if (cache.get(key) === token) {
                    cache.del(key);
                }
            }
        };
    }
});
//# sourceMappingURL=status-ack.js.map
