import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '../WAProto/index.js';
import {
    A2UI,
    buildBloksWidget,
    generateWAMessageContent,
    shouldIncludeBizBinaryNode
} from '../lib/index.js';
import { getBizBinaryNode } from '../lib/WABinary/generic-utils.js';

const roundtrip = (message) =>
    proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());

test('buildBloksWidget accepts string, data object, explicit widget and A2UI builder', () => {
    assert.deepEqual(buildBloksWidget('{"a":1}', { uuid: 'u1' }),
        { uuid: 'u1', data: '{"a":1}', type: 'im_a2ui' });
    assert.deepEqual(buildBloksWidget({ type: 'list_card', items: [] }, { uuid: 'u2', fallback: 'fb' }),
        { uuid: 'u2', data: '{"type":"list_card","items":[]}', type: 'im_a2ui', fallback: 'fb' });
    assert.deepEqual(buildBloksWidget({ uuid: 'u3', data: { a: 1 }, type: 'custom_type' }),
        { uuid: 'u3', data: '{"a":1}', type: 'custom_type' });
    const ui = new A2UI();
    ui.root([ui.text('halo')]);
    const built = buildBloksWidget(ui);
    assert.equal(built.type, 'im_a2ui');
    assert.equal(JSON.parse(built.data).createSurface.components[0].id, 'root');
    assert.throws(() => buildBloksWidget(''), TypeError);
    assert.throws(() => buildBloksWidget({ data: 'x', type: 'Bad Type' }), TypeError);
    assert.throws(() => buildBloksWidget('x'.repeat(64 * 1024 + 1)), RangeError);
});

test('bloksWidget content key lands on InteractiveMessage field 8 and round-trips', async () => {
    const generated = await generateWAMessageContent({
        text: 'Katalog',
        footer: 'footer',
        bloksWidget: { uuid: 'widget-9', data: { type: 'list_card', items: [] }, fallback: 'Buka katalog' }
    }, {});
    const decoded = roundtrip(generated);
    assert.equal(decoded.interactiveMessage.body.text, 'Katalog');
    assert.equal(decoded.interactiveMessage.bloksWidget.uuid, 'widget-9');
    assert.equal(decoded.interactiveMessage.bloksWidget.fallback, 'Buka katalog');
    assert.equal(JSON.parse(decoded.interactiveMessage.bloksWidget.data).type, 'list_card');
    assert.equal(shouldIncludeBizBinaryNode(generated), true);
    assert.equal(getBizBinaryNode(generated).tag, 'biz');
});

test('bloksWidget is preserved beside nativeFlow buttons', async () => {
    const generated = await generateWAMessageContent({
        text: 'Pilih',
        nativeFlow: [{ id: 'a', text: 'A' }],
        bloksWidget: '{"x":1}'
    }, {});
    const decoded = roundtrip(generated);
    assert.equal(decoded.interactiveMessage.nativeFlowMessage.buttons[0].name, 'quick_reply');
    assert.equal(decoded.interactiveMessage.bloksWidget.data, '{"x":1}');
});

test('bloksWidget rejects legacy buttons and media mixing', async () => {
    await assert.rejects(
        () => generateWAMessageContent({ bloksWidget: '{}', buttons: [{ id: 'a', text: 'A' }] }, {}),
        /nativeFlow/
    );
    await assert.rejects(
        () => generateWAMessageContent({ bloksWidget: '{}', image: Buffer.from([1]) }, {}),
        /cannot be combined/
    );
});
