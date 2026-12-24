export interface MediaCacheOptions {
    /** Max entries (LRU eviction). Default 300 (Conan parity). */
    maxEntries?: number
    /** Entry lifetime in ms; 0 = no expiry. Default 24h (Conan parity). */
    ttlMs?: number
    now?: () => number
}

export interface MediaCacheEntry {
    message: any
    viewOnce: boolean
    at: number
}

export interface MediaCache {
    remember(chat: string, id: string, rawMessage: any, altChats?: string[]): { stored: boolean; reason: string; info?: any; keys?: number }
    remember(rawMessageWithKey: any): { stored: boolean; reason: string; info?: any; keys?: number }
    rememberMedia: MediaCache['remember']
    recall(chat: string, id: string, altChat?: string): MediaCacheEntry | null
    recall(key: { remoteJid: string; id: string; remoteJidAlt?: string }): MediaCacheEntry | null
    recallMedia: MediaCache['recall']
    has(chat: string, id: string, altChat?: string): boolean
    forget(chat: string, id: string): boolean
    clear(): void
    stats(): { size: number; maxEntries: number; ttlMs: number }
    unwrapMedia(message: any): { message: any; viewOnce: boolean }
    findMediaType(message: any): string | null
    hasDownloadInfo(message: any): boolean
    describeMedia(message: any): { type: string; mediaKey: boolean; directPath: boolean; urlHost: string }
    isMissingMediaError(error: any): boolean
    downloadHostFor(sock: any, content: any): string | undefined
    refreshMediaMessage(sock: any, key: any, message: any): Promise<any>
    missingMediaMessage: string
}

export declare const MISSING_MEDIA_MESSAGE: string
export declare function unwrapMedia(message: any): { message: any; viewOnce: boolean }
export declare function findMediaType(message: any): string | null
export declare function hasDownloadInfo(message: any): boolean
export declare function describeMedia(message: any): { type: string; mediaKey: boolean; directPath: boolean; urlHost: string }
export declare function isMissingMediaError(error: any): boolean
export declare function downloadHostFor(sock: any, content: any): string | undefined
export declare function refreshMediaMessage(sock: any, key: any, message: any): Promise<any>
export declare function createMediaCache(options?: MediaCacheOptions): MediaCache
