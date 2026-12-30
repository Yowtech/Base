export declare function encryptRecipientsWithRetry(options: {
    entries: Array<{ jid: string; [key: string]: any }>;
    encryptOne: (entry: any) => Promise<any>;
    refreshSessions?: (jids: string[]) => Promise<any>;
    optional?: boolean;
    logger?: any;
}): Promise<{ nodes: any[]; ready: string[]; failed: Array<{ jid: string; error: string }> }>;
export declare function createOnceGuard(options?: { maxEntries?: number; ttlMs?: number; now?: () => number }): {
    tryAcquire(key: string): boolean;
    has(key: string): boolean;
    size(): number;
    clear(): void;
};
export declare function createPhashAckHandler(options?: Record<string, any>): (attrs: any) => Promise<{
    handled: boolean;
    evicted: boolean;
    resent: boolean;
    reason?: string;
}>;
