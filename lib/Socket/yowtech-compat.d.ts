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
    dispose(): void
}
