export interface CubeSolverOptions {
    /** LRU cap on learned pairs. Default 5000. */
    maxEntries?: number
    /** Pair expiry; 0 disables. Default 30 days. */
    ttlMs?: number
    /** 'first' (default): conflicts never overwrite. 'latest': explicit opt-in overwrite. */
    trust?: 'first' | 'latest'
    now?: () => number
    sock?: any
}

export interface CubeSolver {
    /** Learn a validated LID/phone pair (either order). False when refused/conflicting. */
    learn(a: string, b: string): boolean
    /** Learn from server-set key alt pairs only, never message content. */
    learnFromMessage(raw: any): number
    learnFromParticipants(participants: any[]): number
    attach(sock: any): CubeSolver
    numberFor(jid: string): string | null
    phoneJidFor(jid: string): string | null
    lidJidFor(jid: string): string | null
    mentionJid(target: string, options?: { prefer?: 'pn' | 'lid' }): string | null
    mentions(targets: string | string[], options?: { prefer?: 'pn' | 'lid' }): string[]
    resolve(jid: string): Promise<string | null>
    resolveLid(jid: string): Promise<string | null>
    entries(): [string, string][]
    restore(entries: [string, string][]): number
    delete(jid: string): boolean
    clear(): void
    learnPair(a: string, b: string): boolean
    remember(raw: any): number
    phoneFor(jid: string): string | null
    getPhone(jid: string): string | null
    lidFor(value: string): string | null
    jidFor(value: string): string | null
    toJid(value: string): string | null
    identityFor(jid: string): string
    getIdentity(jid: string): string
    usernameFor(jid: string): string | null
    getUsername(jid: string): string | null
    has(jid: string): boolean
    normalize(jid: string): string
    preserveMentionJid(value: any): string | null
    uniqueMentionJids(values: any[]): string[]
    mentionToken(value: any): string | null
    phoneDigits(value: any): string | null
    phoneJid(value: any): string | null
    stats(): { entries: number; size: number; maxEntries: number; ttlMs: number; trust: string; learned: number; conflicts: number; rejected: number; evictions: number }
}

export declare function cubeSolverLidJid(jid: string): string | null
export declare function cubeSolverPhoneJid(jid: string): string | null
export declare function createCubeSolver(options?: CubeSolverOptions): CubeSolver
export declare function cubeSolverNormalize(jid?: string): string
export declare function preserveMentionJid(value: any): string | null
export declare function uniqueMentionJids(values: any[]): string[]
export declare function mentionToken(value: any): string | null
export declare function phoneDigits(value: any): string | null
export declare function phoneJid(value: any): string | null
