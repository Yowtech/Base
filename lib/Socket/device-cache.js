import { jidDecode, jidEncode } from '../WABinary/index.js';

/**
 * Device rosters are cached by full account JID, not bare user digits:
 * a phone number and another account's LID can share the same digits
 * and must never read each other's roster (WhiskeySockets/Baileys#3203).
 * Hosted devices share their account's roster, and `c.us` is the same
 * phone-number namespace as `s.whatsapp.net`.
 */
export const deviceCacheKey = ({ user, server }) => jidEncode(user, server === 'hosted.lid' ? 'lid' : server === 'hosted' || server === 'c.us' ? 's.whatsapp.net' : server);

/**
 * A cached roster is only usable under `key` when every entry belongs
 * to that account. This rejects rosters cached under the old bare-user
 * key format and any cross-namespace (PN vs LID) mix-up, so the caller
 * refetches instead of distributing sender keys to the wrong devices.
 * An empty roster matches: "known to have no devices" stays cacheable.
 */
export const matchesDeviceRoster = (key, devices) => Array.isArray(devices) &&
    devices.every(device => !!device && typeof device.user === 'string' && typeof device.server === 'string' && deviceCacheKey(device) === key);

const isLidServer = (server) => server === 'lid' || server === 'hosted.lid';
const isPnServer = (server) => server === 's.whatsapp.net' || server === 'hosted' || server === 'c.us';

/**
 * Whether a device entry is the sending device itself. Phone numbers
 * and LIDs are compared only within their own namespace, so another
 * account whose LID digits equal our phone number (or vice versa) is
 * not mistaken for us. The primary phone and our other linked devices
 * are not the sending device and stay eligible.
 */
export const isSendingDevice = (device, meId, meLid) => {
    if (!device) {
        return false;
    }
    const decodedJid = device.jid ? jidDecode(device.jid) : undefined;
    const user = device.user ?? decodedJid?.user;
    const server = device.server ?? decodedJid?.server;
    if (!user || !server) {
        return false;
    }
    const ownByDomain = new Map();
    let senderDevice;
    for (const ownJid of [meId, meLid]) {
        const own = ownJid ? jidDecode(ownJid) : undefined;
        if (!own?.user) {
            continue;
        }
        if (isLidServer(own.server)) {
            ownByDomain.set('lid', own.user);
        }
        else if (isPnServer(own.server)) {
            ownByDomain.set('pn', own.user);
        }
        if (senderDevice === undefined && own.device !== undefined) {
            senderDevice = own.device;
        }
    }
    const ownUser = isLidServer(server) ? ownByDomain.get('lid') : isPnServer(server) ? ownByDomain.get('pn') : undefined;
    if (!ownUser || ownUser !== user) {
        return false;
    }
    const deviceNumber = device.device ?? decodedJid?.device ?? 0;
    return deviceNumber === (senderDevice ?? 0);
};

/**
 * Drop the sending device from a group/status device list. Fresh USync
 * results already exclude it via `extractDeviceJids`, but a cached
 * roster (or an explicitly addressed device) can still contain it, and
 * distributing the sender key to ourselves is what #3203 fixes.
 */
export const excludeSendingDevice = (devices, meId, meLid) => devices.filter(device => !isSendingDevice(device, meId, meLid));
//# sourceMappingURL=device-cache.js.map
