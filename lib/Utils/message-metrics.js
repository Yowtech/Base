/**
 * Metrics System — Counter, Gauge, Histogram + Registry.
 * Expose via getMetrics() API.
 *
 * Semua nama/nilai divalidasi dan jumlah metrik + label-set dibatasi agar
 * nama metrik yang berasal dari input tak tepercaya tidak dapat menumbuhkan
 * memori tanpa batas (cardinality explosion).
 */

const NAME_RE = /^[A-Za-z][A-Za-z0-9_.\-]{0,127}$/;
const MAX_LABEL_KEYS = 8;
const MAX_LABEL_VALUE_LEN = 64;
const DEFAULT_MAX_PER_TYPE = 256;
const DEFAULT_MAX_LABEL_SETS = 100;

function validateName(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
        throw new TypeError(`[yowtech] Nama metrik tidak valid: ${String(name).slice(0, 64)}`);
    }
    return name;
}

function validateFinite(value, what) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`[yowtech] Nilai ${what} harus angka finite`);
    }
    return value;
}

function labelKey(labels) {
    if (labels === null || labels === undefined) return '{}';
    if (typeof labels !== 'object' || Array.isArray(labels)) {
        throw new TypeError('[yowtech] Labels metrik harus berupa object');
    }
    const keys = Object.keys(labels).sort();
    if (keys.length > MAX_LABEL_KEYS) {
        throw new TypeError(`[yowtech] Labels metrik maks ${MAX_LABEL_KEYS} kunci`);
    }
    const normalized = {};
    for (const key of keys) {
        if (!NAME_RE.test(key)) throw new TypeError(`[yowtech] Nama label tidak valid: ${key.slice(0, 64)}`);
        const raw = labels[key];
        if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
            throw new TypeError('[yowtech] Nilai label harus string/number/boolean');
        }
        normalized[key] = String(raw).slice(0, MAX_LABEL_VALUE_LEN);
    }
    return JSON.stringify(normalized);
}

export class Counter {
    constructor(name, description = '', opts = {}) {
        this.name = validateName(name);
        this.description = typeof description === 'string' ? description.slice(0, 256) : '';
        this._value = 0;
        this._labels = new Map();
        this._maxLabelSets = opts.maxLabelSets ?? DEFAULT_MAX_LABEL_SETS;
    }
    inc(amount = 1, labels = {}) {
        validateFinite(amount, 'counter');
        if (amount < 0) throw new RangeError('[yowtech] Counter hanya dapat bertambah (amount >= 0)');
        const key = labelKey(labels);
        this._value += amount;
        if (this._labels.has(key) || this._labels.size < this._maxLabelSets) {
            this._labels.set(key, (this._labels.get(key) || 0) + amount);
        } else {
            // Cardinality cap: label-set baru dilipat ke bucket overflow,
            // total counter tetap akurat.
            const overflow = '{"__overflow__":"true"}';
            this._labels.set(overflow, (this._labels.get(overflow) || 0) + amount);
        }
        return this;
    }
    get value() { return this._value; }
    reset() { this._value = 0; this._labels.clear(); return this; }
    toJSON() { return { name: this.name, value: this._value, description: this.description }; }
}

export class Gauge {
    constructor(name, description = '') {
        this.name = validateName(name);
        this.description = typeof description === 'string' ? description.slice(0, 256) : '';
        this._value = 0;
    }
    set(v) { this._value = validateFinite(v, 'gauge'); return this; }
    inc(v = 1) { this._value += validateFinite(v, 'gauge'); return this; }
    dec(v = 1) { this._value -= validateFinite(v, 'gauge'); return this; }
    get value() { return this._value; }
    toJSON() { return { name: this.name, value: this._value, description: this.description }; }
}

const DEFAULT_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

export class Histogram {
    constructor(name, description = '', buckets = DEFAULT_BUCKETS) {
        this.name = validateName(name);
        this.description = typeof description === 'string' ? description.slice(0, 256) : '';
        if (!Array.isArray(buckets) || buckets.length === 0 || buckets.length > 64) {
            throw new TypeError('[yowtech] Buckets histogram harus array 1-64 angka');
        }
        const sorted = [...buckets];
        for (let i = 0; i < sorted.length; i++) {
            validateFinite(sorted[i], 'bucket histogram');
            if (sorted[i] < 0) throw new RangeError('[yowtech] Bucket histogram tidak boleh negatif');
            if (i > 0 && sorted[i] <= sorted[i - 1]) {
                throw new RangeError('[yowtech] Buckets histogram harus naik tegas (strictly increasing)');
            }
        }
        this._buckets = Object.freeze(sorted);
        this._counts = new Array(sorted.length + 1).fill(0);
        this._sum = 0; this._total = 0;
        this._min = Infinity; this._max = -Infinity;
    }
    observe(value) {
        validateFinite(value, 'histogram');
        if (value < 0) throw new RangeError('[yowtech] Observasi histogram tidak boleh negatif');
        this._sum += value; this._total++;
        if (value < this._min) this._min = value;
        if (value > this._max) this._max = value;
        let placed = false;
        for (let i = 0; i < this._buckets.length; i++) {
            if (value <= this._buckets[i]) { this._counts[i]++; placed = true; break; }
        }
        if (!placed) this._counts[this._counts.length - 1]++;
        return this;
    }
    get avg() { return this._total === 0 ? 0 : this._sum / this._total; }
    get p50() { return this._percentile(50); }
    get p95() { return this._percentile(95); }
    get p99() { return this._percentile(99); }
    _percentile(pct) {
        if (this._total === 0) return 0;
        const target = Math.ceil(this._total * pct / 100);
        let cum = 0;
        for (let i = 0; i < this._buckets.length; i++) {
            cum += this._counts[i];
            if (cum >= target) return this._buckets[i];
        }
        return this._max;
    }
    reset() {
        this._sum = 0; this._total = 0;
        this._min = Infinity; this._max = -Infinity;
        this._counts = new Array(this._buckets.length + 1).fill(0);
        return this;
    }
    toJSON() {
        return {
            name: this.name, description: this.description,
            count: this._total, sum: this._sum, avg: this.avg,
            min: this._min === Infinity ? 0 : this._min,
            max: this._max === -Infinity ? 0 : this._max,
            p50: this.p50, p95: this.p95, p99: this.p99,
        };
    }
}

// ─────────────────────────────────────────────
// METRICS REGISTRY
// ─────────────────────────────────────────────

export class MetricsRegistry {
    /**
     * @param {object} [opts]
     * @param {number} [opts.maxPerType]    maks metrik unik per tipe (default 256)
     * @param {number} [opts.maxLabelSets]  maks label-set per counter (default 100)
     */
    constructor(opts = {}) {
        const maxPerType = opts.maxPerType ?? DEFAULT_MAX_PER_TYPE;
        if (!Number.isInteger(maxPerType) || maxPerType < 32 || maxPerType > 10_000) {
            throw new RangeError('[yowtech] maxPerType metrik harus integer 32-10000');
        }
        this._maxPerType = maxPerType;
        this._maxLabelSets = opts.maxLabelSets ?? DEFAULT_MAX_LABEL_SETS;
        this._counters = new Map();
        this._gauges = new Map();
        this._histograms = new Map();

        const counters = [
            'messages.sent.total', 'messages.received.total', 'messages.failed.total',
            'messages.retry.total', 'messages.cancelled.total', 'messages.updated.total',
            'media.upload.total', 'media.upload.failed', 'media.download.total', 'media.download.failed',
            'encode.total', 'decode.total', 'hooks.fired',
            'queue.enqueued', 'queue.dequeued', 'queue.dropped',
            'errors.total', 'retries.total', 'plugins.installed',
        ];
        for (const name of counters) this._counters.set(name, new Counter(name, '', { maxLabelSets: this._maxLabelSets }));

        const gauges = ['connections.active', 'queue.size'];
        for (const name of gauges) this._gauges.set(name, new Gauge(name));

        const histograms = [
            'send.duration_ms', 'receive.duration_ms', 'encode.duration_ms',
            'decode.duration_ms', 'upload.duration_ms', 'download.duration_ms',
            'retry.delay_ms', 'queue.wait_ms',
        ];
        for (const name of histograms) this._histograms.set(name, new Histogram(name));
    }

    _getOrCreate(map, name, create) {
        validateName(name);
        let metric = map.get(name);
        if (!metric) {
            if (map.size >= this._maxPerType) {
                throw new RangeError(`[yowtech] Batas jumlah metrik tercapai (${this._maxPerType} per tipe)`);
            }
            metric = create();
            map.set(name, metric);
        }
        return metric;
    }

    inc(name, amount = 1, labels = {}) {
        this.counter(name).inc(amount, labels);
        return this;
    }

    counter(name) {
        return this._getOrCreate(this._counters, name,
            () => new Counter(name, '', { maxLabelSets: this._maxLabelSets }));
    }

    set(name, value) {
        this.gauge(name).set(value);
        return this;
    }

    gauge(name) {
        return this._getOrCreate(this._gauges, name, () => new Gauge(name));
    }

    observe(name, value) {
        this.histogram(name).observe(value);
        return this;
    }

    histogram(name) {
        return this._getOrCreate(this._histograms, name, () => new Histogram(name));
    }

    getAll() {
        const result = {};
        for (const [k, v] of this._counters) result[k] = v.toJSON();
        for (const [k, v] of this._gauges) result[k] = v.toJSON();
        for (const [k, v] of this._histograms) result[k] = v.toJSON();
        return result;
    }

    reset() {
        for (const c of this._counters.values()) c.reset();
        for (const g of this._gauges.values()) g.set(0);
        for (const h of this._histograms.values()) h.reset();
        return this;
    }
}

export const globalMetrics = new MetricsRegistry();
