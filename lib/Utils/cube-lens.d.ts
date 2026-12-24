export interface CubeLensOptions {
    /** Command prefix: RegExp, string, string[], or false to disable parsing. Default /^[./#!]/ */
    prefix?: RegExp | string | string[] | false
    logger?: any
}

export interface CubeLensQuoted {
    id: string | null
    chat: string
    sender: string
    senderAlt: string | null
    number: string
    phone: string | null
    username: string | null
    identity: string | null
    type: string | null
    mtype: string | null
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
    download(): Promise<Buffer>
}

/** Conan-style serialized message (m). Field access has no side effects;
 * download/reply/react/send/sendReply/delete act only when called. */
export interface CubeLensMessage {
    [key: string]: any
    key: any
    id: string | null
    chat: string
    sender: string
    senderAlt: string | null
    addressingMode: string
    number: string
    phone: string | null
    username: string | null
    identity: string | null
    bot: string | null
    botNumber: string
    fromMe: boolean
    isGroup: boolean
    isStatus: boolean
    isNewsletter: boolean
    isBaileys: boolean
    pushName: string
    type: string | null
    mtype: string | null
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
    mentionedIdentity: (string | null)[]
    mimetype: string
    isImage: boolean
    isVideo: boolean
    isAudio: boolean
    isSticker: boolean
    isDocument: boolean
    isCmd: boolean
    prefix: string
    command: string
    args: string[]
    arg: string
    quoted: CubeLensQuoted | null
    download(): Promise<Buffer>
    reply(text: string, options?: Record<string, any>): Promise<any>
    send(content: any, options?: Record<string, any>): Promise<any>
    sendReply(content: any, options?: Record<string, any>): Promise<any>
    react(emoji: string): Promise<any>
    delete(): Promise<any>
}

export type CubeLens = (message: any, options?: CubeLensOptions) => CubeLensMessage

export declare function createCubeLens(sock?: any, defaults?: CubeLensOptions): CubeLens
export declare const cubeLens: CubeLens
