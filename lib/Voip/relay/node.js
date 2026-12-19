import { Buffer } from 'node:buffer';
import { openRelay, RELAY_CHANNEL_LABEL, RELAY_CHANNEL_OPTIONS } from './connection.js';
import { buildRelayAnswerSdp } from './sdp.js';
/**
 * Backlog past which every packet is dropped. The engine already drops whole video frames once
 * the backlog passes its own, much smaller, limit (it reads `bufferedAmount`); this one only
 * keeps a stalled link from queueing seconds of audio.
 */
const SHED_ALL_BYTES = 120_000;
const RELAY_TRANSPORTS = ['udp', 'tcp', 'auto'];
export function createNodeDatachannelDialer(options = {}) {
    const relayTransport = options.relayTransport ?? 'udp';
    if (!RELAY_TRANSPORTS.includes(relayTransport)) {
        throw new Error(`Invalid relayTransport: ${relayTransport}. Use 'udp', 'tcp', or 'auto'.`);
    }
    return async (endpoint, events) => {
        const attempts = relayTransport === 'auto' ? ['udp', 'tcp'] : [relayTransport];
        let lastError;
        for (const [index, transport] of attempts.entries()) {
            const isLast = index === attempts.length - 1;
            try {
                // Suppress onClose for a failed attempt that will be retried, so the engine
                // only hears about closure once the final attempt settles.
                return await dialRelayOnce(endpoint, isLast ? events : { ...events, onClose: () => {} }, options, transport);
            }
            catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    };
}
function dialRelayOnce(endpoint, events, options, transport) {
        let peer;
        return openRelay(events, options, async (connection) => {
            let native;
            try {
                const packageName = 'node-datachannel';
                native = await import(packageName);
            }
            catch {
                connection.fail('Could not load node-datachannel. Install it to use the Node relay dialer.');
                return;
            }
            if (connection.closed)
                return;
            const pc = new native.PeerConnection('yowtech-voip-relay', { iceServers: [], disableAutoNegotiation: true, enableIceTcp: transport === 'tcp' });
            peer = pc;
            pc.onStateChange(state => {
                if (state === 'failed')
                    connection.fail('Relay peer connection failed');
                if (state === 'closed')
                    connection.close();
            });
            pc.onIceStateChange(state => {
                if (state === 'failed')
                    connection.fail('Relay ICE connection failed');
            });
            const channel = pc.createDataChannel(RELAY_CHANNEL_LABEL, { ...RELAY_CHANNEL_OPTIONS, unordered: true });
            const stats = { sentPackets: 0, sentBytes: 0, shedAll: 0, maxBacklog: 0 };
            let report;
            channel.onOpen(() => {
                if (options.onSendStats) {
                    const onSendStats = options.onSendStats;
                    report = setInterval(() => {
                        onSendStats({ ...stats });
                        Object.assign(stats, { sentPackets: 0, sentBytes: 0, shedAll: 0, maxBacklog: 0 });
                    }, 5000);
                    report.unref?.();
                }
                connection.open(packet => {
                    if (!channel.isOpen())
                        return;
                    // The channel neither retransmits nor pushes back, so a send rate above the link's
                    // queues here and every packet, audio included, arrives later than the last.
                    const backlog = channel.bufferedAmount();
                    if (backlog > stats.maxBacklog)
                        stats.maxBacklog = backlog;
                    if (backlog > SHED_ALL_BYTES)
                        return void stats.shedAll++;
                    stats.sentPackets++;
                    stats.sentBytes += packet.byteLength;
                    try {
                        channel.sendMessageBinary(Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength));
                    }
                    catch (error) {
                        if (channel.isOpen())
                            throw error;
                    }
                }, () => channel.bufferedAmount());
            });
            channel.onClosed(() => {
                clearInterval(report);
                connection.close();
            });
            channel.onError(() => connection.fail('Relay data channel failed'));
            channel.onMessage(message => {
                if (typeof message !== 'string') {
                    connection.packet(message instanceof ArrayBuffer ? new Uint8Array(message) : message);
                }
            });
            pc.onLocalDescription(sdp => {
                if (connection.closed)
                    return;
                try {
                    pc.setRemoteDescription(buildRelayAnswerSdp(sdp, endpoint, transport), 'answer');
                }
                catch {
                    connection.fail('Could not negotiate the relay connection');
                }
            });
            pc.setLocalDescription('offer');
        }, () => peer?.close());
}
