// Types of fieldbook-guard.mjs, for Fieldbook's own TypeScript (its tests). dsh loads the .mjs file alone.

export declare const name: string
export declare const inject: readonly string[]
export declare const PROTECTED_AT_TOP: readonly string[]
export declare const REFUSAL: string
export declare function isProtectedPath(path: string, folder: string | undefined): boolean
export declare function isProtectedChange(change: { given: string; real: string; folder: string | undefined }): boolean
export declare function apply(ctx: unknown): void
export declare function isMcpTool(tool: string): boolean
export declare function mcpReason(tool: string, args: unknown): string
export declare const GOAL_ROUND_LIMIT: number
export declare const GOAL_LIMIT_REFUSAL: string
export declare const GOAL_FULL_ACCESS_REFUSAL: string
export declare function goalRefusal(tool: string, args: unknown, unattended: boolean): string | undefined
