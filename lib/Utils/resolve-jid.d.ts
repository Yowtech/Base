export function resolveJid(conn: any, message: any, target?: string | null): Promise<string | null>;
export function resolveJids(conn: any, message: any, targets?: Array<string | null | undefined>, options?: { maxTargets?: number; concurrency?: number }): Promise<Array<string | null>>;
/** Reverse of resolveJid: phone-number JID/number -> LID, or null. */
export function resolveLid(conn: any, target: string): Promise<string | null>;
