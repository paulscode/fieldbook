// What the panel says of the agent's commands on Windows that run under an earlier generation of their folder's
// permissions (project-access.ts: a folder gets a new generation while a command of the one before still runs, whose
// entries stay on the folder, held, until it ends). Such a command can still write what the person moved out of the
// folder after it started; every command started since cannot. Said quietly while any runs (a note in the panel, with
// Stop, and a line in doctor), and gone once they have ended. With the setting `windows.stopOlderCommandsOnNewSession`
// (config.json, which the VS Code setting fieldbook.windows.stopOlderCommandsOnNewSession writes), a new session in the
// folder stops them, and the panel says what it stopped.
//
// The setting is kept in a small file of its own in the state folder (WINDOWS_SETTINGS_NAME), written by the extension
// and read by the supervisor as each session starts: not in config.json, which an agent from before it would refuse
// whole (an unknown key) when the extension is updated before `fieldbook setup` is run again.
//
// The supervisor keeps both (WindowsCommandNotes); a window follows them with a long poll on the control socket, as it
// follows the planted-`.git` notices (nested-git-client.ts):
//
//   windows-commands         {after?, instance?, waitMs}  -> {version, instance, older, stopped}
//   windows-commands-stop    {folder}                     -> {stopped, failed}
//   windows-commands-dismiss {noticeId}                   -> {outcome: dismissed | gone}
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { writeFileAtomic } from '../atomic.ts'
import { askControl, ControlRefusal } from '../agent/control.ts'
import type { ControlAnswer, ControlHandler } from '../agent/control.ts'
import { locateAgent } from '../agent/where.ts'
import type { FieldbookPaths } from '../paths.ts'

/** The file, in the state folder, of Windows' settings that the extension writes and the supervisor reads. */
export const WINDOWS_SETTINGS_NAME = 'windows-settings.json'

/** Whether a new session in a folder stops its commands from before its permissions were last renewed (off: false). */
export async function readStopOlderSetting(stateDir: string): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(join(stateDir, WINDOWS_SETTINGS_NAME), 'utf8')) as Record<string, unknown>
    return value['v'] === 1 && value['stopOlderCommandsOnNewSession'] === true
  } catch {
    return false
  }
}

/**
 * Write the setting (the VS Code setting fieldbook.windows.stopOlderCommandsOnNewSession, which wins): its own key
 * alone changes, others in the file are kept; with none left, the file goes.
 */
export async function writeStopOlderSetting(stateDir: string, on: boolean): Promise<void> {
  await writeWindowsSetting(stateDir, 'stopOlderCommandsOnNewSession', on ? true : undefined)
}

/**
 * What the agent does in a folder it cannot watch for what is moved out of it (a ReFS Dev Drive, FAT, a network
 * share: project-access.ts): `renewBeforeCommands` (the default: every turn after an idle spell renews it first, and
 * waits for it) or `renewAfterTurns` (renewed in the background once each turn ends; what is moved out after that,
 * between turns, stays writable by the next turn's commands until the next renewal).
 */
export type UnwatchedFolders = 'renewBeforeCommands' | 'renewAfterTurns'

/** The setting for folders that cannot be watched, as the VS Code setting fieldbook.windows.unwatchedFolders wrote it. */
export async function readUnwatchedSetting(stateDir: string): Promise<UnwatchedFolders> {
  try {
    const value = JSON.parse(await readFile(join(stateDir, WINDOWS_SETTINGS_NAME), 'utf8')) as Record<string, unknown>
    return value['v'] === 1 && value['unwatchedFolders'] === 'renewAfterTurns' ? 'renewAfterTurns' : 'renewBeforeCommands'
  } catch {
    return 'renewBeforeCommands'
  }
}

/** Write the setting for folders that cannot be watched (the default is left out of the file). */
export async function writeUnwatchedSetting(stateDir: string, mode: UnwatchedFolders): Promise<void> {
  await writeWindowsSetting(stateDir, 'unwatchedFolders', mode === 'renewAfterTurns' ? mode : undefined)
}

/** One key of windows-settings.json written (`undefined`: taken out), the others kept; with none left, the file goes. */
async function writeWindowsSetting(stateDir: string, key: string, wanted: unknown): Promise<void> {
  const file = join(stateDir, WINDOWS_SETTINGS_NAME)
  let value: Record<string, unknown> = {}
  try {
    const read = JSON.parse(await readFile(file, 'utf8')) as unknown
    if (typeof read === 'object' && read !== null && !Array.isArray(read)) value = read as Record<string, unknown>
  } catch {
    // None yet, or not to be read: written anew.
  }
  const { v: _v, [key]: _was, ...others } = value
  const next = wanted === undefined ? others : { ...others, [key]: wanted }
  if (Object.keys(next).length === 0) {
    await rm(file, { force: true })
    return
  }
  await writeFileAtomic(file, `${JSON.stringify({ v: 1, ...next }, null, 1)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** How long each long poll waits for a change. */
export const WINDOWS_COMMANDS_WAIT_MS = 25_000

/** The longest a long poll may ask to wait. */
const MAX_WAIT_MS = 60_000

/** The most "stopped" notices kept. */
const MAX_STOPPED = 20

/** One command of an earlier generation, as the panel shows it. */
export interface OlderCommand {
  /** Its run file's name: one command, for as long as it runs. */
  readonly id: string
  /** The command, cut short, where the runner said. */
  readonly command?: string | undefined
  /** The dsh session that ran it, where dsh said. */
  readonly session?: string | undefined
  /** When it started (ms), where the runner said. */
  readonly since?: number | undefined
  /** The runner's process ID, where the runner said (doctor names it: Task Manager ends it). */
  readonly pid?: number | undefined
}

/** A folder where commands of an earlier generation still run. */
export interface OlderCommandsNote {
  readonly folder: string
  readonly commands: readonly OlderCommand[]
  /** How many earlier generations the folder holds for them (their entries on the folder). */
  readonly generations?: number | undefined
}

/** What the setting stopped when a new session began in a folder. */
export interface StoppedCommandsNotice {
  readonly id: string
  readonly folder: string
  readonly commands: readonly OlderCommand[]
  /** When (ISO time). */
  readonly at: string
}

/** What a stop came to: how many were stopped, and what could not be (in words). */
export interface StopOutcome {
  readonly stopped: readonly OlderCommand[]
  readonly failed: readonly string[]
}

/** The supervisor's notes of commands of earlier generations, and of those the setting stopped. */
export class WindowsCommandNotes {
  readonly #instance = randomUUID()
  #version = 0
  #older: readonly OlderCommandsNote[] = []
  #stopped: readonly StoppedCommandsNotice[] = []
  readonly #listeners = new Set<() => void>()
  #closed = false

  get older(): readonly OlderCommandsNote[] {
    return this.#older
  }

  get stopped(): readonly StoppedCommandsNotice[] {
    return this.#stopped
  }

  /** A folder's commands of earlier generations now (none: the note goes). */
  setOlder(folder: string, commands: readonly OlderCommand[], generations?: number): void {
    const key = folderKey(folder)
    const others = this.#older.filter((note) => folderKey(note.folder) !== key)
    const next = commands.length === 0 ? others : [...others, { folder, commands: [...commands], ...(generations === undefined || generations === 0 ? {} : { generations }) }]
    if (JSON.stringify(next) === JSON.stringify(this.#older)) return
    this.#older = next
    this.#changed()
  }

  /** The setting stopped these: said once, until dismissed (the oldest go past MAX_STOPPED). */
  addStopped(folder: string, commands: readonly OlderCommand[], at: Date = new Date()): StoppedCommandsNotice {
    const notice: StoppedCommandsNotice = { id: randomUUID(), folder, commands: [...commands], at: at.toISOString() }
    this.#stopped = [...this.#stopped, notice].slice(-MAX_STOPPED)
    this.#changed()
    return notice
  }

  /** The person has read a notice: it goes, in every window. @returns whether it was there. */
  dismiss(id: string): boolean {
    const before = this.#stopped.length
    this.#stopped = this.#stopped.filter((notice) => notice.id !== id)
    if (this.#stopped.length === before) return false
    this.#changed()
    return true
  }

  /** The notes, once they differ from version `after` of this supervisor (`instance`), or after `waitMs`. */
  async wait(after: number | undefined, waitMs: number, { instance, signal }: { readonly instance?: string; readonly signal?: AbortSignal } = {}): Promise<{ readonly instance: string; readonly version: number; readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] }> {
    const same = after === this.#version && (instance === undefined || instance === this.#instance)
    if (same && waitMs > 0 && signal?.aborted !== true && !this.#closed) {
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          this.#listeners.delete(finish)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        const timer = setTimeout(finish, waitMs)
        this.#listeners.add(finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
    }
    return { instance: this.#instance, version: this.#version, older: this.#older, stopped: this.#stopped }
  }

  /** The supervisor stops: every long poll answers now. */
  close(): void {
    this.#closed = true
    for (const listener of [...this.#listeners]) listener()
  }

  /**
   * The control socket's requests. `stop` ends a folder's commands of earlier generations (WindowsProjectAccess's
   * stopOlder); `undefined` where there is no Windows sandbox, or its record is not read yet.
   */
  handlers(stop: () => ((folder: string, ids?: readonly string[]) => Promise<StopOutcome>) | undefined): Record<string, ControlHandler> {
    return {
      'windows-commands': async (request): Promise<ControlAnswer> => {
        const after = request['after']
        const wait = request['waitMs']
        const instance = request['instance']
        const waitMs = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(MAX_WAIT_MS, wait)) : 0
        const found = await this.wait(typeof after === 'number' ? after : undefined, waitMs, typeof instance === 'string' ? { instance } : {})
        return { ...found }
      },
      'windows-commands-stop': async (request): Promise<ControlAnswer> => {
        const folder = request['folder']
        // Any full path the supervisor names a project by: on a drive, a share (\\server\share), or \\?\.
        if (typeof folder !== 'string' || folder.length === 0 || folder.length > 32_767 || !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(folder) || folder.includes('\0')) {
          throw new ControlRefusal('bad-request', 'The folder is named by its full path.')
        }
        const ids = request['ids']
        if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 300))) {
          throw new ControlRefusal('bad-request', 'The commands to stop are named by the ids the note gave.')
        }
        const stopping = stop()
        if (stopping === undefined) return { stopped: [], failed: [] }
        const outcome = await stopping(folder, ids as string[] | undefined)
        return { stopped: outcome.stopped, failed: outcome.failed.slice(0, 20) }
      },
      'windows-commands-dismiss': (request): ControlAnswer => {
        const id = request['noticeId']
        if (typeof id !== 'string' || id === '' || id.length > 100) throw new ControlRefusal('bad-request', 'A notice is named by its noticeId.')
        return { outcome: this.dismiss(id) ? 'dismissed' : 'gone' }
      },
    }
  }

  #changed(): void {
    this.#version += 1
    for (const listener of [...this.#listeners]) listener()
  }
}

/** A folder as Windows compares names: no case, either slash, no final backslash. */
function folderKey(folder: string): string {
  return win32.normalize(folder).replace(/\\+$/, '').toLowerCase()
}

/** A command as the supervisor sent it; `undefined` when it is not one. */
export function parseOlderCommand(value: unknown): OlderCommand | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  if (typeof v['id'] !== 'string' || v['id'] === '') return undefined
  const text = (key: string): string | undefined => (typeof v[key] === 'string' && v[key] !== '' ? v[key] : undefined)
  const number = (key: string): number | undefined => (typeof v[key] === 'number' && Number.isSafeInteger(v[key]) && v[key] > 0 ? v[key] : undefined)
  const command = text('command')
  const session = text('session')
  const since = number('since')
  const pid = number('pid')
  return { id: v['id'], ...(command === undefined ? {} : { command }), ...(session === undefined ? {} : { session }), ...(since === undefined ? {} : { since }), ...(pid === undefined ? {} : { pid }) }
}

function parseCommands(value: unknown): OlderCommand[] {
  return Array.isArray(value) ? value.flatMap((each) => parseOlderCommand(each) ?? []) : []
}

/** What a window follows: the notes, at a version of one supervisor. */
export interface WindowsCommandsState {
  readonly version: number
  readonly instance: string
  readonly older: readonly OlderCommandsNote[]
  readonly stopped: readonly StoppedCommandsNotice[]
}

/**
 * The notes, once they differ from version `after`, or after `waitMs`. A supervisor from before them has none, at
 * version -1.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function windowsCommandNotes(paths: FieldbookPaths, after: { readonly version: number; readonly instance: string } | undefined, waitMs = WINDOWS_COMMANDS_WAIT_MS, signal?: AbortSignal): Promise<WindowsCommandsState> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'windows-commands', ...(after === undefined ? {} : { after: after.version, instance: after.instance }), waitMs }, { timeoutMs: waitMs + 10_000, signal })
  if (answer['ok'] !== true) return { version: -1, instance: '', older: [], stopped: [] }
  const version = typeof answer['version'] === 'number' ? answer['version'] : 0
  const instance = typeof answer['instance'] === 'string' ? answer['instance'] : ''
  const older = Array.isArray(answer['older'])
    ? answer['older'].flatMap((note: unknown) => {
        const v = (typeof note === 'object' && note !== null ? note : {}) as Record<string, unknown>
        const commands = parseCommands(v['commands'])
        const generations = typeof v['generations'] === 'number' && Number.isSafeInteger(v['generations']) && v['generations'] > 0 ? v['generations'] : undefined
        return typeof v['folder'] === 'string' && v['folder'] !== '' && commands.length > 0 ? [{ folder: v['folder'], commands, ...(generations === undefined ? {} : { generations }) }] : []
      })
    : []
  const stopped = Array.isArray(answer['stopped'])
    ? answer['stopped'].flatMap((notice: unknown) => {
        const v = (typeof notice === 'object' && notice !== null ? notice : {}) as Record<string, unknown>
        const commands = parseCommands(v['commands'])
        return typeof v['id'] === 'string' && v['id'] !== '' && typeof v['folder'] === 'string' && v['folder'] !== '' && typeof v['at'] === 'string' && commands.length > 0 ? [{ id: v['id'], folder: v['folder'], at: v['at'], commands }] : []
      })
    : []
  return { version, instance, older, stopped }
}

/**
 * Stop a folder's commands of earlier generations (the panel's Stop): those `ids` name (the note's), or all.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function stopOlderWindowsCommands(paths: FieldbookPaths, folder: string, ids?: readonly string[]): Promise<StopOutcome> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'windows-commands-stop', folder, ...(ids === undefined ? {} : { ids }) }, { timeoutMs: 60_000 })
  if (answer['ok'] !== true) {
    const refusal = answer['error'] as { message?: unknown } | undefined
    throw new Error(typeof refusal?.message === 'string' ? refusal.message : 'The agent refused.')
  }
  const failed = Array.isArray(answer['failed']) ? answer['failed'].filter((each): each is string => typeof each === 'string') : []
  return { stopped: parseCommands(answer['stopped']), failed }
}

/**
 * The person has read a "stopped" notice: it goes, in every window.
 * @throws AgentUnreachableError when the supervisor cannot be asked.
 */
export async function dismissWindowsCommandsNotice(paths: FieldbookPaths, id: string): Promise<'dismissed' | 'gone'> {
  const files = await locateAgent(paths)
  const answer = await askControl(files.socket, { type: 'windows-commands-dismiss', noticeId: id }, { timeoutMs: 10_000 })
  return answer['ok'] === true && answer['outcome'] === 'dismissed' ? 'dismissed' : 'gone'
}

export interface WindowsCommandsWatchOptions {
  /** The notes, each time they change (and once at the start, when there are some). */
  readonly onChange: (state: Pick<WindowsCommandsState, 'older' | 'stopped'>) => void
  /** How long to wait before asking again after the supervisor could not be asked. */
  readonly retryMs?: number
  readonly ask?: typeof windowsCommandNotes
}

/**
 * Follow the notes until stopped: a long poll after another. When the supervisor cannot be asked, it is asked again
 * after `retryMs`, and the notes go meanwhile (no supervisor, no command of its runs for it to say of).
 * @returns a function that stops following.
 */
export function watchWindowsCommandNotes(paths: FieldbookPaths, options: WindowsCommandsWatchOptions): () => void {
  const stop = new AbortController()
  const ask = options.ask ?? windowsCommandNotes
  const retryMs = options.retryMs ?? 15_000
  void (async () => {
    let version: { version: number; instance: string } | undefined
    let last = JSON.stringify({ older: [], stopped: [] })
    const tell = (state: Pick<WindowsCommandsState, 'older' | 'stopped'>): void => {
      const key = JSON.stringify({ older: state.older, stopped: state.stopped })
      if (key === last) return
      last = key
      options.onChange({ older: state.older, stopped: state.stopped })
    }
    while (!stop.signal.aborted) {
      let waitAfter = 0
      try {
        const found = await ask(paths, version, WINDOWS_COMMANDS_WAIT_MS, stop.signal)
        if (stop.signal.aborted) return
        tell(found)
        version = { version: found.version, instance: found.instance }
        if (found.version < 0) waitAfter = retryMs
      } catch {
        if (stop.signal.aborted) return
        version = undefined
        tell({ older: [], stopped: [] })
        waitAfter = retryMs
      }
      if (waitAfter > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitAfter)
          stop.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true },
          )
        })
      }
    }
  })()
  return () => stop.abort()
}
