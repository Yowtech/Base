export declare const isGroupStatusStanza: (node: any) => boolean;
export declare const createGroupStatusHandler: (deps: {
    decryptStanza: (node: any) => { fullMessage: any; decrypt: () => Promise<void> };
    upsertMessage: (msg: any, type: 'notify' | 'append') => Promise<unknown> | unknown;
    sendAck: (node: any) => Promise<unknown> | unknown;
    shouldIgnoreJid?: (jid: string) => boolean;
    cleanMessage?: (msg: any) => void;
    logger?: any;
    dedupeTtlMs?: number;
    now?: () => number;
}) => (node: any) => Promise<boolean>;
//# sourceMappingURL=group-status.d.ts.map
