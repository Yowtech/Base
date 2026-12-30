export const ANSWER_BEFORE_CLOSE_TIMEOUT_MS: number;
export const IN_FLIGHT_DRAIN_DEADLINE_MS: number;
export const answerBeforeClose: (send: () => Promise<any>, opts?: {
    isOpen?: () => boolean;
    closeSignal?: any;
    timeoutMs?: number;
    logger?: any;
    label?: string;
}) => Promise<'sent' | 'closed' | 'timeout' | 'failed'>;
export const createInFlightRegistry: (opts?: { logger?: any }) => {
    track: (work: any, label?: string) => Promise<any>;
    drain: (deadlineMs?: number) => Promise<{ drained: boolean; pending: number }>;
    readonly size: number;
};
export const withTimeout: (promise: Promise<any>, ms: number, error: any) => Promise<any>;
export const createPendingRetry: (opts: {
    run: () => Promise<any>;
    maxAttempts?: number;
    delaysMs?: number[];
    logger?: any;
    label?: string;
}) => {
    schedule: () => boolean;
    clear: () => void;
    readonly pending: boolean;
    readonly attempts: number;
};
