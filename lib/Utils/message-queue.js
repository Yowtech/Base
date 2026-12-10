/**
 * Queue Manager — Internal queue untuk pengiriman pesan.
 * Fitur: priority, delay, concurrency, rate limiting, deduplication.
 * Mampu menangani ribuan pesan tanpa blocking event loop.
 *
 * Catatan semantik:
 * - Item dengan delayMs tidak dapat dieksekusi sebelum waktunya tiba,
 *   dan tidak memblokir item lain yang sudah siap.
 * - Deduplication berlaku selama item antri MAUPUN sedang berjalan;
 *   enqueue duplikat mengembalikan promise item yang sama.
 * - Semua opsi divalidasi/dibatasi.
 */

import { QueueOverflowError } from './message-error.js';

const MAX_DELAY_MS = 60 * 60 * 1000; // 1 jam
const MAX_QUEUES = 128;

function intInRange(value, fallback, min, max, name) {
    const v = value ?? fallback;
    if (!Number.isInteger(v) || v < min || v > max) {
        throw new RangeError(`[yowtech] ${name} harus integer ${min}-${max}`);
    }
    return v;
}

function abortError(signal) {
    return signal?.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Operasi dibatalkan'), { name: 'AbortError' });
}

// ─────────────────────────────────────────────
// QUEUE ITEM
// ─────────────────────────────────────────────

let _itemSeq = 0;

class QueueItem {
    constructor(fn, opts = {}) {
        this.id = opts.id ?? `qi_${++_itemSeq}`;
        this.fn = fn;
        this.priority = opts.priority ?? 0;
        this.delayMs = opts.delayMs ?? 0;
        this.dedupKey = opts.dedupKey ?? null;
        this.jid = opts.jid ?? null;
        this.signal = opts.signal ?? null;
        this.addedAt = Date.now();
        this.readyAt = this.addedAt + this.delayMs;
        this._resolve = null;
        this._reject = null;
        this._onAbort = null;
        this.promise = new Promise((res, rej) => { this._resolve = res; this._reject = rej; });
    }
}

// ─────────────────────────────────────────────
// MESSAGE QUEUE
// ─────────────────────────────────────────────

export class MessageQueue {
    /**
     * @param {object} opts
     * @param {number}   opts.maxSize         max item menunggu (default 10000)
     * @param {number}   opts.concurrency      max eksekusi bersamaan (default 5)
     * @param {number}   opts.rateLimitPerSec  max item per detik (default 20)
     * @param {number}   opts.rateLimitBurst   burst allowance (default 30)
     * @param {boolean}  opts.deduplication    dedup dedupKey antri+berjalan (default true)
     * @param {Function} opts.onError          (err, item) => void
     * @param {Function} opts.onMetrics        (event, data) => void
     */
    constructor(opts = {}) {
        if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
            throw new TypeError('[yowtech] Opsi queue harus berupa object');
        }
        this._name = typeof opts.name === 'string' && opts.name ? opts.name.slice(0, 64) : 'default';
        this._maxSize = intInRange(opts.maxSize, 10_000, 1, 1_000_000, 'maxSize queue');
        this._concurrency = intInRange(opts.concurrency, 5, 1, 1000, 'concurrency queue');
        const rate = opts.rateLimitPerSec ?? 20;
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 100_000) {
            throw new RangeError('[yowtech] rateLimitPerSec harus angka finite (0, 100000]');
        }
        this._rateLimitPerSec = rate;
        this._rateLimitBurst = intInRange(opts.rateLimitBurst, 30, 1, 100_000, 'rateLimitBurst queue');
        this._deduplication = opts.deduplication !== false;
        this._onError = typeof opts.onError === 'function' ? opts.onError : null;
        this._onMetrics = typeof opts.onMetrics === 'function' ? opts.onMetrics : null;

        /** @type {QueueItem[]} terurut priority desc, lalu addedAt asc */
        this._queue = [];
        this._running = 0;
        this._stopped = false;
        this._draining = false; // stop(flush=true): tolak baru, selesaikan antrian
        /** @type {Map<string, QueueItem>} dedupKey → item antri ATAU berjalan */
        this._dedup = new Map();
        this._timer = null;
        this._timerAt = null;

        this._tokens = this._rateLimitBurst;
        this._lastRefill = Date.now();

        this._stats = { enqueued: 0, dequeued: 0, dropped: 0, failed: 0, completed: 0, deduplicated: 0 };
    }

    /**
     * Tambahkan task ke queue. Mengembalikan Promise hasil task; untuk
     * dedupKey yang sama (antri/berjalan) mengembalikan promise yang sama.
     * @param {Function} fn    async ({signal,id}) => result — argumen opsional
     * @param {object}   opts  { priority, delayMs, dedupKey, jid, id, signal }
     */
    enqueue(fn, opts = {}) {
        if (typeof fn !== 'function') {
            return Promise.reject(new TypeError('[yowtech] Task queue harus berupa function'));
        }
        if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
            return Promise.reject(new TypeError('[yowtech] Opsi enqueue harus berupa object'));
        }
        const priority = opts.priority ?? 0;
        const delayMs = opts.delayMs ?? 0;
        if (typeof priority !== 'number' || !Number.isFinite(priority)) {
            return Promise.reject(new TypeError('[yowtech] priority queue harus angka finite'));
        }
        if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) {
            return Promise.reject(new RangeError(`[yowtech] delayMs queue harus 0-${MAX_DELAY_MS}`));
        }
        let dedupKey = opts.dedupKey ?? null;
        if (dedupKey !== null) {
            if ((typeof dedupKey !== 'string' && typeof dedupKey !== 'number') || String(dedupKey).length === 0 || String(dedupKey).length > 256) {
                return Promise.reject(new TypeError('[yowtech] dedupKey harus string/number 1-256 karakter'));
            }
            dedupKey = String(dedupKey);
        }
        if (opts.id !== undefined && (typeof opts.id !== 'string' && typeof opts.id !== 'number')) {
            return Promise.reject(new TypeError('[yowtech] id queue harus string/number'));
        }
        if (opts.signal !== undefined && opts.signal !== null
            && (typeof opts.signal !== 'object' || typeof opts.signal.addEventListener !== 'function')) {
            return Promise.reject(new TypeError('[yowtech] signal queue harus AbortSignal'));
        }
        if (opts.signal?.aborted) return Promise.reject(abortError(opts.signal));

        // Dedupe lebih dulu: duplikat tetap mendapat promise asli walau
        // queue penuh / sedang draining.
        if (this._deduplication && dedupKey !== null) {
            const existing = this._dedup.get(dedupKey);
            if (existing) {
                this._stats.deduplicated++;
                this._emit('deduplicated', { size: this._queue.length, name: this._name });
                return existing.promise;
            }
        }

        if (this._stopped || this._draining) {
            return Promise.reject(new QueueOverflowError('Queue sudah dihentikan'));
        }
        if (this._queue.length >= this._maxSize) {
            this._stats.dropped++;
            this._emit('dropped', { size: this._queue.length, name: this._name });
            return Promise.reject(new QueueOverflowError(
                `Queue "${this._name}" penuh (max: ${this._maxSize})`
            ));
        }

        const item = new QueueItem(fn, {
            ...opts,
            priority: Math.max(-1000, Math.min(1000, priority)),
            delayMs,
            dedupKey,
        });
        if (this._deduplication && dedupKey !== null) this._dedup.set(dedupKey, item);
        this._insertByPriority(item);
        this._stats.enqueued++;
        this._emit('enqueued', { size: this._queue.length, name: this._name });

        if (item.signal) {
            item._onAbort = () => {
                const idx = this._queue.indexOf(item);
                if (idx === -1) return; // sudah berjalan: signal diteruskan ke fn
                this._queue.splice(idx, 1);
                this._releaseDedup(item);
                item._reject(abortError(item.signal));
                this._schedule();
            };
            item.signal.addEventListener('abort', item._onAbort, { once: true });
        }

        this._schedule();
        return item.promise;
    }

    /**
     * Hentikan queue. flush=false: item menunggu di-reject.
     * flush=true: tolak item baru tetapi selesaikan antrian yang ada.
     * Item yang sedang berjalan tidak dapat dibatalkan dari sini.
     */
    stop(flush = false) {
        if (flush) {
            this._draining = true;
            this._schedule();
            return;
        }
        this._stopped = true;
        this._draining = false;
        this._clearTimer();
        const pending = this._queue;
        this._queue = [];
        for (const item of pending) {
            this._detachAbort(item);
            this._releaseDedup(item);
            item._reject(new QueueOverflowError('Queue dihentikan'));
        }
    }

    /** Resume queue yang dihentikan/draining. */
    resume() {
        this._stopped = false;
        this._draining = false;
        this._schedule();
        return this;
    }

    get size() { return this._queue.length; }
    get running() { return this._running; }
    get stats() { return { ...this._stats, running: this._running, pending: this._queue.length }; }
    get isStopped() { return this._stopped || this._draining; }

    // ── Internal ──────────────────────────────

    _releaseDedup(item) {
        if (item.dedupKey !== null && this._dedup.get(item.dedupKey) === item) {
            this._dedup.delete(item.dedupKey);
        }
    }

    _detachAbort(item) {
        if (item.signal && item._onAbort) {
            item.signal.removeEventListener?.('abort', item._onAbort);
            item._onAbort = null;
        }
    }

    _insertByPriority(item) {
        let lo = 0, hi = this._queue.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            const m = this._queue[mid];
            if (m.priority > item.priority || (m.priority === item.priority && m.addedAt <= item.addedAt)) lo = mid + 1;
            else hi = mid;
        }
        this._queue.splice(lo, 0, item);
    }

    _refillTokens() {
        const now = Date.now();
        const elapsed = (now - this._lastRefill) / 1000;
        if (elapsed > 0) {
            this._tokens = Math.min(this._tokens + elapsed * this._rateLimitPerSec, this._rateLimitBurst);
            this._lastRefill = now;
        }
    }

    _clearTimer() {
        if (this._timer) { clearTimeout(this._timer); this._timer = null; this._timerAt = null; }
    }

    /** Jadwalkan _tick pada waktu paling awal yang berguna (satu timer). */
    _schedule(at = Date.now()) {
        if (this._stopped) return;
        if (this._timer && this._timerAt <= at) return;
        this._clearTimer();
        const wait = Math.max(0, at - Date.now());
        this._timerAt = Date.now() + wait;
        this._timer = setTimeout(() => { this._timer = null; this._timerAt = null; this._tick(); }, wait);
    }

    _tick() {
        if (this._stopped) return;
        while (this._running < this._concurrency && this._queue.length > 0) {
            const now = Date.now();
            // Item siap dengan prioritas tertinggi (antrian sudah terurut).
            const idx = this._queue.findIndex(item => item.readyAt <= now);
            if (idx === -1) {
                const earliest = Math.min(...this._queue.map(item => item.readyAt));
                this._schedule(earliest);
                return;
            }
            this._refillTokens();
            if (this._tokens < 1) {
                const waitMs = Math.ceil((1 - this._tokens) / this._rateLimitPerSec * 1000) + 1;
                this._schedule(now + waitMs);
                return;
            }
            const [item] = this._queue.splice(idx, 1);
            this._tokens -= 1;
            this._running++;
            this._stats.dequeued++;
            this._emit('dequeued', {
                size: this._queue.length, waitMs: now - item.addedAt, name: this._name,
            });
            // dedupKey SENGAJA dipertahankan selama item berjalan.
            void this._run(item);
        }
        if (this._queue.length > 0 && this._running < this._concurrency) this._schedule();
    }

    async _run(item) {
        try {
            if (item.signal?.aborted) throw abortError(item.signal);
            const result = await item.fn({ signal: item.signal, id: item.id });
            item._resolve(result);
            this._stats.completed++;
        } catch (err) {
            item._reject(err);
            this._stats.failed++;
            if (this._onError) {
                try { this._onError(err, item); } catch (_) {}
            }
        } finally {
            this._detachAbort(item);
            this._releaseDedup(item);
            this._running--;
            this._schedule();
        }
    }

    _emit(event, data) {
        if (this._onMetrics) {
            try { this._onMetrics(event, data); } catch (_) {}
        }
    }
}

// ─────────────────────────────────────────────
// QUEUE MANAGER
// ─────────────────────────────────────────────

export class QueueManager {
    constructor() {
        this._queues = new Map();
    }

    getQueue(name, opts = {}) {
        if (typeof name !== 'string' || !name || name.length > 64) {
            throw new TypeError('[yowtech] Nama queue harus string 1-64 karakter');
        }
        if (!this._queues.has(name)) {
            if (this._queues.size >= MAX_QUEUES) {
                throw new RangeError(`[yowtech] Batas jumlah queue tercapai (${MAX_QUEUES})`);
            }
            this._queues.set(name, new MessageQueue({ name, ...opts }));
        }
        return this._queues.get(name);
    }

    removeQueue(name) {
        const q = this._queues.get(name);
        if (q) { q.stop(); this._queues.delete(name); }
        return this;
    }

    stopAll(flush = false) {
        for (const q of this._queues.values()) q.stop(flush);
        return this;
    }

    resumeAll() {
        for (const q of this._queues.values()) q.resume();
        return this;
    }

    getAllStats() {
        const result = {};
        for (const [name, q] of this._queues) result[name] = q.stats;
        return result;
    }

    get queueNames() { return [...this._queues.keys()]; }
}

export const globalQueueManager = new QueueManager();
