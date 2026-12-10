const GROUP_LIMIT_SHARING_OPERATION = 'NotificationGroupLimitSharingPropertyUpdate';
const COMMUNITY_OWNER_OPERATION = 'NotificationCommunityOwnerUpdate';
const MAX_ROLE_UPDATES = 100;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

const isGroupJid = value =>
    typeof value === 'string'
    && /^\d{3,25}(?:-\d{3,25})?@g\.us$/.test(value.trim());

const isUserJid = value => {
    if (typeof value !== 'string') return false;
    const jid = value.trim();
    if (jid.length > 128 || /[\s\u0000-\u001f\u007f]/.test(jid)) return false;
    return /^[A-Za-z0-9._-]+(?::\d{1,3})?@(?:s\.whatsapp\.net|hosted|lid|hosted\.lid|c\.us|bot)$/.test(jid);
};

const isValidTrigger = value =>
    (typeof value === 'string' && value.trim().length > 0 && value.length <= 64)
    || (typeof value === 'number' && Number.isFinite(value));

const isValidUpdateTime = value => {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 && value <= 4_102_444_800_000;
    }
    return typeof value === 'string'
        && /^\d{1,13}$/.test(value.trim())
        && Number(value) <= 4_102_444_800_000;
};

const getIdentity = value => {
    if (isUserJid(value)) return value.trim();
    if (!isRecord(value)) return undefined;
    for (const candidate of [value.pn, value.jid, value.id, value.lid]) {
        if (isUserJid(candidate)) return candidate.trim();
    }
    return undefined;
};

const getGroupId = (payload, fallbackGroupJid) => {
    const payloadCandidates = [payload.group_jid, payload.group_id, payload.jid, payload.id]
        .filter(value => value !== undefined && value !== null && value !== '');
    const payloadId = payloadCandidates[0];
    if (payloadId !== undefined && !isGroupJid(payloadId)) return undefined;
    if (fallbackGroupJid !== undefined && fallbackGroupJid !== null && fallbackGroupJid !== '') {
        if (!isGroupJid(fallbackGroupJid)) return undefined;
        if (payloadId !== undefined && payloadId.trim() !== fallbackGroupJid.trim()) return undefined;
        return fallbackGroupJid.trim();
    }
    return payloadId?.trim();
};

const addUpdateTime = (update, payload) => {
    if (payload.update_time === undefined || payload.update_time === null) return true;
    if (!isValidUpdateTime(payload.update_time)) return false;
    update.update_time = typeof payload.update_time === 'string'
        ? payload.update_time.trim()
        : payload.update_time;
    return true;
};

/**
 * Parse a supported group MEX notification without side effects. `fallbackGroupJid`
 * is normally the notification node's `from` attribute; when the payload also
 * carries a group JID, both values must agree.
 */
export function parseMexGroupEvent(operation, data, fallbackGroupJid) {
    if (operation === GROUP_LIMIT_SHARING_OPERATION) {
        return parseGroupLimitSharingUpdate(data, fallbackGroupJid);
    }
    if (operation === COMMUNITY_OWNER_OPERATION) {
        return parseCommunityOwnerUpdate(data, fallbackGroupJid);
    }
    return null;
}

export function parseGroupLimitSharingUpdate(data, fallbackGroupJid) {
    const payload = isRecord(data) ? data.xwa2_notify_group_on_prop_change : undefined;
    if (!isRecord(payload)) return null;

    const id = getGroupId(payload, fallbackGroupJid);
    const author = getIdentity(payload.updated_by);
    const limitSharing = isRecord(payload.properties) ? payload.properties.limit_sharing : undefined;
    if (!id || !author || !isRecord(limitSharing) || typeof limitSharing.limit_sharing_enabled !== 'boolean') {
        return null;
    }

    const update = { id, author, action: limitSharing.limit_sharing_enabled ? 'on' : 'off' };
    if (limitSharing.limit_sharing_trigger !== undefined && limitSharing.limit_sharing_trigger !== null) {
        if (!isValidTrigger(limitSharing.limit_sharing_trigger)) return null;
        update.trigger = typeof limitSharing.limit_sharing_trigger === 'string'
            ? limitSharing.limit_sharing_trigger.trim()
            : limitSharing.limit_sharing_trigger;
    }
    if (!addUpdateTime(update, payload)) return null;
    return { event: 'limit-sharing.update', update };
}

export function parseCommunityOwnerUpdate(data, fallbackGroupJid) {
    const payload = isRecord(data) ? data.xwa2_notify_group_on_participants_roles_change : undefined;
    if (!isRecord(payload)) return null;

    const id = getGroupId(payload, fallbackGroupJid);
    const author = getIdentity(payload.updated_by);
    const roleUpdates = payload.role_updates;
    if (!id || !author || !Array.isArray(roleUpdates)
        || roleUpdates.length === 0 || roleUpdates.length > MAX_ROLE_UPDATES) {
        return null;
    }

    const updates = [];
    for (const roleUpdate of roleUpdates) {
        if (!isRecord(roleUpdate)) return null;
        const user = getIdentity(roleUpdate.user);
        const role = typeof roleUpdate.new_role === 'string' ? roleUpdate.new_role.trim() : '';
        if (!user || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(role)) return null;
        updates.push({ user, new_role: role });
    }

    // Keep the original single-update fields for backward compatibility and
    // expose every validated role change in `updates`.
    const update = {
        id,
        author,
        user: updates[0].user,
        new_role: updates[0].new_role,
        ...(updates.length > 1 ? { updates } : {})
    };
    if (!addUpdateTime(update, payload)) return null;
    return { event: 'community-owner.update', update };
}
