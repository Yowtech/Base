import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import { makeInMemoryStore } from '../lib/Store/make-in-memory-store.js'

const GROUP = '120363000000000000@g.us'
const LID = '123456789012345@lid'
const PN = '6281234567890@s.whatsapp.net'
const fakeSock = () => ({
    ev: new EventEmitter(),
    user: { id: '628999888777:3@s.whatsapp.net', lid: '555444333222111@lid' },
    async sendMessage() { return { key: { id: 'sent1' } } }
})
const participantEvent = action => ({
    id: GROUP,
    author: PN,
    participants: [{ id: LID, phoneNumber: PN, admin: action === 'promote' ? 'admin' : null }],
    action
})

test('deadEvent default OFF: emit untouched, external listener receives', () => {
    const sock = fakeSock()
    const originalEmit = sock.ev.emit
    installYowtechCompatibility(sock, {})
    assert.equal(sock.ev.emit, originalEmit)
    assert.deepEqual(sock.yowtech.deadEvent(), { active: false, suppressed: 0 })
    const seen = []
    sock.ev.on('group-participants.update', e => seen.push(e.action))
    sock.ev.emit('group-participants.update', participantEvent('promote'))
    assert.deepEqual(seen, ['promote'])
    sock.yowtech.dispose()
})

test('deadEvent ON suppresses SC listeners, internal solver/store/autolog keep receiving; toggle OFF resumes', async () => {
    const sock = fakeSock()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yowtech-deadevent-'))
    installYowtechCompatibility(sock, {
        cubeSolver: true,
        autoLogMessagesV2Action: { dir: path.join(dir, 'actions'), flushMs: 10 }
    })
    const store = makeInMemoryStore({ logger: { debug() {}, warn() {}, error() {}, child() { return this } } })
    store.bind(sock.ev)
    // Seed store group metadata so participant updates have somewhere to land.
    store.groupMetadata[GROUP] = { id: GROUP, subject: 'Tes', participants: [{ id: LID, phoneNumber: PN, admin: null }] }

    const seen = []
    sock.ev.on('group-participants.update', e => seen.push(e.action))

    // OFF: external receives.
    sock.ev.emit('group-participants.update', participantEvent('add'))
    assert.deepEqual(seen, ['add'])

    // ON via runtime toggle: external silent for every participant action.
    assert.deepEqual(sock.yowtech.deadEvent(true), { active: true, suppressed: 0 })
    for (const action of ['add', 'remove', 'promote', 'demote']) {
        sock.ev.emit('group-participants.update', participantEvent(action))
    }
    assert.deepEqual(seen, ['add'])
    assert.equal(sock.yowtech.deadEvent().suppressed, 4)

    // Internal CubeSolver still learned the LID<->number pair.
    assert.equal(sock.yowtech.cubeSolver.numberFor(LID), '6281234567890')
    // Internal store still applied events while dead: the suppressed
    // 'remove' already deleted the participant from store metadata.
    assert.equal(store.groupMetadata[GROUP].participants.length, 0)
    sock.ev.emit('group-participants.update', participantEvent('add'))
    sock.ev.emit('group-participants.update', participantEvent('promote'))
    assert.deepEqual(seen, ['add'])
    const metadata = store.groupMetadata[GROUP]
    assert.equal(metadata.participants.find(p => p.id === LID)?.admin, 'admin')

    // Other events are not suppressed.
    const upserts = []
    sock.ev.on('messages.upsert', e => upserts.push(e))
    sock.ev.emit('messages.upsert', { messages: [], type: 'notify' })
    assert.equal(upserts.length, 1)

    // Toggle back OFF: external receives again.
    assert.equal(sock.yowtech.deadEvent(false).active, false)
    sock.ev.emit('group-participants.update', participantEvent('demote'))
    assert.deepEqual(seen, ['add', 'demote'])

    // AutoLog V2 recorded participant actions even while deadEvent was on.
    await sock.yowtech.autoLogMessagesV2Action(false)
    const logFile = path.join(dir, 'actions', 'group', '120363000000000000.txt')
    const log = fs.readFileSync(logFile, 'utf8')
    assert.match(log, /group-participants|promote/)
    sock.yowtech.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
})

test('deadEvent via yowtechCompat option starts active; dispose restores emit', () => {
    const sock = fakeSock()
    const originalEmit = sock.ev.emit
    installYowtechCompatibility(sock, { deadEvent: true })
    assert.equal(sock.yowtech.deadEvent().active, true)
    const seen = []
    sock.ev.on('group-participants.update', e => seen.push(e.action))
    sock.ev.emit('group-participants.update', participantEvent('promote'))
    assert.deepEqual(seen, [])
    assert.equal(sock.yowtech.deadEvent().suppressed, 1)
    assert.throws(() => sock.yowtech.deadEvent('on'), TypeError)
    sock.yowtech.dispose()
    assert.equal(sock.ev.emit, originalEmit)
    sock.ev.emit('group-participants.update', participantEvent('promote'))
    assert.deepEqual(seen, ['promote'])
})
