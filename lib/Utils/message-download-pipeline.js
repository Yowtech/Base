/**
 * Download Pipeline — Streaming download dengan progress, cancel, retry, checksum, cache.
 * Stage: validate → checkCache → request → decrypt → verify → cache
 *
 * - AbortSignal + timeout per stage/per percobaan; signal ke downloadFn
 *   lewat ctx.signal.
 * - Verify benar-benar memeriksa SHA-256/panjang bila nilai harapan ada;
 *   ketidakcocokan adalah error, dan timestamp "verified" hanya diisi
 *   bila pemeriksaan nyata lolos. Entri cache yang korup dibuang dan
 *   download dilanjutkan, bukan disajikan.
 */

import { createHash } from 'crypto';
import { LifecycleEvents, runWithTimeout, validateTimeoutMs, validateSignal } from './message-pipeline.js';
import { MediaDownloadError, ValidationError } from './message-error.js';
import { AdaptiveRetryManager, DEFAULT_MEDIA_POLICY } from './message-retry-adaptive.js';
import { globalMetrics } from './message-metrics.js';
import { globalCache } from './message-cache.js';

export const DownloadStage = Object.freeze({
    VALIDATE: 'validate',
    CHECK_CACHE: 'checkCache',
    REQUEST: 'request',
    DECRYPT: 'decrypt',
    VERIFY: 'verify',
    CACHE: 'cache',
});

const STAGE_VALUES = new Set(Object.values(DownloadStage));
const MAX_STAGE_MIDDLEWARES = 50;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

export function createDownloadContext(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new TypeError('[yowtech] Overrides download context harus berupa object');
    }
    return {
        url: null,
        directPath: null,
        mediaKey: null,
        mediaType: null,
        mimetype: null,
        fileEncSha256: null,
        fileSha256: null,
        fileLength: null,
        buffer: null,
        stream: null,
        progressBytes: 0,
        totalBytes: null,
        cached: false,
        cacheKey: null,
        checksum: null,
        cancelled: false,
        cancelReason: null,
        verified: false,
        verification: null,
        signal: null,
        timeoutMs: null,
        maxBytes: null,
        retryCount: 0,
        error: null,
        metadata: {},
        options: {},
        onProgress: null,
        timestamps: {
            start: null,
            requested: null,
            decrypted: null,
            verified: null,
            cached: null,
        },
        ...overrides,
    };
}

function expectedHashBuffer(value) {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') {
        return /^[0-9a-fA-F]{64}$/.test(value)
            ? Buffer.from(value, 'hex')
            : Buffer.from(value, 'base64');
    }
    return null;
}

/**
 * Periksa buffer terhadap fileSha256/fileLength harapan.
 * @returns {{checksum: boolean|null, length: boolean|null}}
 * @throws MediaDownloadError bila ada nilai harapan yang tidak cocok,
 *         atau hash harapan ada tetapi tidak dapat diperiksa.
 */
export function verifyDownloadedBuffer(ctx) {
    const result = { checksum: null, length: null };
    const expectedHash = expectedHashBuffer(ctx.fileSha256);
    if (ctx.fileSha256 && !expectedHash) {
        throw new MediaDownloadError('fileSha256 harapan tidak dapat dibaca untuk verifikasi');
    }
    if (expectedHash) {
        if (!ctx.buffer) {
            throw new MediaDownloadError('fileSha256 tersedia tetapi buffer kosong; tidak dapat memverifikasi stream');
        }
        const actual = createHash('sha256').update(ctx.buffer).digest();
        result.checksum = actual.length === expectedHash.length && actual.equals(expectedHash);
        ctx.checksum = actual.toString('base64');
        if (!result.checksum) {
            throw new MediaDownloadError('Checksum SHA-256 hasil download tidak cocok');
        }
    }
    if (ctx.fileLength !== null && ctx.fileLength !== undefined && ctx.buffer) {
        result.length = ctx.buffer.byteLength === Number(ctx.fileLength);
        if (!result.length) {
            throw new MediaDownloadError(
                `Panjang hasil download (${ctx.buffer.byteLength}) tidak cocok dengan fileLength (${ctx.fileLength})`
            );
        }
    }
    return result;
}

export class DownloadPipeline {
    /**
     * @param {object} [opts] { logger, hooks, metrics, cache, retryPolicy,
     *                          timeoutMs, stageTimeoutMs, maxBytes }
     */
    constructor(opts = {}) {
        this._logger = opts.logger ?? null;
        this._hooks = opts.hooks ?? null;
        this._metrics = opts.metrics ?? globalMetrics;
        this._cache = opts.cache ?? globalCache;
        this._retryPolicy = opts.retryPolicy ?? DEFAULT_MEDIA_POLICY;
        this._timeoutMs = validateTimeoutMs(opts.timeoutMs, 60_000);
        this._stageTimeoutMs = validateTimeoutMs(opts.stageTimeoutMs, this._timeoutMs);
        const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
        if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
            throw new RangeError('[yowtech] maxBytes download harus angka finite > 0');
        }
        this._maxBytes = maxBytes;
        this._retryMgr = new AdaptiveRetryManager({ logger: this._logger, metrics: this._metrics });
        this._overrides = new Map();
        this._stageMiddlewares = new Map();
        for (const stage of Object.values(DownloadStage)) this._stageMiddlewares.set(stage, []);
    }

    _validateStage(stageName) {
        if (!STAGE_VALUES.has(stageName)) {
            throw new Error(`[yowtech] Stage download "${String(stageName).slice(0, 64)}" tidak dikenal`);
        }
        return stageName;
    }

    overrideStage(stageName, fn) {
        this._validateStage(stageName);
        if (typeof fn !== 'function') throw new TypeError('[yowtech] Override stage harus berupa function');
        this._overrides.set(stageName, fn);
        return this;
    }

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
     * @param {object} ctx DownloadContext (signal/timeoutMs/maxBytes opsional)
     * @param {Function} downloadFn async (ctx) => Buffer|{buffer,stream}
     * @param {object} [runOpts] { signal, timeoutMs }
     */
    async run(ctx, downloadFn, runOpts = {}) {
        if (!ctx || typeof ctx !== 'object') throw new TypeError('[yowtech] Download context harus berupa object');
        if (typeof downloadFn !== 'function') throw new MediaDownloadError('downloadFn tidak disediakan');
        ctx.timestamps = ctx.timestamps || {};
        ctx.timestamps.start = Date.now();
        ctx.signal = validateSignal(runOpts.signal ?? ctx.signal ?? ctx.options?.signal);
        ctx.timeoutMs = validateTimeoutMs(runOpts.timeoutMs ?? ctx.timeoutMs, this._timeoutMs);
        const maxBytes = ctx.maxBytes ?? this._maxBytes;
        if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
            throw new ValidationError('maxBytes download tidak valid');
        }
        ctx.maxBytes = maxBytes;

        await this._emitHook(LifecycleEvents.MEDIA_DOWNLOAD_START, ctx);

        await this._runStage(DownloadStage.VALIDATE, ctx, async (c) => {
            if (!c.url && !c.directPath) throw new ValidationError('URL atau directPath wajib diisi');
            if (c.url !== null && c.url !== undefined
                && (typeof c.url !== 'string' || c.url.length > 8192)) {
                throw new ValidationError('URL download tidak valid');
            }
            if (!c.mediaKey) throw new ValidationError('mediaKey wajib diisi');
            if (c.fileLength !== null && c.fileLength !== undefined) {
                if (typeof c.fileLength !== 'number' || !Number.isFinite(c.fileLength)
                    || c.fileLength < 0 || c.fileLength > c.maxBytes) {
                    throw new ValidationError('fileLength download tidak valid/melebihi batas');
                }
            }
            if (c.cacheKey !== null && c.cacheKey !== undefined
                && (typeof c.cacheKey !== 'string' || !c.cacheKey || c.cacheKey.length > 256)) {
                throw new ValidationError('cacheKey download tidak valid');
            }
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(DownloadStage.CHECK_CACHE, ctx, async (c) => {
            if (!c.cacheKey || !this._cache) return;
            const cached = await this._cache.mediaUpload.get(c.cacheKey);
            const buffer = cached?.buffer ?? (Buffer.isBuffer(cached) ? cached : null);
            if (!buffer) return;
            if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) return;
            const candidate = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
            if (candidate.byteLength > c.maxBytes) {
                await this._cache.mediaUpload.delete(c.cacheKey).catch(() => {});
                return;
            }
            // Entri cache harus lolos verifikasi yang sama; korup = buang & unduh ulang.
            try {
                const verification = verifyDownloadedBuffer({ ...c, buffer: candidate });
                c.buffer = candidate;
                c.cached = true;
                c.verification = verification;
                c.verified = verification.checksum === true || verification.length === true;
                if (c.verified) c.timestamps.verified = Date.now();
                c.cancelled = true;
                c.cancelReason = 'cache_hit';
            } catch (_) {
                await this._cache.mediaUpload.delete(c.cacheKey).catch(() => {});
            }
        });
        if (ctx.cached && ctx.cancelReason === 'cache_hit') {
            ctx.cancelled = false;
            ctx.cancelReason = null;
            await this._emitHook(LifecycleEvents.MEDIA_DOWNLOAD_END, ctx);
            return ctx;
        }
        if (ctx.cancelled) return ctx;

        await this._runStage(DownloadStage.REQUEST, ctx, async (c) => {
            const start = Date.now();
            const operationId = c.cacheKey
                ? `download_${c.cacheKey}`
                : `download_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
            const result = await this._retryMgr.run(
                async ({ signal, attempt }) => {
                    c.retryCount = attempt - 1;
                    const previous = c.signal;
                    c.signal = signal ?? previous;
                    try {
                        return await downloadFn(c);
                    } finally {
                        c.signal = previous;
                    }
                },
                this._retryPolicy,
                operationId,
                {
                    mediaType: c.mediaType,
                    signal: c.signal,
                    timeoutMs: c.timeoutMs,
                    idempotent: true, // GET/unduhan aman diulang
                }
            );
            if (Buffer.isBuffer(result) || result instanceof Uint8Array) {
                c.buffer = Buffer.isBuffer(result) ? result : Buffer.from(result);
            } else if (result && typeof result === 'object') {
                const buffer = result.buffer ?? null;
                c.buffer = Buffer.isBuffer(buffer) ? buffer
                    : buffer instanceof Uint8Array ? Buffer.from(buffer) : null;
                c.stream = result.stream ?? (typeof result.pipe === 'function' ? result : null);
                if (!c.buffer && !c.stream && result !== null) {
                    throw new MediaDownloadError('downloadFn mengembalikan hasil tanpa buffer/stream');
                }
            } else {
                throw new MediaDownloadError('downloadFn tidak mengembalikan buffer/stream');
            }
            if (c.buffer && c.buffer.byteLength > c.maxBytes) {
                const size = c.buffer.byteLength;
                c.buffer = null;
                throw new MediaDownloadError(`Hasil download melebihi batas (${size} > ${c.maxBytes} byte)`);
            }
            c.timestamps.requested = Date.now();
            try {
                this._metrics?.inc('media.download.total');
                this._metrics?.observe('download.duration_ms', Date.now() - start);
            } catch (_) {}
        });
        if (ctx.cancelled) return ctx;

        // Dekripsi dilakukan downloadFn/Baileys; handler default tidak
        // mengklaim timestamp decrypted. Override boleh mengisinya.
        await this._runStage(DownloadStage.DECRYPT, ctx, async () => {});
        if (ctx.cancelled) return ctx;

        await this._runStage(DownloadStage.VERIFY, ctx, async (c) => {
            if (!c.buffer && !c.stream) {
                throw new MediaDownloadError('Download selesai tapi buffer/stream kosong');
            }
            if (c.buffer && c.buffer.byteLength === 0 && Number(c.fileLength ?? 0) !== 0) {
                throw new MediaDownloadError('Download selesai tapi buffer kosong');
            }
            const verification = verifyDownloadedBuffer(c);
            c.verification = verification;
            c.verified = verification.checksum === true || verification.length === true;
            if (c.verified) c.timestamps.verified = Date.now();
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(DownloadStage.CACHE, ctx, async (c) => {
            if (c.cacheKey && c.buffer && this._cache) {
                const stored = await this._cache.mediaUpload.set(
                    c.cacheKey, { buffer: c.buffer }, 10 * 60 * 1000
                );
                c.cached = stored !== false;
                if (c.cached) c.timestamps.cached = Date.now();
            }
        });

        await this._emitHook(LifecycleEvents.MEDIA_DOWNLOAD_END, ctx);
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
                    if (i <= idx) throw new Error('[yowtech] next() di stage ' + stageName + ' dipanggil 2x');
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
            timeoutMs: stageName === DownloadStage.REQUEST ? null : this._stageTimeoutMs,
            signal: ctx.signal,
            label: `Download stage "${stageName}"`,
        });
    }

    async _emitHook(event, ctx) {
        if (this._hooks) try { await this._hooks.emit(event, ctx); } catch (_) {}
    }
}

export const globalDownloadPipeline = new DownloadPipeline();
