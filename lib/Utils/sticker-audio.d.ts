/// <reference types="node" />

/** proto.MessageAssociation.AssociationType.STICKER_ANNOTATION */
export declare const STICKER_ANNOTATION_ASSOCIATION_TYPE: 11

export interface StickerAudioOptions {
    /** Audio mimetype. Default 'audio/ogg; codecs=opus'. */
    audioMimetype?: string
    /** Alias of audioMimetype. */
    mimetype?: string
    /** Send the audio as a voice note. Default false. */
    ptt?: boolean
    /** Audio duration in seconds; computed when omitted and possible. */
    seconds?: number
    /** Parent sticker message id (child id is derived deterministically). */
    messageId?: string
    /** Quoted message for the parent sticker. */
    quoted?: any
    ephemeralExpiration?: number
    width?: number
    height?: number
    isAnimated?: boolean
    userJid?: string
    logger?: any
    /** Normalize the sticker first (true for defaults, or normalize options). */
    normalize?: boolean | NormalizeAnimatedStickerOptions
}

export interface StickerAudioResult {
    /** Parent sticker message key. */
    key: any
    /** Parent sticker WebMessageInfo. */
    sticker: any
    /** Associated audio child WebMessageInfo (associationType 11). */
    audio: any
}

export interface NormalizeAnimatedStickerOptions {
    /** Output size budget in bytes. Default 500 * 1024. */
    maxBytes?: number
    /** Duration budget in milliseconds. Default 10000. */
    maxDuration?: number
    /** Alias of maxDuration (milliseconds). */
    maxDurationMs?: number
    /** Frame cap before even sampling. Default 60. */
    maxFrames?: number
}

export declare function buildStickerAudioChildMessage(input: {
    audioMessage: any
    parentMessageKey: { remoteJid: string; id: string; fromMe?: boolean; participant?: string }
}): any

/**
 * Normalize an animated/static sticker to 512x512 WebP within maxBytes /
 * maxDuration (ms), via sharp per-page extraction + animated WebP encode.
 * No ffmpeg; requires the optional sharp peer.
 */
export declare function normalizeAnimatedSticker(
    buffer: Buffer | Uint8Array,
    options?: NormalizeAnimatedStickerOptions
): Promise<Buffer>

export interface StickerAudioSystem {
    send(chat: string, stickerBuffer: Buffer | Uint8Array, audioBuffer: Buffer | Uint8Array, options?: StickerAudioOptions): Promise<StickerAudioResult>
    normalize(buffer: Buffer | Uint8Array, options?: NormalizeAnimatedStickerOptions): Promise<Buffer>
    enable(value?: boolean): { active: boolean }
    disable(): { active: boolean }
    status(): { active: boolean }
    readonly enabled: boolean
}

export declare function isAudioStickerContent(content: any): boolean
export declare function assertAudioStickerContent(content: any): Record<string, any>

/** Per-socket sticker-audio system; disabled until enable(true). */
export declare function createStickerAudio(sock: any): StickerAudioSystem
