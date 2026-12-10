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
}>;
//# sourceMappingURL=use-sqlite-auth-state.d.ts.map