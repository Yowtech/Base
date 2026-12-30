// Yowtech wave-3 systems (opt-in, default OFF). Original implementations
// from verified proto/fields in this repo; no fork code, no new required
// dependencies. Nothing here changes standard sendMessage behavior.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validateRichUrl } from './rich-message-utils.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';

const fail = (msg, code = 400) => Object.assign(new Error(msg), { statusCode: code });
const str = (v, name, max = 2000) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) throw fail(`${name} wajib string 1-${max} karakter`);
    return v;
};
const httpsUrl = (v, name) => { validateRichUrl(v, name); return v; };
const clampInt = (v, fb, min, max) => Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : fb;

// ---------- 1. AiRich composer ----------
const LAYOUTS = new Set(['Single', 'HScroll', 'VStack', 'Grid', 'ActionRow']);
const section = (layout, primitives) => {
    if (!LAYOUTS.has(layout)) throw fail(`layout AiRich tidak dikenal: ${layout}`);
    return { __typename: 'GenAIUnifiedResponseSection',
        view_model: { __typename: `GenAI${layout}LayoutViewModel`,
            ...(Array.isArray(primitives) ? { primitives } : { primitive: primitives }) } };
};
const optStr = (v, name, max = 2000) => v == null ? undefined : str(String(v), name, max);
const optNum = (v, name, { min = 0, max = 1e9 } = {}) => {
    if (v == null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw fail(`${name} harus angka ${min}-${max}`);
    return n;
};
const clean = obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
// MediaItem: https publik saja; data URI / URL berkredensial ditolak validateRichUrl.
const mediaItem = (input, name, defaultMime) => {
    const m = typeof input === 'string' ? { url: input } : input;
    if (!m || typeof m !== 'object') throw fail(`${name} wajib URL https atau object MediaItem`);
    const url = httpsUrl(m.url, `${name}.url`);
    return clean({ __typename: 'GenAIMediaItem', url,
        url_fallback: m.url_fallback || m.urlFallback ? httpsUrl(m.url_fallback || m.urlFallback, `${name}.url_fallback`) : url,
        mime_type: optStr(m.mime_type || m.mimeType || defaultMime, `${name}.mime_type`, 128),
        width: optNum(m.width, `${name}.width`, { min: 1, max: 16384 }),
        height: optNum(m.height, `${name}.height`, { min: 1, max: 16384 }) });
};
const sourceMeta = (s, i) => {
    if (!s || typeof s !== 'object') throw fail('sources.items harus object');
    const url = httpsUrl(s.url, 'source.url'); // kosong = error, tanpa fallback vendor
    const host = new URL(url).hostname;
    return clean({ source_type: 'THIRD_PARTY',
        source_display_name: optStr(s.displayName || s.title, 'source.title', 500) || host,
        source_subtitle: s.subtitle == null ? '' : String(s.subtitle).slice(0, 500),
        source_url: url,
        favicon: s.favicon ? { ...mediaItem(s.favicon, 'source.favicon', 'image/png'),
            width: optNum(s.favicon.width, 'source.favicon.width', { min: 1, max: 1024 }) || 16,
            height: optNum(s.favicon.height, 'source.favicon.height', { min: 1, max: 1024 }) || 16 } : undefined,
        _title: optStr(s.title, 'source.title', 500) || host, _i: i });
};
export function buildAiRichPayload(blocks, { provider = 'Yowtech', direct = false,
    unifiedEncoding = 'base64', responseId, extraSections = [], extraSubmessages = [] } = {}) {
    if (!Array.isArray(blocks) || blocks.length > 50) throw fail('blocks wajib array maks 50');
    if (!blocks.length && !extraSections.length) throw fail('blocks wajib array 1-50');
    if (!['base64', 'json'].includes(unifiedEncoding)) throw fail("unifiedEncoding harus 'base64' atau 'json'");
    const sections = [], submessages = [], sourcesAll = [];
    const layoutOf = (b, fb) => b.layout || fb;
    for (const b of blocks) {
        if (!b || typeof b !== 'object') throw fail('setiap block harus object');
        switch (b.type) {
            case 'text': {
                const entities = Array.isArray(b.citations) ? b.citations.map((c, i) => {
                    const meta = sourceMeta(c, i); sourcesAll.push(meta);
                    return { key: `SS_${sourcesAll.length - 1}`, metadata: {
                        __typename: 'GenAISearchCitationItem', reference_id: sourcesAll.length,
                        reference_url: meta.source_url, reference_title: meta._title,
                        reference_display_name: meta.source_display_name,
                        sources: [clean({ ...meta, _title: undefined, _i: undefined })] } };
                }) : undefined;
                sections.push(section(layoutOf(b, 'Single'), clean({
                    __typename: 'GenAIMarkdownTextUXPrimitive', text: str(b.text, 'text', 10000),
                    inline_entities: entities })));
                submessages.push(clean({ messageType: 2, messageText: b.text, inlineEntities: entities })); break; }
            case 'code':
                sections.push(section(layoutOf(b, 'Single'), { __typename: 'GenAICodeUXPrimitive', language: b.language || 'javascript',
                    code_blocks: [{ content: str(b.code, 'code', 20000), type: 'DEFAULT' }] }));
                submessages.push({ messageType: 5, codeMetadata: { codeLanguage: b.language || 'javascript',
                    codeBlocks: [{ codeContent: b.code, highlightType: 0 }] } }); break;
            case 'table': {
                if (!Array.isArray(b.rows) || !b.rows.length) throw fail('table.rows wajib array');
                const rows = b.rows.map((r, i) => ({ is_header: i === 0 && b.noHeading !== true,
                    cells: (Array.isArray(r) ? r : [r]).map(String),
                    markdown_cells: (Array.isArray(r) ? r : [r]).map(c => ({ text: String(c) })) }));
                sections.push(section(layoutOf(b, 'Single'), { __typename: 'GenATableUXPrimitive', title: b.title || '', rows }));
                submessages.push({ messageType: 4, tableMetadata: { title: b.title || '',
                    rows: b.rows.map((r, i) => ({ isHeading: i === 0 && b.noHeading !== true,
                        items: (Array.isArray(r) ? r : [r]).map(String) })) } }); break; }
            case 'product': {
                const items = Array.isArray(b.items) ? b.items : [b];
                sections.push(section(layoutOf(b, 'HScroll'), items.map(p => clean({
                    __typename: 'GenAIProductItemCardPrimitive',
                    title: str(p.title, 'product.title'),
                    price: p.price != null ? String(p.price) : undefined,
                    price_display_string: optStr(p.priceDisplay || p.price_display_string, 'product.priceDisplay', 200),
                    description: optStr(p.description, 'product.description', 2000),
                    retailer_id: optStr(p.retailerId || p.retailer_id, 'product.retailerId', 256),
                    thumbnail: p.thumbnail || p.image ? mediaItem(p.thumbnail || p.image, 'product.thumbnail', 'image/jpeg') : undefined,
                    image: p.image ? mediaItem(p.image, 'product.image', 'image/jpeg') : undefined,
                    url: p.url ? httpsUrl(p.url, 'product.url') : undefined }))));
                submessages.push({ messageType: 2, messageText: items[0].title }); break; }
            case 'post': {
                const items = Array.isArray(b.items) ? b.items : [b];
                sections.push(section(layoutOf(b, 'HScroll'), items.map(p => clean({
                    __typename: 'GenAIPostPrimitive',
                    title: str(p.title, 'post.title'),
                    caption: optStr(p.caption, 'post.caption', 5000),
                    subtitle: optStr(p.subtitle, 'post.subtitle', 1000),
                    author_display_name: p.author || p.username || undefined,
                    author_profile_image: p.profileImage || p.profile ? httpsUrl(p.profileImage || p.profile, 'post.profileImage') : undefined,
                    media_url: httpsUrl(p.mediaUrl || p.thumb, 'post.mediaUrl'),
                    url: p.url ? httpsUrl(p.url, 'post.url') : undefined,
                    likes: optNum(p.likes, 'post.likes'), comments: optNum(p.comments, 'post.comments'),
                    shares: optNum(p.shares, 'post.shares'),
                    source: optStr(p.source, 'post.source', 64),
                    // verified hanya klaim caller; tidak pernah di-hardcode.
                    is_verified: typeof p.verified === 'boolean' ? p.verified : undefined,
                    timestamp: p.timestamp || Math.floor(Date.now() / 1000) }))));
                submessages.push({ messageType: 2, messageText: items[0].title }); break; }
            case 'reels': {
                const items = Array.isArray(b.items) ? b.items : [b];
                const reels = items.map(r => clean({ title: str(r.title, 'reel.title'),
                    profileIconUrl: r.profileIconUrl || r.profile ? httpsUrl(r.profileIconUrl || r.profile, 'reel.profileIconUrl') : undefined,
                    thumbnailUrl: httpsUrl(r.thumbnailUrl || r.thumb, 'reel.thumbnailUrl'),
                    videoUrl: httpsUrl(r.videoUrl || r.url, 'reel.videoUrl') }));
                sections.push(section(layoutOf(b, 'HScroll'), items.map((r, i) => clean({
                    __typename: 'GenAIReelPrimitive', ...reels[i], reels_title: reels[i].title,
                    likes_count: optNum(r.likes ?? r.likes_count, 'reel.likes'),
                    shares_count: optNum(r.shares ?? r.shares_count, 'reel.shares'),
                    view_count: optNum(r.views ?? r.view_count, 'reel.views'),
                    reel_source: optStr(r.source ?? r.reel_source, 'reel.source', 64),
                    is_verified: typeof r.verified === 'boolean' ? r.verified
                        : typeof r.is_verified === 'boolean' ? r.is_verified : undefined }))));
                submessages.push({ messageType: 2, messageText: reels[0].title },
                    { messageType: 9, contentItemsMetadata: { contentType: 1,
                        itemsMetadata: reels.map(r => ({ reelItem: r })) } }); break; }
            case 'image': {
                const items = Array.isArray(b.items) ? b.items : [b];
                const prims = items.map(im => {
                    const full = mediaItem(im.full || im, 'image', 'image/jpeg');
                    const preview = im.preview ? mediaItem(im.preview, 'image.preview', 'image/jpeg') : full;
                    return clean({ __typename: 'GenAIImagePrimitive', full_image: full, preview_image: preview,
                        status: im.status === 'GENERATING' ? 'GENERATING' : undefined,
                        caption: optStr(im.caption, 'image.caption', 1000) });
                });
                const layout = layoutOf(b, items.length > 1 ? 'Grid' : 'Single');
                sections.push(section(layout, layout === 'Single' ? prims[0] : prims));
                for (const prim of prims) submessages.push({ messageType: layout === 'Grid' ? 1 : 3,
                    imageMetadata: { imageUrl: { imagePreviewUrl: prim.preview_image.url,
                        imageHighResUrl: prim.full_image.url },
                        ...(prim.caption ? { imageText: prim.caption } : {}) } });
                break; }
            case 'video': {
                const items = Array.isArray(b.items) ? b.items : [b];
                const prims = items.map(v => clean({ __typename: 'GenAIImaginePrimitive',
                    imagine_type: 'ANIMATE', title: optStr(v.title, 'video.title', 500),
                    media: mediaItem(v.media || v.url, 'video', 'video/mp4'),
                    thumbnail: v.thumbnail || v.thumb ? mediaItem(v.thumbnail || v.thumb, 'video.thumbnail', 'image/jpeg') : undefined }));
                const layout = layoutOf(b, items.length > 1 ? 'HScroll' : 'Single');
                sections.push(section(layout, layout === 'Single' ? prims[0] : prims));
                submessages.push({ messageType: 2, messageText: prims[0].title || prims[0].media.url }); break; }
            case 'tip': case 'footer': {
                const text = str(b.text, `${b.type}.text`, 2000);
                sections.push(section(layoutOf(b, 'Single'), clean({
                    __typename: 'GenAIMetadataTextPrimitive', text,
                    metadata_type: b.type === 'tip' ? 'TIP' : 'FOOTER' })));
                submessages.push({ messageType: 2, messageText: text }); break; }
            case 'latex': {
                const exprs = (Array.isArray(b.expressions) ? b.expressions : [b]).map(e => {
                    const x = typeof e === 'string' ? { text: e } : e;
                    return clean({ __typename: 'GenAILatexItem',
                        latex_expression: str(x.expression || x.text, 'latex.expression', 2000),
                        text: optStr(x.text, 'latex.text', 2000),
                        url: x.url ? httpsUrl(x.url, 'latex.url') : undefined,
                        width: optNum(x.width, 'latex.width', { max: 10000 }),
                        height: optNum(x.height, 'latex.height', { max: 10000 }),
                        font_height: optNum(x.fontHeight ?? x.font_height, 'latex.fontHeight', { max: 1000 }),
                        padding: optNum(x.padding, 'latex.padding', { min: -1000, max: 1000 }) });
                });
                sections.push(section(layoutOf(b, 'Single'),
                    exprs.length === 1 ? exprs[0] : exprs));
                submessages.push({ messageType: 8, latexMetadata: { text: b.caption || '',
                    expressions: exprs.map(e => clean({ latexExpression: e.latex_expression,
                        url: e.url, width: e.width, height: e.height,
                        fontHeight: e.font_height })) } }); break; }
            case 'widget': {
                const buttons = (b.buttons || b.actions || []).slice(0, 10).map(a => {
                    const label = str(typeof a === 'string' ? a : a.text || a.label, 'widget.button', 200);
                    return { __typename: 'GenAI3PExtWidgetCTA', label, state: 'PENDING', kind: 'OTHER',
                        tool_call_id: randomBytes(8).toString('hex'),
                        toast: { __typename: 'GenAI3PExtWidgetToast',
                            label: typeof a === 'object' ? String(a.toast || '') : '' } };
                });
                sections.push(section(layoutOf(b, 'Single'), {
                    __typename: 'GenAI3PExtWidgetPrimitive',
                    header: { __typename: 'GenAI3PExtWidgetStandardHeader',
                        title: optStr(b.title, 'widget.title', 500) || '' },
                    body: { __typename: 'GenAI3PExtCalendarEventList', ctas: buttons, sections: [] } }));
                submessages.push({ messageType: 2, messageText: b.title || 'Widget' }); break; }
            case 'footerAction': {
                const items = Array.isArray(b.items) ? b.items : [b];
                sections.push(section(layoutOf(b, 'ActionRow'), items.map(a => clean({
                    __typename: 'GenAIFooterActionPrimitive',
                    cta_text: str(a.text || a.cta_text, 'footerAction.text', 200),
                    cta_type: a.url ? 'OPEN_URL' : optStr(a.ctaType || a.cta_type, 'footerAction.ctaType', 64) || 'OTHER',
                    cta_url: a.url ? httpsUrl(a.url, 'footerAction.url') : undefined }))));
                submessages.push({ messageType: 2, messageText: items[0].text || items[0].cta_text }); break; }
            case 'sources': {
                if (!Array.isArray(b.items) || !b.items.length) throw fail('sources.items wajib array');
                const metas = b.items.map((s, i) => { const m = sourceMeta(s, i); sourcesAll.push(m); return m; });
                const entities = metas.map((meta, i) => ({ key: `SS_${sourcesAll.length - metas.length + i}`,
                    metadata: { __typename: 'GenAISearchCitationItem',
                        reference_id: sourcesAll.length - metas.length + i + 1,
                        reference_url: meta.source_url, reference_title: meta._title,
                        reference_display_name: meta.source_display_name,
                        sources: [clean({ ...meta, _title: undefined, _i: undefined })] } }));
                const text = metas.map((m, i) => `[${i + 1}] ${m._title}`).join('\n');
                sections.push(section(layoutOf(b, 'Single'), {
                    __typename: 'GenAIMarkdownTextUXPrimitive', text, inline_entities: entities }));
                submessages.push({ messageType: 2, messageText: text, inlineEntities: entities }); break; }
            case 'suggestions': {
                if (!Array.isArray(b.items) || !b.items.length) throw fail('suggestions.items wajib array');
                const pills = b.items.slice(0, 10).map(s => ({
                    __typename: 'GenAIFollowUpSuggestionPillPrimitive',
                    text: str(typeof s === 'string' ? s : s.text, 'suggestion', 200) }));
                sections.push(section(layoutOf(b, 'ActionRow'), pills));
                submessages.push({ messageType: 2, messageText: pills[0].text }); break; }
            case 'section': {
                // Escape hatch: section mentah caller, dibatasi ukuran JSON.
                const raw = b.section;
                if (!raw || typeof raw !== 'object') throw fail('section.section wajib object');
                if (JSON.stringify(raw).length > 32768) throw fail('section terlalu besar');
                sections.push(structuredClone(raw));
                if (b.text) submessages.push({ messageType: 2, messageText: str(b.text, 'section.text', 2000) });
                break; }
            default: throw fail(`block type tidak dikenal: ${b.type}`);
        }
    }
    for (const raw of extraSections) {
        if (!raw || typeof raw !== 'object' || JSON.stringify(raw).length > 32768)
            throw fail('extraSections tidak valid/terlalu besar');
        sections.push(structuredClone(raw));
    }
    for (const raw of extraSubmessages) {
        if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.messageType))
            throw fail('extraSubmessages wajib object ber-messageType integer');
        submessages.push(structuredClone(raw));
    }
    if (submessages.length > 50) throw fail('submessages melebihi 50');
    const response_id = responseId ? str(String(responseId), 'responseId', 128) : randomUUID();
    const unified = { __typename: 'GenAIUnifiedResponse', response_id, sections };
    const unifiedJson = JSON.stringify(unified);
    if (Buffer.byteLength(unifiedJson) > 128 * 1024) throw fail('payload AiRich melebihi 128 KiB');
    const richResponseMessage = {
        messageType: 1, submessages,
        unifiedResponse: { data: unifiedEncoding === 'json' ? unifiedJson
            : Buffer.from(unifiedJson).toString('base64') },
        contextInfo: { forwardingScore: 1, isForwarded: true,
            forwardedAiBotMessageInfo: { botJid: '0@bot' }, forwardOrigin: 4 } };
    const sources = sourcesAll.map(m => clean({ ...m, _title: undefined, _i: undefined }));
    return {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2,
            botMetadata: { messageDisclaimerText: '', botResponseId: response_id,
                richResponseSourcesMetadata: clean({ provider, sources: sources.length ? sources : undefined }) } },
        // direct = eksperimen opt-in field 97 tanpa wrapper; default wrapped.
        ...(direct ? { richResponseMessage }
            : { botForwardedMessage: { message: { richResponseMessage } } })
    };
}

// Live-edit builder (opt-in): susun block/section/submessage, edit pesan terkirim.
export function createAiRichBuilder(options = {}) {
    const blocks = [], extraSections = [], extraSubmessages = [];
    const api = {
        add(block) { blocks.push(block); return api; },
        addSection(raw) { extraSections.push(raw); return api; },
        addSubmessage(raw) { extraSubmessages.push(raw); return api; },
        insertAt(index, block) { blocks.splice(clampInt(index, blocks.length, 0, blocks.length), 0, block); return api; },
        replace(index, block) {
            if (!Number.isInteger(index) || index < 0 || index >= blocks.length) throw fail('index replace di luar blocks');
            blocks[index] = block; return api; },
        blocks: () => structuredClone(blocks),
        build: () => buildAiRichPayload(blocks, { ...options, extraSections, extraSubmessages }),
        async send(sock, jid) {
            const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
            await sock.relayMessage(jid, api.build(), { messageId });
            return { messageId, key: { remoteJid: jid, fromMe: true, id: messageId } };
        },
        async sendEdit(sock, jid, key) {
            if (!key?.id) throw fail('sendEdit wajib key pesan asli');
            const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
            await sock.relayMessage(jid, { protocolMessage: {
                key, type: 14, timestampMs: Date.now(), editedMessage: api.build() } }, { messageId });
            return messageId;
        }
    };
    return api;
}

// ---------- 3. Rich markdown ----------
export function parseRichMarkdown(text) {
    str(text, 'text', 50000);
    const blocks = [];
    const kv = body => Object.fromEntries(body.split('\n')
        .map(l => { const i = l.indexOf(':'); return i < 0 ? [] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
        .filter(([k, v]) => k && v));
    const pushText = chunk => {
        // Fenced code, tabel markdown, gambar/link/citation inline di teks biasa.
        let rest = chunk;
        const fence = /```(\w*)\n([\s\S]*?)```/;
        let m;
        while ((m = fence.exec(rest))) {
            if (m.index) pushInline(rest.slice(0, m.index));
            blocks.push({ type: 'code', language: m[1] || 'javascript', code: m[2].replace(/\n$/, '') });
            rest = rest.slice(m.index + m[0].length);
        }
        if (rest.trim()) pushInline(rest);
    };
    const pushInline = chunk => {
        const lines = chunk.split('\n');
        let buf = [];
        const flush = () => { const t = buf.join('\n').trim(); buf = []; if (t) emitText(t); };
        for (let i = 0; i < lines.length; i++) {
            const isRow = /^\s*\|.*\|\s*$/.test(lines[i]);
            const isSep = /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || '') && /-/.test(lines[i + 1] || '');
            if (isRow && isSep) {
                flush();
                const rows = [lines[i].split('|').slice(1, -1).map(c => c.trim())];
                i += 2;
                while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
                    rows.push(lines[i].split('|').slice(1, -1).map(c => c.trim())); i++;
                }
                i--; blocks.push({ type: 'table', rows }); continue;
            }
            if (!lines[i].trim() || /^!\[/.test(lines[i].trim()) || /^\$\$/.test(lines[i].trim())) {
                flush(); if (lines[i].trim()) emitText(lines[i].trim()); continue;
            }
            buf.push(lines[i]);
        }
        flush();
    };
    const emitText = t => {
        const img = /^!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)$/.exec(t);
        if (img) { blocks.push({ type: 'image', url: img[2], caption: img[1] || undefined }); return; }
        const latexImg = /^\$\$(.+)\$\$$/s.exec(t);
        if (latexImg) { blocks.push({ type: 'latex', expression: latexImg[1].trim() }); return; }
        const citations = [];
        const cleaned = t.replace(/\[\]\((https:\/\/[^\s)]+)\)/g, (_, url) => {
            citations.push({ title: new URL(url).hostname, url }); return `[${citations.length}]`;
        }).replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '$1 ($2)');
        blocks.push(clean({ type: 'text', text: cleaned, citations: citations.length ? citations : undefined }));
    };
    const re = /:::(post|reels|suggest|tip|video|product|image|footer)\n([\s\S]*?)\n:::/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
        const before = text.slice(last, m.index).trim();
        if (before) pushText(before);
        const f = kv(m[2]);
        const num = v => v == null ? undefined : Number(v);
        if (m[1] === 'post') blocks.push(clean({ type: 'post', title: f.title, author: f.user || f.username,
            caption: f.caption, subtitle: f.subtitle, mediaUrl: f.thumb || f.media || f.url,
            url: f.link, profileImage: f.profile, likes: num(f.likes), comments: num(f.comments),
            shares: num(f.shares), source: f.source,
            verified: f.verified == null ? undefined : f.verified === 'true' }));
        else if (m[1] === 'reels') blocks.push(clean({ type: 'reels', title: f.title || f.user,
            thumbnailUrl: f.thumb, videoUrl: f.url, profileIconUrl: f.profile,
            likes: num(f.likes), shares: num(f.shares), views: num(f.views), source: f.source,
            verified: f.verified == null ? undefined : f.verified === 'true' }));
        else if (m[1] === 'suggest') blocks.push({ type: 'suggestions',
            items: m[2].split('\n').map(l => l.replace(/^[-*]\s*/, '').trim()).filter(Boolean) });
        else if (m[1] === 'tip' || m[1] === 'footer') blocks.push({ type: m[1], text: m[2].trim() });
        else if (m[1] === 'video') blocks.push(clean({ type: 'video', title: f.title,
            url: f.url, thumb: f.thumb }));
        else if (m[1] === 'product') blocks.push(clean({ type: 'product', title: f.title,
            price: f.price, priceDisplay: f.price_display || f.priceDisplay, description: f.description,
            retailerId: f.retailer_id || f.retailerId, image: f.image || f.thumb, url: f.url }));
        else if (m[1] === 'image') blocks.push(clean({ type: 'image', url: f.url || f.thumb,
            caption: f.caption || f.title, status: f.status }));
        last = re.lastIndex;
    }
    const rest = text.slice(last).trim();
    if (rest) pushText(rest);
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
// Parse AiRich masuk (wrapped/direct, unified JSON/base64/Buffer).
// Unknown primitive/layout dipertahankan raw; URL incoming tidak pernah di-fetch.
export function decodeAIRich(message) {
    const rich = message?.message?.botForwardedMessage?.message?.richResponseMessage
        || message?.message?.richResponseMessage
        || message?.botForwardedMessage?.message?.richResponseMessage
        || message?.richResponseMessage || null;
    if (!rich) return null;
    let unified = null;
    const data = rich.unifiedResponse?.data;
    try {
        if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
            const txt = Buffer.from(data).toString('utf8');
            unified = JSON.parse(txt.trim().startsWith('{') ? txt : Buffer.from(txt, 'base64').toString('utf8'));
        } else if (typeof data === 'string') {
            unified = JSON.parse(data.trim().startsWith('{') ? data : Buffer.from(data, 'base64').toString('utf8'));
        } else if (data && typeof data === 'object') unified = data;
    } catch { unified = null; }
    const sections = Array.isArray(unified?.sections) ? unified.sections : [];
    const layouts = [], typenames = [], texts = [];
    const walk = (v, depth = 0) => {
        if (depth > 10 || v == null) return;
        if (Array.isArray(v)) return v.forEach(x => walk(x, depth + 1));
        if (typeof v !== 'object') return;
        if (typeof v.__typename === 'string') {
            typenames.push(v.__typename);
            if (v.__typename.endsWith('LayoutViewModel')) layouts.push(v.__typename);
        }
        for (const k of ['text', 'title', 'caption', 'reels_title'])
            if (typeof v[k] === 'string' && v[k]) texts.push(v[k]);
        for (const [k, x] of Object.entries(v)) if (k !== '__typename') walk(x, depth + 1);
    };
    walk(sections);
    for (const sub of rich.submessages || [])
        if (typeof sub?.messageText === 'string' && sub.messageText) texts.push(sub.messageText);
    return {
        responseId: unified?.response_id || message?.messageContextInfo?.botMetadata?.botResponseId || null,
        direct: !message?.message?.botForwardedMessage && !message?.botForwardedMessage,
        layouts, typenames, sections: redactRich(sections),
        submessages: redactRich(rich.submessages || []),
        text: [...new Set(texts)].join('\n'),
        unified: unified ? redactRich(unified) : null,
        raw: redactRich(rich)
    };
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
        parse: message => decodeAIRich(message),
        list: () => structuredClone(entries),
        clear: () => { entries.length = 0; },
        status: () => ({ entries: entries.length, maxEntries: cap })
    };
}

// ---------- 4. Username socket ----------
// MEX mutations stay fail-closed (501) until a verified query_id is
// supplied by the caller; no fork query_id constants are embedded.
// resolveUsername is the USync path instead: the contact protocol
// already carries username/pin attrs and answers with the resolved JID
// in the result list, so no MEX query_id is needed. It is opt-in:
// pass { usync: true } (the wave3 facade does when the username system
// itself is enabled and usync is not explicitly disabled).
export function createUsernameApi(sock, { queryIds, usync = false } = {}) {
    const need = name => {
        if (!queryIds?.[name]) throw fail(
            `username.${name}: query_id MEX belum terverifikasi di Yowtech, API fail-closed. ` +
            'Berikan queryIds terverifikasi untuk mengaktifkan.', 501);
        if (typeof sock?.executeWMexQuery !== 'function') throw fail('sock.executeWMexQuery tidak tersedia', 501);
        return queryIds[name];
    };
    const call = async (name, variables, path) => sock.executeWMexQuery(variables, need(name), path);
    const resolveUsername = async (username, { pin, key } = {}) => {
        if (!usync) throw fail(
            'username.resolveUsername: jalur USync belum aktif (opt-in). ' +
            'Aktifkan yowtechCompat.username (atau { username: { usync: true } }).', 403);
        if (typeof sock?.executeUSyncQuery !== 'function')
            throw fail('sock.executeUSyncQuery tidak tersedia', 501);
        const name = str(String(username ?? '').replace(/^@/, ''), 'username', 64);
        if (!/^[A-Za-z0-9._]+$/.test(name)) throw fail('username hanya boleh huruf/angka/titik/underscore');
        const pinValue = pin ?? key;
        const user = new USyncUser().withUsername(name);
        if (pinValue !== undefined && pinValue !== null && pinValue !== '')
            user.withUsernameKey(str(String(pinValue), 'pin', 16));
        const query = new USyncQuery()
            .withContext('interactive')
            .withContactProtocol()
            .withUsernameProtocol()
            .withLIDProtocol()
            .withUser(user);
        const result = await sock.executeUSyncQuery(query);
        const entry = Array.isArray(result?.list) ? result.list[0] : undefined;
        if (!entry?.id || entry.contact !== true) return null;
        return {
            username: typeof entry.username === 'string' && entry.username ? entry.username : name,
            jid: entry.id,
            lid: typeof entry.lid === 'string' && entry.lid ? entry.lid : undefined,
            exists: true
        };
    };
    return {
        resolveUsername,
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

const richAliasBlocks = (type, items, opts = {}) => {
    const list = Array.isArray(items) ? items : [items];
    if (!list.length || list.length > 20 || list.some(i => !i || typeof i !== 'object'))
        throw fail(`${type === 'post' ? 'richPost' : 'richReels'} wajib object atau array 1-20 item`);
    const blocks = [];
    if (opts?.text) blocks.push({ type: 'text', text: str(opts.text, 'text', 10000) });
    blocks.push({ type, items: list, ...(opts?.layout ? { layout: opts.layout } : {}) });
    return blocks;
};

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
            build: (blocks, opts) => { gate('aiRich'); return buildAiRichPayload(blocks, opts); },
            send: async (jid, blocks, opts) => { gate('aiRich');
                const payload = buildAiRichPayload(blocks, opts);
                const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
                await sock.relayMessage(jid, payload, { messageId }); return messageId; },
            sendMarkdown: (jid, text, opts) => api.aiRich.send(jid, parseRichMarkdown(text), opts),
            // richPost/richReels: thin aliases over the post/reels blocks
            // (GenAIPostPrimitive/GenAIReelPrimitive), same aiRich gate,
            // opt-in default OFF like the rest of AiRich. Accepts one
            // item or an array; opts.text prepends a text block.
            buildPost: (posts, opts) => { gate('aiRich');
                return buildAiRichPayload(richAliasBlocks('post', posts, opts), opts); },
            buildReels: (reels, opts) => { gate('aiRich');
                return buildAiRichPayload(richAliasBlocks('reels', reels, opts), opts); },
            richPost: (jid, posts, opts) => { gate('aiRich');
                return api.aiRich.send(jid, richAliasBlocks('post', posts, opts), opts); },
            richReels: (jid, reels, opts) => { gate('aiRich');
                return api.aiRich.send(jid, richAliasBlocks('reels', reels, opts), opts); },
            parseMarkdown: text => { gate('aiRich'); return parseRichMarkdown(text); },
            builder: opts => { gate('aiRich'); return createAiRichBuilder(opts); },
            decode: message => { gate('aiRich'); return decodeAIRich(message); }
        },
        aiRichCapture: {
            record: m => { gate('aiRichCapture'); return capture.record(m); },
            parse: m => { gate('aiRichCapture'); return capture.parse(m); },
            list: () => { gate('aiRichCapture'); return capture.list(); },
            clear: () => capture.clear(), status: () => capture.status()
        },
        username: () => { gate('username');
            const usernameOpts = options.username && typeof options.username === 'object'
                ? options.username : {};
            return createUsernameApi(sock, {
                ...usernameOpts,
                // Enabling the username system opts into the USync
                // resolve path unless explicitly disabled; MEX still
                // needs caller-supplied verified queryIds.
                usync: usernameOpts.usync !== false
            }); },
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
