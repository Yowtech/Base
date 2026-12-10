/**
 * Message Builder — Pipeline berbasis stage untuk membangun pesan.
 * Stage: validate → normalize → prepareMedia → interactive → mentions → quoted → encode → send
 * Setiap stage dapat di-override oleh plugin.
 *
 * Konten divalidasi sebelum DAN sesudah stage plugin (plugin tidak dapat
 * menyuntikkan konten raksasa/tidak valid), dengan batas ukuran teks,
 * jumlah mention, kedalaman/node struktur, dan ukuran buffer.
 */

import { LifecycleEvents, runWithTimeout, validateTimeoutMs, validateSignal } from './message-pipeline.js';
import { ValidationError } from './message-error.js';

export const BuildStage = Object.freeze({
    VALIDATE: 'validate',
    NORMALIZE: 'normalize',
    PREPARE_MEDIA: 'prepareMedia',
    INTERACTIVE: 'interactive',
    MENTIONS: 'mentions',
    QUOTED: 'quoted',
    ENCODE: 'encode',
    PRE_SEND: 'preSend',
});

const STAGE_VALUES = new Set(Object.values(BuildStage));
const MAX_STAGE_MIDDLEWARES = 50;
const JID_RE = /^[A-Za-z0-9._\-]+(?::\d+)?@[A-Za-z0-9.\-]+$/;

export const DEFAULT_BUILD_LIMITS = Object.freeze({
    maxTextLength: 65_536,
    maxCaptionLength: 65_536,
    maxMentions: 1024,
    maxBufferBytes: 100 * 1024 * 1024,
    maxDepth: 12,
    maxNodes: 10_000,
    maxArrayLength: 1024,
    maxStringLength: 262_144,
});

function validateLimits(limits = {}) {
    const out = { ...DEFAULT_BUILD_LIMITS };
    for (const [key, value] of Object.entries(limits || {})) {
        if (!(key in DEFAULT_BUILD_LIMITS)) continue;
        if (!Number.isInteger(value) || value < 1 || value > 1024 * 1024 * 1024) {
            throw new RangeError(`[yowtech] Limit builder ${key} tidak valid`);
        }
        out[key] = value;
    }
    return Object.freeze(out);
}

export function validateJid(jid, what = 'JID') {
    if (typeof jid !== 'string' || jid.length > 128 || !JID_RE.test(jid)) {
        throw new ValidationError(`${what} tidak valid`);
    }
    return jid;
}

function scanContent(value, limits, state, depth) {
    if (++state.nodes > limits.maxNodes) {
        throw new ValidationError(`Konten pesan melebihi batas struktur (${limits.maxNodes} node)`);
    }
    if (value === null || value === undefined) return;
    const type = typeof value;
    if (type === 'string') {
        if (value.length > limits.maxStringLength) {
            throw new ValidationError(`String konten melebihi batas (${limits.maxStringLength} karakter)`);
        }
        return;
    }
    if (type === 'number') {
        if (!Number.isFinite(value)) throw new ValidationError('Konten pesan memuat angka non-finite');
        return;
    }
    if (type === 'boolean' || type === 'bigint') return;
    if (type === 'function' || type === 'symbol') {
        throw new ValidationError('Konten pesan tidak boleh memuat function/symbol');
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
        if ((value.byteLength ?? 0) > limits.maxBufferBytes) {
            throw new ValidationError(`Buffer konten melebihi batas (${limits.maxBufferBytes} byte)`);
        }
        return;
    }
    if (depth > limits.maxDepth) {
        throw new ValidationError(`Konten pesan melebihi kedalaman maksimum (${limits.maxDepth})`);
    }
    if (state.seen.has(value)) throw new ValidationError('Konten pesan memuat referensi sirkular');
    state.seen.add(value);
    try {
        if (Array.isArray(value)) {
            if (value.length > limits.maxArrayLength) {
                throw new ValidationError(`Array konten melebihi batas (${limits.maxArrayLength} item)`);
            }
            for (const item of value) scanContent(item, limits, state, depth + 1);
            return;
        }
        // Stream / objek asing dengan pipe: hanya diperiksa ukurannya bila diketahui.
        if (typeof value.pipe === 'function') return;
        for (const [key, v] of Object.entries(value)) {
            if ((key === 'text' || key === 'conversation') && typeof v === 'string'
                && v.length > limits.maxTextLength) {
                throw new ValidationError(`Teks pesan melebihi batas (${limits.maxTextLength} karakter)`);
            }
            if (key === 'caption' && typeof v === 'string' && v.length > limits.maxCaptionLength) {
                throw new ValidationError(`Caption melebihi batas (${limits.maxCaptionLength} karakter)`);
            }
            scanContent(v, limits, state, depth + 1);
        }
    } finally {
        state.seen.delete(value);
    }
}

export function validateContent(content, limits = DEFAULT_BUILD_LIMITS) {
    if (content === null || content === undefined) {
        throw new ValidationError('Konten pesan tidak boleh kosong');
    }
    if (typeof content === 'string') {
        if (!content) throw new ValidationError('Konten pesan tidak boleh kosong');
        if (content.length > limits.maxTextLength) {
            throw new ValidationError(`Teks pesan melebihi batas (${limits.maxTextLength} karakter)`);
        }
        return content;
    }
    if (typeof content !== 'object' || Array.isArray(content) || Buffer.isBuffer(content)) {
        throw new ValidationError('Konten pesan harus berupa string atau object');
    }
    if (Object.keys(content).length === 0) {
        throw new ValidationError('Konten pesan tidak boleh kosong');
    }
    scanContent(content, limits, { nodes: 0, seen: new WeakSet() }, 0);
    return content;
}

function validateMentions(mentions, limits) {
    if (!Array.isArray(mentions)) throw new ValidationError('mentions harus berupa array JID');
    if (mentions.length > limits.maxMentions) {
        throw new ValidationError(`Jumlah mention melebihi batas (${limits.maxMentions})`);
    }
    const seen = new Set();
    const out = [];
    for (const jid of mentions) {
        validateJid(jid, 'JID mention');
        if (!seen.has(jid)) { seen.add(jid); out.push(jid); }
    }
    return out;
}

// ─────────────────────────────────────────────
// BUILD CONTEXT
// ─────────────────────────────────────────────

export function createBuildContext(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new TypeError('[yowtech] Overrides build context harus berupa object');
    }
    return {
        jid: null,
        content: null,
        options: {},
        message: null,
        media: null,
        mentions: [],
        quoted: null,
        interactive: null,
        metadata: {},
        signal: null,
        timeoutMs: null,
        cancelled: false,
        cancelReason: null,
        error: null,
        timestamps: {
            created: Date.now(),
            validated: null,
            prepared: null,
            encoded: null,
        },
        ...overrides,
    };
}

// ─────────────────────────────────────────────
// MESSAGE BUILDER
// ─────────────────────────────────────────────

export class MessageBuilder {
    /**
     * @param {object} [opts] { logger, hooks, metrics, plugins, limits,
     *                          stageTimeoutMs }
     */
    constructor(opts = {}) {
        this._logger = opts.logger ?? null;
        this._hooks = opts.hooks ?? null;
        this._metrics = opts.metrics ?? null;
        this._plugins = opts.plugins ?? null;
        this._limits = validateLimits(opts.limits);
        this._stageTimeoutMs = validateTimeoutMs(opts.stageTimeoutMs, 30_000);
        this._overrides = new Map();
        this._stageMiddlewares = new Map();
        for (const stage of Object.values(BuildStage)) this._stageMiddlewares.set(stage, []);
    }

    get limits() { return this._limits; }

    _validateStage(stageName) {
        if (!STAGE_VALUES.has(stageName)) {
            throw new Error(`[yowtech] Stage builder "${String(stageName).slice(0, 64)}" tidak dikenal`);
        }
        return stageName;
    }

    overrideStage(stageName, fn) {
        this._validateStage(stageName);
        if (typeof fn !== 'function') throw new TypeError('[yowtech] Override stage harus berupa function');
        this._overrides.set(stageName, fn);
        return this;
    }

    /** Hapus override stage (kembali ke handler default). */
    clearOverride(stageName) {
        this._validateStage(stageName);
        this._overrides.delete(stageName);
        return this;
    }

    useStage(stageName, fn) {
        this._validateStage(stageName);
        if (typeof fn !== 'function') throw new TypeError('[yowtech] Middleware stage harus berupa function');
        const list = this._stageMiddlewares.get(stageName);
        if (list.length >= MAX_STAGE_MIDDLEWARES) {
            throw new RangeError(`[yowtech] Batas middleware stage "${stageName}" tercapai (${MAX_STAGE_MIDDLEWARES})`);
        }
        list.push(fn);
        return this;
    }

    removeStageMiddleware(stageName, fn) {
        this._validateStage(stageName);
        const list = this._stageMiddlewares.get(stageName);
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
        return this;
    }

    /**
     * @param {string} jid
     * @param {object|string} content
     * @param {object} [options] generateWAMessage options (+ mentions/quoted)
     * @param {object} [runOpts] { signal, timeoutMs } per-stage
     */
    async build(jid, content, options = {}, runOpts = {}) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new ValidationError('Options pesan harus berupa object');
        }
        // signal/timeout bukan opsi generateWAMessage: pisahkan dari options.
        const { signal: optSignal, timeoutMs: optTimeout, ...messageOptions } = options;
        const ctx = createBuildContext({
            jid, content, options: messageOptions,
            signal: validateSignal(runOpts.signal ?? optSignal),
            timeoutMs: validateTimeoutMs(runOpts.timeoutMs ?? optTimeout, this._stageTimeoutMs),
        });

        await this._runStage(BuildStage.VALIDATE, ctx, async (c) => {
            validateJid(c.jid);
            validateContent(c.content, this._limits);
            c.timestamps.validated = Date.now();
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(BuildStage.NORMALIZE, ctx, async (c) => {
            if (typeof c.content === 'string') c.content = { text: c.content };
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(BuildStage.PREPARE_MEDIA, ctx, async () => {});
        if (ctx.cancelled) return ctx;

        await this._runStage(BuildStage.INTERACTIVE, ctx, async () => {});
        if (ctx.cancelled) return ctx;

        await this._runStage(BuildStage.MENTIONS, ctx, async (c) => {
            const mentions = c.options?.mentions ?? c.content?.mentions ?? c.mentions;
            c.mentions = validateMentions(mentions ?? [], this._limits);
            if (c.mentions.length) {
                c.options = { ...c.options, mentions: c.mentions };
                if (c.content && typeof c.content === 'object' && 'mentions' in c.content) {
                    c.content = { ...c.content, mentions: c.mentions };
                }
            }
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(BuildStage.QUOTED, ctx, async (c) => {
            const quoted = c.options?.quoted ?? c.quoted;
            if (quoted !== null && quoted !== undefined) {
                if (typeof quoted !== 'object' || Array.isArray(quoted)) {
                    throw new ValidationError('quoted harus berupa object pesan');
                }
                scanContent(quoted, this._limits, { nodes: 0, seen: new WeakSet() }, 0);
                c.quoted = quoted;
            }
        });
        if (ctx.cancelled) return ctx;

        // Re-validasi setelah semua stage yang dapat mengubah konten.
        validateJid(ctx.jid);
        validateContent(ctx.content, this._limits);
        ctx.mentions = validateMentions(ctx.mentions ?? [], this._limits);

        await this._runStage(BuildStage.ENCODE, ctx, async (c) => {
            c.timestamps.encoded = Date.now();
            try { this._metrics?.inc('encode.total'); } catch (_) {}
        });
        if (ctx.cancelled) return ctx;

        await this._emitHook(LifecycleEvents.MESSAGE_PREPARED, ctx);
        await this._emitHook(LifecycleEvents.MESSAGE_VALIDATED, ctx);

        await this._runStage(BuildStage.PRE_SEND, ctx, async (c) => {
            c.timestamps.prepared = Date.now();
        });

        return ctx;
    }

    async _runStage(stageName, ctx, defaultFn) {
        if (ctx.cancelled) return;
        const middlewares = [...(this._stageMiddlewares.get(stageName) ?? [])];
        const handler = this._overrides.get(stageName) ?? defaultFn;
        const execute = async (signal) => {
            const previous = ctx.signal;
            if (signal) ctx.signal = signal;
            try {
                let idx = -1;
                const dispatch = async (i) => {
                    if (i <= idx) throw new Error('[yowtech] next() dipanggil lebih dari sekali di stage ' + stageName);
                    idx = i;
                    if (ctx.cancelled) return;
                    if (i < middlewares.length) return middlewares[i](ctx, () => dispatch(i + 1));
                    return handler(ctx);
                };
                await dispatch(0);
            } finally {
                if (signal) ctx.signal = previous ?? null;
            }
        };
        await runWithTimeout(execute, {
            timeoutMs: ctx.timeoutMs,
            signal: ctx.signal,
            label: `Build stage "${stageName}"`,
        });
    }

    async _emitHook(event, ctx) {
        if (this._hooks) try { await this._hooks.emit(event, ctx); } catch (_) {}
    }

    _log(level, msg, data) {
        try {
            if (this._logger?.[level]) this._logger[level](data ?? {}, msg);
            else if (level === 'error') console.error(msg);
        } catch (_) {}
    }
}

export const globalMessageBuilder = new MessageBuilder();
