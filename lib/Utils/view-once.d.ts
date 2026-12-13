export interface ViewOnceUnwrapped {
    content: any;
    viewOnce: boolean;
    mediaKey: string | undefined;
    media: any;
    type: string | undefined;
    text: string | undefined;
}
export declare const unwrapViewOnceMessage: (content: any) => ViewOnceUnwrapped;
export interface ReadViewOnceOptions {
    store?: any;
    getMessage?: (key: any) => Promise<any> | any;
    candidates?: any[];
    maxBytes?: number;
    mediaRetry?: boolean;
    allowNonViewOnce?: boolean;
    logger?: any;
    downloadContentFromMessage?: (media: any, type: string, opts: any) => Promise<any>;
}
export interface ReadViewOnceResult {
    buffer?: Buffer;
    text?: string;
    type: string;
    mediaType: string;
    mimetype?: string;
    caption?: string;
    fileName?: string;
    ptv: boolean;
    ptt: boolean;
    viewOnce: boolean;
    key: any;
    message: any;
    media?: any;
}
export declare const readViewOnce: (sock: any, quotedMsg: any, options?: ReadViewOnceOptions) => Promise<ReadViewOnceResult>;
