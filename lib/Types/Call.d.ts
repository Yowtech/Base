export type WACallUpdateType = 'offer' | 'ringing' | 'preaccept' | 'transport' | 'relaylatency' | 'timeout' | 'reject' | 'accept' | 'terminate';
export type WACallEvent = {
    chatId: string;
    from: string;
    callerPn?: string;
    isGroup?: boolean;
    groupJid?: string;
    id: string;
    date: Date;
    isVideo?: boolean;
    status: WACallUpdateType;
    offline: boolean;
    latencyMs?: number;
};
/** What a CallStanzaHandler decided about acknowledging a <call> stanza. */
export type CallStanzaAck = 'baileys' | 'handled';
export type CallStanzaDecision = { ack: CallStanzaAck };
/**
 * Sees every <call> stanza before Yowtech parses it and may take over its
 * ack. Register with sock.setCallStanzaHandler(handler); pass undefined to
 * remove. { ack: 'handled' } means the handler sends its own ack.
 */
export type CallStanzaHandler = (node: any) => CallStanzaDecision | undefined | void | Promise<CallStanzaDecision | undefined | void>;
