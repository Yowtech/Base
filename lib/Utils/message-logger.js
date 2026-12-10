/**
 * Logger Integration — Internal logger dengan level lengkap dan custom logger support.
 * Level: trace(0) debug(1) info(2) warn(3) error(4) fatal(5)
 *
 * Safe defaults: level default INFO (bukan DEBUG) dan semua data yang
 * diteruskan ke logger di-redact terlebih dahulu (kredensial, key material,
 * token, isi pesan, buffer, dsb.) agar tidak bocor ke log.
 */

export const LogLevel = Object.freeze({
    TRACE: 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4, FATAL: 5, SILENT: 99,
});

const LEVEL_NAMES = { 0: 'trace', 1: 'debug', 2: 'info', 3: 'warn', 4: 'error', 5: 'fatal' };
const VALID_LEVELS = new Set([...Object.values(LogLevel)]);

// Kunci yang nilainya tidak pernah boleh masuk log apa adanya.
const SENSITIVE_KEY = /(pass(word)?|passwd|secret|token|api[-_]?key|auth|credential|cookie|session|private|keypair|signal|identitykey|prekey|signedprekey|mediakey|cipherkey|mackey|iv$|salt|otp|pin$|code$|authorization|bearer|jwt|refresh|access[-_]?key|client[-_]?secret|encryptionkey|decryptionkey|sharedsecret|noise|creds|pairing)/i;
// Isi pesan / payload mentah: cukup ringkasan, bukan kontennya.
const CONTENT_KEY = /^(text|body|message|content|caption|payload|buffer|data|raw|vcard|conversation)$/i;

const MAX_DEPTH = 5;
const MAX_KEYS = 50;
const MAX_ARRAY = 20;
const MAX_STRING = 512;

function redactString(value) {
    let out = value
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
        .replace(/\b(token|secret|password|api[-_]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
    if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}…[truncated ${out.length - MAX_STRING} chars]`;
    return out;
}

/** Redact nilai apa pun menjadi bentuk yang aman untuk log. */
export function redactForLog(value, depth = 0, seen = new WeakSet()) {
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (type === 'string') return redactString(value);
    if (type === 'number' || type === 'boolean') return value;
    if (type === 'bigint') return `${value}n`;
    if (type === 'function' || type === 'symbol') return `[${type}]`;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer) {
        const len = value.byteLength ?? value.length ?? 0;
        return `[binary ${len} bytes REDACTED]`;
    }
    if (value instanceof Error) {
        // Tanpa stack: stack dapat memuat path/payload dan sangat berisik.
        return { name: value.name, message: redactString(String(value.message ?? '')), code: value.code };
    }
    if (value instanceof Date) return value.toISOString();
    if (depth >= MAX_DEPTH) return '[max-depth]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            const items = value.slice(0, MAX_ARRAY).map(v => redactForLog(v, depth + 1, seen));
            if (value.length > MAX_ARRAY) items.push(`…[${value.length - MAX_ARRAY} more]`);
            return items;
        }
        if (value instanceof Map) return `[Map ${value.size} entries]`;
        if (value instanceof Set) return `[Set ${value.size} entries]`;
        const out = {};
        const keys = Object.keys(value);
        for (const key of keys.slice(0, MAX_KEYS)) {
            if (SENSITIVE_KEY.test(key)) { out[key] = '[REDACTED]'; continue; }
            const v = value[key];
            if (CONTENT_KEY.test(key) && (typeof v === 'string' || Buffer.isBuffer(v) || v instanceof Uint8Array)) {
                out[key] = `[content ${typeof v === 'string' ? v.length : v.byteLength} ${typeof v === 'string' ? 'chars' : 'bytes'} REDACTED]`;
                continue;
            }
            out[key] = redactForLog(v, depth + 1, seen);
        }
        if (keys.length > MAX_KEYS) out.__truncatedKeys = keys.length - MAX_KEYS;
        return out;
    } finally {
        seen.delete(value);
    }
}

function validateLevel(level) {
    if (typeof level === 'string') {
        const found = Object.entries(LEVEL_NAMES).find(([, n]) => n === level.toLowerCase());
        if (found) return Number(found[0]);
        if (level.toLowerCase() === 'silent') return LogLevel.SILENT;
        throw new TypeError(`[yowtech] Level log tidak dikenal: ${level}`);
    }
    if (!VALID_LEVELS.has(level)) throw new TypeError(`[yowtech] Level log tidak valid: ${level}`);
    return level;
}

export class PipelineLogger {
    constructor(opts = {}) {
        if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
            throw new TypeError('[yowtech] Opsi logger harus berupa object');
        }
        this._logger = opts.logger || null;
        const prefix = opts.prefix || '[yowtech]';
        if (typeof prefix !== 'string' || prefix.length > 64) {
            throw new TypeError('[yowtech] Prefix logger harus string maks 64 karakter');
        }
        this._prefix = prefix;
        // Safe default: INFO. DEBUG/TRACE hanya bila diminta eksplisit.
        this._minLevel = opts.minLevel !== undefined ? validateLevel(opts.minLevel) : LogLevel.INFO;
        this._redact = opts.redact !== false;
        this._customFn = typeof opts.customLogger === 'function' ? opts.customLogger : null;
    }

    /** Pasang custom logger; `null` untuk melepasnya kembali. */
    setCustomLogger(fn) {
        if (fn === null || fn === undefined) { this._customFn = null; return this; }
        if (typeof fn !== 'function') throw new TypeError('Custom logger harus berupa function');
        this._customFn = fn;
        return this;
    }

    setLevel(level) { this._minLevel = validateLevel(level); return this; }
    get level() { return this._minLevel; }

    _log(level, msg, data) {
        if (level < this._minLevel) return;
        const lvName = LEVEL_NAMES[level] || 'info';
        const text = typeof msg === 'string' ? msg : String(msg ?? '');
        const full = `${this._prefix} ${this._redact ? redactString(text) : text}`;
        const safeData = data === undefined ? undefined : (this._redact ? redactForLog(data) : data);

        try {
            if (this._customFn) { this._customFn(lvName, full, safeData); return; }
            if (this._logger && typeof this._logger[lvName] === 'function') {
                safeData !== undefined ? this._logger[lvName](safeData, full) : this._logger[lvName](full);
                return;
            }
            const out = safeData !== undefined ? [full, safeData] : [full];
            level >= LogLevel.ERROR ? console.error(...out)
                : level >= LogLevel.WARN ? console.warn(...out)
                : console.log(...out);
        } catch (_) {
            // Logger tidak boleh menjatuhkan jalur pengiriman pesan.
        }
    }

    trace(msg, data) { this._log(LogLevel.TRACE, msg, data); }
    debug(msg, data) { this._log(LogLevel.DEBUG, msg, data); }
    info(msg, data) { this._log(LogLevel.INFO, msg, data); }
    warn(msg, data) { this._log(LogLevel.WARN, msg, data); }
    error(msg, data) { this._log(LogLevel.ERROR, msg, data); }
    fatal(msg, data) { this._log(LogLevel.FATAL, msg, data); }

    child(prefix) {
        if (typeof prefix !== 'string' || !prefix || prefix.length > 64) {
            throw new TypeError('[yowtech] Prefix child logger harus string 1-64 karakter');
        }
        const child = new PipelineLogger({
            logger: this._logger,
            prefix: `${this._prefix}:${prefix}`,
            minLevel: this._minLevel,
            redact: this._redact,
        });
        child._customFn = this._customFn;
        return child;
    }
}

export const pipelineLogger = new PipelineLogger({ prefix: '[yowtech]' });
