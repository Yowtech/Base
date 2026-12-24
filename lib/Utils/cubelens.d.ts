import type { CubeSolver, CubeSolverOptions } from './cubesolver.js'

export interface CubeLensOptions {
    /** CubeSolver instance, true/options to enable via compat, or false to disable. */
    solver?: CubeSolver | CubeSolverOptions | boolean
    /** Command prefixes. Default /^[./#!]/ (Conan parity). */
    prefixes?: RegExp | string | string[]
    /** Alias for prefixes. */
    prefix?: RegExp | string | string[] | false
    /** Owner numbers/JIDs for isRealOwner. */
    owners?: string | string[]
    /** Delegated owner numbers/JIDs for isOwner. */
    delegatedOwners?: string | string[]
    /** Premium numbers/JIDs for isPremium. */
    premium?: string | string[]
    ownerMode?: string
    /** Roles array or callback; partner/premium roles set isPartner/isPremium. No DB access. */
    roles?: string[] | ((m: CubeLensMessage) => string[] | Promise<string[]>)
    /** false (default), 'cache' (only cached metadata), or 'fetch'. */
    groupMetadata?: false | 'cache' | 'fetch'
    logger?: any
    downloadImpl?: (message: any, type: string, options: any, ctx: any) => Promise<any>
    /** Enable automatic yowtech.cubelens events (compat option only). */
    auto?: boolean
}

export interface CubeLensQuoted {
    id: string
    chat: string
    sender: string
    senderAlt: string | null
    number: string
    phone: string | null
    username: string | null
    identity: string
    isLid: boolean
    type: string | undefined
    mtype: string | undefined
    message: any
    msg: any
    mimetype: string
    text: string
    body: string
    isImage: boolean
    isVideo: boolean
    isAudio: boolean
    isSticker: boolean
    isDocument: boolean
    download(type?: string, options?: any): Promise<any>
}

export interface CubeLensMessage {
    key: any
    id: string
    chat: string
    sender: string
    senderAlt: string | null
    addressingMode: string
    phone: string | null
    number: string
    identity: string
    username: string | null
    isLid: boolean
    bot: string | null
    botNumber: string
    fromMe: boolean
    isGroup: boolean
    isStatus: boolean
    isNewsletter: boolean
    isBaileys: boolean
    pushName: string
    type: string | undefined
    mtype: string | undefined
    msg: any
    message: any
    rawMessage: any
    isViewOnce: boolean
    body: string
    text: string
    timestamp: number
    contextInfo: any
    mentionedJid: string[]
    mentionedNumber: string[]
    mentionedIdentity: string[]
    mimetype: string
    isImage: boolean
    isVideo: boolean
    isAudio: boolean
    isSticker: boolean
    isDocument: boolean
    quoted: CubeLensQuoted | null
    isRealOwner: boolean
    isOwner: boolean
    isPremium: boolean
    isPartner: boolean
    roles: string[]
    isAdmin: boolean
    isBotAdmin: boolean
    metadata: any
    subject: string | null
    participants: any[]
    isCmd: boolean
    prefix: string
    command: string
    args: string[]
    arg: string
    download(type?: string, options?: any): Promise<any>
    reply(text: string, options?: any): Promise<any>
    react(emoji: string): Promise<any>
    send(content: any, options?: any): Promise<any>
    sendReply(content: any, options?: any): Promise<any>
    delete(): Promise<any>
    [key: string]: any
}

export declare function cubeLensCleanJid(jid: string): string
export declare function createCubeLens(sock: any, defaults?: CubeLensOptions): (message: any, options?: CubeLensOptions) => Promise<CubeLensMessage>
export declare const cubeLens: (message: any, options?: CubeLensOptions) => Promise<CubeLensMessage>
