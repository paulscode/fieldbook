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
export declare const SECOND_STAGE_START_MS: number
export declare const STATUS_DLL_INIT_FAILED: number
export declare const RUNNER_NOTES_NAME: string
export declare const RUNNER_NOTES_LIMIT: number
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
  policies: SandboxPolicies
  stdin: string | null
  started: string
}
export declare function isPlainWindowsPath(path: unknown): boolean
export declare function decodeOptions(text: unknown): RunnerOptions
export declare function parseDshArguments(args: readonly string[]): { writable: string[]; command: string[] }
export declare function folderKey(path: string): string
export declare function isGeneration(text: unknown): boolean
export declare function projectWriteSid(folder: string, generation?: string): string
export declare function isSid(text: unknown): boolean
export declare function quoteArgument(word: string): string
export declare function commandLine(argv: readonly string[], limit?: number): string
export declare function environmentBlock(environment: Record<string, string | undefined>): Buffer
export declare const ACCESS_WAIT_MS: number
export declare const ACCESS_MISSING_WAIT_MS: number
export declare function readAccess(dir: string, folder: string, read?: (file: string) => string | undefined): { ready: string } | 'pending' | 'stale' | 'missing' | { failed: string }
export declare function waitForAccess(
  dir: string,
  writable: readonly string[],
  facts?: { read?: (file: string) => string | undefined; sleep?: (ms: number) => void; now?: () => number; notice?: (line: string) => void; waitMs?: number; missingWaitMs?: number },
): string[]
export declare function runFilePrefix(folder: string): string
export declare function runFileCommand(command: readonly string[]): string
export declare function runFileText(facts: { pid: number; created?: string | undefined; session?: string | undefined; command: readonly string[]; at: number }): string
export declare function holdFolders<H>(
  dir: string,
  writable: readonly string[],
  facts: { wait?: (folders: readonly string[]) => (string | undefined)[]; read?: (file: string) => string | undefined; open: (path: string) => H; close: (handle: H) => void; random?: () => string; attempts?: number },
): { generations: (string | undefined)[]; held: H[] }
export declare function readProxy(portsDir: string, sessionId: string | undefined, read?: (file: string) => string | undefined): { port: number; secret: string } | undefined
export declare function commandEnvironment(
  personal: Record<string, string | undefined>,
  facts: { writable: readonly string[]; network: RunnerOptions['network']; proxy: { port: number; secret: string } | undefined },
): Record<string, string>
export declare function stage2Environment(personal: Record<string, string | undefined>): Record<string, string>
export declare function encodePayload(payload: object): Buffer
export declare function handlesLine(stdin: string | null, started: string): Buffer
export declare function pipeQuota(instructions: Uint8Array): number
export declare function readPayload(bytes: Uint8Array): Stage2Payload
export declare function watchSecondStage(facts: {
  waitExit: (ms: number) => boolean
  exitCode: () => number
  commandStarted: () => boolean
  stop: () => void
  now?: () => number
  limitMs?: number
  sliceMs?: number
}): { code: number; started: boolean }
export declare function outcomeNote(outcome: { code: number; started: boolean }): string | undefined
export declare function noteFailure(
  dir: string,
  message: string,
  facts?: { write?: (file: string, text: string, options: { flag: string }) => void; made?: (folder: string, options: { recursive: boolean }) => void; list?: (folder: string) => string[]; now?: () => number },
): void
export declare function windowsPowerShell(systemRoot: string): string
export interface FolderLook { lstat(path: string): { isSymbolicLink(): boolean }; stat(path: string): unknown }
export declare function unreachableFolder(cwd: string, look: FolderLook): { folder: string; why: string } | undefined
export declare function checkCommandFolder(native: { ImpersonateLoggedOnUser(token: unknown): number; RevertToSelf(): number; GetLastError(): number }, token: unknown, cwd: string, look?: FolderLook): void
export declare function choosePowerShell(command: readonly string[], facts: { systemRoot: string; readable: (file: string) => boolean }): string[]
export type ExecutionPolicy = 'Unrestricted' | 'RemoteSigned' | 'AllSigned' | 'Restricted' | 'Bypass' | 'Default' | 'Undefined'
export type SandboxPolicy = 'Bypass' | 'AllSigned' | 'Restricted'
export interface SandboxPolicies { windowsPowerShell: SandboxPolicy; pwsh: SandboxPolicy }
export declare const POLICY_VARIABLE: 'PSExecutionPolicyPreference'
export declare const UNREADABLE: 'unreadable'
export declare const SANDBOX_POLICIES: readonly SandboxPolicy[]
export declare function policyName(value: unknown): ExecutionPolicy | undefined
export declare function groupPolicyScope(values: { enableScripts: unknown; executionPolicy: unknown }): ExecutionPolicy | 'unreadable' | undefined
export declare function effectivePolicy(scopes: { machinePolicy?: unknown; userPolicy?: unknown; currentUser?: unknown; localMachine?: unknown }, fallback: ExecutionPolicy): ExecutionPolicy
export declare function sandboxPolicy(policy: ExecutionPolicy | string): SandboxPolicy
export declare function windowsPowerShellDefault(productType: unknown): 'Restricted' | 'RemoteSigned'
export declare function configPolicy(text: string | undefined): ExecutionPolicy | 'unreadable' | undefined
export declare function shellOf(program: string): 'pwsh' | 'windowsPowerShell'
export declare function personPolicies(facts: {
  registry: (hive: 'HKLM' | 'HKCU', key: string, value: string) => string | number | undefined
  file: (path: string) => string | undefined
  documents: string | undefined
  pshome: string | undefined
}): SandboxPolicies
export declare function pshomeOf(command: readonly string[], isFile: (path: string) => boolean): string | undefined
export declare function profileVariables(facts: { home: string; temp: string; user: string; domain: string }): Record<string, string>
export declare function cacheVariables(temp: string): Record<string, string>
export declare function runner(argv: readonly string[], facts?: { environment?: Record<string, string | undefined>; cwd?: string; script?: string }): number
export declare function stage2(): number
