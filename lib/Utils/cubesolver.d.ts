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
    stats(): { entries: number; maxEntries: number; ttlMs: number; trust: string; learned: number; conflicts: number; rejected: number; evictions: number }
}

export declare function cubeSolverLidJid(jid: string): string | null
export declare function cubeSolverPhoneJid(jid: string): string | null
export declare function createCubeSolver(options?: CubeSolverOptions): CubeSolver
