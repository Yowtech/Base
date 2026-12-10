import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';
import { getAggregateVotesInPollMessage } from '../lib/Utils/messages.js';

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

test('storeLIDPNMappings returns only new or changed pairs', async () => {
    const data = { '111': '900' };
    const keys = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => data[id]).map(id => [id, data[id]]));
        },
        async set(values) {
            Object.assign(data, values['lid-mapping']);
        },
        async transaction(fn) {
            await fn();
        }
    };
    const store = new LIDMappingStore(keys, logger, async () => null);
    const stored = await store.storeLIDPNMappings([
        { lid: '900@lid', pn: '111@s.whatsapp.net' },
        { lid: '901@lid', pn: '112@s.whatsapp.net' }
    ]);
    assert.deepEqual(stored, [{ pnUser: '112', lidUser: '901' }]);
    assert.deepEqual(await store.storeLIDPNMappings([{ lid: '901@lid', pn: '112@s.whatsapp.net' }]), []);
});

test('poll aggregate supports V5 and V6 options', () => {
    const pizzaHash = createHash('sha256').update('Pizza').digest();
    for (const field of ['pollCreationMessageV5', 'pollCreationMessageV6']) {
        const votes = getAggregateVotesInPollMessage({
            message: { [field]: { options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] } },
            pollUpdates: [{
                pollUpdateMessageKey: { remoteJid: '120363@g.us', id: 'VOTE', participant: '111@s.whatsapp.net' },
                vote: { selectedOptions: [pizzaHash] }
            }]
        });
        assert.deepEqual(votes, [
            { name: 'Pizza', voters: ['111@s.whatsapp.net'] },
            { name: 'Sushi', voters: [] }
        ]);
    }
});

import { extractCommunityMetadata } from '../lib/Socket/communities.js';
import { USyncBotProfileProtocol } from '../lib/WAUSync/Protocols/UsyncBotProfileProtocol.js';

test('community metadata parses group parent shape', () => {
    const meta = extractCommunityMetadata({
        tag: 'result', attrs: {}, content: [{
            tag: 'group', attrs: { id: '120363000000000000', subject: 'Komunitas', creator: '111@s.whatsapp.net', creation: '1700000000' },
            content: [{ tag: 'parent', attrs: {} }, { tag: 'participant', attrs: { jid: '111@s.whatsapp.net', type: 'superadmin' } }]
        }]
    });
    assert.equal(meta.id, '120363000000000000@g.us');
    assert.equal(meta.subject, 'Komunitas');
    assert.equal(meta.isCommunity, true);
});

test('bot profile parser reads profile direct child and tolerates empty bot node', () => {
    const protocol = new USyncBotProfileProtocol();
    assert.equal(protocol.parser({ tag: 'bot', attrs: { jid: '123@bot' }, content: [] }), null);
    const profile = protocol.parser({
        tag: 'bot', attrs: { jid: '123@bot' }, content: [{
            tag: 'profile', attrs: { persona_id: 'p1' }, content: [
                { tag: 'name', attrs: {}, content: 'Bot' },
                { tag: 'commands', attrs: {}, content: [] },
                { tag: 'prompts', attrs: {}, content: [] }
            ]
        }]
    });
    assert.equal(profile.name, 'Bot');
    assert.equal(profile.personaId, 'p1');
});
