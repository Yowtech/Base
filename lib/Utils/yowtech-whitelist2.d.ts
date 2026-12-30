export declare function createStanzaDiffRecorder(options?: any): any
export declare function createDownloadQueue(options?: any): any
export declare function createDeviceWatcher(options?: any): any
export declare function createReconnectBackoff(options?: any): any
export declare function createReconnectManager(options: { reconnect: (info: any) => any; [key: string]: any }): any
export declare function createEditHistory(options?: any): any
export declare function createLogRotation(options?: any): any
export declare function createCrashReport(options?: any): any
export declare class MediaSizeGuardError extends Error { code: string; bytes: number; maxBytes: number; direction: string }
export declare function createMediaSizeGuard(options?: any): any
export declare function createStanzaSizeMonitor(options?: any): any
