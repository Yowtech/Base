import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { WebSocketClient } from '../lib/Socket/Client/websocket.js'

// Upstream WhiskeySockets/Baileys #3316: close() must not stall ~30s on a
// half-open peer; terminate after a short grace window.
class FakeSocket extends EventEmitter {
    constructor({ answerClose = true } = {}) {
        super()
        this.readyState = 1 // OPEN
        this.answerClose = answerClose
        this.terminateCalls = 0
        this.closeCalls = 0
    }
    close() {
        this.closeCalls += 1
        if (this.answerClose) {
            this.readyState = 3
            this.emit('close')
        }
    }
    terminate() {
        this.terminateCalls += 1
        this.readyState = 3
        this.emit('close')
    }
}

const clientWith = socket => {
    const client = new WebSocketClient('ws://unused.invalid', { connectTimeoutMs: 20 })
    client.socket = socket
    return client
}

test('close resolves immediately when the peer answers the close frame', async () => {
    const socket = new FakeSocket()
    const client = clientWith(socket)
    await client.close()
    assert.equal(socket.closeCalls, 1)
    assert.equal(socket.terminateCalls, 0)
    assert.equal(client.socket, null)
})

test('close terminates a peer that never answers, within the grace window', async () => {
    const socket = new FakeSocket({ answerClose: false })
    const client = clientWith(socket)
    const started = Date.now()
    await client.close()
    const elapsed = Date.now() - started
    assert.equal(socket.terminateCalls, 1)
    assert.ok(elapsed >= 1_900 && elapsed < 4_000, `elapsed ${elapsed}ms`)
    assert.equal(client.socket, null)
    assert.equal(client.isClosed, true)
})

test('send reports an error via callback when not connected', () => {
    const client = new WebSocketClient('ws://unused.invalid', { connectTimeoutMs: 20 })
    let err
    assert.equal(client.send(new Uint8Array([1]), e => { err = e }), false)
    assert.ok(err instanceof Error)
})
