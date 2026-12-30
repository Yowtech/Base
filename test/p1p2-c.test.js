// Kelompok C P1/P2: #3458 anti sukses-palsu, #3483 phash dua tahap,
// richPost/richReels alias AiRich, audioSticker content-key,
// reconnectManager + version monotonik, resolveUsername USync.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { encryptRecipientsWithRetry, createPhashAckHandler, createOnceGuard } from '../lib/Utils/send-reliability.js';
import { prepareRichResponseMessage } from '../lib/Utils/rich-message-utils.js';
import { createWave3, createUsernameApi } from '../lib/Utils/yowtech-wave3.js';
import { createStickerAudio, isAudioStickerContent, assertAudioStickerContent } from '../lib/Utils/sticker-audio.js';
import { createReconnectBackoff, createReconnectManager } from '../lib/Utils/yowtech-whitelist2.js';
import {
    compareWaWebVersions, resolveMonotonicWaWebVersion,
    fetchLatestBaileysVersion, fetchLatestWaWebVersion
} from '../lib/Utils/generics.js';
import { WA_WEB_VERSION } from '../lib/Defaults/version.js';
import { DEFAULT_CONNECTION_CONFIG } from '../lib/Defaults/index.js';
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js';

const nodeFor = jid => ({ tag: 'to', attrs: { jid }, content: [{ tag: 'enc', attrs: {}, content: Buffer.from('x') }] });

// ---- 1. #3458 ready-set + retry enkripsi sekali ----

test('#3458: device sesi hilang di-refresh lalu retry enkripsi sekali dan berhasil', async () => {
    const attempts = new Map();
    const refreshed = [];
    const result = await encryptRecipientsWithRetry({
        entries: [{ jid: '1:0@s.whatsapp.net' }, { jid: '1:5@s.whatsapp.net' }],
        encryptOne: async ({ jid }) => {
            const n = (attempts.get(jid) || 0) + 1;
            attempts.set(jid, n);
            if (jid.endsWith(':5@s.whatsapp.net') && n === 1) throw new Error('No session');
            return nodeFor(jid);
        },
        refreshSessions: async jids => { refreshed.push(...jids); }
    });
    assert.deepEqual(refreshed, ['1:5@s.whatsapp.net']);
    assert.deepEqual(result.ready, ['1:0@s.whatsapp.net', '1:5@s.whatsapp.net']);
    assert.deepEqual(result.failed, []);
    assert.equal(attempts.get('1:0@s.whatsapp.net'), 1, 'device sehat tidak dienkripsi ulang');
    assert.equal(attempts.get('1:5@s.whatsapp.net'), 2);
});

test('#3458: required recipient tetap gagal -> throw jujur dengan partial ready-set', async () => {
    let refreshCalls = 0;
    await assert.rejects(
        encryptRecipientsWithRetry({
            entries: [{ jid: '1:0@s.whatsapp.net' }, { jid: '1:5@s.whatsapp.net' }],
            encryptOne: async ({ jid }) => {
                if (jid.includes(':5@')) throw new Error('No session');
                return nodeFor(jid);
            },
            refreshSessions: async () => { refreshCalls += 1; }
        }),
        err => {
            assert.equal(err.output.statusCode, 502);
            assert.deepEqual(err.data.failedJids, ['1:5@s.whatsapp.net']);
            assert.deepEqual(err.data.ready, ['1:0@s.whatsapp.net']);
            assert.equal(err.data.nodes.length, 1, 'partial nodes dipertahankan untuk caller grup');
            return true;
        }
    );
    assert.equal(refreshCalls, 1, 'refresh hanya sekali');
});

test('#3458: optional (self-copy) partial dilaporkan, bukan hilang diam-diam', async () => {
    const result = await encryptRecipientsWithRetry({
        entries: [{ jid: '9:0@s.whatsapp.net' }, { jid: '9:7@s.whatsapp.net' }],
        encryptOne: async ({ jid }) => {
            if (jid.includes(':7@')) throw new Error('session gone');
            return nodeFor(jid);
        },
        refreshSessions: async () => { throw new Error('iq gagal'); },
        optional: true
    });
    assert.deepEqual(result.ready, ['9:0@s.whatsapp.net']);
    assert.deepEqual(result.failed, [{ jid: '9:7@s.whatsapp.net', error: 'session gone' }]);
});

// ---- 2. #3483 phash dua tahap ----

test('#3483 tahap A: hash-only ack buang cache + emit sekali, tanpa resend (default OFF)', async () => {
    const evicted = [];
    const emitted = [];
    let relays = 0;
    const handler = createPhashAckHandler({
        evictDeviceCaches: async from => { evicted.push(from); },
        emit: (event, payload) => emitted.push([event, payload]),
        getMessage: async () => ({ conversation: 'halo' }),
        relayMessage: async () => { relays += 1; }
        // resendEnabled tidak diberikan: default OFF
    });
    const attrs = { from: '6281@s.whatsapp.net', id: 'MSG1', phash: '2:abc' };
    const first = await handler(attrs);
    assert.deepEqual(
        { handled: first.handled, evicted: first.evicted, resent: first.resent, reason: first.reason },
        { handled: true, evicted: true, resent: false, reason: 'resend-disabled' }
    );
    const second = await handler(attrs);
    assert.equal(second.evicted, false, 'ack duplikat tidak emit/evict ulang');
    assert.deepEqual(evicted, ['6281@s.whatsapp.net']);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0][0], 'yowtech.phash-mismatch');
    assert.equal(relays, 0);
    assert.equal(DEFAULT_CONNECTION_CONFIG.phashResend, false);
});

test('#3483 tahap B opt-in: kirim-ulang sekali, guard anti-loop, error ack tidak resend', async () => {
    const relays = [];
    const handler = createPhashAckHandler({
        evictDeviceCaches: async () => {},
        emit: () => {},
        getMessage: async key => (key.id === 'MSG2' ? { conversation: 'halo' } : undefined),
        relayMessage: async (jid, msg, opts) => { relays.push([jid, opts]); },
        resendEnabled: true
    });
    const attrs = { from: '6281@s.whatsapp.net', id: 'MSG2', phash: '2:xyz' };
    assert.equal((await handler(attrs)).resent, true);
    assert.deepEqual(relays, [['6281@s.whatsapp.net', { messageId: 'MSG2', useUserDevicesCache: false }]]);
    const again = await handler(attrs);
    assert.equal(again.resent, false);
    assert.equal(again.reason, 'already-resent', 'phash ack dari hasil resend tidak memicu resend lagi');
    assert.equal(relays.length, 1);

    const errorAck = await handler({ from: '6281@s.whatsapp.net', id: 'MSG3', phash: '2:xyz', error: '463' });
    assert.equal(errorAck.resent, false);
    assert.equal(errorAck.reason, 'error-ack');
    const missing = await handler({ from: '6281@s.whatsapp.net', id: 'MSG4', phash: '2:xyz' });
    assert.equal(missing.reason, 'message-not-found');
    assert.equal(relays.length, 1);
});

test('once-guard terbatas dan kedaluwarsa', () => {
    let t = 0;
    const guard = createOnceGuard({ maxEntries: 2, ttlMs: 1000, now: () => t });
    assert.equal(guard.tryAcquire('a'), true);
    assert.equal(guard.tryAcquire('a'), false);
    guard.tryAcquire('b');
    guard.tryAcquire('c');
    assert.equal(guard.size(), 2, 'map dibatasi maxEntries');
    t = 2000;
    assert.equal(guard.tryAcquire('c'), true, 'sesudah TTL boleh lagi');
});

// ---- 3. richPost/richReels + delegasi placeholder POSTS ----

const unifiedOf = payload => JSON.parse(Buffer.from(
    payload.botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
    typeof payload.botForwardedMessage.message.richResponseMessage.unifiedResponse.data === 'string'
        ? 'base64' : undefined
).toString());
const primitiveTypes = payload => unifiedOf(payload).sections
    .flatMap(s => (s.view_model.primitives || [s.view_model.primitive]).map(x => x.__typename));

test('richPost/richReels alias di bawah gate AiRich yang sama (default OFF)', async () => {
    const sent = [];
    const sock = { ev: new EventEmitter(), relayMessage: async (jid, payload) => sent.push(payload), sendMessage: async () => {} };
    const off = createWave3(sock, {});
    assert.throws(() => off.aiRich.richPost('1@s.whatsapp.net', { title: 'P', mediaUrl: 'https://e.com/a.jpg' }), /belum aktif/);
    assert.throws(() => off.aiRich.richReels('1@s.whatsapp.net', { title: 'R', thumbnailUrl: 'https://e.com/t.jpg', videoUrl: 'https://e.com/v.mp4' }), /belum aktif/);

    const on = createWave3(sock, { aiRich: true });
    await on.aiRich.richPost('1@s.whatsapp.net', [
        { title: 'P1', mediaUrl: 'https://e.com/a.jpg', author: 'yow', likes: 3 },
        { title: 'P2', mediaUrl: 'https://e.com/b.jpg' }
    ], { text: 'hasil:' });
    assert.deepEqual(primitiveTypes(sent[0]), ['GenAIMarkdownTextUXPrimitive', 'GenAIPostPrimitive', 'GenAIPostPrimitive']);
    await on.aiRich.richReels('1@s.whatsapp.net',
        { title: '@yow', thumbnailUrl: 'https://e.com/t.jpg', videoUrl: 'https://e.com/v.mp4' });
    assert.deepEqual(primitiveTypes(sent[1]), ['GenAIReelPrimitive']);
    assert.throws(() => on.aiRich.buildPost([]), /1-20/);
    on.dispose();
    off.dispose();
});

test('jalur rich lama posts -> GenAIPostPrimitive, bukan placeholder teks POSTS', () => {
    const msg = prepareRichResponseMessage({
        posts: [{ title: 'Halo', mediaUrl: 'https://cdn.example.com/a.jpg', author: 'yow', likes: 5 }]
    });
    const rich = msg.botForwardedMessage.message.richResponseMessage;
    assert.equal(rich.submessages[0].messageText, 'Halo');
    const unified = JSON.parse(Buffer.from(rich.unifiedResponse.data).toString());
    const prim = unified.sections[0].view_model.primitives[0];
    assert.equal(prim.__typename, 'GenAIPostPrimitive');
    assert.equal(prim.media_url, 'https://cdn.example.com/a.jpg');
    assert.equal(prim.is_verified, undefined, 'verified tidak pernah di-hardcode');
    assert.ok(!JSON.stringify(unified).includes('"POSTS"'));

    const viaEntries = prepareRichResponseMessage({
        richResponse: [{ posts: [{ title: 'Dua', thumb: 'https://cdn.example.com/b.jpg' }] }]
    });
    const unified2 = JSON.parse(Buffer.from(
        viaEntries.botForwardedMessage.message.richResponseMessage.unifiedResponse.data).toString());
    assert.equal(unified2.sections[0].view_model.primitives[0].__typename, 'GenAIPostPrimitive');

    assert.throws(
        () => prepareRichResponseMessage({ posts: [{ title: 'Tanpa media' }] }),
        /post\.mediaUrl/
    );
});

// ---- 4. audioSticker content-key + retry anak-saja ----

const fakeStickerSock = (relayImpl) => {
    const relays = [];
    return {
        relays,
        sock: {
            user: { id: '628999:3@s.whatsapp.net' },
            async waUploadToServer(filePath, options) {
                await readFile(filePath);
                return { mediaUrl: `https://media.example/${options.mediaType}`, directPath: `/v/${options.mediaType}` };
            },
            async relayMessage(jid, message, options) {
                relays.push({ jid, message, options });
                if (relayImpl) await relayImpl(relays.length, message, options);
            }
        }
    };
};
const stickerBytes = Buffer.from('RIFF....WEBPVP8 fake-sticker');
const audioBytes = Buffer.from('OggS fake-opus');

test('audioSticker content-key: deteksi + validasi buffer jujur', () => {
    assert.equal(isAudioStickerContent({ sticker: stickerBytes, audio: audioBytes }), true);
    assert.equal(isAudioStickerContent({ sticker: stickerBytes }), false);
    assert.equal(isAudioStickerContent({ audio: audioBytes }), false);
    assert.deepEqual(assertAudioStickerContent({ sticker: stickerBytes, audio: audioBytes, seconds: 2 }), { seconds: 2 });
    assert.throws(
        () => assertAudioStickerContent({ sticker: { url: 'https://e.com/s.webp' }, audio: audioBytes }),
        /Buffer\/Uint8Array/
    );
    assert.throws(
        () => assertAudioStickerContent({ sticker: stickerBytes, audio: audioBytes, caption: 'x' }),
        /tidak dapat digabung/
    );
    const sendSource = readFileSync(new URL('../lib/Socket/messages-send.js', import.meta.url), 'utf8');
    assert.match(sendSource, /isAudioStickerContent\(content\)/, 'sendMessage merutekan content-key ke stickerAudio');
});

test('stickerAudio: relay anak gagal -> retry anak-saja sekali, parent tidak diulang', async () => {
    let childAttempts = 0;
    const { sock, relays } = fakeStickerSock(async (n, message) => {
        if (message.associatedChildMessage) {
            childAttempts += 1;
            if (childAttempts === 1) throw new Error('relay anak putus');
        }
    });
    const system = createStickerAudio(sock);
    system.enable(true);
    const result = await system.send('6281@s.whatsapp.net', stickerBytes, audioBytes, { seconds: 2 });
    assert.equal(result.audioAttempts, 2);
    assert.equal(relays.filter(r => r.message.stickerMessage).length, 1, 'parent hanya sekali');
    assert.equal(childAttempts, 2);
    const childRelays = relays.filter(r => r.message.associatedChildMessage);
    assert.equal(childRelays[0].options.messageId, childRelays[1].options.messageId, 'retry anak memakai id sama');
});

test('stickerAudio: anak tetap gagal -> error jujur membawa key parent+anak', async () => {
    const { sock, relays } = fakeStickerSock(async (n, message) => {
        if (message.associatedChildMessage) throw new Error('server menolak anak');
    });
    const system = createStickerAudio(sock);
    system.enable(true);
    await assert.rejects(
        system.send('6281@s.whatsapp.net', stickerBytes, audioBytes, { seconds: 2 }),
        err => {
            assert.match(err.message, /stiker terkirim tetapi audio anak gagal/);
            assert.ok(err.parentMessageKey?.id);
            assert.ok(err.childMessageKey?.id);
            assert.equal(err.audioAttempts, 2);
            return true;
        }
    );
    assert.equal(relays.filter(r => r.message.stickerMessage).length, 1);
});

// ---- 5. reconnectManager + version monotonik ----

const fakeTimers = () => {
    const timers = [];
    return {
        timers,
        setTimeoutFn: (cb, ms) => { const t = { cb, ms, cleared: false }; timers.push(t); return t; },
        clearTimeoutFn: t => { if (t) t.cleared = true; },
        fireNext: async () => {
            const t = timers.find(x => !x.cleared && !x.fired);
            assert.ok(t, 'ada timer pending');
            t.fired = true;
            t.cb();
            await new Promise(r => setImmediate(r));
            return t;
        }
    };
};
const closeUpdate = code => ({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });

test('reconnectManager: backoff+jitter ter-wire connection.update, fatal tidak schedule', async () => {
    const ev = new EventEmitter();
    const ft = fakeTimers();
    const reconnects = [];
    const manager = createReconnectManager({
        sock: { ev },
        reconnect: info => reconnects.push(info.attempt),
        baseMs: 1000, jitterRatio: 0, maxAttempts: 3,
        setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn
    });
    ev.emit('connection.update', closeUpdate(401));
    assert.equal(manager.stats().pending, false, '401 loggedOut tidak reconnect');
    assert.equal(manager.stats().lastDecision.action, 'fatal');

    ev.emit('connection.update', closeUpdate(428));
    assert.equal(manager.stats().pending, true);
    assert.equal(ft.timers.at(-1).ms, 1000);
    ev.emit('connection.update', closeUpdate(428));
    assert.equal(manager.stats().lastDecision.action, 'already-scheduled', 'close duplikat diabaikan');
    await ft.fireNext();
    assert.deepEqual(reconnects, [1]);

    ev.emit('connection.update', closeUpdate(428));
    assert.equal(ft.timers.at(-1).ms, 2000, 'backoff naik');
    await ft.fireNext();
    ev.emit('connection.update', closeUpdate(428));
    await ft.fireNext();
    ev.emit('connection.update', closeUpdate(428));
    assert.equal(manager.stats().lastDecision.action, 'exhausted', 'maxAttempts membatasi streak');
    assert.equal(manager.stats().pending, false);
    manager.stop();
});

test('reconnectManager: circuit-breaker 408, stop() dicek, reset sesudah stabil', async () => {
    const ev = new EventEmitter();
    const ft = fakeTimers();
    let t = 0;
    const manager = createReconnectManager({
        sock: { ev },
        reconnect: () => {},
        baseMs: 100, jitterRatio: 0, maxAttempts: 10,
        circuitBreakerThreshold: 2, circuitBreakerCooldownMs: 60000,
        stableMs: 5000, now: () => t,
        setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn
    });
    ev.emit('connection.update', closeUpdate(408));
    assert.equal(ft.timers.at(-1).ms, 100);
    await ft.fireNext();
    ev.emit('connection.update', closeUpdate(408));
    assert.equal(ft.timers.at(-1).ms, 60000, '408 beruntun membuka circuit breaker (cooldown)');
    assert.equal(manager.stats().breakerOpen, true);
    await ft.fireNext();

    // Koneksi stabil melewati stableMs mereset streak + breaker.
    ev.emit('connection.update', { connection: 'open' });
    t += 6000;
    ev.emit('connection.update', closeUpdate(408));
    assert.equal(manager.stats().attempts, 1);
    assert.equal(manager.stats().consecutive408, 1);
    assert.equal(ft.timers.at(-1).ms, 100, 'backoff ikut reset');

    manager.stop();
    assert.equal(ft.timers.at(-1).cleared, true, 'stop membersihkan timer pending');
    ev.emit('connection.update', closeUpdate(428));
    assert.equal(manager.stats().pending, false, 'sesudah stop tidak ada schedule');
    assert.equal(manager.handleConnectionUpdate(closeUpdate(428)).action, 'stopped');
});

test('reconnectBackoff stop() dicek nextDelay', () => {
    const b = createReconnectBackoff({ baseMs: 100, jitterRatio: 0 });
    assert.equal(b.nextDelay(), 100);
    b.stop();
    assert.equal(b.nextDelay(), null);
    assert.throws(() => createReconnectManager({}), /options\.reconnect/);
});

test('version resolver monotonik: tidak pernah menurunkan versi WA Web', async () => {
    assert.equal(compareWaWebVersions([2, 3000, 5], [2, 3000, 6]), -1);
    assert.equal(compareWaWebVersions([2, 3000, 6], [2, 3000, 6]), 0);
    assert.equal(compareWaWebVersions('x', [2, 3000, 6]), null);
    assert.deepEqual(resolveMonotonicWaWebVersion([2, 3000, 1]),
        { version: WA_WEB_VERSION, isLatest: false, clamped: true });
    assert.deepEqual(resolveMonotonicWaWebVersion([2, 3000, WA_WEB_VERSION[2] + 1]),
        { version: [2, 3000, WA_WEB_VERSION[2] + 1], isLatest: true, clamped: false });

    const newer = async () => ({ ok: true, text: async () => '"client_revision": 9999999999' });
    const a = await fetchLatestBaileysVersion({ fetchFn: newer });
    assert.deepEqual(a.version, [2, 3000, 9999999999]);
    assert.equal(a.isLatest, true);

    const stale = async () => ({ ok: true, text: async () => '"client_revision": 100' });
    const b = await fetchLatestWaWebVersion({ fetchFn: stale });
    assert.deepEqual(b.version, WA_WEB_VERSION, 'CDN basi tidak menurunkan versi');
    assert.equal(b.clamped, true);

    const c = await fetchLatestBaileysVersion({ signal: AbortSignal.abort() });
    assert.deepEqual(c.version, WA_WEB_VERSION);
    assert.equal(c.isLatest, false);

    const generics = readFileSync(new URL('../lib/Utils/generics.js', import.meta.url), 'utf8');
    assert.ok(!generics.includes('raw.githubusercontent.com/Yowtech/Base'),
        'fetchLatestBaileysVersion tidak lagi menunjuk raw repo privat');
});

// ---- 6. resolveUsername USync opt-in, MEX fail-closed ----

test('resolveUsername jalur USync opt-in; MEX tetap fail-closed 501', async () => {
    const queries = [];
    const sock = {
        executeUSyncQuery: async query => {
            queries.push(query);
            return { list: [{ id: '6281@s.whatsapp.net', contact: true, username: 'dev', lid: '999@lid' }] };
        }
    };
    await assert.rejects(createUsernameApi(sock).resolveUsername('dev'), err => err.statusCode === 403);

    const api = createUsernameApi(sock, { usync: true });
    assert.deepEqual(await api.resolveUsername('@dev', { pin: '1234' }),
        { username: 'dev', jid: '6281@s.whatsapp.net', lid: '999@lid', exists: true });
    const query = queries[0];
    assert.deepEqual(query.protocols.map(p => p.name), ['contact', 'username', 'lid']);
    assert.equal(query.users[0].username, 'dev');
    assert.equal(query.users[0].usernameKey, '1234');
    assert.deepEqual(query.protocols[0].getUserElement(query.users[0]),
        { tag: 'contact', attrs: { username: 'dev', pin: '1234' } });

    const notFound = createUsernameApi(
        { executeUSyncQuery: async () => ({ list: [{ id: 'x@s.whatsapp.net', contact: false }] }) },
        { usync: true }
    );
    assert.equal(await notFound.resolveUsername('tidakada'), null);
    await assert.rejects(api.resolveUsername('nama tidak valid'), /username/);

    // MEX mutation/find tetap fail-closed tanpa query_id terverifikasi.
    await assert.rejects(api.check('dev'), err => err.statusCode === 501 && /fail-closed/.test(err.message));
    await assert.rejects(api.findByUsername('dev'), err => err.statusCode === 501);
    await assert.rejects(api.set('dev'), err => err.statusCode === 501);
});

test('compat wiring: richPost/resolveUsername/reconnectManager opt-in default OFF', async () => {
    const sent = [];
    const sock = {
        ev: new EventEmitter(),
        sendMessage: async () => ({}),
        relayMessage: async (jid, payload) => sent.push(payload),
        executeUSyncQuery: async () => ({ list: [{ id: '6281@s.whatsapp.net', contact: true, username: 'dev' }] })
    };
    installYowtechCompatibility(sock, {});
    assert.throws(() => sock.yowtech.richPost('1@s.whatsapp.net', { title: 'P', mediaUrl: 'https://e.com/a.jpg' }), /belum aktif/);
    await assert.rejects(sock.yowtech.resolveUsername('dev'), /belum aktif/);
    assert.throws(() => sock.yowtech.reconnectManager(true), /options\.reconnect/);
    sock.yowtech.dispose();

    const ft = fakeTimers();
    const reconnects = [];
    installYowtechCompatibility(sock, {
        aiRich: true,
        username: true,
        reconnectManager: {
            reconnect: () => reconnects.push(1),
            baseMs: 100, jitterRatio: 0,
            setTimeoutFn: ft.setTimeoutFn, clearTimeoutFn: ft.clearTimeoutFn
        }
    });
    await sock.yowtech.richPost('1@s.whatsapp.net', { title: 'P', mediaUrl: 'https://e.com/a.jpg' });
    assert.deepEqual(primitiveTypes(sent[0]), ['GenAIPostPrimitive']);
    assert.equal((await sock.yowtech.resolveUsername('dev')).jid, '6281@s.whatsapp.net');
    sock.ev.emit('connection.update', closeUpdate(428));
    await ft.fireNext();
    assert.deepEqual(reconnects, [1]);
    sock.yowtech.dispose();
    assert.equal(sock.yowtech?.richPost, undefined, 'dispose membersihkan fitur baru');
});
