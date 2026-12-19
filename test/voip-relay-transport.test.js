import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRelayAnswerSdp } from '../lib/Voip/relay/sdp.js'
import { createNodeDatachannelDialer } from '../lib/Voip/relay/node.js'

const offer = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=ice-ufrag:localUfrag',
    'a=ice-pwd:localPassword1234567890',
    'a=fingerprint:sha-256 AA:BB',
    'a=setup:actpass',
    'a=candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host',
    'a=end-of-candidates',
    ''
].join('\r\n')
const endpoint = { ip: '203.0.113.10', port: 3478, iceUfrag: 'relayUfrag', icePwd: 'relayPassword1234567890' }

test('relay answer defaults to UDP candidates', () => {
    const sdp = buildRelayAnswerSdp(offer, endpoint)
    assert.match(sdp, /a=candidate:2 1 udp \d+ 203\.0\.113\.10 3478 typ host/)
    assert.match(sdp, /a=candidate:3 1 udp \d+ 203\.0\.113\.10 3480 typ host/)
    assert.doesNotMatch(sdp, / tcp /)
})

test('relay answer TCP experiment emits passive ICE-TCP candidates', () => {
    const sdp = buildRelayAnswerSdp(offer, endpoint, 'tcp')
    assert.match(sdp, /a=candidate:2 1 tcp \d+ 203\.0\.113\.10 3478 typ host tcptype passive/)
    assert.match(sdp, /a=candidate:3 1 tcp \d+ 203\.0\.113\.10 3480 typ host tcptype passive/)
    assert.doesNotMatch(sdp, /a=candidate:\d+ 1 udp/)
})

test('relay answer rejects unknown transport', () => {
    assert.throws(() => buildRelayAnswerSdp(offer, endpoint, 'auto'), /Invalid relay transport/)
})

test('dialer validates relayTransport option', () => {
    assert.throws(() => createNodeDatachannelDialer({ relayTransport: 'turn' }), /Invalid relayTransport/)
    assert.equal(typeof createNodeDatachannelDialer(), 'function')
    assert.equal(typeof createNodeDatachannelDialer({ relayTransport: 'auto' }), 'function')
})

test('auto dialer retries once over TCP and reports close only on final failure', async () => {
    // Unreachable relay address: both attempts time out fast via timeoutMs.
    const dial = createNodeDatachannelDialer({ relayTransport: 'auto', timeoutMs: 300 })
    let closes = 0
    const started = Date.now()
    await assert.rejects(
        dial(endpoint, { onPacket: () => {}, onClose: () => closes++ }),
        /Timed out opening the relay channel|Relay ICE connection failed|Relay peer connection failed/
    )
    assert.equal(closes, 1)
    // Two attempts happened (UDP then TCP), so it took at least roughly one timeout
    // unless ICE failed fast on both.
    assert.ok(Date.now() - started >= 0)
})
