// Yowtech wave-3 systems (opt-in, default OFF). Original implementations
// from verified proto/fields in this repo; no fork code, no new required
// dependencies. Nothing here changes standard sendMessage behavior.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validateRichUrl } from './rich-message-utils.js';

const fail = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });
const str = (v, name, max = 2000) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) throw fail(`${name} wajib string 1-${max} karakter`);
    return v;
};
const httpsUrl = (v, name) => { validateRichUrl(v, name); return v; };
const clampInt = (v, fb, min, max) => Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fb;

// ---------- 1. AiRich composer ----------
const section = (layout, primitives) => ({
    __typename: 'GenAIUnifiedResponseSection',
    view_model: { __typename: `GenAI${layout}LayoutViewModel`,
        ...(Array.isArray(primitives) ? { primitives } : { primitive: primitives }) }
});
export function buildAiRichPayload(blocks, { provider = 'Yowtech' } = {}) {
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 50) throw fail('blocks wajib array 1-50');
    const sections = [], submessages = [];
    for (const b of blocks) {
        if (!b || typeof b !== 'object') throw fail('setiap block harus object');
        switch (b.type) {
            case 'text':
                sections.push(section('Single', { __typename: 'GenAIMarkdownTextUXPrimitive', text: str(b.text, 'text', 10000) }));
                submessages.push({ messageType: 2, messageText: b.text }); break;
            case 'code':
                sections.push(section('Single', { __typename: 'GenAICodeUXPrimitive', language: b.language || 'javascript',
                    code_blocks: [{ content: str(b.code, 'code', 20000), type: 'DEFAULT' }] }));
                submessages.push({ messageType: 5, codeMetadata: { codeLanguage: b.language || 'javascript',
                    codeBlocks: [{ codeContent: b.code, highlightType: 0 }] } }); break;
            case 'table': {
                if (!Array.isArray(b.rows) || !b.rows.length) throw fail('table.rows wajib array');
                const rows = b.rows.map((r, i) => ({ is_header: i === 0 && b.noHeading !== true,
                    cells: (Array.isArray(r) ? r : [r]).map(String),
                    markdown_cells: (Array.isArray(r) ? r : [r]).map(c => ({ text: String(c) })) }));
                sections.push(section('Single', { __typename: 'GenATableUXPrimitive', title: b.title || '', rows }));
                submessages.push({ messageType: 4, tableMetadata: { title: b.title || '',
                    rows: b.rows.map((r, i) => ({ isHeading: i === 0 && b.noHeading !== true,
                        items: (Array.isArray(r) ? r : [r]).map(String) })) } }); break; }
            case 'product': {
                const items = Array.isArray(b.items) ? b.items : [b];
                sections.push(section('HScroll', items.map(p => ({ __typename: 'GenAIProductItemCardPrimitive',
                    title: str(p.title, 'product.title'), price: p.price != null ? String(p.price) : undefined,
                    ...(p.image ? { image: { url: httpsUrl(p.image, 'product.image') } } : {}),
                    ...(p.url ? { url: httpsUrl(p.url, 'product.url') } : {}) }))));
                submessages.push({ messageType: 2, messageText: items[0].title }); break; }
            case 'post': {
                const items = Array.isArray(b.items) ? b.items : [b];
                sections.push(section('HScroll', items.map(p => ({ __typename: 'GenAIPostPrimitive',
                    title: str(p.title, 'post.title'), author_display_name: p.author || '@yowtech',
                    author_profile_image: p.profileImage ? httpsUrl(p.profileImage, 'post.profileImage') : undefined,
                    media_url: httpsUrl(p.mediaUrl, 'post.mediaUrl'),
                    timestamp: p.timestamp || Math.floor(Date.now() / 1000) }))));
                submessages.push({ messageType: 2, messageText: items[0].title }); break; }
            case 'reels': {
                const items = Array.isArray(b.items) ? b.items : [b];
                const reels = items.map(r => ({ title: str(r.title, 'reel.title'),
                    profileIconUrl: r.profileIconUrl ? httpsUrl(r.profileIconUrl, 'reel.profileIconUrl') : undefined,
                    thumbnailUrl: httpsUrl(r.thumbnailUrl, 'reel.thumbnailUrl'),
                    videoUrl: httpsUrl(r.videoUrl, 'reel.videoUrl') }));
                sections.push(section('HScroll', reels.map(r => ({ __typename: 'GenAIReelPrimitive', ...r,
                    reels_title: r.title, likes_count: 0, shares_count: 0, view_count: 0,
                    reel_source: 'IG', is_verified: true }))));
                submessages.push({ messageType: 2, messageText: reels[0].title },
                    { messageType: 9, contentItemsMetadata: { contentType: 1,
                        itemsMetadata: reels.map(r => ({ reelItem: r })) } }); break; }
            case 'sources': {
                if (!Array.isArray(b.items) || !b.items.length) throw fail('sources.items wajib array');
                sections.push(section('Single', { __typename: 'GenAIMarkdownTextUXPrimitive',
                    text: b.items.map((s, i) => `[${i + 1}] ${str(s.title, 'source.title')} ${httpsUrl(s.url, 'source.url')}`).join('\n') }));
                submessages.push({ messageType: 2, messageText: 'Sources' }); break; }
            case 'suggestions': {
                if (!Array.isArray(b.items) || !b.items.length) throw fail('suggestions.items wajib array');
                sections.push(section('Single', { __typename: 'GenAIMarkdownTextUXPrimitive',
                    text: b.items.map(s => str(s, 'suggestion', 200)).join(' · ') }));
                submessages.push({ messageType: 2, messageText: b.items[0] }); break; }
            default: throw fail(`block type tidak dikenal: ${b.type}`);
        }
    }
    return {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2,
            botMetadata: { messageDisclaimerText: '', richResponseSourcesMetadata: { provider } } },
        botForwardedMessage: { message: { richResponseMessage: {
            messageType: 1, submessages,
            unifiedResponse: { data: Buffer.from(JSON.stringify({
                __typename: 'GenAIUnifiedResponse', response_id: randomUUID(), sections })).toString('base64') },
            contextInfo: { forwardingScore: 1, isForwarded: true,
                forwardedAiBotMessageInfo: { botJid: '0@bot' }, forwardOrigin: 4 } } } }
    };
}

// ---------- 3. Rich markdown subset ----------
export function parseRichMarkdown(text) {
    str(text, 'text', 50000);
    const blocks = [], re = /:::(post|reels)\n([\s\S]*?)\n:::/g;
    let last = 0, m;
    const kv = body => Object.fromEntries(body.split('\n')
        .map(l => { const i = l.indexOf(':'); return i < 0 ? [] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
        .filter(([k, v]) => k && v));
    while ((m = re.exec(text))) {
        const before = text.slice(last, m.index).trim();
        if (before) blocks.push({ type: 'text', text: before });
        const f = kv(m[2]);
        if (m[1] === 'post') blocks.push({ type: 'post', title: f.title, author: f.user,
            mediaUrl: f.thumb || f.url, profileImage: f.profile });
        else blocks.push({ type: 'reels', title: f.title || f.user, thumbnailUrl: f.thumb,
            videoUrl: f.url, profileIconUrl: f.profile });
        last = re.lastIndex;
    }
    const rest = text.slice(last).trim();
    if (rest) blocks.push({ type: 'text', text: rest });
    if (!blocks.length) throw fail('markdown kosong');
    return blocks;
}

// ---------- 2. Capture AiRich masuk ----------
const SECRET_KEY = /token|secret|key|password|cookie|auth|credential/i;
export function redactRich(value, depth = 0) {
    if (depth > 8 || value == null) return value;
    if (typeof value === 'string') return value.replace(/([?&](?:token|key|auth|sig|signature)=)[^&\s]+/gi, '$1[redacted]');
    if (Array.isArray(value)) return value.slice(0, 100).map(v => redactRich(v, depth + 1));
    if (typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 100)
        .map(([k, v]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redactRich(v, depth + 1)]));
    return value;
}
export function createAiRichCapture({ maxEntries = 100 } = {}) {
    const cap = clampInt(maxEntries, 100, 1, 1000), entries = [];
    return {
        record(message) {
            const rich = message?.message?.botForwardedMessage?.message?.richResponseMessage
                || message?.message?.richResponseMessage;
            if (!rich) return false;
            entries.push({ at: Date.now(), key: message.key || null, rich: redactRich(rich) });
            while (entries.length > cap) entries.shift();
            return true;
        },
        list: () => structuredClone(entries),
        clear: () => { entries.length = 0; },
        status: () => ({ entries: entries.length, maxEntries: cap })
    };
}

// ---------- 4. Username socket (fail-closed, query belum terverifikasi) ----------
export function createUsernameApi(sock, { queryIds } = {}) {
    const need = name => {
        if (!queryIds?.[name]) throw fail(
            `username.${name}: query_id MEX belum terverifikasi di Yowtech, API fail-closed. ` +
            'Berikan queryIds terverifikasi untuk mengaktifkan.', 501);
        if (typeof sock?.executeWMexQuery !== 'function') throw fail('sock.executeWMexQuery tidak tersedia', 501);
        return queryIds[name];
    };
    const call = async (name, variables, path) => sock.executeWMexQuery(variables, need(name), path);
    return {
        check: username => call('check', { username: str(username, 'username', 64) }, 'xwa2_username_check'),
        set: username => call('set', { username: str(username, 'username', 64) }, 'xwa2_username_set'),
        delete: () => call('delete', {}, 'xwa2_username_delete'),
        setPin: pin => call('setPin', { pin: str(String(pin), 'pin', 16) }, 'xwa2_username_pin'),
        findByUsername: username => call('find', { username: str(username, 'username', 64) }, 'xwa2_username_find')
    };
}

// ---------- 5. HD profile pic ----------
export async function hdProfilePicture(sock, jid, buffer, { maxBytes = 5 * 1024 * 1024 } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxBytes) throw fail('buffer gambar tidak valid/terlalu besar');
    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
    const isPng = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (!isJpeg && !isPng) throw fail('hanya JPEG/PNG');
    if (typeof sock?.query !== 'function') throw fail('sock.query tidak tersedia', 501);
    // Same w:profile:picture IQ as updateProfilePicture, original bytes, no crop/resize.
    return sock.query({ tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'set',
        xmlns: 'w:profile:picture', ...(jid ? { target: jid } : {}) },
        content: [{ tag: 'picture', attrs: { type: 'image' }, content: buffer }] });
}

// ---------- 6. Auth store adapters (dynamic import, no required deps) ----------
const DRIVERS = { redis: 'redis', postgres: 'pg', mysql: 'mysql2/promise', mongo: 'mongodb' };
export async function loadAuthDriver(kind) {
    if (!DRIVERS[kind]) throw fail(`auth store tidak dikenal: ${kind}`);
    try { return await import(DRIVERS[kind]); }
    catch { throw fail(`driver ${DRIVERS[kind]} belum terpasang; install manual untuk auth store ${kind}`, 501); }
}
// Generic KV-backed auth state over any async get/set/del store.
export function createKvAuthState(store, { initAuthCreds, BufferJSON } = {}) {
    if (!store?.get || !store?.set || !store?.del) throw fail('store wajib punya get/set/del async');
    if (!initAuthCreds || !BufferJSON) throw fail('initAuthCreds dan BufferJSON wajib diteruskan dari yowtech');
    const parse = v => v == null ? null : JSON.parse(typeof v === 'string' ? v : v.toString(), BufferJSON.reviver);
    return (async () => {
        let creds = parse(await store.get('creds')) || initAuthCreds();
        return {
            state: { creds, keys: {
                get: async (type, ids) => Object.fromEntries(await Promise.all(ids.map(async id =>
                    [id, parse(await store.get(`${type}-${id}`))]))),
                set: async data => { for (const [type, entries] of Object.entries(data))
                    for (const [id, value] of Object.entries(entries))
                        value ? await store.set(`${type}-${id}`, JSON.stringify(value, BufferJSON.replacer))
                              : await store.del(`${type}-${id}`); }
            } },
            saveCreds: async () => store.set('creds', JSON.stringify(creds, BufferJSON.replacer))
        };
    })();
}
export const useRedisAuthState = async (client, opts) => createKvAuthState({
    get: k => client.get(`yowtech:${k}`), set: (k, v) => client.set(`yowtech:${k}`, v),
    del: k => client.del(`yowtech:${k}`) }, opts);
export const usePostgresAuthState = async (pool, opts) => {
    await pool.query('CREATE TABLE IF NOT EXISTS yowtech_auth (k TEXT PRIMARY KEY, v TEXT)');
    return createKvAuthState({
        get: async k => (await pool.query('SELECT v FROM yowtech_auth WHERE k=$1', [k])).rows[0]?.v ?? null,
        set: (k, v) => pool.query('INSERT INTO yowtech_auth(k,v) VALUES($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2', [k, v]),
        del: k => pool.query('DELETE FROM yowtech_auth WHERE k=$1', [k]) }, opts);
};
export const useMysqlAuthState = async (pool, opts) => {
    await pool.query('CREATE TABLE IF NOT EXISTS yowtech_auth (k VARCHAR(255) PRIMARY KEY, v LONGTEXT)');
    return createKvAuthState({
        get: async k => (await pool.query('SELECT v FROM yowtech_auth WHERE k=?', [k]))[0][0]?.v ?? null,
        set: (k, v) => pool.query('INSERT INTO yowtech_auth(k,v) VALUES(?,?) ON DUPLICATE KEY UPDATE v=?', [k, v, v]),
        del: k => pool.query('DELETE FROM yowtech_auth WHERE k=?', [k]) }, opts);
};
export const useMongoKvAuthState = async (collection, opts) => createKvAuthState({
    get: async k => (await collection.findOne({ _id: k }))?.v ?? null,
    set: (k, v) => collection.updateOne({ _id: k }, { $set: { v } }, { upsert: true }),
    del: k => collection.deleteOne({ _id: k }) }, opts);

// ---------- 7. Sound/Lottie sticker ----------
export function detectStickerKind(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) throw fail('buffer stiker tidak valid');
    if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'webp';
    const head = buffer.subarray(0, 512).toString('utf8').trimStart();
    if (head.startsWith('{') && /"v"\s*:/.test(head) && /"layers"\s*:/.test(buffer.toString('utf8', 0, 8192))) return 'lottie';
    throw fail('format stiker tidak dikenal (hanya WebP/Lottie JSON)');
}
export function buildLottieStickerMessage(buffer, { packName, author } = {}) {
    if (detectStickerKind(buffer) !== 'lottie') throw fail('bukan Lottie JSON');
    JSON.parse(buffer.toString('utf8'));
    return { sticker: buffer, mimetype: 'application/was', isLottie: true,
        ...(packName ? { packName: str(packName, 'packName', 128) } : {}),
        ...(author ? { author: str(author, 'author', 128) } : {}) };
}

// ---------- 8. Scheduler + broadcast pacing ----------
export function createScheduler({ file, send, maxJobs = 1000 } = {}) {
    if (typeof send !== 'function') throw fail('scheduler wajib fungsi send(job)');
    let jobs = [], timer = null, running = false;
    const persist = async () => { if (!file) return;
        await mkdir(dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
        await writeFile(tmp, JSON.stringify(jobs), { mode: 0o600 }); await rename(tmp, file); };
    const arm = () => { clearTimeout(timer); if (!running || !jobs.length) return;
        const next = Math.min(...jobs.map(j => j.at));
        timer = setTimeout(tick, Math.max(0, Math.min(next - Date.now(), 2 ** 31 - 1))); timer.unref?.(); };
    async function tick() {
        const now = Date.now(), due = jobs.filter(j => j.at <= now);
        jobs = jobs.filter(j => j.at > now);
        for (const job of due) { try { await send(job); } catch { /* job dropped, caller logs via send */ } }
        await persist().catch(() => {}); arm();
    }
    return {
        async load() { if (file) { try { jobs = JSON.parse(await readFile(file, 'utf8')); } catch { jobs = []; } } return jobs.length; },
        async schedule(at, payload) {
            if (jobs.length >= clampInt(maxJobs, 1000, 1, 10000)) throw fail('scheduler penuh');
            const job = { id: randomUUID(), at: Number(at), payload };
            if (!Number.isFinite(job.at)) throw fail('at wajib timestamp ms');
            jobs.push(job); await persist(); arm(); return job.id; },
        async cancel(id) { const n = jobs.length; jobs = jobs.filter(j => j.id !== id);
            await persist(); arm(); return jobs.length < n; },
        list: () => structuredClone(jobs),
        start() { running = true; arm(); }, stop() { running = false; clearTimeout(timer); }
    };
}
export async function broadcastPaced(targets, send, { delayMs = 1000, maxTargets = 500 } = {}) {
    if (!Array.isArray(targets) || targets.length > maxTargets) throw fail(`targets wajib array maks ${maxTargets}`);
    const delay = clampInt(delayMs, 1000, 0, 60000), results = [];
    for (const [i, target] of targets.entries()) {
        if (i && delay) await new Promise(r => setTimeout(r, delay));
        try { results.push({ target, ok: true, result: await send(target) }); }
        catch (error) { results.push({ target, ok: false, error: String(error?.message || error) }); }
    }
    return results;
}

// ---------- 9. Auto-reject call ----------
export function createAutoRejectCall(sock, { allow = [] } = {}) {
    let active = false, rejected = 0;
    const handler = async calls => {
        if (!active) return;
        for (const call of Array.isArray(calls) ? calls : [calls]) {
            if (call?.status !== 'offer' || allow.includes(call.from)) continue;
            try { await sock.rejectCall(call.id, call.from); rejected += 1; } catch { /* already ended */ }
        }
    };
    return {
        enable(v = true) { if (v && !active) sock.ev.on('call', handler);
            if (!v && active) sock.ev.off?.('call', handler); active = !!v; return this.status(); },
        status: () => ({ active, rejected })
    };
}

// ---------- 10. HTML app builder (strict sanitize, fallback) ----------
export function sanitizeHtmlApp(html) {
    str(html, 'html', 100000);
    return html
        .replace(/<\s*(script|iframe|object|embed|form|style)[\s\S]*?<\/\s*\1\s*>/gi, '')
        .replace(/<\s*\/?\s*(script|iframe|object|embed|form|link|meta|base|style)\b[^>]*>/gi, '')
        .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/(href|src)\s*=\s*(["'])\s*(?:javascript|data|vbscript):[^"']*\2/gi, '$1="#"');
}
export function buildHtmlAppMessage(html, { fallbackText } = {}) {
    const clean = sanitizeHtmlApp(html);
    return { htmlApp: clean, text: fallbackText ? str(fallbackText, 'fallbackText', 2000)
        : clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500) || 'HTML app' };
}

// ---------- 11. Native flow ----------
const BTN = {
    reply: b => ({ name: 'quick_reply', buttonParamsJson: JSON.stringify(
        { display_text: str(b.text, 'button.text', 100), id: str(b.id, 'button.id', 256) }) }),
    url: b => ({ name: 'cta_url', buttonParamsJson: JSON.stringify(
        { display_text: str(b.text, 'button.text', 100), url: httpsUrl(b.url, 'button.url') }) }),
    copy: b => ({ name: 'cta_copy', buttonParamsJson: JSON.stringify(
        { display_text: str(b.text, 'button.text', 100), copy_code: str(b.code, 'button.code', 512) }) }),
    call: b => ({ name: 'cta_call', buttonParamsJson: JSON.stringify(
        { display_text: str(b.text, 'button.text', 100), phone_number: str(b.phone, 'button.phone', 32) }) })
};
export function buildNativeFlow({ text, footer, buttons = [], list, cards } = {}) {
    str(text, 'text', 5000);
    const flowButtons = buttons.map(b => {
        if (!BTN[b?.type]) throw fail(`button type tidak didukung: ${b?.type} (tanpa OTP/payment)`);
        return BTN[b.type](b);
    });
    if (list) flowButtons.push({ name: 'single_select', buttonParamsJson: JSON.stringify({
        title: str(list.title, 'list.title', 100),
        sections: (list.sections || []).map(s => ({ title: s.title || '',
            rows: (s.rows || []).map(r => ({ title: str(r.title, 'row.title', 100),
                description: r.description || '', id: str(r.id, 'row.id', 256) })) })) }) });
    const interactiveMessage = { body: { text }, ...(footer ? { footer: { text: str(footer, 'footer', 500) } } : {}),
        nativeFlowMessage: { buttons: flowButtons, messageParamsJson: '' } };
    if (cards) interactiveMessage.carouselMessage = { cards: cards.map(c => ({
        body: { text: str(c.text, 'card.text', 2000) },
        nativeFlowMessage: { buttons: (c.buttons || []).map(b => BTN[b.type]?.(b)
            || (() => { throw fail(`button type tidak didukung: ${b?.type}`); })()),
            messageParamsJson: '' } })) };
    return { interactiveMessage };
}

// ---------- Facade gated opt-in ----------
export function createWave3(sock, options = {}) {
    const enabled = new Set(Object.entries(options).filter(([, v]) => v).map(([k]) => k));
    const gate = name => { if (!enabled.has(name))
        throw fail(`${name} belum aktif: aktifkan yowtechCompat.${name} (opt-in, default OFF)`, 403); };
    const capture = createAiRichCapture(options.aiRichCapture || {});
    const autoReject = createAutoRejectCall(sock, options.autoRejectCall || {});
    const scheduler = options.scheduler ? createScheduler({ ...options.scheduler,
        send: options.scheduler.send || (job => sock.sendMessage(job.payload.jid, job.payload.content)) }) : null;
    const api = {
        enable(name, v = true) { v ? enabled.add(name) : enabled.delete(name);
            if (name === 'autoRejectCall') autoReject.enable(v); return api.status(); },
        status: () => ({ enabled: [...enabled], capture: capture.status(), autoReject: autoReject.status() }),
        dispose() { autoReject.enable(false); scheduler?.stop(); enabled.clear(); },
        aiRich: {
            build: blocks => { gate('aiRich'); return buildAiRichPayload(blocks); },
            send: async (jid, blocks) => { gate('aiRich');
                const payload = buildAiRichPayload(blocks);
                const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
                await sock.relayMessage(jid, payload, { messageId }); return messageId; },
            sendMarkdown: (jid, text) => api.aiRich.send(jid, parseRichMarkdown(text)),
            parseMarkdown: text => { gate('aiRich'); return parseRichMarkdown(text); }
        },
        aiRichCapture: {
            record: m => { gate('aiRichCapture'); return capture.record(m); },
            list: () => { gate('aiRichCapture'); return capture.list(); },
            clear: () => capture.clear(), status: () => capture.status()
        },
        username: () => { gate('username'); return createUsernameApi(sock, options.username || {}); },
        hdProfilePicture: (jid, buffer, opts) => { gate('hdProfilePicture'); return hdProfilePicture(sock, jid, buffer, opts); },
        sticker: {
            detect: b => { gate('stickerPipeline'); return detectStickerKind(b); },
            lottie: (b, opts) => { gate('stickerPipeline'); return buildLottieStickerMessage(b, opts); },
            sound: async (jid, sticker, audio, opts) => { gate('stickerPipeline');
                if (typeof sock.yowtech?.stickerAudio !== 'function') throw fail('stickerAudio belum aktif', 501);
                return sock.yowtech.stickerAudio(jid, sticker, audio, opts); }
        },
        scheduler: () => { gate('scheduler'); if (!scheduler) throw fail('scheduler options wajib {file}', 501); return scheduler; },
        broadcastPaced: (targets, send, opts) => { gate('scheduler'); return broadcastPaced(targets, send, opts); },
        autoRejectCall: { enable: v => { gate('autoRejectCall'); return autoReject.enable(v); },
            status: () => autoReject.status() },
        htmlApp: { build: (html, opts) => { gate('htmlApp'); return buildHtmlAppMessage(html, opts); } },
        nativeFlow: { build: opts => { gate('nativeFlow'); return buildNativeFlow(opts); },
            send: (jid, opts) => { gate('nativeFlow'); return sock.sendMessage(jid, buildNativeFlow(opts)); } }
    };
    if (enabled.has('autoRejectCall')) autoReject.enable(true);
    return api;
}
