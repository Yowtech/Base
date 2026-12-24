import test from 'node:test'
import assert from 'node:assert/strict'
import { cubeLens, createCubeLens } from '../lib/Utils/cube-lens.js'
import { installYowtechCompatibility } from '../lib/Socket/yowtech-compat.js'

const groupMessage = () => ({
    key: {
        remoteJid: '120363@g.us',
        participant: '628123:4@s.whatsapp.net',
        participantAlt: '999@lid',
        id: 'ABC123',
        fromMe: false,
        addressingMode: 'pn'
    },
    pushName: 'Dev',
    messageTimestamp: 1766534400,
    message: {
        extendedTextMessage: {
            text: '.menu all now',
            contextInfo: {
                mentionedJid: ['628999@s.whatsapp.net', '628999@s.whatsapp.net'],
                stanzaId: 'Q1',
                participant: '628777@s.whatsapp.net',
                quotedMessage: { conversation: 'halo quoted' }
            }
        }
    }
})

test('cubeLens: paritas field m gaya Conan (grup, command, quoted, mention)', () => {
    const m = cubeLens(groupMessage())
    assert.equal(m.id, 'ABC123')
    assert.equal(m.chat, '120363@g.us')
    assert.equal(m.sender, '628123:4@s.whatsapp.net')
    assert.equal(m.number, '628123')
    assert.equal(m.phone, '628123')
    assert.equal(m.isGroup, true)
    assert.equal(m.isStatus, false)
    assert.equal(m.fromMe, false)
    assert.equal(m.pushName, 'Dev')
    assert.equal(m.type, 'extendedTextMessage')
    assert.equal(m.mtype, 'extendedTextMessage')
    assert.equal(m.body, '.menu all now')
    assert.equal(m.text, '.menu all now')
    assert.equal(m.isCmd, true)
    assert.equal(m.prefix, '.')
    assert.equal(m.command, 'menu')
    assert.deepEqual(m.args, ['all', 'now'])
    assert.equal(m.arg, 'all now')
    assert.deepEqual(m.mentionedJid, ['628999@s.whatsapp.net'])
    assert.deepEqual(m.mentionedNumber, ['628999'])
    assert.equal(m.quoted.id, 'Q1')
    assert.equal(m.quoted.sender, '628777@s.whatsapp.net')
    assert.equal(m.quoted.text, 'halo quoted')
    assert.equal(m.timestamp, 1766534400)
})

test('cubeLens: pesan asli tidak dimutasi, wrapper viewOnce dibuka, rawMessage utuh', () => {
    const raw = {
        key: { remoteJid: '628123@s.whatsapp.net', id: 'V1', fromMe: false },
        message: {
            viewOnceMessageV2: {
                message: { imageMessage: { caption: 'rahasia', mimetype: 'image/jpeg' } }
            }
        }
    }
    const before = structuredClone(raw)
    const m = cubeLens(raw)
    assert.deepEqual(raw, before)
    assert.equal(m.isViewOnce, true)
    assert.equal(m.isImage, true)
    assert.equal(m.mimetype, 'image/jpeg')
    assert.equal(m.text, 'rahasia')
    assert.equal(m.rawMessage, raw.message)
    assert.notEqual(m, raw)
    assert.equal(m.isGroup, false)
    assert.equal(m.quoted, null)
})

test('cubeLens: akses field/getter tanpa efek samping; helper hanya saat dipanggil', async () => {
    const sent = []
    const sock = {
        user: { id: '628000:1@s.whatsapp.net' },
        sendMessage: async (jid, content, options) => { sent.push([jid, content, options]); return { ok: true } }
    }
    const lens = createCubeLens(sock)
    const m = lens(groupMessage())
    // Touch every field incl. helpers: nothing may send/download.
    for (const key of Object.keys(m)) void m[key]
    assert.equal(sent.length, 0)
    assert.equal(m.bot, '628000:1@s.whatsapp.net')
    assert.equal(m.botNumber, '628000')
    await m.reply('pong')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], '120363@g.us')
    assert.deepEqual(sent[0][1], { text: 'pong' })
    assert.equal(sent[0][2].quoted.key.id, 'ABC123')
    // Standalone lens: helpers throw clearly instead of acting.
    assert.throws(() => cubeLens(groupMessage()).reply('x'), /memerlukan sock/)
})

test('cubeLens: sock.yowtech.cubeLens terpasang, default OFF tanpa listener autolog', () => {
    const listeners = new Map()
    const sock = {
        user: { id: '628000@s.whatsapp.net' },
        sendMessage: async () => ({}),
        ev: {
            on: (event, fn) => listeners.set(event, [...(listeners.get(event) || []), fn]),
            off: (event, fn) => listeners.set(event, (listeners.get(event) || []).filter(f => f !== fn))
        }
    }
    installYowtechCompatibility(sock)
    assert.equal(typeof sock.yowtech.cubeLens, 'function')
    const m = sock.yowtech.cubeLens(groupMessage())
    assert.equal(m.command, 'menu')
    const upsertBefore = (listeners.get('messages.upsert') || []).length
    sock.yowtech.autoLogMessages({ path: '/tmp/cubelens-autolog-test/messages.txt' })
    assert.equal((listeners.get('messages.upsert') || []).length, upsertBefore + 1)
    return sock.yowtech.autoLogMessages(false).then(() => {
        assert.equal((listeners.get('messages.upsert') || []).length, upsertBefore)
    })
})
