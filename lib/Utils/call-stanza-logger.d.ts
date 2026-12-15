export interface CallStanzaLogEntry {
    seq: number;
    at: string;
    direction: 'in' | 'out';
    tag: string;
    childTags: string[];
    status?: string;
    callId?: string;
    from?: string;
    to?: string;
    type?: string;
    groupJid?: string;
    offline: boolean;
    node: any;
    xml: string;
    [key: string]: any;
}
export interface CallStanzaLoggerOptions {
    enabled?: boolean;
    maxEntries?: number;
    sink?: (entry: CallStanzaLogEntry) => void | Promise<void>;
    logger?: any;
    level?: string;
    /** Log binary payloads as capped hex instead of length+fingerprint. Default false. */
    includeBinary?: boolean;
    /** Do not redact token/key-like attribute values. Default false. */
    includeSensitive?: boolean;
    directions?: Array<'in' | 'out'>;
    /** Also capture call-related <notification> stanzas. Default true. */
    notifications?: boolean;
}
export interface CallStanzaLogger {
    configure: (next: boolean | ((entry: CallStanzaLogEntry) => void) | CallStanzaLoggerOptions | null | undefined) => CallStanzaLogger;
    log: (direction: 'in' | 'out', node: any, meta?: Record<string, any>) => CallStanzaLogEntry | undefined;
    shouldCapture: (direction: 'in' | 'out', node: any) => boolean;
    entries: () => CallStanzaLogEntry[];
    clear: () => void;
    stats: () => { enabled: boolean; captured: number; buffered: number; dropped: number; sinkErrors: number; maxEntries: number };
    readonly enabled: boolean;
}
export declare const redactCallStanza: (node: any, options?: { includeBinary?: boolean; includeSensitive?: boolean; maxBinaryHex?: number }, depth?: number) => any;
export declare const formatCallStanza: (redacted: any, indent?: number) => string;
export declare const isCallRelatedNotification: (node: any) => boolean;
export declare const createCallStanzaLogger: (options?: boolean | ((entry: CallStanzaLogEntry) => void) | CallStanzaLoggerOptions) => CallStanzaLogger;
