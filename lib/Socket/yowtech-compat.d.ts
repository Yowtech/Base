import type {
    YowtechAuthHealth,
    YowtechAutoLogMessages,
    YowtechAutoLogMessagesV2Action,
    YowtechAutoLogAction,
    YowtechDisconnectInfo,
    YowtechHandlerResult,
    YowtechMessageStore,
    YowtechRateLimitResult,
    YowtechViewOnceAuto,
    YowtechPresenceDiary,
    YowtechPresenceSummary
} from '../Utils/yowtech-features.js'
import type { CubeLensMessage, CubeLensOptions } from '../Utils/cubelens.js'
import type { CubeSolver, CubeSolverOptions } from '../Utils/cubesolver.js'
import type { RememberMedia, RememberMediaOptions } from '../Utils/remember-media.js'
import type { NormalizeAnimatedStickerOptions, StickerAudioOptions, StickerAudioResult } from '../Utils/sticker-audio.js'

export interface YowtechCompatOptions {
    maxStatuses?: number
    statusTtlMs?: number
    includeOwnStatuses?: boolean
    /** Auth state for authHealth()/snapshotAuth() (e.g. useSqliteAuthState result). */
    authState?: any
    /** Auto-capture messages.upsert into messageStore. Default false (opt-in). */
    messageStore?: boolean | { maxPerChat?: number; maxChats?: number; ttlMs?: number }
    /** Opt-in txt transcript log. Default false (records chats to disk). */
    autoLogMessages?: boolean | { path?: string; maxBytes?: number; maxFiles?: number; maxTotalBytes?: number; maxQueueBytes?: number; flushMs?: number; exclude?: string[] }
    /** Opt-in per-action log, scope-separated files. Default false. */
    autoLogMessagesV2Action?: boolean | { dir?: string; maxBytes?: number; maxFiles?: number; maxTotalBytes?: number; maxQueueBytes?: number; flushMs?: number; exclude?: string[]; actions?: YowtechAutoLogAction[] }
    /** Opt-in whitelist-only silent View Once saver. Default false. */
    viewOnceAuto?: false | { whitelist: string[]; dir?: string; maxBytes?: number; onSaved?: (info: any) => void; onError?: (error: any, message: any) => void }
    /** Opt-in whitelist-only presence diary. Default false. */
    presenceDiary?: false | { whitelist: string[]; maxEventsPerContact?: number; retentionMs?: number }
    /** CubeLens serializer defaults; true or { auto: true } also enables yowtech.cubelens events. Default false. */
    cubeLens?: boolean | CubeLensOptions
    /** CubeSolver LID<->phone identity map. Default false (opt-in); feeds CubeLens. */
    cubeSolver?: boolean | CubeSolverOptions
    /** MediaCache raw-media memory for quoted/RVO downloads. Default false (opt-in). */
    mediaCache?: boolean | RememberMediaOptions
    /** deadEvent: suppress group-participants.update triggers to SC/user listeners. Default false (opt-in); internal consumers (CubeSolver, AutoLog V2, groupMetadataCache, in-memory store) keep receiving. */
    deadEvent?: boolean
    /** stickerAudio: sticker + associated audio child (STICKER_ANNOTATION) and normalizeAnimatedSticker. Default false (opt-in); while disabled both throw. */
    stickerAudio?: boolean
    /** Alias of mediaCache. Default false (opt-in). */
    rememberMedia?: boolean | RememberMediaOptions
    rateLimitMaxEntries?: number
    /** Opt-in whitelist feature. Default false. */
    antiDeleteVault?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    groupMetadataCache?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    receiptTracker?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    undoSend?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    timeCapsule?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    quoteArchive?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    silentPoll?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    keywordSentinel?: boolean | Record<string, any>
    /** Opt-in whitelist feature. Default false. */
    mediaFingerprint?: boolean | Record<string, any>
}

export type YowtechStatusMediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker'
export type YowtechLinkKind = 'tiktok' | 'instagram' | 'facebook' | 'whatsapp_channel' | 'whatsapp_group_invite' | 'telegram' | 'generic'

export interface YowtechStatusEntry {
    id: string
    ownerJid: string
    chatJid: string
    fromMe: boolean
    timestampMs: number
    mediaKind: YowtechStatusMediaKind
    mimetype?: string
    caption?: string
    message: any
}

export interface YowtechCompat {
    /** Framework helpers installed by enhanceSocket into the same namespace. */
    plugins?: any
    middleware?: any
    hooks?: any
    router?: any
    collectors?: Map<any, any>
    scheduler?: Map<any, any>
    status: {
        list(options?: { chatJid?: string; chats?: string[]; owner?: string; kinds?: YowtechStatusMediaKind[]; since?: number; limit?: number }): YowtechStatusEntry[]
        react(input: { statusId: string; owner?: string; chatJid?: string; emoji: string; options?: any }): Promise<any>
        like(input: { statusId: string; owner?: string; chatJid?: string; options?: any }): Promise<any>
        apply(input: { targets?: string[]; action: 'react' | 'like'; emoji?: string; chats?: string[]; list?: { kinds?: YowtechStatusMediaKind[]; since?: number; limit?: number }; intervalMs?: number; options?: any }): Promise<{ attempted: number; reacted: number; failed: { statusId: string; message: string }[] }>
        download(input: { chatJid: string; owner?: string; kinds?: YowtechStatusMediaKind[]; limit?: number; maxBytes?: number }): Promise<{ entry: YowtechStatusEntry; bytes: Uint8Array }[]>
        downloadGroup(groupJid: string, options?: { owner?: string; kinds?: YowtechStatusMediaKind[]; limit?: number; maxBytes?: number }): Promise<{ entry: YowtechStatusEntry; bytes: Uint8Array }[]>
    }
    group: {
        deleteStatus(input: { groupJid: string; messageId: string; participant?: string; options?: any }): Promise<any>
    }
    privacy: {
        sendBlockList(input: { to: string; title?: string; options?: any }): Promise<any>
    }
    newsletter: {
        uploadMedia(input: { filePath: string | Uint8Array; mediaType: 'image' | 'video' | 'audio' | 'gif'; timeoutMs?: number }): Promise<Record<string, any> & { mediaHandle: string }>
        sendStatus(input: any): Promise<{ id: string; serverId?: number; ack: any; payload: Uint8Array }>
        reactToStatus(input: { jid: string; messageId: string; parentServerId: number | string; reaction?: string }): Promise<any>
        revokeStatus(input: { jid: string; statusId: string }): Promise<any>
        fetchStatuses(input: { jid: string; count?: number; since?: number; before?: number | string; after?: number | string }): Promise<{ jid?: string; t?: number; statuses: any[] }>
    }
    links: {
        evaluateGroupLink(event: any, options?: { kinds?: YowtechLinkKind[]; deleteMessage?: boolean; isAllowedSender?: (groupJid: string, senderJid: string) => Promise<boolean> }): Promise<{ matched: boolean; action: 'ignored' | 'allowed' | 'deleted' | 'delete_failed'; kind?: YowtechLinkKind; url?: string; error?: string }>
        createAdminAllowList(loadMetadata: (groupJid: string) => Promise<any>): (groupJid: string, senderJid: string) => Promise<boolean>
    }
    parseCallLogRecord(record: any): any
    /** Redacted auth diagnosis (no secrets/full JID). */
    authHealth(authState?: any): Promise<YowtechAuthHealth>
    /** SQLite VACUUM INTO snapshot via the auth state's snapshot(). */
    snapshotAuth(destPath: string, authState?: any): Promise<{ path: string; bytes: number }>
    snapshotAuth(authState: any, destPath: string): Promise<{ path: string; bytes: number }>
    /** Opt-in per-JID fixed-window rate limit; does not alter sendMessage. */
    rateLimit(jid: string, options?: { max?: number; windowMs?: number }): YowtechRateLimitResult
    rateLimitReset(jid?: string): number
    describeDisconnect(errorOrCode: any): YowtechDisconnectInfo
    lastDisconnect(): (YowtechDisconnectInfo & { at: number }) | null
    wrapHandler<T extends (...args: any[]) => any>(
        fn: T,
        options?: {
            timeoutMs?: number
            name?: string
            onError?: (error: any, info: { name: string; args: any[] }) => void | Promise<void>
            rethrow?: boolean
        }
    ): ((...args: Parameters<T>) => Promise<YowtechHandlerResult<Awaited<ReturnType<T>>>>) & { handlerName: string }
    /** LID/message -> phone-number JID, or null. */
    resolveJid(target: string): Promise<string | null>
    resolveJid(message: any, target?: string | null): Promise<string | null>
    /** Phone-number JID/number -> LID, or null. */
    resolveLid(target: string): Promise<string | null>
    messageStore: YowtechMessageStore
    /** Message content for a key (config.getMessage shape), or undefined. */
    getMessage(key: { remoteJid: string; id: string }): any
    /** Start (options/true) or stop (false) the txt transcript log. */
    autoLogMessages(options?: boolean | { path?: string; maxBytes?: number; maxFiles?: number; maxTotalBytes?: number; maxQueueBytes?: number; flushMs?: number; exclude?: string[] }): YowtechAutoLogMessages | Promise<any> | null
    /** Start (options/true) or stop (false) the per-action scope-separated log. */
    autoLogMessagesV2Action(options?: boolean | { dir?: string; maxBytes?: number; maxFiles?: number; maxTotalBytes?: number; maxQueueBytes?: number; flushMs?: number; exclude?: string[]; actions?: YowtechAutoLogAction[] }): YowtechAutoLogMessagesV2Action | Promise<any> | null
    /** Start (options with whitelist) or stop (false) the silent View Once saver. Emits yowtech.viewonce on save. */
    viewOnceAuto(options: false | { whitelist: string[]; dir?: string; maxBytes?: number; onSaved?: (info: any) => void; onError?: (error: any, message: any) => void }): YowtechViewOnceAuto | Promise<any> | null
    /** Start (options with whitelist) or stop (false) the presence diary. */
    presenceDiary(options: false | { whitelist: string[]; maxEventsPerContact?: number; retentionMs?: number }): YowtechPresenceDiary | any | null
    /** Active-hour summary + predicted peak hour for a whitelisted contact. */
    presenceSummary(jid: string): YowtechPresenceSummary
    /** CubeLens: serialize a raw message into a clean Conan-style m. */
    cubeLens(message: any, options?: CubeLensOptions): Promise<CubeLensMessage>
    /** CubeSolver: enable (true/options), disable (false), or get the identity map; helpers delegate when active. */
    cubeSolver(options?: boolean | CubeSolverOptions): CubeSolver | any | null
    /** MediaCache: enable (true/options), disable (false), or get the cache; helpers delegate when active. */
    mediaCache(options?: boolean | RememberMediaOptions): RememberMedia | any | null
    /** deadEvent: enable (true), disable (false), or query status (no arg). While active, welcome/goodbye/promote/demote triggers are not delivered to SC/user listeners; internal library consumers keep receiving them. */
    deadEvent(options?: boolean): { active: boolean; suppressed: number }
    /** stickerAudio: send sticker parent + associated audio child (associationType 11). Throws while disabled; enable via yowtechCompat { stickerAudio: true } or stickerAudio.enable(true). */
    stickerAudio: {
        (chat: string, stickerBuffer: Buffer | Uint8Array, audioBuffer: Buffer | Uint8Array, options?: StickerAudioOptions): Promise<StickerAudioResult>
        enable(value?: boolean): { active: boolean }
        disable(): { active: boolean }
        status(): { active: boolean }
    }
    /** Normalize animated sticker to 512x512 WebP within maxBytes/maxDuration (ms) via sharp, no ffmpeg. Gated by stickerAudio opt-in. */
    normalizeAnimatedSticker(buffer: Buffer | Uint8Array, options?: NormalizeAnimatedStickerOptions): Promise<Buffer>
    /** Start (options/true) or stop (false) antiDeleteVault. Returns the bounded instance. */
    antiDeleteVault(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) groupMetadataCache. Returns the bounded instance. */
    groupMetadataCache(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) receiptTracker. Returns the bounded instance. */
    receiptTracker(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) undoSend. Returns the bounded instance. */
    undoSend(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) timeCapsule. Returns the bounded instance. */
    timeCapsule(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) quoteArchive. Returns the bounded instance. */
    quoteArchive(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) silentPoll. Returns the bounded instance. */
    silentPoll(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) keywordSentinel. Returns the bounded instance. */
    keywordSentinel(options?: boolean | Record<string, any>): any
    /** Start (options/true) or stop (false) mediaFingerprint. Returns the bounded instance. */
    mediaFingerprint(options?: boolean | Record<string, any>): any
    dispose(): void
}
