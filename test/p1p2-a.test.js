import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { decodeMessageNode } from '../lib/Utils/decode-wa-message.js'
import { processSyncAction, redactSyncActionForLog } from '../lib/Utils/chat-utils.js'
import { extractVideoThumb } from '../lib/Utils/messages-media.js'
import { areJidsSameAccount, isGroupMember } from '../lib/Socket/messages-recv.js'

// Our identities: PN 628111111111, LID 628222222222 (digits chosen so a
// stranger's PN can collide with our LID and vice versa).
const ME_PN = '628111111111:5@s.whatsapp.net'
const ME_LID = '628222222222:5@lid'

const stanza = (attrs) => ({ tag: 'message', attrs: { id: 'MSG1', t: '1700000000', ...attrs }, content: [] })

test('#3421: stranger PN whose digits equal our LID is not fromMe (chat)', () => {
    const { fullMessage } = decodeMessageNode(
        stanza({ from: '628222222222@s.whatsapp.net' }), ME_PN, ME_LID)
    assert.equal(fullMessage.key.fromMe, false)
})

test('#3421: stranger LID whose digits equal our PN is not fromMe (chat)', () => {
    const { fullMessage } = decodeMessageNode(
        stanza({ from: '628111111111@lid' }), ME_PN, ME_LID)
    assert.equal(fullMessage.key.fromMe, false)
})

test('#3421: own PN and own LID still fromMe, incl. c.us/hosted aliases', () => {
    for (const from of ['628111111111@s.whatsapp.net', '628111111111@hosted']) {
        const { fullMessage } = decodeMessageNode(
            stanza({ from, recipient: '628999999999@s.whatsapp.net' }), ME_PN, ME_LID)
        assert.equal(fullMessage.key.fromMe, true, from)
    }
    for (const from of ['628222222222@lid', '628222222222@hosted.lid']) {
        const { fullMessage } = decodeMessageNode(
            stanza({ from, recipient: '628999999999@lid' }), ME_PN, ME_LID)
        assert.equal(fullMessage.key.fromMe, true, from)
    }
})

test('#3421: group participant namespace collision is not fromMe', () => {
    const stranger = decodeMessageNode(
        stanza({ from: '120363000000000000@g.us', participant: '628222222222@s.whatsapp.net' }), ME_PN, ME_LID)
    assert.equal(stranger.fullMessage.key.fromMe, false)
    const ownLid = decodeMessageNode(
        stanza({ from: '120363000000000000@g.us', participant: '628222222222@lid' }), ME_PN, ME_LID)
    assert.equal(ownLid.fullMessage.key.fromMe, true)
})

test('#3421: status/broadcast checks LID and rejects namespace collision', () => {
    const ownStatus = decodeMessageNode(
        stanza({ from: 'status@broadcast', participant: '628222222222@lid' }), ME_PN, ME_LID)
    assert.equal(ownStatus.fullMessage.key.fromMe, true)

    const strangerStatus = decodeMessageNode(
        stanza({ from: 'status@broadcast', participant: '628222222222@s.whatsapp.net' }), ME_PN, ME_LID)
    assert.equal(strangerStatus.fullMessage.key.fromMe, false)

    const strangerBroadcast = decodeMessageNode(
        stanza({ from: '12345@broadcast', participant: '628111111111@lid' }), ME_PN, ME_LID)
    assert.equal(strangerBroadcast.fullMessage.key.fromMe, false)
})

test('areJidsSameAccount is namespace-aware and null-safe', () => {
    assert.equal(areJidsSameAccount('628111111111@s.whatsapp.net', '628111111111@lid'), false)
    assert.equal(areJidsSameAccount('628111111111:3@s.whatsapp.net', '628111111111@c.us'), true)
    assert.equal(areJidsSameAccount('628111111111@hosted.lid', '628111111111@lid'), true)
    assert.equal(areJidsSameAccount(undefined, undefined), false)
    assert.equal(areJidsSameAccount('628111111111@s.whatsapp.net', undefined), false)
})

test('GHSA-x2pr: isGroupMember matches id/lid/phoneNumber namespace-aware', () => {
    const participants = [
        { id: '628333333333@lid', phoneNumber: '628444444444@s.whatsapp.net' },
        { id: '628555555555@s.whatsapp.net', lid: '628666666666@lid' }
    ]
    assert.equal(isGroupMember(participants, '628333333333:2@lid'), true)
    assert.equal(isGroupMember(participants, '628444444444@s.whatsapp.net'), true)
    assert.equal(isGroupMember(participants, '628666666666@lid'), true)
    // Non-member, and namespace collisions with a member's digits:
    assert.equal(isGroupMember(participants, '628777777777@s.whatsapp.net'), false)
    assert.equal(isGroupMember(participants, '628333333333@s.whatsapp.net'), false)
    assert.equal(isGroupMember(participants, '628444444444@lid'), false)
    assert.equal(isGroupMember(undefined, '628333333333@lid'), false)
    assert.equal(isGroupMember([], '628333333333@lid'), false)
})

test('GHSA-pp2h: sync action log redacts secretCode and other secrets', () => {
    const syncAction = {
        syncAction: {
            value: {
                chatLockSettings: { locked: true, secretCode: '1234-secret' },
                nested: [{ apiToken: 'tok-abc' }, { note: 'keep-me' }]
            }
        },
        index: ['chatLock', '628111111111@s.whatsapp.net']
    }
    const redacted = redactSyncActionForLog(syncAction)
    const logged = JSON.stringify(redacted)
    assert.ok(!logged.includes('1234-secret'))
    assert.ok(!logged.includes('tok-abc'))
    assert.ok(logged.includes('keep-me'))
    assert.equal(redacted.syncAction.value.chatLockSettings.locked, true)
    // Original object untouched:
    assert.equal(syncAction.syncAction.value.chatLockSettings.secretCode, '1234-secret')
})

test('GHSA-pp2h: processSyncAction never logs the raw secret', () => {
    const logs = []
    const logger = {
        trace: (obj) => logs.push(JSON.stringify(obj)),
        debug: (obj) => logs.push(JSON.stringify(obj))
    }
    const ev = { emit: () => {} }
    processSyncAction({
        syncAction: { value: { chatLockSettings: { secretCode: '9999-secret' } } },
        index: ['chatLock', '628111111111@s.whatsapp.net', '0', '0']
    }, ev, { id: ME_PN }, undefined, logger)
    assert.ok(logs.length > 0)
    assert.ok(!logs.join('\n').includes('9999-secret'))
})

test('GHSA-7jgx: ffmpeg thumbnail invocation carries -format_whitelist before -i', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p1p2a-ffmpeg-'))
    const argsFile = join(dir, 'args.txt')
    const fakeFfmpeg = join(dir, 'ffmpeg')
    await writeFile(fakeFfmpeg,
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$FFMPEG_ARGS_FILE"\nprintf jpegbytes\n')
    await chmod(fakeFfmpeg, 0o755)
    const videoPath = join(dir, 'clip.mp4')
    await writeFile(videoPath, 'not-a-real-video')

    const oldPath = process.env.PATH
    const oldArgsFile = process.env.FFMPEG_ARGS_FILE
    process.env.PATH = `${dir}:${oldPath}`
    process.env.FFMPEG_ARGS_FILE = argsFile
    try {
        const thumb = await extractVideoThumb(videoPath, '00:00:01', { width: 32 }, { allowLocalFile: true })
        assert.equal(thumb.toString(), 'jpegbytes')
    } finally {
        process.env.PATH = oldPath
        if (oldArgsFile === undefined) delete process.env.FFMPEG_ARGS_FILE
        else process.env.FFMPEG_ARGS_FILE = oldArgsFile
    }
    const args = (await readFile(argsFile, 'utf8')).trim().split('\n')
    const whitelistIdx = args.indexOf('-format_whitelist')
    assert.ok(whitelistIdx >= 0, 'missing -format_whitelist')
    assert.ok(whitelistIdx < args.indexOf('-i'), 'whitelist must precede -i')
    const formats = args[whitelistIdx + 1].split(',')
    assert.ok(formats.includes('mp4'))
    for (const dangerous of ['hls', 'dash', 'concat', 'http', 'https']) {
        assert.ok(!formats.includes(dangerous), dangerous)
    }
})
