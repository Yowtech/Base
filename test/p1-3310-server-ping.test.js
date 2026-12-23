import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { makeSocket } from '../lib/Socket/socket.js'

// Upstream WhiskeySockets/Baileys #3310: answer server-initiated
// urn:xmpp:ping iq-get stanzas, ignore other types.
const server = createServer()
server.on('upgrade', () => {})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
test.after(() => server.close())

test('server ping handler replies to iq get and ignores result', async () => {
    const warns = []
    const logger = {
        level: 'silent', debug() {}, info() {}, trace() {}, error() {},
        warn(obj, msg) { warns.push([obj, msg]) },
        child() { return this }
    }
    const sock = makeSocket({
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
    try {
        assert.equal(sock.ws.listenerCount('CB:iq,xmlns:urn:xmpp:ping'), 1)
        // socket not open: a get ping attempts a reply and logs the failure
        // with the ping id; a result stanza is ignored silently
        sock.ws.emit('CB:iq,xmlns:urn:xmpp:ping', { tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result', id: 'ignored' } })
        sock.ws.emit('CB:iq,xmlns:urn:xmpp:ping', { tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'get', id: 'server-ping-42' } })
        await new Promise(r => setTimeout(r, 50))
        assert.equal(warns.length, 1)
        assert.equal(warns[0][0].id, 'server-ping-42')
        assert.match(warns[0][1], /failed to reply to server ping/)
    } finally {
        await sock.end(new Error('test end'))
    }
})
