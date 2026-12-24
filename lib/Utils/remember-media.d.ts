export interface RememberMediaOptions {
    /** Default 200. */
    maxEntries?: number
    /** Total byte cap. Default 64MB. */
    maxBytes?: number
    /** Per-entry byte cap. Default 16MB. */
    maxEntryBytes?: number
    /** Expiry; 0 disables. Default 1h (media URL lifetime). */
    ttlMs?: number
    now?: () => number
    /** Compat wiring only: auto-capture descriptors from messages.upsert. */
    auto?: boolean
}

export interface RememberedMedia {
    key: string
    kind: string
    mimetype: string
    caption: string
    bytes: number
    mode: 'buffer' | 'descriptor'
    storedAt: number
    expiresAt: number | null
    buffer?: Buffer
    descriptor?: Record<string, any>
    content(extra?: Record<string, any>): Record<string, any>
}

export interface RememberMedia {
    remember(input: Uint8Array, options: { id: string; kind?: string; mimetype?: string; caption?: string }): string | false
    remember(rawMessage: any, options?: { id?: string }): string | false
    rememberUpsert(event: any): number
    recall(key: string): RememberedMedia | null
    has(key: string): boolean
    delete(key: string): boolean
    clear(): void
    list(): { key: string; kind: string; mimetype: string; bytes: number; mode: string; storedAt: number; expiresAt: number | null }[]
    stats(): { entries: number; bytes: number; maxEntries: number; maxBytes: number; maxEntryBytes: number; ttlMs: number; hits: number; misses: number; evictions: number; refused: number }
    stop(): ReturnType<RememberMedia['stats']>
}

export declare function createRememberMedia(options?: RememberMediaOptions): RememberMedia
