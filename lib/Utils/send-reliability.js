// Send-path reliability helpers (WhiskeySockets/Baileys #3458 / #3483
// class): a device whose Signal session vanished must not be skipped
// silently while sendMessage reports success, and a phash ack (the
// server telling us our participant set missed a device) must not be
// ignored nor turned into a resend loop.
//
// Pure/injectable on purpose: messages-send.js and messages-recv.js wire
// the real encrypt/session/cache functions in; unit tests drive fakes.

import { Boom } from '@hapi/boom';

/**
 * Encrypt one node per recipient entry, tracking the ready set.
 *
 * First pass encrypts for everyone. Devices that fail (typically a
 * missing/replaced session) get ONE session refresh + ONE re-encrypt.
 * After that:
 *  - optional=true  (e.g. the self-copy while a real recipient exists):
 *    partial nodes are returned with the failed list reported.
 *  - optional=false (required recipients): any remaining failure throws
 *    a Boom (502) whose `data` carries { failedJids, failed, nodes,
 *    ready } so callers that can legitimately continue with a partial
 *    set (group sender-key distribution) can use the partial nodes
 *    instead of pretending everyone was reached.
 *
 * entries: [{ jid, ... }] — encryptOne(entry) resolves the participant
 * node (attrs.jid must be entry.jid) or throws.
 * refreshSessions(jids) re-fetches Signal sessions for the failed set.
 */
export async function encryptRecipientsWithRetry({
    entries,
    encryptOne,
    refreshSessions,
    optional = false,
    logger
} = {}) {
    if (!Array.isArray(entries)) throw new TypeError('encryptRecipientsWithRetry: entries wajib array');
    if (typeof encryptOne !== 'function') throw new TypeError('encryptRecipientsWithRetry: encryptOne wajib fungsi');

    const attempt = async (batch) => {
        const settled = await Promise.all(batch.map(async (entry) => {
            try {
                const node = await encryptOne(entry);
                if (!node) throw new Error(`enkripsi untuk ${entry.jid} tidak menghasilkan node`);
                return { entry, node };
            } catch (error) {
                return { entry, error };
            }
        }));
        return {
            nodes: settled.filter(r => r.node).map(r => r.node),
            failures: settled.filter(r => r.error)
        };
    };

    const first = await attempt(entries);
    let nodes = first.nodes;
    let failures = first.failures;

    if (failures.length) {
        const failedJids = failures.map(f => f.entry.jid);
        logger?.warn?.(
            { failedJids },
            'encryption failed for some devices, refreshing sessions and retrying once'
        );
        if (typeof refreshSessions === 'function') {
            try {
                await refreshSessions(failedJids);
            } catch (error) {
                // A failed session fetch does not prove the retry will
                // fail (the session may already exist); still retry the
                // encryption once and let its result decide.
                logger?.warn?.({ err: error, failedJids }, 'session refresh for failed devices failed');
            }
        }
        const second = await attempt(failures.map(f => f.entry));
        nodes = [...nodes, ...second.nodes];
        failures = second.failures;
    }

    // Preserve the caller's recipient order regardless of retry order.
    const order = new Map(entries.map((entry, i) => [entry.jid, i]));
    nodes.sort((a, b) => (order.get(a.attrs?.jid) ?? 0) - (order.get(b.attrs?.jid) ?? 0));
    const ready = [...new Set(nodes.map(node => node.attrs?.jid).filter(Boolean))];
    const failed = failures.map(f => ({
        jid: f.entry.jid,
        error: String(f.error?.message || f.error)
    }));

    if (failed.length) {
        logger?.warn?.(
            { failedJids: failed.map(f => f.jid), readyCount: ready.length },
            'some devices could not be encrypted for after session refresh + retry'
        );
        if (!optional) {
            throw new Boom(
                `Gagal mengenkripsi pesan untuk ${failed.length} device ` +
                `(${failed.map(f => f.jid).join(', ')}); pesan tidak dikirim ke device tersebut`,
                {
                    statusCode: 502,
                    data: { failedJids: failed.map(f => f.jid), failed, nodes, ready }
                }
            );
        }
    }
    return { nodes, ready, failed };
}

/**
 * Bounded once-per-key guard with TTL: the anti-loop brake for phash
 * handling. tryAcquire(key) returns true exactly once per key per TTL
 * window; the map is capped so a flood of acks cannot grow it without
 * bound (oldest entries are evicted first).
 */
export function createOnceGuard({ maxEntries = 1000, ttlMs = 60 * 60 * 1000, now = Date.now } = {}) {
    const cap = Math.min(100000, Math.max(1, Math.trunc(maxEntries) || 1000));
    const ttl = Math.max(0, Number(ttlMs) || 0);
    const seen = new Map();
    const prune = () => {
        const t = now();
        for (const [key, at] of seen) {
            if (ttl && t - at > ttl) seen.delete(key);
            else break; // insertion order: oldest first
        }
        while (seen.size > cap) seen.delete(seen.keys().next().value);
    };
    return {
        tryAcquire(key) {
            if (typeof key !== 'string' || !key) return false;
            prune();
            if (seen.has(key)) return false;
            seen.set(key, now());
            prune();
            return true;
        },
        has(key) {
            prune();
            return seen.has(key);
        },
        size() {
            prune();
            return seen.size;
        },
        clear() {
            seen.clear();
        }
    };
}

/**
 * Handler for <ack phash="..."> notifications (#3483): the server's
 * participant hash differs from ours, i.e. a device we did not know
 * about (new companion of the recipient or of us) did not receive the
 * message. The upstream block stayed commented out because naively
 * resending on every phash ack loops.
 *
 * Stage A (always): evict the cached device rosters (recipient + own)
 * so the next send re-enumerates devices, and emit
 * 'yowtech.phash-mismatch' once per message. A hash-only ack is NOT an
 * error: the message is not marked failed.
 * Stage B (opt-in, default OFF): resend the original message once per
 * message id with a fresh device enumeration, guarded by a once-guard
 * so a second phash ack for the resend can never trigger another one.
 *
 * Returns a small report { handled, evicted, resent, reason? } and
 * never throws: ack handling must not break the receive loop.
 */
export function createPhashAckHandler({
    evictDeviceCaches,
    emit,
    getMessage,
    relayMessage,
    logger,
    resendEnabled = false,
    guard = createOnceGuard(),
    resendGuard = createOnceGuard()
} = {}) {
    return async function handlePhashAck(attrs) {
        const report = { handled: false, evicted: false, resent: false };
        try {
            const phash = attrs?.phash;
            const from = attrs?.from;
            const id = attrs?.id;
            if (!phash || typeof from !== 'string' || !from || typeof id !== 'string' || !id) {
                return report;
            }
            report.handled = true;
            const key = { remoteJid: from, fromMe: true, id };

            // Stage A: drop stale rosters + notify, once per message.
            if (guard.tryAcquire(`phash:${from}:${id}`)) {
                try {
                    await evictDeviceCaches?.(from);
                    report.evicted = true;
                } catch (error) {
                    logger?.warn?.({ err: error, from, id }, 'failed to evict device cache after phash ack');
                }
                logger?.info?.(
                    { from, id, phash },
                    'received phash in ack: participant set missed a device, device cache evicted'
                );
                try {
                    emit?.('yowtech.phash-mismatch', { key, phash, from });
                } catch { /* listener errors are not ack errors */ }
            }

            // An ack carrying an error is handled by the caller's error
            // path; resending on top of it (463/479/...) can loop or
            // worsen account restrictions, so stage B is hash-only.
            if (attrs.error) {
                report.reason = 'error-ack';
                return report;
            }
            if (!resendEnabled) {
                report.reason = 'resend-disabled';
                return report;
            }
            // Stage B anti-loop: at most one resend per message id, ever
            // (within the guard TTL), even if the resend itself earns
            // another phash ack.
            if (!resendGuard.tryAcquire(`phash-resend:${from}:${id}`)) {
                report.reason = 'already-resent';
                return report;
            }
            const msg = typeof getMessage === 'function' ? await getMessage(key) : undefined;
            if (!msg) {
                logger?.warn?.({ from, id }, 'phash resend skipped: original message not found via getMessage');
                report.reason = 'message-not-found';
                return report;
            }
            await relayMessage(from, msg, { messageId: id, useUserDevicesCache: false });
            report.resent = true;
            logger?.info?.({ from, id }, 'resent message after phash ack with fresh device enumeration');
            return report;
        } catch (error) {
            logger?.warn?.({ err: error }, 'phash ack handling failed');
            report.reason = 'handler-error';
            return report;
        }
    };
}
