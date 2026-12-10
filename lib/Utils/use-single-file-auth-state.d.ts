export function useSingleFileAuthState(fileName: any): Promise<{
    state: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => {};
            set: (data: any) => Promise<void>;
        };
    };
    saveCreds: () => Promise<void>;
    flush: () => Promise<void>;
    close: () => Promise<void>;
}>;
//# sourceMappingURL=use-single-file-auth-state.d.ts.map