/**
 * Message Pipeline — Middleware & Hook System
 * Menyediakan pipeline middleware yang dapat diintervensi setiap tahap
 * pengiriman dan penerimaan pesan.
 *
 * Middleware/hook dibatasi jumlahnya, mendukung AbortSignal + timeout,
 * dan hook memiliki kebijakan kegagalan eksplisit ('isolate' default,
 * atau 'throw'). Timeout membatalkan signal yang diteruskan ke handler;
 * handler yang mengabaikan signal dapat tetap berjalan di latar belakang,
 * tetapi pemanggil tidak lagi menunggu.
 */

import { TimeoutError } from './message-error.js';

const MAX_MIDDLEWARES = 100;
const MAX_HOOKS_PER_EVENT = 100;
const MAX_HOOK_EVENTS = 256;
const MAX_TIMEOUT_MS = 10 * 60 * 1000;

export function abortError(signal) {
    return signal?.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Operasi dibatalkan'), { name: 'AbortError' });
}

export function validateTimeoutMs(timeoutMs, fallback = null) {
    if (timeoutMs === undefined || timeoutMs === null) return fallback;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new RangeError(`[yowtech] timeoutMs harus angka finite (0, ${MAX_TIMEOUT_MS}]`);
    }
    return timeoutMs;
}

export function validateSignal(signal) {
    if (signal === undefined || signal === null) return null;
    if (typeof signal !== 'object' || typeof signal.addEventListener !== 'function' || typeof signal.aborted !== 'boolean') {
        throw new TypeError('[yowtech] signal harus berupa AbortSignal');
    }
    return signal;
}

/**
 * Jalankan fn(signal) dengan timeout + signal eksternal.
 * Signal yang diberikan ke fn ter-abort saat timeout/signal eksternal abort.
 */
export async function runWithTimeout(fn, { timeoutMs = null, signal = null, label = 'Operasi' } = {}) {
    const external = validateSignal(signal);
    const timeout = validateTimeoutMs(timeoutMs);
    if (external?.aborted) throw abortError(external);
    if (!timeout && !external) return fn(null);

    const controller = new AbortController();
    let timer = null;
    let onAbort = null;
    const guard = new Promise((_, reject) => {
        if (external) {
            onAbort = () => { controller.abort(external.reason); reject(abortError(external)); };
            external.addEventListener('abort', onAbort, { once: true });
        }
        if (timeout) {
            timer = setTimeout(() => {
                const err = new TimeoutError(`${label} timeout setelah ${timeout}ms`);
                controller.abort(err);
                reject(err);
            }, timeout);
        }
    });
    try {
        return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), guard]);
    } finally {
        if (timer) clearTimeout(timer);
        if (external && onAbort) external.removeEventListener?.('abort', onAbort);
    }
}

// ─────────────────────────────────────────────
// MESSAGE CONTEXT
// ─────────────────────────────────────────────

export function createMessageContext(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new TypeError('[yowtech] Overrides context harus berupa object');
    }
    return {
        socket: null, jid: null, sender: null, participant: null,
        message: null, payload: null, options: {}, metadata: {},
        signal: null, timeoutMs: null,
        timestamps: {
            created: Date.now(), prepared: null, encoded: null,
            sent: null, received: null, decoded: null, decrypted: null,
        },
        retry: { count: 0, maxCount: 5, history: [], lastError: null, policy: null },
        upload: {
            started: null, finished: null, url: null, directPath: null,
            mediaKey: null, fileEncSha256: null, fileSha256: null,
            fileLength: null, mediaType: null, mediaKeyTimestamp: null,
        },
        media: {
            type: null, mimetype: null, thumbnail: null,
            cached: false, compressed: false, width: null, height: null, duration: null,
        },
        cancelled: false, cancelReason: null, result: null, error: null,
        tags: new Set(),
        ...overrides,
    };
}

// ─────────────────────────────────────────────
// MIDDLEWARE PIPELINE
// ─────────────────────────────────────────────

export class MiddlewarePipeline {
    constructor(name = 'unnamed', opts = {}) {
        this.name = typeof name === 'string' && name ? name.slice(0, 64) : 'unnamed';
        this._middlewares = [];
        this._maxMiddlewares = opts.maxMiddlewares ?? MAX_MIDDLEWARES;
        this._timeoutMs = validateTimeoutMs(opts.timeoutMs);
    }

    use(fn, priority = 0) {
        if (typeof fn !== 'function') {
            throw new TypeError(`[yowtech] Middleware "${this.name}" harus berupa function`);
        }
        if (typeof priority !== 'number' || !Number.isFinite(priority)) {
            throw new TypeError('[yowtech] Priority middleware harus angka finite');
        }
        if (this._middlewares.length >= this._maxMiddlewares) {
            throw new RangeError(`[yowtech] Batas middleware "${this.name}" tercapai (${this._maxMiddlewares})`);
        }
        this._middlewares.push({ fn, priority: Math.max(-1000, Math.min(1000, priority)) });
        this._middlewares.sort((a, b) => b.priority - a.priority);
        return this;
    }

    remove(fn) {
        const idx = this._middlewares.findIndex(m => m.fn === fn);
        if (idx !== -1) this._middlewares.splice(idx, 1);
        return this;
    }

    /**
     * @param {object} ctx
     * @param {Function} [finalHandler]
     * @param {object} [opts] { timeoutMs, signal } — default dari ctx.timeoutMs/ctx.signal
     */
    async run(ctx, finalHandler, opts = {}) {
        if (!ctx || typeof ctx !== 'object') throw new TypeError('[yowtech] Context pipeline harus berupa object');
        if (finalHandler !== undefined && finalHandler !== null && typeof finalHandler !== 'function') {
            throw new TypeError('[yowtech] finalHandler pipeline harus berupa function');
        }
        const signal = validateSignal(opts.signal ?? ctx.signal ?? ctx.options?.signal);
        const timeoutMs = validateTimeoutMs(opts.timeoutMs ?? ctx.timeoutMs, this._timeoutMs);
        const fns = this._middlewares.map(m => m.fn); // snapshot: remove() di tengah jalan tidak mengacaukan run ini

        const execute = async (runSignal) => {
            const previousSignal = ctx.signal;
            if (runSignal) ctx.signal = runSignal;
            try {
                let index = -1;
                const dispatch = async (i) => {
                    if (i <= index) {
                        throw new Error(`[yowtech] Middleware "${this.name}": next() dipanggil lebih dari satu kali`);
                    }
                    index = i;
                    if (ctx.cancelled) return;
                    if (runSignal?.aborted) throw abortError(runSignal);
                    const fn = i === fns.length ? finalHandler : fns[i];
                    if (!fn) return;
                    await fn(ctx, () => dispatch(i + 1));
                };
                await dispatch(0);
            } finally {
                if (runSignal) ctx.signal = previousSignal ?? null;
            }
        };

        if (!timeoutMs && !signal) return execute(null);
        return runWithTimeout(execute, { timeoutMs, signal, label: `Pipeline "${this.name}"` });
    }

    clear() { this._middlewares = []; return this; }
    get size() { return this._middlewares.length; }
}

// ─────────────────────────────────────────────
// HOOK SYSTEM
// ─────────────────────────────────────────────

export class HookSystem {
    /**
     * @param {object} [opts]
     * @param {number} [opts.maxListeners]    per event (default 100, ditegakkan)
     * @param {number} [opts.timeoutMs]       timeout per handler (default null)
     * @param {'isolate'|'throw'} [opts.failPolicy] default 'isolate'
     */
    constructor(opts = {}) {
        this._hooks = new Map();
        this._wildcardHooks = [];
        this._maxListeners = opts.maxListeners ?? MAX_HOOKS_PER_EVENT;
        if (!Number.isInteger(this._maxListeners) || this._maxListeners < 1 || this._maxListeners > 10_000) {
            throw new RangeError('[yowtech] maxListeners hook harus integer 1-10000');
        }
        this._timeoutMs = validateTimeoutMs(opts.timeoutMs);
        this._failPolicy = validateFailPolicy(opts.failPolicy);
    }

    _validateEvent(event) {
        if (typeof event !== 'string' || !event || event.length > 128) {
            throw new TypeError('[yowtech] Nama event hook harus string 1-128 karakter');
        }
        return event;
    }

    on(event, handler) {
        this._validateEvent(event);
        if (typeof handler !== 'function') throw new TypeError('[yowtech] Handler hook harus berupa function');
        if (!this._hooks.has(event)) {
            if (this._hooks.size >= MAX_HOOK_EVENTS) {
                throw new RangeError(`[yowtech] Batas jumlah event hook tercapai (${MAX_HOOK_EVENTS})`);
            }
            this._hooks.set(event, []);
        }
        const list = this._hooks.get(event);
        if (list.length >= this._maxListeners) {
            throw new RangeError(`[yowtech] Terlalu banyak handler untuk hook "${event}" (maks ${this._maxListeners})`);
        }
        list.push(handler);
        return this;
    }

    once(event, handler) {
        if (typeof handler !== 'function') throw new TypeError('[yowtech] Handler hook harus berupa function');
        const wrapper = async (ctx, ev) => { this.off(event, wrapper); return handler(ctx, ev); };
        wrapper._original = handler;
        return this.on(event, wrapper);
    }

    onAny(handler) {
        if (typeof handler !== 'function') throw new TypeError('[yowtech] Handler hook harus berupa function');
        if (this._wildcardHooks.length >= this._maxListeners) {
            throw new RangeError(`[yowtech] Terlalu banyak wildcard hook (maks ${this._maxListeners})`);
        }
        this._wildcardHooks.push(handler);
        return this;
    }

    off(event, handler) {
        const handlers = this._hooks.get(event);
        if (!handlers) return this;
        const idx = handlers.findIndex(h => h === handler || h._original === handler);
        if (idx !== -1) handlers.splice(idx, 1);
        if (handlers.length === 0) this._hooks.delete(event);
        return this;
    }

    offAny(handler) {
        const idx = this._wildcardHooks.findIndex(h => h === handler || h._original === handler);
        if (idx !== -1) this._wildcardHooks.splice(idx, 1);
        return this;
    }

    /**
     * Jalankan handler event + wildcard secara berurutan (urutan registrasi
     * dapat diandalkan, tidak ada race antar-handler pada ctx yang sama).
     * @param {object} [opts] { timeoutMs, signal, failPolicy }
     */
    async emit(event, ctx, opts = {}) {
        this._validateEvent(event);
        const failPolicy = validateFailPolicy(opts.failPolicy, this._failPolicy);
        const timeoutMs = validateTimeoutMs(opts.timeoutMs, this._timeoutMs);
        const signal = validateSignal(opts.signal ?? ctx?.signal);
        if (signal?.aborted) throw abortError(signal);
        const handlers = [...(this._hooks.get(event) || []), ...this._wildcardHooks];
        for (const handler of handlers) {
            if (signal?.aborted) throw abortError(signal);
            try {
                if (timeoutMs || signal) {
                    await runWithTimeout(
                        (s) => handler(ctx, event, s),
                        { timeoutMs, signal, label: `Hook "${event}"` }
                    );
                } else {
                    await handler(ctx, event, null);
                }
            } catch (err) {
                if (err?.name === 'AbortError' || failPolicy === 'throw') throw err;
                console.warn(`[yowtech] Hook "${event}" error:`, err?.message);
            }
        }
    }

    removeAll(event) {
        if (event !== undefined) { this._validateEvent(event); this._hooks.delete(event); }
        else { this._hooks.clear(); this._wildcardHooks = []; }
        return this;
    }

    listEvents() { return [...this._hooks.keys()]; }
    getHandlerCount(event) { return this._hooks.get(event)?.length ?? 0; }
    get wildcardCount() { return this._wildcardHooks.length; }
}

export function validateFailPolicy(policy, fallback = 'isolate') {
    if (policy === undefined || policy === null) return fallback;
    const normalized = { isolate: 'isolate', 'fail-open': 'isolate', throw: 'throw', 'fail-closed': 'throw' }[policy];
    if (!normalized) throw new TypeError(`[yowtech] failPolicy tidak dikenal: ${String(policy).slice(0, 32)}`);
    return normalized;
}

// ─────────────────────────────────────────────
// PIPELINE REGISTRY
// ─────────────────────────────────────────────

const PIPELINE_NAMES = [
    'beforeSend', 'afterSend', 'beforeReceive', 'afterReceive',
    'beforeDecode', 'afterDecode', 'beforeUploadMedia', 'afterUploadMedia',
    'beforeDownloadMedia', 'afterDownloadMedia', 'beforeEncrypt', 'afterEncrypt',
    'beforeDecrypt', 'afterDecrypt',
];

export class PipelineRegistry {
    constructor(opts = {}) {
        this.hooks = new HookSystem(opts.hookOpts || {});
        const names = {
            beforeSend: 'before-send', afterSend: 'after-send',
            beforeReceive: 'before-receive', afterReceive: 'after-receive',
            beforeDecode: 'before-decode', afterDecode: 'after-decode',
            beforeUploadMedia: 'before-upload-media', afterUploadMedia: 'after-upload-media',
            beforeDownloadMedia: 'before-download-media', afterDownloadMedia: 'after-download-media',
            beforeEncrypt: 'before-encrypt', afterEncrypt: 'after-encrypt',
            beforeDecrypt: 'before-decrypt', afterDecrypt: 'after-decrypt',
        };
        for (const key of PIPELINE_NAMES) this[key] = new MiddlewarePipeline(names[key], opts);
    }

    use(name, fn, priority = 0) {
        if (!PIPELINE_NAMES.includes(name)) {
            throw new Error(`[yowtech] Pipeline "${String(name).slice(0, 64)}" tidak dikenal`);
        }
        this[name].use(fn, priority);
        return this;
    }

    remove(name, fn) {
        if (!PIPELINE_NAMES.includes(name)) {
            throw new Error(`[yowtech] Pipeline "${String(name).slice(0, 64)}" tidak dikenal`);
        }
        this[name].remove(fn);
        return this;
    }

    hook(event, handler) { this.hooks.on(event, handler); return this; }

    clearAll() {
        for (const key of PIPELINE_NAMES) this[key].clear();
        this.hooks.removeAll();
        return this;
    }
}

export const globalPipeline = new PipelineRegistry();

// ─────────────────────────────────────────────
// LIFECYCLE EVENTS
// ─────────────────────────────────────────────

export const LifecycleEvents = Object.freeze({
    MESSAGE_CREATE: 'message:create',
    MESSAGE_PREPARE: 'message:prepare',
    MESSAGE_ENCODE: 'message:encode',
    MESSAGE_SEND: 'message:send',
    MESSAGE_SUCCESS: 'message:success',
    MESSAGE_ERROR: 'message:error',
    MESSAGE_RETRY: 'message:retry',

    MESSAGE_RECEIVE: 'message:receive',
    MESSAGE_DECODE: 'message:decode',
    MESSAGE_DECRYPT: 'message:decrypt',
    MESSAGE_UPDATE: 'message:update',
    MESSAGE_DELETE: 'message:delete',

    SEND_START: 'send:start',
    SEND_FINISH: 'send:finish',
    SEND_RETRY: 'send:retry',
    SEND_FAILED: 'send:failed',

    MEDIA_UPLOAD_START: 'media:upload:start',
    MEDIA_UPLOAD_END: 'media:upload:end',
    MEDIA_DOWNLOAD_START: 'media:download:start',
    MEDIA_DOWNLOAD_END: 'media:download:end',

    MESSAGE_PREPARED: 'message:prepared',
    MESSAGE_VALIDATED: 'message:validated',
    MESSAGE_QUEUED: 'message:queued',
    MESSAGE_DEQUEUED: 'message:dequeued',
    MESSAGE_ENCRYPTED: 'message:encrypted',
    MESSAGE_DECRYPTED: 'message:decrypted',
});
