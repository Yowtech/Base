import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { makeWASocket as makeWASocketEsm } from 'yowtech'

const require = createRequire(import.meta.url)

test('package root exposes a synchronous CommonJS entrypoint', () => {
    const baileys = require('yowtech')

    assert.equal(typeof baileys.makeWASocket, 'function')
    assert.equal(typeof baileys.useMultiFileAuthState, 'function')
    assert.equal(typeof baileys.downloadContentFromMessage, 'function')
    assert.equal(typeof baileys.default, 'function')
    assert.equal(typeof makeWASocketEsm, 'function')
})

test('CJS and ESM export surfaces are identical, including additive helpers', async () => {
    const esm = await import('yowtech')
    const cjs = require('yowtech')
    assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort())
    for (const name of ['setChatTheme', 'clearChatTheme', 'buildChatThemeSetting', 'buildBloksWidget', 'InteractiveBuilder', 'validateAlbumContent']) {
        assert.equal(typeof cjs[name], 'function', name)
        assert.equal(typeof esm[name], 'function', name)
    }
})

test('CJS bloksWidget and chat theme survive proto round-trip', () => {
    const cjs = require('yowtech')
    const widget = cjs.buildBloksWidget({ uuid: 'cjs-1', data: { type: 'list_card' }, fallback: 'fb' })
    const message = cjs.proto.Message.fromObject({
        interactiveMessage: { body: { text: 'hi' }, bloksWidget: widget }
    })
    const decoded = cjs.proto.Message.decode(cjs.proto.Message.encode(message).finish())
    assert.equal(decoded.interactiveMessage.bloksWidget.uuid, 'cjs-1')
    assert.equal(decoded.interactiveMessage.bloksWidget.fallback, 'fb')
    const theme = cjs.buildChatThemeMessage({ preset: 'p1', stock: 's1' }, { timestampMs: 42 })
    const themeDecoded = cjs.proto.Message.decode(
        cjs.proto.Message.encode(cjs.proto.Message.fromObject(theme)).finish()
    )
    assert.equal(themeDecoded.protocolMessage.chatThemeSetting.colorSchemeId, 'p1')
    assert.equal(themeDecoded.protocolMessage.chatThemeSetting.stockImage.stockImageId, 's1')
})
