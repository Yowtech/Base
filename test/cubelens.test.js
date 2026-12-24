import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'
import { cubeLens, createCubeLens, cubeLensCleanJid } from '../lib/Utils/cubelens.js'

const fakeSock = (extra = {}) => ({
    ev: new EventEmitter(),
    user: { id: '628999:3@s.whatsapp.net', lid: '555@lid' },
    sent: [],
    async sendMessage(chat, content, options) {
        this.sent.push({ chat, content, options })
        return { key: { id: 'sent1', remoteJid: chat } }
    },
    ...extra
})
const raw = (key, message, extra = {}) => ({ key, pushName: 'Dev', messageTimestamp: 1797840000, message, ...extra })

test('cubeLensCleanJid strips device suffix', () => {
    assert.equal(cubeLensCleanJid('6281:12@s.whatsapp.net'), '6281@s.whatsapp.net')
    assert.equal(cubeLensCleanJid('123@lid'), '123@lid')
    assert.equal(cubeLensCleanJid(''), '')
})

test('CubeLens private text + command parse + owner', async () => {
    const sock = fakeSock()
    const cubeLens = createCubeLens(sock, { owners: ['6281'] })
    const m = await cubeLens(raw(
        { remoteJid: '6281:12@s.whatsapp.net', id: 'A1', fromMe: false },
        { conversation: '.menu all now' }
    ))
    assert.equal(m.chat, '6281@s.whatsapp.net')
    assert.equal(m.sender, '6281@s.whatsapp.net')
    assert.equal(m.number, '6281')
    assert.equal(m.phone, '6281')
    assert.equal(m.isGroup, false)
    assert.equal(m.isCmd, true)
    assert.equal(m.prefix, '.')
    assert.equal(m.command, 'menu')
    assert.deepEqual(m.args, ['all', 'now'])
    assert.equal(m.arg, 'all now')
    assert.equal(m.isOwner, true)
    assert.equal(m.isRealOwner, true)
    await m.reply('halo')
    assert.equal(sock.sent[0].chat, '6281@s.whatsapp.net')
    assert.equal(sock.sent[0].content.text, 'halo')
    assert.equal(sock.sent[0].options.quoted.key.id, 'A1')
})

test('CubeLens group LID sender paired to phone via alt, mentions + quoted clean', async () => {
    const sock = fakeSock()
    const cubeLens = createCubeLens(sock)
    const m = await cubeLens(raw(
        {
            remoteJid: '120363@g.us', id: 'G1', fromMe: false,
            participant: '777:2@lid', participantAlt: '6282@s.whatsapp.net', addressingMode: 'lid'
        },
        {
            extendedTextMessage: {
                text: 'hai @6283',
                contextInfo: {
                    mentionedJid: ['6283:1@s.whatsapp.net', '888@lid', '6283@s.whatsapp.net'],
                    stanzaId: 'Q1',
                    participant: '999:4@lid',
                    participantAlt: '6284@s.whatsapp.net',
                    quotedMessage: { conversation: 'pesan lama' }
                }
            }
        }
    ))
    assert.equal(m.isGroup, true)
    assert.equal(m.sender, '777@lid')
    assert.equal(m.senderAlt, '6282@s.whatsapp.net')
    assert.equal(m.phone, '6282')
    assert.equal(m.number, '6282')
    assert.equal(m.identity, '777')
    assert.equal(m.isLid, true)
    assert.deepEqual(m.mentionedJid, ['6283@s.whatsapp.net', '888@lid'])
    assert.deepEqual(m.mentionedNumber, ['6283', '888'])
    assert.equal(m.quoted.sender, '999@lid')
    assert.equal(m.quoted.number, '6284')
    assert.equal(m.quoted.text, 'pesan lama')
    assert.equal(m.isCmd, false)
})

test('CubeLens media caption + view-once wrapper preserved', async () => {
    const sock = fakeSock()
    const cubeLens = createCubeLens(sock, { downloadImpl: async () => Buffer.from('img') })
    const m = await cubeLens(raw(
        { remoteJid: '6281@s.whatsapp.net', id: 'V1', fromMe: false },
        { viewOnceMessageV2: { message: { imageMessage: { caption: '.stc halo', mimetype: 'image/jpeg', viewOnce: true } } } }
    ))
    assert.equal(m.type, 'imageMessage')
    assert.equal(m.isImage, true)
    assert.equal(m.isViewOnce, true)
    assert.ok(m.rawMessage.viewOnceMessageV2)
    assert.equal(m.text, '.stc halo')
    assert.equal(m.command, 'stc')
    assert.equal((await m.download()).toString(), 'img')
})

test('CubeLens roles callback, no DB; premium/partner flags', async () => {
    const cubeLens = createCubeLens(fakeSock(), { roles: async m => (m.number === '6281' ? ['partner'] : []) })
    const m = await cubeLens(raw(
        { remoteJid: '6281@s.whatsapp.net', id: 'R1', fromMe: false },
        { conversation: 'hai' }
    ))
    assert.deepEqual(m.roles, ['partner'])
    assert.equal(m.isPartner, true)
    assert.equal(m.isOwner, false)
})

test('CubeLens compat: manual works, auto event only when enabled, dispose cleans', async () => {
    const off = fakeSock()
    installYowtechCompatibility(off)
    let emitted = 0
    off.ev.on('yowtech.cubelens', () => { emitted += 1 })
    off.ev.emit('messages.upsert', { type: 'notify', messages: [raw({ remoteJid: '6281@s.whatsapp.net', id: 'D1' }, { conversation: 'x' })] })
    await new Promise(r => setImmediate(r))
    assert.equal(emitted, 0)
    const manual = await off.yowtech.cubeLens(raw({ remoteJid: '6281@s.whatsapp.net', id: 'D2' }, { conversation: '.ping' }))
    assert.equal(manual.command, 'ping')
    off.yowtech.dispose()
    assert.equal(off.yowtech, undefined)

    const on = fakeSock()
    installYowtechCompatibility(on, { cubeLens: { auto: true, owners: ['6281'] } })
    const got = new Promise(resolve => on.ev.once('yowtech.cubelens', resolve))
    on.ev.emit('messages.upsert', { type: 'notify', messages: [raw({ remoteJid: '6281@s.whatsapp.net', id: 'D3' }, { conversation: '.ping' })] })
    const event = await got
    assert.equal(event.messages[0].command, 'ping')
    assert.equal(event.messages[0].isOwner, true)
    on.yowtech.dispose()
})

test('CubeLens standalone: mtype parity, no mutation, viewOnce unwrap, helpers need sock', async () => {
    const rawMsg = {
        key: { remoteJid: '628123@s.whatsapp.net', id: 'V1', fromMe: false },
        message: { viewOnceMessageV2: { message: { imageMessage: { caption: '.menu', mimetype: 'image/jpeg' } } } }
    }
    const before = structuredClone(rawMsg)
    const m = await cubeLens(rawMsg)
    assert.deepEqual(rawMsg, before)
    assert.notEqual(m, rawMsg)
    assert.equal(m.rawMessage, rawMsg.message)
    assert.equal(m.type, 'imageMessage')
    assert.equal(m.mtype, 'imageMessage')
    assert.equal(m.isViewOnce, true)
    assert.equal(m.command, 'menu')
    assert.throws(() => m.reply('x'), /memerlukan sock/)
})

test('CubeLens field access has no side effects; prefix alias works', async () => {
    const sock = fakeSock()
    const lens = createCubeLens(sock, { prefix: '!' })
    const m = await lens(raw(
        { remoteJid: '120363@g.us', participant: '628123:4@s.whatsapp.net', id: 'ABC123', fromMe: false },
        { conversation: '!menu all' }
    ))
    for (const key of Object.keys(m)) void m[key]
    assert.equal(sock.sent.length, 0)
    assert.equal(m.sender, '628123@s.whatsapp.net')
    assert.equal(m.command, 'menu')
    assert.deepEqual(m.args, ['all'])
})
