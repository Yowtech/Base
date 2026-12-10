import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { proto } from '../WAProto/index.js'
import { MessageRetryManager } from '../lib/Utils/message-retry-manager.js'
import { makeOfflineNodeProcessor } from '../lib/Utils/offline-node-processor.js'
import { makeOrderedDictionary } from '../lib/Store/make-ordered-dictionary.js'
import { ObjectRepository } from '../lib/Store/object-repository.js'
import { makeEventBuffer } from '../lib/Utils/event-buffer.js'
import { makeInMemoryStore } from '../lib/Store/make-in-memory-store.js'
import { processHistoryMessage } from '../lib/Utils/history.js'
import processMessage from '../lib/Utils/process-message.js'

const logger = { debug() {}, warn() {}, error() {}, info() {}, trace() {}, child() { return this } }

test('retry cache only stores outgoing messages and counters are identity-bound', () => {
    const manager = new MessageRetryManager(logger, 2)
    assert.equal(manager.addRecentMessage('123@g.us', 'A', { conversation: 'incoming' }, { fromMe: false, participant: '111@s.whatsapp.net' }), false)
    assert.equal(manager.getRecentMessage('123@g.us', 'A', { fromMe: true }), undefined)
    assert.equal(manager.addRecentMessage('123@g.us', 'A', { conversation: 'outgoing' }, { fromMe: true, participant: '999:2@s.whatsapp.net' }), true)
    assert.equal(manager.getRecentMessage('123@g.us', 'A', { fromMe: true, participant: '999@s.whatsapp.net' }).message.conversation, 'outgoing')
    assert.equal(manager.getRecentMessage('123@g.us', 'A', { fromMe: true, participant: '111@s.whatsapp.net' }), undefined)

    const first = { remoteJid: '123@g.us', id: 'A', participant: '111@s.whatsapp.net' }
    const second = { remoteJid: '123@g.us', id: 'A', participant: '222@s.whatsapp.net' }
    assert.equal(manager.incrementRetryCount(first), 1)
    assert.equal(manager.incrementRetryCount(second), 1)
    assert.equal(manager.incrementRetryCount(first), 2)
    manager.markRetryFailed(first)
    assert.equal(manager.hasExceededMaxRetries(first), true)
    assert.equal(manager.sessionRecreateHistory.max, 1024)
    assert.equal(manager.retryCounters.max, 4096)
})

test('session recreation is rate limited per JID', () => {
    const manager = new MessageRetryManager(logger, 5)
    assert.equal(manager.shouldRecreateSession('111@s.whatsapp.net', true, 7).recreate, true)
    assert.equal(manager.shouldRecreateSession('111@s.whatsapp.net', true, 7).recreate, false)
})

test('offline processor is bounded and drops when websocket is closed', async () => {
    let open = true
    const seen = []
    const processor = makeOfflineNodeProcessor(new Map([
        ['message', async node => { seen.push(node.id); await new Promise(resolve => setTimeout(resolve, 5)) }]
    ]), {
        isWsOpen: () => open,
        onUnexpectedError(error) { seen.push(error.message) },
        yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve))
    }, 10, { maxQueueSize: 2, maxAgeMs: 1000 })
    assert.equal(processor.enqueue('message', { id: 1 }), true)
    assert.equal(processor.enqueue('message', { id: 2 }), true)
    assert.equal(processor.enqueue('message', { id: 3 }), false)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(seen.filter(item => typeof item === 'number'), [1, 2])
    open = false
    assert.equal(processor.enqueue('message', { id: 5 }), false)
})

test('ordered dictionary rebuilds index and handles proto-like ids', () => {
    const dict = makeOrderedDictionary(item => item.id, { maxSize: 2 })
    dict.fromJSON([{ id: '__proto__', value: 1 }, { id: 'b', value: 2 }])
    assert.equal(dict.get('__proto__').value, 1)
    assert.equal(dict.update({ id: 'b', value: 3 }), true)
    assert.equal(dict.get('b').value, 3)
    dict.upsert({ id: 'c', value: 4 }, 'append')
    assert.equal(dict.array.length, 2)
    const repo = new ObjectRepository({}, { maxSize: 2 })
    repo.upsertById('__proto__', { id: '__proto__' })
    assert.equal(repo.findById('__proto__').id, '__proto__')
})

test('event buffer distinguishes participants and merges group updates', () => {
    const ev = makeEventBuffer(logger, { maxBufferedItems: 100 })
    const events = []
    ev.process(map => events.push(map))
    ev.buffer()
    const base = { remoteJid: '123@g.us', id: 'same', fromMe: false }
    ev.emit('messages.upsert', { type: 'notify', messages: [
        { key: { ...base, participant: '111@s.whatsapp.net' }, message: { conversation: 'one' } },
        { key: { ...base, participant: '222@s.whatsapp.net' }, message: { conversation: 'two' } }
    ] })
    ev.emit('groups.update', [{ id: '123@g.us', subject: 'A' }])
    ev.emit('groups.update', [{ id: '123@g.us', desc: 'B' }])
    ev.emit('messages.delete', { all: true, jid: '999@g.us' })
    ev.flush()
    const map = Object.assign({}, ...events)
    assert.equal(map['messages.upsert'].messages.length, 2)
    assert.deepEqual(map['groups.update'], [{ id: '123@g.us', subject: 'A', desc: 'B' }])
    assert.deepEqual(map['messages.delete'], { all: true, jid: '999@g.us' })
})

test('store bind is idempotent, identity-aware, capped, and writes atomically', async () => {
    const store = makeInMemoryStore({ logger, maxContacts: 2, maxMessagesPerChat: 2, maxStoreFileBytes: 1024 * 1024 })
    const ev = new EventEmitter()
    const unbind = store.bind(ev)
    assert.equal(store.bind(ev), unbind)
    ev.emit('contacts.upsert', [{ id: '1@s.whatsapp.net' }, { id: '2@s.whatsapp.net' }, { id: '3@s.whatsapp.net' }])
    assert.equal(Object.keys(store.contacts).length, 2)
    const key = participant => ({ remoteJid: '123@g.us', id: 'same', fromMe: false, participant })
    ev.emit('messages.upsert', { type: 'notify', messages: [
        { key: key('111@s.whatsapp.net'), message: { conversation: 'one' }, messageTimestamp: 1 },
        { key: key('222@s.whatsapp.net'), message: { conversation: 'two' }, messageTimestamp: 2 }
    ] })
    ev.emit('messages.delete', { keys: [key('111@s.whatsapp.net')] })
    assert.equal(store.messages['123@g.us'].array.length, 1)
    assert.equal(store.messages['123@g.us'].array[0].key.participant, '222@s.whatsapp.net')
    unbind()
    ev.emit('contacts.upsert', [{ id: '4@s.whatsapp.net' }])
    assert.equal(store.contacts['4@s.whatsapp.net'], undefined)

    const dir = mkdtempSync(join(tmpdir(), 'yowtech-store-'))
    const file = join(dir, 'store.json')
    store.writeToFile(file)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const limited = makeInMemoryStore({ logger, maxStoreFileBytes: 1024 })
    writeFileSync(file, 'x'.repeat(2048))
    assert.throws(() => limited.readFromFile(file), /size limit/)
})

test('history processing caps and dedupes mappings', () => {
    const mappings = Array.from({ length: 5 }, () => ({ lidJid: '111@lid', pnJid: '222@s.whatsapp.net' }))
    const result = processHistoryMessage({
        syncType: proto.HistorySync.HistorySyncType.PUSH_NAME,
        phoneNumberToLidMappings: mappings,
        pushnames: [{ id: '222@s.whatsapp.net', pushname: 'Name' }],
        pastParticipants: []
    }, logger)
    assert.equal(result.lidPnMappings.length, 1)
})

test('processMessage drops unverified revoke and malformed group stub does not crash', async () => {
    const emitted = []
    const base = {
        ev: { emit: (event, data) => emitted.push([event, data]) },
        creds: { me: { id: '999@s.whatsapp.net', lid: '888@lid' }, accountSettings: {} },
        signalRepository: { lidMapping: { storeLIDPNMappings: async () => {}, getPNForLID: async () => undefined }, migrateSession: async () => {} },
        keyStore: { get: async () => ({}), set: async () => {}, transaction: async fn => fn() },
        logger,
        options: {},
        shouldProcessHistoryMsg: false,
        placeholderResendCache: { get: async () => undefined, del: async () => {} },
        getMessage: async () => ({ key: { remoteJid: '123@g.us', id: 'target', fromMe: false, participant: '222@s.whatsapp.net' } })
    }
    await processMessage({
        key: { remoteJid: '123@g.us', id: 'revoke', fromMe: false, participant: '111@s.whatsapp.net' },
        message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { remoteJid: '123@g.us', id: 'target', fromMe: false, participant: '222@s.whatsapp.net' } } },
        messageTimestamp: 1
    }, base)
    assert.equal(emitted.some(([event]) => event === 'messages.update'), false)

    await processMessage({
        key: { remoteJid: '123@g.us', id: 'stub', fromMe: false, participant: '111@s.whatsapp.net' },
        messageStubType: 27,
        messageStubParameters: ['not-json', JSON.stringify({ id: '222@s.whatsapp.net', phoneNumber: '222@s.whatsapp.net' })],
        messageTimestamp: 1
    }, base)
})
