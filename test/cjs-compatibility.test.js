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
