export type MexArgoError = { message: string; locations: { line: number; column: number }[] | null; path: (string | number)[] | null; extensions: Record<string, unknown> | null };
export type MexArgoResult = { data: unknown; errors: MexArgoError[]; hasEnvelope: boolean };
export function decodeMexArgo(content: Uint8Array | ArrayBuffer, queryId?: string): MexArgoResult;
export function decodeMexArgoWithWire(content: Uint8Array | ArrayBuffer, wire: unknown): MexArgoResult;
export function isBinaryArgoPayload(content: unknown): boolean;
export const MEX_WIRE_SCHEMAS: Readonly<Record<string, unknown>>;
