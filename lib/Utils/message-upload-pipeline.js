/**
 * Upload Pipeline — Pipeline upload media dengan 8 stage yang dapat di-override.
 * Stage: validate → preprocess → compression → thumbnail → encryption → upload → verify → cache
 *
 * - AbortSignal + timeout ditegakkan per stage dan per percobaan upload;
 *   signal diteruskan ke uploadFn lewat ctx.signal.
 * - Timestamp stage hanya diisi bila stage benar-benar melakukan pekerjaan
 *   (tidak ada klaim "encrypted/preprocessed" palsu dari handler default).
 * - Verify hanya menandai terverifikasi bila respons server konsisten
 *   dengan hash/panjang yang diharapkan (bila ada).
 */

import { LifecycleEvents, runWithTimeout, validateTimeoutMs, validateSignal } from './message-pipeline.js';
import { MediaUploadError, ValidationError } from './message-error.js';
import { AdaptiveRetryManager, DEFAULT_MEDIA_POLICY } from './message-retry-adaptive.js';
import { globalMetrics } from './message-metrics.js';
import { globalCache } from './message-cache.js';

export const UploadStage = Object.freeze({
    VALIDATE: 'validate',
    PREPROCESS: 'preprocess',
    COMPRESSION: 'compression',
    THUMBNAIL: 'thumbnail',
    ENCRYPTION: 'encryption',
    UPLOAD: 'upload',
    VERIFY: 'verify',
    CACHE: 'cache',
});

const STAGE_VALUES = new Set(Object.values(UploadStage));
const MAX_STAGE_MIDDLEWARES = 50;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

export function createUploadContext(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new TypeError('[yowtech] Overrides upload context harus berupa object');
    }
    return {
        mediaType: null,
        mimetype: null,
        buffer: null,
        filePath: null,
        stream: null,
        fileLength: null,
        fileSha256: null,
        fileEncSha256: null,
        mediaKey: null,
        iv: null,
        cipherKey: null,
        macKey: null,
        thumbnail: null,
        thumbnailWidth: null,
        thumbnailHeight: null,
        uploadUrl: null,
        directPath: null,
        mediaKeyTimestamp: null,
        cached: false,
        cacheKey: null,
        uploadDurationMs: null,
        retryCount: 0,
        cancelled: false,
        cancelReason: null,
        verified: false,
        verification: null,
        signal: null,
        timeoutMs: null,
        maxBytes: null,
        error: null,
        metadata: {},
        options: {},
        timestamps: {
            start: null,
            validated: null,
            preprocessed: null,
            encrypted: null,
            uploaded: null,
            verified: null,
            cached: null,
        },
        ...overrides,
    };
}

function hashesEqual(a, b) {
    const toBuf = (v) => {
        if (Buffer.isBuffer(v)) return v;
        if (v instanceof Uint8Array) return Buffer.from(v);
        if (typeof v === 'string') {
            return /^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0
                ? Buffer.from(v, 'hex')
                : Buffer.from(v, 'base64');
        }
        return null;
    };
    const ba = toBuf(a);
    const bb = toBuf(b);
    return Boolean(ba && bb && ba.length === bb.length && ba.equals(bb));
}

export class UploadPipeline {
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
        this._timeoutMs = validateTimeoutMs(opts.timeoutMs, 120_000);
        this._stageTimeoutMs = validateTimeoutMs(opts.stageTimeoutMs, this._timeoutMs);
        const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
        if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
            throw new RangeError('[yowtech] maxBytes upload harus angka finite > 0');
        }
        this._maxBytes = maxBytes;
        this._retryMgr = new AdaptiveRetryManager({ logger: this._logger, metrics: this._metrics });
        this._overrides = new Map();
        this._stageMiddlewares = new Map();
        for (const stage of Object.values(UploadStage)) this._stageMiddlewares.set(stage, []);
    }

    _validateStage(stageName) {
        if (!STAGE_VALUES.has(stageName)) {
            throw new Error(`[yowtech] Stage upload "${String(stageName).slice(0, 64)}" tidak dikenal`);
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
     * @param {object} ctx UploadContext (signal/timeoutMs/maxBytes opsional)
     * @param {Function} uploadFn async (ctx) => { url, directPath, ... }
     * @param {object} [runOpts] { signal, timeoutMs }
     */
    async run(ctx, uploadFn, runOpts = {}) {
        if (!ctx || typeof ctx !== 'object') throw new TypeError('[yowtech] Upload context harus berupa object');
        if (typeof uploadFn !== 'function') throw new MediaUploadError('uploadFn tidak disediakan');
        ctx.timestamps = ctx.timestamps || {};
        ctx.timestamps.start = Date.now();
        ctx.signal = validateSignal(runOpts.signal ?? ctx.signal ?? ctx.options?.signal);
        ctx.timeoutMs = validateTimeoutMs(runOpts.timeoutMs ?? ctx.timeoutMs, this._timeoutMs);
        const maxBytes = ctx.maxBytes ?? this._maxBytes;
        if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
            throw new ValidationError('maxBytes upload tidak valid');
        }
        ctx.maxBytes = maxBytes;
        const expectedSha256 = ctx.fileSha256 ?? null;
        const expectedLength = ctx.fileLength ?? null;

        await this._emitHook(LifecycleEvents.MEDIA_UPLOAD_START, ctx);

        await this._runStage(UploadStage.VALIDATE, ctx, async (c) => {
            if (!c.buffer && !c.filePath && !c.stream) {
                throw new ValidationError('Upload membutuhkan buffer, filePath, atau stream');
            }
            if (typeof c.mediaType !== 'string' || !c.mediaType || c.mediaType.length > 64) {
                throw new ValidationError('mediaType wajib diisi (string maks 64 karakter)');
            }
            if (c.buffer !== null && c.buffer !== undefined) {
                if (!Buffer.isBuffer(c.buffer) && !(c.buffer instanceof Uint8Array)) {
                    throw new ValidationError('buffer upload harus Buffer/Uint8Array');
                }
                if (c.buffer.byteLength === 0) throw new ValidationError('buffer upload kosong');
                if (c.buffer.byteLength > c.maxBytes) {
                    throw new ValidationError(`buffer upload melebihi batas (${c.maxBytes} byte)`);
                }
            }
            if (c.filePath !== null && c.filePath !== undefined
                && (typeof c.filePath !== 'string' || !c.filePath || c.filePath.length > 4096)) {
                throw new ValidationError('filePath upload tidak valid');
            }
            if (c.fileLength !== null && c.fileLength !== undefined) {
                if (typeof c.fileLength !== 'number' || !Number.isFinite(c.fileLength)
                    || c.fileLength < 0 || c.fileLength > c.maxBytes) {
                    throw new ValidationError('fileLength upload tidak valid/melebihi batas');
                }
            }
            if (c.cacheKey !== null && c.cacheKey !== undefined
                && (typeof c.cacheKey !== 'string' || !c.cacheKey || c.cacheKey.length > 256)) {
                throw new ValidationError('cacheKey upload tidak valid');
            }
            c.timestamps.validated = Date.now();
        });
        if (ctx.cancelled) return ctx;

        // Stage passthrough: handler default tidak melakukan apa-apa dan
        // TIDAK mengisi timestamp. Override plugin yang bekerja boleh
        // mengisi timestamp-nya sendiri.
        await this._runStage(UploadStage.PREPROCESS, ctx, async () => {});
        if (ctx.cancelled) return ctx;
        await this._runStage(UploadStage.COMPRESSION, ctx, async () => {});
        if (ctx.cancelled) return ctx;
        await this._runStage(UploadStage.THUMBNAIL, ctx, async () => {});
        if (ctx.cancelled) return ctx;
        await this._runStage(UploadStage.ENCRYPTION, ctx, async () => {});
        if (ctx.cancelled) return ctx;

        await this._runStage(UploadStage.UPLOAD, ctx, async (c) => {
            const start = Date.now();
            const operationId = c.cacheKey
                ? `upload_${c.cacheKey}`
                : `upload_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
            const result = await this._retryMgr.run(
                async ({ signal, attempt }) => {
                    c.retryCount = attempt - 1;
                    const previous = c.signal;
                    c.signal = signal ?? previous;
                    try {
                        return await uploadFn(c);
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
                    // Kunci stabil hanya bila pemanggil menyediakannya.
                    idempotencyKey: c.idempotencyKey ?? c.cacheKey ?? undefined,
                }
            );
            if (!result || typeof result !== 'object') {
                throw new MediaUploadError('uploadFn tidak mengembalikan hasil upload');
            }
            c.uploadUrl = result.url ?? result.uploadUrl ?? c.uploadUrl;
            c.directPath = result.directPath ?? c.directPath;
            c.mediaKey = result.mediaKey ?? c.mediaKey;
            c.fileEncSha256 = result.fileEncSha256 ?? c.fileEncSha256;
            c.fileSha256 = result.fileSha256 ?? c.fileSha256;
            c.fileLength = result.fileLength ?? c.fileLength;
            c.mediaKeyTimestamp = result.mediaKeyTimestamp ?? c.mediaKeyTimestamp;
            c.uploadDurationMs = Date.now() - start;
            c.timestamps.uploaded = Date.now();
            try {
                this._metrics?.inc('media.upload.total');
                this._metrics?.observe('upload.duration_ms', c.uploadDurationMs);
            } catch (_) {}
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(UploadStage.VERIFY, ctx, async (c) => {
            if (!c.directPath && !c.uploadUrl) {
                throw new MediaUploadError('Upload selesai tapi tidak ada directPath/url');
            }
            const verification = { serverResponse: true, checksum: null, length: null };
            if (expectedSha256 && c.fileSha256) {
                verification.checksum = hashesEqual(expectedSha256, c.fileSha256);
                if (!verification.checksum) {
                    throw new MediaUploadError('fileSha256 hasil upload tidak cocok dengan yang diharapkan');
                }
            }
            if (expectedLength !== null && c.fileLength !== null && c.fileLength !== undefined) {
                verification.length = Number(c.fileLength) === Number(expectedLength);
                if (!verification.length) {
                    throw new MediaUploadError('fileLength hasil upload tidak cocok dengan yang diharapkan');
                }
            }
            c.verification = verification;
            // "Terverifikasi" hanya bila ada pemeriksaan nyata yang lolos,
            // bukan sekadar karena stage verify dilewati.
            c.verified = verification.checksum === true || verification.length === true;
            if (c.verified) c.timestamps.verified = Date.now();
        });
        if (ctx.cancelled) return ctx;

        await this._runStage(UploadStage.CACHE, ctx, async (c) => {
            if (c.cacheKey && this._cache) {
                const stored = await this._cache.mediaUpload.set(c.cacheKey, {
                    url: c.uploadUrl, directPath: c.directPath,
                    mediaKey: c.mediaKey, fileEncSha256: c.fileEncSha256,
                    fileSha256: c.fileSha256, fileLength: c.fileLength,
                    mediaKeyTimestamp: c.mediaKeyTimestamp,
                }, 5 * 60 * 1000);
                c.cached = stored !== false;
                if (c.cached) c.timestamps.cached = Date.now();
            }
        });

        await this._emitHook(LifecycleEvents.MEDIA_UPLOAD_END, ctx);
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
        // Stage upload sudah punya timeout per-percobaan di retry manager;
        // timeout stage di sini adalah batas keseluruhan stage.
        await runWithTimeout(execute, {
            timeoutMs: stageName === UploadStage.UPLOAD ? null : this._stageTimeoutMs,
            signal: ctx.signal,
            label: `Upload stage "${stageName}"`,
        });
    }

    async _emitHook(event, ctx) {
        if (this._hooks) try { await this._hooks.emit(event, ctx); } catch (_) {}
    }
}

export const globalUploadPipeline = new UploadPipeline();
