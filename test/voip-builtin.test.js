import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import * as voip from '../lib/Voip/index.js'
import { loadEngine } from '../lib/Voip/wasm.js'

test('yowtech/voip exports the call manager API', () => {
    assert.equal(typeof voip.createCallManager, 'function')
    assert.equal(typeof voip.CallManager, 'function')
    assert.equal(typeof voip.createNodeDatachannelDialer, 'function')
})

test('voip engine WASM is bundled and loads', async () => {
    const wasm = await stat(new URL('../lib/Voip/pkg/yowtech_voip_bg.wasm.gz.b64.0', import.meta.url))
    assert.ok(wasm.size > 100_000)
    const engine = await loadEngine()
    assert.equal(typeof engine.VoipEngine, 'function')
})

test('voip sources import Yowtech itself, never the baileys package', async () => {
    const dirs = ['../lib/Voip/', '../lib/Voip/relay/']
    for (const dir of dirs) {
        for (const name of await readdir(new URL(dir, import.meta.url))) {
            if (!name.endsWith('.js')) continue
            const text = await readFile(new URL(dir + name, import.meta.url), 'utf8')
            assert.ok(!/from\s+['"]baileys['"]/.test(text), `${name} still imports baileys`)
            assert.ok(!/baileys-voip/.test(text), `${name} still branded baileys-voip`)
        }
    }
    const host = await readFile(new URL('../lib/Voip/yowtech-host.js', import.meta.url), 'utf8')
    assert.match(host, /from '\.\.\/index\.js'/)
})

test('CallManager delegates createCallLink to the engine', async () => {
    const sock = {
        ev: new EventEmitter(),
        ws: new EventEmitter(),
        authState: { creds: { me: { id: '6281@s.whatsapp.net', lid: '123@lid' } } },
        signalRepository: { lidMapping: {} },
        getStatus: () => 'open',
        setCallStanzaHandler: () => {},
        onUnexpectedError: () => {},
        logger: undefined
    }
    const fakeEngine = {
        createCallLink: async (media) => ({ token: 'tok12345', url: `https://call.whatsapp.com/${media === 'video' ? 'video' : 'voice'}/tok12345` }),
        disconnect: () => {},
        destroy: () => {}
    }
    const manager = new voip.CallManager(sock, { dialRelay: async () => { throw new Error('no relay in test') } }, () => fakeEngine)
    const link = await manager.createCallLink('audio')
    assert.equal(link.url, 'https://call.whatsapp.com/voice/tok12345')
    await manager.destroy()
})
