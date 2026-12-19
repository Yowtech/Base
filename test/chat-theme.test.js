import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '../WAProto/index.js';
import {
    buildChatThemeSetting,
    buildChatThemeMessage,
    setChatTheme,
    clearChatTheme,
    generateWAMessageContent
} from '../lib/index.js';

const roundtrip = (message) =>
    proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());

test('preset + stock theme survives proto round-trip as CHAT_THEME_SETTING', () => {
    const decoded = roundtrip(buildChatThemeMessage(
        { preset: 'preset-1', stock: { id: 'stock-1', dimLevel: 0.5 } },
        { timestampMs: 1700000000000 }
    ));
    assert.equal(decoded.protocolMessage.type, proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING);
    const setting = decoded.protocolMessage.chatThemeSetting;
    assert.equal(Number(setting.settingTimestampMs), 1700000000000);
    assert.equal(setting.colorSchemeId, 'preset-1');
    assert.equal(setting.stockImage.stockImageId, 'stock-1');
    assert.equal(setting.stockImage.dimLevel, 0.5);
});

test('default, solid, custom and clear variants', () => {
    assert.deepEqual(
        buildChatThemeSetting('default', { timestampMs: 1 }).defaultWallpaper,
        {}
    );
    assert.deepEqual(
        buildChatThemeSetting({ default: { doodle: false } }, { timestampMs: 1 }).defaultWallpaper,
        { isDoodleEnabled: false }
    );
    assert.deepEqual(
        buildChatThemeSetting({ solid: { light: '#ffffff', dark: '#000000' } }, { timestampMs: 1 }).solidColor,
        { colorLight: '#ffffff', colorDark: '#000000' }
    );
    const bytes = Buffer.alloc(32, 7);
    const custom = buildChatThemeSetting({
        custom: {
            directPath: '/v/t62.7118-24/example.enc',
            mediaKey: bytes.toString('base64'),
            fileEncSha256: bytes,
            fileSha256: bytes
        }
    }, { timestampMs: 1 });
    assert.equal(custom.customImage.mediaKey.length, 32);
    assert.deepEqual(buildChatThemeSetting('clear', { timestampMs: 1 }),
        { settingTimestampMs: 1, clearTheme: true });
    // Bare string is a preset id.
    assert.equal(buildChatThemeSetting('preset-9', { timestampMs: 1 }).colorSchemeId, 'preset-9');
});

test('invalid theme inputs are rejected', () => {
    assert.throws(() => buildChatThemeSetting({}), TypeError);
    assert.throws(() => buildChatThemeSetting({ clear: true, preset: 'x' }), TypeError);
    assert.throws(() => buildChatThemeSetting({ stock: 's', default: true }), TypeError);
    assert.throws(() => buildChatThemeSetting({ preset: 'bad id!' }), TypeError);
    assert.throws(() => buildChatThemeSetting({ stock: { id: 's', dimLevel: Number.NaN } }), TypeError);
    assert.throws(() => buildChatThemeSetting({ custom: { directPath: '/x' } }), TypeError);
});

test('setChatTheme/clearChatTheme relay protocol messages', async () => {
    const calls = [];
    const client = { relayMessage: async (...args) => calls.push(args) };
    await setChatTheme(client, '123@s.whatsapp.net', { stock: 'stock-2' }, { timestampMs: 42 });
    await clearChatTheme(client, '123-456@g.us', { timestampMs: 43 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0][1].protocolMessage.type, 34);
    assert.equal(calls[0][1].protocolMessage.chatThemeSetting.stockImage.stockImageId, 'stock-2');
    assert.equal(calls[1][1].protocolMessage.chatThemeSetting.clearTheme, true);
    await assert.rejects(() => setChatTheme(client, 'not-a-jid', 'default'), TypeError);
    await assert.rejects(() => setChatTheme({}, '123@s.whatsapp.net', 'default'), TypeError);
});

test('chatTheme content key generates a protocol message and rejects mixing', async () => {
    const generated = await generateWAMessageContent({ chatTheme: { preset: 'p', default: true } }, {});
    const decoded = roundtrip(generated);
    assert.equal(decoded.protocolMessage.chatThemeSetting.colorSchemeId, 'p');
    assert.ok(decoded.protocolMessage.chatThemeSetting.defaultWallpaper);
    await assert.rejects(
        () => generateWAMessageContent({ chatTheme: 'clear', text: 'hi' }, {}),
        /cannot be combined/
    );
});
