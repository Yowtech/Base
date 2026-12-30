/**
 * In-flight work registry + "answer before close" bounding.
 *
 * Two related failure modes (upstream #3558/#3576(a), #3591):
 *  - A delivery receipt / ack awaited before `messages.upsert` hangs on a
 *    dead-but-not-yet-closed transport, so an already-decrypted message
 *    (or newsletter post) is never emitted. The ratchet has advanced, so
 *    redelivery cannot decrypt it again: the emit must not wait on the
 *    answer. `answerBeforeClose` bounds that wait by the socket close
 *    signal and a short timeout, and never rejects.
 *  - `end()` destroys the event buffer immediately, dropping messages
 *    that are mid-decrypt / mid key-store. The registry lets `end()`
 *    drain tracked work (with a hard deadline) before `ev.destroy()`,
 *    while the transport is still open enough to answer receipts.
 */
export const ANSWER_BEFORE_CLOSE_TIMEOUT_MS = 3000;
export const IN_FLIGHT_DRAIN_DEADLINE_MS = 60000;
/**
 * Race `send()` against a close signal and a timeout.
 * Resolves 'sent' | 'closed' | 'timeout' | 'failed'; never rejects, so
 * callers can always proceed to emit. If the transport is already down
 * the send is not attempted at all.
 * `closeSignal` is an EventEmitter-like with on/off ('close' event),
 * e.g. the socket's ws client.
 */
export const answerBeforeClose = async (send, { isOpen, closeSignal, timeoutMs = ANSWER_BEFORE_CLOSE_TIMEOUT_MS, logger, label } = {}) => {
    if (typeof isOpen === 'function' && !isOpen()) {
        return 'closed';
    }
    let timer;
    let onClose;
    try {
        const outcome = await Promise.race([
            Promise.resolve().then(send).then(() => 'sent', error => {
                logger?.warn?.({ err: error, label }, 'answerBeforeClose: send failed');
                return 'failed';
            }),
            new Promise(resolve => {
                timer = setTimeout(() => resolve('timeout'), timeoutMs);
                timer.unref?.();
                if (closeSignal?.on) {
                    onClose = () => resolve('closed');
                    closeSignal.on('close', onClose);
                }
            })
        ]);
        if (outcome !== 'sent') {
            logger?.debug?.({ label, outcome }, 'answerBeforeClose: not answered before close/timeout, emitting anyway');
        }
        return outcome;
    }
    finally {
        clearTimeout(timer);
        if (onClose && closeSignal?.off) {
            closeSignal.off('close', onClose);
        }
    }
};
/**
 * Tracks in-flight units of work (message handling, key stores) so a
 * shutdown path can drain them with a deadline instead of dropping
 * them. `track` accepts a promise or a function returning one and
 * returns a promise with the same settlement.
 */
export const createInFlightRegistry = ({ logger } = {}) => {
    const pending = new Map();
    let seq = 0;
    const track = (work, label) => {
        const id = ++seq;
        const promise = (typeof work === 'function' ? Promise.resolve().then(work) : Promise.resolve(work));
        pending.set(id, { promise, label });
        const done = () => pending.delete(id);
        promise.then(done, done);
        return promise;
    };
    /**
     * Wait until tracked work settles or `deadlineMs` passes, whichever
     * is first. Work registered while draining is included until the
     * deadline. Never rejects.
     */
    const drain = async (deadlineMs = IN_FLIGHT_DRAIN_DEADLINE_MS) => {
        const deadline = Date.now() + deadlineMs;
        while (pending.size > 0) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                break;
            }
            const batch = [...pending.values()].map(entry => entry.promise);
            let timer;
            const timedOut = await Promise.race([
                Promise.allSettled(batch).then(() => false),
                new Promise(resolve => {
                    timer = setTimeout(() => resolve(true), remaining);
                    timer.unref?.();
                })
            ]);
            clearTimeout(timer);
            if (timedOut) {
                break;
            }
        }
        const remainingCount = pending.size;
        if (remainingCount > 0) {
            logger?.warn?.({ pending: remainingCount, labels: [...pending.values()].map(e => e.label) }, 'in-flight drain deadline reached, proceeding with close');
        }
        return { drained: remainingCount === 0, pending: remainingCount };
    };
    return {
        track,
        drain,
        get size() { return pending.size; }
    };
};
/** Reject with `error` if `promise` has not settled within `ms`. */
export const withTimeout = (promise, ms, error) => {
    let timer;
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(error), ms);
            timer.unref?.();
        })
    ]).finally(() => clearTimeout(timer));
};
/**
 * Bounded, delayed retry marker (upstream #3450): after a failure the
 * caller marks work pending and it is retried after a delay, at most
 * `maxAttempts` times, never in an unbounded background loop. A
 * successful `run` (or `clear()`, e.g. on socket end) resets the marker.
 */
export const createPendingRetry = ({ run, maxAttempts = 3, delaysMs = [30000, 60000, 120000], logger, label } = {}) => {
    let timer = null;
    let attempts = 0;
    let running = false;
    const clear = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        attempts = 0;
    };
    const schedule = () => {
        if (timer || running) {
            return false;
        }
        if (attempts >= maxAttempts) {
            logger?.warn?.({ label, attempts }, 'pending retry exhausted, giving up until next trigger');
            return false;
        }
        const delayMs = delaysMs[Math.min(attempts, delaysMs.length - 1)] ?? 30000;
        attempts += 1;
        timer = setTimeout(() => {
            timer = null;
            running = true;
            Promise.resolve()
                .then(run)
                .then(() => { running = false; attempts = 0; }, error => {
                    running = false;
                    logger?.warn?.({ err: error, label, attempts }, 'pending retry failed');
                    schedule();
                });
        }, delayMs);
        timer.unref?.();
        logger?.debug?.({ label, attempts, delayMs }, 'pending retry scheduled');
        return true;
    };
    return {
        schedule,
        clear,
        get pending() { return !!timer || running; },
        get attempts() { return attempts; }
    };
};
//# sourceMappingURL=inflight.js.map
