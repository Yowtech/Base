/**
 * MessageFramework — Entry point utama yang menggabungkan semua sistem:
 * Pipeline, Hook, Queue, Cache, Metrics, Logger, Retry, Plugin, Builder.
 *
 * Digunakan oleh messages-send.js dan messages-recv.js sebagai fondasi framework.
 *
 * - attach()/teardown() idempoten; listener socket selalu dilepas saat
 *   teardown atau saat attach ke socket lain.
 * - Plugin di-re-export sebagai MessagePluginManager (bukan PluginManager)
 *   agar tidak ambigu dengan PluginManager dari enchanted-utils.
 * - Retry pengiriman memakai messageId stabil dari context; tanpa
 *   messageId stabil, operasi non-idempoten tidak di-retry membabi buta.
 */

import { randomUUID } from 'crypto';
import {
    PipelineRegistry, HookSystem, createMessageContext, LifecycleEvents,
    validateTimeoutMs, validateSignal, validateFailPolicy,
} from './message-pipeline.js';
import { PipelineLogger, pipelineLogger } from './message-logger.js';
import { MetricsRegistry, globalMetrics } from './message-metrics.js';
import { MessageQueue, QueueManager, globalQueueManager } from './message-queue.js';
import { CacheRegistry, globalCache } from './message-cache.js';
import { AdaptiveRetryManager, DEFAULT_SEND_POLICY, DEFAULT_MEDIA_POLICY } from './message-retry-adaptive.js';
import { PluginManager as MessagePluginManager, globalPluginManager } from './message-plugin.js';
import { MessageBuilder, globalMessageBuilder, createBuildContext } from './message-builder.js';
import { UploadPipeline, globalUploadPipeline, createUploadContext } from './message-upload-pipeline.js';
import { DownloadPipeline, globalDownloadPipeline, createDownloadContext } from './message-download-pipeline.js';
import { normalizeToPipelineError } from './message-error.js';

// ─────────────────────────────────────────────
// FRAMEWORK CLASS
// ─────────────────────────────────────────────

export class MessageFramework {
    /**
     * @param {object} config — Baileys socket config (+ opsi framework* /
     *   sendQueue* / *RetryPolicy / plugin* / hook* / pipelineTimeoutMs)
     */
    constructor(config = {}) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new TypeError('[yowtech] Config framework harus berupa object');
        }
        const logger = config.logger ?? null;
        this._hookFailPolicy = validateFailPolicy(config.hookFailPolicy, 'isolate');
        this._hookTimeoutMs = validateTimeoutMs(config.hookTimeoutMs, 5_000);
        this._pipelineTimeoutMs = validateTimeoutMs(config.pipelineTimeoutMs, 30_000);

        // Safe default: INFO, bukan DEBUG.
        this.logger = new PipelineLogger({
            logger,
            prefix: '[yowtech]',
            minLevel: config.frameworkLogLevel ?? 2, // INFO
        });

        this.metrics = new MetricsRegistry(config.frameworkMetricsOpts || {});

        this.cache = new CacheRegistry({
            adapter: config.frameworkCacheAdapter,
            ...(config.frameworkCacheOpts || {}),
        });

        this.hooks = new HookSystem({
            timeoutMs: this._hookTimeoutMs,
            failPolicy: this._hookFailPolicy,
        });
        this.pipeline = new PipelineRegistry({
            timeoutMs: this._pipelineTimeoutMs,
            hookOpts: { timeoutMs: this._hookTimeoutMs, failPolicy: this._hookFailPolicy },
        });
        // Satu HookSystem bersama untuk framework + pipeline.
        this.pipeline.hooks = this.hooks;

        this.queue = new QueueManager();
        this.sendQueue = this.queue.getQueue('send', {
            maxSize: config.sendQueueMaxSize ?? 10_000,
            concurrency: config.sendQueueConcurrency ?? 5,
            rateLimitPerSec: config.sendQueueRateLimit ?? 20,
            rateLimitBurst: config.sendQueueBurst ?? 30,
            deduplication: config.sendQueueDedup !== false,
            onError: (err, item) => {
                this.logger.error(`Queue send error [${item.id}]: ${err?.message}`, { err });
                try { this.metrics.inc('errors.total'); } catch (_) {}
            },
            onMetrics: (event, data) => {
                try {
                    if (event === 'enqueued') this.metrics.inc('queue.enqueued');
                    if (event === 'dequeued') this.metrics.inc('queue.dequeued');
                    if (event === 'dropped') this.metrics.inc('queue.dropped');
                    if (data?.waitMs !== undefined) this.metrics.observe('queue.wait_ms', Math.max(0, data.waitMs));
                    if (data?.size !== undefined) this.metrics.set('queue.size', data.size);
                } catch (_) {}
            },
        });

        this.retryManager = new AdaptiveRetryManager({
            logger,
            metrics: this.metrics,
            hooks: this.hooks,
        });

        this.plugins = new MessagePluginManager({
            logger,
            hooks: this.hooks,
            metrics: this.metrics,
            timeoutMs: config.pluginTimeoutMs,
            installTimeoutMs: config.pluginInstallTimeoutMs,
            failPolicy: config.pluginFailPolicy,
            receiveFailPolicy: config.pluginReceiveFailPolicy,
        });

        this.builder = new MessageBuilder({
            logger,
            hooks: this.hooks,
            metrics: this.metrics,
            plugins: this.plugins,
            limits: config.builderLimits,
            stageTimeoutMs: config.builderStageTimeoutMs,
        });

        this.uploadPipeline = new UploadPipeline({
            logger,
            hooks: this.hooks,
            metrics: this.metrics,
            cache: this.cache,
            retryPolicy: config.mediaRetryPolicy ?? DEFAULT_MEDIA_POLICY,
            timeoutMs: config.mediaUploadTimeoutMs ?? 120_000,
            maxBytes: config.mediaUploadMaxBytes,
        });

        this.downloadPipeline = new DownloadPipeline({
            logger,
            hooks: this.hooks,
            metrics: this.metrics,
            cache: this.cache,
            retryPolicy: config.mediaRetryPolicy ?? DEFAULT_MEDIA_POLICY,
            timeoutMs: config.mediaDownloadTimeoutMs ?? 60_000,
            maxBytes: config.mediaDownloadMaxBytes,
        });

        this.sendPolicy = config.sendRetryPolicy ?? DEFAULT_SEND_POLICY;
        this.mediaPolicy = config.mediaRetryPolicy ?? DEFAULT_MEDIA_POLICY;

        this._config = config;
        this._attached = false;
        this._teardownPromise = null;
        this._evListeners = []; // { ev, event, handler }
        this.socket = null;
    }

    // ─────────────────────────────────────────
    // ATTACH / TEARDOWN
    // ─────────────────────────────────────────

    /**
     * Attach framework ke socket Baileys. Idempoten untuk socket yang sama;
     * attach ke socket lain melepas listener socket lama terlebih dahulu.
     */
    attach(socket) {
        if (this._attached && this.socket === socket) return this;
        if (this._attached) this._detachSocketListeners();
        this._teardownPromise = null;
        this.socket = socket ?? null;

        // Queue yang dihentikan teardown sebelumnya dapat dipakai lagi.
        try { this.queue.resumeAll(); } catch (_) {}

        if (socket?.ev) {
            this.plugins.attach(socket, this.pipeline);
            this._listen(socket.ev, 'messages.upsert', (payload) => {
                const messages = payload?.messages;
                if (payload?.type === 'notify') {
                    this._inc('messages.received.total', Array.isArray(messages) ? messages.length : 1);
                }
            });
            this._listen(socket.ev, 'messages.update', (updates) => {
                this._inc('messages.updated.total', Array.isArray(updates) ? updates.length : 1);
            });
            this._listen(socket.ev, 'connection.update', (update) => {
                try {
                    const gauge = this.metrics.gauge('connections.active');
                    if (update?.connection === 'open') gauge.inc();
                    if (update?.connection === 'close') gauge.set(Math.max(0, gauge.value - 1));
                } catch (_) {}
            });
        }

        if (this._config.logger) {
            const target = this._config.logger;
            this.logger.setCustomLogger((level, msg, data) => {
                if (typeof target?.[level] === 'function') target[level](data ?? {}, msg);
            });
        }

        this._attached = true;
        this.logger.info('MessageFramework berhasil di-attach ke socket');
        return this;
    }

    _listen(ev, event, handler) {
        if (typeof ev?.on !== 'function') return;
        ev.on(event, handler);
        this._evListeners.push({ ev, event, handler });
    }

    _detachSocketListeners() {
        for (const { ev, event, handler } of this._evListeners) {
            try {
                if (typeof ev.off === 'function') ev.off(event, handler);
                else if (typeof ev.removeListener === 'function') ev.removeListener(event, handler);
            } catch (_) {}
        }
        this._evListeners = [];
    }

    /**
     * Teardown — dipanggil saat socket ditutup. Idempoten (pemanggilan
     * bersamaan/berulang berbagi satu proses) dan selalu melepas listener
     * socket, wiring plugin, hook, dan middleware.
     */
    teardown() {
        if (this._teardownPromise) return this._teardownPromise;
        this._teardownPromise = (async () => {
            this._detachSocketListeners();
            try { this.sendQueue?.stop(); } catch (_) {}
            try { this.queue?.stopAll(); } catch (_) {}
            try { await this.plugins?.uninstallAll?.(); } catch (_) {}
            try { this.pipeline?.clearAll?.(); } catch (_) {}
            try { this.hooks?.removeAll(); } catch (_) {}
            try { this.logger.setCustomLogger(null); } catch (_) {}
            this.socket = null;
            this._attached = false;
            this.logger.info('MessageFramework di-teardown');
        })();
        return this._teardownPromise;
    }

    get attached() { return this._attached; }

    // ─────────────────────────────────────────
    // CONTEXT FACTORIES
    // ─────────────────────────────────────────

    createContext(overrides = {}) {
        return createMessageContext({ socket: this.socket, ...overrides });
    }
    createBuildContext(overrides = {}) { return createBuildContext(overrides); }
    createUploadContext(overrides = {}) { return createUploadContext(overrides); }
    createDownloadContext(overrides = {}) { return createDownloadContext(overrides); }

    // ─────────────────────────────────────────
    // PLUGIN / MIDDLEWARE / HOOK SHORTCUTS
    // ─────────────────────────────────────────

    async use(plugin) { await this.plugins.install(plugin); return this; }

    middleware(pipelineName, fn, priority = 0) {
        this.pipeline.use(pipelineName, fn, priority);
        return this;
    }

    hook(event, handler) { this.hooks.on(event, handler); return this; }

    // ─────────────────────────────────────────
    // QUEUE SEND
    // ─────────────────────────────────────────

    queueSend(sendFn, opts = {}) {
        return this.sendQueue.enqueue(sendFn, opts);
    }

    // ─────────────────────────────────────────
    // METRICS
    // ─────────────────────────────────────────

    getMetrics() {
        return {
            framework: this.metrics.getAll(),
            queues: this.queue.getAllStats(),
            cache: this.cache.stats,
            retry: this.retryManager.getStats(),
            plugins: this.plugins.list(),
        };
    }

    // ─────────────────────────────────────────
    // PIPELINE RUNNERS
    // ─────────────────────────────────────────

    _prepareCtx(ctx, fnName) {
        if (!ctx || typeof ctx !== 'object') {
            throw new TypeError(`[yowtech] Context ${fnName} harus berupa object`);
        }
        ctx.metadata = ctx.metadata || {};
        ctx.timestamps = ctx.timestamps || {};
        ctx.signal = validateSignal(ctx.signal ?? ctx.options?.signal);
        ctx.timeoutMs = validateTimeoutMs(ctx.timeoutMs, this._pipelineTimeoutMs);
        return ctx;
    }

    /**
     * Jalankan full send pipeline: before → relay (retry) → after + hooks.
     * relayFn menerima { attempt, messageId, idempotencyKey, signal };
     * messageId sama di semua percobaan. Hanya msgId yang disediakan
     * pemanggil (ctx.metadata.msgId) yang dihitung sebagai kunci
     * idempotensi: ID buatan framework tidak berguna bila relayFn
     * mengabaikannya, jadi tanpa msgId pemanggil operasi tidak di-retry
     * (kecuali policy mengizinkan retryNonIdempotent).
     */
    async runSendPipeline(relayFn, ctx) {
        if (typeof relayFn !== 'function') throw new TypeError('[yowtech] relayFn harus berupa function');
        this._prepareCtx(ctx, 'send pipeline');
        const start = Date.now();
        const suppliedMsgId = ctx.metadata.msgId ? String(ctx.metadata.msgId) : null;
        if (!suppliedMsgId) ctx.metadata.msgId = randomUUID().replace(/-/g, '').toUpperCase();
        const messageId = String(ctx.metadata.msgId);

        await this._emitHook(LifecycleEvents.SEND_START, ctx);
        await this.pipeline.beforeSend.run(ctx, async () => {});
        if (ctx.cancelled) {
            this.logger.info(`[Framework] Send dibatalkan: ${ctx.jid}`);
            this._inc('messages.cancelled.total');
            return null;
        }

        let result;
        try {
            result = await this.retryManager.run(
                (info) => relayFn(info),
                ctx.retry?.policy ?? this.sendPolicy,
                `send_${messageId}`,
                {
                    type: 'send',
                    jid: ctx.jid,
                    messageId,
                    idempotencyKey: suppliedMsgId ?? undefined,
                    signal: ctx.signal,
                    // Timeout per percobaan hanya bila pemanggil memintanya
                    // secara eksplisit; default pipeline tidak memotong relay.
                    timeoutMs: ctx.options?.attemptTimeoutMs ?? null,
                }
            );
            this._inc('messages.sent.total');
            this._observe('send.duration_ms', Date.now() - start);
            ctx.result = result;
            ctx.timestamps.sent = Date.now();
        } catch (err) {
            ctx.error = normalizeToPipelineError(err);
            this._inc('messages.failed.total');
            this._inc('errors.total');
            await this._emitHook(LifecycleEvents.SEND_FAILED, ctx);
            throw ctx.error;
        }

        await this.pipeline.afterSend.run(ctx, async () => {});
        await this._emitHook(LifecycleEvents.SEND_FINISH, ctx);
        return result;
    }

    async runReceivePipeline(processFn, ctx) {
        if (typeof processFn !== 'function') throw new TypeError('[yowtech] processFn harus berupa function');
        this._prepareCtx(ctx, 'receive pipeline');
        const start = Date.now();
        await this._emitHook(LifecycleEvents.MESSAGE_RECEIVE, ctx);
        await this.pipeline.beforeReceive.run(ctx, async () => {});
        if (ctx.cancelled) return null;

        let result;
        try {
            result = await processFn({ signal: ctx.signal });
            this._observe('receive.duration_ms', Date.now() - start);
            ctx.result = result;
            ctx.timestamps.received = Date.now();
        } catch (err) {
            ctx.error = normalizeToPipelineError(err);
            this._inc('errors.total');
            throw ctx.error;
        }

        await this.pipeline.afterReceive.run(ctx, async () => {});
        return result;
    }

    async runDecodePipeline(decodeFn, ctx) {
        if (typeof decodeFn !== 'function') throw new TypeError('[yowtech] decodeFn harus berupa function');
        this._prepareCtx(ctx, 'decode pipeline');
        const start = Date.now();
        await this._emitHook(LifecycleEvents.MESSAGE_DECODE, ctx);
        await this.pipeline.beforeDecode.run(ctx, async () => {});
        if (ctx.cancelled) return null;

        let result;
        try {
            result = await decodeFn({ signal: ctx.signal });
            this._inc('decode.total');
            this._observe('decode.duration_ms', Date.now() - start);
            ctx.timestamps.decoded = Date.now();
        } catch (err) {
            ctx.error = normalizeToPipelineError(err);
            this._inc('errors.total');
            throw ctx.error;
        }

        await this.pipeline.afterDecode.run(ctx, async () => {});
        return result;
    }

    // ── Internal ──────────────────────────────

    _inc(name, amount = 1) {
        try { this.metrics.inc(name, amount); } catch (_) {}
    }

    _observe(name, value) {
        try { this.metrics.observe(name, Math.max(0, value)); } catch (_) {}
    }

    async _emitHook(event, ctx) {
        this._inc('hooks.fired');
        if (!this.hooks) return;
        // Kebijakan kegagalan hook dikonfigurasi di HookSystem; di sini
        // hanya 'throw' yang diteruskan, sisanya sudah diisolasi di sana.
        await this.hooks.emit(event, ctx, {
            timeoutMs: this._hookTimeoutMs,
            signal: ctx?.signal ?? null,
            failPolicy: this._hookFailPolicy,
        });
    }
}

// ─────────────────────────────────────────────
// FACTORY
// ─────────────────────────────────────────────

export function createMessageFramework(config) {
    return new MessageFramework(config);
}

// Re-export subsystems. PluginManager sengaja diekspor sebagai
// MessagePluginManager agar tidak ambigu dengan enchanted-utils.
export {
    PipelineRegistry, HookSystem, createMessageContext, LifecycleEvents,
    PipelineLogger, pipelineLogger,
    MetricsRegistry, globalMetrics,
    MessageQueue, QueueManager, globalQueueManager,
    CacheRegistry, globalCache,
    AdaptiveRetryManager, DEFAULT_SEND_POLICY, DEFAULT_MEDIA_POLICY,
    MessagePluginManager, globalPluginManager,
    MessageBuilder, globalMessageBuilder, createBuildContext,
    UploadPipeline, globalUploadPipeline, createUploadContext,
    DownloadPipeline, globalDownloadPipeline, createDownloadContext,
};
