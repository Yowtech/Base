type WASocket = any;
import type { RelayDialer, VoipHost } from './host.js';
export declare function createVoipHost(sock: WASocket, dialRelay: RelayDialer): VoipHost;
/** Who sends the `<ack>` for a call stanza: Yowtech's generic one, or the engine's typed one. */
export type CallStanzaAck = 'yowtech' | 'handled';
/**
 * Forwards every `<call>` stanza to `onNode` as encoded bytes, in arrival order.
 *
 * On Yowtech with `setCallStanzaHandler`, `onNode` decides the ack: resolve with `'handled'` when
 * the engine sends its own typed ack (through `VoipHost.sendNode`), anything else to let Yowtech send
 * its generic one. A throw or rejection is reported and falls back to Yowtech's ack. On older Yowtech
 * the stanza is tapped from `CB:call`, Yowtech always acks, and the decision is ignored.
 *
 * Returns a function that stops forwarding.
 */
export declare function tapCallStanzas(sock: WASocket, onNode: (encoded: Uint8Array) => CallStanzaAck | void | Promise<CallStanzaAck | void>): () => void;
