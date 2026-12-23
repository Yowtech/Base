import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { proto } from '../WAProto/index.js';
import { decryptMessageNode } from '../lib/Utils/decode-wa-message.js';
import { createGroupStatusHandler, isGroupStatusStanza } from '../lib/Socket/group-status.js';
import { attachStatusAckHandler } from '../lib/Socket/status-ack.js';

// Exact shape captured on the panel 2026-12-23:
// CB:status from=grup@g.us participant=lid type=media
// attrs=[from,type,id,participant,sts,t,notify,participant_pn]
// anak=[enc:pkmsg/image,reporting,meta]
const GROUP = '120363000000000000@g.us';
const MEMBER_LID = '123456789012345@lid';
const MEMBER_PN = '6281234567890@s.whatsapp.net';
const statusNode = (overrides = {}) => ({
    tag: 'status',
    attrs: {
        from: GROUP, type: 'media', id: 'STATUSID1', participant: MEMBER_LID,
        sts: '1', t: '1798020000', notify: 'Member', participant_pn: MEMBER_PN,
        ...overrides
    },
    content: [
        { tag: 'enc', attrs: { v: '2', type: 'pkmsg', mediatype: 'image' }, content: Buffer.from([1, 2, 3]) },
        { tag: 'reporting', attrs: {}, content: undefined },
        { tag: 'meta', attrs: { is_group_status: 'true' }, content: undefined }
    ]
});
const logger = { debug() { }, info() { }, warn() { }, error() { } };

test('isGroupStatusStanza matches the captured panel shape only', () => {
    assert.equal(isGroupStatusStanza(statusNode()), true);
    assert.equal(isGroupStatusStanza(statusNode({ from: '120363@newsletter' })), false);
    assert.equal(isGroupStatusStanza(statusNode({ from: 'status@broadcast' })), false);
    assert.equal(isGroupStatusStanza({ ...statusNode(), tag: 'message' }), false);
    assert.equal(isGroupStatusStanza({ ...statusNode(), content: [{ tag: 'meta', attrs: {} }] }), false);
    const noParticipant = statusNode();
    delete noParticipant.attrs.participant;
    assert.equal(isGroupStatusStanza(noParticipant), false);
});

test('decryptMessageNode decrypts the pkmsg group-status stanza', async () => {
    const inner = proto.Message.encode({
        groupStatusMessageV2: { message: { imageMessage: { caption: 'halo' } } }
    }).finish();
    const padded = Buffer.concat([inner, Buffer.from([4, 4, 4, 4])]);
    const calls = [];
    const repository = {
        lidMapping: {
            getLIDForPN: async () => null,
            storeLIDPNMappings: async () => { }
        },
        migrateSession: async () => { },
        decryptMessage: async (args) => { calls.push(args); return padded; },
        processSenderKeyDistributionMessage: async () => { }
    };
    const { fullMessage, author, decrypt } = decryptMessageNode(
        statusNode(), '6289999999999:5@s.whatsapp.net', '999999999999999:5@lid', repository, logger);
    await decrypt();
    assert.equal(author, MEMBER_LID);
    assert.deepEqual(calls.map(c => [c.jid, c.type]), [[MEMBER_LID, 'pkmsg']]);
    assert.equal(fullMessage.key.remoteJid, GROUP);
    assert.equal(fullMessage.key.participant, MEMBER_LID);
    assert.equal(fullMessage.key.participantAlt, MEMBER_PN);
    assert.equal(fullMessage.key.fromMe, false);
    assert.equal(fullMessage.message.groupStatusMessageV2.message.imageMessage.caption, 'halo');
});

test('handler decrypts, marks, upserts notify, acks after upsert, dedupes redelivery', async () => {
    const order = [];
    let decrypts = 0;
    const handler = createGroupStatusHandler({
        decryptStanza: (node) => ({
            fullMessage: {
                key: { remoteJid: node.attrs.from, participant: node.attrs.participant, participantAlt: MEMBER_PN, id: node.attrs.id, fromMe: false },
                messageTimestamp: +node.attrs.t
            },
            decrypt: async () => { decrypts++; order.push('decrypt'); }
        }),
        upsertMessage: async (msg, type) => { order.push(['upsert', type, msg.isGroupStatus, msg.statusKind]); },
        sendAck: async () => { order.push('ack'); },
        logger
    });
    assert.equal(await handler(statusNode()), true);
    assert.deepEqual(order, ['decrypt', ['upsert', 'notify', true, 'group'], 'ack']);
    // Redelivery: pkmsg ratchet already advanced, ack only.
    assert.equal(await handler(statusNode()), true);
    assert.equal(decrypts, 1);
    assert.deepEqual(order.slice(3), ['ack']);
    // Non-group status is not ours.
    assert.equal(await handler(statusNode({ from: '120363@newsletter' })), false);
});

test('handler emits a marked stub when decrypt fails, append when offline, ack-only when ignored', async () => {
    const upserts = [];
    const acks = [];
    const handler = createGroupStatusHandler({
        decryptStanza: () => { throw new Error('no session'); },
        upsertMessage: async (msg, type) => { upserts.push([msg, type]); },
        sendAck: async (node) => { acks.push(node.attrs.id); },
        logger
    });
    await handler(statusNode({ id: 'OFF1', offline: '1' }));
    assert.equal(upserts.length, 1);
    assert.equal(upserts[0][1], 'append');
    assert.equal(upserts[0][0].isGroupStatus, true);
    assert.equal(upserts[0][0].key.participantAlt, MEMBER_PN);
    assert.deepEqual(upserts[0][0].messageStubParameters, ['no session']);
    assert.deepEqual(acks, ['OFF1']);

    let decrypts = 0;
    const ignoring = createGroupStatusHandler({
        decryptStanza: () => { decrypts++; throw new Error('unreachable'); },
        upsertMessage: async () => { throw new Error('unreachable'); },
        sendAck: async (node) => { acks.push(node.attrs.id); },
        shouldIgnoreJid: (jid) => jid === GROUP,
        logger
    });
    await ignoring(statusNode({ id: 'IGN1' }));
    assert.equal(decrypts, 0);
    assert.deepEqual(acks, ['OFF1', 'IGN1']);
});

test('status ack handler skips group-status stanzas (their handler acks after decrypt)', async () => {
    const ws = new EventEmitter();
    const acked = [];
    attachStatusAckHandler(ws, node => { acked.push(node.attrs.id); }, logger,
        node => node, node => !isGroupStatusStanza(node));
    ws.emit('CB:status', statusNode());
    ws.emit('CB:status', { tag: 'status', attrs: { from: '120363@newsletter', id: 'NEWS1' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(acked, ['NEWS1']);
});

test('messages-recv wiring routes CB:status group stanzas to the handler', () => {
    const recv = readFileSync(new URL('../lib/Socket/messages-recv.js', import.meta.url), 'utf8');
    assert.match(recv, /createGroupStatusHandler\(\{/);
    assert.match(recv, /ws\.on\('CB:status'/);
    assert.match(recv, /processNode\('status', node, 'processing group status', handleGroupStatus\)/);
    assert.match(recv, /attachStatusAckHandler\(ws, sendMessageAck, logger, binaryNodeToString, node => !isGroupStatusStanza\(node\)\)/);
    assert.match(recv, /\['status', handleGroupStatus\]/);
});
