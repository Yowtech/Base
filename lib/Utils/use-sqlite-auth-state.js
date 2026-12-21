import { chmod, mkdir, stat } from 'fs/promises';
import { dirname } from 'path';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';

// Prefer the built-in node:sqlite (Node >= 22.5) so panels/Termux need no
// native peer dependency. Older Node falls back to better-sqlite3 if the
// user installed it; neither available is a clear, actionable error.
function wrapNodeSqlite(db) {
    return {
        pragma: (sql) => db.prepare(`PRAGMA ${sql}`).get(),
        exec: (sql) => db.exec(sql),
        prepare: (sql) => db.prepare(sql),
        transaction: (fn) => (...args) => {
            db.exec('BEGIN');
            try { const r = fn(...args); db.exec('COMMIT'); return r; }
            catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
        },
        close: () => db.close()
    };
}
async function openSqlite(dbPath) {
    try {
        const { DatabaseSync } = await import('node:sqlite');
        if (typeof DatabaseSync === 'function') return wrapNodeSqlite(new DatabaseSync(dbPath));
        throw new Error('node:sqlite DatabaseSync unavailable');
    } catch (nodeErr) {
        try {
            const mod = await import('better-sqlite3');
            const Database = mod.default ?? mod;
            return new Database(dbPath);
        } catch (peerErr) {
            const helpful = new Error(`useSqliteAuthState needs Node >= 22.5 (built-in node:sqlite, current ${process.version}) or the optional peer dependency: npm install better-sqlite3`);
            helpful.cause = peerErr ?? nodeErr;
            throw helpful;
        }
    }
}

const CREDS_ROW_KEY = '__creds__';
const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (type, id)
);
CREATE INDEX IF NOT EXISTS signal_keys_type_idx ON signal_keys(type);
`;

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

const parseStoredValue = (raw, source) => {
    if (typeof raw !== 'string') throw new TypeError(`SQLite auth value in ${source} must be a JSON string`);
    try {
        return JSON.parse(raw, BufferJSON.reviver);
    }
    catch (error) {
        throw new Error(`corrupt SQLite auth value in ${source}; refusing to replace it automatically`, { cause: error });
    }
};

const stringifyValue = (value, source) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    if (serialized === undefined) throw new TypeError(`cannot serialize SQLite auth value for ${source}`);
    return serialized;
};

export async function useSqliteAuthState(opts = {}) {
    if (!isRecord(opts)) throw new TypeError('SQLite auth options must be an object');
    const hasDatabase = opts.database !== undefined && opts.database !== null;
    const hasDbPath = opts.dbPath !== undefined && opts.dbPath !== null;
    if (hasDatabase === hasDbPath) {
        throw new TypeError('SQLite auth options must provide exactly one of database or dbPath');
    }
    if (hasDbPath && (typeof opts.dbPath !== 'string' || opts.dbPath.length === 0)) {
        throw new TypeError('SQLite dbPath must be a non-empty string');
    }
    const busyTimeoutMs = opts.busyTimeoutMs === undefined ? 5_000 : opts.busyTimeoutMs;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 300_000) {
        throw new RangeError('busyTimeoutMs must be an integer between 0 and 300000');
    }
    const synchronous = opts.synchronous === undefined ? 'FULL' : String(opts.synchronous).toUpperCase();
    if (!['FULL', 'NORMAL'].includes(synchronous)) {
        throw new RangeError('synchronous must be FULL or NORMAL');
    }

    const isMemory = hasDbPath && opts.dbPath === ':memory:';
    let createdFolder = false;
    if (hasDbPath && !isMemory) {
        const folder = dirname(opts.dbPath);
        if (folder && folder !== '.') {
            try {
                const info = await stat(folder);
                if (!info.isDirectory()) throw new Error(`found something that is not a directory at ${folder}`);
            }
            catch (error) {
                if (error?.code !== 'ENOENT') throw error;
                await mkdir(folder, { recursive: true, mode: 0o700 });
                createdFolder = true;
            }
            if (createdFolder && process.platform !== 'win32') await chmod(folder, 0o700);
        }
    }

    let db;
    if (hasDatabase) {
        db = opts.database;
        for (const method of ['pragma', 'exec', 'prepare', 'transaction', 'close']) {
            if (!db || typeof db[method] !== 'function') {
                throw new TypeError(`SQLite database must implement ${method}()`);
            }
        }
    }
    else {
        db = await openSqlite(opts.dbPath);
    }

    const secureDatabaseFiles = async () => {
        if (!hasDbPath || isMemory || process.platform === 'win32') return;
        for (const suffix of ['', '-wal', '-shm']) {
            try {
                await chmod(`${opts.dbPath}${suffix}`, 0o600);
            }
            catch (error) {
                if (error?.code !== 'ENOENT') throw error;
            }
        }
    };

    let closed = false;
    const assertOpen = () => {
        if (closed) throw new Error('SQLite auth state is closed');
    };

    try {
        db.pragma(`busy_timeout = ${busyTimeoutMs}`);
        if (!isMemory) db.pragma('journal_mode = WAL');
        db.pragma(`synchronous = ${synchronous}`);
        db.pragma('foreign_keys = ON');
        db.exec(CREATE_SCHEMA_SQL);
        await secureDatabaseFiles();
    }
    catch (error) {
        try { db.close(); } catch {}
        throw error;
    }

    const stmts = {
        credsSelect: db.prepare('SELECT value FROM creds WHERE key = ?'),
        credsUpsert: db.prepare('INSERT INTO creds (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
        credsDelete: db.prepare('DELETE FROM creds WHERE key = ?'),
        keySelect: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
        keyUpsert: db.prepare('INSERT INTO signal_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value'),
        keyDelete: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
        clearKeys: db.prepare('DELETE FROM signal_keys')
    };

    const loadCreds = () => {
        const row = stmts.credsSelect.get(CREDS_ROW_KEY);
        if (!row) return initAuthCreds();
        return validateCreds(parseStoredValue(row.value, 'SQLite creds row'), 'SQLite creds row');
    };

    let creds;
    try {
        creds = loadCreds();
    }
    catch (error) {
        try { db.close(); } catch {}
        throw error;
    }

    const flush = async () => {
        assertOpen();
        if (!isMemory) db.pragma('wal_checkpoint(PASSIVE)');
        await secureDatabaseFiles();
    };

    const close = async () => {
        if (closed) return;
        try {
            if (!isMemory) db.pragma('wal_checkpoint(TRUNCATE)');
        }
        finally {
            db.close();
            closed = true;
            await secureDatabaseFiles();
        }
    };

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    assertOpen();
                    if (!Array.isArray(ids)) throw new TypeError('key ids must be an array');
                    if (ids.length > 10_000) throw new RangeError('key ids must contain no more than 10000 entries');
                    const entries = ids.map((id) => {
                        validateKeyName(type, id);
                        const row = stmts.keySelect.get(type, id);
                        if (!row) return [id, null];
                        let value = parseStoredValue(row.value, `SQLite signal key ${type}/${id}`);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        return [id, value];
                    });
                    return Object.fromEntries(entries.filter(([, value]) => value !== null));
                },
                set: async (data) => {
                    assertOpen();
                    if (!isRecord(data)) throw new TypeError('key data must be an object');
                    const operations = [];
                    for (const [type, values] of Object.entries(data)) {
                        if (!isRecord(values)) throw new TypeError(`key data for ${type} must be an object`);
                        for (const [id, value] of Object.entries(values)) {
                            validateKeyName(type, id);
                            operations.push([type, id, value]);
                        }
                    }
                    const writeTx = db.transaction(() => {
                        for (const [type, id, value] of operations) {
                            if (value === null || value === undefined) {
                                stmts.keyDelete.run(type, id);
                            }
                            else {
                                stmts.keyUpsert.run(type, id, stringifyValue(value, `SQLite signal key ${type}/${id}`));
                            }
                        }
                    });
                    writeTx();
                    await secureDatabaseFiles();
                }
            }
        },
        saveCreds: async () => {
            assertOpen();
            validateCreds(creds, 'in-memory credentials');
            stmts.credsUpsert.run(CREDS_ROW_KEY, stringifyValue(creds, 'SQLite creds row'));
            await secureDatabaseFiles();
        },
        clearState: async () => {
            assertOpen();
            const clearTx = db.transaction(() => {
                stmts.credsDelete.run(CREDS_ROW_KEY);
                stmts.clearKeys.run();
            });
            clearTx();
            await flush();
        },
        flush,
        close
    };
}
