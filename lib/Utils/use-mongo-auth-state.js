import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';

const CREDS_KEY = 'creds';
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

const validateCollection = (collection) => {
    if (!collection || typeof collection !== 'object') {
        throw new TypeError('collection must be a MongoDB collection-like object');
    }
    for (const method of ['findOne', 'updateOne', 'deleteOne', 'deleteMany']) {
        if (typeof collection[method] !== 'function') {
            throw new TypeError(`collection must implement ${method}()`);
        }
    }
};

const parseValue = (value, key) => {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value !== 'string') {
        throw new TypeError(`Mongo value for ${key} must be a JSON string`);
    }
    try {
        return JSON.parse(value, BufferJSON.reviver);
    }
    catch (error) {
        throw new Error(`corrupt Mongo auth value for ${key}; refusing to replace it automatically`, { cause: error });
    }
};

const stringifyValue = (value, key) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    if (serialized === undefined) {
        throw new TypeError(`cannot serialize Mongo value for ${key}`);
    }
    return serialized;
};

const keyName = (type, id) => {
    if (typeof type !== 'string' || type.length === 0 || type.length > 128) {
        throw new TypeError('key type must be a non-empty string no longer than 128 characters');
    }
    if (typeof id !== 'string' || id.length === 0 || id.length > 512) {
        throw new TypeError('key id must be a non-empty string no longer than 512 characters');
    }
    return `key:${encodePart(type)}:${encodePart(id)}`;
};

/**
 * Store a Baileys authentication state in a MongoDB collection. Documents
 * have the shape { sessionId, key, value }, with every lookup session-scoped.
 * When the driver exposes createIndex(), a unique { sessionId, key } index is
 * created/verified before the state is read.
 */
export async function useMongoAuthState(collection, sessionKey = 'default', options = {}) {
    validateCollection(collection);
    validateSessionKey(sessionKey);
    if (!isRecord(options)) throw new TypeError('Mongo auth options must be an object');
    const timeoutMs = options.operationTimeoutMs === undefined ? 10_000 : options.operationTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300_000) {
        throw new RangeError('operationTimeoutMs must be an integer between 0 and 300000');
    }
    const writeConcern = options.writeConcern === undefined ? { w: 'majority' } : options.writeConcern;
    const readConcern = options.readConcern;
    const timeoutOptions = timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {};
    const writeOptions = { ...timeoutOptions, ...(writeConcern ? { writeConcern } : {}) };
    const readOptions = { ...timeoutOptions, ...(readConcern ? { readConcern } : {}) };

    if (typeof collection.createIndex === 'function' && options.createUniqueIndex !== false) {
        await collection.createIndex(
            { sessionId: 1, key: 1 },
            { unique: true, name: 'baileys_auth_session_key_unique', ...timeoutOptions }
        );
    }

    let queue = Promise.resolve();
    let cleared = false;
    const enqueue = (operation, { allowAfterClear = false } = {}) => {
        const run = queue.then(() => {
            if (cleared && !allowAfterClear) {
                throw new Error('Mongo auth state has been cleared; create a new auth state instance before writing again');
            }
            return operation();
        });
        queue = run.catch(() => {});
        return run;
    };

    const findMany = async (keys) => {
        if (typeof collection.find === 'function') {
            const cursor = await collection.find(
                { sessionId: sessionKey, key: { $in: keys } },
                readOptions
            );
            const documents = Array.isArray(cursor) ? cursor : await cursor.toArray();
            const byKey = new Map();
            for (const document of documents) {
                if (byKey.has(document.key)) {
                    throw new Error(`duplicate Mongo auth documents for session key ${document.key}; create the unique { sessionId, key } index after deduplication`);
                }
                byKey.set(document.key, parseValue(document?.value, document.key));
            }
            return byKey;
        }
        const entries = [];
        for (let index = 0; index < keys.length; index += 32) {
            entries.push(...await Promise.all(keys.slice(index, index + 32).map(async (key) => {
                const document = await collection.findOne({ sessionId: sessionKey, key }, readOptions);
                return [key, parseValue(document?.value, key)];
            })));
        }
        return new Map(entries);
    };

    const find = async (key) => (await findMany([key])).get(key) ?? null;

    const save = async (key, value) => {
        await collection.updateOne(
            { sessionId: sessionKey, key },
            { $set: { sessionId: sessionKey, key, value: stringifyValue(value, key) } },
            { upsert: true, ...writeOptions }
        );
    };

    const storedCreds = await find(CREDS_KEY);
    const creds = storedCreds === null ? initAuthCreds() : validateCreds(storedCreds, `Mongo key ${CREDS_KEY}`);

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    if (!Array.isArray(ids)) throw new TypeError('key ids must be an array');
                    if (ids.length > 10_000) throw new RangeError('key ids must contain no more than 10000 entries');
                    return enqueue(async () => {
                        const keys = ids.map(id => keyName(type, id));
                        const values = await findMany(keys);
                        const entries = ids.map((id, index) => {
                            let value = values.get(keys[index]) ?? null;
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
                    const operations = [];
                    for (const [type, values] of Object.entries(data)) {
                        if (!isRecord(values)) throw new TypeError(`key data for ${type} must be an object`);
                        for (const [id, value] of Object.entries(values)) {
                            const key = keyName(type, id);
                            if (value === null || value === undefined) {
                                operations.push({
                                    deleteOne: {
                                        filter: { sessionId: sessionKey, key }
                                    }
                                });
                            }
                            else {
                                operations.push({
                                    updateOne: {
                                        filter: { sessionId: sessionKey, key },
                                        update: { $set: { sessionId: sessionKey, key, value: stringifyValue(value, key) } },
                                        upsert: true
                                    }
                                });
                            }
                        }
                    }
                    return enqueue(async () => {
                        if (operations.length === 0) return;
                        if (typeof collection.bulkWrite === 'function') {
                            await collection.bulkWrite(operations, { ordered: true, ...writeOptions });
                            return;
                        }
                        for (const operation of operations) {
                            if (operation.updateOne) {
                                await collection.updateOne(
                                    operation.updateOne.filter,
                                    operation.updateOne.update,
                                    { upsert: true, ...writeOptions }
                                );
                            }
                            else {
                                await collection.deleteOne(operation.deleteOne.filter, writeOptions);
                            }
                        }
                    });
                }
            }
        },
        saveCreds: async () => enqueue(async () => {
            validateCreds(creds, 'in-memory credentials');
            await save(CREDS_KEY, creds);
        }),
        clearState: async () => enqueue(async () => {
            await collection.deleteMany({ sessionId: sessionKey }, writeOptions);
            cleared = true;
        }, { allowAfterClear: true })
    };
}
