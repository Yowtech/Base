import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    buildAiRichPayload, parseRichMarkdown, createAiRichCapture, createUsernameApi,
    hdProfilePicture, loadAuthDriver, createKvAuthState, detectStickerKind,
    buildLottieStickerMessage, createScheduler, broadcastPaced, createAutoRejectCall,
    sanitizeHtmlApp, buildHtmlAppMessage, buildNativeFlow, createWave3
} from '../lib/Utils/yowtech-wave3.js';

const unified = p => JSON.parse(Buffer.from(
    p.botForwardedMessage.message.richResponseMessage.unifiedResponse.data, 'base64').toString());
const types = p => unified(p).sections.flatMap(s =>
    (s.view_model.primitives || [s.view_model.primitive]).map(x => x.__typename));

test('aiRich composer: text/code/table/product/post/reels/sources/suggestions', () => {
    const p = buildAiRichPayload([
        { type: 'text', text: 'halo' }, { type: 'code', code: 'x=1' },
        { type: 'table', rows: [['a', 'b'], ['1', '2']] },
        { type: 'product', title: 'Seri X', price: 125000 },
        { type: 'post', title: 'Post', mediaUrl: 'https://example.com/a.jpg' },
        { type: 'reels', title: '@yowtech', thumbnailUrl: 'https://example.com/t.jpg', videoUrl: 'https://example.com/v.mp4' },
        { type: 'sources', items: [{ title: 'S', url: 'https://example.com' }] },
        { type: 'suggestions', items: ['lagi'] }]);
    assert.deepEqual(types(p), ['GenAIMarkdownTextUXPrimitive', 'GenAICodeUXPrimitive',
        'GenATableUXPrimitive', 'GenAIProductItemCardPrimitive', 'GenAIPostPrimitive',
        'GenAIReelPrimitive', 'GenAIMarkdownTextUXPrimitive', 'GenAIFollowUpSuggestionPillPrimitive']);
    const subs = p.botForwardedMessage.message.richResponseMessage.submessages;
    const reelSub = subs.find(s => s.messageType === 9);
    assert.equal(reelSub.contentItemsMetadata.itemsMetadata[0].reelItem.videoUrl, 'https://example.com/v.mp4');
    assert.throws(() => buildAiRichPayload([{ type: 'post', title: 'x', mediaUrl: 'data:image/jpeg;base64,AA' }]));
});

test('rich markdown subset :::post / :::reels', () => {
    const blocks = parseRichMarkdown('hai\n:::post\ntitle: P\nuser: @a\nthumb: https://e.com/a.jpg\n:::\n:::reels\ntitle: @b\nthumb: https://e.com/t.jpg\nurl: https://e.com/v.mp4\n:::');
    assert.deepEqual(blocks.map(b => b.type), ['text', 'post', 'reels']);
    assert.equal(blocks[2].videoUrl, 'https://e.com/v.mp4');
});

test('capture redacts secrets and bounds entries', () => {
    const cap = createAiRichCapture({ maxEntries: 2 });
    const msg = { key: { id: '1' }, message: { richResponseMessage: {
        messageType: 1, token: 'abc', url: 'https://e.com/x?token=zzz&a=1' } } };
    assert.equal(cap.record(msg), true);
    assert.equal(cap.record({ message: {} }), false);
    cap.record(msg); cap.record(msg);
    assert.equal(cap.status().entries, 2);
    assert.equal(cap.list()[0].rich.token, '[redacted]');
    assert.match(cap.list()[0].rich.url, /token=\[redacted\]/);
});

test('username fail-closed without verified queryIds', async () => {
    const api = createUsernameApi({});
    await assert.rejects(() => api.check('dev'), /fail-closed/);
    const ok = createUsernameApi({ executeWMexQuery: async (v, id) => ({ v, id }) },
        { queryIds: { check: '123' } });
    assert.equal((await ok.check('dev')).id, '123');
});

test('hd profile picture sends original bytes, rejects non-image', async () => {
    let sent; const sock = { query: async q => { sent = q; } };
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
    await hdProfilePicture(sock, undefined, jpeg);
    assert.equal(sent.content[0].content, jpeg);
    await assert.rejects(() => hdProfilePicture(sock, undefined, Buffer.from('nope')));
});

test('auth driver missing gives clear error; kv auth state round-trips', async () => {
    await assert.rejects(() => loadAuthDriver('redis'), /belum terpasang|Cannot find/);
    const map = new Map();
    const store = { get: async k => map.get(k) ?? null, set: async (k, v) => map.set(k, v),
        del: async k => map.delete(k) };
    const BufferJSON = { replacer: (k, v) => v, reviver: (k, v) => v };
    const { state, saveCreds } = await createKvAuthState(store,
        { initAuthCreds: () => ({ me: null }), BufferJSON });
    await saveCreds();
    await state.keys.set({ 'pre-key': { 1: { a: 1 }, 2: null } });
    assert.deepEqual(await state.keys.get('pre-key', ['1', '2']), { 1: { a: 1 }, 2: null });
});

test('sticker detect webp/lottie', () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    assert.equal(detectStickerKind(webp), 'webp');
    const lottie = Buffer.from(JSON.stringify({ v: '5.7', layers: [] }));
    assert.equal(detectStickerKind(lottie), 'lottie');
    assert.equal(buildLottieStickerMessage(lottie).isLottie, true);
});

test('scheduler persists and fires; broadcast pacing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'yowtech-sched-'));
    const sent = [];
    const s = createScheduler({ file: join(dir, 'jobs.json'), send: async j => sent.push(j.payload) });
    await s.schedule(Date.now() - 1, 'a');
    const s2 = createScheduler({ file: join(dir, 'jobs.json'), send: async j => sent.push(j.payload) });
    assert.equal(await s2.load(), 1);
    s2.start(); await new Promise(r => setTimeout(r, 30)); s2.stop();
    assert.deepEqual(sent, ['a']);
    const res = await broadcastPaced([1, 2], async t => t * 2, { delayMs: 0 });
    assert.deepEqual(res.map(r => r.result), [2, 4]);
});

test('auto-reject call opt-in', async () => {
    const ev = new EventEmitter(); const rejected = [];
    const sock = { ev, rejectCall: async id => rejected.push(id) };
    const arc = createAutoRejectCall(sock, { allow: ['owner@s.whatsapp.net'] });
    ev.emit('call', [{ id: '1', from: 'x@s.whatsapp.net', status: 'offer' }]);
    arc.enable(true);
    ev.emit('call', [{ id: '2', from: 'x@s.whatsapp.net', status: 'offer' },
        { id: '3', from: 'owner@s.whatsapp.net', status: 'offer' }]);
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(rejected, ['2']);
    arc.enable(false);
});

test('html app sanitizes script/handlers/js urls, keeps fallback', () => {
    const out = buildHtmlAppMessage('<div onclick="x()">hi<script>alert(1)</script><a href="javascript:evil()">l</a></div>');
    assert.doesNotMatch(out.htmlApp, /script|onclick|javascript:/i);
    assert.match(out.text, /hi/);
    assert.equal(sanitizeHtmlApp('<p>ok</p>'), '<p>ok</p>');
});

test('native flow buttons/list/carousel, no otp/payment', () => {
    const m = buildNativeFlow({ text: 'pilih', buttons: [
        { type: 'reply', text: 'Ya', id: 'y' }, { type: 'url', text: 'Web', url: 'https://e.com' },
        { type: 'copy', text: 'Salin', code: '123' }, { type: 'call', text: 'Tel', phone: '+62' }],
        list: { title: 'Menu', sections: [{ rows: [{ title: 'A', id: 'a' }] }] },
        cards: [{ text: 'card', buttons: [{ type: 'reply', text: 'B', id: 'b' }] }] });
    const names = m.interactiveMessage.nativeFlowMessage.buttons.map(b => b.name);
    assert.deepEqual(names, ['quick_reply', 'cta_url', 'cta_copy', 'cta_call', 'single_select']);
    assert.equal(m.interactiveMessage.carouselMessage.cards.length, 1);
    assert.throws(() => buildNativeFlow({ text: 'x', buttons: [{ type: 'otp', text: 'x' }] }), /tidak didukung/);
});

test('wave3 facade gated default OFF', async () => {
    const sock = { ev: new EventEmitter(), relayMessage: async () => {}, sendMessage: async () => {} };
    const w = createWave3(sock, {});
    assert.throws(() => w.aiRich.build([{ type: 'text', text: 'x' }]), /belum aktif/);
    w.enable('aiRich');
    assert.ok(w.aiRich.build([{ type: 'text', text: 'x' }]));
    assert.match(await w.aiRich.sendMarkdown('1@s.whatsapp.net', 'hai'), /^3EB0/);
    w.dispose();
});
