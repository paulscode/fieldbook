// Types of fieldbook-guard.mjs, for Fieldbook's own TypeScript (its tests). dsh loads the .mjs file alone.

export declare const name: string
export declare const inject: readonly string[]
export declare const PROTECTED_AT_TOP: readonly string[]
export declare const REFUSAL: string
export declare function isProtectedPath(path: string, folder: string | undefined): boolean
export declare function isProtectedChange(change: { given: string; real: string; folder: string | undefined }): boolean
export declare function apply(ctx: unknown, config?: { serverCa?: { file: string; sha256: string }; askFolder?: (folder: string, signal?: AbortSignal) => Promise<Record<string, unknown>> }): void
export declare const SESSION_FOLDER_REQUEST: string
export declare const FOLDER_REFUSAL: string
export declare const FOLDER_UNCHECKED: string
export declare function askSupervisor(socketPath: string, request: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<Record<string, unknown>>
export declare const CD_REFUSAL: string
export declare function cdRefusal(folder: string | undefined, ask: (folder: string) => Promise<Record<string, unknown>>): Promise<string | undefined>
export declare function folderRefusal(folder: string | undefined, ask: (folder: string) => Promise<Record<string, unknown>>): Promise<string | undefined>
export declare const SERVER_TRUST_SERVICE: string
export declare function readServerCa(named: { file: unknown; sha256: unknown } | undefined, facts?: { uid?: number; now?: Date; platform?: string }): string
export declare function checkWindowsAccess(path: string): { kind: 'ok' } | { kind: 'refused'; what: string } | { kind: 'not-checked'; what: string }
export declare function trustCa(pem: string): void
export declare function isMcpTool(tool: string): boolean
export declare function mcpReason(tool: string, args: unknown): string
export declare const GOAL_ROUND_LIMIT: number
export declare const GOAL_LIMIT_REFUSAL: string
export declare const GOAL_FULL_ACCESS_REFUSAL: string
export declare function goalRefusal(tool: string, args: unknown, unattended: boolean): string | undefined
