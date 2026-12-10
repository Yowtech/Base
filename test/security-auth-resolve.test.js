import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { useMultiFileAuthState } from '../lib/Utils/use-multi-file-auth-state.js';
import { useSingleFileAuthState } from '../lib/Utils/use-single-file-auth-state.js';
import { makeCacheManagerAuthState } from '../lib/Utils/use-cache-manager-auth-state.js';
import { useMongoAuthState } from '../lib/Utils/use-mongo-auth-state.js';
import { useSqliteAuthState } from '../lib/Utils/use-sqlite-auth-state.js';
import { resolveJid, resolveJids } from '../lib/Utils/resolve-jid.js';
import { resolveGroupEphemeralOptions } from '../lib/Utils/group-ephemeral.js';
import { parseMexGroupEvent } from '../lib/Utils/mex-group-events.js';

const mode = async path => (await stat(path)).mode & 0o777;

test('multi-file auth is private, atomic, collision-free, and migrates legacy keys', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'yowtech-multi-auth-'));
    try {
        await writeFile(join(folder, 'session-a__b.json'), JSON.stringify({ legacy: true }));
        const auth = await useMultiFileAuthState(folder);
        assert.deepEqual((await auth.state.keys.get('session', ['a/b']))['a/b'], { legacy: true });
        await auth.state.keys.set({ session: { 'a/b': { value: 1 }, 'a__b': { value: 2 }, '..\\escape': { value: 3 } } });
        await auth.saveCreds();
        assert.equal((await auth.state.keys.get('session', ['a/b']))['a/b'].value, 1);
        assert.equal((await auth.state.keys.get('session', ['a__b']))['a__b'].value, 2);
        assert.equal((await auth.state.keys.get('session', ['..\\escape']))['..\\escape'].value, 3);
        const files = await readdir(folder);
        assert.equal(files.includes('session-a__b.json'), false);
        assert.equal(files.some(file => file.endsWith('.tmp')), false);
        if (process.platform !== 'win32') {
            assert.equal(await mode(folder), 0o700);
            assert.equal(await mode(join(folder, 'creds.json')), 0o600);
        }
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});

test('multi-file and single-file auth refuse corrupt state without overwriting it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'yowtech-corrupt-auth-'));
    try {
        await writeFile(join(folder, 'creds.json'), '{broken');
        await assert.rejects(useMultiFileAuthState(folder), /corrupt auth file/);
        assert.equal(await readFile(join(folder, 'creds.json'), 'utf8'), '{broken');

        const file = join(folder, 'single.json');
        await writeFile(file, JSON.stringify({ creds: { nope: true } }));
        await assert.rejects(useSingleFileAuthState(file), /invalid auth credentials/);
        assert.match(await readFile(file, 'utf8'), /nope/);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});

test('single-file saveCreds and keys.set are awaitable, flush/close work, errors propagate', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'yowtech-single-auth-'));
    const file = join(folder, 'auth.json');
    try {
        const auth = await useSingleFileAuthState(file);
        await auth.state.keys.set({ session: { one: { value: Buffer.from([1, 2]) } } });
        let stored = JSON.parse(await readFile(file, 'utf8'));
        assert.equal(Object.keys(stored).some(key => key.startsWith('key:')), true);
        await auth.saveCreds();
        stored = JSON.parse(await readFile(file, 'utf8'));
        assert.ok(stored.creds.noiseKey);
        if (process.platform !== 'win32') assert.equal(await mode(file), 0o600);

        await rm(file);
        await mkdir(file);
        await assert.rejects(auth.saveCreds());
        await rm(file, { recursive: true, force: true });
        await auth.flush();
        await auth.close();
        await assert.rejects(auth.saveCreds(), /closed/);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
});

test('cache auth rejects finite TTL, validates creds, and clears only its namespace', async () => {
    const values = new Map();
    const cache = {
        store: { options: { ttl: 1000 } },
        async get(key) { return values.get(key); },
        async set(key, value) { values.set(key, value); },
        async del(key) { values.delete(key); },
        async keys() { return [...values.keys()]; }
    };
    await assert.rejects(makeCacheManagerAuthState(cache, 's1'), /finite TTL/);
    const first = await makeCacheManagerAuthState(cache, 's1', { ttl: 0 });
    const second = await makeCacheManagerAuthState(cache, 's2', { ttl: 0 });
    await first.saveCreds();
    await second.saveCreds();
    await first.state.keys.set({ session: { id: { value: 1 } } });
    await first.clearState();
    assert.equal([...values.keys()].some(key => key.includes(Buffer.from('s1').toString('base64url'))), false);
    assert.equal([...values.keys()].some(key => key.includes(Buffer.from('s2').toString('base64url'))), true);
    await assert.rejects(first.saveCreds(), /cleared/);
});

test('Mongo auth creates unique index and uses bulkWrite with write concern', async () => {
    const documents = [];
    const calls = [];
    const collection = {
        async createIndex(keys, options) { calls.push(['createIndex', keys, options]); },
        async findOne(filter) {
            return documents.find(doc => doc.sessionId === filter.sessionId && doc.key === filter.key) ?? null;
        },
        async updateOne(filter, update, options) {
            calls.push(['updateOne', options]);
            const existing = documents.find(doc => doc.sessionId === filter.sessionId && doc.key === filter.key);
            if (existing) existing.value = update.$set.value;
            else documents.push({ ...filter, value: update.$set.value });
        },
        async bulkWrite(operations, options) {
            calls.push(['bulkWrite', operations.length, options]);
            for (const operation of operations) {
                if (operation.updateOne) {
                    await this.updateOne(operation.updateOne.filter, operation.updateOne.update, { upsert: true });
                }
            }
        },
        async deleteOne(filter) {
            const index = documents.findIndex(doc => doc.sessionId === filter.sessionId && doc.key === filter.key);
            if (index >= 0) documents.splice(index, 1);
        },
        async deleteMany(filter) {
            for (let i = documents.length - 1; i >= 0; i--) {
                if (documents[i].sessionId === filter.sessionId) documents.splice(i, 1);
            }
        }
    };
    const auth = await useMongoAuthState(collection, 'mongo');
    await auth.state.keys.set({ session: { a: { value: 1 }, b: { value: 2 } } });
    await auth.saveCreds();
    assert.equal(calls[0][0], 'createIndex');
    assert.equal(calls[0][2].unique, true);
    assert.equal(calls.find(call => call[0] === 'bulkWrite')[2].writeConcern.w, 'majority');
    assert.equal((await auth.state.keys.get('session', ['a'])).a.value, 1);
});

test('SQLite auth validates options, sets busy timeout, and close is idempotent', async () => {
    await assert.rejects(useSqliteAuthState({}), /exactly one/);
    const pragmas = [];
    const creds = new Map();
    const keys = new Map();
    let closed = false;
    const statement = sql => ({
        get: (...args) => {
            if (sql.includes('FROM creds')) {
                const value = creds.get(args[0]);
                return value === undefined ? undefined : { value };
            }
            const value = keys.get(`${args[0]}\0${args[1]}`);
            return value === undefined ? undefined : { value };
        },
        run: (...args) => {
            if (sql.includes('INTO creds')) creds.set(args[0], args[1]);
            else if (sql.includes('DELETE FROM creds')) creds.delete(args[0]);
            else if (sql.includes('INTO signal_keys')) keys.set(`${args[0]}\0${args[1]}`, args[2]);
            else if (sql.includes('DELETE FROM signal_keys WHERE')) keys.delete(`${args[0]}\0${args[1]}`);
            else if (sql.includes('DELETE FROM signal_keys')) keys.clear();
        }
    });
    const database = {
        pragma: value => pragmas.push(value),
        exec: () => {},
        prepare: statement,
        transaction: fn => () => fn(),
        close: () => { closed = true; }
    };
    const auth = await useSqliteAuthState({ database, busyTimeoutMs: 1234 });
    await auth.saveCreds();
    await auth.state.keys.set({ session: { id: { value: 1 } } });
    assert.equal((await auth.state.keys.get('session', ['id'])).id.value, 1);
    assert.ok(pragmas.includes('busy_timeout = 1234'));
    assert.ok(pragmas.includes('synchronous = FULL'));
    await auth.close();
    await auth.close();
    assert.equal(closed, true);
    await assert.rejects(auth.saveCreds(), /closed/);
});

test('resolveJid explicit target is fail-closed and all mentions are considered', async () => {
    const message = {
        mentionedJid: ['bad', '222@s.whatsapp.net'],
        sender: '333@s.whatsapp.net'
    };
    assert.equal(await resolveJid({}, message, 'not-a-target'), null);
    assert.equal(await resolveJid({}, message, '0'), null);
    assert.equal(await resolveJid({}, message), '222@s.whatsapp.net');
});

test('resolveJids dedupes targets and shares group metadata lookup', async () => {
    let metadataCalls = 0;
    const conn = {
        signalRepository: { lidMapping: { getPNForLID: async () => null } },
        groupMetadata: async () => {
            metadataCalls++;
            return { participants: [{ id: '111@s.whatsapp.net', lid: '999@lid' }] };
        }
    };
    const result = await resolveJids(conn, { chat: '123@g.us' }, ['999@lid', '999@lid', '628123456789'], { concurrency: 2 });
    assert.deepEqual(result, ['111@s.whatsapp.net', '111@s.whatsapp.net', '628123456789@s.whatsapp.net']);
    assert.equal(metadataCalls, 1);
});

test('group ephemeral normalizes null options and rejects fractional or huge durations', () => {
    assert.deepEqual(resolveGroupEphemeralOptions({ enabled: true, isGroup: true, options: null, ephemeralDuration: 60 }), {
        ephemeralExpiration: 60
    });
    assert.deepEqual(resolveGroupEphemeralOptions({ enabled: true, isGroup: true, options: null, ephemeralDuration: 60.5 }), {});
    assert.deepEqual(resolveGroupEphemeralOptions({ enabled: true, isGroup: true, options: {}, ephemeralDuration: 999999999 }), {});
});

test('MEX validates group mismatch and exposes all role updates', () => {
    const data = {
        xwa2_notify_group_on_participants_roles_change: {
            group_jid: '123@g.us',
            updated_by: '111@s.whatsapp.net',
            role_updates: [
                { user: '222@s.whatsapp.net', new_role: 'COMMUNITY_OWNER' },
                { user: '333@s.whatsapp.net', new_role: 'ADMIN' }
            ],
            update_time: '1710000000'
        }
    };
    const parsed = parseMexGroupEvent('NotificationCommunityOwnerUpdate', data, '123@g.us');
    assert.equal(parsed.update.updates.length, 2);
    assert.equal(parseMexGroupEvent('NotificationCommunityOwnerUpdate', data, '456@g.us'), null);
});
