import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createCubeSolver } from '../lib/Utils/cubesolver.js'
import { createCubeLens } from '../lib/Utils/cubelens.js'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'

const LID = '123456789012345@lid'
const PN = '6281234567890@s.whatsapp.net'
const raw = (key, message) => ({ key, pushName: 'Dev', messageTimestamp: 1797840000, message })
const fakeSock = () => ({
    ev: new EventEmitter(),
    user: { id: '628999888777:3@s.whatsapp.net', lid: '555444333222111@lid' },
    sent: [],
    async sendMessage(chat, content, options) {
        this.sent.push({ chat, content, options })
        return { key: { id: 'sent1', remoteJid: chat } }
    }
})

test('CubeSolver learns validated pair, resolves both ways + mentions', () => {
    const solver = createCubeSolver()
    assert.equal(solver.learn(LID, PN), true)
    assert.equal(solver.numberFor(LID), '6281234567890')
    assert.equal(solver.numberFor('123456789012345:9@lid'), '6281234567890')
    assert.equal(solver.phoneJidFor(LID), PN)
    assert.equal(solver.lidJidFor(PN), LID)
    assert.equal(solver.lidJidFor('6281234567890'), LID)
    assert.equal(solver.mentionJid(LID), PN)
    assert.equal(solver.mentionJid(PN, { prefer: 'lid' }), LID)
    assert.deepEqual(solver.mentions([LID, PN, '628111222333@s.whatsapp.net']),
        [PN, '628111222333@s.whatsapp.net'])
    assert.equal(solver.numberFor('999888777666555@lid'), null)
})

test('CubeSolver anti-poison: invalid pairs and conflicts refused', () => {
    const solver = createCubeSolver()
    assert.equal(solver.learn('120363@g.us', PN), false)
    assert.equal(solver.learn(LID, 'bukan-nomor'), false)
    assert.equal(solver.learn(LID, '123@s.whatsapp.net'), false) // phone too short
    assert.equal(solver.learn(LID, '6281234567890@newsletter'), false)
    assert.equal(solver.learn(PN, '628999888777@s.whatsapp.net'), false) // same side
    assert.equal(solver.learn(LID, PN), true)
    // Conflict: same LID, different number must not overwrite (trust first).
    assert.equal(solver.learn(LID, '628999888777@s.whatsapp.net'), false)
    assert.equal(solver.numberFor(LID), '6281234567890')
    assert.equal(solver.stats().conflicts, 1)
    // Sender-controlled content is never a learning source.
    const poison = raw(
        { remoteJid: '120363@g.us', participant: '999888777666555@lid', id: 'P1' },
        { extendedTextMessage: { text: 'x', contextInfo: { participant: '999888777666555@lid', participantAlt: '628999888777@s.whatsapp.net', mentionedJid: [PN] } } }
    )
    assert.equal(solver.learnFromMessage(poison), 0)
    assert.equal(solver.numberFor('999888777666555@lid'), null)
})

test('CubeSolver bounded LRU + TTL + restore validation', () => {
    let at = 1000
    const solver = createCubeSolver({ maxEntries: 2, ttlMs: 100, now: () => at })
    solver.learn('111111111111111@lid', '6281111111111@s.whatsapp.net')
    solver.learn('222222222222222@lid', '6282222222222@s.whatsapp.net')
    solver.learn('333333333333333@lid', '6283333333333@s.whatsapp.net')
    assert.equal(solver.stats().entries, 2)
    assert.equal(solver.numberFor('111111111111111@lid'), null) // evicted oldest
    at += 101
    assert.equal(solver.numberFor('333333333333333@lid'), null) // expired
    const snap = createCubeSolver()
    assert.equal(snap.restore([[LID, PN], ['jahat@g.us', PN], [LID, '628999888777@s.whatsapp.net']]), 1)
    assert.equal(snap.numberFor(LID), '6281234567890')
    assert.deepEqual(snap.entries(), [[LID, PN]])
})

test('CubeLens + CubeSolver: LID-only sender resolves to 62 number, no fetch', async () => {
    const solver = createCubeSolver()
    const lens = createCubeLens(fakeSock(), { solver, owners: ['6281234567890'] })
    // Paired message teaches the map.
    const paired = await lens(raw(
        { remoteJid: '120363@g.us', participant: LID, participantAlt: PN, id: 'G1', addressingMode: 'lid' },
        { conversation: 'halo' }
    ))
    assert.equal(paired.number, '6281234567890')
    // Later LID-only message: number still 62..., owner check works,
    // mentions and quoted LIDs resolve too.
    const lidOnly = await lens(raw(
        { remoteJid: '120363@g.us', participant: LID, id: 'G2', addressingMode: 'lid' },
        {
            extendedTextMessage: {
                text: '.menu @x',
                contextInfo: {
                    mentionedJid: [LID],
                    stanzaId: 'Q1',
                    participant: LID,
                    quotedMessage: { conversation: 'lama' }
                }
            }
        }
    ))
    assert.equal(lidOnly.sender, LID)
    assert.equal(lidOnly.number, '6281234567890')
    assert.equal(lidOnly.phone, '6281234567890')
    assert.equal(lidOnly.senderAlt, PN)
    assert.equal(lidOnly.isOwner, true)
    assert.deepEqual(lidOnly.mentionedNumber, ['6281234567890'])
    assert.equal(lidOnly.quoted.number, '6281234567890')
    // Without solver, behavior is unchanged (number falls back to LID).
    const plain = await createCubeLens(fakeSock())(raw(
        { remoteJid: '120363@g.us', participant: LID, id: 'G3' },
        { conversation: 'x' }
    ))
    assert.equal(plain.number, '123456789012345')
    assert.equal(plain.phone, null)
})

test('CubeSolver compat: default OFF no listener; enabled learns + resolves', async () => {
    const off = fakeSock()
    installYowtechCompatibility(off)
    const before = off.ev.listenerCount('messages.upsert')
    off.ev.emit('messages.upsert', { type: 'notify', messages: [raw(
        { remoteJid: '120363@g.us', participant: LID, participantAlt: PN, id: 'A1' },
        { conversation: 'x' }
    )] })
    const mOff = await off.yowtech.cubeLens(raw(
        { remoteJid: '120363@g.us', participant: LID, id: 'A2' },
        { conversation: 'x' }
    ))
    assert.equal(mOff.number, '123456789012345') // solver off: unchanged
    off.yowtech.dispose()

    const on = fakeSock()
    installYowtechCompatibility(on, { cubeSolver: true })
    assert.ok(on.ev.listenerCount('messages.upsert') > before)
    on.ev.emit('messages.upsert', { type: 'notify', messages: [raw(
        { remoteJid: '120363@g.us', participant: LID, participantAlt: PN, id: 'B1' },
        { conversation: 'x' }
    )] })
    const mOn = await on.yowtech.cubeLens(raw(
        { remoteJid: '120363@g.us', participant: LID, id: 'B2' },
        { conversation: '.ping' }
    ))
    assert.equal(mOn.number, '6281234567890')
    const stats = on.yowtech.cubeSolver(false)
    assert.ok(stats.entries >= 1)
    const mAfter = await on.yowtech.cubeLens(raw(
        { remoteJid: '120363@g.us', participant: LID, id: 'B3' },
        { conversation: 'x' }
    ))
    assert.equal(mAfter.number, '123456789012345')
    on.yowtech.dispose()
    assert.equal(on.yowtech, undefined)
})
