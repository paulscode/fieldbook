// A host with stand-ins for VS Code and the agent, for the tests of the daily-driver features added to it: context,
// goals, the context meter, subagents, notifications, several folders. What each test sets, and what the host did.
import { fieldbookPaths } from '@fieldbook/shared'
import type { OutcropHealth, OutcropStatus, SwitchAnswer } from '@fieldbook/shared'
import type { ContextChip } from '../../src/shared/model.ts'
import type { Problem } from '../../src/host/context/problems.ts'
import { FieldbookHost } from '../../src/host/host.ts'
import type { HostEnvironment, HostSettings, HostSetup } from '../../src/host/host.ts'
import type { InstallVerdict } from '../../src/host/install/find.ts'
import { ServerMonitor } from '../../src/host/outcrop/monitor.ts'
import { FakeBackend } from '../fake-backend.ts'

export const SETTINGS: HostSettings = {
  defaultMode: 'edit',
  allowFullAccess: false,
  thinking: false,
  attachOpenFile: true,
  attachSelection: true,
  saveBeforeTurn: true,
  sendWithEnter: true,
  showThinking: 'folded',
  home: '',
  goals: false,
  subagents: 'auto',
  workflows: false,
  notify: 'whenHidden',
  sessionBudgetTokens: 60_000,
}

const OK: InstallVerdict = { kind: 'ok', record: { version: 1, node: { path: '/n', version: '24.22.3' }, dsh: { root: '/d', version: '0.2.2-rc.5' }, core: { pin: '/p', guard: '/g' }, sandbox: null }, supervisor: { command: '/home/you/.local/bin/fieldbook', args: ['agent', 'serve'] } }

export interface Harness {
  readonly host: FieldbookHost
  readonly backend: FakeBackend
  /** What VS Code was asked: dialogs (answered with `answer`), notifications, the badge, folders used. */
  readonly dialogs: { message: string; detail: string; action: string }[]
  readonly notifications: string[]
  readonly badges: { count: number; tooltip: string }[]
  readonly warnings: string[]
  readonly drafts: string[]
  readonly contexts: Map<string, boolean>
  /** VS Code's own commands the host ran (show the panel, open a folder). */
  readonly commands: string[]
  /** What the next dialog answers. */
  answer: boolean
  /** Where set, how each dialog answers instead, by its message: one can be left open until the test answers it. */
  answerWith: ((message: string) => Promise<boolean>) | undefined
  /** Whether the next notification's "Show" is chosen. */
  show: boolean
  settings: Partial<HostSettings>
  folder: ReturnType<HostEnvironment['folder']>
  offered: ContextChip[]
  problems: Problem[]
  changes: Awaited<ReturnType<HostEnvironment['changes']>>
  picture: { name: string; bytes: Uint8Array } | undefined
  selection: { text: string; language: string | undefined } | undefined
  readonly memory: Map<string, string | undefined>
  /** The server's status, as the monitor would have it; `null` for a server without the status endpoint. */
  status: OutcropStatus | null
}

/** A host over a FakeBackend, for a folder (a real one when the test reads files). */
export function harness(
  options: { folder?: string; settings?: Partial<HostSettings>; backend?: FakeBackend; status?: OutcropStatus | null; monitor?: boolean; setup?: Partial<HostSetup>; links?: string[]; terminals?: string[]; switchAnswer?: (preset: string) => Promise<SwitchAnswer>; health?: OutcropHealth; getStatus?: () => Promise<OutcropStatus>; platform?: NodeJS.Platform } = {},
): Harness {
  const backend = options.backend ?? new FakeBackend()
  const memory = new Map<string, string | undefined>()
  const state = {
    dialogs: [] as Harness['dialogs'],
    notifications: [] as string[],
    badges: [] as Harness['badges'],
    warnings: [] as string[],
    drafts: [] as string[],
    contexts: new Map<string, boolean>(),
    commands: [] as string[],
    answer: false,
    answerWith: undefined as Harness['answerWith'],
    show: false,
    settings: options.settings ?? {},
    folder: { kind: 'ok', path: options.folder ?? '/home/you/project' } as ReturnType<HostEnvironment['folder']>,
    offered: [] as ContextChip[],
    problems: [] as Problem[],
    changes: undefined as Harness['changes'],
    picture: undefined as Harness['picture'],
    selection: { text: 'const a = 1', language: 'typescript' } as Harness['selection'],
    memory,
    status: options.status === undefined ? null : options.status,
  }
  const env: HostEnvironment = {
    folder: () => state.folder,
    chooseFolder: async () => false,
    useFolder: async (path) => {
      if (state.folder.kind === 'ok' && state.folder.roots?.includes(path) === true) state.folder = { ...state.folder, path }
    },
    settings: () => ({ ...SETTINGS, ...state.settings }),
    proxy: () => undefined,
    pickFile: async () => undefined,
    pickPicture: async () => state.picture,
    problems: () => state.problems,
    changes: async () => state.changes,
    offeredChips: () => state.offered,
    selection: async () => state.selection,
    activeSelection: () => undefined,
    storagePath: () => undefined,
    choose: async () => undefined,
    remember: async (key, value) => void memory.set(key, value),
    recall: (key) => memory.get(key),
    openFile: async () => undefined,
    openLink: async (href) => void options.links?.push(href),
    openDocument: async () => undefined,
    openFolderWindow: async () => undefined,
    confirm: async (message, detail, action) => {
      state.dialogs.push({ message, detail, action })
      if (state.answerWith !== undefined) return state.answerWith(message)
      return state.answer
    },
    notify: async (text) => {
      state.notifications.push(text)
      return state.show
    },
    badge: (count, tooltip) => void state.badges.push({ count, tooltip }),
    terminal: (_name, text) => void options.terminals?.push(text),
    command: async (id) => void state.commands.push(id),
    showLog: () => undefined,
    saveAll: async () => undefined,
    showChanges: async () => undefined,
    showDiff: async () => undefined,
    pickMany: async () => [],
    statusBar: () => undefined,
    setContext: (key, value) => void state.contexts.set(key, value),
    log: { info: () => undefined, warn: (line) => void state.warnings.push(line), error: (line) => void state.warnings.push(line) },
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  }
  const host = new FieldbookHost({
    environment: env,
    paths: () => ({ paths: fieldbookPaths({ HOME: '/home/you' }), env: { HOME: '/home/you' } }),
    findInstall: async () => OK,
    backend: () => backend,
    monitor:
      options.monitor === false
        ? undefined
        : async () => {
            const never = async (): Promise<never> => new Promise(() => undefined)
            const switchAnswer = options.switchAnswer
            const monitor = new ServerMonitor({
              serverUrl: 'http://ai-server.local:8000',
              token: async () => 'TESTTEST',
              getHealth: never,
              getStatus: options.getStatus ?? never,
              ...(switchAnswer === undefined ? {} : { requestSwitch: async (_url: string, _token: string, preset: string) => switchAnswer(preset) }),
            })
            Object.defineProperty(monitor, 'facts', { get: () => ({ host: 'ai-server.local', health: options.health, unreachable: false, notOutcrop: false, nextCheckAt: undefined, status: state.status }) })
            return monitor
          },
    ...options.setup,
  })
  host.onDraft((text) => void state.drafts.push(text))
  return Object.assign(state, { host, backend }) as Harness
}

/** Wait for a condition the host reaches by itself (a fake turn ends a few ms after its message). */
export async function until(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
