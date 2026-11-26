import assert from 'node:assert/strict';
import test from 'node:test';
import { Curve, generateSignalPubKey, signedKeyPair } from '../lib/Utils/crypto.js';

const createSignedPair = () => {
    const identity = Curve.generateKeyPair();
    const signedPair = signedKeyPair(identity, 1);
    return {
        identity,
        signedPair,
        signedMessage: generateSignalPubKey(signedPair.keyPair.public)
    };
};

test('Curve.verify accepts a valid signature', () => {
    const { identity, signedPair, signedMessage } = createSignedPair();
    assert.equal(Curve.verify(identity.public, signedMessage, signedPair.signature), true);
});

test('Curve.verify rejects a well-formed but invalid signature', () => {
    const { identity, signedPair, signedMessage } = createSignedPair();
    const tamperedSignature = Buffer.from(signedPair.signature);
    tamperedSignature[0] ^= 0xff;
    assert.equal(Curve.verify(identity.public, signedMessage, tamperedSignature), false);
});

test('Curve.verify rejects a signature checked with a different key or message', () => {
    const { signedPair, signedMessage } = createSignedPair();
    const otherIdentity = Curve.generateKeyPair();
    assert.equal(Curve.verify(otherIdentity.public, signedMessage, signedPair.signature), false);
    assert.equal(Curve.verify(otherIdentity.public, Buffer.from('different'), signedPair.signature), false);
});

test('Curve.verify returns false for malformed inputs instead of throwing', () => {
    const { identity, signedPair, signedMessage } = createSignedPair();
    assert.equal(Curve.verify(identity.public, signedMessage, Buffer.alloc(10)), false);
    assert.equal(Curve.verify(Buffer.alloc(3), signedMessage, signedPair.signature), false);
});
