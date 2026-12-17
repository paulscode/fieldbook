// The extension host's side of Fieldbook, without VS Code: it finds the install, connects to the shared agent, asks
// the server how it is, follows the session the panel shows, and turns all of it into the panel's state. The panel's
// intents come back here. What only VS Code can do (open a file, a terminal, read the editor's selection) goes through
// the HostEnvironment, so that the whole of this can run in a test with a stand-in for VS Code and for the agent.
import { access, lstat, readlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { AGENT_PRESET_CHOICES, AgentError, CHAT_PRESET_ID, CheckpointRequestError, clearStoppedOnPurpose, DEFAULT_CHECKPOINT_SETTINGS, getHealth, isSafeRelative, loadConfig, MAX_UNDO_PATHS, noFollowMethod, noFollowMethodFor, presetIdFor, readToken, saveConfig, serverTrustOf, stopAgent, ForgetError, forgetWindowsFolder, accessRecordFile, readAccessRecord, readStopOlderSetting, readUnwatchedSetting, writeStopOlderSetting, writeUnwatchedSetting } from '@fieldbook/shared'
import { commandLine, notInstalledComment, sayFirst, terminalShell } from './terminal-text.ts'
import type { TerminalShell } from './terminal-text.ts'
import type { AgentPresetId, CheckpointAvailability, CommandsNetwork, FieldbookPaths, ForgetOutcome, NestedGitNotice, NoFollowMethod, OlderCommandsNote, StoppedCommandsNotice, NetworkQuestion, OtherInteraction, PresetId, PromptPart, QuestionAnswer, SessionEvent, SessionNotice, SessionSummary, SubagentSetting, TurnCheckpoint, UnwatchedFolders } from '@fieldbook/shared'
import type { ApprovalAnswer, Intent, QuestionChoice } from '../shared/bridge.ts'
import { chipKey, hasWebTools, isChat, MODES } from '../shared/model.ts'
import { noIcons, showControls } from '../shared/text.ts'
import type {
  ActionId,
  AgentView,
  ChipCost,
  ApprovalItem,
  CheckpointsView,
  Composer,
  ContextChip,
  Conversation,
  Mode,
  PanelNotice,
  PanelState,
  PrivacyView,
  PlanDecision,
  ServerView,
  SessionStatus,
  SessionsView,
  StatusLine,
  UserItem,
  WebSearchView,
} from '../shared/model.ts'
import { FolderRefusedError } from './backend/AgentBackend.ts'
import { GoalKeeper } from './goals.ts'
import { budgetNotice, compactDialog, HANDOFF_REQUEST, HANDOFF_WAITING, handoffPrompt } from './meter.ts'
import { decide, rateLine, rateNotice, sessionSize, SubagentGovernor, subagentsLine, takingTurns, workflowsLine } from './conversations.ts'
import { badgeTooltip, Notifier } from './notify.ts'
import type { SessionStand } from './notify.ts'
import { Attachments, CostBook, fileCost, pictureCost, textCost } from './context/attach.ts'
import { changesText } from './context/changes.ts'
import { INLINE_TOKENS, tokensOf } from './context/estimate.ts'
import { fenceLanguage, readForMessage } from './context/files.ts'
import { MAX_IMAGES, takePicture } from './context/images.ts'
import type { Problem } from './context/problems.ts'
import { inFolder, problemsText, problemText } from './context/problems.ts'
import { isSecretName, mayOfferByItself } from './context/secrets.ts'
import type { AgentBackend, ApprovalRequest, Disposable, QuestionRequest } from './backend/AgentBackend.ts'
import type { ConnectionState } from './backend/connection.ts'
import { approvalConfirmation, fullAccessConfirmation, plainCommand } from './approvals/confirm.ts'
import type { RealLocation } from './approvals/confirm.ts'
import type { InstallVerdict } from './install/find.ts'
import { agentEnvironment } from './install/find.ts'
import { directHealth, FirstRun, readSaved, setupEnvironment, whatExists } from './install/firstrun.ts'
import type { Existing, SpawnSetup } from './install/firstrun.ts'
import { addressReach, offersForget, privacyView, readPrivacyFiles, runPrivacyCheck, windowsGrantOf } from './privacy.ts'
import type { AddressReach, PrivacyCheck, PrivacyFacts, WindowsGrant } from './privacy.ts'
import type { OutcropHealth, OutcropPreset, OutcropStatus } from '@fieldbook/shared'
import { ServerMonitor } from './outcrop/monitor.ts'
import { contextGapNotice, modelChangedNotice, modelChoice, refusalWords, switchDialog, switchEnded, switchNotice } from './outcrop/models.ts'
import type { AskedSwitch } from './outcrop/models.ts'
import { directFetch } from './outcrop/direct.ts'
import { ServerLinkStore, serverPageGuess } from './outcrop/links.ts'
import { isInside, realPathOf, underFolder } from './paths.ts'
import { isProtectedPath } from './approvals/protected.ts'
import { folderHolds, shortSession, siteConfirmation, siteNotices, siteViews } from './approvals/sites.ts'
import { SessionSites } from './approvals/session-sites.ts'
import { BY_FOLDER_KEY, BY_RULE_KEY, byRuleKey, covers, MAX_RULES, parseRules, RULES_KEY, ruleCandidate, ruleConfirmation, ruleLabel, ruleTarget, serializeRules } from './approvals/rules.ts'
import { BUSY_TEXT, NO_SCOPE_TEXT, parseWebFolders, RESTART_TEXT, WEB_FOLDERS_KEY, WEB_NO_ASK_KEY, webSearchDialog } from './web-search.ts'
import type { CommandsReach } from './web-search.ts'
import { isMcpTool } from './approvals/web.ts'
import { statusBarText, statusLine } from './outcrop/phases.ts'
import * as words from './panel/blockers.ts'
import { SessionController } from './sessions/controller.ts'
import { conversationMarkdown, planDocument } from './sessions/export.ts'
import { isFullAccess, isUnread, sessionRows, withDescendants } from './sessions/list.ts'
import { approvalSource, editedQueued, emptyProjection, interactionFor, project, turnEndSeq } from './sessions/projector.ts'
import { SeenSessions } from './sessions/seen.ts'
import { promptParts } from './sessions/prompt.ts'
import { SANDBOX_UNAVAILABLE } from './sessions/tools.ts'
import { changedText, checkpointsView, offText, shownPath, undecidedEntries, undecidedReason, undoDialog, undoNote } from './checkpoints/view.ts'
import type { ResolvedChip } from './sessions/prompt.ts'

/** The `fieldbook.*` settings the host reads, for the folder. */
export interface HostSettings {
  readonly defaultMode: Mode
  /** Offer Full access (machine-scoped: a folder's settings cannot turn it on). */
  readonly allowFullAccess: boolean
  readonly thinking: boolean
  readonly attachOpenFile: boolean
  readonly attachSelection: boolean
  readonly saveBeforeTurn: boolean
  readonly sendWithEnter: boolean
  readonly showThinking: 'folded' | 'open' | 'hidden'
  readonly home: string
  /** Every new session has the goal tools, and "Keep going until done" is ticked for it (`fieldbook.goals: on`). */
  readonly goals: boolean
  /** How many subagents a session may run at one time: `auto` follows the server (PLAN §3.4). */
  readonly subagents: SubagentSetting
  /** New sessions with subagents also have the workflow tool. */
  readonly workflows: boolean
  /** When a finished turn, or one that needs the person, is told by a notification of VS Code's. */
  readonly notify: 'never' | 'whenHidden' | 'always'
  /** Past this many tokens of context, the panel suggests "Continue in a new session". */
  readonly sessionBudgetTokens: number
  /**
   * Windows: a new session in a folder stops the agent's commands there from before the folder's permissions were last
   * renewed (machine-scoped). Written to the state folder's windows-settings.json, where the agent reads it
   * (AgentSettings.setStopOlderCommands).
   */
  readonly stopOlderCommandsOnNewSession?: boolean
  /**
   * Windows: what the agent does in a folder it cannot watch for moves out (machine-scoped): renew before commands
   * run (the default), or after each turn. Written to windows-settings.json too (AgentSettings.setUnwatchedFolders).
   */
  readonly unwatchedFolders?: UnwatchedFolders
}

/** What only VS Code can do, or know. */
export interface HostEnvironment {
  /**
   * The folder Fieldbook works on, when it is trusted: the workspace's one folder, or the one chosen among several
   * (`several`); `choose` while the workspace has several and none is chosen.
   */
  folder():
    | { readonly kind: 'ok'; readonly path: string; readonly several?: boolean; readonly roots?: readonly string[] }
    | { readonly kind: 'choose'; readonly roots: readonly string[] }
    | { readonly kind: 'none' }
    | { readonly kind: 'untrusted' }
  /** Ask which of the workspace's folders Fieldbook works on (a quick pick): `true` once one is chosen. */
  chooseFolder(): Promise<boolean>
  /** Work on this folder of the workspace's several (one of `folder().roots`), as if it had been chosen. */
  useFolder(path: string): Promise<void>
  /** Ask which file of the folder to attach (a quick pick of its files): its path relative to the folder. */
  pickFile(): Promise<string | undefined>
  /** VS Code's own file dialog for a picture: its name and bytes, or `undefined` when none was chosen. */
  pickPicture(): Promise<{ readonly name: string; readonly bytes: Uint8Array } | undefined>
  /** The problems VS Code reports now, in every file it knows of (the host keeps those of the folder). */
  problems(): readonly Problem[]
  /**
   * The uncommitted changes of the folder's repository, from VS Code's own Git: the files that differ from HEAD and
   * the new files git does not track, relative to the repository's root (`prefix` is the folder's path from there), and
   * one file's `git diff HEAD`. `undefined` when VS Code's Git knows no repository there.
   */
  changes(folder: string): Promise<{ readonly prefix: string; readonly changed: readonly string[]; readonly untracked: readonly string[]; diff(path: string): Promise<string> } | undefined>
  settings(): HostSettings
  /** What the editor offers to attach: the open file and the selection, as the settings allow. */
  offeredChips(): readonly ContextChip[]
  /**
   * The editor's selection now, exactly as selected (not whole lines), when it is in a file: for "Explain", which sends
   * it and nothing else. Its path is absolute.
   */
  activeSelection(): { readonly path: string; readonly lines: { readonly start: number; readonly end: number }; readonly text: string; readonly language: string | undefined } | undefined
  /**
   * VS Code's storage for this extension (`globalStorageUri`): the rules are kept in VS Code's global state, in the
   * folder above it (`state.vscdb`), which no session's folder may hold.
   */
  storagePath(): string | undefined
  /** The text of a selection chip, read from the editor when the message is sent. */
  selection(path: string, lines: { readonly start: number; readonly end: number }): Promise<{ readonly text: string; readonly language: string | undefined } | undefined>
  /**
   * Remembered for every window (VS Code's global storage): which session a folder last had open, when the person last
   * saw each session, which sessions were deleted.
   */
  remember(key: string, value: string | undefined): Promise<void>
  recall(key: string): string | undefined
  /** A new editor holding `content` (not saved anywhere), for the person to read, save or copy. */
  openDocument(content: string, language: 'markdown'): Promise<void>
  /** Open a folder in a new window. */
  openFolderWindow(path: string): Promise<void>
  openFile(path: string, line?: number, endLine?: number): Promise<void>
  /**
   * Ask in a modal dialog of VS Code's own, which no page can answer: `true` only when the person chose `action`.
   * Used before an approval that leaves the sandbox is answered, and before a switch to Full access.
   */
  confirm(message: string, detail: string, action: string): Promise<boolean>
  /**
   * Ask in a modal dialog of VS Code's own with several actions: the place of the one chosen, or `undefined` when it
   * was dismissed (or could not be shown).
   */
  choose(message: string, detail: string, actions: readonly string[]): Promise<number | undefined>
  openLink(href: string): Promise<void>
  /** VS Code's own proxy setting (`http.proxy`), with any user and password left out; `undefined` when none is set. */
  proxy(): string | undefined
  /**
   * A terminal with a command in it: run at once, or typed for the person to run. The text is a POSIX shell's, or on
   * Windows Windows PowerShell's (terminal-text.ts), which the terminal is there.
   */
  terminal(name: string, text: string, run: boolean, env: Readonly<Record<string, string>>): void
  /** The system the host runs on (the terminal's text and some words are its): this process's when left out. */
  readonly platform?: NodeJS.Platform
  /** "Show details" of the first run: setup's own words, line by line, in an output channel of their own. */
  readonly setupDetails?: { line(text: string): void; show(): void }
  /** One of VS Code's commands: open a folder, manage trust, show the panel, or open Fieldbook's walkthrough. */
  command(id: 'openFolder' | 'manageTrust' | 'showPanel' | 'walkthrough'): Promise<void>
  showLog(): void
  saveAll(): Promise<void>
  /**
   * VS Code's multi-file diff editor, titled `title`: for each file, what `before` gives on the left (read-only), and on
   * the right the file as it is now (still editable), or nothing when it is gone.
   */
  showChanges(title: string, files: readonly ReviewFile[]): Promise<void>
  /** VS Code's diff editor for one file: before, and the file now. */
  showDiff(title: string, file: ReviewFile): Promise<void>
  /**
   * A Quick Pick of VS Code's own where several can be ticked, none ticked to begin with.
   * @returns the places of those ticked, or `undefined` when it was dismissed.
   */
  pickMany(title: string, placeholder: string, items: readonly { readonly label: string; readonly description: string }[]): Promise<number[] | undefined>
  /**
   * A notification of VS Code's own, with a "Show" button: `true` when it was chosen. Its text is Fieldbook's own
   * words, with at most a session's title, made plain (notify.ts).
   */
  notify(text: string): Promise<boolean>
  /** The number on the view's icon (0 for none), and what it counts. */
  badge(count: number, tooltip: string): void
  /** The status bar item and the context keys the commands use. */
  statusBar(text: string, tooltip: string, attention: boolean): void
  setContext(key: string, value: boolean): void
  readonly log: { info(line: string): void; warn(line: string): void; error(line: string): void }
}

/** A file for VS Code's diff editors: its live path, and its content before a turn. */
export interface ReviewFile {
  /** The file's absolute path. */
  readonly path: string
  /** Its path relative to the folder, as its label. */
  readonly label: string
  /** It exists now. */
  readonly exists: boolean
  /** Its bytes before the turn; `undefined` when it did not exist then. */
  readonly before: () => Promise<Uint8Array | undefined>
  /** Why the right side is not the file itself (a link): shown there instead, read-only. */
  readonly note?: string
}

/**
 * "How Fieldbook works", VS Code's walkthrough of what differs from Claude Code, by the id VS Code gives it: the
 * extension's id (publisher.name), then its id in package.json's `walkthroughs`.
 */
export const WALKTHROUGH = 'paulscode.fieldbook#howItWorks'

/** What the host is built from. Tests give stand-ins. */
export interface HostSetup {
  readonly environment: HostEnvironment
  /** The folders, for the Fieldbook home the settings name. */
  readonly paths: (home: string) => { readonly paths: FieldbookPaths; readonly env: NodeJS.ProcessEnv }
  readonly findInstall: (paths: FieldbookPaths, env: NodeJS.ProcessEnv) => Promise<InstallVerdict>
  readonly backend: (install: Extract<InstallVerdict, { kind: 'ok' }>, paths: FieldbookPaths, env: NodeJS.ProcessEnv) => AgentBackend
  /** The server's monitor; the default reads config.json and the token from Fieldbook's files. */
  readonly monitor?: (paths: FieldbookPaths) => Promise<ServerMonitor | undefined>
  readonly now?: () => number
  /** Fieldbook's agent settings in config.json, and restarting the agent: the default reads and writes the files. */
  readonly agentSettings?: AgentSettings
  /**
   * How the first run starts Fieldbook's setup (setup.sh, from the extension's own dist/setup/); without it, Install
   * opens a terminal with what to run instead.
   */
  readonly spawnSetup?: SpawnSetup
  /** What exists of Fieldbook (the default looks at its files). */
  readonly exists?: (paths: FieldbookPaths) => Promise<Existing>
  /** The server's /health for the first run (the default asks it straight). */
  readonly setupHealth?: (server: string) => Promise<OutcropHealth>
  /** The lockdown check the privacy panel runs (the default runs it as the agent does, without starting dsh). */
  readonly privacyCheck?: (paths: FieldbookPaths, env: NodeJS.ProcessEnv) => Promise<PrivacyCheck>
  /** Where the server's name leads, for the privacy panel (the default looks it up). */
  readonly addressReach?: (host: string) => Promise<AddressReach>
  /** How a name is reached without a link on the way (attach): the install's (noFollowMethodFor) unless given. */
  readonly noFollow?: () => Promise<NoFollowMethod>
  /** Windows' "Forget this folder", asked of the agent: forgetWindowsFolder unless given. */
  readonly forgetFolder?: (paths: FieldbookPaths, folder: string) => Promise<ForgetOutcome>
}

/** What the panel changes of the agent's own settings (config.json), and how it restarts the agent to load them. */
export interface AgentSettings {
  /** config.json's options.webSearch: the presets with web search carry Outcrop's web tools. */
  webSearch(paths: FieldbookPaths): Promise<boolean>
  setWebSearch(paths: FieldbookPaths, on: boolean): Promise<void>
  /** config.json's options.commandsNetwork, for what the web search dialog says; `undefined` when it cannot be read. */
  commandsNetwork(paths: FieldbookPaths): Promise<CommandsNetwork | undefined>
  /**
   * Windows: whether a new session stops older commands, as the agent reads it (the state folder's
   * windows-settings.json, not config.json: an agent from before the setting would refuse a key it does not know), which
   * the VS Code setting of the same name writes.
   */
  stopOlderCommands?(paths: FieldbookPaths): Promise<boolean>
  setStopOlderCommands?(paths: FieldbookPaths, on: boolean): Promise<void>
  /** Windows: what the agent does in a folder it cannot watch (windows-settings.json), which fieldbook.windows.unwatchedFolders writes. */
  unwatchedFolders?(paths: FieldbookPaths): Promise<UnwatchedFolders>
  setUnwatchedFolders?(paths: FieldbookPaths, mode: UnwatchedFolders): Promise<void>
  /**
   * Stop the agent, unless a session runs (here, or in any window), so that the next connection starts it again with
   * what config.json says: `busy` when something runs, `stopped` otherwise.
   */
  restart(paths: FieldbookPaths): Promise<'stopped' | 'busy'>
}

/** The agent's settings as they are on disk: config.json, and the agent's own stop. */
export const FILE_AGENT_SETTINGS: AgentSettings = {
  webSearch: async (paths) => (await loadConfig(paths.configJson))?.options.webSearch === true,
  commandsNetwork: async (paths) => (await loadConfig(paths.configJson).catch(() => undefined))?.options.commandsNetwork,
  setWebSearch: async (paths, on) => {
    const config = await loadConfig(paths.configJson)
    if (config === undefined) throw new Error("Fieldbook's configuration (config.json) is not there: run fieldbook setup.")
    // Off is left out of the file: a configuration without web search reads, and hashes, as one that never had it.
    const { webSearch: _was, ...options } = config.options
    await saveConfig(paths.configJson, { ...config, options: on ? { ...options, webSearch: true } : options })
  },
  stopOlderCommands: (paths) => readStopOlderSetting(paths.stateDir),
  setStopOlderCommands: (paths, on) => writeStopOlderSetting(paths.stateDir, on),
  unwatchedFolders: (paths) => readUnwatchedSetting(paths.stateDir),
  setUnwatchedFolders: (paths, mode) => writeUnwatchedSetting(paths.stateDir, mode),
  restart: async (paths) => {
    try {
      await stopAgent(paths, { force: false, timeoutMs: 1000 })
      return 'stopped'
    } catch (error) {
      if (error instanceof AgentError && error.code === 'busy') return 'busy'
      throw error
    }
  },
}

/**
 * Whether one folder holds the other, or is it: Windows' paths as Windows compares them (no case, either slash: VS Code
 * gives the drive letter in lower case, the agent as Windows names it), the others by `/`.
 */
export function foldersRelated(one: string, other: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(one) || /^[A-Za-z]:[\\/]/.test(other)) {
    const normal = (path: string): string => win32.normalize(path).replace(/\\+$/, '').toLowerCase()
    const [a, b] = [normal(one), normal(other)]
    return a === b || a.startsWith(`${b}\\`) || b.startsWith(`${a}\\`)
  }
  return folderHolds(one, other) || folderHolds(other, one)
}

/** The modes the panel always offers, with the words it shows (PLAN §4.5). */
export const BASE_MODES: Composer['modes'] = [
  { mode: 'edit', ...MODES.edit },
  { mode: 'askBeforeEdits', ...MODES.askBeforeEdits },
  { mode: 'plan', ...MODES.plan },
]

/** The modes offered with these settings: Full access only when the person's own settings allow it. */
export function offeredModes(settings: HostSettings): Composer['modes'] {
  return settings.allowFullAccess ? [...BASE_MODES, { mode: 'fullAccess', ...MODES.fullAccess }] : BASE_MODES
}

/**
 * The mode a plan is carried out in, here or in a new session: the mode new sessions get, unless that is Plan itself,
 * then "Edit this folder".
 */
export function modeAfterPlan(settings: HostSettings): Mode {
  return settings.defaultMode === 'plan' ? 'edit' : settings.defaultMode
}

/** What can end a line, for a reader of Markdown or for an editor: each is one line break of a quote. */
export const LINE_BREAKS = /\r\n|[\r\v\f\u0085\u2028\u2029]/g

/**
 * Hidden characters named, but for the tab and the zero-width joiner of emoji (U+200D), which cannot take a line out
 * of a quote and are part of what was written.
 */
function namedExceptTabsAndJoiners(text: string): string {
  return text
    .split(/([\t\u200d])/)
    .map((part) => (part === '\t' || part === '\u200d' ? part : showControls(part)))
    .join('')
}

/** Fieldbook's own words for a session that carries out a plan: the plan follows, quoted, as the agent's. */
export const PLAN_PROMPT = 'Carry out the plan below, which the agent wrote in an earlier session and I chose to carry out.'

/**
 * The prompt a session that carries out a plan starts with: Fieldbook's one line, then the plan quoted line by line,
 * named as the agent's. The person wrote none of the plan's words: they are never sent as theirs.
 */
export function planPrompt(plan: string): PromptPart[] {
  // Every line break Markdown or a reader takes for one (CR, CR LF, NEL, U+2028, U+2029, and the vertical tab and form
  // feed) is made a line of the quote, so that none of the plan can stand outside it; any other hidden character named.
  const quoted = namedExceptTabsAndJoiners(plan.replace(LINE_BREAKS, '\n'))
    .trim()
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n')
  return [{ type: 'text', text: `${PLAN_PROMPT}\n\nThe agent's plan, as it wrote it:\n\n${quoted}` }]
}

/** Where the sessions deleted here are remembered (dsh lists them until it next starts), and the sessions seen. */
const DELETED_KEY = 'fieldbook.deletedSessions'
const SEEN_KEY = 'fieldbook.seenSessions'
/** Where the changes already told in a notification are remembered, so that another window does not tell them again. */
const NOTIFIED_KEY = 'fieldbook.notified'

/** How long after an export the same session's is not made again: one editor per click. */
export const EXPORT_PAUSE_MS = 1500

/**
 * The longest a message waits for the snapshot its turn begins from (PLAN §4.6): the first of a large folder can take
 * minutes, and a turn is never held up for it (the snapshot goes on, and the turn is marked late if it ends after the
 * turn's first tool call began).
 */
export const BEFORE_WAIT_MS = 5000

/** What the panel says while a folder's first snapshot is taken. */
export const PREPARING_TEXT = "Fieldbook is taking this folder's first snapshot for Undo, in the background. A turn that begins meanwhile may not be fully covered."

/** Where the forgets of deleted sessions' checkpoints the agent has not taken yet wait (every window's). */
const FORGET_KEY = 'fieldbook.forgetCheckpoints'

const PLACEHOLDER = 'Ask Fieldbook…'

/** What "Explain" sends with the selection: Fieldbook's own words, the selection after them as a chip. */
export const EXPLAIN_PROMPT = 'Explain this code.'

export class FieldbookHost {
  /** The shell the terminal's text is written for. */
  get #shell(): TerminalShell {
    return terminalShell(this.#env.platform ?? process.platform)
  }

  readonly #setup: HostSetup
  readonly #env: HostEnvironment
  readonly #listeners = new Set<(state: PanelState) => void>()
  #paths: FieldbookPaths | undefined
  #blocker: PanelState['blocker']
  #backend: AgentBackend | undefined
  #monitor: ServerMonitor | undefined
  #controller: SessionController | undefined
  #sessions = new Map<string, SessionSummary>()
  /** The session this window had open before the one it shows: "Reopen Last Session". */
  #previous: string | undefined
  /** Archived, as dsh's workspace last said. */
  #archived = new Set<string>()
  /** Deleted here, or in another window: dsh lists them until it next starts. */
  #deleted: Set<string>
  readonly #seen: SeenSessions
  /** What the sessions list shows, as the panel last asked. */
  #list: { shown: boolean; allFolders: boolean; archived: boolean } = { shown: false, allFolders: false, archived: false }
  #search: SessionsView['search']
  /** The search asked last: an answer to an older one is dropped. */
  #searchAsked = 0
  #pendingApprovals = new Map<string, ApprovalRequest>()
  /** Approvals whose "Allow once" dialog is open: one dialog per approval, however often the page asks. */
  readonly #confirming = new Set<string>()
  #pendingQuestions = new Map<string, QuestionRequest>()
  /** The questions of the agent's network proxy waiting now, every session's (PLAN §4.5). */
  #siteQuestions: readonly NetworkQuestion[] = []
  /** The agent's notices of a `.git` its commands planted in a session's folder, every folder's (nested-git-guard.ts). */
  #nestedGit: readonly NestedGitNotice[] = []
  /** Windows: commands of earlier generations of folders' permissions, and those the setting stopped (the agent's). */
  #windowsCommands: { readonly older: readonly OlderCommandsNote[]; readonly stopped: readonly StoppedCommandsNotice[] } = { older: [], stopped: [] }
  /** Sites whose "Allow for this session" dialog is open: one dialog per question, however often the page asks. */
  readonly #siteConfirming = new Set<string>()
  /** "Sites this session": what the open session's commands were allowed or denied, to forget an answer. */
  readonly #sessionSites = new SessionSites({
    list: async (sessionId) => (this.#backend === undefined ? [] : this.#backend.sessionSites(sessionId)),
    forget: async (sessionId, site) => (this.#backend === undefined ? 'gone' : this.#backend.forgetSite(sessionId, site)),
    changed: () => this.#refresh(),
    notice: (text) => (text === undefined ? this.#notices.delete('site-forget') && this.#refresh() : this.#notice({ id: 'site-forget', tone: 'info', text, actions: [] })),
    log: { info: (line) => this.#env.log.info(line), warn: (line) => this.#env.log.warn(line) },
  })
  #otherRequests = new Map<string, OtherInteraction>()
  #notices = new Map<string, PanelNotice>()
  /**
   * The chips the host offered lately (the editor's file and selection, what was attached), by their folder and
   * `chipKey`: the only ones it accepts, and only with a session of that folder.
   */
  readonly #offered = new Set<string>()
  /** What the person attached to the next message, by folder, with what each carries. */
  readonly #attachments = new Attachments()
  /** What the editor's chips cost. */
  readonly #costs: CostBook
  /** The message being sent: the next waits for it. */
  #sending: Promise<void> = Promise.resolve()
  /** Approvals whose real location the host has looked at (session, item, path). */
  readonly #lookedAt = new Set<string>()
  /** Commands whose output is followed, by their tool item. */
  readonly #followedJobs = new Map<string, Disposable>()
  #visible = false
  #starting: Promise<void> | undefined
  #ticker: ReturnType<typeof setInterval> | undefined
  #state: PanelState
  #disposed = false
  /** The kind of folder the blocker was drawn for: it is drawn again only when that changes. */
  #blockedFor: string | undefined
  /** The folder (as VS Code names it) the open session was opened for. */
  #sessionFolder: string | undefined
  /** The Fieldbook home the connection was made for. */
  #backendHome: string | undefined
  /** The folder's real path: dsh names sessions' folders by theirs. */
  #folderReal: string | undefined
  /** A folder dsh refused to open a session in, and what the panel says about it. */
  #refused: { readonly folder: string; readonly blocker: NonNullable<PanelState['blocker']> } | undefined
  readonly #unsubscribe: (() => void)[] = []
  /** The open session's checkpoints, as the agent last said. */
  #checkpoints: { readonly sessionId: string; readonly availability: CheckpointAvailability; readonly turns: readonly TurnCheckpoint[] } | undefined
  /** When the checkpoints are asked again while a turn's end has none yet. */
  #checkpointTimer: ReturnType<typeof setTimeout> | undefined
  #checkpointPolls = 0
  /** The open session's last summary item and whether it ran, when the checkpoints were last asked for. */
  #checkpointsAskedFor = ''
  /** The folders whose first snapshot the agent was asked to take. */
  readonly #prepared = new Set<string>()
  /** What the next message to a session tells the agent about files undone, by session. */
  readonly #undoNotes = new Map<string, string[]>()
  /** Turns being undone: one dialog per turn, however often the page asks. */
  readonly #undoing = new Set<string>()
  /** The open session's goal: its limit kept, Pause and Clear, whether dsh starts its next round by itself. */
  readonly #goals: GoalKeeper
  /** Sessions whose length the person said to say no more about. */
  readonly #budgetDismissed = new Set<string>()
  /** A switch of the server's model asked from here, while its outcome is still worth saying (DESIGN-model-choice §2.5). */
  #askedSwitch: AskedSwitch | undefined
  /** When it was asked, by this computer's clock (ms): its outcome is said for 10 minutes at most. */
  #askedSwitchAt = 0
  /** A switch is being asked for here now: from the click to the server's answer. */
  #askingSwitch = false
  /** The server refused the last switch asked from here at once: why, and when it may (others_recent). */
  #switchRefusal: { readonly preset: string; readonly reason: string | null; readonly message: string | null; readonly retryAt: number | null } | undefined
  /** By session: the preset the server ran when the session's last turn ended, for "the model changed under it" (§2.6). */
  readonly #lastPreset = new Map<string, string>()
  /** By preset: how long the server said a switch to it takes, from the switches seen. */
  readonly #switchEstimates = new Map<string, number>()
  /** What changed in this folder's sessions, for notifications; and the badge last set. */
  readonly #notifier = new Notifier()
  /** Whether a session's goal goes on by itself, as dsh last said at one of its turn ends. */
  readonly #goalGoesOn = new Map<string, boolean>()
  #badge = ''
  /** Sets the agent's subagent limit as the server and the setting say (PLAN §3.4). */
  #governor: SubagentGovernor | undefined
  /** "Continue in a new session": the session asked for its summary, and how many turns it had ended then. */
  #handoff: { readonly sessionId: string; readonly ended: number; starting: boolean } | undefined
  /** config.json's options.webSearch, as last read: whether the presets with web search carry the web tools. */
  #agentWeb: boolean | undefined
  /** The agent's commands run through Fieldbook's sandbox script (install.json says so); `undefined` before it is read. */
  #sandboxed: boolean | undefined
  /** Web search was turned on or off, and the agent has not restarted since to load it. */
  #restartPending = false
  /** Approvals whose rule dialog is open, or whose match with the rules is being looked at: once each. */
  readonly #ruling = new Set<string>()
  /** Approvals already looked at for a rule (by session and call), so that each is looked at once. */
  readonly #ruleLooked = new Set<string>()
  /** Calls a rule answered, by session and call: never answered by a rule again. */
  readonly #ruleAnswered = new Set<string>()
  /** The first run (PLAN §4.3), while it is shown: until the person chooses Start once everything is done. */
  #firstRun: FirstRun | undefined
  /** Where the server's console and StartOS's dashboard are, as its /health said, kept per server. */
  readonly #links: ServerLinkStore
  /** The /health answer whose addresses were last kept: each answer is looked at once. */
  #linksFrom: OutcropHealth | undefined
  /** The privacy panel: whether it is open, and what it last read and checked. */
  readonly #privacy: { shown: boolean; facts: PrivacyFacts | undefined; checkedAt: number | undefined; checking: boolean } = { shown: false, facts: undefined, checkedAt: undefined, checking: false }
  /** Windows' "Forget this folder" is under way. */
  #forgetting = false
  /** Windows: what the record says of the open folder (`undefined`: not read, or it could not be). */
  #grant: WindowsGrant | undefined

  constructor(setup: HostSetup) {
    this.#setup = setup
    this.#env = setup.environment
    this.#seen = new SeenSessions(this.#env.recall(SEEN_KEY), (value) => this.#env.remember(SEEN_KEY, value), () => this.#env.recall(SEEN_KEY))
    this.#deleted = new Set(parseIds(this.#env.recall(DELETED_KEY)))
    this.#links = new ServerLinkStore({ recall: (key) => this.#env.recall(key), remember: (key, value) => this.#env.remember(key, value) }, (line) => this.#env.log.warn(line))
    this.#costs = new CostBook(() => this.#refresh())
    this.#goals = new GoalKeeper({
      log: this.#env.log,
      confirm: (text, detail, action) => this.#env.confirm(text, detail, action),
      notice: (id, notice) => {
        if (notice === undefined) this.#notices.delete(id)
        else this.#notices.set(id, { id, ...notice, actions: [] })
        this.#refresh()
      },
      changed: () => this.#refresh(),
      recall: (key) => this.#env.recall(key),
      remember: (key, value) => this.#env.remember(key, value),
    })
    this.#state = this.#compose()
  }

  /** The panel's state now. */
  get state(): PanelState {
    return this.#state
  }

  /** The open session, while there is one: for tests and commands. */
  get session(): SessionController | undefined {
    return this.#controller
  }

  onState(listener: (state: PanelState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Words the person wrote that were not sent, given back to the message box: a message to a session archived
   * meanwhile, a change to a waiting message that dsh did not make.
   */
  onDraft(listener: (text: string) => void): () => void {
    this.#draftListeners.add(listener)
    return () => this.#draftListeners.delete(listener)
  }

  readonly #draftListeners = new Set<(text: string) => void>()

  #giveBack(text: string): void {
    if (text.trim() === '') return
    for (const listener of [...this.#draftListeners]) listener(text)
  }

  /**
   * Start: check the folder and the install, connect to the agent (starting it if need be), and open the session the
   * folder last had. Nothing starts until the panel is first shown (or a command needs it).
   */
  start(): Promise<void> {
    this.#starting ??= this.#start().then(() => this.#offerSettled()).catch((error: unknown) => {
      this.#env.log.error(`Fieldbook could not start: ${message(error)}`)
      this.#notice(words.failedAction('start', `Fieldbook could not start: ${showControls(message(error))}`))
    })
    return this.#starting
  }

  /** The panel is shown or hidden: the server is asked how it is only while it is shown. */
  setVisible(visible: boolean): void {
    this.#visible = visible
    this.#monitor?.setVisible(visible)
    if (visible) void this.start()
    // Shown again: dsh's list, and what other windows deleted or archived meanwhile, read again.
    const backend = this.#backend
    if (visible && backend !== undefined && backend.state.kind === 'ready') void this.#loadSessions(backend).then(() => this.#refresh())
    this.#refresh()
  }

  /**
   * The settings, the folder or the editor changed: draw again; start again if the folder became usable, and move to
   * another folder when the one in use is no longer the one chosen.
   */
  environmentChanged(): void {
    void this.#leaveFullAccessEverywhere()
    const folder = this.#env.folder()
    const usedFolder = this.#controller === undefined ? undefined : this.#sessionFolder
    if (usedFolder !== undefined && (folder.kind !== 'ok' || folder.path !== usedFolder)) {
      void this.#leaveFolder()
      return
    }
    if (this.#blocker !== undefined && (this.#blocker.kind === 'no-folder' || this.#blocker.kind === 'untrusted' || this.#blocker.kind === 'choose-folder') && folder.kind !== this.#blockedFor) {
      this.#starting = undefined
      void this.start()
    } else if (this.#refused !== undefined && (folder.kind !== 'ok' || folder.path !== this.#refused.folder)) {
      // Another folder: the one refused no longer stops the panel.
      this.#refused = undefined
      this.#blocker = undefined
      this.#starting = undefined
      void this.start()
    }
    this.#refresh()
  }

  /** The folder in use is no longer the one: its session closes (it goes on in the agent), and the panel starts again. */
  async #leaveFolder(): Promise<void> {
    this.#controller?.close()
    this.#controller = undefined
    this.#sessionFolder = undefined
    this.#starting = undefined
    this.#refresh()
    await this.start()
  }

  /** Ask which folder to work on; a choice moves the panel there. */
  async #chooseFolder(): Promise<void> {
    if (!(await this.#env.chooseFolder())) return
    this.environmentChanged()
  }

  /**
   * In a workspace of several folders: the next session starts in this one. The panel moves there, to a new session
   * (the one it showed goes on in the agent, in its own folder: a session's folder never changes). Only one of the
   * workspace's folders.
   */
  async newSessionIn(path: string): Promise<void> {
    const folder = this.#env.folder()
    const roots = folder.kind === 'ok' ? (folder.roots ?? [folder.path]) : folder.kind === 'choose' ? folder.roots : []
    if (!roots.includes(path)) {
      this.#env.log.warn('The panel asked for a folder that is not one of the workspace\'s: nothing was changed.')
      return
    }
    if (folder.kind === 'ok' && folder.path === path) {
      if (this.#controller !== undefined && !isBlank(this.#controller)) this.#leaveSession()
      this.#refresh()
      return
    }
    this.#fresh = path
    await this.#env.useFolder(path)
    await this.#leaveFolder()
  }

  /** A folder chosen for a new session: the panel shows none of its sessions when it moves there. */
  #fresh: string | undefined

  /** An intent from the panel. */
  async handle(intent: Intent): Promise<void> {
    try {
      switch (intent.type) {
        case 'send':
          await this.send(intent.text, intent.chips, intent.how, intent.session, intent.goal === true)
          return
        case 'goal':
          await this.goal(intent.action)
          return
        case 'stop':
          await this.stop()
          return
        case 'answerApproval':
          await this.answerApproval(intent.id, intent.decision)
          return
        case 'answerSite':
          await this.answerSite(intent.id, intent.allow)
          return
        case 'forgetSite':
          await this.#sessionSites.forget(intent.sessionId, intent.key)
          return
        case 'answerQuestion':
          await this.answerQuestion(intent.id, intent.answers)
          return
        case 'declineQuestion':
          await this.declineQuestion(intent.id)
          return
        case 'newSession':
          await this.newSession(intent.mode, intent.thinking)
          return
        case 'newChat':
          await this.newChat(intent.thinking)
          return
        case 'alwaysAllow':
          await this.alwaysAllow(intent.id)
          return
        case 'setWebSearch':
          await this.setWebSearch(intent.on)
          return
        case 'setMode':
          await this.setMode(intent.mode)
          return
        case 'setThinking':
          await this.setThinking(intent.on)
          return
        case 'openFile':
          await this.#openFile(intent.path, intent.line, intent.endLine)
          return
        case 'openLink':
          await this.#openLink(intent.href)
          return
        case 'action':
          await this.act(intent.action, intent.target)
          return
        case 'loadOlder':
          await this.#controller?.loadOlder()
          return
        case 'newSessionIn':
          await this.newSessionIn(intent.path)
          return
        case 'pickFile':
          await this.#pickFile()
          return
        case 'attach':
          await this.attach(intent.what)
          return
        case 'attachPicture':
          await this.#attachPasted(intent.name, intent.data)
          return
        case 'unattach':
          this.#unattach(intent.key)
          return
        case 'unreadable':
          this.#env.log.warn(`The panel could not read what Fieldbook sent it (at ${intent.where}), and asked for all of it again.`)
          return
        case 'answerPlan':
          await this.answerPlan(intent.id, intent.decision, intent.feedback)
          return
        case 'editQueued':
          await this.#updateQueued(intent.id, 'edit', intent.text)
          return
        case 'removeQueued':
          await this.#updateQueued(intent.id, 'remove')
          return
        case 'steerQueued':
          await this.#updateQueued(intent.id, 'steer')
          return
        case 'showSessions':
          await this.showSessions(intent.show)
          return
        case 'sessionFilter':
          this.#list = { ...this.#list, allFolders: intent.allFolders, archived: intent.archived }
          this.#refresh()
          return
        case 'searchSessions':
          await this.#searchSessions(intent.query)
          return
        case 'openSession':
          await this.openListed(intent.id)
          return
        case 'renameSession':
          await this.renameSession(intent.id, intent.title)
          return
        case 'branchSession':
          await this.branchSession(intent.id, intent.at)
          return
        case 'exportSession':
          await this.exportSession(intent.id)
          return
        case 'archiveSession':
          await this.archiveSession(intent.id, intent.archived)
          return
        case 'deleteSession':
          await this.deleteSession(intent.id)
          return
        case 'reviewTurn':
          await this.reviewTurn(intent.turn)
          break
        case 'undoTurn':
          await this.undoTurn(intent.turn, intent.branch)
          break
        case 'diffChanged':
          await this.#diffChanged(intent.turn, intent.index)
          break
        case 'diffEdit':
          await this.#diffEdit(intent.id)
          break
        case 'openPlan':
          await this.#openPlan(intent.id)
          return
        case 'setupInstall':
          await this.#firstRun?.install()
          return
        case 'setupConnect':
          await this.#firstRun?.connect(intent.server, intent.network, intent.webSearch, intent.allowSwitch === true)
          return
        case 'setupPaste':
          await this.#firstRun?.paste()
          return
        case 'setupToken':
          await this.#firstRun?.token(intent.token)
          return
        case 'setupCancel':
          this.#firstRun?.cancel()
          return
        case 'setupRetry':
          await this.#firstRun?.retry(intent.step)
          return
        case 'setupChange':
          await this.#firstRun?.change()
          return
        case 'setupLeave':
          await this.#leaveFirstRun()
          return
        case 'setupFinish':
          await this.#finishFirstRun()
          return
        case 'showPrivacy':
          await this.showPrivacy(intent.show)
          return
      }
    } catch (error) {
      this.#env.log.error(`${intent.type}: ${message(error)}`)
      this.#notice(words.failedAction(intent.type, showControls(message(error))))
    }
  }

  // --- The host API the panel uses (through intents) ---

  /**
   * Send a message, starting a session in the folder first when none is open: with the mode and thinking the panel
   * chose for it, or the settings'. Messages go one after the other, in the order sent: two sent at once start one
   * session, not two.
   */
  send(text: string, chips: readonly ContextChip[], how: 'queue' | 'steer' = 'queue', session?: { readonly mode: Mode; readonly thinking: boolean }, goal = false): Promise<void> {
    const sent = this.#sending.then(() => this.#send(text, chips, how, session, goal))
    this.#sending = sent.catch(() => undefined)
    return sent
  }

  async #send(text: string, chips: readonly ContextChip[], how: 'queue' | 'steer', session: { readonly mode: Mode; readonly thinking: boolean } | undefined, goal: boolean): Promise<void> {
    if (text.trim() === '' && chips.length === 0) return
    // What the editor offers now, looked at (its real name, its other names) before any chip is taken.
    this.#refresh()
    await this.#offerSettled()
    // Only what the host offered, for this folder: a page can name any file, and a chip sends what it names to the model.
    const here = this.#env.folder()
    const keys = new Set<string>()
    // Each once: a chip of the host's is named by its key, whatever else the page says of it.
    const offered = here.kind !== 'ok' ? [] : chips.filter((chip) => this.#offered.has(offerKey(here.path, chip)) && !keys.has(chipKey(chip)) && keys.add(chipKey(chip)) !== undefined)
    if (offered.length < chips.length) {
      this.#env.log.warn(`The panel sent ${chips.length - offered.length} attachment(s) Fieldbook did not offer: left out.`)
      this.#notice(words.failedAction('chips', 'Fieldbook left out an attachment it did not offer.'))
    }
    if (text.trim() === '' && offered.length === 0) return
    await this.start()
    const settings = this.#env.settings()
    // "Keep going until done": only what the words say becomes the goal.
    const keepGoing = goal && text.trim() !== ''
    if (goal && !keepGoing) this.#notice(words.failedAction('goal', 'A goal is what the message says: this one has no words, so it was sent without one.'))
    let controller = this.#controller
    // A session that has sent nothing and lacks the goal tools is set aside for one that has them, in its mode (which,
    // Full access, was confirmed already when it was made).
    const setAside = controller !== undefined && keepGoing && !isChat(controller.projection.conversation.preset) && !this.#hasGoalTools(controller) && isBlank(controller) ? controller.projection.conversation.mode : undefined
    if (setAside !== undefined) controller = undefined
    if (controller === undefined) {
      const mode = session?.mode ?? setAside ?? settings.defaultMode
      if (mode === setAside ? !offeredModes(settings).some((option) => option.mode === mode) : !(await this.#acceptMode(mode, true))) {
        this.#giveBack(text)
        return
      }
      if (keepGoing && !(await this.#goals.mayCreate(mode))) {
        this.#giveBack(text)
        return
      }
      controller = await this.#create(mode, session?.thinking ?? (setAside === undefined ? undefined : this.#controller?.projection.conversation.thinking) ?? settings.thinking, 'agent', keepGoing || settings.goals)
    } else if (keepGoing && !(await this.#goals.mayCreate(controller.projection.conversation.mode))) {
      this.#giveBack(text)
      return
    }
    if (controller === undefined) return
    // Archived meanwhile (in another window, say): it would refuse every step.
    if (await this.#openSessionArchived()) {
      this.#giveBack(text)
      return
    }
    if (this.#fullAccessRefused(controller, text)) return
    // A chat has no tools: a file named by its path is of no use to it, and is left out (a selection, the problems,
    // the changes and a picture go in whole).
    const chat = isChat(controller.projection.conversation.preset)
    const attached = chat ? offered.filter((chip) => chip.kind !== 'file') : offered
    if (attached.length < offered.length) this.#notice(words.failedAction('chips', 'A chat has no tools to read a file with: Fieldbook left out the files attached by name. Select the lines to send instead.'))
    if (text.trim() === '' && attached.length === 0) return
    if (settings.saveBeforeTurn && !chat) await this.#env.saveAll()
    const resolved = await this.#resolve(attached, true)
    this.#notices.delete('failed:send')
    // A switch's outcome, once said, makes way for the turn: the model under this session is the one that runs now.
    const asked = this.#askedSwitch
    if (asked !== undefined && switchEnded(this.#monitor?.facts.status, asked)) this.#askedSwitch = undefined
    this.#switchRefusal = undefined
    const preset = this.#monitor?.facts.status?.engine.preset
    if (preset !== null && preset !== undefined) this.#lastPreset.set(controller.sessionId, preset)
    // The snapshot this turn begins from, taken before the message goes (the agent waits a few seconds at most for it;
    // a turn is never held up longer): not while a turn runs, whose end the next turn begins from.
    const backend = this.#backend
    if (backend?.capabilities.checkpoints === true && !chat && !controller.projection.conversation.running) await backend.checkpointBefore(controller.sessionId, BEFORE_WAIT_MS)
    const parts = promptParts(text, resolved)
    const notes = this.#undoNotes.get(controller.sessionId) ?? []
    for (const note of notes) parts.push({ type: 'text', text: note })
    await controller.send(parts, how)
    this.#undoNotes.delete(controller.sessionId)
    // What was attached went with this message.
    if (here.kind === 'ok') this.#attachments.sent(here.path, offered)
    if (keepGoing) await this.#makeGoal(controller, text)
    this.#refresh()
  }

  /**
   * The message just sent becomes the session's goal: after it, so that the person's own turn (with its attachments)
   * comes first, and dsh starts the goal's rounds once it has ended.
   */
  async #makeGoal(controller: SessionController, text: string): Promise<void> {
    if (isChat(controller.projection.conversation.preset)) {
      this.#notice(words.failedAction('goal', 'A chat has no tools, so it cannot keep going by itself: the message was sent as it is. Start an agent session with "Keep going until done" ticked.'))
      return
    }
    if (!this.#hasGoalTools(controller)) {
      this.#notice(words.failedAction('goal', 'This session was started without "Keep going until done", so it cannot keep going by itself: the message was sent as it is. Start a new session with it ticked.'))
      return
    }
    if (controller.projection.conversation.goal !== undefined) {
      this.#notice(words.failedAction('goal', 'This session has a goal already: the message was sent as it is. Clear the goal first to set another.'))
      return
    }
    try {
      await this.#goals.create(controller, text)
    } catch (error) {
      this.#env.log.warn(`The goal was not made: ${message(error)}`)
      this.#notice(words.failedAction('goal', `The message was sent, but the agent did not take it as a goal: ${showControls(message(error))}`))
    }
  }

  /** The session was made with the goal tools: dsh fixes a session's tools when it is made. */
  #hasGoalTools(controller: SessionController): boolean {
    const preset = controller.projection.conversation.preset
    return preset !== undefined && Object.hasOwn(AGENT_PRESET_CHOICES, preset) && AGENT_PRESET_CHOICES[preset as AgentPresetId].goals
  }

  /** Pause the open session's goal (stopping the round that runs), resume it, or clear it. */
  async goal(action: 'pause' | 'resume' | 'clear'): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    // Pause and Clear only narrow what runs: always. Resume hands the session work, as a message does.
    if (action === 'resume' && this.#fullAccessRefused(controller)) return
    await this.#goals.act(controller, action)
  }

  async stop(): Promise<void> {
    await this.#controller?.stop()
  }

  /**
   * Allow once, or deny, the approval an item shows. An approval that leaves the sandbox, or changes a protected file,
   * is allowed only after VS Code's own dialog, which shows the host's copy of what will run: the page's button only
   * asks for it, and asking again while it is open raises no second one. Deny needs no dialog.
   */
  async answerApproval(itemId: string, decision: ApprovalAnswer): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    if (decision === 'allow-once') {
      const item = controller.projection.conversation.items.find((candidate): candidate is ApprovalItem => candidate.kind === 'approval' && candidate.id === itemId)
      if (item === undefined || !item.answerable) {
        this.#env.log.warn(`The approval ${itemId} can no longer be answered here.`)
        return
      }
      const folder = this.#env.folder()
      const sessionFolder = controller.projection.conversation.cwd ?? (folder.kind === 'ok' ? folder.path : undefined)
      // By the file's real path too, looked at now: a link (docs/hooks -> ../.git/hooks) does not skip the dialog.
      const real = item.path === undefined ? undefined : await realFacts(item.path, sessionFolder)
      const confirmation = item.confirmation ?? (real?.protectedFile === true ? 'protected-file' : undefined)
      if (confirmation !== undefined) {
        if (this.#confirming.has(itemId)) {
          this.#env.log.info(`The approval ${itemId} is already being confirmed.`)
          return
        }
        this.#confirming.add(itemId)
        try {
          const dialog = approvalConfirmation({ ...item, confirmation }, sessionFolder, approvalSource(controller.projection, item), await realLocation(item.runsIn ?? item.path, sessionFolder))
          if (!(await this.#env.confirm(dialog.message, dialog.detail, dialog.action))) {
            this.#env.log.info(`The approval ${itemId} was not confirmed: it still waits.`)
            return
          }
        } finally {
          this.#confirming.delete(itemId)
        }
      }
    }
    const answered = await controller.answerApproval(itemId, decision)
    if (!answered) this.#env.log.warn(`The approval ${itemId} can no longer be answered here.`)
  }

  /**
   * Allow a site for its session, or deny it: a question of the agent's network proxy, which this window shows as a
   * card (a session in its folder). Allow is answered only after VS Code's own dialog, made from the host's copy of the
   * question; asking again while it is open raises no second one, and closing it leaves the question waiting. Deny
   * needs no dialog.
   */
  async answerSite(id: string, allow: boolean): Promise<void> {
    const backend = this.#backend
    const question = this.#siteQuestions.find((candidate) => candidate.id === id)
    if (backend === undefined || question === undefined || !this.#siteHere(question.folder)) {
      this.#env.log.warn(`The site question ${id} can no longer be answered here.`)
      return
    }
    if (allow) {
      if (this.#siteConfirming.has(id)) {
        this.#env.log.info(`The site question ${id} is already being confirmed.`)
        return
      }
      this.#siteConfirming.add(id)
      try {
        const dialog = siteConfirmation(question, this.#sessionName(question.sessionId))
        if (!(await this.#env.confirm(dialog.message, dialog.detail, dialog.action))) {
          this.#env.log.info(`${question.label} was not allowed: the question still waits.`)
          return
        }
      } finally {
        this.#siteConfirming.delete(id)
      }
    }
    try {
      const outcome = await backend.answerSiteQuestion(id, allow)
      if (outcome === 'gone') this.#env.log.warn(`The site question ${id} no longer waits: answered elsewhere, or over.`)
      else this.#env.log.info(`${question.label} ${outcome} for session ${question.sessionId}.`)
    } catch (error) {
      this.#notice(words.failedAction('site', `Fieldbook could not answer for ${showControls(question.label)}: ${showControls(message(error))}`))
    }
    // Taken out at once; the agent's next list says the same.
    this.#siteQuestions = this.#siteQuestions.filter((candidate) => candidate.id !== id)
    this.#refresh()
  }

  /** A session as the site cards and their dialog name it: its title, or the start of its ID. */
  #sessionName(sessionId: string): string {
    const title = this.#listed(sessionId)?.title
    return title === undefined || title.trim() === '' ? shortSession(sessionId) : title.length > 60 ? `${title.slice(0, 59)}…` : title
  }

  /**
   * A `.git` moved aside concerns this window when it was in this window's folder, or above it (git looks for a
   * repository in every folder above the one it runs in).
   */
  #nestedGitHere(notice: NestedGitNotice): boolean {
    // The folder git would find it from: the `.git`'s, or the folder itself for a git directory or an unreadable one.
    const gitFolder = notice.kind === 'gitdir' || notice.kind === 'unreadable' ? join(notice.folder, notice.path) : dirname(join(notice.folder, notice.path))
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return false
    return [folder.path, this.#folderReal].some((here) => here !== undefined && (folderHolds(here, gitFolder) || folderHolds(gitFolder, here)))
  }

  /** A folder the agent named (by its real path, as Windows names it) is this window's folder, or holds it, or is in it. */
  #folderHere(path: string): boolean {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return false
    return [folder.path, this.#folderReal].some((here) => here !== undefined && foldersRelated(here, path))
  }

  /** A session's folder is this window's folder, or inside it (dsh names sessions' folders by their real paths). */
  #siteHere(cwd: string | undefined): boolean {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return false
    return folderHolds(folder.path, cwd) || (this.#folderReal !== undefined && folderHolds(this.#folderReal, cwd))
  }

  /**
   * Answer the questions an item shows. The page sends which options were chosen, by their place; the labels dsh
   * takes come from the host's own copy of the request, and a choice that is not one of them is refused.
   */
  async answerQuestion(itemId: string, choices: readonly QuestionChoice[]): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    const interaction = interactionFor(controller.projection, itemId)
    if (interaction?.kind !== 'questions' || interaction.questions.some((question) => question.planReview !== undefined)) {
      this.#env.log.warn(`The question ${itemId} can no longer be answered here.`)
      return
    }
    const answers: QuestionAnswer[] = []
    for (const question of interaction.questions) {
      const choice = choices.find((candidate) => candidate.id === question.id)
      const picked = [...new Set(choice?.options ?? [])]
      if (picked.some((index) => index >= question.options.length) || (!question.multiSelect && picked.length > 1)) {
        this.#env.log.warn(`The panel answered the question ${question.id} with a choice it did not offer: not sent.`)
        return
      }
      const text = choice?.text?.trim() ?? ''
      answers.push({ id: question.id, selected: picked.map((index) => question.options[index]?.label ?? ''), ...(text === '' ? {} : { custom: text }) })
    }
    if (!(await controller.answerQuestion(itemId, answers))) this.#env.log.warn(`The question ${itemId} can no longer be answered here.`)
  }

  /**
   * Answer a plan's review (PLAN §4.5). The labels dsh takes, and the plan a new session starts from, come from the
   * host's own copy of dsh's request; the page names the item and the choice only.
   * - `newSession` (the default button): this review is set aside (dsh then ends the turn, and the session stays in
   *   plan mode, where it reads nothing again), and a new session in the mode plans are carried out in starts from the
   *   plan, thinking as this one does.
   * - `here`: this session goes to that mode, and the plan is approved: the agent carries it out from its next step,
   *   which reads the conversation again (the system prompt changes).
   * - `keepPlanning`: the agent revises the plan, with the person's words when they gave some.
   */
  async answerPlan(itemId: string, decision: PlanDecision, feedback?: string): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    const interaction = interactionFor(controller.projection, itemId)
    const item = controller.projection.conversation.items.find((candidate) => candidate.id === itemId)
    const review = interaction?.kind === 'questions' ? interaction.questions.find((question) => question.planReview !== undefined) : undefined
    if (item?.kind !== 'plan' || !item.answerable || item.state !== 'proposed' || review?.planReview === undefined) {
      this.#env.log.warn(`The plan ${itemId} can no longer be answered here.`)
      if (item?.kind === 'plan') this.#notice(words.failedAction('plan', 'That plan can no longer be answered here: it was answered already, or its turn ended. Nothing was changed.'))
      return
    }
    if (this.#fullAccessRefused(controller)) return
    const approve = review.planReview.approve
    const settings = this.#env.settings()
    const after = modeAfterPlan(settings)
    switch (decision) {
      case 'here': {
        if (!(await this.#acceptMode(after, false))) return
        // The answer first: the mode changes only once the plan is approved here (another window may have answered).
        // dsh applies the mode at once, and ends plan mode before the plan's first step.
        let approved = false
        try {
          approved = await controller.answerQuestion(itemId, [{ id: review.id, selected: [approve] }])
        } catch (error) {
          this.#env.log.warn(`The plan ${itemId} was not approved: ${message(error)}`)
        }
        if (!approved) {
          this.#notice(words.failedAction('plan', 'The plan could not be approved here: it was answered already, or its turn ended. The mode stays as it was.'))
          return
        }
        await controller.setMode(after)
        return
      }
      case 'keepPlanning': {
        const other = review.options.find((option) => option.label !== approve)?.label
        const words = feedback?.trim() ?? ''
        const answer: QuestionAnswer = { id: review.id, selected: other === undefined ? [] : [other], ...(words === '' ? {} : { custom: words }) }
        if (!(await controller.answerQuestion(itemId, [answer]))) this.#env.log.warn(`The plan ${itemId} can no longer be answered here.`)
        return
      }
      case 'newSession': {
        if (!(await this.#acceptMode(after, true))) return
        // The host's copy of the plan, as dsh asked about it: not what the page drew.
        const plan = review.detail ?? ''
        const thinking = controller.projection.conversation.thinking
        if (!(await controller.dismissQuestion(itemId))) {
          this.#env.log.warn(`The plan ${itemId} can no longer be answered here.`)
          return
        }
        const next = await this.#create(after, thinking, 'agent')
        if (next === undefined) return
        await next.send(planPrompt(plan), 'queue')
        return
      }
    }
  }

  /** Decline the questions an item shows: the agent is told the person chose not to answer. */
  async declineQuestion(itemId: string): Promise<void> {
    const controller = this.#controller
    const interaction = controller === undefined ? undefined : interactionFor(controller.projection, itemId)
    // A plan's review is answered by its own three answers (answerPlan), never declined as questions are.
    if (interaction?.kind === 'questions' && interaction.questions.some((question) => question.planReview !== undefined)) {
      this.#env.log.warn(`The plan ${itemId} is answered by its own buttons, not declined.`)
      return
    }
    const declined = await this.#controller?.declineQuestion(itemId, 'The user chose not to answer these questions. Do not ask them again; go on without the answers, or stop and say what you need.')
    if (declined !== true) this.#env.log.warn(`The question ${itemId} can no longer be answered here.`)
  }

  // --- The sessions list (PLAN §4.8) ---

  /** Open or close the list in the panel; opening it reads dsh's list again. */
  async showSessions(show: boolean): Promise<void> {
    this.#list = { ...this.#list, shown: show }
    if (!show) this.#search = undefined
    this.#refresh()
    if (show) await this.reloadSessions()
  }

  /** Read dsh's session list again, and which sessions are archived. */
  async reloadSessions(): Promise<void> {
    await this.start()
    const backend = this.#backend
    if (backend === undefined || backend.state.kind !== 'ready') return
    await this.#loadSessions(backend)
    this.#refresh()
  }

  /** dsh's search of the sessions' own words, for what the list's box holds; an empty box ends it. */
  async #searchSessions(query: string): Promise<void> {
    const asked = ++this.#searchAsked
    const backend = this.#backend
    if (query.trim() === '' || backend === undefined) {
      this.#search = undefined
      this.#refresh()
      return
    }
    if (!backend.capabilities.search) {
      this.#search = { query, state: 'unavailable', more: false, matches: [] }
      this.#refresh()
      return
    }
    this.#search = { query, state: 'searching', more: false, matches: this.#search?.matches ?? [] }
    this.#refresh()
    try {
      const found = await backend.searchSessions(query.trim())
      if (asked !== this.#searchAsked) return
      // The words around a match are the person's or the model's: drawn with their hidden characters named.
      this.#search = {
        query,
        state: 'done',
        more: found.hasMore,
        matches: found.matches.filter((match) => !this.#isDeleted(match.sessionId)).map((match) => ({ id: match.sessionId, snippet: showControls(match.snippet.replace(/\s+/g, ' ').trim()) })),
      }
    } catch (error) {
      if (asked !== this.#searchAsked) return
      this.#env.log.warn(`dsh could not search the sessions: ${message(error)}`)
      this.#search = { query, state: 'unavailable', more: false, matches: [] }
    }
    this.#refresh()
  }

  /**
   * A session the page names, as dsh lists it: never one deleted here or in another window (dsh lists those until it
   * next starts). Every session intent goes through this.
   */
  #listed(sessionId: string): SessionSummary | undefined {
    const listed = this.#sessions.get(sessionId)
    if (listed === undefined || this.#isDeleted(sessionId)) {
      this.#env.log.warn(`Not done: ${sessionId} is not one of the agent's sessions.`)
      if (listed !== undefined) {
        // A row this window still shows: deleted in another window. Said, and the list read again.
        this.#notice(words.failedAction('deleted', 'This session was deleted in another window.'))
        void this.reloadSessions()
      }
      return undefined
    }
    return listed
  }

  /**
   * Deleted, here or in another window: what this window last read, and what VS Code's global storage says now (another
   * window may have deleted it since this one last read its list).
   */
  #isDeleted(sessionId: string): boolean {
    return this.#deleted.has(sessionId) || parseIds(this.#env.recall(DELETED_KEY)).includes(sessionId)
  }

  /**
   * Open a session the list shows. One of this folder's opens in the panel; another folder's opens in a new window on
   * its folder, once the person has said so in VS Code's own dialog, and that window opens it (it is remembered as
   * that folder's last session). Never an archived one, which refuses every step until it is restored, nor a
   * subagent's, which dsh opens only through its parent.
   */
  async openListed(sessionId: string): Promise<void> {
    const listed = this.#listed(sessionId)
    if (listed === undefined || listed.parentSessionId !== undefined) return
    if (this.#archived.has(sessionId)) {
      this.#notice(words.failedAction('open', 'That session is archived, and does not run: restore it first, from its actions in the list.'))
      return
    }
    if (this.#inFolder(listed.cwd)) {
      if (sessionId !== this.#controller?.sessionId) await this.#open(sessionId)
      this.#list = { ...this.#list, shown: false }
      this.#search = undefined
      this.#refresh()
      return
    }
    if (listed.cwd === undefined) return
    // Another folder of this workspace: the panel moves there, and opens it (its folder stays its own).
    const root = await this.#workspaceRoot(listed.cwd)
    if (root !== undefined) {
      await this.#env.remember(sessionKey(root), sessionId)
      this.#list = { ...this.#list, shown: false }
      this.#search = undefined
      await this.#env.useFolder(root)
      await this.#leaveFolder()
      return
    }
    const name = showControls(basename(listed.cwd) || listed.cwd)
    const sure = await this.#env.confirm(`Open the folder "${name}" in a new window?`, `${showControls(listed.cwd)}\n\nThe session is another folder's: it opens there, in a window of its own.`, 'Open folder')
    if (!sure) return
    await this.#env.remember(sessionKey(listed.cwd), sessionId)
    await this.#env.openFolderWindow(listed.cwd)
  }

  /** Give a session a title of the person's own. */
  async renameSession(sessionId: string, title: string): Promise<void> {
    const backend = this.#backend
    const words = title.replace(/\s+/g, ' ').trim()
    if (backend === undefined || words === '' || this.#listed(sessionId) === undefined) return
    await backend.renameSession(sessionId, words)
    await this.#loadSessions(backend)
    this.#refresh()
  }

  /**
   * A branch: a new session with a session's history, up to the end of the turn a summary item of the open session
   * closes (`at`), or up to its last finished turn. It is named after the first session's own title (as dsh keeps it,
   * not as the panel shows it), and opens when it is this folder's.
   */
  async branchSession(sessionId: string, at?: string): Promise<void> {
    const backend = this.#backend
    const listed = this.#listed(sessionId)
    if (backend === undefined || listed === undefined || !backend.capabilities.fork) return
    let atSeq: number | undefined
    if (at !== undefined) {
      const controller = this.#controller
      atSeq = controller?.sessionId === sessionId ? turnEndSeq(controller.projection, at) : undefined
      if (atSeq === undefined) {
        this.#notice(words.failedAction('branch', 'Fieldbook could not find where that turn ended: the branch was not made.'))
        return
      }
    }
    const branch = await backend.forkSession(sessionId, atSeq)
    await backend.renameSession(branch, `${(listed.title ?? 'Untitled session').replace(/\s+/g, ' ').trim().slice(0, 180)} (branch)`).catch((error: unknown) => {
      this.#env.log.warn(`The branch keeps its first session's title: ${message(error)}`)
    })
    await this.#loadSessions(backend)
    if (this.#inFolder(listed.cwd) && listed.parentSessionId === undefined) await this.#open(branch)
    this.#refresh()
  }

  /** Sessions being exported now: one editor for each, however often the page asks meanwhile. */
  readonly #exporting = new Set<string>()

  /** "Export as Markdown": the session's whole conversation, read from dsh, in a new editor. */
  async exportSession(sessionId: string): Promise<void> {
    const backend = this.#backend
    const listed = this.#listed(sessionId)
    if (backend === undefined || listed === undefined || this.#exporting.has(sessionId)) return
    this.#exporting.add(sessionId)
    try {
      const events: readonly SessionEvent[] = await backend.readHistory(sessionId)
      let projection = emptyProjection({ sessionId, cwd: listed.cwd })
      projection = project(projection, { kind: 'older', events, hasMore: false })
      const conversation = { ...projection.conversation, title: projection.conversation.title ?? (listed.title === undefined ? undefined : showControls(listed.title)) }
      await this.#env.openDocument(conversationMarkdown(conversation, this.#now()), 'markdown')
    } finally {
      // A click is one export: the page's latch keeps a double click to one, and this the requests that overlap.
      setTimeout(() => this.#exporting.delete(sessionId), EXPORT_PAUSE_MS).unref?.()
    }
  }

  /**
   * Archive a session, or restore it. An archived session does not run, so archiving one that runs stops it, once the
   * person has said so in VS Code's own dialog. The panel leaves an archived session it shows.
   */
  async archiveSession(sessionId: string, archived: boolean): Promise<void> {
    const backend = this.#backend
    const listed = this.#listed(sessionId)
    if (backend === undefined || listed === undefined || !backend.capabilities.archive) return
    const running = listed.running || (this.#controller?.sessionId === sessionId && this.#controller.projection.conversation.running)
    if (archived && running) {
      const stop = await this.#env.confirm('Stop this session and archive it?', 'It is running. An archived session does not run: archiving it stops its turn, its subagents and its background commands.', 'Stop and archive')
      if (!stop) return
    }
    await backend.setArchived(sessionId, archived, { stopActivity: archived && running })
    if (archived && this.#controller?.sessionId === sessionId) this.#leaveSession()
    await this.#loadSessions(backend)
    this.#refresh()
  }

  /**
   * Delete a session (PLAN §4.8), once the person has said so in VS Code's own dialog, which says what happens. dsh
   * never deletes one, so Fieldbook stops it and archives it (which keeps it from running again), and deletes its
   * folder and its projection cache, and its subagents', from its own dsh home. dsh keeps the ID in its archived set,
   * and what it read of the session in memory until it next starts: every window hides the session meanwhile, and
   * refuses anything asked of it.
   */
  async deleteSession(sessionId: string): Promise<void> {
    const backend = this.#backend
    const listed = this.#listed(sessionId)
    if (backend === undefined || listed === undefined || !backend.capabilities.deleteSessions) return
    const title = listed.title === undefined || listed.title.trim() === '' ? 'Untitled session' : showControls(listed.title.replace(/\s+/g, ' ').trim())
    const sure = await this.#env.confirm(
      `Delete "${title}"?`,
      [
        "If it is running, it is stopped first. Its conversation is then deleted from Fieldbook's agent: the session's own files, with its subagents' if it had any. This cannot be undone.",
        'Until the agent next starts, it still holds what it read of the session in memory, and keeps its ID among the archived sessions; Fieldbook hides it in every window meanwhile.',
        "Its checkpoints go too, so its turns can no longer be undone. What stays: the files it changed in your folder, as they are; copies of them in the checkpoints of other sessions' turns in the same folder, until those are deleted or pruned; and long command outputs the agent set aside in the temporary folder, until the agent clears them.",
      ].join('\n\n'),
      'Delete',
    )
    if (!sure) return
    // What dsh says now, not what this window last read: another window may have restored it, or started it.
    await this.#loadSessions(backend)
    const all = withDescendants(sessionId, this.#sessions.values())
    await backend.setArchived(sessionId, true, { stopActivity: true })
    if (all.includes(this.#controller?.sessionId ?? '')) this.#leaveSession()
    try {
      for (const id of all) {
        // Remembered before its files go: a window started meanwhile hides it, whatever happens next.
        await this.#markDeleted(id)
        await backend.deleteSessionFiles(id)
      }
      // Its checkpoints (undo's snapshots of its turns) go with it: asked again until the agent has done it.
      if (backend.capabilities.checkpoints) await this.#forget(backend, all)
    } finally {
      await this.#loadSessions(backend)
      if (this.#search !== undefined) this.#search = { ...this.#search, matches: this.#search.matches.filter((match) => !this.#deleted.has(match.id)) }
      this.#refresh()
    }
  }

  // --- What each turn changed: the checkpoints, Review, Undo (PLAN §4.6) ---

  /**
   * The folder's first snapshot, taken in the background: while it is, the panel says so (a turn begun meanwhile is
   * covered late), asking again every few seconds until it is done.
   */
  async #prepare(backend: AgentBackend, folder: string): Promise<void> {
    for (let round = 0; !this.#disposed && this.#backend === backend; round += 1) {
      const state = await backend.prepareCheckpoints(folder)
      if (state !== 'preparing') break
      if (!this.#notices.has('checkpoints-preparing')) this.#notice({ id: 'checkpoints-preparing', tone: 'info', text: PREPARING_TEXT, actions: [] })
      await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 2000 + round * 500)).unref?.())
    }
    if (this.#notices.delete('checkpoints-preparing')) this.#refresh()
  }

  /** Forgets of deleted sessions' checkpoints the agent has not taken yet: asked again until it does. */
  async #forget(backend: AgentBackend, ids: readonly string[]): Promise<void> {
    const waiting = [...new Set([...parseIds(this.#env.recall(FORGET_KEY)), ...ids])]
    if (waiting.length === 0) return
    try {
      await backend.forgetCheckpoints(waiting)
      await this.#env.remember(FORGET_KEY, undefined)
      if (this.#notices.delete('checkpoints-forget')) this.#refresh()
    } catch (error) {
      this.#env.log.warn(`The deleted sessions' checkpoints were not deleted yet: ${message(error)}`)
      await this.#env.remember(FORGET_KEY, JSON.stringify(waiting.slice(-1000)))
      this.#notice({ id: 'checkpoints-forget', tone: 'warning', text: "The agent did not delete the deleted session's checkpoints yet: Fieldbook asks again each time it connects.", actions: [] })
    }
  }

  /**
   * Ask the agent for the open session's checkpoints again when a turn of it has ended (its last summary item, or
   * whether it runs, changed): once now, then each second while the last turn's end has none yet, a minute at most.
   */
  #watchCheckpoints(): void {
    const controller = this.#controller
    if (controller === undefined || this.#backend?.capabilities.checkpoints !== true) return
    const conversation = controller.projection.conversation
    const lastSummary = conversation.items.findLast((item) => item.kind === 'summary')?.id ?? ''
    const key = `${conversation.sessionId}\0${lastSummary}\0${conversation.running}`
    if (key === this.#checkpointsAskedFor) return
    this.#checkpointsAskedFor = key
    this.#checkpointPolls = 0
    this.#askCheckpointsIn(150)
  }

  #askCheckpointsIn(ms: number): void {
    clearTimeout(this.#checkpointTimer)
    this.#checkpointTimer = setTimeout(() => void this.#loadCheckpoints(), ms)
    this.#checkpointTimer.unref?.()
  }

  /** The folder the open session's checkpoints are of: its own, as dsh names it (its real path). */
  #checkpointFolder(): string | undefined {
    return this.#controller?.projection.conversation.cwd ?? this.#folderReal ?? this.#sessionFolder
  }

  async #loadCheckpoints(): Promise<void> {
    const controller = this.#controller
    const backend = this.#backend
    const folder = this.#checkpointFolder()
    if (controller === undefined || backend === undefined || folder === undefined || this.#disposed) return
    const sessionId = controller.sessionId
    let answer: Awaited<ReturnType<AgentBackend['turnCheckpoints']>>
    try {
      answer = await backend.turnCheckpoints(folder, sessionId)
    } catch (error) {
      this.#env.log.warn(`The checkpoints of this session could not be read: ${message(error)}`)
      return
    }
    await this.#readMaxFileMB()
    if (this.#controller?.sessionId !== sessionId) return
    this.#checkpoints = { sessionId, availability: answer.availability, turns: answer.turns }
    // The last turn's end has no checkpoint yet (its snapshot is being taken): asked again in a second.
    const conversation = controller.projection.conversation
    const last = conversation.items.findLast((item) => item.kind === 'summary')?.turn
    const record = last === undefined ? undefined : answer.turns.findLast((turn) => turn.turn === last)
    // A record not there yet: asked for a minute. One whose end's snapshot is being taken (it may take minutes):
    // asked for as long as it is, less often as time goes on.
    const missing = answer.availability.available && last !== undefined && !conversation.running && record === undefined
    const taking = answer.availability.available && answer.turns.some((turn) => turn.state === 'running') && !conversation.running
    if ((missing && this.#checkpointPolls < 60) || taking) {
      this.#checkpointPolls += 1
      this.#askCheckpointsIn(Math.min(5000, 1000 + this.#checkpointPolls * 100))
    }
    this.#refresh()
  }

  /** config.json's size limit for snapshots, in MB, for the words that name it. */
  #maxFileMB = DEFAULT_CHECKPOINT_SETTINGS.maxFileBytes / (1024 * 1024)

  async #readMaxFileMB(): Promise<void> {
    if (this.#paths === undefined) return
    const config = await loadConfig(this.#paths.configJson).catch(() => undefined)
    const mb = config?.checkpoints?.maxFileMB
    this.#maxFileMB = mb ?? DEFAULT_CHECKPOINT_SETTINGS.maxFileBytes / (1024 * 1024)
  }

  #checkpointsView(): CheckpointsView | undefined {
    const known = this.#checkpoints
    if (known === undefined || known.sessionId !== this.#controller?.sessionId) return undefined
    return checkpointsView(known.availability, known.turns, (turn) => this.#summaryBefore(turn) !== undefined, this.#maxFileMB)
  }

  /** The summary item of the open session's turn before this one, which a branch before this turn starts from. */
  #summaryBefore(turn: number): string | undefined {
    const projection = this.#controller?.projection
    if (projection === undefined) return undefined
    const previous = projection.conversation.items.findLast((item) => item.kind === 'summary' && item.turn !== undefined && item.turn < turn)
    return previous !== undefined && turnEndSeq(projection, previous.id) !== undefined ? previous.id : undefined
  }

  /** A turn's checkpoint, with both snapshots; a notice says why there is none. */
  #doneTurn(turn: number): TurnCheckpoint | undefined {
    const record = this.#checkpoints?.sessionId === this.#controller?.sessionId ? this.#checkpoints?.turns.findLast((candidate) => candidate.turn === turn) : undefined
    if (record?.state === 'done') return record
    this.#notice({ id: 'checkpoint', tone: 'info', text: record?.state === 'running' ? 'The snapshot of that turn\'s end is still being taken. Try again in a moment.' : 'That turn has no checkpoint, so its changes cannot be shown or undone.', actions: [] })
    return undefined
  }

  /** A file of the folder for VS Code's diff editors: before the turn (from the agent), and as it is now. */
  async #reviewFile(folder: string, sessionId: string, turn: number, path: string): Promise<ReviewFile> {
    const live = join(folder, ...path.split('/'))
    const backend = this.#backend
    const before = async (): Promise<Uint8Array | undefined> => (backend === undefined ? undefined : backend.checkpointFile(folder, sessionId, turn, path))
    // The right side is the file itself only when it is a file of the folder, reached through no link: a link, or a
    // folder on the way that is one, would open (editable, under this file's name) whatever it leads to.
    let status
    try {
      status = await lstat(live)
    } catch {
      return { path: live, label: shownPath(path), exists: false, before }
    }
    // Both sides real paths: on Windows the folder VS Code names may be spelt otherwise (an 8.3 short name, a drive
    // letter in lower case) than Windows names it.
    const realFolder = (await realPathOf(folder)) ?? folder
    const throughLink = status.isSymbolicLink() || (await realPathOf(dirname(live))) !== join(realFolder, ...path.split('/').slice(0, -1))
    if (throughLink) {
      const where = status.isSymbolicLink() ? await readlink(live).catch(() => undefined) : undefined
      const note = where === undefined ? 'This file is reached through a link now: Fieldbook does not open where it leads.' : `This is a link now, to ${showControls(where)}: Fieldbook does not open where it leads.`
      return { path: live, label: shownPath(path), exists: false, before, note }
    }
    return { path: live, label: shownPath(path), exists: true, before }
  }

  /** Review: what a turn changed, in VS Code's multi-file diff editor, before it on the left and the live files on the right. */
  async reviewTurn(turn: number): Promise<void> {
    const controller = this.#controller
    const folder = this.#checkpointFolder()
    const record = this.#doneTurn(turn)
    if (controller === undefined || folder === undefined || record === undefined) return
    if (record.filesTotal === 0) {
      this.#notice({ id: 'checkpoint', tone: 'info', text: 'That turn changed no files.', actions: [] })
      return
    }
    const files = await Promise.all(record.files.filter((file) => isSafeRelative(file.path)).map((file) => this.#reviewFile(folder, controller.sessionId, turn, file.path)))
    const shown = record.filesTotal > files.length ? ` (the first ${files.length})` : ''
    await this.#env.showChanges(`Turn ${turn}: ${changedText(record)}${shown}`, files)
  }

  /** The file a turn's summary lists at `index`: before the turn, and now. */
  async #diffChanged(turn: number, index: number): Promise<void> {
    const controller = this.#controller
    const folder = this.#checkpointFolder()
    const record = this.#doneTurn(turn)
    const file = record?.files[index]
    if (controller === undefined || folder === undefined || file === undefined || !isSafeRelative(file.path)) return
    await this.#env.showDiff(`${shownPath(file.path)} (before turn ${turn} ↔ now)`, await this.#reviewFile(folder, controller.sessionId, turn, file.path))
  }

  /** An edit card's "Diff": the file its call changed, before the call's turn and now. */
  async #diffEdit(itemId: string): Promise<void> {
    const controller = this.#controller
    const folder = this.#checkpointFolder()
    const item = controller?.projection.conversation.items.find((candidate) => candidate.id === itemId)
    if (controller === undefined || folder === undefined || item?.kind !== 'tool' || item.detail.tool !== 'edit' || item.turn === undefined) return
    const path = item.detail.path
    const inside = [folder, this.#folderReal, this.#sessionFolder].flatMap((base) => {
      if (base === undefined || !isAbsolute(path)) return []
      const relativePath = relative(base, path).split(sep).join('/')
      return isSafeRelative(relativePath) ? [relativePath] : []
    })[0]
    if (inside === undefined) {
      this.#notice({ id: 'checkpoint', tone: 'info', text: 'That file is outside the session\'s folder: checkpoints cover only the folder.', actions: [] })
      return
    }
    if (this.#doneTurn(item.turn) === undefined) return
    await this.#env.showDiff(`${shownPath(inside)} (before turn ${item.turn} ↔ now)`, await this.#reviewFile(folder, controller.sessionId, item.turn, inside))
  }

  /** "Fieldbook: Review Changes": the last turn of the open session that changed files. */
  async reviewLast(): Promise<void> {
    const last = this.#checkpoints?.turns.findLast((record) => record.state === 'done' && record.filesTotal > 0)
    if (last === undefined) {
      this.#notice({ id: 'checkpoint', tone: 'info', text: 'No turn of this session has changes to review.', actions: [] })
      return
    }
    await this.reviewTurn(last.turn)
  }

  /** "Fieldbook: Undo Last Turn": the last turn of the open session that changed files and was not undone. */
  async undoLast(): Promise<void> {
    const last = this.#checkpoints?.turns.findLast((record) => record.state === 'done' && record.filesTotal > 0)
    if (last === undefined || last.undoneAt !== null) {
      this.#notice({ id: 'checkpoint', tone: 'info', text: last === undefined ? 'No turn of this session has changes to undo.' : 'The last turn that changed files was undone already.', actions: [] })
      return
    }
    await this.undoTurn(last.turn, false)
  }

  /**
   * Undo: put back the files a turn changed as they were before it, and remove the files it made, once VS Code's own
   * dialog has said what will happen (files changed since named first). Files another session may have changed are
   * left unless ticked in VS Code's own list. With `branch`, a new session then starts from the conversation before the
   * turn; without, the next message tells the agent what was undone.
   */
  async undoTurn(turn: number, branch: boolean): Promise<void> {
    const controller = this.#controller
    const backend = this.#backend
    const folder = this.#checkpointFolder()
    if (controller === undefined || backend === undefined || folder === undefined) return
    const sessionId = controller.sessionId
    const key = `${sessionId}:${turn}`
    if (this.#undoing.has(key) || this.#doneTurn(turn) === undefined) return
    this.#undoing.add(key)
    try {
      if (controller.projection.conversation.running) {
        this.#notice({ id: 'checkpoint', tone: 'info', text: 'Undo waits until the turn running now has ended: a command could change a file while it is put back.', actions: [] })
        return
      }
      const plan = await backend.undoPlan(folder, sessionId, turn)
      const undecided = undecidedEntries(plan)
      let ticked = new Set<string>()
      if (undecided.length > 0) {
        const picks = await this.#env.pickMany(
          `Undo turn ${turn}: files it may not have changed`,
          'Another session ran in this folder meanwhile. Tick the files to put back too; the others stay as they are.',
          undecided.map((entry) => ({ label: noIcons(shownPath(entry.path)), description: undecidedReason(entry) })),
        )
        if (picks === undefined) return
        ticked = new Set(picks.flatMap((index) => undecided[index]?.path ?? []))
        if (ticked.size > MAX_UNDO_PATHS) {
          this.#notice({ id: 'checkpoint', tone: 'info', text: `Undo takes at most ${MAX_UNDO_PATHS} ticked files at once; ${ticked.size} were ticked. Nothing was undone.`, actions: [] })
          return
        }
      }
      const chosen = plan.entries.filter((entry) => entry.owner === 'turn' || ticked.has(entry.path))
      const dialog = undoDialog(plan, ticked, { branch, maxFileMB: this.#maxFileMB })
      if (chosen.length === 0) {
        this.#notice({ id: 'checkpoint', tone: 'info', text: `${dialog.message} ${dialog.detail.split('\n\n')[0] ?? ''}`.trim(), actions: [] })
        return
      }
      if (!(await this.#env.confirm(dialog.message, dialog.detail, branch ? 'Undo and branch' : 'Undo'))) return
      const outcome = await backend.undoTurn(folder, sessionId, turn, plan.token, [...ticked])
      if (outcome.failed.length > 0) {
        const failures = outcome.failed.slice(0, 5).map((failure) => `${shownPath(failure.path)}: ${showControls(failure.why)}`)
        this.#notice({ id: 'checkpoint', tone: 'warning', text: `Undo could not put back ${outcome.failed.length === 1 ? 'a file' : `${outcome.failed.length} files`}: ${failures.join(' ')}`, actions: [{ id: 'showLog', label: 'Show log' }] })
        this.#env.log.warn(`Undo of turn ${turn}: ${outcome.failed.map((failure) => `${JSON.stringify(failure.path)}: ${failure.why}`).join('; ')}`)
      } else {
        this.#notices.delete('checkpoint')
      }
      await this.#loadCheckpoints()
      if (branch) {
        const at = this.#summaryBefore(turn)
        if (at !== undefined) await this.branchSession(sessionId, at)
        return
      }
      const note = undoNote(turn, outcome)
      if (note !== undefined) this.#undoNotes.set(sessionId, [...(this.#undoNotes.get(sessionId) ?? []), note])
    } catch (error) {
      // The agent refused (nothing was written), or its answer was lost (the undo may have run to its end without it).
      const refused = error instanceof CheckpointRequestError && error.code !== 'not-running'
      const text = refused ? `Nothing was undone: ${showControls(message(error))}` : `Fieldbook lost the agent's answer, so the files may have been undone or not: look with Review before you undo again. (${showControls(message(error))})`
      this.#notice({ id: 'checkpoint', tone: 'warning', text, actions: [] })
      if (!refused) await this.#loadCheckpoints()
    } finally {
      this.#undoing.delete(key)
    }
  }

  /** A plan of the open conversation, as a Markdown document of its own: the host's copy, made inert. */
  async #openPlan(itemId: string): Promise<void> {
    const item = this.#controller?.projection.conversation.items.find((candidate) => candidate.id === itemId)
    if (item?.kind !== 'plan' || this.#exporting.has(itemId)) return
    // One editor per click, as for an export.
    this.#exporting.add(itemId)
    try {
      await this.#env.openDocument(planDocument(item.markdown), 'markdown')
    } finally {
      setTimeout(() => this.#exporting.delete(itemId), EXPORT_PAUSE_MS).unref?.()
    }
  }

  /**
   * "Fieldbook: Reopen Last Session": the session this window had open before the one it shows; with none, the one
   * this folder last had. Only one dsh lists, of this folder, neither archived nor deleted.
   */
  async reopenLastSession(): Promise<void> {
    await this.start()
    const backend = this.#backend
    if (backend !== undefined && backend.state.kind === 'ready') await this.#loadSessions(backend)
    const folder = this.#env.folder()
    const previous = this.#previous
    const target = previous !== undefined && previous !== this.#controller?.sessionId && this.#sessions.has(previous) ? previous : folder.kind === 'ok' ? this.#lastSession(folder.path) : undefined
    if (target === undefined || target === this.#controller?.sessionId) {
      this.#notice(words.failedAction('reopen', 'There is no other session of this folder to reopen.'))
      return
    }
    await this.openListed(target)
  }

  /**
   * The open session is archived (another window archived it): the panel leaves it, and says so with Restore. An
   * archived session refuses every step.
   */
  #leaveIfArchived(): boolean {
    const open = this.#controller?.sessionId
    if (open === undefined || !this.#archived.has(open)) return false
    this.#leaveSession()
    this.#notice(words.sessionArchived(open))
    return true
  }

  /** Whether the open session is archived, as dsh says now: it is then left, and the panel says so. */
  async #openSessionArchived(): Promise<boolean> {
    const backend = this.#backend
    if (backend === undefined || !backend.capabilities.archive || this.#controller === undefined) return false
    try {
      this.#archived = new Set(await backend.archivedSessions())
    } catch (error) {
      this.#env.log.warn(`Could not read which sessions are archived: ${message(error)}`)
      return false
    }
    const left = this.#leaveIfArchived()
    if (left) this.#refresh()
    return left
  }

  /** A session deleted: hidden from now on, in this window and (through VS Code's global storage) in every other. */
  async #markDeleted(sessionId: string): Promise<void> {
    this.#deleted = new Set([...parseIds(this.#env.recall(DELETED_KEY)), ...this.#deleted, sessionId])
    await this.#env.remember(DELETED_KEY, JSON.stringify([...this.#deleted]))
  }

  /** The panel leaves the session it shows (archived or deleted): it shows a new one, not started yet. */
  #leaveSession(): void {
    this.#checkpoints = undefined
    this.#controller?.close()
    this.#controller = undefined
    this.#sessionFolder = undefined
    const folder = this.#env.folder()
    if (folder.kind === 'ok') void this.#env.remember(sessionKey(folder.path), undefined)
  }

  /** Change, take back, or steer into the running turn, a message that waits: only one the conversation shows waiting. */
  async #updateQueued(id: string, how: 'edit' | 'remove' | 'steer', text?: string): Promise<void> {
    const controller = this.#controller
    const queued = controller?.projection.conversation.queued.find((message) => message.id === id)
    if (controller === undefined || queued === undefined) {
      this.#env.log.warn(`The message ${id} no longer waits: it was not changed.`)
      this.#notice(words.failedAction('queue', 'That message no longer waits: the agent took it, or it was taken back. Nothing was changed.'))
      if (how === 'edit' && text !== undefined) this.#giveBack(text)
      return
    }
    // Changing or steering a waiting message hands the agent work: not while the session is in a Full access the
    // settings no longer offer. Taking one back is always allowed.
    if (how !== 'remove' && this.#fullAccessRefused(controller, how === 'edit' ? text : undefined)) return
    if (how === 'edit') {
      const content = text === undefined ? undefined : editedQueued(controller.projection, id, text)
      if (content === undefined) {
        this.#notice(words.failedAction('queue', 'That message can be taken back, not changed: it carries a picture.'))
        return
      }
      try {
        await controller.updateQueue(id, { kind: 'edit', content })
      } catch (error) {
        // dsh did not make the change (the agent took the message as it was, say): the words go back to the box.
        if (text !== undefined) this.#giveBack(text)
        throw error
      }
    } else if (how === 'remove') {
      await controller.updateQueue(id, { kind: 'remove' })
    } else {
      if (queued.steering) return
      await controller.updateQueue(id, { kind: 'steer' })
    }
  }

  /** A new session in the folder; the one open stays as it is in the agent. */
  async newSession(mode?: Mode, thinking?: boolean): Promise<void> {
    await this.start()
    const settings = this.#env.settings()
    const chosen = mode ?? settings.defaultMode
    if (!(await this.#acceptMode(chosen, true))) return
    await this.#create(chosen, thinking ?? settings.thinking, 'agent')
  }

  /** A chat in the folder: a session with no tools (PLAN §4.7). Its mode is read-only, though it has nothing to use it on. */
  async newChat(thinking?: boolean): Promise<SessionController | undefined> {
    await this.start()
    return this.#create('askBeforeEdits', thinking ?? this.#env.settings().thinking, 'chat')
  }

  /**
   * "Explain" on a selection: a new chat holding that selection, exactly as selected, and nothing else (not the open
   * file, nor the chips the panel offers). Only a selection in a file of this folder.
   */
  async explain(): Promise<void> {
    const selected = this.#env.activeSelection()
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') {
      await this.start()
      return
    }
    if (selected === undefined || selected.text.trim() === '') {
      this.#notice(words.failedAction('explain', 'Select the code to explain first, in a file of this folder.'))
      return
    }
    const inside = await underFolder(selected.path, folder.path)
    if (inside === undefined) {
      this.#notice(words.failedAction('explain', `Fieldbook explains code from this folder's files: ${showControls(selected.path)} is not one.`))
      return
    }
    const controller = await this.newChat()
    if (controller === undefined) return
    const chip = { kind: 'selection', path: relative(folder.path, inside), lines: selected.lines, text: selected.text, language: selected.language } as const
    await controller.send(promptParts(EXPLAIN_PROMPT, [chip]), 'queue')
    this.#refresh()
  }

  /**
   * Make an always-allow rule of the approval an item shows, and allow it (PLAN §4.5, A13): only for an approval the
   * host offers a rule for (an edit or write by the file tools, in "Ask before edits", to one plain file of the folder
   * that other programs do not run), as the file is on disk now, and only once the person has made the rule in VS
   * Code's own dialog. The page's button only asks for that dialog.
   */
  async alwaysAllow(itemId: string): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    const conversation = controller.projection.conversation
    const item = conversation.items.find((candidate): candidate is ApprovalItem => candidate.kind === 'approval' && candidate.id === itemId)
    if (item === undefined || !item.answerable || isChat(conversation.preset) || !ruleCandidate(item, conversation.mode) || item.path === undefined || conversation.cwd === undefined) {
      this.#env.log.warn(`No rule was made of ${itemId}: it is not a change Fieldbook makes rules of, or it no longer waits.`)
      this.#notice(words.failedAction('rule', 'Fieldbook makes a rule only of a change the file tools ask to make to one file of this folder, in "Ask before edits", while it waits.'))
      return
    }
    if (this.#ruling.has(itemId)) return
    this.#ruling.add(itemId)
    try {
      const target = await ruleTarget(item.path, conversation.cwd, this.#env.storagePath())
      if ('refused' in target) {
        this.#notice(words.failedAction('rule', `No rule was made: ${target.refused}. The change still waits for your answer.`))
        return
      }
      const dialog = ruleConfirmation(target)
      if (!(await this.#env.confirm(dialog.message, dialog.detail, dialog.action))) return
      const rules = parseRules(this.#env.recall(RULES_KEY))
      if (!covers(rules, target)) await this.#env.remember(RULES_KEY, serializeRules([...rules, { ...target, created: this.#now() }]))
      this.#env.log.info(`Always-allow rule made: ${target.path} in ${target.folder}.`)
      if (!(await controller.answerApproval(itemId, 'allow-once'))) this.#env.log.warn(`The approval ${itemId} can no longer be answered here; the rule stays.`)
    } finally {
      this.#ruling.delete(itemId)
    }
  }

  /**
   * Answer, as the person's rules say, the approvals of the open session that wait: each looked at once, on disk, and
   * answered only if it still waits, the session is still in "Ask before edits", and a rule covers its file.
   */
  #applyRules(): void {
    const controller = this.#controller
    const conversation = controller?.projection.conversation
    if (controller === undefined || conversation === undefined || conversation.mode !== 'askBeforeEdits' || conversation.cwd === undefined || isChat(conversation.preset)) return
    const saved = this.#env.recall(RULES_KEY)
    if (saved === undefined || parseRules(saved).length === 0) return
    const cwd = conversation.cwd
    for (const item of conversation.items) {
      if (item.kind !== 'approval' || !item.answerable || item.callId === undefined || item.path === undefined || !ruleCandidate(item, conversation.mode)) continue
      const key = `${controller.sessionId}\n${item.id}\n${item.path}\n${saved.length}`
      // A call a rule has answered once is never answered by one again: a second question about it (Fieldbook's guard,
      // asking after dsh's sandbox did) is the person's.
      if (this.#ruleLooked.has(key) || this.#ruling.has(item.id) || this.#ruleAnswered.has(byRuleKey(controller.sessionId, item.callId)) || parseIds(this.#env.recall(BY_RULE_KEY)).includes(byRuleKey(controller.sessionId, item.callId))) continue
      this.#ruleLooked.add(key)
      const { id, path, callId } = item
      const check = (async () => {
        const target = await ruleTarget(path, cwd, this.#env.storagePath())
        if ('refused' in target || !covers(parseRules(this.#env.recall(RULES_KEY)), target)) return
        // Looked at again now that the disk was: the same session, the same call, still waiting, still asking.
        const now = this.#controller === controller ? controller.projection.conversation : undefined
        const current = now?.items.find((candidate): candidate is ApprovalItem => candidate.kind === 'approval' && candidate.id === id)
        if (now === undefined || current === undefined || !current.answerable || current.path !== path || !ruleCandidate(current, now.mode)) return
        if (this.#ruleAnswered.has(byRuleKey(controller.sessionId, callId))) return
        this.#ruleAnswered.add(byRuleKey(controller.sessionId, callId))
        await this.#rememberByRule(controller.sessionId, callId)
        if (await controller.answerApproval(id, 'allow-once')) this.#env.log.info(`Allowed by your rule: ${target.path} in ${target.folder}.`)
      })()
        .catch((error: unknown) => this.#env.log.warn(`An always-allow rule could not be applied: ${message(error)}`))
        .finally(() => this.#ruleChecks.delete(check))
      this.#ruleChecks.add(check)
    }
  }

  /** The looks at the disk for a rule that have not ended yet. */
  readonly #ruleChecks = new Set<Promise<void>>()

  /** Once every look at the disk for a rule begun so far has ended (and answered, where a rule covers the change). */
  async rulesChecked(): Promise<void> {
    while (this.#ruleChecks.size > 0) await Promise.all([...this.#ruleChecks])
  }

  /** An approval a rule answered, remembered (VS Code's global storage) so that the transcript says so later too. */
  async #rememberByRule(sessionId: string, callId: string): Promise<void> {
    const known = parseIds(this.#env.recall(BY_RULE_KEY))
    await this.#env.remember(BY_RULE_KEY, JSON.stringify([...known.filter((key) => key !== byRuleKey(sessionId, callId)), byRuleKey(sessionId, callId)].slice(-500)))
  }

  /**
   * "Fieldbook: Manage Always-Allow Rules": VS Code's own list of the rules, to tick the ones to remove. Removing
   * narrows what the agent may do, so it asks nothing more.
   */
  async manageRules(): Promise<void> {
    const rules = parseRules(this.#env.recall(RULES_KEY))
    if (rules.length === 0) {
      this.#notice({ id: 'rules', tone: 'info', text: 'You have no always-allow rules. One is made from a change the agent asks to make in "Ask before edits": "Always allow this file…" on its card.', actions: [] })
      return
    }
    const picked = await this.#env.pickMany(
      'Fieldbook: your always-allow rules',
      `Tick the rules to remove (${rules.length} of at most ${MAX_RULES}). Each lets the agent change one file without asking, in "Ask before edits".`,
      rules.map((rule) => {
        const shown = ruleLabel(rule)
        return { label: noIcons(shown.label), description: noIcons(shown.description) }
      }),
    )
    if (picked === undefined || picked.length === 0) return
    const gone = rules.filter((_rule, index) => picked.includes(index))
    // The list as it is now (another window may have changed it), less the ones ticked.
    const kept = parseRules(this.#env.recall(RULES_KEY)).filter((rule) => !gone.some((other) => other.folder === rule.folder && other.path === rule.path))
    await this.#env.remember(RULES_KEY, serializeRules(kept))
    this.#env.log.info(`Always-allow rules removed: ${gone.map((rule) => `${rule.path} in ${rule.folder}`).join('; ')}.`)
    this.#notice({ id: 'rules', tone: 'info', text: `Removed ${gone.length === 1 ? 'one always-allow rule' : `${gone.length} always-allow rules`}.`, actions: [] })
  }

  // --- Web search, per folder (PLAN §3.4) ---

  #webFolders(): string[] {
    return parseWebFolders(this.#env.recall(WEB_FOLDERS_KEY))
  }

  /** The person turned web search on for this folder. */
  #webOn(): boolean {
    const folder = this.#folderReal
    return folder !== undefined && this.#webFolders().includes(folder)
  }

  #agentSettings(): AgentSettings {
    return this.#setup.agentSettings ?? FILE_AGENT_SETTINGS
  }

  /** VS Code's `fieldbook.windows` settings changed: the agent's copy follows (#syncStopOlderCommands). */
  windowsSettingsChanged(): void {
    void this.#syncStopOlderCommands()
  }

  /**
   * Windows: the settings fieldbook.windows.stopOlderCommandsOnNewSession and fieldbook.windows.unwatchedFolders written where the agent reads them (the state
   * folder's windows-settings.json) where that says otherwise: when the setting changes, and when the agent is ready.
   * The VS Code setting wins over a hand edit there. Nothing elsewhere: it has no effect on Linux or macOS.
   */
  async #syncStopOlderCommands(): Promise<void> {
    const paths = this.#paths
    const settings = this.#agentSettings()
    if ((this.#env.platform ?? process.platform) !== 'win32' || paths === undefined || settings.setStopOlderCommands === undefined) return
    const wanted = this.#env.settings().stopOlderCommandsOnNewSession === true
    try {
      if ((await settings.stopOlderCommands?.(paths)) !== wanted) await settings.setStopOlderCommands(paths, wanted)
    } catch (error) {
      this.#env.log.warn(`Could not write the setting fieldbook.windows.stopOlderCommandsOnNewSession to Fieldbook's configuration: ${message(error)}`)
    }
    if (settings.setUnwatchedFolders === undefined) return
    const mode = this.#env.settings().unwatchedFolders === 'renewAfterTurns' ? 'renewAfterTurns' : 'renewBeforeCommands'
    try {
      if ((await settings.unwatchedFolders?.(paths)) !== mode) await settings.setUnwatchedFolders(paths, mode)
    } catch (error) {
      this.#env.log.warn(`Could not write the setting fieldbook.windows.unwatchedFolders to Fieldbook's configuration: ${message(error)}`)
    }
  }

  /** config.json's options.webSearch, read again. */
  async #readAgentWeb(): Promise<void> {
    const paths = this.#paths
    if (paths === undefined) return
    const before = this.#agentWeb
    this.#agentWeb = await this.#agentSettings()
      .webSearch(paths)
      .catch(() => undefined)
    if (before !== this.#agentWeb) this.#refresh()
  }

  /**
   * Turn web search on or off for new sessions in this folder. On is asked first in VS Code's own dialog, which says
   * what it allows; it turns Fieldbook's agent's web tools on too, when they are off, and restarts the agent to load
   * them when nothing runs. Off needs no dialog; with no folder left that has it on, the agent's web tools go off too.
   */
  async setWebSearch(on: boolean): Promise<void> {
    await this.start()
    const folder = this.#folderReal
    const paths = this.#paths
    if (folder === undefined || paths === undefined || this.#blocker !== undefined) return
    const settings = this.#agentSettings()
    const agentOn = await settings.webSearch(paths)
    this.#agentWeb = agentOn
    if (on) {
      if (this.#webOn() && agentOn) return
      const network = await settings.commandsNetwork(paths).catch(() => undefined)
      // No sandbox script: commands reach the network whatever the setting says.
      const reach: CommandsReach =
        this.#sandboxed === false || network === 'allow'
          ? 'network'
          : this.#sandboxed !== true || network === undefined
            ? 'unknown'
            : network === 'ask'
              ? 'no-network'
              : network
      const dialog = webSearchDialog(folder, !agentOn, reach)
      const chosen = await this.#env.choose(dialog.message, dialog.detail, dialog.actions)
      if (chosen === undefined) return
      await this.#env.remember(WEB_FOLDERS_KEY, JSON.stringify([...this.#webFolders().filter((other) => other !== folder), folder]))
      const quiet = parseWebFolders(this.#env.recall(WEB_NO_ASK_KEY)).filter((other) => other !== folder)
      await this.#env.remember(WEB_NO_ASK_KEY, JSON.stringify(chosen === 1 ? [...quiet, folder] : quiet))
      this.#env.log.info(`Web search turned on for ${folder}, ${chosen === 1 ? 'searching without asking' : 'asking before each search'}.`)
      if (!agentOn) {
        await settings.setWebSearch(paths, true)
        this.#agentWeb = true
        this.#restartPending = true
        await this.restartAgent()
      }
      void this.#monitor?.refreshStatus()
    } else {
      await this.#env.remember(WEB_FOLDERS_KEY, JSON.stringify(this.#webFolders().filter((other) => other !== folder)))
      await this.#env.remember(WEB_NO_ASK_KEY, JSON.stringify(parseWebFolders(this.#env.recall(WEB_NO_ASK_KEY)).filter((other) => other !== folder)))
      this.#env.log.info(`Web search turned off for ${folder}.`)
      if (this.#webFolders().length === 0 && agentOn) {
        await settings.setWebSearch(paths, false)
        this.#agentWeb = false
        this.#restartPending = true
        await this.restartAgent()
      }
    }
    this.#refresh()
  }

  /**
   * Restart Fieldbook's agent so that it loads what config.json says now: only when nothing runs, here or in another
   * window (the agent refuses otherwise, and the panel says so, with the button to try again).
   */
  async restartAgent(): Promise<void> {
    const paths = this.#paths
    if (paths === undefined) return
    let answer: 'stopped' | 'busy'
    try {
      answer = await this.#agentSettings().restart(paths)
    } catch (error) {
      this.#env.log.warn(`The agent could not be restarted: ${message(error)}`)
      this.#notice({ id: 'restart-agent', tone: 'warning', text: `Fieldbook's agent could not be restarted: ${showControls(message(error))}`, actions: [{ id: 'restartAgent', label: 'Try again' }] })
      return
    }
    if (answer === 'busy') {
      this.#notice({ id: 'restart-agent', tone: 'info', text: BUSY_TEXT, actions: [{ id: 'restartAgent', label: 'Restart the agent' }] })
      return
    }
    this.#notices.delete('restart-agent')
    this.#restartPending = false
    // The connection finds the agent gone, and starts it again.
    this.#backend?.retry()
    this.#refresh()
  }

  /** Web search for this folder, for the panel. */
  #webSearchView(): WebSearchView | undefined {
    const folder = this.#folderReal
    if (folder === undefined || this.#blocker !== undefined) return undefined
    const ask = !parseWebFolders(this.#env.recall(WEB_NO_ASK_KEY)).includes(folder)
    // The open agent session's own tools, fixed when it began: by its preset, and whether the agent loads them.
    const conversation = this.#controller?.projection.conversation
    const session: WebSearchView['session'] =
      conversation === undefined || isChat(conversation.preset) ? undefined : !hasWebTools(conversation.preset) ? 'off' : this.#agentWeb === true && !this.#restartPending ? 'on' : 'not-loaded'
    const view = (on: boolean, state: WebSearchView['state']): WebSearchView => ({ on, state, ask, ...(session === undefined ? {} : { session }) })
    if (!this.#webOn()) return view(false, 'ready')
    // Not known to be on (config.json off, or not read): new sessions get no web tools, and the switch says so.
    if (this.#agentWeb !== true) return view(false, 'agent-off')
    if (this.#restartPending) return view(true, 'restart')
    if (this.#monitor?.status?.web.enabled === false) return view(true, 'no-scope')
    return view(true, 'ready')
  }

  /** Web asks of the open session answered for the person, by session and call: once each. */
  readonly #webAnswered = new Set<string>()

  /**
   * In a folder whose person chose "search without asking", answer each web search or page of the open session that
   * Fieldbook's guard asks about: once, while it waits, and only for a tool that reaches an MCP server. Remembered,
   * so that its card says so.
   */
  #applyWebChoice(): void {
    const controller = this.#controller
    const conversation = controller?.projection.conversation
    const folder = this.#folderReal
    if (controller === undefined || conversation === undefined || folder === undefined || isChat(conversation.preset)) return
    if (conversation.cwd !== folder || !this.#webOn() || !parseWebFolders(this.#env.recall(WEB_NO_ASK_KEY)).includes(folder)) return
    for (const item of conversation.items) {
      if (item.kind !== 'approval' || !item.answerable || item.callId === undefined || !isMcpTool(item.toolName)) continue
      const key = byRuleKey(controller.sessionId, item.callId)
      if (this.#webAnswered.has(key)) continue
      this.#webAnswered.add(key)
      const { id } = item
      void (async () => {
        const known = parseIds(this.#env.recall(BY_FOLDER_KEY))
        await this.#env.remember(BY_FOLDER_KEY, JSON.stringify([...known.filter((other) => other !== key), key].slice(-500)))
        if (await controller.answerApproval(id, 'allow-once')) this.#env.log.info(`A web search allowed without asking, as this folder chose: ${item.subject.slice(0, 200)}`)
      })().catch((error: unknown) => this.#env.log.warn(`A web search could not be answered: ${message(error)}`))
    }
  }

  /**
   * What a chat started now costs the session that runs beside it (PLAN §4.9): on a server that keeps one conversation
   * ready (or does not say how many), each switch between the two makes the server read the other's again.
   */
  #chatCost(): string | undefined {
    const open = this.#controller?.sessionId
    const running = [...this.#sessions.values()].some((session) => session.running && session.sessionId !== open && !this.#isDeleted(session.sessionId))
    if (!running) return undefined
    const keptReady = this.#monitor?.status?.conversations.keptReady ?? 1
    if (keptReady > 1) return undefined
    return 'A session is running now, and this server keeps one conversation ready: a chat beside it makes the server read that session\'s conversation again at its next step.'
  }

  /**
   * The one guard on every way this window hands a session work (a message, Continue, Send again, a waiting message
   * changed or steered, a plan's answer): a session in Full access takes none while the person's settings do not offer
   * Full access. It is said, and words typed are given back.
   * @returns whether it was refused.
   */
  #fullAccessRefused(controller: SessionController, text?: string): boolean {
    if (controller.projection.conversation.mode !== 'fullAccess' || this.#env.settings().allowFullAccess) return false
    this.#notice(words.failedAction('send', 'This session is in Full access, which your settings no longer offer: nothing was sent. Choose another mode first.'))
    if (text !== undefined) this.#giveBack(text)
    return true
  }

  /** Sessions being taken out of Full access now: once each. */
  readonly #leavingFullAccess = new Set<string>()

  /**
   * While the person's settings do not offer Full access, every session in it that this window knows of (the open
   * one, and every session dsh's list says is in it) is put back in "Edit this folder" through dsh, and the panel says
   * so. dsh then runs no more of it without the sandbox: a queued message, a goal round, the rest of a running turn.
   */
  async #leaveFullAccessEverywhere(): Promise<void> {
    const backend = this.#backend
    if (backend === undefined || backend.state.kind !== 'ready' || this.#env.settings().allowFullAccess) return
    const open = this.#controller
    const ids = new Set([...this.#sessions.values()].filter((session) => isFullAccess(session) && !this.#isDeleted(session.sessionId)).map((session) => session.sessionId))
    if (open?.projection.conversation.mode === 'fullAccess') ids.add(open.sessionId)
    const moved: string[] = []
    for (const id of ids) {
      if (this.#leavingFullAccess.has(id)) continue
      this.#leavingFullAccess.add(id)
      try {
        if (open?.sessionId === id) await open.setMode('edit')
        else await backend.leaveFullAccess(id)
        moved.push(id)
      } catch (error) {
        this.#env.log.warn(`Could not take ${id} out of Full access: ${message(error)}`)
      } finally {
        this.#leavingFullAccess.delete(id)
      }
    }
    if (moved.length === 0) return
    this.#env.log.info(`Full access is no longer offered: ${moved.join(', ')} put back in "Edit this folder".`)
    this.#notice({
      id: 'full-access-left',
      tone: 'warning',
      text: `Your settings no longer offer Full access: ${moved.length === 1 ? 'a session that was in it is' : `${moved.length} sessions that were in it are`} back in "Edit this folder", with the sandbox.`,
      actions: [],
    })
    await this.#loadSessions(backend)
    this.#refresh()
  }

  /** Change the open session's mode: only to a mode the panel offers, and to Full access only once confirmed. */
  async setMode(mode: Mode): Promise<void> {
    if (this.#controller === undefined) return
    if (isChat(this.#controller.projection.conversation.preset)) {
      this.#notice(words.failedAction('mode', 'A chat has no tools, so it has no mode: start an agent session to let the agent change files or run commands.'))
      return
    }
    if (!(await this.#acceptMode(mode, false))) return
    await this.#controller.setMode(mode)
  }

  /**
   * Turn the open session's thinking on or off: only between turns, since the switch makes the server read the whole
   * conversation again at the next step. dsh records the switch, and the conversation shows it from there.
   */
  async setThinking(on: boolean): Promise<void> {
    const controller = this.#controller
    if (controller === undefined || controller.projection.conversation.thinking === on) return
    if (controller.projection.conversation.running) {
      this.#notice(words.failedAction('thinking', 'Thinking can be changed between turns: wait for this one to end, or stop it.'))
      return
    }
    await controller.setThinking(on)
  }

  /**
   * Whether the host goes ahead with a mode the page asked for: one it offered (Full access only when the person's
   * settings allow it), and Full access only once confirmed in VS Code's own dialog. A page can ask for anything; the
   * host does only what it offered.
   */
  async #acceptMode(mode: Mode, starting: boolean): Promise<boolean> {
    if (!offeredModes(this.#env.settings()).some((option) => option.mode === mode)) {
      this.#env.log.warn(`The panel asked for the mode "${mode}", which Fieldbook does not offer here.`)
      this.#notice(words.failedAction('mode', `Fieldbook does not offer ${MODES[mode]?.label ?? 'that mode'} here.`))
      return false
    }
    if (mode !== 'fullAccess') return true
    const folder = this.#env.folder()
    const dialog = fullAccessConfirmation(folder.kind === 'ok' ? folder.path : undefined, starting)
    return this.#env.confirm(dialog.message, dialog.detail, dialog.action)
  }

  /** A button of a blocker, a notice or the status line; `target` is what it acts on, when it says. */
  async act(action: ActionId, target?: string): Promise<void> {
    const paths = this.#paths
    const home = this.#env.settings().home.trim()
    const env: Record<string, string> = home === '' ? {} : { FIELDBOOK_HOME: home }
    switch (action) {
      case 'install':
        // The first run in the panel, where the extension carries setup: it shows only the steps still needed. Only
        // where the host itself offers it (not installed, not connected, or a token the server refused): a page may
        // send this at any time, and the first run can connect the agent to another server.
        if (this.#setup.spawnSetup !== undefined) {
          if (await this.#mayOpenFirstRun('token-refused')) {
            if (await this.#beginFirstRun()) return
          } else {
            this.#env.log.warn('The panel asked for the first run while Fieldbook is set up and its server accepts its token: nothing was done.')
            return
          }
        }
        this.#env.terminal(
          'Fieldbook setup',
          paths !== undefined && (await this.#commandExists(paths)) ? commandLine(this.#shell, paths.binLink, ['setup']) : notInstalledComment(this.#shell),
          false,
          env,
        )
        return
      case 'update':
        this.#env.terminal('Fieldbook update', paths === undefined ? 'fieldbook update' : commandLine(this.#shell, paths.binLink, ['update']), false, env)
        return
      case 'runDoctor':
        this.runDoctor()
        return
      case 'setUpSandbox':
        await this.#firstRun?.setUpSandbox()
        return
      case 'showSetupDetails':
        if (this.#env.setupDetails !== undefined) this.#env.setupDetails.show()
        else this.#env.showLog()
        return
      case 'openConsole': {
        // The host's own address, for the server the first run is about: the console's, where that server's /health
        // gave it; otherwise a guess at it, made from the server the person named (its name, on its usual place).
        const server = this.#firstRun?.server()
        const address = (server === undefined ? undefined : this.#links.known(server).console) ?? this.#firstRun?.consoleAddress()
        if (address !== undefined) await this.#env.openLink(address)
        return
      }
      case 'changeServer':
        // Only where the host offers it: the server cannot be reached (or the first run is offered anyway). The first
        // run's own server dialog still asks before anything connects.
        if (this.#monitor?.facts.unreachable === true || (await this.#mayOpenFirstRun('token-refused'))) await this.connectToServer()
        else this.#env.log.warn('The panel asked to change the server while the server answers: nothing was done.')
        return
      case 'openStartos': {
        // Only while Outcrop isn't answering, and only the address the server's /health gave, checked again.
        const monitor = this.#monitor
        const address = monitor?.facts.notOutcrop === true ? this.#links.known(monitor.serverUrl).startos : undefined
        if (address !== undefined) await this.#env.openLink(address)
        else this.#env.log.warn('The panel asked to open StartOS where Fieldbook offers no such button: nothing was done.')
        return
      }
      case 'pasteToken':
        await this.#firstRun?.paste()
        return
      case 'compareAgain':
        await this.#firstRun?.compareAgain()
        return
      case 'usePlainHttp':
        await this.#firstRun?.plainHttp()
        return
      case 'checkPrivacy':
        await this.checkPrivacy()
        return
      case 'forgetFolder':
        await this.forgetFolder()
        return
      case 'serverMenu':
        // The server menu opened: its status asked once, for the Model section (it is otherwise asked only while a
        // request runs), where the server offers a status.
        if (this.#monitor?.facts.health?.features?.includes('status') === true) void this.#monitor.refreshStatus()
        return
      case 'switchModel':
        if (target !== undefined) await this.switchModel(target)
        return
      case 'openServerConsole':
        await this.openConsole()
        return
      case 'stopOlderCommands':
        if (target === undefined) return
        try {
          // Only the commands the note showed: one that started since is not stopped unseen.
          const shown = this.#windowsCommands.older.find((note) => note.folder === target)?.commands.map((command) => command.id) ?? []
          const outcome = await this.#backend?.stopOlderCommands(target, shown)
          if (outcome !== undefined && outcome.failed.length > 0) this.#notices.set('failed:stopOlderCommands', words.failedAction('stopOlderCommands', `Fieldbook could not stop every command: ${outcome.failed.join('; ')}`))
          else this.#notices.delete('failed:stopOlderCommands')
        } catch (error) {
          this.#notices.set('failed:stopOlderCommands', words.failedAction('stopOlderCommands', `Fieldbook could not stop the commands: ${message(error)}`))
        }
        this.#refresh()
        return
      case 'dismissStoppedCommands':
        if (target === undefined) return
        this.#windowsCommands = { ...this.#windowsCommands, stopped: this.#windowsCommands.stopped.filter((notice) => notice.id !== target) }
        this.#refresh()
        await this.#backend?.dismissWindowsCommands(target).catch((error: unknown) => this.#env.log.warn(`Could not dismiss the notice in the agent: ${message(error)}`))
        return
      case 'dismissNestedGit':
        if (target === undefined) return
        // Gone here at once; the agent drops it for every window.
        this.#nestedGit = this.#nestedGit.filter((notice) => notice.id !== target)
        this.#refresh()
        await this.#backend?.dismissNestedGit(target).catch((error: unknown) => this.#env.log.warn(`Could not dismiss the notice in the agent: ${message(error)}`))
        return
      case 'pairForSwitch':
        // "How to allow it": the first run's server step with the switch asked for, only while the server says the token lacks it.
        if (this.#setup.spawnSetup !== undefined && (await this.#mayOpenFirstRun('switch-scope'))) {
          await this.#beginFirstRun({ allowSwitch: true })
          return
        }
        this.#env.terminal('Fieldbook setup', paths !== undefined && (await this.#commandExists(paths)) ? commandLine(this.#shell, paths.binLink, ['setup', '--pair', '--allow-switch', 'on']) : 'fieldbook setup --pair --allow-switch on', false, env)
        return
      case 'pairAgain':
        // "How to grant it": the first run's server step, with web search on, only while the host says the token lacks it.
        if (this.#setup.spawnSetup !== undefined && (await this.#mayOpenFirstRun('web-scope'))) {
          await this.#beginFirstRun({ webSearch: true })
          return
        }
        this.#env.terminal('Fieldbook setup', paths !== undefined && (await this.#commandExists(paths)) ? commandLine(this.#shell, paths.binLink, ['setup', '--pair', '--web-search', 'on']) : 'fieldbook setup --pair --web-search on', false, env)
        return
      case 'startAgent':
        // The person says to start it: stopped on purpose no longer, and the connection starts it.
        if (paths !== undefined) await clearStoppedOnPurpose(paths)
        if (this.#blocker?.kind === 'agent-stopped') this.#blocker = undefined
        this.#backend?.retry()
        this.#refresh()
        return
      case 'checkAgain':
        // Only a blocker of the install's: the folder's own blockers are looked at again when the folder changes.
        if (this.#blocker !== undefined && ['not-installed', 'needs-update', 'untested-version', 'install-broken'].includes(this.#blocker.kind)) {
          this.#starting = undefined
          await this.start()
        }
        return
      case 'showLog':
        this.#env.showLog()
        return
      case 'openFolder':
        await this.#env.command('openFolder')
        return
      case 'manageTrust':
        await this.#env.command('manageTrust')
        return
      case 'retry':
        this.#notices.delete('agent-reconnecting')
        if (this.#blocker?.kind === 'agent-failed') this.#blocker = undefined
        this.#backend?.retry()
        if (this.#backend === undefined) {
          this.#starting = undefined
          await this.start()
        }
        this.#refresh()
        return
      case 'tryNow':
        await this.#monitor?.checkHealth()
        return
      case 'sendAgain':
        await this.#sendAgain()
        return
      case 'continue':
        await this.#continue()
        this.#refresh()
        return
      case 'newSession':
        await this.newSession()
        return
      case 'chooseFolder':
        await this.#chooseFolder()
        return
      case 'openSession':
        await this.#openOther(target)
        return
      case 'showOutput':
        await this.#showOutput(target)
        return
      case 'restoreSession':
        if (target === undefined) return
        this.#notices.delete(words.sessionArchived(target).id)
        await this.archiveSession(target, false)
        await this.openListed(target)
        return
      case 'leaveFullAccess':
        // Narrower: no dialog. To "Edit this folder", always offered.
        if (this.#controller?.projection.conversation.mode === 'fullAccess') await this.#controller.setMode('edit')
        return
      case 'restartAgent':
        await this.restartAgent()
        return
      case 'manageRules':
        await this.manageRules()
        return
      case 'newChat':
        await this.newChat()
        return
      case 'compactNow':
        await this.compactNow()
        return
      case 'continueNew':
        await this.continueInNewSession()
        return
      case 'dismissBudget':
        if (this.#controller !== undefined) this.#budgetDismissed.add(this.#controller.sessionId)
        this.#refresh()
        return
    }
  }

  // --- The context meter (PLAN §4.8) ---

  /** "Compact now": dsh's own compaction of the open session, between turns, once VS Code's dialog has said its cost. */
  async compactNow(): Promise<void> {
    const controller = this.#controller
    if (controller === undefined || this.#backend?.capabilities.compact !== true) return
    const conversation = controller.projection.conversation
    if (this.#fullAccessRefused(controller)) return
    if (conversation.running) {
      this.#notice(words.failedAction('compact', 'A conversation is compacted between turns: wait for this one to end, or stop it.'))
      return
    }
    const dialog = compactDialog(conversation.context.used, this.#monitor?.facts.status?.speed.readsTokS ?? undefined)
    if (!(await this.#env.confirm(dialog.message, dialog.detail, dialog.action))) return
    try {
      const said = await controller.compact()
      this.#env.log.info(`Compacted: ${said}`)
      this.#budgetDismissed.add(controller.sessionId)
      if (/^No compactable history/i.test(said)) this.#notice({ id: 'failed:compact', tone: 'info', text: 'There is nothing to compact in this session yet.', actions: [] })
    } catch (error) {
      this.#notice(words.failedAction('compact', `The conversation was not compacted: ${showControls(message(error))}`))
    }
  }

  /**
   * "Continue in a new session": the agent is asked for a summary of the open session, and once that turn has ended, a
   * new session in the same folder, mode and thinking starts from it, quoted as the agent's.
   */
  async continueInNewSession(): Promise<void> {
    const controller = this.#controller
    if (controller === undefined || this.#handoff !== undefined) return
    const conversation = controller.projection.conversation
    if (this.#fullAccessRefused(controller)) return
    if (isChat(conversation.preset)) {
      this.#notice(words.failedAction('continueNew', 'A chat is not continued in a new session: start a new chat, or an agent session.'))
      return
    }
    if (conversation.running) {
      this.#notice(words.failedAction('continueNew', 'Wait for this turn to end, or stop it: the summary is written in a turn of its own.'))
      return
    }
    if (conversation.items.length === 0) return
    // A goal still going would start its next round in the old session meanwhile: the person decides first.
    if (conversation.goal !== undefined && conversation.goal.phase === 'active') {
      this.#notice(words.failedAction('continueNew', 'This session has a goal that is still going: pause or clear it first, then continue in a new session.'))
      return
    }
    this.#handoff = { sessionId: controller.sessionId, ended: conversation.items.filter((item) => item.kind === 'summary').length, starting: false }
    try {
      await controller.send([{ type: 'text', text: HANDOFF_REQUEST }], 'queue')
    } catch (error) {
      this.#handoff = undefined
      throw error
    }
    this.#refresh()
  }

  /** The summary's turn ended: a new session starts from what the agent wrote last, or the panel says why not. */
  async #handOff(): Promise<void> {
    const handoff = this.#handoff
    const controller = this.#controller
    if (handoff === undefined || handoff.starting) return
    if (controller?.sessionId !== handoff.sessionId) {
      this.#handoff = undefined
      this.#env.log.info('Continue in a new session: the session was left before its summary was written.')
      return
    }
    const conversation = controller.projection.conversation
    const summaries = conversation.items.filter((item) => item.kind === 'summary')
    if (conversation.running || summaries.length <= handoff.ended) return
    // The turn Fieldbook's request opened, found by its words: not whichever turn ended last. Until it has ended, the
    // panel waits.
    const asked = conversation.items.findLast((item) => item.kind === 'user' && item.text === HANDOFF_REQUEST)
    const last = asked === undefined ? undefined : summaries.findLast((item) => item.turn === asked.turn)
    if (last === undefined) return
    handoff.starting = true
    const written = last?.kind === 'summary' && last.outcome === 'completed' ? conversation.items.findLast((item) => item.kind === 'text' && item.turn === last.turn && !item.streaming) : undefined
    try {
      if (written?.kind !== 'text' || written.text.trim() === '') {
        this.#notice(words.failedAction('continueNew', 'The agent did not write a summary, so no new session was started. Try again, or start one yourself.'))
        return
      }
      // The same mode, Plan and Ask before edits included: never a wider one than the person chose. A session in Full
      // access continues in the mode new sessions get (Full access is asked for each time).
      const mode = conversation.mode !== undefined && conversation.mode !== 'fullAccess' && offeredModes(this.#env.settings()).some((option) => option.mode === conversation.mode) ? conversation.mode : this.#env.settings().defaultMode
      const next = await this.#create(mode, conversation.thinking, 'agent')
      if (next !== undefined) await next.send(handoffPrompt(written.text), 'queue')
    } finally {
      this.#handoff = undefined
      this.#refresh()
    }
  }

  /**
   * The card works out where a call acts from names alone; the host looks at the real path as soon as an approval
   * arrives, and the card is updated with what it finds (a link may lead out of the folder, or into `.git`).
   */
  #lookAtRealLocations(): void {
    const controller = this.#controller
    if (controller === undefined) return
    const folder = controller.projection.conversation.cwd
    for (const item of controller.projection.conversation.items) {
      if (item.kind !== 'approval' || item.state !== 'waiting') continue
      const path = item.runsIn ?? item.path
      // Looked at again when dsh asks again about the same call (Fieldbook's guard after dsh's sandbox): the card is new.
      const key = `${controller.sessionId}\n${item.id}\n${path ?? ''}\n${item.guardReason ?? ''}`
      if (path === undefined || this.#lookedAt.has(key)) continue
      this.#lookedAt.add(key)
      void realFacts(path, folder).then((facts) => {
        if (facts !== undefined && this.#controller === controller) controller.apply({ kind: 'real-location', itemId: item.id, path, ...facts })
      })
    }
  }

  /** "Show output": follow what a running command of the open session writes, into its card. */
  async #showOutput(itemId: string | undefined): Promise<void> {
    const controller = this.#controller
    const backend = this.#backend
    const running = controller?.projection.activity.runningTool
    if (controller === undefined || backend === undefined || running === undefined || running.itemId !== itemId || running.jobId === undefined) return
    if (this.#followedJobs.has(running.itemId)) return
    const follow = await backend.followJob(controller.sessionId, running.jobId, {
      onOutput: (text) => controller.apply({ kind: 'tool-output', itemId: running.itemId, text }),
      onEnd: () => this.#stopFollowing(running.itemId),
    })
    this.#followedJobs.set(running.itemId, follow)
  }

  #stopFollowing(itemId: string): void {
    this.#followedJobs.get(itemId)?.dispose()
    this.#followedJobs.delete(itemId)
  }

  /** Open another session of this folder in the panel: only one the agent lists, in this folder. */
  async #openOther(sessionId: string | undefined): Promise<void> {
    const listed = sessionId === undefined ? undefined : this.#listed(sessionId)
    if (sessionId === undefined || listed === undefined || !this.#inFolder(listed.cwd) || this.#archived.has(sessionId)) {
      this.#env.log.warn(`Not opened: ${sessionId ?? 'no session'} is not a session of this folder.`)
      return
    }
    if (sessionId !== this.#controller?.sessionId) await this.#open(sessionId)
  }

  /** The folder of this workspace's several a session's folder is (by its name, or its real path, which is dsh's). */
  async #workspaceRoot(cwd: string): Promise<string | undefined> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok' || folder.several !== true) return undefined
    for (const root of folder.roots ?? []) {
      if (root === folder.path) continue
      if (cwd === root || cwd === (await realPathOf(root))) return root
    }
    return undefined
  }

  /** A session's folder is one of this workspace's (the one the panel works on, or another of its several). */
  #inWorkspace(cwd: string | undefined): boolean {
    const folder = this.#env.folder()
    return this.#inFolder(cwd) || (cwd !== undefined && folder.kind === 'ok' && (folder.roots ?? []).includes(cwd))
  }

  /** A session's folder (dsh names it by its real path) is the one the panel works on. */
  #inFolder(cwd: string | undefined): boolean {
    const folder = this.#env.folder()
    return cwd !== undefined && folder.kind === 'ok' && (cwd === folder.path || cwd === this.#folderReal)
  }

  /**
   * "Fieldbook: Connect to a Server", and "Change server": the first run at its Connect step, as "Connect again" opens
   * it; its server dialog asks before anything connects. Where the first run cannot be shown (this copy carries no
   * setup, or no folder is open), `fieldbook setup` typed in a terminal.
   */
  async connectToServer(): Promise<void> {
    if (await this.#beginFirstRun()) return
    const { paths } = this.#setup.paths(this.#env.settings().home)
    const home = this.#env.settings().home.trim()
    const command = (await this.#commandExists(paths)) ? commandLine(this.#shell, paths.binLink, ['setup']) : notInstalledComment(this.#shell)
    this.#env.terminal('Fieldbook setup', command, false, home === '' ? {} : { FIELDBOOK_HOME: home })
  }

  /**
   * "Fieldbook: Open Outcrop Console": the console's address as the server's /health gave it (kept from its last
   * answer), in VS Code's own way of opening links. Where the server has not said, the server's own page, which may be
   * its console, once VS Code's dialog has said it is a guess.
   */
  async openConsole(): Promise<void> {
    const server = await this.#serverInUse()
    if (server === undefined) {
      if (await this.#env.confirm('Fieldbook is not connected to a server yet.', 'Connect it to your Outcrop server first: the panel shows the steps.', 'Connect to a Server')) await this.connectToServer()
      return
    }
    // Not seen yet: the server's /health asked once now, by the monitor where there is one (the panel has not been
    // shown), or straight, as the monitor asks it, where the agent has not been started here.
    if (this.#links.known(server).console === undefined) {
      if (this.#monitor !== undefined && this.#monitor.serverUrl === server) {
        if (this.#monitor.checkedAt === undefined) {
          await this.#monitor.checkHealth()
          this.#keepLinks(this.#monitor)
          await this.#linksKept
        }
      } else if (this.#monitor === undefined) {
        const health = await this.#healthOnce(server).catch((error: unknown) => {
          this.#env.log.info(`The server did not answer /health for the console's address: ${message(error)}`)
          return undefined
        })
        if (health !== undefined) await this.#links.seen(server, health)
      }
    }
    const known = this.#links.known(server).console
    if (known !== undefined) {
      await this.#env.openLink(known)
      return
    }
    const guess = serverPageGuess(server)
    if (guess === undefined) return
    const name = showControls(new URL(server).hostname)
    const open = await this.#env.confirm(
      `${name} hasn't said where its Outcrop console is.`,
      `Fieldbook can open the server's own page instead, which may be its console. It is a guess:\n\n${showControls(guess)}\n\nA newer Outcrop says where its console is, and Fieldbook then opens that.`,
      "Open the server's page",
    )
    if (open) await this.#env.openLink(guess)
  }

  /** The server's /health, asked once, straight and with its own certificate authority, as the monitor asks it. */
  async #healthOnce(server: string): Promise<OutcropHealth> {
    if (this.#setup.setupHealth !== undefined) return this.#setup.setupHealth(server)
    const { paths } = this.#setup.paths(this.#env.settings().home)
    const config = await loadConfig(paths.configJson)
    const trust = config === undefined ? undefined : await serverTrustOf(paths, config)
    return getHealth(server, { timeoutMs: 5000, fetch: directFetch, trust })
  }

  /** The server Fieldbook uses: the monitor's, or the one config.json names. */
  async #serverInUse(): Promise<string | undefined> {
    if (this.#monitor !== undefined) return this.#monitor.serverUrl
    const { paths } = this.#setup.paths(this.#env.settings().home)
    return (await readSaved(paths)).server
  }

  /** The last write of the kept addresses, for whoever needs it done. */
  #linksKept: Promise<void> = Promise.resolve()

  /** Keep what the monitor's last /health answer says of the console and StartOS, once per answer. */
  #keepLinks(monitor: ServerMonitor): void {
    const health = monitor.facts.health
    if (health === undefined || health === this.#linksFrom) return
    this.#linksFrom = health
    this.#linksKept = this.#links.seen(monitor.serverUrl, health).catch((error: unknown) => this.#env.log.warn(`Could not keep the server's addresses: ${message(error)}`))
  }

  /** "Fieldbook: Run Doctor": `fieldbook doctor` in a terminal. */
  runDoctor(): void {
    const home = this.#env.settings().home.trim()
    const { paths } = this.#setup.paths(home)
    // What only VS Code knows goes with it: its own proxy setting, said first in the terminal and passed on.
    const proxy = this.#env.proxy()
    const said = proxy === undefined ? '' : sayFirst(this.#shell, words.proxyNote(proxy, this.#monitor?.host))
    const env: Record<string, string> = { ...(home === '' ? {} : { FIELDBOOK_HOME: home }), ...(proxy === undefined ? {} : { FIELDBOOK_VSCODE_PROXY: proxy }) }
    this.#env.terminal('Fieldbook doctor', `${said}${commandLine(this.#shell, paths.binLink, ['doctor'])}`, true, env)
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#firstRun?.dispose()
    this.#governor?.dispose()
    clearTimeout(this.#checkpointTimer)
    for (const itemId of [...this.#followedJobs.keys()]) this.#stopFollowing(itemId)
    clearInterval(this.#ticker)
    for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe()
    this.#controller?.close()
    this.#monitor?.dispose()
    await this.#backend?.dispose()
    this.#listeners.clear()
  }

  // --- Starting ---

  async #start(): Promise<void> {
    const folder = this.#env.folder()
    this.#blockedFor = folder.kind
    if (folder.kind === 'none') return this.#block(words.noFolder())
    if (folder.kind === 'untrusted') return this.#block(words.untrusted())
    if (folder.kind === 'choose') {
      this.#block(words.chooseFolder(folder.roots.length))
      // Asked at once when the panel is in view; the blocker's button asks again.
      if (this.#visible) void this.#chooseFolder()
      return
    }
    this.#blockedFor = undefined
    if (this.#refused?.folder === folder.path) return this.#block(this.#refused.blocker)
    this.#folderReal = await realPathOf(folder.path)
    const { paths, env } = this.#setup.paths(this.#env.settings().home)
    this.#paths = paths
    const install = await this.#setup.findInstall(paths, env)
    // The first run, where setup has not run, or has not connected a server: only the steps still needed. Once shown,
    // it stays until the person chooses Start.
    const connected = install.kind === 'ok' && (await this.#exists(paths)).connected
    // A first run that nothing runs in, and that did not end itself, goes once setup has connected Fieldbook another
    // way (in a terminal): the panel starts. One that ended keeps its check and Start.
    const firstRun = this.#firstRun
    if (firstRun !== undefined && connected && !firstRun.beganConnected && !firstRun.running && !firstRun.view().ready) {
      firstRun.dispose()
      this.#firstRun = undefined
    }
    if (this.#firstRun !== undefined || (this.#setup.spawnSetup !== undefined && (install.kind === 'not-installed' || (install.kind === 'ok' && !connected)))) {
      if (await this.#beginFirstRun()) return
    }
    switch (install.kind) {
      case 'not-installed':
        return this.#block(words.notInstalled())
      case 'needs-update':
        return this.#block(words.needsUpdate(install.installed, install.wanted))
      case 'untested':
        return this.#block(words.untestedVersion(install.installed, install.wanted))
      case 'broken':
        return this.#block(words.installBroken(install.message))
      case 'ok':
        break
    }
    this.#sandboxed = install.record.sandbox !== null
    this.#blocker = undefined
    await this.#readAgentWeb()
    // One connection to the agent for the window: made once, and again only when Fieldbook's home changed.
    let backend = this.#backend
    if (backend !== undefined && this.#backendHome !== paths.dataDir) {
      await this.#disconnect()
      backend = undefined
    }
    if (backend === undefined) {
      backend = this.#setup.backend(install, paths, env)
      this.#backend = backend
      const made = backend
      this.#governor?.dispose()
      this.#governor = new SubagentGovernor((limit) => made.setSubagentLimit(limit), this.#env.log, (why) => {
        if (why === undefined) this.#notices.delete('subagent-limit')
        else this.#notices.set('subagent-limit', { id: 'subagent-limit', tone: 'warning', text: `Fieldbook could not set the agent's subagent limit as your setting and the server say: ${showControls(why)} The agent keeps the limit it had; Fieldbook tries again when the number changes.`, actions: [] })
        this.#refresh()
      })
      this.#backendHome = paths.dataDir
      this.#watch(backend)
      this.#monitor = await (this.#setup.monitor ?? defaultMonitor)(paths).catch((error: unknown) => {
        this.#env.log.warn(`The server's status will not be shown: ${message(error)}`)
        return undefined
      })
      if (this.#monitor !== undefined) {
        const monitor = this.#monitor
        this.#unsubscribe.push(
          monitor.onChange(() => {
            this.#keepLinks(monitor)
            this.#refresh()
          }),
        )
        this.#monitor.setVisible(this.#visible)
        // With web search on here, whether the server lets this computer's token use it: asked once.
        if (this.#webOn()) void this.#monitor.refreshStatus()
      }
      this.#refresh()
      await backend.connect()
    }
    if (backend.state.kind !== 'ready') return
    await this.#loadSessions(backend)
    // Moved here to start a new session: none is opened.
    const fresh = this.#fresh === folder.path
    this.#fresh = undefined
    const last = fresh ? undefined : this.#lastSession(folder.path)
    if (last !== undefined && this.#controller === undefined) {
      await this.#open(last).catch((error: unknown) => this.#env.log.warn(`Could not open the session this folder last had: ${message(error)}`))
    }
    this.#refresh()
  }

  /**
   * The session a folder reopens with: the one it last had open in any window (by its name in VS Code, or by its real
   * path, which is dsh's), while dsh lists it and it is neither archived nor deleted; otherwise the newest of the
   * folder's own sessions that has a conversation.
   */
  #lastSession(folder: string): string | undefined {
    const usable = (id: string | undefined): id is string => id !== undefined && this.#sessions.has(id) && !this.#archived.has(id) && !this.#deleted.has(id)
    for (const key of [folder, this.#folderReal]) {
      const remembered = key === undefined ? undefined : this.#env.recall(sessionKey(key))
      if (usable(remembered)) return remembered
    }
    return [...this.#sessions.values()]
      .filter((session) => this.#inFolder(session.cwd) && session.parentSessionId === undefined && !session.blank && usable(session.sessionId))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.sessionId
  }

  /** This window answers a request: it no longer waits, here or for any session (no word of it comes back). */
  async #answered(eventId: string, answer: () => Promise<void>): Promise<void> {
    this.#pendingApprovals.delete(eventId)
    this.#pendingQuestions.delete(eventId)
    this.#refresh()
    await answer()
  }

  /** Close the connection to the agent, and stop asking the server: the agent itself keeps running. */
  async #disconnect(): Promise<void> {
    for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe()
    this.#controller?.close()
    this.#controller = undefined
    this.#sessionFolder = undefined
    this.#monitor?.dispose()
    this.#monitor = undefined
    const backend = this.#backend
    this.#backend = undefined
    this.#backendHome = undefined
    this.#pendingApprovals.clear()
    this.#pendingQuestions.clear()
    this.#otherRequests.clear()
    await backend?.dispose()
  }

  #block(blocker: NonNullable<PanelState['blocker']>): void {
    this.#blocker = blocker
    this.#starting = undefined
    this.#refresh()
  }

  #watch(backend: AgentBackend): void {
    const subscriptions = [
      backend.onState((state) => this.#connectionChanged(state)),
      backend.onSessionsChanged((change) => this.#sessionChanged(change)),
      // dsh tells the other clients when one answers a request, never the one that answered: an answer from here
      // takes the request out of what waits at once.
      backend.onApproval((asked) => {
        const eventId = asked.interaction.eventId
        const request: ApprovalRequest = { interaction: asked.interaction, answer: (decision) => this.#answered(eventId, () => asked.answer(decision)) }
        this.#pendingApprovals.set(eventId, request)
        if (request.interaction.sessionId === this.#controller?.sessionId) this.#controller.addApproval(request)
        this.#refresh()
      }),
      backend.onQuestion((asked) => {
        const eventId = asked.interaction.eventId
        const request: QuestionRequest = {
          interaction: asked.interaction,
          answer: (answers) => this.#answered(eventId, () => asked.answer(answers)),
          decline: (message) => this.#answered(eventId, () => asked.decline(message)),
          dismiss: () => this.#answered(eventId, () => asked.dismiss()),
        }
        this.#pendingQuestions.set(eventId, request)
        if (request.interaction.sessionId === this.#controller?.sessionId) this.#controller.addQuestion(request)
        this.#refresh()
      }),
      backend.onSiteQuestions((questions, mode) => {
        this.#siteQuestions = questions
        this.#sessionSites.questionsChanged(mode)
        this.#refresh()
      }),
      backend.onNestedGit((notices) => {
        this.#nestedGit = notices
        this.#refresh()
      }),
      backend.onWindowsCommands((state) => {
        this.#windowsCommands = state
        this.#refresh()
      }),
      backend.onOtherRequest((request) => {
        this.#otherRequests.set(request.eventId, request)
        this.#env.log.warn(`dsh asks for something this version of Fieldbook cannot show (${request.event}); another client may answer it.`)
        this.#refresh()
      }),
      backend.onRequestGone((eventId) => {
        this.#pendingApprovals.delete(eventId)
        this.#pendingQuestions.delete(eventId)
        this.#otherRequests.delete(eventId)
        this.#controller?.requestGone(eventId)
        this.#refresh()
      }),
    ]
    this.#unsubscribe.push(...subscriptions.map((subscription) => () => subscription.dispose()))
  }

  #connectionChanged(state: ConnectionState): void {
    // Connected again: the agent may have restarted, with what config.json says now.
    if (state.kind === 'ready') {
      this.#restartPending = false
      void this.#readAgentWeb()
      void this.#syncStopOlderCommands()
    }
    if (state.kind === 'failed') this.#blocker = state.code === 'stopped' ? words.agentStopped(state.message) : words.agentFailed(state.message, state.findings)
    else if (this.#blocker?.kind === 'agent-failed' || this.#blocker?.kind === 'agent-stopped') this.#blocker = undefined
    if (state.kind === 'reconnecting' && state.attempt > 0) this.#notices.set('agent-reconnecting', words.reconnecting(state.message, state.retryAt, this.#now()))
    else this.#notices.delete('agent-reconnecting')
    if (state.kind === 'ready') {
      const backend = this.#backend
      // The agent may have started again: its limit is set again.
      this.#governor?.forget()
      if (backend !== undefined) void this.#loadSessions(backend).then(() => this.#refresh())
    }
    this.#refresh()
  }

  async #loadSessions(backend: AgentBackend): Promise<void> {
    if (backend.capabilities.checkpoints && this.#env.recall(FORGET_KEY) !== undefined) void this.#forget(backend, [])
    if (backend.capabilities.archive) {
      try {
        this.#archived = new Set(await backend.archivedSessions())
      } catch (error) {
        this.#env.log.warn(`Could not read which sessions are archived: ${message(error)}`)
      }
      this.#leaveIfArchived()
    }
    try {
      const sessions = await backend.listSessions()
      this.#sessions = new Map(sessions.map((session) => [session.sessionId, session]))
      // What other windows deleted meanwhile, with this one's. dsh forgets a deleted session at its next start: from
      // then on there is nothing to hide.
      const saved = parseIds(this.#env.recall(DELETED_KEY))
      const merged = new Set([...saved, ...this.#deleted])
      const kept = [...merged].filter((id) => this.#sessions.has(id))
      this.#deleted = new Set(kept)
      if (kept.length !== saved.length || kept.some((id, index) => saved[index] !== id)) void this.#env.remember(DELETED_KEY, JSON.stringify(kept))
      if (this.#controller !== undefined && this.#deleted.has(this.#controller.sessionId)) this.#leaveSession()
      const open = this.#controller === undefined ? undefined : this.#sessions.get(this.#controller.sessionId)
      if (open !== undefined) this.#controller?.listedRunning(open.running)
      void this.#leaveFullAccessEverywhere()
    } catch (error) {
      this.#env.log.warn(`Could not read the session list: ${message(error)}`)
    }
  }

  #sessionChanged(change: SessionNotice): void {
    const sessions = new Map(this.#sessions)
    switch (change.kind) {
      case 'added':
        sessions.set(change.session.sessionId, change.session)
        break
      case 'removed':
        sessions.delete(change.sessionId)
        break
      case 'status': {
        const known = sessions.get(change.sessionId)
        if (known !== undefined) sessions.set(change.sessionId, { ...known, running: change.running })
        // A turn of a session with a goal ended (open here or not): its round limit is kept before its next round.
        const backend = this.#backend
        // Every turn end is looked at (dsh's list does not say a goal was made since it was read): one question each.
        if (!change.running && backend?.capabilities.goals === true && change.sessionId !== this.#controller?.sessionId && known?.parentSessionId === undefined && !isChat(presetOf(known))) void this.#goals.checkListed(change.sessionId, backend, known !== undefined && isFullAccess(known)).then((state) => {
            // Whether dsh starts another round by itself: "finished" waits for the goal (PLAN §4.4).
            this.#goalGoesOn.set(change.sessionId, state !== undefined && state.phase === 'active' && state.armed)
            this.#refresh()
          })
        if (change.sessionId === this.#controller?.sessionId) this.#controller.listedRunning(change.running)
        break
      }
      case 'activity': {
        const known = sessions.get(change.sessionId)
        if (known !== undefined) sessions.set(change.sessionId, { ...known, updatedAt: change.updatedAt })
        break
      }
      case 'error':
        this.#env.log.warn(`dsh reports an error in session ${change.sessionId}: ${change.message}`)
        break
    }
    this.#sessions = sessions
    this.#refresh()
  }

  // --- Sessions ---

  /**
   * A new session in the folder. An agent session gets the preset with web search when the person turned it on for
   * this folder and Fieldbook's agent carries the web tools, and the goal and subagent tools as `goals` and the
   * subagent limit say; a chat gets the chat preset, which has no tools at all (none of those either).
   */
  async #create(mode: Mode, thinking: boolean, kind: 'agent' | 'chat' = 'agent', goals = this.#env.settings().goals): Promise<SessionController | undefined> {
    const backend = this.#backend
    const folder = this.#env.folder()
    if (backend === undefined || folder.kind !== 'ok') return undefined
    // The subagent tools follow the server's status: asked once now when nothing has read it yet.
    if (kind === 'agent' && this.#monitor !== undefined && this.#monitor.facts.status === undefined) await this.#monitor.refreshStatus().catch(() => undefined)
    const preset: PresetId = kind === 'chat' ? CHAT_PRESET_ID : this.#presetFor(goals)
    let controller: SessionController
    try {
      controller = await SessionController.create(backend, { cwd: folder.path, mode, preset, thinking }, () => this.#refresh())
    } catch (error) {
      if (error instanceof FolderRefusedError) {
        // Nothing works in this folder: the connection and the server's checks stop, and the blocker stays until
        // another folder is open.
        const blocker = words.folderRefused(error.message)
        this.#refused = { folder: folder.path, blocker }
        await this.#disconnect()
        this.#block(blocker)
        return undefined
      }
      throw error
    }
    await this.#adopt(controller, folder.path)
    return controller
  }

  /**
   * The preset a new session gets: dsh fixes its tools when it is made. The subagent tools only when the limit for it
   * (counted as running, with the sessions running now) is above 0 (PLAN §3.4); the workflow tool with them, when the
   * setting says.
   */
  #presetFor(goals: boolean): PresetId {
    const settings = this.#env.settings()
    const subagents = decide(settings.subagents, this.#monitor?.facts.status, this.#rootsRunning() + 1).atOnce > 0
    return presetIdFor({ goals, subagents, workflows: subagents && settings.workflows, web: this.#webOn() && this.#agentWeb === true })
  }

  /** This computer's sessions with a turn running, in any window and folder (dsh's list): subagents not counted. */
  #rootsRunning(): number {
    return [...this.#sessions.values()].filter((session) => session.running && session.parentSessionId === undefined && !this.#isDeleted(session.sessionId)).length
  }

  /** Subagents at work now, of any of this computer's sessions. */
  #subagentsRunning(): number {
    return [...this.#sessions.values()].filter((session) => session.running && session.parentSessionId !== undefined).length
  }

  async #open(sessionId: string): Promise<void> {
    const backend = this.#backend
    const folder = this.#env.folder()
    if (backend === undefined || folder.kind !== 'ok') return
    const listed = this.#sessions.get(sessionId)
    const controller = await SessionController.open(backend, sessionId, listed?.cwd ?? folder.path, () => this.#refresh())
    if (listed?.running === true) controller.listedRunning(true)
    await this.#adopt(controller, folder.path)
  }

  /** The session the panel shows now; settles once the folder's last session is remembered for every window. */
  async #adopt(controller: SessionController, folder: string): Promise<void> {
    if (this.#controller !== undefined && this.#controller.sessionId !== controller.sessionId) this.#previous = this.#controller.sessionId
    this.#controller?.close()
    this.#controller = controller
    this.#sessionFolder = folder
    for (const request of this.#pendingApprovals.values()) if (request.interaction.sessionId === controller.sessionId) controller.addApproval(request)
    for (const request of this.#pendingQuestions.values()) if (request.interaction.sessionId === controller.sessionId) controller.addQuestion(request)
    this.#checkpoints = undefined
    this.#checkpointsAskedFor = ''
    // A folder's first snapshot reads every file: taken now, in the background, so that the first turn does not wait.
    const backend = this.#backend
    if (backend?.capabilities.checkpoints === true && !this.#prepared.has(folder)) {
      this.#prepared.add(folder)
      void this.#prepare(backend, this.#folderReal ?? folder)
    }
    this.#refresh()
    // Kept before the open is done: a window closed (or another opened) right after reopens this one.
    await this.#env.remember(sessionKey(folder), controller.sessionId)
    if (this.#folderReal !== undefined && this.#folderReal !== folder) await this.#env.remember(sessionKey(this.#folderReal), controller.sessionId)
  }

  /**
   * What chips carry, read now (PLAN §4.7): a small text file's text, a large one named; a selection's lines; what the
   * host made when something was attached (the problems, the changes, a picture), from its own copy. Only files whose
   * real path is inside the folder (a link in it may lead out). `attached`: the chips were offered for this message,
   * so what the host attached is taken from its copy; otherwise (sending again) what only the host had is left out.
   */
  async #resolve(chips: readonly ContextChip[], attached: boolean): Promise<ResolvedChip[]> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return []
    const resolved: ResolvedChip[] = []
    for (const chip of chips) {
      const kept = attached ? this.#attachments.find(folder.path, chip) : undefined
      if (chip.kind === 'image' || chip.kind === 'problems' || chip.kind === 'changes') {
        const payload = kept?.payload
        if (payload?.kind === 'picture') resolved.push({ kind: 'image', name: payload.picture.name, mediaType: payload.picture.mediaType, data: payload.picture.data })
        else if (payload?.kind === 'text') resolved.push({ kind: 'text', text: payload.text })
        else this.#env.log.warn(`Left out an attachment (${chip.kind}) Fieldbook no longer has.`)
        continue
      }
      // The editor's own chip (not one the person attached): looked at again now, uncached. It may have become a link
      // to a secret, or gained another name, since it was offered.
      if (kept === undefined && !(await mayOfferByItself(folder.path, chip.path).catch(() => false))) {
        this.#env.log.warn(`Left out ${chip.path}: it may hold secrets now (its real name, or another name of it).`)
        this.#notice(words.failedAction('chips', `Fieldbook left out ${showControls(chip.path)}: it may hold secrets now (it leads to a file whose name says so, or has another name). Attach it yourself to send it.`))
        continue
      }
      if ((await underFolder(resolve(folder.path, chip.path), folder.path)) === undefined) {
        this.#env.log.warn(`Left out ${chip.path}: it is not inside the folder.`)
        this.#notice(words.failedAction('chips', `Fieldbook left out ${showControls(chip.path)}: it is not inside this folder.`))
        continue
      }
      if (chip.kind === 'file') {
        const content = await readForMessage(folder.path, chip.path, undefined, await this.#noFollow())
        if (content.kind === 'refused') {
          this.#notice(words.failedAction('chips', `Fieldbook left out ${showControls(chip.path)}: ${content.why}.`))
          continue
        }
        // Small text goes in the message; anything else is named, and the model reads what it needs.
        const inline = content.kind === 'text' && tokensOf(content.text) <= INLINE_TOKENS
        resolved.push(inline ? { kind: 'file', path: chip.path, text: content.text, language: fenceLanguage(chip.path) } : { kind: 'file', path: chip.path })
        continue
      }
      const payload = kept?.payload
      if (payload?.kind === 'text') {
        resolved.push({ kind: 'selection', path: chip.path, lines: chip.lines, text: payload.text, language: fenceLanguage(chip.path) })
        continue
      }
      const selected = await this.#env.selection(chip.path, chip.lines)
      if (selected !== undefined) resolved.push({ kind: 'selection', path: chip.path, lines: chip.lines, text: selected.text, language: selected.language })
    }
    return resolved
  }

  /** "Send again": stop the turn whose request the server lost, and send its message once more. */
  async #sendAgain(): Promise<void> {
    const controller = this.#controller
    if (controller === undefined) return
    if (this.#fullAccessRefused(controller)) return
    const conversation = controller.projection.conversation
    const last = conversation.items.findLast((item): item is UserItem => item.kind === 'user')
    if (conversation.running) await controller.stop()
    // A turn the server failed goes on where it stopped, when dsh lets it (no copy of the message in the log).
    if (!conversation.running && controller.projection.activity.continuable) {
      await controller.continue()
      return
    }
    // No message of the person's in view: nothing of theirs to send again (the panel offers Continue instead).
    if (last === undefined) {
      this.#env.log.warn('Send again: no message of yours is in view to send again.')
      return
    }
    const resolved = await this.#resolve(last.chips, false)
    await controller.send(promptParts(last.text, resolved), 'queue')
  }

  /**
   * A file link the model wrote: relative to the agent's working folder. Only a file that really is inside the folder
   * opens (real paths compared: a link inside the folder to a file outside it is refused); a link is not a way to
   * open anything else.
   */
  /**
   * "Continue": an empty prompt where dsh's own rule lets one continue the turn (it ended in a failure of the
   * server's, after taking the person's message); otherwise a message of its own, "Continue.".
   */
  async #continue(): Promise<void> {
    const controller = this.#controller
    if (controller === undefined || this.#fullAccessRefused(controller)) return
    if (controller.projection.activity.continuable) await controller.continue()
    else await controller.send([{ type: 'text', text: 'Continue.' }], 'queue')
  }

  async #openFile(path: string, line?: number, endLine?: number): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    const base = this.#controller?.projection.conversation.workingDirectory ?? folder.path
    const target = await underFolder(resolve(base, path), folder.path)
    if (target === undefined) {
      this.#env.log.warn(`Not opened: ${path} is not inside the folder.`)
      this.#notice(words.failedAction('openFile', `Fieldbook opens only files inside this folder: ${showControls(path)} is not.`))
      return
    }
    await this.#env.openFile(target, line, endLine)
  }

  /**
   * A web link the model wrote: opened in the browser only once the person has seen its whole address in VS Code's
   * own dialog (an address can carry what the agent read to the site it names), and only http and https.
   */
  async #openLink(href: string): Promise<void> {
    let url: URL
    try {
      url = new URL(href)
    } catch {
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return
    const address = url.toString()
    const open = await this.#env.confirm(
      'Open this link in your browser?',
      `${plainCommand(address)}\n\nThe agent wrote this link. Check where it goes: an address can carry text from this conversation to the site it names.`,
      'Open link',
    )
    if (open) await this.#env.openLink(address)
  }

  async #commandExists(paths: FieldbookPaths): Promise<boolean> {
    try {
      await access(paths.binLink)
      return true
    } catch {
      return false
    }
  }

  #notice(notice: PanelNotice): void {
    this.#notices.set(notice.id, notice)
    this.#refresh()
  }

  // --- The state ---

  #refresh(): void {
    if (this.#disposed) return
    this.#lookAtRealLocations()
    this.#applyRules()
    this.#applyWebChoice()
    this.#watchCheckpoints()
    this.#sessionSites.follow(this.#controller?.sessionId)
    const open = this.#controller
    if (open !== undefined && this.#backend?.capabilities.goals === true) this.#goals.observe(open, (mode) => offeredModes(this.#env.settings()).some((option) => option.mode === mode))
    if (this.#handoff !== undefined) void this.#handOff()
    this.#noteSwitches()
    // The limit follows the server and the sessions running: set in the agent when it changes.
    const settings = this.#env.settings()
    if (this.#backend?.state.kind === 'ready' && this.#backend.capabilities.subagents) this.#governor?.want(decide(settings.subagents, this.#monitor?.facts.status, this.#rootsRunning()))
    // The open session, in view: seen up to now.
    const listed = open === undefined ? undefined : this.#sessions.get(open.sessionId)
    if (this.#visible && listed !== undefined) this.#seen.mark(listed.sessionId, listed.updatedAt)
    const state = this.#compose()
    this.#state = state
    const projection = this.#controller?.projection
    const inFlight = projection?.activity.requestInFlight === true ? [projection.conversation.sessionId, ...this.#runningChildren().map((child) => child.id)] : []
    this.#monitor?.setInFlight(inFlight)
    const running = projection?.conversation.running === true
    this.#env.setContext('fieldbook.turnRunning', running)
    this.#env.setContext('fieldbook.hasGoal', state.conversation?.goal !== undefined)
    const waiting = state.status?.phase === 'waiting-you'
    // Full access is said wherever Fieldbook is, while it is on: the open session's, and every other that runs in it.
    const fullAccess = state.blocker === undefined && state.conversation?.mode === 'fullAccess'
    const othersRunning = state.blocker === undefined ? [...this.#sessions.values()].filter((session) => session.running && isFullAccess(session) && session.sessionId !== state.conversation?.sessionId && !this.#isDeleted(session.sessionId)).length : 0
    const marks = [...(fullAccess ? ['Full access'] : []), ...(othersRunning > 0 ? [`${othersRunning} other${othersRunning === 1 ? '' : 's'} running in Full access`] : [])]
    this.#env.statusBar(
      `Fieldbook: ${state.blocker === undefined ? statusBarText(state.status) : 'off'}${marks.map((mark) => ` · ${mark}`).join('')}`,
      `${state.status?.text ?? state.blocker?.title ?? 'Fieldbook'}${fullAccess ? '\nThis session is in Full access: no sandbox, and it never asks.' : ''}${othersRunning > 0 ? `\n${othersRunning === 1 ? 'Another session runs' : `${othersRunning} other sessions run`} in Full access: no sandbox, and it never asks.` : ''}`,
      waiting || fullAccess || othersRunning > 0,
    )
    // The clock and the estimates move every second while something happens.
    const ticking = running || state.status?.phase === 'server-off' || this.#notices.has('agent-reconnecting')
    if (ticking && this.#ticker === undefined) {
      this.#ticker = setInterval(() => this.#refresh(), 1000)
      this.#ticker.unref?.()
    } else if (!ticking && this.#ticker !== undefined) {
      clearInterval(this.#ticker)
      this.#ticker = undefined
    }
    this.#tell()
    for (const listener of [...this.#listeners]) listener(state)
  }

  /**
   * Notifications and the badge (PLAN §4.4): this folder's sessions that finished a turn (once none of their subagents
   * works), or came to need the person, told when the panel is hidden (or always, as the setting says); the badge
   * counts those that need the person, and those finished unread. Approvals answered and sessions seen in another
   * window count as such here: dsh tells every window of the first, and the marks of the second are shared.
   */
  #tell(): void {
    if (this.#backend?.state.kind !== 'ready') return
    const waiting = new Map<string, 'ok' | 'answer'>()
    const asked = new Map<string, string>()
    for (const request of this.#pendingApprovals.values()) {
      waiting.set(request.interaction.sessionId, 'ok')
      asked.set(request.interaction.sessionId, request.interaction.eventId)
    }
    for (const request of this.#pendingQuestions.values()) {
      if (waiting.has(request.interaction.sessionId)) continue
      waiting.set(request.interaction.sessionId, 'answer')
      asked.set(request.interaction.sessionId, request.interaction.eventId)
    }
    const all = [...this.#sessions.values()].filter((session) => !this.#isDeleted(session.sessionId) && !this.#archived.has(session.sessionId))
    const stands = new Map<string, SessionStand>()
    for (const session of all) {
      if (session.parentSessionId !== undefined || !this.#inWorkspace(session.cwd)) continue
      // The open session's own turn, as its events say; the others', as dsh's list says.
      const running = session.sessionId === this.#controller?.sessionId ? this.#controller.projection.conversation.running : session.running
      // A goal that goes on (its next round starts by itself) keeps the session busy too: no "finished" between rounds.
      const goalOn = session.sessionId === this.#controller?.sessionId ? this.#controller.projection.conversation.goal?.phase === 'active' && this.#goals.view(this.#controller)?.waiting !== true : (this.#goalGoesOn.get(session.sessionId) ?? listedGoalActive(session))
      const busy = running || goalOn || all.some((child) => child.parentSessionId === session.sessionId && child.running)
      stands.set(session.sessionId, { title: session.title, busy, waiting: waiting.get(session.sessionId), stamp: asked.get(session.sessionId) ?? (session.sessionId === this.#controller?.sessionId ? (this.#controller.projection.activity.lastTurn?.summaryId ?? String(session.updatedAt ?? '')) : String(session.updatedAt ?? '')) })
    }
    const setting = this.#env.settings().notify
    const notifications = this.#notifier.observe(stands, setting === 'always' || (setting === 'whenHidden' && !this.#visible))
    for (const notification of notifications) {
      // Told once on this computer: two windows on the same workspace see the same change.
      const told = parseIds(this.#env.recall(NOTIFIED_KEY))
      if (told.includes(notification.key)) continue
      void this.#env.remember(NOTIFIED_KEY, JSON.stringify([...told, notification.key].slice(-200)))
      void this.#env.notify(notification.text).then(async (show) => {
        if (!show) return
        await this.#env.command('showPanel')
        if (notification.sessionId !== this.#controller?.sessionId) await this.openListed(notification.sessionId)
      })
    }
    const needs = [...stands.entries()].filter(([, stand]) => stand.waiting !== undefined).length
    const seen = this.#seen.all
    const unread = all.filter((session) => {
      const stand = stands.get(session.sessionId)
      return stand !== undefined && session.sessionId !== this.#controller?.sessionId && stand.waiting === undefined && isUnread(session, seen.get(session.sessionId), stand.busy ? 'running' : 'finished')
    }).length
    const key = `${needs}:${unread}`
    if (key !== this.#badge) {
      this.#badge = key
      this.#env.badge(needs + unread, badgeTooltip(needs, unread))
    }
  }

  /** This session's subagents that run, with their clocks from when dsh made each (its catalog says). */
  #runningChildren(): { id: string; label: string | undefined; since: number | undefined }[] {
    const parent = this.#controller?.sessionId
    if (parent === undefined) return []
    const known = new Map((this.#controller?.projection.activity.subagents ?? []).map((child) => [child.id, child]))
    return [...this.#sessions.values()]
      .filter((session) => session.parentSessionId === parent && session.running)
      .map((session) => ({ id: session.sessionId, label: known.get(session.sessionId)?.label ?? session.title, since: known.get(session.sessionId)?.createdAt ?? session.updatedAt }))
  }

  #compose(): PanelState {
    const settings = this.#env.settings()
    // A chat has no tools to read a file by its name: what goes in whole only (a selection, the problems, a picture…).
    const backendState = this.#backend?.state
    const projection = this.#controller?.projection
    const offered = this.#blocker === undefined ? this.#offer(this.#offeredChips().filter((chip) => !isChat(projection?.conversation.preset) || chip.kind !== 'file')) : []
    // Without a monitor (no config.json to read the server from), the status line still follows the session.
    const facts = this.#monitor?.facts ?? { host: '', health: undefined, unreachable: false, notOutcrop: false, nextCheckAt: undefined, status: undefined }
    const now = this.#now()
    const status: StatusLine | undefined =
      this.#blocker !== undefined
        ? undefined
        : statusLine({
            now,
            server: facts,
            activity: projection?.activity,
            sessionId: projection?.conversation.sessionId,
            subagentsRunning: this.#runningChildren(),
            missingSince: projection === undefined ? undefined : this.#monitor?.missingSince(projection.conversation.sessionId),
          })
    return {
      blocker: this.#blocker,
      agent: agentView(backendState),
      server: this.#serverView(),
      status: withoutWordsNotWritten(status, projection?.conversation),
      conversation: this.#decorated(this.#conversationView()),
      composer: {
        costs: this.#chipCosts(offered),
        attach: { images: this.#imagesAllowed !== false, problems: true, changes: true },
        enabled: this.#blocker === undefined && backendState?.kind === 'ready',
        placeholder: PLACEHOLDER,
        offered: offered,
        modes: offeredModes(settings),
        newSession: { mode: settings.defaultMode, thinking: settings.thinking, keepGoing: settings.goals },
        keepGoing: this.#controller === undefined || this.#backend?.capabilities.goals !== true || isChat(this.#controller.projection.conversation.preset) ? false : this.#controller.projection.conversation.goal === undefined && (this.#hasGoalTools(this.#controller) || isBlank(this.#controller)),
        goalRounds: this.#goals.limit,
        meter: {
          compact: this.#backend?.capabilities.compact === true && projection !== undefined && !projection.conversation.running && projection.conversation.items.length > 0,
          continueNew: projection !== undefined && !projection.conversation.running && projection.conversation.items.length > 0 && this.#handoff === undefined && !isChat(projection.conversation.preset),
        },
        ...(this.#webSearchView() === undefined ? {} : { webSearch: this.#webSearchView() }),
        ...(this.#chatCost() === undefined ? {} : { chatCost: this.#chatCost() }),
      },
      notices: this.#firstRun !== undefined ? [] : this.#panelNotices(projection?.conversation.sessionId),
      settings: { sendWithEnter: settings.sendWithEnter, showThinking: settings.showThinking },
      folder: folderView(this.#env.folder()),
      privacy: this.#privacyNotes(),
      sessions: this.#sessionsView(),
      checkpoints: this.#checkpointsView(),
      answeredSites: this.#blocker === undefined ? this.#sessionSites.view : undefined,
      network: this.#blocker === undefined ? siteViews(this.#siteQuestions, (cwd) => this.#siteHere(cwd), projection?.conversation.sessionId, (id) => this.#sessionName(id)) : [],
      firstRun: this.#firstRun?.view(),
      privacyPanel: this.#privacy.shown ? privacyView(this.#privacy.facts, this.#privacy.checkedAt, this.#privacy.checking, this.#forgetView()) : undefined,
    }
  }

  // --- The first run (PLAN §4.3) ---

  /** What exists of Fieldbook, by its files. */
  #exists(paths: FieldbookPaths): Promise<Existing> {
    return (this.#setup.exists ?? whatExists)(paths)
  }

  /**
   * Show the first run (or keep it): only after the folder's own checks (a folder is open and trusted), with what
   * exists ticked. `false` where it cannot run here (no setup to run, or no usable folder).
   */
  async #beginFirstRun(seed: { readonly webSearch?: boolean; readonly allowSwitch?: boolean } = {}): Promise<boolean> {
    const spawnSetup = this.#setup.spawnSetup
    if (spawnSetup === undefined || this.#env.folder().kind !== 'ok') return false
    if (this.#firstRun === undefined) {
      const { paths, env } = this.#setup.paths(this.#env.settings().home)
      const existing = await this.#exists(paths)
      const saved = await readSaved(paths)
      if (this.#firstRun !== undefined) return true
      this.#firstRun = new FirstRun(
        {
          paths,
          env: setupEnvironment(env),
          spawn: spawnSetup,
          health: this.#setup.setupHealth ?? directHealth,
          confirm: (message, detail, action) => this.#env.confirm(message, detail, action),
          details: this.#env.setupDetails ?? { line: (text) => this.#env.log.info(`setup: ${text}`) },
          now: () => this.#now(),
          changed: () => this.#refresh(),
          log: this.#env.log,
        },
        existing,
        saved,
        seed,
      )
    }
    this.#blocker = undefined
    this.#starting = undefined
    this.#refresh()
    return true
  }

  /**
   * Whether the host offers the first run now: it shows it already, or Fieldbook is not installed or not connected,
   * or the panel's own notice (`notice`) is up: a token the server refused, or one without web search.
   */
  async #mayOpenFirstRun(notice: 'token-refused' | 'web-scope' | 'switch-scope'): Promise<boolean> {
    if (this.#firstRun !== undefined) return true
    if (this.#blocker !== undefined && ['not-installed', 'install-broken'].includes(this.#blocker.kind)) return true
    if (notice === 'switch-scope' ? this.#monitor?.facts.status?.you.maySwitch === 'scope' : this.#state.notices.some((each) => each.id === notice)) return true
    const { paths } = this.#setup.paths(this.#env.settings().home)
    return !(await this.#exists(paths)).connected
  }

  /**
   * "Keep using NAME": a first run begun while Fieldbook was connected, from which nothing has run or been written, is
   * left as it began, and the panel starts as before.
   */
  async #leaveFirstRun(): Promise<void> {
    const firstRun = this.#firstRun
    if (firstRun === undefined || !firstRun.mayLeave) return
    firstRun.dispose()
    this.#firstRun = undefined
    this.#starting = undefined
    this.#refresh()
    await this.start()
  }

  /** Start: the first run is left once every step is done (or nothing runs, and the person chose to leave it). */
  async #finishFirstRun(): Promise<void> {
    const firstRun = this.#firstRun
    if (firstRun === undefined || firstRun.running || !firstRun.view().ready) return
    firstRun.dispose()
    this.#firstRun = undefined
    this.#starting = undefined
    // The agent may run with what setup changed: the connection is made again from the files as they are now.
    await this.#disconnect()
    this.#refresh()
    // What works differently from Claude Code (the sandbox, the status line, undo): VS Code's walkthrough, once, here.
    void this.#env.command('walkthrough').catch((error: unknown) => this.#env.log.warn(`The walkthrough did not open: ${message(error)}`))
    await this.start()
  }

  // --- The privacy panel (PLAN §4.10) ---

  /**
   * Open or close the privacy panel. Each time it opens it reads and checks again: what it showed before is said as
   * being checked until then, never as current.
   */
  async showPrivacy(show: boolean): Promise<void> {
    this.#privacy.shown = show
    this.#refresh()
    if (show) await this.checkPrivacy()
  }

  /**
   * "Check again": read config.json and install.json again, run the lockdown check as the agent does before a start,
   * and look up where the server's name leads. Each line is made from this, and nothing from before.
   */
  async checkPrivacy(): Promise<void> {
    if (this.#privacy.checking) return
    this.#privacy.checking = true
    this.#refresh()
    try {
      const { paths, env } = this.#setup.paths(this.#env.settings().home)
      const files = await readPrivacyFiles(paths)
      const check: PrivacyCheck = files.config === undefined ? { state: 'not-run', why: files.configProblem ?? 'Fieldbook is not set up on this computer.' } : await (this.#setup.privacyCheck ?? runPrivacyCheck)(paths, agentEnvironment(env))
      const host = files.config === undefined ? undefined : new URL(files.config.server.url).hostname
      const address = host === undefined ? undefined : await (this.#setup.addressReach ?? addressReach)(host).catch((): AddressReach => ({ kind: 'unknown', why: 'its name could not be looked up here' }))
      const folders = this.#webFolders()
      this.#privacy.facts = {
        ...files,
        address,
        check,
        webFolders: folders.length,
        webHere: this.#folderReal !== undefined && folders.includes(this.#folderReal),
        fullAccessOffered: this.#env.settings().allowFullAccess,
        vscodeProxy: this.#env.proxy(),
        ...(this.#env.platform === undefined ? {} : { platform: this.#env.platform }),
      }
      await this.#readGrant()
      this.#privacy.checkedAt = this.#now()
    } catch (error) {
      // Nothing from before is left standing: every line says the configuration could not be read now.
      const why = `Fieldbook's configuration could not be read: ${message(error)}`
      this.#privacy.facts = { config: undefined, configProblem: why, install: undefined, address: undefined, check: { state: 'not-run', why }, webFolders: 0, webHere: false, fullAccessOffered: this.#env.settings().allowFullAccess, vscodeProxy: this.#env.proxy() }
      this.#privacy.checkedAt = this.#now()
      this.#env.log.error(`The privacy panel could not read Fieldbook's configuration: ${message(error)}`)
      this.#notice(words.failedAction('privacy', `The privacy panel could not read Fieldbook's configuration: ${showControls(message(error))}`))
    } finally {
      this.#privacy.checking = false
      this.#refresh()
    }
  }

  /** "Forget this folder" in the Privacy panel, where it is offered (Windows' sandbox, a folder open). */
  #forgetView(): PrivacyView['forget'] {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok' || !offersForget(this.#privacy.facts, folder.path)) return undefined
    const grant = this.#grant
    return { folder: showControls(folder.path), working: this.#forgetting, grant: grant?.kind ?? 'unknown', ...(grant?.kind === 'covers' ? { through: showControls(grant.through) } : {}) }
  }

  /** Windows: what the record of the folders' permissions says of the open folder, as last read (checkPrivacy). */
  async #readGrant(): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok' || !offersForget(this.#privacy.facts, folder.path)) {
      this.#grant = undefined
      return
    }
    try {
      const { paths } = this.#setup.paths(this.#env.settings().home)
      const record = await readAccessRecord(accessRecordFile(paths.stateDir))
      this.#grant = windowsGrantOf(record, [folder.path, ...(this.#folderReal === undefined ? [] : [this.#folderReal])])
    } catch {
      this.#grant = undefined
    }
  }

  /**
   * Windows' "Forget this folder": what Fieldbook's sandbox was given in the open folder (the permission entry of its
   * accounts' group, the Low label, the denials on .git and the protected names) taken back by the agent, which keeps
   * the record of them, once VS Code's own dialog has said what it does. Not while a session runs there (the agent
   * refuses it then). The next session in the folder gives them again.
   */
  async forgetFolder(): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok' || this.#forgetting || !offersForget(this.#privacy.facts, folder.path)) return
    await this.#readGrant()
    const grant = this.#grant
    const name = showControls(basename(folder.path) || folder.path)
    const where =
      grant?.kind === 'covers' && grant.through.toLowerCase() !== folder.path.toLowerCase() && grant.through.toLowerCase() !== (this.#folderReal ?? '').toLowerCase()
        ? `It was given through ${showControls(grant.through)}, which holds this folder: forgetting takes that back for the whole of it. `
        : grant?.kind === 'inside'
          ? `It was given folders inside this one (${String(grant.count)}): forgetting takes each back. `
          : ''
    const sure = await this.#env.confirm(
      `Take back what Fieldbook's sandbox was given in ${name}?`,
      `${showControls(folder.path)}\n\n${where}Fieldbook removes the permission its sandbox's accounts have there and the Low integrity label, and stops keeping .git and the protected files from them. Nothing in the folder is changed. The next session in this folder gives them again.`,
      'Forget this folder',
    )
    if (!sure) return
    this.#forgetting = true
    this.#notices.delete('forget-folder')
    this.#refresh()
    try {
      const { paths } = this.#setup.paths(this.#env.settings().home)
      const outcome = await (this.#setup.forgetFolder ?? forgetWindowsFolder)(paths, folder.path)
      const named = (folders: readonly string[]): string => (folders.length === 0 ? '' : ` (${folders.slice(0, 3).map(showControls).join(', ')}${folders.length > 3 ? `, and ${String(folders.length - 3)} more` : ''})`)
      const text =
        outcome.kind === 'forgotten'
          ? `Fieldbook's sandbox has nothing in this folder any more${named(outcome.folders)}.`
          : outcome.kind === 'none'
            ? "Fieldbook's record has nothing given to its sandbox for this folder, one that holds it, or one inside it: there was nothing to take back."
            : `Fieldbook could not take back everything its sandbox had in this folder${named(outcome.folders)}: ${showControls(outcome.problems.join(' '))} fieldbook uninstall tries again.`
      this.#env.log.info(`Forget this folder (${folder.path}): ${outcome.kind}.`)
      this.#notice({ id: 'forget-folder', tone: outcome.kind === 'incomplete' ? 'warning' : 'info', text, actions: [] })
    } catch (error) {
      const why =
        error instanceof ForgetError && error.code === 'not-running'
          ? "Fieldbook's agent is not running, and it keeps the record of what its sandbox was given: start a session, or choose Retry, then try again."
          : error instanceof ForgetError && error.code === 'not-ready'
            ? "Fieldbook's agent has not read its record of what its sandbox was given yet (it does when a session first starts): try again once a session has started."
            : showControls(message(error))
      this.#env.log.warn(`Forget this folder (${folder.path}) failed: ${message(error)}`)
      this.#notice({ id: 'forget-folder', tone: 'warning', text: `The folder was not forgotten. ${why}`, actions: [] })
    } finally {
      await this.#readGrant()
      this.#forgetting = false
      this.#refresh()
    }
  }

  /** The server, with what the subagent and workflow settings mean on it now (PLAN §4.9). */
  #serverView(): ServerView | undefined {
    const view = serverView(this.#monitor)
    if (view === undefined) return undefined
    const settings = this.#env.settings()
    const status = this.#monitor?.facts.status
    const size = sessionSize(this.#controller?.projection.conversation.context.used, status?.speed.readsTokS ?? undefined)
    const decision = decide(settings.subagents, status, this.#rootsRunning(), size)
    const monitor = this.#monitor
    const models = modelChoice({
      status,
      runningHere: this.#rootsRunning() > 0 || this.#controller?.projection.conversation.running === true,
      switchingHere: this.#switchUnderWay(),
      consoleKnown: monitor !== undefined && this.#links.known(monitor.serverUrl).console !== undefined,
      refusal: this.#switchRefusal,
      progress: this.#switchProgress()?.text,
      now: this.#now(),
    })
    return { ...view, subagents: subagentsLine(settings.subagents, decision, status), workflows: workflowsLine(settings.workflows, decision), rate: rateLine(status), ...(models === undefined ? {} : { models }) }
  }

  /** The switch's progress or outcome, as the notice and the Model section say it. */
  #switchProgress(): PanelNotice | undefined {
    const refusal = this.#switchRefusal
    if (refusal !== undefined && this.#askedSwitch === undefined) {
      return { id: 'model-switch', tone: 'warning', text: `The server did not switch to ${refusal.preset}: ${refusalWords(refusal.reason, refusal.message, refusal.retryAt)}`, actions: [] }
    }
    return switchNotice({ status: this.#monitor?.facts.status, asked: this.#askedSwitch, tokens: this.#controller?.projection.conversation.context.used })
  }

  /**
   * "Switch the server to Dense…" (DESIGN-model-choice §2.2): VS Code's own dialog says it changes the model for everyone
   * and what that costs, then the server is asked. It refuses, and says why, unless this computer may switch it now.
   */
  async switchModel(preset: string): Promise<void> {
    const monitor = this.#monitor
    const status = monitor?.facts.status
    const target = status?.presets?.find((candidate) => candidate.name === preset)
    if (monitor === undefined || status === null || status === undefined || target === undefined) {
      this.#notice(words.failedAction('switch', 'Fieldbook does not know that model of the server: open the server menu again.'))
      return
    }
    if (this.#rootsRunning() > 0 || this.#controller?.projection.conversation.running === true) {
      this.#notice(words.failedAction('switch', 'The server is switched between turns: wait for the running turn to finish, or stop it.'))
      return
    }
    // One at a time from here: a second would only be refused, and hide what became of the first.
    if (this.#switchUnderWay()) return
    this.#askingSwitch = true
    try {
      await this.#askSwitch(monitor, status, target, preset)
    } finally {
      this.#askingSwitch = false
      this.#refresh()
    }
  }

  /** A switch asked from here is being asked for, or has not ended yet as the status says. */
  #switchUnderWay(): boolean {
    const asked = this.#askedSwitch
    return this.#askingSwitch || (asked !== undefined && !switchEnded(this.#monitor?.facts.status, asked))
  }

  async #askSwitch(monitor: ServerMonitor, status: OutcropStatus, target: OutcropPreset, preset: string): Promise<void> {
    const running = status.presets?.find((candidate) => candidate.running === true)
    const dialog = switchDialog({
      host: monitor.host,
      label: target.label ?? preset,
      runningPreset: status.engine.preset ?? running?.name ?? null,
      bootPreset: status.presets?.find((candidate) => candidate.isDefault === true)?.name ?? null,
      estimateS: this.#switchEstimates.get(preset),
      tokens: this.#controller?.projection.conversation.context.used,
      readsPerSecond: target.speed.readsTokS ?? undefined,
    })
    if (!(await this.#env.confirm(dialog.message, dialog.detail, dialog.action))) return
    this.#notices.delete('failed:switch')
    try {
      const answer = await monitor.requestSwitch(preset)
      // What became of an earlier switch makes way for this one's answer, once it has come.
      if (answer.kind === 'started') {
        if (answer.estimateS !== null) this.#switchEstimates.set(preset, answer.estimateS)
        this.#switchRefusal = undefined
        this.#askedSwitch = { preset, at: answer.startedAt, requestId: answer.requestId }
        this.#askedSwitchAt = this.#now()
        this.#env.log.info(`Asked the server to switch to ${preset}.`)
      } else if (answer.kind === 'refused') {
        this.#askedSwitch = undefined
        this.#switchRefusal = { preset, reason: answer.reason, message: answer.message, retryAt: answer.retryAt }
        this.#env.log.info(`The server refused to switch to ${preset}: ${answer.reason ?? answer.message ?? `HTTP ${answer.status}`}.`)
      } else {
        this.#notice(words.failedAction('switch', "This server cannot be switched from Fieldbook (its Outcrop is older than that). Its owner can switch it in the Outcrop console."))
      }
    } catch (error) {
      this.#notice(words.failedAction('switch', `The server was not asked to switch: ${showControls(message(error))}`))
    }
  }

  /** What the status says of switches, kept: each preset's estimate, and the preset each session's last turn ended on. */
  #noteSwitches(): void {
    const status = this.#monitor?.facts.status
    if (status === null || status === undefined) return
    const running = status.engine.switch
    if (running !== null && running.estimateS !== null) this.#switchEstimates.set(running.to, running.estimateS)
    const preset = status.engine.preset
    if (preset !== null && status.engine.state === 'ready') {
      // A turn seen running has ended: the session ran on what runs now.
      for (const id of this.#seenRunning) {
        const session = this.#sessions.get(id)
        if (session !== undefined && !session.running) {
          this.#lastPreset.set(id, preset)
          this.#seenRunning.delete(id)
        }
      }
      for (const session of this.#sessions.values()) if (session.running && session.parentSessionId === undefined) this.#seenRunning.add(session.sessionId)
    }
    // An outcome said: it stays until the person sends again, or 10 minutes have passed (the server keeps it as long).
    const asked = this.#askedSwitch
    if (asked !== undefined && this.#now() - this.#askedSwitchAt > 600_000) this.#askedSwitch = undefined
  }

  /** Sessions seen with a turn running while the status was known: their preset is noted when the turn ends. */
  readonly #seenRunning = new Set<string>()

  /** The open session's conversation, with its goal as the keeper knows it (whether dsh starts its rounds by itself). */
  #conversationView(): PanelState['conversation'] {
    const controller = this.#controller
    if (controller === undefined) return undefined
    const conversation = controller.projection.conversation
    const goal = this.#goals.view(controller)
    return goal === conversation.goal ? conversation : { ...conversation, goal }
  }

  /** The last conversation decorated, and what it was made from: the same objects while nothing changed. */
  #decoratedFrom: { readonly conversation: Conversation; readonly byRule: string; readonly result: Conversation } | undefined

  /**
   * The open conversation, with what the host adds to its approvals: whether it offers a rule for one, and whether one
   * was allowed by a rule.
   */
  #decorated(conversation: Conversation | undefined): Conversation | undefined {
    if (conversation === undefined) return undefined
    const saved = `${this.#env.recall(BY_RULE_KEY) ?? ''}\n${this.#env.recall(BY_FOLDER_KEY) ?? ''}`
    const last = this.#decoratedFrom
    if (last !== undefined && last.conversation === conversation && last.byRule === saved) return last.result
    const byRule = new Set(parseIds(this.#env.recall(BY_RULE_KEY)))
    const byFolder = new Set(parseIds(this.#env.recall(BY_FOLDER_KEY)))
    const chat = isChat(conversation.preset)
    let changed = false
    const items = conversation.items.map((item) => {
      if (item.kind !== 'approval') return item
      const offered = !chat && item.answerable && ruleCandidate(item, conversation.mode)
      const allowed = item.state === 'allowed' && item.callId !== undefined && byRule.has(byRuleKey(conversation.sessionId, item.callId))
      const quiet = item.state === 'allowed' && item.callId !== undefined && byFolder.has(byRuleKey(conversation.sessionId, item.callId))
      if (offered === (item.ruleOffered === true) && allowed === (item.byRule === true) && quiet === (item.byFolder === true)) return item
      changed = true
      return { ...item, ruleOffered: offered, byRule: allowed, byFolder: quiet }
    })
    const result = changed ? { ...conversation, items } : conversation
    this.#decoratedFrom = { conversation, byRule: saved, result }
    return result
  }

  #sessionsView(): SessionsView {
    const capabilities = this.#backend?.capabilities
    const controller = this.#controller
    const waiting = new Set([...this.#pendingApprovals.values(), ...this.#pendingQuestions.values()].map((request) => request.interaction.sessionId))
    const conversation = controller?.projection.conversation
    const activity = controller?.projection.activity
    const current: SessionStatus | undefined =
      conversation === undefined || activity === undefined
        ? undefined
        : activity.waitingApproval || activity.waitingQuestion
          ? 'waiting'
          : conversation.running
            ? 'running'
            : conversation.items.length === 0 && activity.lastTurn === undefined
              ? 'new'
              : activity.continuable || activity.lastTurn?.outcome === 'error'
                ? 'failed'
                : 'finished'
    return {
      ...this.#list,
      rows: sessionRows({
        sessions: this.#sessions.values(),
        archived: this.#archived,
        deleted: this.#deleted,
        waiting,
        seen: this.#seen.all,
        current: conversation === undefined ? undefined : { id: conversation.sessionId, status: current, title: conversation.title, fullAccess: conversation.mode === 'fullAccess' },
        inFolder: (cwd) => this.#inFolder(cwd),
        allFolders: this.#list.allFolders,
        showArchived: this.#list.archived,
      }),
      search: this.#search,
      can: { search: capabilities?.search === true, branch: capabilities?.fork === true, archive: capabilities?.archive === true, delete: capabilities?.deleteSessions === true },
    }
  }

  #panelNotices(openSession: string | undefined): PanelNotice[] {
    const notices = [...this.#notices.values()]
    const elsewhere = new Set<string>()
    for (const request of [...this.#pendingApprovals.values(), ...this.#pendingQuestions.values()]) {
      const sessionId = request.interaction.sessionId
      if (sessionId === openSession || elsewhere.has(sessionId)) continue
      elsewhere.add(sessionId)
      const cwd = this.#sessions.get(sessionId)?.cwd
      notices.push(words.approvalElsewhere(sessionId, cwd, this.#inFolder(cwd), request.interaction.kind === 'questions' ? 'answer' : 'OK'))
    }
    notices.push(...siteNotices(this.#siteQuestions, (cwd) => this.#siteHere(cwd)))
    for (const notice of this.#nestedGit) if (this.#nestedGitHere(notice)) notices.unshift(words.nestedGitNotice(notice))
    // Windows: commands of this folder from before its permissions were renewed (a quiet note, with Stop), and those the
    // setting stopped.
    for (const note of this.#windowsCommands.older) if (this.#folderHere(note.folder)) notices.push(words.olderCommandsNotice(note))
    for (const notice of this.#windowsCommands.stopped) if (this.#folderHere(notice.folder)) notices.push(words.stoppedCommandsNotice(notice))
    const statusError = this.#monitor?.statusError
    const conversation = this.#controller?.projection.conversation
    // Only when the open session's own last turn was cut off: a restart of the agent alone cuts nothing off.
    const activity = this.#controller?.projection.activity
    if (activity !== undefined && !activity.running && (activity.lastTurn?.outcome === 'interrupted' || activity.lastTurn?.outcome === 'forked')) notices.push(words.turnCutOff(activity.lastTurn.outcome))
    const mode = conversation?.mode
    const offered = mode !== undefined && offeredModes(this.#env.settings()).some((option) => option.mode === mode)
    // Full access is said at the top, in red, for as long as the session is in it.
    if (mode === 'fullAccess') notices.unshift(words.fullAccessOn(offered))
    else if (mode !== undefined && !offered) notices.push(words.modeNotOffered(MODES[mode].label, MODES[mode].description))
    const web = this.#webSearchView()
    if (web?.state === 'restart') notices.push({ id: 'web-restart', tone: 'info', text: RESTART_TEXT, actions: [{ id: 'restartAgent', label: 'Restart the agent' }] })
    else if (web?.state === 'no-scope') notices.push({ id: 'web-scope', tone: 'warning', text: NO_SCOPE_TEXT, actions: [{ id: 'pairAgain', label: 'How to grant it' }, { id: 'restartAgent', label: 'Restart the agent' }] })
    const lastError = conversation?.items.findLast((item) => item.kind === 'summary')
    if (statusError !== undefined) notices.push(words.tokenRefused(statusError.code === 'forbidden'))
    else if (lastError?.kind === 'summary' && lastError.error?.startsWith("The server no longer accepts this computer's token") === true) notices.push(words.tokenRefused(false))
    if (this.#monitor?.facts.notOutcrop === true) notices.push(words.notOutcrop(this.#monitor.host, this.#links.known(this.#monitor.serverUrl).startos !== undefined))
    // From dsh's structured error, never from what a tool printed: a command can print anything.
    if (conversation?.items.some((item) => item.kind === 'tool' && item.errorCode === SANDBOX_UNAVAILABLE) === true) notices.push(words.noSandbox())
    // Undo is off for this folder (no git, say): said once, where the panel's notices are (PLAN §4.12).
    const checkpoints = this.#checkpoints
    const off = checkpoints !== undefined && checkpoints.sessionId === openSession ? offText(checkpoints.availability) : undefined
    if (off !== undefined) notices.push({ id: 'checkpoints-off', tone: 'info', text: off, actions: [] })
    // The server's model: a switch under way or just ended, the model changed under this session, a context too small.
    const switching = this.#switchProgress()
    if (switching !== undefined) notices.push(switching)
    const status = this.#monitor?.facts.status
    const changed = switching === undefined && openSession !== undefined ? modelChangedNotice(status, this.#lastPreset.get(openSession), conversation?.context.used) : undefined
    if (changed !== undefined) notices.push(changed)
    const gap = contextGapNotice(status, conversation?.context.window)
    if (gap !== undefined) notices.push(gap)
    // This computer's conversations taking turns on the server (PLAN §4.9).
    const turns = takingTurns(this.#monitor?.facts.status, this.#rootsRunning(), this.#subagentsRunning(), conversation?.context.used, this.#monitor?.facts.status?.speed.readsTokS ?? undefined)
    if (turns !== undefined) notices.push(turns)
    // Near the token's limit of requests a minute (PLAN §3.4): the open session's attempts in the last minute.
    const since = this.#now() - 60_000
    const recent = this.#controller?.projection.memory.events.filter((event) => event.type === 'assistant/attempt' && event.time >= since).length ?? 0
    const rate = rateNotice(this.#monitor?.facts.status, recent)
    if (rate !== undefined) notices.push(rate)
    // The session is long: starting fresh will be faster (PLAN §4.8), said between turns until dismissed.
    const used = conversation?.context.used
    if (this.#handoff !== undefined && this.#handoff.sessionId === openSession) notices.push({ id: 'handoff', tone: 'info', text: HANDOFF_WAITING, actions: [] })
    else if (conversation !== undefined && used !== undefined && used >= this.#env.settings().sessionBudgetTokens && !conversation.running && !this.#budgetDismissed.has(conversation.sessionId)) {
      notices.push(budgetNotice(used, this.#monitor?.facts.status?.speed.readsTokS ?? undefined, this.#backend?.capabilities.compact === true, !isChat(conversation.preset)))
    }
    return notices
  }

  /**
   * The editor's chips, then what was attached for this folder, each once. The editor's file or selection is not
   * offered by itself when its name says it may hold secrets (`.env`, a key): it goes only when the person attaches it.
   */
  #offeredChips(): ContextChip[] {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return []
    // Each looked at once in a while (its real path's name, its other names): until it has been, it is not offered.
    const version = Math.floor(this.#now() / 30_000)
    const editor = this.#env.offeredChips().filter((chip) => !('path' in chip) || chip.path === undefined || this.#mayOffer(folder.path, chip.path, version))
    const chips: ContextChip[] = []
    for (const chip of [...editor, ...this.#attachments.chips(folder.path)]) if (!chips.some((other) => chipKey(other) === chipKey(chip))) chips.push(chip)
    return chips
  }

  /** Whether the editor's file may be offered by itself, as last looked at (`mayOfferByItself`); looked at when not known. */
  readonly #offerChecks = new Map<string, boolean | 'working'>()
  /** The looks not finished yet: a message sent meanwhile waits for them. */
  readonly #offerPending = new Set<Promise<void>>()

  /** Every look at the editor's file finished, and drawn: before a message's chips are taken, and once started. */
  async #offerSettled(): Promise<void> {
    if (this.#offerPending.size === 0) return
    await Promise.all([...this.#offerPending])
    this.#refresh()
  }

  #mayOffer(folder: string, path: string, version: number): boolean {
    if (isSecretName(path)) return false
    const key = `${folder}\0${path}\0${version}`
    const known = this.#offerChecks.get(key)
    if (typeof known === 'boolean') return known
    if (known === undefined) {
      this.#offerChecks.set(key, 'working')
      if (this.#offerChecks.size > 200) this.#offerChecks.delete(this.#offerChecks.keys().next().value as string)
      const pending: Promise<void> = mayOfferByItself(folder, path)
        .catch(() => false)
        .then((may) => {
          this.#offerChecks.set(key, may)
          this.#offerPending.delete(pending)
          if (may) this.#refresh()
        })
      this.#offerPending.add(pending)
    }
    return false
  }

  /** What each chip offered costs: an attachment's from when it was attached, the editor's worked out in the background. */
  #chipCosts(chips: readonly ContextChip[]): ChipCost[] {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return []
    const speed = this.#monitor?.facts.status?.speed.readsTokS ?? undefined
    const attached = new Map(this.#attachments.costs(folder.path).map((cost) => [cost.key, cost]))
    // The editor's chips are looked at again every half minute: a file changes as it is edited.
    const version = `${Math.floor(this.#now() / 30_000)}:${speed ?? ''}`
    return chips.flatMap((chip) => {
      const known = attached.get(chipKey(chip))
      if (known !== undefined) return [known]
      const cost =
        chip.kind === 'file'
          ? this.#costs.get(folder.path, chip, version, async () => fileCost(folder.path, chip, speed, await this.#noFollow()))
          : chip.kind === 'selection'
            ? this.#costs.get(folder.path, chip, version, async () => {
                const selected = await this.#env.selection(chip.path, chip.lines)
                return selected === undefined ? undefined : textCost(chip, selected.text, speed)
              })
            : undefined
      return cost === undefined ? [] : [cost]
    })
  }

  /** What this window's configuration means for where requests go: said where the panel introduces itself. */
  #privacyNotes(): readonly string[] {
    const proxy = this.#env.proxy()
    return proxy === undefined ? [] : [words.proxyNote(proxy, this.#monitor?.host)]
  }

  #now(): number {
    return this.#setup.now?.() ?? Date.now()
  }

  /**
   * How a file of the folder is reached without a link on the way, to read it for the message: Linux's own; on macOS
   * and Windows the system's calls through koffi from Fieldbook's copy of dsh (none before setup put it there).
   */
  async #noFollow(): Promise<NoFollowMethod> {
    if (this.#setup.noFollow !== undefined) return this.#setup.noFollow()
    return this.#paths === undefined ? noFollowMethod() : noFollowMethodFor(this.#paths.installJson)
  }

  /** "@ File": a file of the folder the person picks joins what the message box offers; only one really inside it. */
  async #pickFile(): Promise<void> {
    const path = await this.#env.pickFile()
    if (path === undefined) return
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    await this.attachFile(resolve(folder.path, path), path)
  }

  /**
   * "Add File to Fieldbook" (the Explorer, an editor's tab), and the @ picker: a file of the folder joins what the
   * message box offers, with its cost. Only a file really inside the folder this panel works on: one of another
   * folder of the workspace is refused, and said.
   */
  async attachFile(path: string, shown = path): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    const inside = await underFolder(resolve(folder.path, path), folder.path)
    if (inside === undefined) {
      this.#notice(words.failedAction('chips', `Fieldbook attaches only files inside this folder: ${showControls(shown)} is not.`))
      return
    }
    const chip: ContextChip = { kind: 'file', path: relative(folder.path, inside).split(sep).join('/') }
    const speed = this.#monitor?.facts.status?.speed.readsTokS ?? undefined
    const cost = await fileCost(folder.path, chip, speed, await this.#noFollow())
    if (cost === undefined) {
      this.#notice(words.failedAction('chips', `Fieldbook attaches only files inside this folder: ${showControls(shown)} is not.`))
      return
    }
    this.#attachments.add(folder.path, chip, undefined, cost)
    this.#refresh()
  }

  /** "Add Selection to Fieldbook": lines of a file of the folder, as the editor has them now, join what the message box offers. */
  async attachSelection(path: string, lines: { readonly start: number; readonly end: number }): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    const inside = await underFolder(resolve(folder.path, path), folder.path)
    if (inside === undefined) {
      this.#notice(words.failedAction('chips', `Fieldbook attaches only lines of files inside this folder: ${showControls(path)} is not.`))
      return
    }
    const relativePath = relative(folder.path, inside).split(sep).join('/')
    const selected = await this.#env.selection(relativePath, lines)
    if (selected === undefined) return
    const chip: ContextChip = { kind: 'selection', path: relativePath, lines }
    this.#attachments.add(folder.path, chip, { kind: 'text', text: selected.text }, textCost(chip, selected.text, this.#monitor?.facts.status?.speed.readsTokS ?? undefined))
    this.#refresh()
  }

  /**
   * "Fix with Fieldbook", the quick fix on a problem VS Code reports: the problem and the lines around it (no more of
   * the file) join what the message box offers, and its words go in the message box.
   */
  async fixProblem(problem: Problem, first: number, lines: readonly string[], language: string | undefined): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    const shown = inFolder(problem.path, folder.path)
    if (shown === undefined || (await underFolder(problem.path, folder.path)) === undefined) {
      this.#notice(words.failedAction('chips', `Fieldbook works on ${showControls(basename(folder.path))} in this panel: that problem is in a file outside it.`))
      return
    }
    const chip: ContextChip = { kind: 'problems', path: shown, line: problem.line, id: Attachments.id() }
    const text = problemText(problem, shown, first, lines, language)
    this.#attachments.add(folder.path, chip, { kind: 'text', text }, textCost(chip, text, this.#monitor?.facts.status?.speed.readsTokS ?? undefined))
    this.#refresh()
    this.#giveBack('Fix the attached problem.')
  }

  /**
   * The message box's attach menu: the problems VS Code reports in the open file or in the folder, the uncommitted
   * changes, or a picture chosen in VS Code's own file dialog. Each is read now, and is what the message sends.
   */
  async attach(what: 'problems-file' | 'problems-folder' | 'changes' | 'picture'): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return
    const speed = this.#monitor?.facts.status?.speed.readsTokS ?? undefined
    switch (what) {
      case 'problems-file':
      case 'problems-folder': {
        const file = what === 'problems-file' ? this.#env.offeredChips().find((chip) => chip.kind === 'file' || chip.kind === 'selection') : undefined
        const path = file !== undefined && 'path' in file ? file.path : undefined
        if (what === 'problems-file' && path === undefined) {
          this.#notice(words.failedAction('chips', 'No file of this folder is open in the editor: its problems cannot be attached.'))
          return
        }
        // Only problems of files really inside the folder (their real paths: a link in it may lead out).
        const reported = this.#env.problems().filter((problem) => inFolder(problem.path, folder.path) !== undefined)
        const inside = (await Promise.all(reported.slice(0, 2000).map(async (problem) => ((await underFolder(problem.path, folder.path)) === undefined ? [] : [problem])))).flat()
        const found = problemsText(inside, folder.path, path)
        if (found === undefined) {
          this.#notice({ id: 'failed:chips', tone: 'info', text: `VS Code reports no problems in ${path === undefined ? 'this folder' : showControls(path)}.`, actions: [] })
          return
        }
        const chip: ContextChip = { kind: 'problems', path, id: Attachments.id() }
        this.#attachments.add(folder.path, chip, { kind: 'text', text: found.text }, textCost(chip, found.text, speed))
        break
      }
      case 'changes': {
        const changes = await this.#env.changes(folder.path)
        if (changes === undefined) {
          this.#notice({ id: 'failed:chips', tone: 'info', text: "VS Code's Git knows no repository for this folder, so its changes cannot be attached.", actions: [] })
          return
        }
        const made = await changesText(changes)
        if (made === undefined) {
          this.#notice({ id: 'failed:chips', tone: 'info', text: 'Nothing in this folder has changed since the last commit.', actions: [] })
          return
        }
        const chip: ContextChip = { kind: 'changes', id: Attachments.id() }
        this.#attachments.add(folder.path, chip, { kind: 'text', text: made.text }, textCost(chip, made.text, speed))
        break
      }
      case 'picture': {
        if (!(await this.#imagesTaken())) return
        const picked = await this.#env.pickPicture()
        if (picked === undefined) return
        this.#addPicture(folder.path, picked.name, picked.bytes)
        break
      }
    }
    this.#refresh()
  }

  /** A picture pasted or dropped into the message box: what the person put there, checked as any picture is. */
  async #attachPasted(name: string, data: string): Promise<void> {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok' || !(await this.#imagesTaken())) return
    this.#addPicture(folder.path, name, Buffer.from(data, 'base64'))
    this.#refresh()
  }

  #addPicture(folder: string, name: string, bytes: Uint8Array): void {
    if (this.#attachments.chips(folder).filter((chip) => chip.kind === 'image').length >= MAX_IMAGES) {
      this.#notice(words.failedAction('chips', `A message takes at most ${MAX_IMAGES} pictures.`))
      return
    }
    const picture = takePicture(name, bytes)
    if ('refused' in picture) {
      this.#notice(words.failedAction('chips', picture.refused))
      return
    }
    const chip: ContextChip = { kind: 'image', name: picture.name, id: Attachments.id() }
    this.#attachments.add(folder, chip, { kind: 'picture', picture }, pictureCost(chip, picture))
  }

  /** Whether the model takes pictures, as Fieldbook's config says (`model.images`); said when it does not. */
  #imagesAllowed: boolean | undefined

  async #imagesTaken(): Promise<boolean> {
    if (this.#paths !== undefined) {
      const config = await loadConfig(this.#paths.configJson).catch(() => undefined)
      this.#imagesAllowed = config?.model.images ?? true
    }
    if (this.#imagesAllowed === false) {
      this.#notice(words.failedAction('chips', "This server's model does not read pictures (Fieldbook's config says so: model.images is off)."))
      this.#refresh()
      return false
    }
    return true
  }

  /** Take back a chip the person attached (the panel's ✕), for this folder. */
  #unattach(key: string): void {
    const folder = this.#env.folder()
    if (folder.kind === 'ok' && this.#attachments.remove(folder.path, key)) this.#refresh()
  }

  /** Remember the chips offered to the panel, the last few dozen: a message may be sent just after the editor moved. */
  #offer(chips: readonly ContextChip[]): readonly ContextChip[] {
    const folder = this.#env.folder()
    if (folder.kind !== 'ok') return []
    for (const chip of chips) {
      const key = offerKey(folder.path, chip)
      this.#offered.delete(key)
      this.#offered.add(key)
    }
    for (const key of [...this.#offered].slice(0, Math.max(0, this.#offered.size - 64))) this.#offered.delete(key)
    return chips
  }
}

/** A chip offered for a folder, as a key: accepted only with that folder's session. */
function offerKey(folder: string, chip: ContextChip): string {
  return `${folder}\0${chipKey(chip)}`
}

/** dsh's list says the session has a goal that is active (its summary's `goal` value; it may be older than now). */
function listedGoalActive(session: SessionSummary): boolean {
  const goal = session.projections['goal']
  if (typeof goal !== 'object' || goal === null) return false
  const inner = (goal as Record<string, unknown>)['goal']
  return typeof inner === 'object' && inner !== null && (inner as Record<string, unknown>)['phase'] === 'active'
}

/** The preset dsh's list says a session has, when it says. */
function presetOf(session: SessionSummary | undefined): string | undefined {
  const preset = session?.projections['agentPreset']
  return typeof preset === 'string' ? preset : undefined
}

/** Nothing was sent in the session yet. */
function isBlank(controller: SessionController): boolean {
  const projection = controller.projection
  return projection.conversation.items.length === 0 && projection.activity.lastTurn === undefined && !projection.conversation.running
}

/**
 * Where a call really acts, symbolic links followed, when that differs from its path: for the confirmation, which
 * names the real folder (a `workdir` through a link can lead anywhere).
 */
async function realLocation(path: string | undefined, folder: string | undefined): Promise<RealLocation | undefined> {
  const facts = await realFacts(path, folder)
  return facts === undefined || facts.real === path ? undefined : { path: facts.real, outside: facts.outside }
}

/**
 * Where a path really is, symbolic links followed: its real path, whether that is outside the folder (both real),
 * and whether it is a file other programs run on their own.
 */
async function realFacts(path: string | undefined, folder: string | undefined): Promise<{ real: string; outside: boolean; protectedFile: boolean } | undefined> {
  if (path === undefined || !isAbsolute(path)) return undefined
  const [real, realFolder] = await Promise.all([realPathOf(path), folder === undefined ? undefined : realPathOf(folder)])
  if (real === undefined) return undefined
  return { real, outside: realFolder !== undefined && !isInside(real, realFolder), protectedFile: isProtectedPath(real, realFolder) }
}

function folderView(folder: ReturnType<HostEnvironment['folder']>): PanelState['folder'] {
  if (folder.kind !== 'ok') return undefined
  const roots = folder.several === true ? (folder.roots ?? []).map((path) => ({ path, name: basename(path) || path })) : []
  return { path: folder.path, name: basename(folder.path) || folder.path, several: folder.several === true, roots }
}

/**
 * "Send again" sends the person's own last message: with none in view (history that begins later), the line offers
 * Continue instead, which says what it sends.
 */
function withoutWordsNotWritten(status: StatusLine | undefined, conversation: PanelState['conversation']): StatusLine | undefined {
  if (status === undefined || !status.actions.some((action) => action.id === 'sendAgain')) return status
  if (conversation?.items.some((item) => item.kind === 'user') === true) return status
  return { ...status, actions: status.actions.map((action) => (action.id === 'sendAgain' ? { id: 'continue', label: 'Continue' } : action)) }
}

/** Session IDs, from what `remember` was given: none when it was not a list of them. */
function parseIds(saved: string | undefined): string[] {
  if (saved === undefined) return []
  try {
    const value: unknown = JSON.parse(saved)
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(-500) : []
  } catch {
    return []
  }
}

/** The key under which the session a folder last had is remembered. */
function sessionKey(folder: string): string {
  return `fieldbook.session:${folder}`
}

function agentView(state: ConnectionState | undefined): AgentView {
  switch (state?.kind) {
    case undefined:
    case 'idle':
    case 'closed':
      return { state: 'off', dshVersion: undefined }
    case 'connecting':
      return { state: 'starting', dshVersion: undefined }
    case 'reconnecting':
      return { state: 'reconnecting', dshVersion: undefined }
    case 'failed':
      return { state: 'failed', dshVersion: undefined }
    case 'ready':
      return { state: 'ready', dshVersion: state.dshVersion }
  }
}

function serverView(monitor: ServerMonitor | undefined): ServerView | undefined {
  if (monitor === undefined) return undefined
  const facts = monitor.facts
  const health = facts.health
  const state: ServerView['state'] = facts.unreachable
    ? 'unreachable'
    : facts.notOutcrop
      ? 'not-outcrop'
      : health === undefined
        ? 'unknown'
        : health.status === 'loading' || health.loaded === false
          ? 'loading'
          : health.status === 'switching'
            ? 'switching'
            : 'ok'
  const status = facts.status ?? undefined
  return { host: facts.host, state, preset: status?.engine.preset ?? undefined, readsPerSecond: status?.speed.readsTokS ?? undefined, checkedAt: monitor.checkedAt }
}

/**
 * The server's monitor, from config.json, the token in dsh's credentials file, and the server's own certificate
 * authority where config.json names one (trusted for the server's origin alone).
 */
async function defaultMonitor(paths: FieldbookPaths): Promise<ServerMonitor | undefined> {
  const config = await loadConfig(paths.configJson)
  if (config === undefined) return undefined
  return new ServerMonitor({ serverUrl: config.server.url, token: () => readToken(paths.credentialsFile), trust: () => serverTrustOf(paths, config) })
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

