import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { answerBeforeClose, createInFlightRegistry, createPendingRetry, withTimeout } from '../lib/Utils/inflight.js';
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../lib/Utils/auth-utils.js';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js';
import { SenderKeyRecord } from '../lib/Signal/Group/sender-key-record.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---- #3558/#3576(a): answerBeforeClose --------------------------------

test('answerBeforeClose resolves sent when the answer gets out', async () => {
    let calls = 0;
    const outcome = await answerBeforeClose(async () => { calls++; }, { isOpen: () => true, timeoutMs: 50 });
    assert.equal(outcome, 'sent');
    assert.equal(calls, 1);
});

test('answerBeforeClose does not attempt the send on a closed transport', async () => {
    let calls = 0;
    const outcome = await answerBeforeClose(async () => { calls++; }, { isOpen: () => false, timeoutMs: 50 });
    assert.equal(outcome, 'closed');
    assert.equal(calls, 0);
});

test('answerBeforeClose unblocks on the close signal while the send hangs', async () => {
    const ws = new EventEmitter();
    const started = Date.now();
    const pending = answerBeforeClose(() => new Promise(() => {}), {
        isOpen: () => true,
        closeSignal: ws,
        timeoutMs: 5000
    });
    setTimeout(() => ws.emit('close'), 10);
    assert.equal(await pending, 'closed');
    assert.ok(Date.now() - started < 1000, 'must not wait for the hanging send');
    assert.equal(ws.listenerCount('close'), 0, 'close listener cleaned up');
});

test('answerBeforeClose times out and never rejects on send failure', async () => {
    assert.equal(
        await answerBeforeClose(() => new Promise(() => {}), { isOpen: () => true, timeoutMs: 20 }),
        'timeout'
    );
    assert.equal(
        await answerBeforeClose(async () => { throw new Error('boom'); }, { isOpen: () => true, timeoutMs: 50 }),
        'failed'
    );
});

// ---- #3591: in-flight registry drain -----------------------------------

test('in-flight drain waits for tracked work to settle', async () => {
    const registry = createInFlightRegistry({ logger });
    let finished = false;
    registry.track(async () => { await delay(30); finished = true; }, 'message');
    const result = await registry.drain(1000);
    assert.equal(finished, true);
    assert.deepEqual(result, { drained: true, pending: 0 });
});

test('in-flight drain respects the deadline and reports pending work', async () => {
    const registry = createInFlightRegistry({ logger });
    registry.track(() => new Promise(() => {}), 'wedged message');
    const started = Date.now();
    const result = await registry.drain(30);
    assert.deepEqual(result, { drained: false, pending: 1 });
    assert.ok(Date.now() - started < 1000);
});

test('in-flight drain includes work registered while draining', async () => {
    const registry = createInFlightRegistry({ logger });
    const order = [];
    registry.track(async () => {
        await delay(10);
        order.push('first');
        registry.track(async () => { await delay(10); order.push('second'); }, 'late');
    }, 'first');
    const result = await registry.drain(1000);
    assert.deepEqual(order, ['first', 'second']);
    assert.equal(result.drained, true);
});

// ---- #3474: slow read must not overwrite a transaction mutation --------

test('transaction get does not overwrite a mutation made during a slow read', async () => {
    let releaseRead;
    const committed = [];
    const state = {
        get: () => new Promise(resolve => { releaseRead = () => resolve({ k1: 'stale' }); }),
        set: async data => { committed.push(data); }
    };
    const keys = addTransactionCapability(state, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });
    await keys.transaction(async () => {
        const reading = keys.get('session', ['k1']);
        await delay(5); // read is in flight
        await keys.set({ session: { k1: 'mutated' } });
        releaseRead();
        const result = await reading;
        assert.equal(result.k1, 'mutated', 'stale read overwrote the mutation');
    }, 'chat-1');
    assert.deepEqual(committed, [{ session: { k1: 'mutated' } }]);
});

// ---- #3542: shared-cache wrappers, clear in mutex, store before cache --

const fakeCache = () => {
    const map = new Map();
    return {
        map,
        async get(k) { return map.get(k); },
        async set(k, v) { map.set(k, v); },
        async flushAll() { map.clear(); }
    };
};

test('cacheable store does not cache values the store failed to write', async () => {
    const cache = fakeCache();
    const store = {
        async get() { return {}; },
        async set() { throw new Error('disk full'); }
    };
    const wrapped = makeCacheableSignalKeyStore(store, logger, cache);
    await assert.rejects(wrapped.set({ session: { a: 'v' } }), /disk full/);
    assert.equal(cache.map.size, 0, 'uncommitted value left in cache');
});

test('clear() waits for an in-flight set through a second wrapper sharing the cache', async () => {
    const cache = fakeCache();
    let releaseStore;
    const backing = new Map();
    const store = {
        async get(type, ids) {
            const out = {};
            for (const id of ids) if (backing.has(id)) out[id] = backing.get(id);
            return out;
        },
        set: data => new Promise(resolve => {
            releaseStore = () => {
                for (const id in data.session) backing.set(id, data.session[id]);
                resolve();
            };
        }),
        async clear() { backing.clear(); }
    };
    const wrapperA = makeCacheableSignalKeyStore(store, logger, cache);
    const wrapperB = makeCacheableSignalKeyStore(store, logger, cache);
    const setting = wrapperA.set({ session: { a: 'v' } });
    await delay(5); // set is in flight, holding the shared mutex
    const clearing = wrapperB.clear();
    await delay(5);
    releaseStore();
    await Promise.all([setting, clearing]);
    assert.equal(cache.map.size, 0, 'clear raced the set and the value resurfaced in cache');
    assert.deepEqual(await wrapperB.get('session', ['a']), {});
});

// ---- #3578: onCommit/onRollback + LID deferral --------------------------

const fakeState = (initial = {}) => {
    const data = structuredClone(initial);
    return {
        data,
        async get(type, ids) {
            const out = {};
            for (const id of ids) {
                if (data[type] && id in data[type]) out[id] = data[type][id];
            }
            return out;
        },
        async set(mutations) {
            for (const type in mutations) {
                data[type] = data[type] || {};
                for (const id in mutations[type]) {
                    if (mutations[type][id] === null) delete data[type][id];
                    else data[type][id] = mutations[type][id];
                }
            }
        }
    };
};
const txKeys = state => addTransactionCapability(state, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });

test('onTransactionCommit runs after commit, onTransactionRollback on rollback', async () => {
    const keys = txKeys(fakeState());
    const events = [];
    await keys.transaction(async () => {
        keys.onTransactionCommit(() => events.push('commit'));
        keys.onTransactionRollback(() => events.push('rollback'));
        events.push('work');
    }, 'k');
    assert.deepEqual(events, ['work', 'commit']);

    events.length = 0;
    await assert.rejects(keys.transaction(async () => {
        keys.onTransactionCommit(() => events.push('commit'));
        keys.onTransactionRollback(() => events.push('rollback'));
        throw new Error('nope');
    }, 'k'), /nope/);
    assert.deepEqual(events, ['rollback']);

    // Outside a transaction the commit hook runs immediately.
    let immediate = false;
    assert.equal(keys.onTransactionCommit(() => { immediate = true; }), false);
    assert.equal(immediate, true);
});

test('LID mapping cache publication is deferred until transaction commit', async () => {
    const state = fakeState();
    const keys = txKeys(state);
    const lidStore = new LIDMappingStore(keys, logger, async () => null);
    await keys.transaction(async () => {
        await lidStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }]);
        assert.equal(lidStore.mappingCache.get('pn:111'), undefined, 'leaked to shared cache before commit');
    }, 'chat');
    assert.equal(lidStore.mappingCache.get('pn:111'), '900');
    assert.equal(state.data['lid-mapping']['111'], '900');
});

test('LID mapping cache stays clean when the transaction rolls back', async () => {
    const state = fakeState();
    const keys = txKeys(state);
    const lidStore = new LIDMappingStore(keys, logger, async () => null);
    await assert.rejects(keys.transaction(async () => {
        await lidStore.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }]);
        throw new Error('rollback');
    }, 'chat'), /rollback/);
    assert.equal(lidStore.mappingCache.get('pn:111'), undefined);
    assert.equal(state.data['lid-mapping'], undefined);
});

test('LID lookup inside a transaction does not leak uncommitted values to the shared cache', async () => {
    const state = fakeState({ 'lid-mapping': { '111': '900', '900_reverse': '111' } });
    const keys = txKeys(state);
    const lidStore = new LIDMappingStore(keys, logger, async () => null);
    await assert.rejects(keys.transaction(async () => {
        await keys.set({ 'lid-mapping': { '111': '901' } });
        const lid = await lidStore.getLIDForPN('111@s.whatsapp.net');
        assert.equal(lid, '901@lid', 'transaction-local read still resolves');
        assert.notEqual(lidStore.mappingCache.get('pn:111'), '901', 'uncommitted value leaked to shared cache');
        throw new Error('rollback');
    }, 'chat'), /rollback/);
    assert.notEqual(lidStore.mappingCache.get('pn:111'), '901');
});

// ---- #3364: sender-key recovery -----------------------------------------

test('SenderKeyRecord.deserialize rejects non-array records', () => {
    assert.throws(() => SenderKeyRecord.deserialize(Buffer.from('"garbage"')), /Invalid sender key record/);
    assert.throws(() => SenderKeyRecord.deserialize(Buffer.from('123')), /Invalid sender key record/);
    assert.throws(() => SenderKeyRecord.deserialize(Buffer.from('not json')));
});

const repoWithCorruptSenderKey = () => {
    const sets = [];
    const group = '120363000000000000@g.us';
    const senderKeyId = `${group}::111::0`;
    const keys = {
        async get(type, ids) {
            if (type === 'sender-key' && ids.includes(senderKeyId)) {
                return { [senderKeyId]: Buffer.from('{"corrupt":true}', 'utf-8') };
            }
            return {};
        },
        async set(data) { sets.push(data); },
        async transaction(fn) { return fn(); }
    };
    const auth = {
        creds: {
            registrationId: 42,
            signedIdentityKey: { private: Buffer.alloc(32, 1), public: Buffer.alloc(32, 2) }
        },
        keys
    };
    return { repo: makeLibSignalRepository(auth, logger, async () => null), sets, group, senderKeyId };
};

test('corrupt own sender key is reset and redistributable instead of wedging the group', async () => {
    const { repo, sets, group, senderKeyId } = repoWithCorruptSenderKey();
    const skdm = await repo.getSenderKeyDistributionMessage({ group, meId: '111@s.whatsapp.net' });
    assert.ok(skdm?.length, 'a fresh sender key distribution message is produced');
    const reset = sets.find(data => data['sender-key-memory'] && data['sender-key-memory'][group] === null);
    assert.ok(reset, 'sender-key-memory cleared so the new key is redistributed');
    const stored = sets.filter(data => data['sender-key']?.[senderKeyId]).at(-1);
    assert.ok(stored, 'replacement sender key persisted');
    assert.doesNotThrow(() => SenderKeyRecord.deserialize(stored['sender-key'][senderKeyId]));
});

test('corrupt peer sender key fails as no-session, not as a permanent deserialize crash', async () => {
    const { repo, sets, group } = repoWithCorruptSenderKey();
    await assert.rejects(
        repo.decryptGroupMessage({ group, authorJid: '111@s.whatsapp.net', msg: Buffer.alloc(64, 3) }),
        error => !/Invalid sender key record|JSON/.test(error.message)
    );
    assert.ok(
        sets.some(data => data['sender-key-memory']?.[group] === null),
        'reset persisted so the next load does not hit the corrupt record again'
    );
});

// ---- #3450: pending retry marker + timeout cap --------------------------

test('pending retry is delayed, bounded, and stops after maxAttempts', async () => {
    let calls = 0;
    const pending = createPendingRetry({
        run: async () => { calls++; throw new Error('still down'); },
        maxAttempts: 3,
        delaysMs: [5, 5, 5],
        logger,
        label: 'test'
    });
    assert.equal(pending.schedule(), true);
    assert.equal(pending.schedule(), false, 'already pending');
    await delay(80);
    assert.equal(calls, 3, 'exactly maxAttempts background retries');
    assert.equal(pending.pending, false);
});

test('pending retry resets after a successful run and clear() cancels it', async () => {
    let calls = 0;
    const pending = createPendingRetry({
        run: async () => { calls++; },
        maxAttempts: 3,
        delaysMs: [5],
        logger,
        label: 'test'
    });
    pending.schedule();
    await delay(30);
    assert.equal(calls, 1);
    assert.equal(pending.attempts, 0);
    pending.schedule();
    pending.clear();
    await delay(30);
    assert.equal(calls, 1, 'cleared marker does not run');
});

test('withTimeout caps a hanging operation', async () => {
    await assert.rejects(withTimeout(new Promise(() => {}), 20, new Error('cap')), /cap/);
    assert.equal(await withTimeout(Promise.resolve('ok'), 1000, new Error('cap')), 'ok');
});
