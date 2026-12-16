import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '../WAProto/index.js';

// MemberLabel.showAdminBadge is field 3 (optional bool), matching
// WhiskeySockets/Baileys packages/proto/WAProto.proto and whatsmeow
// proto/waE2E/WAWebProtobufsE2E.proto.

test('MemberLabel round-trips showAdminBadge true', () => {
    const encoded = proto.MemberLabel.encode({ label: 'Rosyn', labelTimestamp: 123, showAdminBadge: true }).finish();
    // field 3, wire type 0 -> tag 24, value 1
    assert.deepEqual([...encoded.slice(-2)], [24, 1]);
    const decoded = proto.MemberLabel.decode(encoded);
    assert.equal(decoded.label, 'Rosyn');
    assert.equal(Number(decoded.labelTimestamp), 123);
    assert.equal(decoded.showAdminBadge, true);
});

test('MemberLabel round-trips showAdminBadge false and absent', () => {
    const withFalse = proto.MemberLabel.decode(
        proto.MemberLabel.encode({ label: 'Rosyn', showAdminBadge: false }).finish()
    );
    assert.equal(withFalse.showAdminBadge, false);
    const absent = proto.MemberLabel.decode(
        proto.MemberLabel.encode({ label: 'Rosyn' }).finish()
    );
    assert.equal(absent.showAdminBadge, null);
});

test('MemberLabel fromObject keeps showAdminBadge and toObject returns it', () => {
    const msg = proto.Message.fromObject({
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
            memberLabel: { label: 'Rosyn', labelTimestamp: 123, showAdminBadge: true }
        }
    });
    assert.equal(msg.protocolMessage.memberLabel.showAdminBadge, true);
    const obj = proto.MemberLabel.toObject(msg.protocolMessage.memberLabel);
    assert.equal(obj.showAdminBadge, true);
    const decoded = proto.Message.decode(proto.Message.encode(msg).finish());
    assert.equal(decoded.protocolMessage.memberLabel.showAdminBadge, true);
});
