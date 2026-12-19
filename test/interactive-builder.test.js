import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '../WAProto/index.js';
import {
    InteractiveBuilder,
    MessageBuilder,
    generateWAMessageContent,
    validateAlbumContent
} from '../lib/index.js';

const roundtrip = (message) =>
    proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this; } };

test('fluent Button builder produces nativeFlow content that generates', async () => {
    const content = new InteractiveBuilder()
        .body('Pilih menu')
        .quickReply('menu', 'Menu')
        .urlButton('Website', 'https://example.com')
        .copyButton('Salin kode', 'ABC123')
        .footer('footer')
        .build();
    assert.equal(content.nativeFlow.length, 3);
    const decoded = roundtrip(await generateWAMessageContent(content, {}));
    const names = decoded.interactiveMessage.nativeFlowMessage.buttons.map((b) => b.name);
    assert.deepEqual(names, ['quick_reply', 'cta_url', 'cta_copy']);
    assert.equal(decoded.interactiveMessage.body.text, 'Pilih menu');
});

test('buttons without body still generate (no header crash)', async () => {
    const content = InteractiveBuilder.buttons(undefined, [{ id: 'a', text: 'A' }]).build();
    const decoded = roundtrip(await generateWAMessageContent(content, {}));
    assert.equal(decoded.interactiveMessage.nativeFlowMessage.buttons.length, 1);
});

test('fluent Carousel builder produces cards content that generates', async () => {
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const content = InteractiveBuilder.carousel([
        { image, caption: 'Kartu 1', footer: 'f1', buttons: [{ id: 'buy1', text: 'Beli' }] },
        { image, caption: 'Kartu 2', buttons: [{ url: 'https://example.com', text: 'Lihat' }] }
    ], 'Katalog').build();
    const generated = await generateWAMessageContent(content, {
        logger: silentLogger,
        upload: async () => ({ url: 'https://example.com/x.jpg', directPath: '/x.jpg' })
    });
    const decoded = roundtrip(generated);
    assert.equal(decoded.interactiveMessage.carouselMessage.cards.length, 2);
    assert.equal(decoded.interactiveMessage.carouselMessage.cards[0].body.text, 'Kartu 1');
    assert.equal(
        decoded.interactiveMessage.carouselMessage.cards[1].nativeFlowMessage.buttons[0].name,
        'cta_url'
    );
});

test('fluent AIRich builder produces rich content that generates', async () => {
    const content = InteractiveBuilder.aiRich({ headerText: 'Judul', code: 'const x = 1' }).build();
    const decoded = roundtrip(await generateWAMessageContent(content, {}));
    const rich = decoded.botForwardedMessage.message.richResponseMessage;
    assert.equal(rich.submessages.length, 2);
    assert.throws(() => new InteractiveBuilder().aiRich({}), TypeError);
    assert.throws(
        () => new InteractiveBuilder().quickReply('a', 'A').aiRich({ headerText: 'x' }).build(),
        /tidak dapat digabung/
    );
});

test('builder validation and MessageBuilder coexistence', async () => {
    assert.throws(() => new InteractiveBuilder().build(), TypeError);
    assert.throws(() => new InteractiveBuilder().button({ text: 'tanpa aksi' }), TypeError);
    assert.throws(() => new InteractiveBuilder().urlButton('x', 'http://example.com'), TypeError);
    assert.throws(() => new InteractiveBuilder().card({ caption: 'tanpa media' }), TypeError);
    // Content from InteractiveBuilder passes the pipeline MessageBuilder.
    const content = new InteractiveBuilder().body('halo').quickReply('a', 'A').build();
    const ctx = await new MessageBuilder().build('123@s.whatsapp.net', content);
    assert.equal(ctx.content.nativeFlow.length, 1);
});

test('album prevalidation rejects invalid items before parent generation', async () => {
    assert.deepEqual(
        validateAlbumContent([{ image: Buffer.from([1]) }, { video: { url: 'https://example.com/v.mp4' }, caption: 'c' }]),
        { imageCount: 1, videoCount: 1 }
    );
    assert.throws(() => validateAlbumContent([{ image: Buffer.from([1]) }]), /Minimum provide 2/);
    assert.throws(
        () => validateAlbumContent([{ image: Buffer.from([1]) }, { image: Buffer.from([2]) }, { text: 'bukan media' }]),
        /index 2/
    );
    assert.throws(
        () => validateAlbumContent([{ image: Buffer.from([1]), video: Buffer.from([2]) }, { image: Buffer.from([3]) }]),
        /exactly one/
    );
    assert.throws(
        () => validateAlbumContent([{ image: {} }, { image: Buffer.from([3]) }]),
        /media must be/
    );
    // generateWAMessageContent (parent albumMessage) also fails fast.
    await assert.rejects(
        () => generateWAMessageContent({ album: [{ image: Buffer.from([1]) }, { document: Buffer.from([2]) }] }, {}),
        /index 1/
    );
    const parent = await generateWAMessageContent(
        { album: [{ image: Buffer.from([1]) }, { video: Buffer.from([2]) }] }, {}
    );
    assert.equal(Number(parent.albumMessage.expectedImageCount), 1);
    assert.equal(Number(parent.albumMessage.expectedVideoCount), 1);
});
