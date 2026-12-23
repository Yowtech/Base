export declare const attachStatusAckHandler: (ws: any, sendAck: (node: any) => Promise<unknown> | unknown, logger?: any, describeNode?: (node: any) => unknown, shouldAck?: (node: any) => boolean) => () => void;
export declare const ackDedupeKey: (node: any, errorCode?: any) => string | undefined;
export declare const createSentAckDedupe: (cache: any) => {
    claim(node: any, errorCode?: any): {
        duplicate: boolean;
        release(): void;
    };
};
//# sourceMappingURL=status-ack.d.ts.map
