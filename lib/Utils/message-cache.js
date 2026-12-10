/**
 * Cache Layer — LRU Memory Cache + NamespacedCache + CacheRegistry.
 * Support adapter: Memory (default), Redis, SQLite, MongoDB, custom.
 *
 * Batas yang ditegakkan: jumlah entri, total byte (estimasi), panjang kunci,
 * TTL maksimum, dan clear() per-namespace hanya menghapus namespace itu —
 * tidak pernah mengosongkan seluruh adapter.
 */

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
const MAX_KEY_LEN = 512;
const MAX_BATCH = 1000;
const NAMESPACE_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

function validateKey(key) {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LEN) {
        throw new TypeError(`[yowtech] Kunci cache harus string 1-${MAX_KEY_LEN} karakter`);
    }
    return key;
}

function validateTtl(ttlMs, fallback) {
    const ttl = ttlMs === undefined || ttlMs === null ? fallback : ttlMs;
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl < 0) {
        throw new TypeError('[yowtech] TTL cache harus angka finite >= 0');
    }
    return Math.min(ttl, MAX_TTL_MS);
}

/** Estimasi ukuran byte sebuah nilai (konservatif, traversal terbatas). */
export function estimateByteSize(value, seen = new WeakSet(), depth = 0) {
    if (value === null || value === undefined) return 8;
    const type = typeof value;
    if (type === 'string') return Buffer.byteLength(value, 'utf8') + 16;
    if (type === 'number' || type === 'boolean' || type === 'bigint') return 16;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
        return (value.byteLength ?? 0) + 16;
    }
    if (type !== 'object' || depth > 8) return 64;
    if (seen.has(value)) return 16;
    seen.add(value);
    try {
        let total = 32;
        if (Array.isArray(value)) {
            for (const item of value.slice(0, 1000)) total += estimateByteSize(item, seen, depth + 1);
            if (value.length > 1000) total += (value.length - 1000) * 16;
            return total;
        }
        if (value instanceof Map || value instanceof Set) {
            let n = 0;
            for (const item of value.values()) {
                if (++n > 1000) break;
                total += estimateByteSize(item, seen, depth + 1);
            }
            return total;
        }
        for (const [k, v] of Object.entries(value).slice(0, 1000)) {
            total += Buffer.byteLength(k, 'utf8') + estimateByteSize(v, seen, depth + 1);
        }
        return total;
    } finally {
        seen.delete(value);
    }
}

export class MemoryCacheAdapter {
    /**
     * @param {object} [opts]
     * @param {number} [opts.ttl]      TTL default ms (default 5 menit)
     * @param {number} [opts.maxSize]  maks entri (default 5000)
     * @param {number} [opts.maxBytes] maks total byte estimasi (default 16 MiB)
     */
    constructor(opts = {}) {
        this._store = new Map(); // key → { value, expiresAt, bytes }; urutan Map = LRU
        this._defaultTTL = validateTtl(opts.ttl, 5 * 60 * 1000);
        const maxSize = opts.maxSize ?? 5000;
        if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 1_000_000) {
            throw new RangeError('[yowtech] maxSize cache harus integer 1-1000000');
        }
        this._maxSize = maxSize;
        const maxBytes = opts.maxBytes ?? opts.maxByteSize ?? DEFAULT_MAX_BYTES;
        if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 1024) {
            throw new RangeError('[yowtech] maxBytes cache harus angka finite >= 1024');
        }
        this._maxBytes = maxBytes;
        this._bytes = 0;
        this._hits = 0; this._misses = 0; this._evictions = 0;
    }

    _expired(entry, now = Date.now()) {
        return entry.expiresAt !== null && now >= entry.expiresAt;
    }

    _delete(key) {
        const entry = this._store.get(key);
        if (!entry) return false;
        this._bytes -= entry.bytes;
        return this._store.delete(key);
    }

    async get(key) {
        validateKey(key);
        const entry = this._store.get(key);
        if (!entry) { this._misses++; return undefined; }
        if (this._expired(entry)) { this._delete(key); this._misses++; return undefined; }
        // LRU touch: pindah ke ujung Map.
        this._store.delete(key);
        this._store.set(key, entry);
        this._hits++;
        return entry.value;
    }

    /**
     * @returns {Promise<boolean>} false bila nilai tunggal melebihi maxBytes
     * (tidak disimpan, dan tidak mengusir seluruh isi cache).
     */
    async set(key, value, ttlMs) {
        validateKey(key);
        if (value === undefined) { await this.delete(key); return false; }
        const ttl = validateTtl(ttlMs, this._defaultTTL);
        const bytes = estimateByteSize(value) + Buffer.byteLength(key, 'utf8');
        if (bytes > this._maxBytes) return false;

        this._delete(key); // ganti entri lama (juga memperbarui posisi LRU)
        // Usir entri kedaluwarsa dulu, lalu LRU, sampai muat.
        const now = Date.now();
        for (const [k, entry] of this._store) {
            if (this._store.size < this._maxSize && this._bytes + bytes <= this._maxBytes) break;
            if (this._expired(entry, now)) this._delete(k);
        }
        while (this._store.size >= this._maxSize || this._bytes + bytes > this._maxBytes) {
            const oldest = this._store.keys().next().value;
            if (oldest === undefined) break;
            this._delete(oldest);
            this._evictions++;
        }
        this._store.set(key, { value, expiresAt: ttl === 0 ? now : now + ttl, bytes });
        this._bytes += bytes;
        return true;
    }

    async delete(key) { validateKey(key); return this._delete(key); }

    async has(key) {
        validateKey(key);
        const entry = this._store.get(key);
        if (!entry) return false;
        if (this._expired(entry)) { this._delete(key); return false; }
        return true;
    }

    async clear() { this._store.clear(); this._bytes = 0; return true; }

    /** Hapus hanya kunci berawalan `prefix`. Mengembalikan jumlah terhapus. */
    async deleteByPrefix(prefix) {
        if (typeof prefix !== 'string' || !prefix) throw new TypeError('[yowtech] Prefix cache tidak valid');
        let removed = 0;
        for (const key of [...this._store.keys()]) {
            if (key.startsWith(prefix) && this._delete(key)) removed++;
        }
        return removed;
    }

    async keys() { return [...this._store.keys()]; }

    async mget(keys) {
        if (!Array.isArray(keys) || keys.length > MAX_BATCH) {
            throw new TypeError(`[yowtech] mget maks ${MAX_BATCH} kunci`);
        }
        const result = {};
        for (const k of keys) { const v = await this.get(k); if (v !== undefined) result[k] = v; }
        return result;
    }

    async mset(entries) {
        if (!Array.isArray(entries) || entries.length > MAX_BATCH) {
            throw new TypeError(`[yowtech] mset maks ${MAX_BATCH} entri`);
        }
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') throw new TypeError('[yowtech] Entri mset harus object {key,value,ttlMs}');
            await this.set(entry.key, entry.value, entry.ttlMs);
        }
        return true;
    }

    get size() { return this._store.size; }
    get byteSize() { return this._bytes; }
    get hitRate() { const t = this._hits + this._misses; return t === 0 ? 0 : this._hits / t; }
    get stats() {
        return {
            size: this._store.size, bytes: this._bytes, maxBytes: this._maxBytes,
            maxSize: this._maxSize, hits: this._hits, misses: this._misses,
            evictions: this._evictions, hitRate: this.hitRate,
        };
    }
}

// ─────────────────────────────────────────────
// NAMESPACED CACHE
// ─────────────────────────────────────────────

export class NamespacedCache {
    constructor(namespace, adapter) {
        if (typeof namespace !== 'string' || !NAMESPACE_RE.test(namespace)) {
            throw new TypeError(`[yowtech] Namespace cache tidak valid: ${String(namespace).slice(0, 64)}`);
        }
        if (!adapter || typeof adapter.get !== 'function' || typeof adapter.set !== 'function') {
            throw new TypeError('[yowtech] Adapter cache harus menyediakan get/set');
        }
        this._ns = namespace;
        this._adapter = adapter;
    }
    get namespace() { return this._ns; }
    _key(k) { return `${this._ns}:${validateKey(k)}`; }

    async get(key) { return this._adapter.get(this._key(key)); }
    async set(key, value, ttlMs) { return this._adapter.set(this._key(key), value, ttlMs); }
    async delete(key) { return this._adapter.delete(this._key(key)); }
    async has(key) {
        const full = this._key(key);
        return typeof this._adapter.has === 'function'
            ? this._adapter.has(full)
            : (await this._adapter.get(full)) !== undefined;
    }

    /**
     * Hapus HANYA namespace ini. Adapter kustom harus menyediakan salah satu
     * dari clearNamespace(ns) / deleteByPrefix(prefix) / keys(); bila tidak,
     * ini melempar error alih-alih mengosongkan seluruh cache.
     */
    async clear() {
        const prefix = `${this._ns}:`;
        if (typeof this._adapter.clearNamespace === 'function') {
            return this._adapter.clearNamespace(this._ns);
        }
        if (typeof this._adapter.deleteByPrefix === 'function') {
            await this._adapter.deleteByPrefix(prefix);
            return true;
        }
        if (typeof this._adapter.keys === 'function' && typeof this._adapter.delete === 'function') {
            const keys = await this._adapter.keys();
            for (const key of keys) if (typeof key === 'string' && key.startsWith(prefix)) await this._adapter.delete(key);
            return true;
        }
        throw new Error('[yowtech] Adapter cache tidak mendukung clear per-namespace; menolak clear() global');
    }

    async mget(keys) {
        if (!Array.isArray(keys) || keys.length > MAX_BATCH) {
            throw new TypeError(`[yowtech] mget maks ${MAX_BATCH} kunci`);
        }
        const prefix = `${this._ns}:`;
        const raw = await this._adapter.mget(keys.map(k => this._key(k)));
        const result = {};
        for (const [k, v] of Object.entries(raw || {})) {
            result[k.startsWith(prefix) ? k.slice(prefix.length) : k] = v;
        }
        return result;
    }

    async mset(entries) {
        if (!Array.isArray(entries) || entries.length > MAX_BATCH) {
            throw new TypeError(`[yowtech] mset maks ${MAX_BATCH} entri`);
        }
        return this._adapter.mset(entries.map(e => ({ ...e, key: this._key(e?.key) })));
    }
}

// ─────────────────────────────────────────────
// CACHE REGISTRY
// ─────────────────────────────────────────────

const MAX_NAMESPACES = 128;

export class CacheRegistry {
    constructor(opts = {}) {
        this._adapter = opts.adapter ?? new MemoryCacheAdapter(opts);
        this._namespaces = new Map();
        this._ttls = {
            jid: validateTtl(opts.jidTTL, 30 * 60 * 1000),
            groupMetadata: validateTtl(opts.groupMetadataTTL, 10 * 60 * 1000),
            businessProfile: validateTtl(opts.businessProfileTTL, 15 * 60 * 1000),
            newsletter: validateTtl(opts.newsletterTTL, 10 * 60 * 1000),
            mediaUpload: validateTtl(opts.mediaUploadTTL, 5 * 60 * 1000),
            thumbnail: validateTtl(opts.thumbnailTTL, 60 * 60 * 1000),
            quotedMessage: validateTtl(opts.quotedMsgTTL, 30 * 60 * 1000),
            participantInfo: validateTtl(opts.participantTTL, 5 * 60 * 1000),
            deviceList: validateTtl(opts.deviceListTTL, 5 * 60 * 1000),
        };
        for (const ns of Object.keys(this._ttls)) this._namespace(ns);
    }

    _namespace(name) {
        if (!this._namespaces.has(name)) {
            if (this._namespaces.size >= MAX_NAMESPACES) {
                throw new RangeError(`[yowtech] Batas namespace cache tercapai (${MAX_NAMESPACES})`);
            }
            this._namespaces.set(name, new NamespacedCache(name, this._adapter));
        }
        return this._namespaces.get(name);
    }

    get jid() { return this._namespace('jid'); }
    get groupMetadata() { return this._namespace('groupMetadata'); }
    get businessProfile() { return this._namespace('businessProfile'); }
    get newsletter() { return this._namespace('newsletter'); }
    get mediaUpload() { return this._namespace('mediaUpload'); }
    get thumbnail() { return this._namespace('thumbnail'); }
    get quotedMessage() { return this._namespace('quotedMessage'); }
    get participantInfo() { return this._namespace('participantInfo'); }
    get deviceList() { return this._namespace('deviceList'); }

    ns(name) { return this._namespace(name); }
    ttlFor(name) { return this._ttls[name]; }

    setAdapter(adapter) {
        if (!adapter || typeof adapter.get !== 'function' || typeof adapter.set !== 'function'
            || typeof adapter.delete !== 'function' || typeof adapter.clear !== 'function') {
            throw new TypeError('[yowtech] Adapter cache harus menyediakan get/set/delete/clear');
        }
        this._adapter = adapter;
        for (const [name] of this._namespaces) {
            this._namespaces.set(name, new NamespacedCache(name, adapter));
        }
        return this;
    }

    async clearAll() { await this._adapter.clear(); return this; }

    get stats() {
        return this._adapter.stats && typeof this._adapter.stats === 'object' ? this._adapter.stats : {};
    }
}

export const globalCache = new CacheRegistry();
