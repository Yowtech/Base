import test from 'node:test';
import assert from 'node:assert/strict';
import { generateWAMessageContent } from '../lib/Utils/messages.js';

test('raw buttonsMessage with locationMessage is forwarded, not thrown', async () => {
    const generated = await generateWAMessageContent({
        buttonsMessage: {
            contentText: 'Pilih',
            locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8, name: 'Jakarta' },
            buttons: [{ buttonId: 'a', buttonText: { displayText: 'A' }, type: 1 }],
            headerType: 6
        }
    }, {});
    assert.equal(generated.buttonsMessage.locationMessage.name, 'Jakarta');
    assert.equal(generated.buttonsMessage.buttons[0].buttonId, 'a');
});

test('buttons + location content keeps LOCATION header', async () => {
    const generated = await generateWAMessageContent({
        location: { degreesLatitude: -6.2, degreesLongitude: 106.8, name: 'Jakarta' },
        buttons: [{ id: 'a', text: 'A' }]
    }, {});
    assert.equal(generated.buttonsMessage.locationMessage.name, 'Jakarta');
    assert.ok(generated.buttonsMessage.headerType);
});

test('raw buttonsMessage without location keeps existing error', async () => {
    await assert.rejects(
        () => generateWAMessageContent({
            buttonsMessage: { contentText: 'hi', buttons: [] }
        }, {}),
        /Invalid media type/
    );
});

test('options.contextInfo is copied whole onto interactiveMessage', async () => {
    const contextInfo = {
        mentionedJid: ['628123@s.whatsapp.net'],
        stanzaId: 'ABC123',
        participant: '628123@s.whatsapp.net',
        isForwarded: true
    };
    const generated = await generateWAMessageContent({
        text: 'hi',
        nativeFlow: [{ text: 'Go', name: 'cta_url', paramsJson: '{}' }]
    }, { contextInfo });
    assert.deepEqual([...generated.interactiveMessage.contextInfo.mentionedJid], contextInfo.mentionedJid);
    assert.equal(generated.interactiveMessage.contextInfo.stanzaId, 'ABC123');
    assert.equal(generated.interactiveMessage.contextInfo.isForwarded, true);
});

test('options.contextInfo merges over content contextInfo on interactive', async () => {
    const generated = await generateWAMessageContent({
        text: 'hi',
        nativeFlow: [{ text: 'Go', name: 'cta_url', paramsJson: '{}' }],
        contextInfo: { mentionedJid: ['1@s.whatsapp.net'], forwardingScore: 2 }
    }, { contextInfo: { mentionedJid: ['2@s.whatsapp.net'] } });
    assert.deepEqual([...generated.interactiveMessage.contextInfo.mentionedJid], ['2@s.whatsapp.net']);
    assert.equal(generated.interactiveMessage.contextInfo.forwardingScore, 2);
});
