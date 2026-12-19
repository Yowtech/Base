import { proto } from '../../WAProto/index.js';

export type ChatThemeInput =
    | string
    | {
        preset?: string;
        colorSchemeId?: string;
        default?: boolean | { doodle?: boolean; isDoodleEnabled?: boolean };
        doodle?: boolean;
        stock?: string | { id?: string; stockImageId?: string; dimLevel?: number };
        stockImageId?: string;
        dimLevel?: number;
        solid?: { light?: string; dark?: string; colorLight?: string; colorDark?: string; doodle?: boolean; isDoodleEnabled?: boolean };
        custom?: {
            directPath: string;
            mediaKey: Uint8Array | string;
            fileEncSha256: Uint8Array | string;
            fileSha256: Uint8Array | string;
            dimLevel?: number;
        };
        clear?: boolean;
        timestampMs?: number;
    };

export interface ChatThemeOptions {
    timestampMs?: number;
    [key: string]: any;
}

export function buildChatThemeSetting(input: ChatThemeInput, options?: { timestampMs?: number }): proto.Message.IChatThemeSetting;
export function buildChatThemeMessage(input: ChatThemeInput, options?: { timestampMs?: number }): { protocolMessage: proto.Message.IProtocolMessage };
export function setChatTheme(client: { relayMessage: (...args: any[]) => Promise<any> }, jid: string, theme: ChatThemeInput, options?: ChatThemeOptions): Promise<any>;
export function clearChatTheme(client: { relayMessage: (...args: any[]) => Promise<any> }, jid: string, options?: ChatThemeOptions): Promise<any>;
declare const _default: {
    buildChatThemeSetting: typeof buildChatThemeSetting;
    buildChatThemeMessage: typeof buildChatThemeMessage;
    setChatTheme: typeof setChatTheme;
    clearChatTheme: typeof clearChatTheme;
};
export default _default;
