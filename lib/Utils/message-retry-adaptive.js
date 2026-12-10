/**
 * Adaptive Retry Manager — Exponential backoff + jitter + custom policies.
 * Berlaku untuk sendMessage, media upload, media download.
 *
 * Semantik idempotensi (penting untuk pengiriman pesan):
 * - Operasi hanya di-retry bila aman diulang: `idempotent: true`, ATAU ada
 *   kunci stabil (`messageId`/`idempotencyKey` di context/policy) yang sama
 *   di setiap percobaan sehingga penerima/server dapat mendeduplikasi,
 *   ATAU policy secara eksplisit `retryNonIdempotent: true`, ATAU error
 *   ditandai `safeToRetry`/`notSent` (terbukti belum terkirim).
 * - operationId hanyalah ID pelacakan, BUKAN kunci idempotensi.
 * - operation menerima { attempt, operationId, messageId, idempotencyKey,
 *   signal } — messageId/idempotencyKey identik di semua percobaan.
 * - run() dengan operationId yang sama saat masih berjalan mengembalikan
 *   promise yang sama (tidak menjalankan operasi dua kali).
 */

import { normalizeToPipelineError, RetryExhaustedError, TimeoutError } from './message-error.js';

export const RetryStrategy = Object.freeze({
    IMMEDIATE: 'immediate',
    LINEAR: 'linear',
    EXPONENTIAL: 'exponential',
    FIBONACCI: 'fibonacci',
});

const MAX_ATTEMPTS_CAP = 10;
const MAX_DELAY_CAP = 5 * 60 * 1000;

function boundedNumber(value, fallback, min, max, name) {
    const v = value ?? fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
        throw new RangeError(`[yowtech] ${name} harus angka finite ${min}-${max}`);
    }
    return v;
}

export function calcRetryDelay(attempt, strategy, baseMs, maxMs, jitterMs) {
    const att = Math.max(1, Math.min(100, Math.floor(attempt) || 1));
    const base = boundedNumber(baseMs, 250, 0, MAX_DELAY_CAP, 'baseMs retry');
    const cap = boundedNumber(maxMs, 30_000, 0, MAX_DELAY_CAP, 'maxMs retry');
    const jitter = boundedNumber(jitterMs, 0, 0, MAX_DELAY_CAP, 'jitterMs retry');
    let delay = 0;
    switch (strategy) {
        case RetryStrategy.IMMEDIATE: delay = 0; break;
        case RetryStrategy.LINEAR: delay = base * att; break;
        case RetryStrategy.FIBONACCI: {
            let a = 0, b = 1;
            for (let i = 0; i < att && a <= cap; i++) { [a, b] = [b, a + b]; }
            delay = base * a;
            break;
        }
        case RetryStrategy.EXPONENTIAL:
        default:
            delay = base * Math.pow(2, att - 1);
            break;
    }
    if (jitter > 0) delay += Math.random() * jitter;
    return Math.min(delay, cap);
}

function defaultRetryCondition(err) {
    if (err?.retryable === false) return false;
    if (err?.name === 'AbortError') return false;
    if (err?.isBoom) {
        const code = err.output?.statusCode;
        return code >= 500 || code === 429 || code === 408;
    }
    return true;
}

// ─────────────────────────────────────────────
// RETRY POLICY
// ─────────────────────────────────────────────

export const DEFAULT_SEND_POLICY = Object.freeze({
    maxAttempts: 5,
    strategy: RetryStrategy.EXPONENTIAL,
    baseMs: 250,
    maxMs: 30_000,
    jitterMs: 100,
    // Pengiriman pesan tidak idempoten tanpa messageId stabil.
    retryNonIdempotent: false,
    retryCondition: defaultRetryCondition,
    onRetry: null,
    onSuccess: null,
    onFailed: null,
});

export const DEFAULT_MEDIA_POLICY = Object.freeze({
    maxAttempts: 4,
    strategy: RetryStrategy.EXPONENTIAL,
    baseMs: 500,
    maxMs: 60_000,
    jitterMs: 200,
    // Upload/download ulang dapat meninggalkan objek yatim di server,
    // tetapi tidak menggandakan pesan terkirim.
    retryNonIdempotent: true,
    retryCondition: defaultRetryCondition,
    onRetry: null,
    onSuccess: null,
    onFailed: null,
});

function normalizePolicy(policy, context) {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
        throw new TypeError('[yowtech] Policy retry harus berupa object');
    }
    const maxAttempts = policy.maxAttempts ?? 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_CAP) {
        throw new RangeError(`[yowtech] maxAttempts retry harus integer 1-${MAX_ATTEMPTS_CAP}`);
    }
    const strategy = policy.strategy ?? RetryStrategy.EXPONENTIAL;
    if (!Object.values(RetryStrategy).includes(strategy)) {
        throw new TypeError(`[yowtech] Strategy retry tidak dikenal: ${String(strategy).slice(0, 32)}`);
    }
    for (const cb of ['retryCondition', 'onRetry', 'onSuccess', 'onFailed']) {
        if (policy[cb] !== undefined && policy[cb] !== null && typeof policy[cb] !== 'function') {
            throw new TypeError(`[yowtech] ${cb} retry harus berupa function`);
        }
    }
    const timeoutMs = context.timeoutMs ?? policy.timeoutMs ?? null;
    if (timeoutMs !== null && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 10 * 60 * 1000)) {
        throw new RangeError('[yowtech] timeoutMs retry harus angka finite (0, 600000]');
    }
    const signal = context.signal ?? policy.signal ?? null;
    if (signal !== null && (typeof signal !== 'object' || typeof signal.addEventListener !== 'function')) {
        throw new TypeError('[yowtech] signal retry harus berupa AbortSignal');
    }
    const stableKey = context.messageId ?? context.idempotencyKey
        ?? policy.messageId ?? policy.idempotencyKey ?? null;
    if (stableKey !== null && (typeof stableKey !== 'string' || !stableKey || stableKey.length > 256)) {
        throw new TypeError('[yowtech] messageId/idempotencyKey harus string 1-256 karakter');
    }
    return {
        maxAttempts,
        strategy,
        baseMs: boundedNumber(policy.baseMs, 250, 0, MAX_DELAY_CAP, 'baseMs retry'),
        maxMs: boundedNumber(policy.maxMs, 30_000, 0, MAX_DELAY_CAP, 'maxMs retry'),
        jitterMs: boundedNumber(policy.jitterMs, 100, 0, MAX_DELAY_CAP, 'jitterMs retry'),
        retryCondition: policy.retryCondition ?? defaultRetryCondition,
        onRetry: policy.onRetry ?? null,
        onSuccess: policy.onSuccess ?? null,
        onFailed: policy.onFailed ?? null,
        timeoutMs,
        signal,
        messageId: context.messageId ?? policy.messageId ?? null,
        idempotencyKey: stableKey,
        idempotent: context.idempotent ?? policy.idempotent ?? false,
        retryNonIdempotent: context.retryNonIdempotent ?? policy.retryNonIdempotent ?? false,
    };
}

function abortError(signal) {
    return signal?.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Operasi dibatalkan'), { name: 'AbortError' });
}

function abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
        const onAbort = () => { cleanup(); reject(abortError(signal)); };
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onAbort);
        };
        if (signal) {
            if (signal.aborted) { cleanup(); reject(abortError(signal)); return; }
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

// ─────────────────────────────────────────────
// ADAPTIVE RETRY MANAGER
// ─────────────────────────────────────────────

export class AdaptiveRetryManager {
    constructor(opts = {}) {
        this._logger = opts.logger ?? null;
        this._metrics = opts.metrics ?? null;
        this._hooks = opts.hooks ?? null;
        this._history = new Map();
        this._inflight = new Map(); // operationId → Promise (dedupe run bersamaan)
        const maxHistory = opts.maxHistory ?? 500;
        if (!Number.isInteger(maxHistory) || maxHistory < 1 || maxHistory > 100_000) {
            throw new RangeError('[yowtech] maxHistory retry harus integer 1-100000');
        }
        this._maxHistory = maxHistory;
        this._totalRetries = 0;
        this._totalSuccess = 0;
        this._totalFailed = 0;
    }

    /**
     * @param {Function} operation async ({attempt,operationId,messageId,idempotencyKey,signal}) => result
     * @param {object}   policy
     * @param {string}   operationId  ID pelacakan (bukan kunci idempotensi)
     * @param {object}   context      { messageId, idempotencyKey, idempotent,
     *                                  retryNonIdempotent, signal, timeoutMs, ... }
     */
    run(operation, policy = DEFAULT_SEND_POLICY, operationId = null, context = {}) {
        if (typeof operation !== 'function') {
            return Promise.reject(new TypeError('[yowtech] Operasi retry harus berupa function'));
        }
        if (!context || typeof context !== 'object' || Array.isArray(context)) {
            return Promise.reject(new TypeError('[yowtech] Context retry harus berupa object'));
        }
        let normalized;
        try {
            normalized = normalizePolicy(policy ?? DEFAULT_SEND_POLICY, context);
        } catch (err) {
            return Promise.reject(err);
        }
        const id = operationId ?? context.operationId
            ?? `op_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        if (typeof id !== 'string' || !id || id.length > 256) {
            return Promise.reject(new TypeError('[yowtech] operationId harus string 1-256 karakter'));
        }
        const existing = this._inflight.get(id);
        if (existing) return existing;

        const promise = this._run(operation, normalized, id, context)
            .finally(() => {
                if (this._inflight.get(id) === promise) this._inflight.delete(id);
            });
        this._inflight.set(id, promise);
        return promise;
    }

    async _run(operation, policy, id, context) {
        const {
            maxAttempts, strategy, baseMs, maxMs, jitterMs,
            retryCondition, onRetry, onSuccess, onFailed,
            timeoutMs, signal, messageId, idempotencyKey,
            idempotent, retryNonIdempotent,
        } = policy;

        const history = {
            id, operationId: id, messageId, attempts: [], startTime: Date.now(),
            endTime: null, succeeded: false, failed: false,
            totalRetries: 0, finalError: null,
        };
        this._history.delete(id);
        this._history.set(id, history);
        while (this._history.size > this._maxHistory) {
            // Usir yang tertua yang tidak sedang berjalan.
            let evicted = false;
            for (const key of this._history.keys()) {
                if (key !== id && !this._inflight.has(key)) { this._history.delete(key); evicted = true; break; }
            }
            if (!evicted) break;
        }

        const safeToRepeat = (err) => Boolean(
            idempotent || idempotencyKey || retryNonIdempotent
            || err?.safeToRetry === true || err?.notSent === true
        );

        let lastError = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (signal?.aborted) {
                history.failed = true;
                history.endTime = Date.now();
                history.finalError = abortError(signal);
                throw history.finalError;
            }
            const attemptStart = Date.now();
            try {
                const result = await this._attempt(operation, {
                    attempt, operationId: id, messageId, idempotencyKey, signal, timeoutMs,
                });
                history.attempts.push({ attempt, success: true, durationMs: Date.now() - attemptStart, error: null });
                history.succeeded = true;
                history.endTime = Date.now();
                this._totalSuccess++;
                if (this._metrics && attempt > 1) {
                    try { this._metrics.inc('messages.retry.total', attempt - 1); } catch (_) {}
                }
                if (onSuccess) try { await onSuccess(result, { attempt, history, context }); } catch (_) {}
                await this._emitHook('message:success', { id, attempt, messageId, context });
                return result;
            } catch (err) {
                lastError = normalizeToPipelineError(err);
                history.attempts.push({
                    attempt, success: false, durationMs: Date.now() - attemptStart,
                    error: {
                        message: String(err?.message ?? '').slice(0, 256),
                        code: lastError.code, type: lastError.type,
                    },
                });

                let conditionAllows = false;
                try { conditionAllows = Boolean(retryCondition(err)); } catch (_) { conditionAllows = false; }
                const shouldRetry = attempt < maxAttempts
                    && err?.name !== 'AbortError'
                    && !signal?.aborted
                    && conditionAllows
                    && safeToRepeat(err);

                if (!shouldRetry) {
                    history.failed = true;
                    history.finalError = lastError;
                    history.endTime = Date.now();
                    this._totalFailed++;
                    if (onFailed) try { await onFailed(lastError, { attempt, history, context }); } catch (_) {}
                    await this._emitHook('message:error', { id, attempt, messageId, error: lastError, context });
                    if (err?.name === 'AbortError') throw err;
                    throw new RetryExhaustedError(
                        `Operasi gagal setelah ${attempt} percobaan: ${err?.message}`,
                        {
                            originalError: err,
                            metadata: {
                                attempts: attempt, history: history.attempts, messageId,
                                idempotencyKey: idempotencyKey ? '[stable]' : null,
                                retryBlockedNonIdempotent: attempt < maxAttempts && conditionAllows && !safeToRepeat(err),
                            },
                        }
                    );
                }

                history.totalRetries++;
                this._totalRetries++;
                const delayMs = calcRetryDelay(attempt, strategy, baseMs, maxMs, jitterMs);
                this._log('debug', `[Retry] Attempt ${attempt}/${maxAttempts} gagal, retry dalam ${delayMs}ms`,
                    { id, attempt, delayMs, error: String(err?.message ?? '').slice(0, 256) });
                if (this._metrics) {
                    try {
                        this._metrics.inc('retries.total');
                        this._metrics.observe('retry.delay_ms', delayMs);
                    } catch (_) {}
                }
                if (onRetry) try { await onRetry(lastError, { attempt, delayMs, history, context }); } catch (_) {}
                await this._emitHook('message:retry', { id, attempt, messageId, error: lastError, delayMs, context });
                await abortableSleep(delayMs, signal);
            }
        }
        throw lastError ?? new RetryExhaustedError('Operasi gagal setelah semua percobaan');
    }

    async _attempt(operation, { attempt, operationId, messageId, idempotencyKey, signal, timeoutMs }) {
        const info = { attempt, operationId, messageId, idempotencyKey };
        if (!timeoutMs && !signal) return operation({ ...info, signal: null });

        const controller = new AbortController();
        let timer = null;
        let onAbort = null;
        const guard = new Promise((_, reject) => {
            if (signal) {
                onAbort = () => { controller.abort(signal.reason); reject(abortError(signal)); };
                signal.addEventListener('abort', onAbort, { once: true });
            }
            if (timeoutMs) {
                timer = setTimeout(() => {
                    const err = new TimeoutError(`Operasi timeout setelah ${timeoutMs}ms (attempt ${attempt})`);
                    controller.abort(err);
                    reject(err);
                }, timeoutMs);
            }
        });
        try {
            return await Promise.race([
                Promise.resolve().then(() => operation({ ...info, signal: controller.signal })),
                guard,
            ]);
        } finally {
            if (timer) clearTimeout(timer);
            if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
        }
    }

    getHistory(operationId) { return this._history.get(operationId); }

    getStats() {
        return {
            totalRetries: this._totalRetries,
            totalSuccess: this._totalSuccess,
            totalFailed: this._totalFailed,
            historySize: this._history.size,
            inflight: this._inflight.size,
        };
    }

    clear() { this._history.clear(); return this; }

    async _emitHook(event, data) {
        if (this._hooks) try { await this._hooks.emit(event, data); } catch (_) {}
    }

    _log(level, msg, data) {
        try {
            if (this._logger?.[level]) this._logger[level](data ?? {}, msg);
            else if (level === 'error') console.error(msg, data);
            // Tanpa logger eksplisit: diam (safe default, bukan console.log).
        } catch (_) {}
    }
}

export const globalRetryManager = new AdaptiveRetryManager();
