// Types of fieldbook-sandbox.mjs, for Fieldbook's own TypeScript (its tests). Windows runs the .mjs file alone.

export declare const NAME: string
export declare const FAILURE_STATUS: number
export declare const DPAPI_ENTROPY: string
export declare const STAGE2: string
export declare const PAYLOAD_VARIABLE: string
export declare const PROFILE_VARIABLES: readonly string[]
export declare const UNSET_VARIABLES: readonly string[]
export declare const PROXY_URL_VARIABLES: readonly string[]
export declare const PROXY_USER: string
export declare class RunnerError extends Error {}
export interface RunnerOptions {
  account: string
  group: string
  passwordFile: string
  node: string
  koffi: string
  network: 'ask' | 'allow' | 'per-site' | 'every-site'
  proxy?: { portsDir: string }
  access?: { dir: string }
}
export interface Stage2Payload {
  koffi: string
  cwd: string
  command: string[]
  environment: Record<string, string>
  sids: string[]
  stdin: string | null
}
export declare function isPlainWindowsPath(path: unknown): boolean
export declare function decodeOptions(text: unknown): RunnerOptions
export declare function parseDshArguments(args: readonly string[]): { writable: string[]; command: string[] }
export declare function folderKey(path: string): string
export declare function projectWriteSid(folder: string): string
export declare function isSid(text: unknown): boolean
export declare function quoteArgument(word: string): string
export declare function commandLine(argv: readonly string[], limit?: number): string
export declare function environmentBlock(environment: Record<string, string | undefined>): Buffer
export declare const ACCESS_WAIT_MS: number
export declare const ACCESS_MISSING_WAIT_MS: number
export declare function readAccess(dir: string, folder: string, read?: (file: string) => string | undefined): 'ready' | 'pending' | 'stale' | 'missing' | { failed: string }
export declare function waitForAccess(
  dir: string,
  writable: readonly string[],
  facts?: { read?: (file: string) => string | undefined; sleep?: (ms: number) => void; now?: () => number; notice?: (line: string) => void; waitMs?: number; missingWaitMs?: number },
): void
export declare function readProxy(portsDir: string, sessionId: string | undefined, read?: (file: string) => string | undefined): { port: number; secret: string } | undefined
export declare function commandEnvironment(
  personal: Record<string, string | undefined>,
  facts: { writable: readonly string[]; network: RunnerOptions['network']; proxy: { port: number; secret: string } | undefined },
): Record<string, string>
export declare function stage2Environment(personal: Record<string, string | undefined>): Record<string, string>
export declare function encodePayload(payload: object): Buffer
export declare function readPayload(bytes: Uint8Array): Stage2Payload
export declare function windowsPowerShell(systemRoot: string): string
export declare function choosePowerShell(command: readonly string[], facts: { systemRoot: string; readable: (file: string) => boolean }): string[]
export declare function profileVariables(facts: { home: string; temp: string; user: string; domain: string }): Record<string, string>
export declare function cacheVariables(temp: string): Record<string, string>
export declare function runner(argv: readonly string[], facts?: { environment?: Record<string, string | undefined>; cwd?: string; script?: string }): number
export declare function stage2(): number
