export declare const deviceCacheKey: ({ user, server }: {
    user: string;
    server: string;
}) => string;
export declare const matchesDeviceRoster: (key: string, devices: any) => boolean;
export declare const isSendingDevice: (device: any, meId: any, meLid: any) => boolean;
export declare const excludeSendingDevice: (devices: any[], meId: any, meLid: any) => any[];
//# sourceMappingURL=device-cache.d.ts.map
