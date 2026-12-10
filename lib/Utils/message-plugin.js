/**
 * Plugin System — Plugin dapat memodifikasi payload/metadata, replace media/caption,
 * tambah button, block message, audit — tanpa menyentuh kode inti.
 *
 * Jaminan:
 * - install/uninstall/attach idempoten; uninstall selalu melepas wiring
 *   pipeline + hook walau plugin.uninstall() gagal/timeout.
 * - Kebijakan kegagalan eksplisit per plugin/manager:
 *   'throw' (fail-closed, default onSend), 'isolate' (fail-open, default
 *   onReceive/onHook), 'cancel' (batalkan pesan tanpa melempar).
 * - Setiap pemanggilan plugin dibatasi timeout; plugin yang tidak pernah
 *   memanggil next() tidak menggantung pipeline.
 */

import { runWithTimeout, validateTimeoutMs } from './message-pipeline.js';

const MAX_PLUGINS = 128;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,127}$/;
const FAIL_POLICIES = new Set(['throw', 'isolate', 'cancel']);

export function normalizePluginFailPolicy(policy, fallback) {
    if (policy === undefined || policy === null) return fallback;
    const normalized = { 'fail-closed': 'throw', 'fail-open': 'isolate' }[policy] ?? policy;
    if (!FAIL_POLICIES.has(normalized)) {
        throw new TypeError(`[yowtech] failPolicy plugin tidak dikenal: ${String(policy).slice(0, 32)}`);
    }
    return normalized;
}

function validatePlugin(plugin) {
    if (!plugin || typeof plugin !== 'object') {
        throw new TypeError('[yowtech] Plugin harus berupa object');
    }
    if (typeof plugin.name !== 'string' || !NAME_RE.test(plugin.name)) {
        throw new TypeError('[yowtech] Plugin harus memiliki nama string 1-128 karakter [A-Za-z0-9_.-]');
    }
    if (plugin.version !== undefined && (typeof plugin.version !== 'string' || plugin.version.length > 64)) {
        throw new TypeError('[yowtech] Versi plugin harus string maks 64 karakter');
    }
    if (plugin.priority !== undefined
        && (typeof plugin.priority !== 'number' || !Number.isFinite(plugin.priority))) {
        throw new TypeError('[yowtech] Priority plugin harus angka finite');
    }
    for (const method of ['install', 'uninstall', 'onSend', 'onReceive', 'onHook', 'enable', 'disable']) {
        if (plugin[method] !== undefined && typeof plugin[method] !== 'function') {
            throw new TypeError(`[yowtech] Plugin "${plugin.name}": ${method} harus berupa function`);
        }
    }
    normalizePluginFailPolicy(plugin.failPolicy, 'throw');
    validateTimeoutMs(plugin.timeoutMs);
    return plugin;
}

// ─────────────────────────────────────────────
// PLUGIN BASE CLASS
// ─────────────────────────────────────────────

export class BasePlugin {
    /**
     * @param {string} name — nama unik plugin
     * @param {object} [opts] { version, priority, failPolicy, timeoutMs }
     */
    constructor(name, opts = {}) {
        if (typeof name !== 'string' || !NAME_RE.test(name)) {
            throw new Error('[yowtech] Plugin harus memiliki nama string 1-128 karakter [A-Za-z0-9_.-]');
        }
        this.name = name;
        this.version = opts.version ?? '1.0.0';
        this.enabled = true;
        this.priority = opts.priority ?? 0;
        this.failPolicy = normalizePluginFailPolicy(opts.failPolicy, undefined);
        this.timeoutMs = validateTimeoutMs(opts.timeoutMs);
        validatePlugin(this);
    }

    async install(context) {}
    async uninstall() {}
    async onSend(ctx, next) { return next(); }
    async onReceive(ctx, next) { return next(); }
    async onHook(ctx, event) {}

    enable() { this.enabled = true; return this; }
    disable() { this.enabled = false; return this; }
}

// ─────────────────────────────────────────────
// PLUGIN MANAGER
// ─────────────────────────────────────────────

export class PluginManager {
    /**
     * @param {object} opts
     * @param {object} opts.logger
     * @param {object} opts.hooks       — HookSystem
     * @param {object} opts.metrics     — MetricsRegistry
     * @param {number} opts.timeoutMs   timeout per pemanggilan plugin (default 5000)
     * @param {number} opts.installTimeoutMs (default 10000)
     * @param {string} opts.failPolicy  default untuk onSend ('throw')
     * @param {string} opts.receiveFailPolicy default onReceive/onHook ('isolate')
     */
    constructor(opts = {}) {
        this._logger = opts.logger ?? null;
        this._hooks = opts.hooks ?? null;
        this._metrics = opts.metrics ?? null;
        this._timeoutMs = validateTimeoutMs(opts.timeoutMs, 5_000);
        this._installTimeoutMs = validateTimeoutMs(opts.installTimeoutMs, 10_000);
        this._failPolicy = normalizePluginFailPolicy(opts.failPolicy, 'throw');
        this._receiveFailPolicy = normalizePluginFailPolicy(opts.receiveFailPolicy, 'isolate');
        this._plugins = new Map();   // name → plugin
        this._wiring = new Map();    // name → { pipeline, sendFn, receiveFn, hookFn }
        this._socket = null;
        this._pipeline = null;
        this._installing = new Map(); // name → Promise (install bersamaan = satu)
    }

    /**
     * Attach ke socket & pipeline. Idempoten untuk pasangan yang sama;
     * attach ke pipeline lain melepas wiring lama terlebih dahulu.
     */
    attach(socket, pipeline) {
        if (this._socket === socket && this._pipeline === pipeline) return this;
        this._unwireAll();
        this._socket = socket ?? null;
        this._pipeline = pipeline ?? null;
        for (const plugin of this._plugins.values()) this._wire(plugin);
        return this;
    }

    /** Lepas wiring pipeline/hook tanpa meng-uninstall plugin. */
    detach() {
        this._unwireAll();
        this._socket = null;
        this._pipeline = null;
        return this;
    }

    async install(plugin) {
        validatePlugin(plugin);
        if (this._plugins.has(plugin.name)) {
            // Idempoten: tidak ada wiring ganda.
            this._log('warn', `Plugin "${plugin.name}" sudah di-install, skip`);
            return this;
        }
        if (this._installing.has(plugin.name)) {
            await this._installing.get(plugin.name);
            return this;
        }
        if (this._plugins.size >= MAX_PLUGINS) {
            throw new RangeError(`[yowtech] Batas jumlah plugin tercapai (${MAX_PLUGINS})`);
        }
        const task = this._install(plugin);
        this._installing.set(plugin.name, task);
        try {
            await task;
        } finally {
            this._installing.delete(plugin.name);
        }
        return this;
    }

    async _install(plugin) {
        try {
            if (typeof plugin.install === 'function') {
                await runWithTimeout(
                    (signal) => plugin.install({
                        socket: this._socket,
                        pipeline: this._pipeline,
                        hooks: this._hooks,
                        metrics: this._metrics,
                        logger: this._logger,
                        signal,
                    }),
                    { timeoutMs: this._installTimeoutMs, label: `Install plugin "${plugin.name}"` }
                );
            }
            if (plugin.enabled === undefined) plugin.enabled = true;
            this._plugins.set(plugin.name, plugin);
            this._wire(plugin);
            this._log('info', `Plugin "${plugin.name}" v${plugin.version ?? '?'} berhasil di-install`);
            try { this._metrics?.inc('plugins.installed'); } catch (_) {}
        } catch (err) {
            // Rollback penuh: tidak ada registrasi/wiring setengah jadi.
            this._plugins.delete(plugin.name);
            this._unwire(plugin.name);
            this._log('error', `Gagal install plugin "${plugin.name}": ${err?.message}`, { err });
            throw err;
        }
    }

    /**
     * Uninstall plugin. Idempoten; wiring selalu dilepas walau
     * plugin.uninstall() melempar/timeout.
     */
    async uninstall(nameOrPlugin) {
        const name = typeof nameOrPlugin === 'string' ? nameOrPlugin : nameOrPlugin?.name;
        const plugin = this._plugins.get(name);
        if (!plugin) return this;
        // Lepas dulu agar tidak ada pemanggilan baru selama cleanup.
        this._plugins.delete(name);
        this._unwire(name);
        try {
            if (typeof plugin.uninstall === 'function') {
                await runWithTimeout(
                    (signal) => plugin.uninstall({ signal }),
                    { timeoutMs: this._installTimeoutMs, label: `Uninstall plugin "${name}"` }
                );
            }
            this._log('info', `Plugin "${name}" di-uninstall`);
        } catch (err) {
            this._log('warn', `Error saat uninstall plugin "${name}": ${err?.message}`);
        }
        return this;
    }

    async uninstallAll() {
        for (const name of [...this._plugins.keys()]) await this.uninstall(name);
        this.detach();
        return this;
    }

    get(name) { return this._plugins.get(name); }

    list() {
        return [...this._plugins.values()].map(p => ({
            name: p.name, version: p.version, enabled: p.enabled !== false,
        }));
    }

    enablePlugin(name) {
        const p = this._plugins.get(name);
        if (p) { if (typeof p.enable === 'function') p.enable(); else p.enabled = true; }
        return this;
    }

    disablePlugin(name) {
        const p = this._plugins.get(name);
        if (p) { if (typeof p.disable === 'function') p.disable(); else p.enabled = false; }
        return this;
    }

    async applyToSend(ctx) { return this._apply(ctx, 'onSend', this._failPolicy); }
    async applyToReceive(ctx) { return this._apply(ctx, 'onReceive', this._receiveFailPolicy); }

    async _apply(ctx, method, defaultPolicy) {
        if (!ctx || typeof ctx !== 'object') throw new TypeError('[yowtech] Context plugin harus berupa object');
        for (const plugin of [...this._plugins.values()]) {
            if (plugin.enabled === false) continue;
            if (typeof plugin[method] !== 'function') continue;
            if (ctx.cancelled) break;
            const policy = normalizePluginFailPolicy(plugin.failPolicy, defaultPolicy);
            try {
                await this._invoke(plugin, method, ctx, () => {});
            } catch (err) {
                if (err?.name === 'AbortError' || policy === 'throw') throw err;
                if (policy === 'cancel') {
                    ctx.cancelled = true;
                    ctx.cancelReason = ctx.cancelReason ?? `plugin:${plugin.name}`;
                    break;
                }
                this._log('warn', `Plugin "${plugin.name}" ${method} error (diisolasi): ${err?.message}`);
            }
        }
        return ctx;
    }

    /**
     * Panggil handler plugin dengan timeout + semantik next() yang aman:
     * selesai tanpa next() = selesai; next() ganda diabaikan setelah pertama.
     */
    async _invoke(plugin, method, ctx, next) {
        const timeoutMs = validateTimeoutMs(plugin.timeoutMs, this._timeoutMs);
        let nextCalled = false;
        let nextPromise = null;
        const safeNext = () => {
            if (nextCalled) return nextPromise;
            nextCalled = true;
            nextPromise = Promise.resolve().then(() => next());
            return nextPromise;
        };
        await runWithTimeout(
            async (signal) => {
                const previous = ctx.signal;
                if (signal && !previous) ctx.signal = signal;
                try {
                    await plugin[method](ctx, safeNext);
                    if (nextPromise) await nextPromise;
                } finally {
                    if (signal && !previous) ctx.signal = previous ?? null;
                }
            },
            { timeoutMs, signal: ctx.signal ?? null, label: `Plugin "${plugin.name}" ${method}` }
        );
    }

    // ── Wiring ────────────────────────────────

    _wire(plugin) {
        this._unwire(plugin.name);
        const record = { pipeline: this._pipeline, sendFn: null, receiveFn: null, hookFn: null };
        if (this._pipeline) {
            if (typeof plugin.onSend === 'function') {
                record.sendFn = async (ctx, next) => {
                    if (plugin.enabled === false) return next();
                    const policy = normalizePluginFailPolicy(plugin.failPolicy, this._failPolicy);
                    let advanced = false;
                    const advance = async () => { if (!advanced) { advanced = true; await next(); } };
                    try {
                        await this._invoke(plugin, 'onSend', ctx, advance);
                    } catch (err) {
                        if (err?.name === 'AbortError' || policy === 'throw') throw err;
                        if (policy === 'cancel') {
                            ctx.cancelled = true;
                            ctx.cancelReason = ctx.cancelReason ?? `plugin:${plugin.name}`;
                            return;
                        }
                        this._log('warn', `Plugin "${plugin.name}" onSend error (diisolasi): ${err?.message}`);
                        await advance();
                    }
                };
                this._pipeline.beforeSend.use(record.sendFn, plugin.priority ?? 0);
            }
            if (typeof plugin.onReceive === 'function') {
                record.receiveFn = async (ctx, next) => {
                    if (plugin.enabled === false) return next();
                    const policy = normalizePluginFailPolicy(plugin.failPolicy, this._receiveFailPolicy);
                    let advanced = false;
                    const advance = async () => { if (!advanced) { advanced = true; await next(); } };
                    try {
                        await this._invoke(plugin, 'onReceive', ctx, advance);
                    } catch (err) {
                        if (err?.name === 'AbortError' || policy === 'throw') throw err;
                        if (policy === 'cancel') {
                            ctx.cancelled = true;
                            ctx.cancelReason = ctx.cancelReason ?? `plugin:${plugin.name}`;
                            return;
                        }
                        this._log('warn', `Plugin "${plugin.name}" onReceive error (diisolasi): ${err?.message}`);
                        await advance();
                    }
                };
                this._pipeline.beforeReceive.use(record.receiveFn, plugin.priority ?? 0);
            }
        }
        if (this._hooks && typeof plugin.onHook === 'function') {
            record.hookFn = async (ctx, event) => {
                if (plugin.enabled === false) return;
                const policy = normalizePluginFailPolicy(plugin.failPolicy, this._receiveFailPolicy);
                try {
                    await runWithTimeout(
                        (signal) => plugin.onHook(ctx, event, signal),
                        {
                            timeoutMs: validateTimeoutMs(plugin.timeoutMs, this._timeoutMs),
                            signal: ctx?.signal ?? null,
                            label: `Plugin "${plugin.name}" onHook`,
                        }
                    );
                } catch (err) {
                    if (err?.name === 'AbortError' || policy === 'throw') throw err;
                    this._log('warn', `Plugin "${plugin.name}" onHook error (diisolasi): ${err?.message}`);
                }
            };
            this._hooks.onAny(record.hookFn);
        }
        this._wiring.set(plugin.name, record);
    }

    _unwire(name) {
        const record = this._wiring.get(name);
        if (!record) return;
        this._wiring.delete(name);
        try { if (record.sendFn) record.pipeline?.beforeSend?.remove(record.sendFn); } catch (_) {}
        try { if (record.receiveFn) record.pipeline?.beforeReceive?.remove(record.receiveFn); } catch (_) {}
        try { if (record.hookFn) this._hooks?.offAny?.(record.hookFn); } catch (_) {}
    }

    _unwireAll() {
        for (const name of [...this._wiring.keys()]) this._unwire(name);
    }

    _log(level, msg, data) {
        try {
            if (this._logger?.[level]) this._logger[level](data ?? {}, `[yowtech] ${msg}`);
            else if (level === 'error') console.error(`[yowtech] ${msg}`);
            // Tanpa logger eksplisit: info/warn tidak dicetak (safe default).
        } catch (_) {}
    }
}

export const globalPluginManager = new PluginManager();
