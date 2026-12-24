export interface YowtechRateLimitResult {
    allowed: boolean
    remaining: number
    retryAfterMs: number
    resetAt: number
    limit: number
    count: number
}

export interface YowtechRateLimiter {
    check(jid: string, options?: { max?: number; windowMs?: number }): YowtechRateLimitResult
    reset(jid?: string): number
    stats(): { entries: number; maxEntries: number }
}

export declare function createRateLimiter(options?: { maxEntries?: number; now?: () => number }): YowtechRateLimiter

export interface YowtechMediaCache {
    get(key: string): Buffer | undefined
    set(key: string, value: Uint8Array): boolean
    delete(key: string): boolean
    clear(): void
    stats(): {
        entries: number
        bytes: number
        maxEntries: number
        maxBytes: number
        ttlMs: number
        hits: number
        misses: number
        evictions: number
    }
}

/** Bounded LRU cache compatible with config.mediaCache. ttlMs 0 = no expiry. */
export declare function createMediaCache(options?: {
    maxEntries?: number
    maxBytes?: number
    ttlMs?: number
    now?: () => number
}): YowtechMediaCache

export interface YowtechDisconnectInfo {
    code: number | null
    name: string
    shouldReconnect: boolean
    action: string
    message?: string
}

export declare function describeDisconnect(errorOrCode: any): YowtechDisconnectInfo

export type YowtechHandlerResult<T = any> =
    | { ok: true; value: T }
    | {
        ok: false
        name: string
        timedOut: boolean
        error: { name: string; message: string; code?: any }
    }

export declare function wrapHandler<T extends (...args: any[]) => any>(
    fn: T,
    options?: {
        timeoutMs?: number
        name?: string
        onError?: (error: any, info: { name: string; args: any[] }) => void | Promise<void>
        rethrow?: boolean
    }
): ((...args: Parameters<T>) => Promise<YowtechHandlerResult<Awaited<ReturnType<T>>>>) & { handlerName: string }

export interface YowtechMessageStore {
    add(message: any): boolean
    add(chatJid: string, message: any): boolean
    get(chatJid: string, id: string): any
    recent(chatJid: string, limit?: number): any[]
    clear(chatJid?: string): number
    stats(): { chats: number; messages: number; maxPerChat: number; maxChats: number; ttlMs: number }
}

export declare function createMessageStore(options?: {
    maxPerChat?: number
    maxChats?: number
    ttlMs?: number
    now?: () => number
}): YowtechMessageStore

export interface YowtechAuthHealth {
    ok: boolean
    source: string
    storage?: string
    closed?: boolean
    integrity: string | null
    journalMode: string | null
    synchronous?: string | number | null
    counts: { creds: number | null; keys: number | null } | null
    credsPresent: boolean
    credsValid: boolean
    registered: boolean
    mePresent: boolean
    checkedAt: number
}

/** Redacted creds-only health summary (booleans only, no JID/secrets). */
export declare function describeAuthCreds(authState: any): YowtechAuthHealth

export type YowtechAutoLogScope = 'private' | 'group' | 'status' | 'newsletter' | 'broadcast' | 'unknown'
export declare const AUTO_LOG_SCOPES: YowtechAutoLogScope[]
export declare function classifyAutoLogScope(remoteJid: string, message?: any): YowtechAutoLogScope
export declare function autoLogScopePath(basePath: string, scope: YowtechAutoLogScope): string
/** Safe per-chat file stem for a chat JID (device stripped, LID marked, no separators; sanitized/ambiguous ids get a hash suffix so distinct chats cannot collide). */
export declare function autoLogChatFileStem(chatJid: string): string

export interface YowtechAutoLogMessages {
    path: string
    /** Per-scope directories under rootDir (files inside are per chat ID). */
    paths: Record<YowtechAutoLogScope, string>
    rootDir: string
    maxBytes: number
    maxFiles: number
    maxTotalBytes: number
    pathFor(chatJid: string, message?: any): string
    log(message: any): boolean
    flush(): Promise<void>
    stop(): Promise<void>
    stats(): { path: string; paths: Record<YowtechAutoLogScope, string>; rootDir: string; maxBytes: number; maxFiles: number; maxTotalBytes: number; sizes: Record<string, number | null>; files: number; totalBytes: number; pruned: number; prunedQueued: number; queued: number; written: number; dropped: number; rotations: number; lastError: string | null; stopped: boolean }
}

/** Opt-in txt transcript logger, default OFF. Media as [gambar : url]. Per-chat files: `path` stem is the root dir (logs/messages/private/<number>.txt, logs/messages/group/<groupId>.txt, logs/messages/status/<poster>.txt, logs/messages/newsletter/<id>.txt, logs/messages/broadcast/<id>.txt, logs/messages/unknown/<id>.txt for unrecognized domains — never silently private). One line per message, control characters stripped. Bounds strict under burst: per-file ring maxBytes (5MB), maxFiles (500), maxTotalBytes (100MB), queue maxQueueBytes (1MB). */
export declare function createAutoLogMessages(options?: {
    path?: string
    maxBytes?: number
    maxFiles?: number
    maxTotalBytes?: number
    maxQueueBytes?: number
    flushMs?: number
    exclude?: string[]
    now?: () => number
}): YowtechAutoLogMessages

export type YowtechAutoLogAction = 'message' | 'reaction' | 'edit' | 'delete' | 'poll-vote' | 'presence' | 'group-participants' | 'newsletter-reaction'

export interface YowtechAutoLogMessagesV2Action {
    dir: string
    /** Per-scope directories under rootDir (files inside are per chat ID). */
    paths: Record<YowtechAutoLogScope, string>
    rootDir: string
    maxBytes: number
    maxFiles: number
    maxTotalBytes: number
    pathFor(chatJid: string, message?: any): string
    handleMessage(message: any): boolean
    handleReaction(entries: any[]): boolean
    handleUpdate(updates: any[]): boolean
    handleDelete(event: any): boolean
    handlePresence(event: any): boolean
    handleGroupParticipants(event: any): boolean
    handleNewsletterReaction(event: any): boolean
    flush(): Promise<void>
    stop(): Promise<void>
    stats(): { dir: string; paths: Record<YowtechAutoLogScope, string>; rootDir: string; maxBytes: number; maxFiles: number; maxTotalBytes: number; sizes: Record<string, number | null>; files: number; totalBytes: number; pruned: number; prunedQueued: number; queued: number; written: number; dropped: number; byAction: Record<string, number>; rotations: number; lastError: string | null; stopped: boolean }
}

/** Opt-in per-action logger, default OFF. Per-chat files under `dir` (private/<number>.txt, group/<groupId>.txt, status/<poster>.txt, newsletter/<id>.txt, broadcast/<id>.txt, unknown/<id>.txt for unrecognized domains — never silently private). One line per action, control characters stripped. Bounds strict under burst: per-file ring maxBytes (5MB), maxFiles (500), maxTotalBytes (100MB), queue maxQueueBytes (1MB). */
export declare function createAutoLogMessagesV2Action(options?: {
    dir?: string
    maxBytes?: number
    maxFiles?: number
    maxTotalBytes?: number
    maxQueueBytes?: number
    flushMs?: number
    exclude?: string[]
    actions?: YowtechAutoLogAction[]
    now?: () => number
}): YowtechAutoLogMessagesV2Action

export declare function formatAutoLogActionLine(entry: {
    action: string; scope: string; chatJid?: string; senderJid?: string
    messageId?: string | null; pushName?: string | null; detail?: string; at?: number
}, now?: () => number): string

export declare function formatAutoLogLine(message: any, now?: () => number): string

export interface YowtechViewOnceAuto {
    dir: string
    maxBytes: number
    whitelist: string[]
    handle(message: any): Promise<any>
    flush(): Promise<void>
    stop(): Promise<void>
    stats(): { dir: string; maxBytes: number; whitelist: string[]; saved: number; skipped: number; failed: number; pruned: number; lastError: string | null; stopped: boolean }
}

/** Opt-in whitelist-only silent View Once saver, default OFF. Saves <dir>/<time>.<ext> (default .cache/ViewOnce), folder cap default 50MB, oldest pruned. Whitelist (chat/sender JIDs or bare numbers) is mandatory. */
export declare function createViewOnceAuto(options: {
    whitelist: string[]
    dir?: string
    maxBytes?: number
    sock?: any
    onSaved?: (info: any) => void
    onError?: (error: any, message: any) => void
    now?: () => number
}): YowtechViewOnceAuto

export interface YowtechPresenceSummary {
    jid: string | null
    tracked: boolean
    whitelisted: boolean
    events: number
    online: number
    typing: number
    recording: number
    currentState: string | null
    lastSeen: number | null
    lastOnlineAt: number | null
    activeHours: number[]
    peakHours: { hour: number; count: number }[]
    predictedActiveHour: number | null
}

export interface YowtechPresenceDiary {
    whitelist: string[]
    record(event: any): number
    summary(jid: string): YowtechPresenceSummary
    list(): string[]
    clear(jid?: string): number
    stop(): void
    stats(): { whitelist: string[]; contacts: number; recorded: number; skipped: number; maxEventsPerContact: number; retentionMs: number; stopped: boolean }
}

/** Opt-in whitelist-only presence diary, default OFF. Bounded local store of online/typing/last-seen patterns; summary gives active hours + predicted peak hour. */
export declare function createPresenceDiary(options: {
    whitelist: string[]
    maxEventsPerContact?: number
    retentionMs?: number
    now?: () => number
}): YowtechPresenceDiary
