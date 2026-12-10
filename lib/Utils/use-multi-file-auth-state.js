import { Mutex } from 'async-mutex';
import { createHash, randomBytes } from 'crypto';
import { chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from 'fs/promises';
import { join } from 'path';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';

const fileLocks = new Map();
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
const encodedFileName = (type, id) => {
    validateKeyName(type, id);
    const name = `${encodePart(type)}.${encodePart(id)}.json`;
    if (Buffer.byteLength(name) <= 240) return name;
    const digest = createHash('sha256').update(type).update('\0').update(id).digest('hex');
    return `sha256.${digest}.json`;
};
const legacyFileName = (type, id) => `${type}-${id}.json`.replace(/[/\\]/g, '__').replace(/:/g, '-');

const withFileLock = async (path, operation) => {
    let entry = fileLocks.get(path);
    if (!entry) {
        entry = { mutex: new Mutex(), refs: 0 };
        fileLocks.set(path, entry);
    }
    entry.refs += 1;
    try {
        return await entry.mutex.runExclusive(operation);
    }
    finally {
        entry.refs -= 1;
        if (entry.refs === 0 && fileLocks.get(path) === entry) {
            fileLocks.delete(path);
        }
    }
};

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

const ensurePrivateFile = async (filePath) => {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`refusing to use non-regular auth file at ${filePath}`);
    }
    if (process.platform !== 'win32') await chmod(filePath, 0o600);
};

/**
 * Stores the full authentication state in a private folder.
 * Key files use collision-free encoded names. Legacy Baileys file names are
 * still read and are migrated on the next write for that key.
 */
export const useMultiFileAuthState = async (folder) => {
    if (typeof folder !== 'string' || folder.length === 0) {
        throw new TypeError('auth folder must be a non-empty string');
    }

    let folderInfo;
    try {
        folderInfo = await stat(folder);
    }
    catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (folderInfo && !folderInfo.isDirectory()) {
        throw new Error(`found something that is not a directory at ${folder}, either delete it or specify a different location`);
    }
    if (!folderInfo) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
    }
    if (process.platform !== 'win32') await chmod(folder, 0o700);

    const writeFileAtomic = async (fileName, data) => {
        const filePath = join(folder, fileName);
        return withFileLock(filePath, async () => {
            const serialized = JSON.stringify(data, BufferJSON.replacer);
            if (serialized === undefined) throw new TypeError(`cannot serialize auth data for ${fileName}`);
            const tempPath = join(folder, `.${fileName}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`);
            let handle;
            try {
                handle = await open(tempPath, 'wx', 0o600);
                await handle.writeFile(serialized, 'utf8');
                await handle.sync();
                await handle.close();
                handle = undefined;
                await rename(tempPath, filePath);
                if (process.platform !== 'win32') await chmod(filePath, 0o600);
                await syncDirectory(folder);
            }
            catch (error) {
                await handle?.close().catch(() => {});
                await unlink(tempPath).catch(() => {});
                throw error;
            }
        });
    };

    const readFileData = async (fileName) => {
        const filePath = join(folder, fileName);
        return withFileLock(filePath, async () => {
            let raw;
            try {
                await ensurePrivateFile(filePath);
                raw = await readFile(filePath, 'utf8');
            }
            catch (error) {
                if (error?.code === 'ENOENT') return null;
                throw error;
            }
            try {
                return JSON.parse(raw, BufferJSON.reviver);
            }
            catch (error) {
                throw new Error(`corrupt auth file at ${filePath}; refusing to replace it automatically`, { cause: error });
            }
        });
    };

    const removeFile = async (fileName) => {
        const filePath = join(folder, fileName);
        return withFileLock(filePath, async () => {
            try {
                const info = await lstat(filePath);
                if (info.isSymbolicLink() || !info.isFile()) {
                    throw new Error(`refusing to remove non-regular auth file at ${filePath}`);
                }
                await unlink(filePath);
                await syncDirectory(folder);
            }
            catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
        });
    };

    const readKey = async (type, id) => {
        const encoded = encodedFileName(type, id);
        const value = await readFileData(encoded);
        if (value !== null) return value;
        const legacy = legacyFileName(type, id);
        return legacy === encoded ? null : readFileData(legacy);
    };

    const writeKey = async (type, id, value) => {
        const encoded = encodedFileName(type, id);
        await writeFileAtomic(encoded, value);
        const legacy = legacyFileName(type, id);
        if (legacy !== encoded) await removeFile(legacy);
    };

    const removeKey = async (type, id) => {
        const encoded = encodedFileName(type, id);
        const legacy = legacyFileName(type, id);
        await removeFile(encoded);
        if (legacy !== encoded) await removeFile(legacy);
    };

    const storedCreds = await readFileData('creds.json');
    const creds = storedCreds === null ? initAuthCreds() : validateCreds(storedCreds, join(folder, 'creds.json'));

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    if (!Array.isArray(ids)) throw new TypeError('key ids must be an array');
                    if (ids.length > 10_000) throw new RangeError('key ids must contain no more than 10000 entries');
                    const entries = await Promise.all(ids.map(async (id) => {
                        validateKeyName(type, id);
                        let value = await readKey(type, id);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        return [id, value];
                    }));
                    return Object.fromEntries(entries);
                },
                set: async (data) => {
                    if (!isRecord(data)) throw new TypeError('key data must be an object');
                    const tasks = [];
                    for (const [type, values] of Object.entries(data)) {
                        if (!isRecord(values)) throw new TypeError(`key data for ${type} must be an object`);
                        for (const [id, value] of Object.entries(values)) {
                            validateKeyName(type, id);
                            tasks.push(value === null || value === undefined
                                ? removeKey(type, id)
                                : writeKey(type, id, value));
                        }
                    }
                    await Promise.all(tasks);
                }
            }
        },
        saveCreds: async () => {
            validateCreds(creds, 'in-memory credentials');
            await writeFileAtomic('creds.json', creds);
        }
    };
};
