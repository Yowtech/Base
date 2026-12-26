import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAiRichPayload, parseRichMarkdown, decodeAIRich, createAiRichBuilder, createAiRichCapture }
    from '../lib/Utils/yowtech-wave3.js';

const rich = p => (p.botForwardedMessage?.message || p).richResponseMessage;
const unified = p => { const d = rich(p).unifiedResponse.data;
    return JSON.parse(d.trim().startsWith('{') ? d : Buffer.from(d, 'base64').toString()); };
const prims = p => unified(p).sections.flatMap(s =>
    s.view_model.primitives || [s.view_model.primitive]);
const layouts = p => unified(p).sections.map(s => s.view_model.__typename);

test('P1 sources asli + citation + botResponseId=response_id', () => {
    const p = buildAiRichPayload([
        { type: 'text', text: 'klaim', citations: [{ title: 'A', url: 'https://a.example.com/x' }] },
        { type: 'sources', items: [{ title: 'B', url: 'https://b.example.com', subtitle: 'sub',
            favicon: { url: 'https://b.example.com/f.png' } }] }]);
    const meta = p.messageContextInfo.botMetadata;
    assert.equal(meta.botResponseId, unified(p).response_id);
    assert.equal(meta.richResponseSourcesMetadata.provider, 'Yowtech');
    assert.equal(meta.richResponseSourcesMetadata.sources.length, 2);
    assert.equal(meta.richResponseSourcesMetadata.sources[1].source_type, 'THIRD_PARTY');
    assert.equal(meta.richResponseSourcesMetadata.sources[1].favicon.width, 16);
    const cite = prims(p)[0].inline_entities[0].metadata;
    assert.equal(cite.__typename, 'GenAISearchCitationItem');
    assert.equal(cite.reference_url, 'https://a.example.com/x');
    assert.throws(() => buildAiRichPayload([{ type: 'sources', items: [{ title: 'x' }] }]));
});

test('P1 suggestions pill ActionRow, bukan markdown', () => {
    const p = buildAiRichPayload([{ type: 'suggestions', items: ['lagi', 'detail'] }]);
    assert.deepEqual(layouts(p), ['GenAIActionRowLayoutViewModel']);
    assert.deepEqual(prims(p).map(x => x.__typename),
        ['GenAIFollowUpSuggestionPillPrimitive', 'GenAIFollowUpSuggestionPillPrimitive']);
});

test('P1 capture decode wrapped+direct JSON/base64 unknown raw flatten', () => {
    const p = buildAiRichPayload([{ type: 'text', text: 'halo dunia' },
        { type: 'section', section: { __typename: 'GenAIUnifiedResponseSection',
            view_model: { __typename: 'GenAIVStackLayoutViewModel',
                primitives: [{ __typename: 'GenAIUnknownFuturePrimitive', text: 'asing', token: 'rahasia' }] } } }]);
    const d = decodeAIRich({ message: p, messageContextInfo: p.messageContextInfo });
    assert.equal(d.responseId, unified(p).response_id);
    assert.ok(d.typenames.includes('GenAIUnknownFuturePrimitive'));
    assert.ok(d.layouts.includes('GenAIVStackLayoutViewModel'));
    assert.match(d.text, /halo dunia/); assert.match(d.text, /asing/);
    assert.doesNotMatch(JSON.stringify(d), /rahasia/);
    const direct = buildAiRichPayload([{ type: 'text', text: 'langsung' }],
        { direct: true, unifiedEncoding: 'json' });
    const d2 = decodeAIRich({ message: direct });
    assert.equal(d2.direct, true); assert.match(d2.text, /langsung/);
    assert.equal(decodeAIRich({ message: {} }), null);
    assert.ok(createAiRichCapture().parse({ message: p }));
});

test('P2 primitive image/video/tip/footer/latex/widget/footerAction + layout', () => {
    const p = buildAiRichPayload([
        { type: 'image', url: 'https://e.com/a.jpg', width: 800, height: 600, caption: 'cap' },
        { type: 'image', status: 'GENERATING', url: 'https://e.com/b.jpg' },
        { type: 'video', title: 'V', url: 'https://e.com/v.mp4', thumb: 'https://e.com/t.jpg' },
        { type: 'tip', text: 'tips' }, { type: 'footer', text: 'kaki' },
        { type: 'latex', expression: 'x^2', url: 'https://e.com/l.png', width: 100, height: 40, fontHeight: 20 },
        { type: 'widget', title: 'Menu', buttons: ['Ya', { text: 'Tidak', toast: 'ok' }] },
        { type: 'footerAction', text: 'Buka', url: 'https://e.com' },
        { type: 'text', text: 'tumpuk', layout: 'VStack' },
        { type: 'image', layout: 'Grid', items: [{ url: 'https://e.com/1.jpg' }, { url: 'https://e.com/2.jpg' }] }]);
    const t = prims(p).map(x => x.__typename);
    for (const want of ['GenAIImagePrimitive', 'GenAIImaginePrimitive', 'GenAIMetadataTextPrimitive',
        'GenAILatexItem', 'GenAI3PExtWidgetPrimitive', 'GenAIFooterActionPrimitive'])
        assert.ok(t.includes(want), want);
    assert.equal(prims(p)[0].full_image.width, 800);
    assert.equal(prims(p)[1].status, 'GENERATING');
    assert.equal(prims(p)[2].imagine_type, 'ANIMATE');
    assert.ok(layouts(p).includes('GenAIVStackLayoutViewModel'));
    assert.ok(layouts(p).includes('GenAIGridLayoutViewModel'));
    const subs = rich(p).submessages.map(s => s.messageType);
    assert.ok(subs.includes(3) && subs.includes(8) && subs.includes(1));
    assert.throws(() => buildAiRichPayload([{ type: 'image', url: 'data:image/png;base64,AA' }]));
    assert.throws(() => buildAiRichPayload([{ type: 'text', text: 'x', layout: 'Diagonal' }]));
});

test('P2 field product/post lengkap, reels tanpa hardcode verified/counts', () => {
    const p = buildAiRichPayload([
        { type: 'product', title: 'Seri X', price: 125000, priceDisplay: 'Rp125.000',
            description: 'desc', retailerId: 'SKU1',
            thumbnail: { url: 'https://e.com/p.jpg', mime_type: 'image/jpeg', width: 300, height: 300 } },
        { type: 'post', title: 'P', caption: 'cap', mediaUrl: 'https://e.com/m.jpg',
            likes: 5, comments: 2, shares: 1 },
        { type: 'reels', title: '@a', thumbnailUrl: 'https://e.com/t.jpg', videoUrl: 'https://e.com/v.mp4' },
        { type: 'reels', title: '@b', thumbnailUrl: 'https://e.com/t.jpg', videoUrl: 'https://e.com/v.mp4',
            likes: 9, verified: true, source: 'IG' }]);
    const [prod, post, reel, reel2] = prims(p);
    assert.equal(prod.price_display_string, 'Rp125.000');
    assert.equal(prod.retailer_id, 'SKU1'); assert.equal(prod.thumbnail.width, 300);
    assert.equal(post.caption, 'cap'); assert.equal(post.likes, 5);
    assert.equal(reel.is_verified, undefined); assert.equal(reel.likes_count, undefined);
    assert.equal(reel.reel_source, undefined);
    assert.equal(reel2.is_verified, true); assert.equal(reel2.likes_count, 9);
});

test('P2 markdown suggest/tip/video/product/image/tabel/code/citation/latex', () => {
    const md = ['hai [](https://e.com/sumber) [situs](https://e.com)',
        '```js\nx=1\n```', '| A | B |\n|---|---|\n| 1 | 2 |',
        '![alt](https://e.com/i.jpg)', '$$x^2$$',
        ':::suggest\nlagi\ndetail\n:::', ':::tip\ntips singkat\n:::',
        ':::video\ntitle: V\nurl: https://e.com/v.mp4\nthumb: https://e.com/t.jpg\n:::',
        ':::product\ntitle: P\nprice: 1000\nimage: https://e.com/p.jpg\n:::',
        ':::image\nurl: https://e.com/a.jpg\ncaption: cap\n:::'].join('\n\n');
    const blocks = parseRichMarkdown(md);
    assert.deepEqual(blocks.map(b => b.type),
        ['text', 'code', 'table', 'image', 'latex', 'suggestions', 'tip', 'video', 'product', 'image']);
    assert.equal(blocks[0].citations[0].url, 'https://e.com/sumber');
    assert.ok(buildAiRichPayload(blocks));
});

test('P3 direct field97 + encoding json opt-in, default wrapped base64', () => {
    const def = buildAiRichPayload([{ type: 'text', text: 'x' }]);
    assert.ok(def.botForwardedMessage); assert.equal(def.richResponseMessage, undefined);
    assert.doesNotMatch(rich(def).unifiedResponse.data, /^\{/);
    const direct = buildAiRichPayload([{ type: 'text', text: 'x' }],
        { direct: true, unifiedEncoding: 'json' });
    assert.equal(direct.botForwardedMessage, undefined);
    assert.match(direct.richResponseMessage.unifiedResponse.data, /^\{/);
    assert.throws(() => buildAiRichPayload([{ type: 'text', text: 'x' }], { unifiedEncoding: 'zip' }));
});

test('P3 live edit builder addSection/addSubmessage/insertAt/replace/sendEdit', async () => {
    const sent = [];
    const sock = { relayMessage: async (jid, payload, opts) => sent.push({ jid, payload, opts }) };
    const b = createAiRichBuilder();
    b.add({ type: 'text', text: 'awal' }).insertAt(0, { type: 'tip', text: 'dulu' })
        .replace(1, { type: 'text', text: 'diganti' })
        .addSection({ __typename: 'GenAIUnifiedResponseSection',
            view_model: { __typename: 'GenAISingleLayoutViewModel',
                primitive: { __typename: 'GenAIMetadataTextPrimitive', text: 'extra' } } })
        .addSubmessage({ messageType: 2, messageText: 'extra' });
    const first = await b.send(sock, '1@s.whatsapp.net');
    assert.match(first.messageId, /^3EB0/);
    b.replace(1, { type: 'text', text: 'hasil edit' });
    await b.sendEdit(sock, '1@s.whatsapp.net', first.key);
    const edit = sent[1].payload.protocolMessage;
    assert.equal(edit.type, 14); assert.equal(edit.key.id, first.messageId);
    assert.match(JSON.stringify(unified(edit.editedMessage)), /hasil edit/);
    assert.throws(() => b.replace(99, { type: 'text', text: 'x' }));
});
