import { randomBytes } from 'crypto';
import { chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { DEFAULT_CACHE_TTLS } from '../Defaults/index.js';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';
import { LRUCache } from 'lru-cache';
import { Mutex } from 'async-mutex';

const DEFAULT_FLUSH_DELAY_MS = 10;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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

const validateKeyName = (type, id) => {
    if (typeof type !== 'string' || type.length === 0 || type.length > 128) {
        throw new TypeError('key type must be a non-empty string no longer than 128 characters');
    }
    if (typeof id !== 'string' || id.length === 0 || id.length > 512) {
        throw new TypeError('key id must be a non-empty string no longer than 512 characters');
    }
};

const encodePart = value => Buffer.from(value, 'utf8').toString('base64url');
const encodedKeyName = (type, id) => {
    validateKeyName(type, id);
    return `key:${encodePart(type)}:${encodePart(id)}`;
};
const legacyKeyName = (type, id) => type + id;

const syncDirectory = async (folder) => {
    if (process.platform === 'win32') return;
    let handle;
    try {
        handle = await open(folder, 'r');
        await handle.sync();
    }
    catch (error) {
        if (!['EINVAL', 'ENOTSUP', 'EPERM'].includes(error?.code)) throw error;
    }
    finally {
        await handle?.close().catch(() => {});
    }
};

/**
 * Single-file auth state. saveCreds() and keys.set() return promises that
 * resolve only after the batched flush is durable. flush() forces that flush
 * immediately; close() flushes and rejects later writes.
 */
export const useSingleFileAuthState = async (fileName, options = {}) => {
    if (typeof fileName !== 'string' || fileName.length === 0) {
        throw new TypeError('auth file name must be a non-empty string');
    }
    if (!isRecord(options)) throw new TypeError('single-file auth options must be an object');
    const flushDelayMs = options.flushDelayMs === undefined ? DEFAULT_FLUSH_DELAY_MS : options.flushDelayMs;
    if (!Number.isSafeInteger(flushDelayMs) || flushDelayMs < 0 || flushDelayMs > 60_000) {
        throw new RangeError('flushDelayMs must be an integer between 0 and 60000');
    }

    const cache = new LRUCache({
        max: 20000,
        ttl: 1000 * DEFAULT_CACHE_TTLS.SIGNAL_STORE,
        updateAgeOnGet: false,
        updateAgeOnHas: false,
        ttlAutopurge: true
    });
    const mutex = new Mutex();
    const folder = dirname(fileName) || '.';
    let fileData = {};
    let dirty = false;
    let closed = false;
    let flushTimer = null;
    let flushPromise = null;
    let waiters = [];

    const writeSnapshot = async () => {
        const serialized = JSON.stringify(fileData, BufferJSON.replacer);
        if (serialized === undefined) throw new TypeError('cannot serialize single-file auth state');
        const tempPath = join(folder, `.${basename(fileName)}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`);
        let handle;
        try {
            handle = await open(tempPath, 'wx', 0o600);
            await handle.writeFile(serialized, 'utf8');
            await handle.sync();
            await handle.close();
            handle = undefined;
            await rename(tempPath, fileName);
            if (process.platform !== 'win32') await chmod(fileName, 0o600);
            await syncDirectory(folder);
        }
        catch (error) {
            await handle?.close().catch(() => {});
            await unlink(tempPath).catch(() => {});
            throw error;
        }
    };

    const settleWaiters = (error) => {
        const pending = waiters;
        waiters = [];
        for (const waiter of pending) {
            if (error) waiter.reject(error);
            else waiter.resolve();
        }
    };

    const flush = () => {
        if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
        if (flushPromise) return flushPromise;
        if (!dirty) {
            settleWaiters();
            return Promise.resolve();
        }
        flushPromise = mutex.runExclusive(async () => {
            while (dirty) {
                dirty = false;
                try {
                    await writeSnapshot();
                }
                catch (error) {
                    dirty = true;
                    throw error;
                }
            }
        }).then(
            () => settleWaiters(),
            error => {
                settleWaiters(error);
                throw error;
            }
        ).finally(() => {
            flushPromise = null;
            if (dirty && !closed) scheduleFlush();
        });
        return flushPromise;
    };

    const scheduleFlush = () => {
        if (flushTimer || closed) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            flush().catch(() => {});
        }, flushDelayMs);
        flushTimer.unref?.();
    };

    const requestFlush = () => {
        if (!dirty && !flushPromise) return Promise.resolve();
        const promise = new Promise((resolve, reject) => waiters.push({ resolve, reject }));
        scheduleFlush();
        return promise;
    };

    const assertWritable = () => {
        if (closed) throw new Error('single-file auth state is closed');
    };

    const markDirty = () => {
        dirty = true;
        scheduleFlush();
    };

    const writeKey = (keyName, value) => {
        cache.set(keyName, value);
        fileData[keyName] = value;
        markDirty();
    };

    const removeKey = (keyName) => {
        cache.delete(keyName);
        delete fileData[keyName];
        markDirty();
    };

    let fileInfo;
    try {
        fileInfo = await stat(fileName);
    }
    catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }

    if (!fileInfo) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        let handle;
        try {
            handle = await open(fileName, 'wx', 0o600);
            await handle.writeFile('{}', 'utf8');
            await handle.sync();
            await handle.close();
            handle = undefined;
            await syncDirectory(folder);
        }
        catch (error) {
            await handle?.close().catch(() => {});
            if (error?.code !== 'EEXIST') throw error;
            fileInfo = await stat(fileName);
        }
    }
    if (fileInfo && !fileInfo.isFile()) {
        throw new Error(`found something that is not a file at ${fileName}, either delete it or specify a different location`);
    }

    const linkInfo = await lstat(fileName);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        throw new Error(`refusing to use non-regular auth file at ${fileName}`);
    }
    if (process.platform !== 'win32') await chmod(fileName, 0o600);

    let raw;
    try {
        raw = await readFile(fileName, 'utf8');
    }
    catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        raw = '{}';
    }
    try {
        fileData = JSON.parse(raw, BufferJSON.reviver);
    }
    catch (error) {
        throw new Error(`corrupt auth file at ${fileName}; refusing to replace it automatically`, { cause: error });
    }
    if (!isRecord(fileData)) {
        throw new TypeError(`invalid auth state in ${fileName}; refusing to overwrite the stored session`);
    }
    for (const [keyName, value] of Object.entries(fileData)) {
        cache.set(keyName, value);
    }

    const creds = fileData.creds === undefined
        ? initAuthCreds()
        : validateCreds(fileData.creds, fileName);

    const close = async () => {
        if (closed) return;
        await flush();
        closed = true;
        if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
        }
    };

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    if (!Array.isArray(ids)) throw new TypeError('key ids must be an array');
                    if (ids.length > 10_000) throw new RangeError('key ids must contain no more than 10000 entries');
                    const entries = ids.map((id) => {
                        const keyName = encodedKeyName(type, id);
                        const legacy = legacyKeyName(type, id);
                        let value = cache.get(keyName);
                        if (value === undefined && fileData[keyName] !== undefined) value = fileData[keyName];
                        if (value === undefined && fileData[legacy] !== undefined) value = fileData[legacy];
                        if (value !== undefined) cache.set(keyName, value);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        return [id, value];
                    });
                    return Object.fromEntries(entries);
                },
                set: async (data) => {
                    assertWritable();
                    if (!isRecord(data)) throw new TypeError('key data must be an object');
                    for (const [type, values] of Object.entries(data)) {
                        if (!isRecord(values)) throw new TypeError(`key data for ${type} must be an object`);
                        for (const [id, value] of Object.entries(values)) {
                            const keyName = encodedKeyName(type, id);
                            const legacy = legacyKeyName(type, id);
                            if (value === null || value === undefined) {
                                removeKey(keyName);
                                if (legacy !== keyName && fileData[legacy] !== undefined) removeKey(legacy);
                            }
                            else {
                                writeKey(keyName, value);
                                if (legacy !== keyName && fileData[legacy] !== undefined) removeKey(legacy);
                            }
                        }
                    }
                    await requestFlush();
                }
            }
        },
        saveCreds: async () => {
            assertWritable();
            validateCreds(creds, 'in-memory credentials');
            writeKey('creds', creds);
            await flush();
        },
        flush,
        close
    };
};
