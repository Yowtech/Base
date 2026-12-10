const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// WhatsApp's longest standard disappearing-message duration is 90 days.
// Shorter custom durations are still accepted, but fractional, unsafe, or
// absurd values are not forwarded to the protocol layer.
const MAX_EPHEMERAL_DURATION_SECONDS = 90 * 24 * 60 * 60;

export const isPositiveFiniteEphemeralDuration = value =>
    typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_EPHEMERAL_DURATION_SECONDS;

/**
 * Resolve sendMessage options without mutating the caller-owned object.
 * Null or non-object options are normalized to an empty object.
 */
export const resolveGroupEphemeralOptions = ({
    enabled,
    isGroup,
    isDisappearingMessagesControl = false,
    options = {},
    ephemeralDuration
} = {}) => {
    const safeOptions = isRecord(options) ? options : {};
    if (!enabled || !isGroup || isDisappearingMessagesControl || hasOwn(safeOptions, 'ephemeralExpiration')) {
        return safeOptions;
    }
    if (!isPositiveFiniteEphemeralDuration(ephemeralDuration)) {
        return safeOptions;
    }
    return {
        ...safeOptions,
        ephemeralExpiration: ephemeralDuration
    };
};

/**
 * Small promise-aware TTL cache. In-flight lookups are shared, and failed
 * lookups are cached as undefined for the TTL to avoid retry storms.
 */
export const createGroupEphemeralMetadataCache = ({
    ttlMs = 5_000,
    maxEntries = 500,
    now = () => Date.now()
} = {}) => {
    const entries = new Map();
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 60_000) : 5_000;
    const maxSize = Number.isSafeInteger(maxEntries) && maxEntries > 0
        ? Math.min(maxEntries, 10_000)
        : 500;
    const clock = typeof now === 'function' ? now : () => Date.now();

    const get = (key, loader) => {
        if (typeof key !== 'string' || key.length === 0) {
            return Promise.reject(new TypeError('group ephemeral cache key must be a non-empty string'));
        }
        if (typeof loader !== 'function') {
            return Promise.reject(new TypeError('group ephemeral cache loader must be a function'));
        }
        const timestamp = clock();
        const existing = entries.get(key);
        if (existing && existing.expiresAt > timestamp) {
            return existing.promise;
        }
        if (existing) entries.delete(key);
        if (entries.size >= maxSize) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey !== undefined) entries.delete(oldestKey);
        }
        const promise = Promise.resolve()
            .then(loader)
            .catch(() => undefined);
        entries.set(key, { expiresAt: timestamp + ttl, promise });
        return promise;
    };

    const clear = key => {
        if (key === undefined) {
            entries.clear();
        }
        else {
            entries.delete(key);
        }
    };

    return { get, clear };
};
