import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import test from 'node:test'
import { proto } from '../WAProto/index.js'
import { decryptPollVote } from '../lib/Utils/process-message.js'
import { encryptPollVote, generateWAMessageContent } from '../lib/Utils/messages.js'

const pollEncKey = randomBytes(32)
const pollCreationMessageKey = { remoteJid: '222@lid', fromMe: false, id: '3EB0POLL' }
const lidContext = {
    pollCreatorJid: '222@lid',
    pollMsgId: pollCreationMessageKey.id,
    pollEncKey,
    voterJid: '111@lid'
}
const hashOption = value => createHash('sha256').update(value).digest()

test('encryptPollVote output is readable by decryptPollVote for LID and phone-number chats', () => {
    for (const context of [
        lidContext,
        { ...lidContext, pollCreatorJid: '41700000001@s.whatsapp.net', voterJid: '41700000000@s.whatsapp.net' }
    ]) {
        const selectedOptions = [hashOption('Yes'), hashOption('Maybe')]
        const encrypted = encryptPollVote({ selectedOptions }, context)
        assert.equal(encrypted.encIv.length, 12)
        const decoded = decryptPollVote(encrypted, context)
        assert.deepEqual(decoded.selectedOptions.map(option => Buffer.from(option)), selectedOptions)
    }
})

test('pollVote content builds a protobuf pollUpdateMessage and supports withdrawing a vote', async () => {
    for (const selectedOptions of [['Yes'], []]) {
        const message = await generateWAMessageContent({ pollVote: {
            pollCreationMessageKey,
            pollEncKey,
            selectedOptions,
            pollCreatorJid: lidContext.pollCreatorJid,
            voterJid: lidContext.voterJid
        } }, {})
        const decoded = proto.Message.decode(proto.Message.encode(message).finish())
        assert.equal(Object.keys(decoded.pollUpdateMessage.metadata).length, 0)
        assert.equal(decoded.pollUpdateMessage.pollCreationMessageKey.id, pollCreationMessageKey.id)
        assert.ok(Number(decoded.pollUpdateMessage.senderTimestampMs) > 0)
        assert.deepEqual(
            decryptPollVote(decoded.pollUpdateMessage.vote, lidContext).selectedOptions.map(option => Buffer.from(option)),
            selectedOptions.map(hashOption)
        )
    }
})

test('pollVote uses a fresh IV for each vote', () => {
    const vote = { selectedOptions: [hashOption('Yes')] }
    const first = encryptPollVote(vote, lidContext)
    const second = encryptPollVote(vote, lidContext)
    assert.notDeepEqual(first.encIv, second.encIv)
})

test('pollVote rejects invalid keys, message IDs, JIDs, and option lists', async () => {
    await assert.rejects(() => generateWAMessageContent({ pollVote: {
        pollCreationMessageKey: { remoteJid: '222@lid', fromMe: false },
        pollEncKey,
        selectedOptions: ['Yes'],
        pollCreatorJid: lidContext.pollCreatorJid,
        voterJid: lidContext.voterJid
    } }, {}), error => error.output?.statusCode === 400)

    await assert.rejects(() => generateWAMessageContent({ pollVote: {
        pollCreationMessageKey,
        pollEncKey: randomBytes(31),
        selectedOptions: ['Yes'],
        pollCreatorJid: lidContext.pollCreatorJid,
        voterJid: lidContext.voterJid
    } }, {}), error => error.output?.statusCode === 400)

    for (const [pollCreatorJid, voterJid] of [
        ['222:3@lid', '111@lid'],
        ['222@lid', '41700000000@s.whatsapp.net'],
        ['123@g.us', '111@lid']
    ]) {
        await assert.rejects(() => generateWAMessageContent({ pollVote: {
            pollCreationMessageKey,
            pollEncKey,
            selectedOptions: ['Yes'],
            pollCreatorJid,
            voterJid
        } }, {}), error => error.output?.statusCode === 400)
    }

    await assert.rejects(() => generateWAMessageContent({ pollVote: {
        pollCreationMessageKey,
        pollEncKey,
        selectedOptions: [42],
        pollCreatorJid: lidContext.pollCreatorJid,
        voterJid: lidContext.voterJid
    } }, {}), error => error.output?.statusCode === 400)
})
