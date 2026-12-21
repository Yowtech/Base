import type { YowtechAuthHealth } from './yowtech-features.js';

export function useSqliteAuthState(opts: any): Promise<{
    state: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => Promise<{}>;
            set: (data: any) => Promise<void>;
        };
    };
    saveCreds: () => Promise<void>;
    clearState: () => Promise<void>;
    flush: () => Promise<void>;
    close: () => Promise<void>;
    /** Redacted diagnosis: integrity/journal/counts + booleans, no secrets/JID. */
    health: () => Promise<YowtechAuthHealth>;
    /** VACUUM INTO backup (chmod 600); refuses overwrite and :memory:. */
    snapshot: (destPath: string) => Promise<{ path: string; bytes: number }>;
}>;
