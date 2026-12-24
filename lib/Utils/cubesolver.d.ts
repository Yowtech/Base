export interface CubeSolverOptions {
    /** Max learned identities (LRU eviction). Default 10000. */
    maxEntries?: number
    /** Entry lifetime in ms; 0 = no expiry. Default 30 days. */
    ttlMs?: number
    now?: () => number
}

export interface CubeSolver {
    /** Deep-scan messages/keys/contexts for LID<->phone pairs. Returns pairs learned. */
    learn(...sources: any[]): number
    remember(...sources: any[]): number
    learnPair(a: string, b: string): boolean
    learnUsername(lid: string, username: string): boolean
    /** Phone when known, else bare id (Conan resolve parity). */
    resolve(jid: string): string
    numberFor(jid: string): string
    number(jid: string): string
    /** Phone digits or null; never invented. */
    phoneFor(jid: string): string | null
    getPhone(jid: string): string | null
    usernameFor(jid: string): string | null
    getUsername(jid: string): string | null
    identityFor(jid: string): string
    getIdentity(jid: string): string
    lidFor(value: string): string | null
    /** Phone JID when known, else cleaned original JID (unknown LID stays LID). */
    jidFor(value: string): string | null
    toJid(value: string): string | null
    has(jid: string): boolean
    clear(): void
    stats(): { size: number; maxEntries: number; ttlMs: number; learned: number }
    normalize(jid: string): string
    preserveMentionJid(value: any): string | null
    uniqueMentionJids(values: any[]): string[]
    mentionToken(value: any): string | null
    phoneDigits(value: any): string | null
    phoneJid(value: any): string | null
}

export declare function cubeSolverNormalize(jid?: string): string
export declare function preserveMentionJid(value: any): string | null
export declare function uniqueMentionJids(values: any[]): string[]
export declare function mentionToken(value: any): string | null
export declare function phoneDigits(value: any): string | null
export declare function phoneJid(value: any): string | null
export declare function createCubeSolver(options?: CubeSolverOptions): CubeSolver
