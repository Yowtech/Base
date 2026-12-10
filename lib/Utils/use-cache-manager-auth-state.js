import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';

const encodePart = (value) => Buffer.from(value, 'utf8').toString('base64url');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isKeyPair = value => isRecord(value)
    && value.private instanceof Uint8Array && value.private.length === 32
    && value.public instanceof Uint8Array && value.public.length === 32;

const validateCreds = (creds, source) => {
    const valid = isRecord(creds)
        && isKeyPair(creds.noiseKey)
        && isKeyPair(creds.signedIdentityKey)
        && isRecord(creds.signedPreKey)
        && isKeyPair(creds.signedPreKey.keyPair)
        && creds.signedPreKey.signature instanceof Uint8Array
        && creds.signedPreKey.signature.length === 64
        && Number.isSafeInteger(creds.signedPreKey.keyId)
        && Number.isSafeInteger(creds.registrationId)
        && creds.registrationId >= 0
        && (typeof creds.advSecretKey === 'string' && creds.advSecretKey.length > 0
            || creds.advSecretKey instanceof Uint8Array && creds.advSecretKey.length > 0)
        && (creds.processedHistoryMessages === undefined || Array.isArray(creds.processedHistoryMessages))
        && (creds.accountSettings === undefined || isRecord(creds.accountSettings))
        && (creds.registered === undefined || typeof creds.registered === 'boolean');
    if (!valid) {
        throw new TypeError(`invalid auth credentials in ${source}; refusing to overwrite the stored session`);
    }
    return creds;
};

const validateSessionKey = (sessionKey) => {
    if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
        throw new TypeError('sessionKey must be a non-empty string');
    }
};

const validateCache = (cache) => {
    if (!cache || typeof cache !== 'object') {
        throw new TypeError('cache must be a cache-manager instance');
    }
    for (const method of ['get', 'set', 'del']) {
        if (typeof cache[method] !== 'function') {
            throw new TypeError(`cache must implement ${method}()`);
        }
    }
};

const detectedFiniteTtl = (cache) => {
    const candidates = [
        cache.ttl,
        cache.options?.ttl,
        cache.store?.ttl,
        cache.store?.options?.ttl,
        cache.store?.store?.ttl,
        cache.store?.store?.options?.ttl
    ];
    return candidates.find(value => typeof value === 'number' && Number.isFinite(value) && value > 0);
};

const parseValue = (value, key) => {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value !== 'string') {
        throw new TypeError(`cache value for ${key} must be a JSON string`);
    }
    try {
        return JSON.parse(value, BufferJSON.reviver);
    }
    catch (error) {
        throw new Error(`corrupt cache auth value for ${key}; refusing to replace it automatically`, { cause: error });
    }
};

const stringifyValue = (value, key) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    if (serialized === undefined) {
        throw new TypeError(`cannot serialize cache value for ${key}`);
    }
    return serialized;
};

/**
 * Store a Baileys authentication state in a cache-manager compatible cache.
 *
 * The backend must be persistent and must not expire or evict auth keys.
 * Pass { ttl: 0 } when the backend requires an explicit no-expiry TTL.
 * A detectable finite backend TTL is rejected unless allowFiniteTtl is set.
 * clearState() uses a per-session index when available and otherwise falls
 * back to key enumeration, deleting only this session's namespace.
 */
export async function makeCacheManagerAuthState(cache, sessionKey, options = {}) {
    validateCache(cache);
    validateSessionKey(sessionKey);
    if (!isRecord(options)) throw new TypeError('cache auth options must be an object');
    const ttl = options.ttl;
    if (ttl !== undefined && ttl !== 0 && ttl !== Infinity) {
        throw new RangeError('auth cache ttl must be 0 or Infinity so credentials do not expire');
    }
    const finiteTtl = detectedFiniteTtl(cache);
    if (finiteTtl !== undefined && ttl === undefined && options.allowFiniteTtl !== true) {
        throw new Error(`auth cache backend has a finite TTL (${finiteTtl}); use a persistent no-expiry backend, pass { ttl: 0 }, or explicitly set allowFiniteTtl`);
    }
    const timeoutMs = options.operationTimeoutMs === undefined ? 10_000 : options.operationTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300_000) {
        throw new RangeError('operationTimeoutMs must be an integer between 0 and 300000');
    }
    const setOptions = ttl === undefined ? undefined : { ttl };

    const prefix = `baileys-auth-state:${encodePart(sessionKey)}:`;
    const credsKey = `${prefix}creds`;
    const indexKey = `${prefix}__index__`;
    const keyName = (type, id) => {
        if (typeof type !== 'string' || type.length === 0 || type.length > 128) {
            throw new TypeError('key type must be a non-empty string no longer than 128 characters');
        }
        if (typeof id !== 'string' || id.length === 0 || id.length > 512) {
            throw new TypeError('key id must be a non-empty string no longer than 512 characters');
        }
        return `${prefix}key:${encodePart(type)}:${encodePart(id)}`;
    };

    const withTimeout = async (operation, label) => {
        if (timeoutMs === 0) return operation();
        let timer;
        try {
            return await Promise.race([
                operation(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`cache auth ${label} timed out after ${timeoutMs}ms`)), timeoutMs);
                    timer.unref?.();
                })
            ]);
        }
        finally {
            clearTimeout(timer);
        }
    };

    const cacheGet = key => withTimeout(() => cache.get(key), 'get');
    const cacheSet = (key, value) => withTimeout(
        () => setOptions === undefined ? cache.set(key, value) : cache.set(key, value, setOptions),
        'set'
    );
    const cacheDel = key => withTimeout(() => cache.del(key), 'del');

    let queue = Promise.resolve();
    let cleared = false;
    const enqueue = (operation, { allowAfterClear = false } = {}) => {
        const run = queue.then(() => {
            if (cleared && !allowAfterClear) {
                throw new Error('cache auth state has been cleared; create a new auth state instance before writing again');
            }
            return operation();
        });
        queue = run.catch(() => {});
        return run;
    };

    const readIndex = async () => {
        const raw = await cacheGet(indexKey);
        if (raw === undefined || raw === null) return null;
        const parsed = parseValue(raw, indexKey);
        if (!Array.isArray(parsed) || parsed.some(key => typeof key !== 'string' || !key.startsWith(prefix))) {
            throw new TypeError('cache auth index is corrupt; refusing to clear or overwrite the stored session');
        }
        return new Set(parsed);
    };

    const writeIndex = async (index) => {
        await cacheSet(indexKey, stringifyValue([...index], indexKey));
    };

    const rememberKeys = async (keys) => {
        const index = await readIndex() ?? new Set([credsKey]);
        let changed = false;
        for (const key of keys) {
            if (!index.has(key)) {
                index.add(key);
                changed = true;
            }
        }
        if (changed || !(await cacheGet(indexKey))) await writeIndex(index);
        return index;
    };

    const forgetKeys = async (keys) => {
        const index = await readIndex();
        if (!index) return;
        let changed = false;
        for (const key of keys) changed = index.delete(key) || changed;
        if (changed) await writeIndex(index);
    };

    const storedCreds = parseValue(await cacheGet(credsKey), credsKey);
    const creds = storedCreds === null ? initAuthCreds() : validateCreds(storedCreds, credsKey);

    const getCacheKeys = async () => {
        const enumerate = typeof cache.keys === 'function'
            ? cache.keys.bind(cache)
            : cache.store && typeof cache.store.keys === 'function'
                ? cache.store.keys.bind(cache.store)
                : null;
        if (!enumerate) {
            throw new Error('clearState requires a cache backend that supports key enumeration via keys() or store.keys()');
        }
        const keys = await withTimeout(() => enumerate(), 'keys');
        if (!Array.isArray(keys)) {
            throw new Error('clearState requires key enumeration to return an array of keys');
        }
        return keys;
    };

    const runBatched = async (items, operation) => {
        const results = [];
        for (let index = 0; index < items.length; index += 32) {
            results.push(...await Promise.all(items.slice(index, index + 32).map(operation)));
        }
        return results;
    };

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    if (!Array.isArray(ids)) throw new TypeError('key ids must be an array');
                    if (ids.length > 10_000) throw new RangeError('key ids must contain no more than 10000 entries');
                    return enqueue(async () => {
                        const entries = await runBatched(ids, async (id) => {
                            const cacheKey = keyName(type, id);
                            let value = parseValue(await cacheGet(cacheKey), cacheKey);
                            if (value !== null && type === 'app-state-sync-key') {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                            return [id, value];
                        });
                        return Object.fromEntries(entries.filter(([, value]) => value !== null));
                    }, { allowAfterClear: true });
                },
                set: async (data) => {
                    if (!isRecord(data)) throw new TypeError('key data must be an object');
                    const writes = [];
                    const deletes = [];
                    for (const [type, values] of Object.entries(data)) {
                        if (!isRecord(values)) throw new TypeError(`key data for ${type} must be an object`);
                        for (const [id, value] of Object.entries(values)) {
                            const cacheKey = keyName(type, id);
                            if (value === null || value === undefined) deletes.push(cacheKey);
                            else writes.push([cacheKey, stringifyValue(value, cacheKey)]);
                        }
                    }
                    return enqueue(async () => {
                        if (writes.length) await rememberKeys(writes.map(([key]) => key));
                        await runBatched(writes, ([key, value]) => cacheSet(key, value));
                        await runBatched(deletes, key => cacheDel(key));
                        if (deletes.length) await forgetKeys(deletes);
                    });
                }
            }
        },
        saveCreds: async () => enqueue(async () => {
            validateCreds(creds, 'in-memory credentials');
            await rememberKeys([credsKey]);
            await cacheSet(credsKey, stringifyValue(creds, credsKey));
        }),
        clearState: async () => enqueue(async () => {
            const index = await readIndex();
            let enumerated = [];
            try {
                enumerated = (await getCacheKeys()).filter(key => typeof key === 'string' && key.startsWith(prefix));
            }
            catch (error) {
                if (!index) throw error;
            }
            const keys = [...(index ?? []), ...enumerated];
            const uniqueKeys = [...new Set([credsKey, ...keys])];
            // Delete the index last so an interrupted clear can be retried.
            await runBatched(uniqueKeys.filter(key => key !== indexKey), key => cacheDel(key));
            await cacheDel(indexKey);
            cleared = true;
        }, { allowAfterClear: true })
    };
}
