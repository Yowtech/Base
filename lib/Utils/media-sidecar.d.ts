/// <reference types="node" />
export interface FirstFrameSidecarResult {
    firstFrameSidecar: Buffer;
    firstFrameLength: number;
}
export declare const createFirstFrameSidecar: (macKey: Uint8Array, iv: Uint8Array) => {
    feedPlaintext: (buff: Buffer) => void;
    feedCipher: (buff: Buffer) => void;
    finalize: (fileLength: number) => FirstFrameSidecarResult | undefined;
};
