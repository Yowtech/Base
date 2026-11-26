import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDeviceJids } from '../lib/Utils/signal.js';
import { WAJIDDomains } from '../lib/WABinary/index.js';

const ME_JID = '5511900000000:0@s.whatsapp.net';
const ME_LID = '99999999999999:0@lid';
const userWithDevices = (id, deviceList) => ({ id, devices: { deviceList } });

test('extractDeviceJids does not carry hosted domain to subsequent phone-number devices', () => {
    const result = extractDeviceJids([
        userWithDevices('5511911111111@s.whatsapp.net', [
            { id: 1, keyIndex: 1 },
            { id: 2, keyIndex: 1, isHosted: true },
            { id: 3, keyIndex: 1 },
            { id: 4, keyIndex: 1 }
        ])
    ], ME_JID, ME_LID, false);
    const byDevice = new Map(result.map(entry => [entry.device, entry]));

    assert.equal(byDevice.get(1).domainType, WAJIDDomains.WHATSAPP);
    assert.equal(byDevice.get(2).domainType, WAJIDDomains.HOSTED);
    assert.equal(byDevice.get(3).domainType, WAJIDDomains.WHATSAPP);
    assert.equal(byDevice.get(4).domainType, WAJIDDomains.WHATSAPP);
    assert.equal(byDevice.get(3).server, 's.whatsapp.net');
    assert.equal(byDevice.get(4).server, 's.whatsapp.net');
});

test('extractDeviceJids preserves LID domain for a non-hosted device after a hosted LID device', () => {
    const result = extractDeviceJids([
        userWithDevices('11111111111111@lid', [
            { id: 1, keyIndex: 1, isHosted: true },
            { id: 2, keyIndex: 1 }
        ])
    ], ME_JID, ME_LID, false);
    const byDevice = new Map(result.map(entry => [entry.device, entry]));

    assert.equal(byDevice.get(1).domainType, WAJIDDomains.HOSTED_LID);
    assert.equal(byDevice.get(2).domainType, WAJIDDomains.LID);
});

test('extractDeviceJids resets domain between users in the same response', () => {
    const result = extractDeviceJids([
        userWithDevices('5511911111111@s.whatsapp.net', [{ id: 1, keyIndex: 1, isHosted: true }]),
        userWithDevices('5511922222222@s.whatsapp.net', [{ id: 1, keyIndex: 1 }])
    ], ME_JID, ME_LID, false);
    const secondUser = result.find(entry => entry.user === '5511922222222');

    assert.equal(secondUser.domainType, WAJIDDomains.WHATSAPP);
    assert.equal(secondUser.server, 's.whatsapp.net');
});
