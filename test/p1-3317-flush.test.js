import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { makeSocket } from '../lib/Socket/socket.js'

// hold the upgrade open so the socket neither opens nor errors during the test
const server = createServer()
server.on('upgrade', () => {})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const { port } = server.address()

// Upstream WhiskeySockets/Baileys #3317: events buffered for the offline
// batch were already acked, so ending the socket must flush them before
// reporting close instead of dropping them.
const logger = { level: 'silent', debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this } }
const tick = () => new Promise(r => setImmediate(r))

const setup = () => makeSocket({
    waWebSocketUrl: `ws://127.0.0.1:${port}/ws/chat`,
    connectTimeoutMs: 60_000,
    keepAliveIntervalMs: 60_000,
    defaultQueryTimeoutMs: 100,
    browser: ['Yowtech', 'Chrome', '1'],
    logger,
    printQRInTerminal: false,
    shouldSyncHistoryMessage: () => true,
    transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
    auth: {
        creds: { me: { id: '15550000001:1@s.whatsapp.net', name: 'me' } },
        keys: { get: async () => ({}), set: async () => {}, clear: async () => {} }
    },
    makeSignalRepository: () => ({ close() {}, lidMapping: { storeLIDPNMappings: async () => {} } })
})

test('buffered events are delivered before close when the socket ends', async () => {
    const sock = setup()
    const received = []
    sock.ev.on('messages.upsert', ({ messages }) => received.push(...messages.map(m => m.key.id)))
    sock.ev.on('connection.update', ({ connection }) => { if (connection === 'close') received.push('close') })
    await tick() // initial buffer starts
    sock.ev.emit('messages.upsert', {
        messages: [{ key: { remoteJid: '15550000002@s.whatsapp.net', id: 'BUFFERED', fromMe: false } }],
        type: 'notify'
    })
    assert.deepEqual(received, [])
    await sock.end(new Error('test end'))
    assert.deepEqual(received, ['BUFFERED', 'close'])
})

test('a throwing listener does not hide the close', async () => {
    const sock = setup()
    const received = []
    sock.ev.on('messages.upsert', ({ messages }) => {
        received.push(...messages.map(m => m.key.id))
        throw new Error('listener failed')
    })
    sock.ev.on('connection.update', ({ connection }) => { if (connection === 'close') received.push('close') })
    await tick()
    sock.ev.emit('messages.upsert', {
        messages: [{ key: { remoteJid: '15550000002@s.whatsapp.net', id: 'BUFFERED', fromMe: false } }],
        type: 'notify'
    })
    await sock.end(new Error('test end'))
    assert.deepEqual(received, ['BUFFERED', 'close'])
})

test.after(() => server.close())
