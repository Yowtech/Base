import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WA_WEB_VERSION, version } from '../lib/Defaults/version.js';
import { DEFAULT_CONNECTION_CONFIG } from '../lib/Defaults/index.js';
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '../lib/Utils/generics.js';
import { makeKeyedMutex } from '../lib/Utils/make-mutex.js';

test('WA Web version has a single source of truth', () => {
    assert.deepEqual(WA_WEB_VERSION, [2, 3000, 1051815529]);
    assert.deepEqual(version, WA_WEB_VERSION);
    assert.deepEqual(DEFAULT_CONNECTION_CONFIG.version, WA_WEB_VERSION);
    const generics = readFileSync(new URL('../lib/Utils/generics.js', import.meta.url), 'utf8');
    assert.ok(!generics.includes('1041589577'), 'stale fallback revision must not return');
    assert.match(generics, /from '..\/Defaults\/version\.js'/);
});

test('fetchLatest fallbacks return the Defaults version, never a stale one', async () => {
    const failing = { signal: AbortSignal.abort() };
    const a = await fetchLatestBaileysVersion(failing);
    assert.equal(a.isLatest, false);
    assert.deepEqual(a.version, WA_WEB_VERSION);
    const b = await fetchLatestWaWebVersion({ ...failing, headers: {} }).catch(e => ({ version: null, error: e }));
    if (b.version) assert.deepEqual(b.version, WA_WEB_VERSION);
});

test('KeyedMutex.exclusive drains queued work and holds new work', async () => {
    const km = makeKeyedMutex();
    const order = [];
    const slow = km.mutex('a', async () => { await new Promise(r => setTimeout(r, 30)); order.push('a'); });
    const excl = km.exclusive(async () => { order.push('exclusive'); });
    const after = km.mutex('b', async () => { order.push('b'); });
    await Promise.all([slow, excl, after]);
    assert.deepEqual(order, ['a', 'exclusive', 'b']);
});
