// What the host sends, checked before the panel draws it. The host is Fieldbook's own, but a bug there (or a message
// that is not the host's) must not leave the page drawing half a state, or nothing: a message that does not have the
// shape of the model is not applied, and the page asks for the whole state again (bridge.ts, `parseHostMessage`).
//
// Each check is a type guard built from smaller ones; `record` takes one for every field of the type, so that the
// compiler says when a field of the model has none. A field that may be `undefined` may also be missing: JSON leaves
// such fields out.
import type {
  Action,
  ActionId,
  AgentView,
  AnsweredSiteView,
  ApprovalItem,
  Blocker,
  BlockerKind,
  ChangedFileView,
  CheckLine,
  FirstRunStepState,
  FirstRunView,
  PrivacyLine,
  PrivacyView,
  SetupProblem,
  ChipCost,
  CheckpointsView,
  Composer,
  ContextChip,
  Conversation,
  FileDiff,
  FolderView,
  GoalView,
  Item,
  LineRange,
  Mode,
  ModelChoice,
  ModelOption,
  NoticeItem,
  NoticeKind,
  PanelNotice,
  PanelSettings,
  PanelState,
  Phase,
  PlanItem,
  PlanState,
  ProposedChange,
  Question,
  QuestionItem,
  QueuedMessage,
  ServerView,
  SessionRow,
  SessionStatus,
  SessionsView,
  SessionSitesView,
  SiteQuestionView,
  StatusLine,
  SummaryItem,
  TextItem,
  ThinkingItem,
  Todo,
  TokenCount,
  ToolDetail,
  ToolItem,
  ToolState,
  TurnChanges,
  TurnOutcome,
  UserItem,
  WebSearchView,
} from './model.ts'

export type Guard<T> = (value: unknown) => value is T

/**
 * Where the last check that failed found what it did not expect: field names and places in lists, innermost last
 * (`conversation.items[3].state`). Names of the model only, never what the value was: it is fit for a log.
 */
let failedAt: string[] = []

/** Checks `value`, and says where it failed: `undefined` when it did not. */
export function whereItFails(guard: Guard<unknown>, value: unknown): string | undefined {
  failedAt = []
  if (guard(value)) return undefined
  return failedAt.join('').replace(/^\./, '') || '(the whole)'
}

/** Notes that the check failed at `step`, below the steps noted already. */
export function failed(step: string): false {
  failedAt.unshift(step)
  return false
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export const isString: Guard<string> = (value): value is string => typeof value === 'string'
export const isBoolean: Guard<boolean> = (value): value is boolean => typeof value === 'boolean'
export const isNumber: Guard<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value)

export function optional<T>(guard: Guard<T>): Guard<T | undefined> {
  return (value): value is T | undefined => value === undefined || guard(value)
}

export function arrayOf<T>(guard: Guard<T>): Guard<readonly T[]> {
  return (value): value is readonly T[] => Array.isArray(value) && value.every((each, index) => guard(each) || failed(`[${index}]`))
}

export function oneOf<const T extends string>(...values: readonly T[]): Guard<T> {
  return (value): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)
}

/** An object with every field of `T` as its guard says. Fields it does not name are let through: they are not drawn. */
export function record<T>(fields: { readonly [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  const entries = Object.entries(fields) as [string, Guard<unknown>][]
  return (value): value is T => isRecord(value) && entries.every(([key, guard]) => guard(value[key]) || failed(`.${key}`))
}

/** One of several shapes, told apart by the string in `tag`. */
export function tagged<T>(tag: string, shapes: Readonly<Record<string, Guard<T>>>): Guard<T> {
  return (value): value is T => {
    if (!isRecord(value)) return false
    const kind = value[tag]
    if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return failed(`.${tag}`)
    return (shapes[kind] as Guard<T>)(value)
  }
}

// --- The model, field by field ---

const MODES = oneOf<Mode>('edit', 'askBeforeEdits', 'plan', 'fullAccess')
const ACTION_IDS = oneOf<ActionId>(
  'install',
  'update',
  'checkAgain',
  'startAgent',
  'openFolder',
  'manageTrust',
  'runDoctor',
  'showLog',
  'retry',
  'tryNow',
  'sendAgain',
  'continue',
  'newSession',
  'chooseFolder',
  'openSession',
  'showOutput',
  'restoreSession',
  'leaveFullAccess',
  'restartAgent',
  'manageRules',
  'newChat',
  'compactNow',
  'continueNew',
  'dismissBudget',
  'showSetupDetails',
  'setUpSandbox',
  'openConsole',
  'pasteToken',
  'compareAgain',
  'usePlainHttp',
  'checkPrivacy',
  'forgetFolder',
  'pairAgain',
  'changeServer',
  'openStartos',
  'serverMenu',
  'switchModel',
  'pairForSwitch',
  'openServerConsole',
  'dismissNestedGit',
  'stopOlderCommands',
  'dismissStoppedCommands',
)
const TONES = oneOf('info', 'warning', 'error')

const isLineRange = record<LineRange>({ start: isNumber, end: isNumber })
const isChip: Guard<ContextChip> = tagged<ContextChip>('kind', {
  file: record<Extract<ContextChip, { kind: 'file' }>>({ kind: oneOf('file'), path: isString }),
  selection: record<Extract<ContextChip, { kind: 'selection' }>>({ kind: oneOf('selection'), path: isString, lines: isLineRange }),
  image: record<Extract<ContextChip, { kind: 'image' }>>({ kind: oneOf('image'), name: isString, id: optional(isString) }),
  problems: record<Extract<ContextChip, { kind: 'problems' }>>({ kind: oneOf('problems'), path: optional(isString), line: optional(isNumber), id: optional(isString) }),
  changes: record<Extract<ContextChip, { kind: 'changes' }>>({ kind: oneOf('changes'), id: optional(isString) }),
})
const isTodo = record<Todo>({ content: isString, status: isString })
const isAction = record<Action>({ id: ACTION_IDS, label: isString, target: optional(isString) })

const base = { id: isString, turn: optional(isNumber), time: isNumber } as const

const isUser = record<UserItem>({ ...base, kind: oneOf('user'), text: isString, chips: arrayOf(isChip), steered: isBoolean })
const isThinking = record<ThinkingItem>({ ...base, kind: oneOf('thinking'), text: isString, streaming: isBoolean, durationMs: optional(isNumber) })
const isText = record<TextItem>({ ...base, kind: oneOf('text'), text: isString, streaming: isBoolean, interrupted: isBoolean })

const isFileDiff = record<FileDiff>({ path: isString, oldText: isString, newText: isString })
const isProposed = record<ProposedChange>({
  kind: oneOf('edit', 'write'),
  oldText: isString,
  newText: isString,
  replaceAll: isBoolean,
  oldLines: isNumber,
  newLines: isNumber,
  oldCut: isNumber,
  newCut: isNumber,
})
type Detail<K extends ToolDetail['tool']> = Extract<ToolDetail, { tool: K }>
const isDetail: Guard<ToolDetail> = tagged<ToolDetail>('tool', {
  command: record<Detail<'command'>>({
    tool: oneOf('command'),
    command: isString,
    description: optional(isString),
    fullAccess: isBoolean,
    runsIn: optional(isString),
    outsideFolder: isBoolean,
    exitCode: optional(isNumber),
    background: isBoolean,
  }),
  read: record<Detail<'read'>>({ tool: oneOf('read'), path: isString, lines: optional(isLineRange) }),
  search: record<Detail<'search'>>({ tool: oneOf('search'), pattern: isString, path: optional(isString), found: optional(isNumber) }),
  edit: record<Detail<'edit'>>({ tool: oneOf('edit'), path: isString, added: isNumber, removed: isNumber, created: isBoolean, diffs: arrayOf(isFileDiff), proposed: optional(isProposed) }),
  todo: record<Detail<'todo'>>({ tool: oneOf('todo'), todos: arrayOf(isTodo) }),
  job: record<Detail<'job'>>({ tool: oneOf('job'), jobId: optional(isString) }),
  web: record<Detail<'web'>>({ tool: oneOf('web'), query: optional(isString), url: optional(isString) }),
  other: record<Detail<'other'>>({ tool: oneOf('other'), arguments: isString }),
})
const isTool = record<ToolItem>({
  ...base,
  kind: oneOf('tool'),
  callId: isString,
  name: isString,
  title: isString,
  state: oneOf<ToolState>('preparing', 'running', 'done', 'failed', 'cancelled'),
  detail: isDetail,
  endedAt: optional(isNumber),
  output: optional(isString),
  outputTruncated: isBoolean,
  errorCode: optional(isString),
  following: isBoolean,
})
const isApproval = record<ApprovalItem>({
  ...base,
  kind: oneOf('approval'),
  callId: optional(isString),
  toolItemId: optional(isString),
  callKnown: isBoolean,
  toolName: isString,
  subject: isString,
  subjectShown: isString,
  subjectLines: isNumber,
  fullAccess: isBoolean,
  runsIn: optional(isString),
  path: optional(isString),
  realPath: optional(isString),
  outsideFolder: isBoolean,
  background: isBoolean,
  change: optional(isProposed),
  reason: optional(isString),
  changedFilesItRuns: arrayOf(isString),
  state: oneOf('waiting', 'allowed', 'denied', 'gone'),
  answerable: isBoolean,
  confirmation: optional(oneOf('full-access', 'protected-file')),
  ruleOffered: optional(isBoolean),
  byRule: optional(isBoolean),
  byFolder: optional(isBoolean),
  pathUnclear: optional(isBoolean),
  guardReason: optional(isString),
})
const isQuestion = record<Question>({
  id: isString,
  question: isString,
  header: optional(isString),
  detail: optional(isString),
  options: arrayOf(record<Question['options'][number]>({ label: isString, description: optional(isString) })),
  multiSelect: isBoolean,
})
const isQuestionItem = record<QuestionItem>({ ...base, kind: oneOf('question'), callId: optional(isString), questions: arrayOf(isQuestion), state: oneOf('waiting', 'answered', 'gone'), answerable: isBoolean })
const isPlan = record<PlanItem>({
  ...base,
  kind: oneOf('plan'),
  callId: optional(isString),
  title: optional(isString),
  markdown: isString,
  state: oneOf<PlanState>('proposed', 'approved', 'rejected', 'set-aside'),
  answerable: isBoolean,
})
const isNoticeItem = record<NoticeItem>({
  ...base,
  kind: oneOf('notice'),
  notice: oneOf<NoticeKind>('woke', 'goal', 'compaction', 'retry', 'error', 'mode', 'unknown'),
  tone: TONES,
  text: isString,
  detail: optional(isString),
})
const isTokens = record<TokenCount>({ read: isNumber, reused: isNumber, written: isNumber })
const isSummary = record<SummaryItem>({
  ...base,
  kind: oneOf('summary'),
  outcome: oneOf<TurnOutcome>('completed', 'stopped', 'error', 'max-tokens', 'blocked', 'interrupted', 'forked', 'other'),
  reason: isString,
  durationMs: optional(isNumber),
  tokens: optional(isTokens),
  steps: isNumber,
  filesChanged: arrayOf(isString),
  error: optional(isString),
})

export const isItem: Guard<Item> = tagged<Item>('kind', {
  user: isUser,
  thinking: isThinking,
  text: isText,
  tool: isTool,
  approval: isApproval,
  question: isQuestionItem,
  plan: isPlan,
  notice: isNoticeItem,
  summary: isSummary,
})

const isQueued = record<QueuedMessage>({ id: isString, text: isString, chips: arrayOf(isChip), steering: isBoolean, editable: isBoolean })

const CONVERSATION_FIELDS = {
  sessionId: isString,
  cwd: optional(isString),
  workingDirectory: optional(isString),
  title: optional(isString),
  preset: optional(isString),
  mode: optional(MODES),
  thinking: isBoolean,
  running: isBoolean,
  todos: optional(arrayOf(isTodo)),
  items: arrayOf(isItem),
  queued: arrayOf(isQueued),
  hasOlder: isBoolean,
  context: record<Conversation['context']>({ window: optional(isNumber), used: optional(isNumber) }),
  goal: optional(
    record<GoalView>({
      objective: isString,
      phase: oneOf('active', 'paused', 'blocked'),
      rounds: isNumber,
      maxRounds: isNumber,
      blocked: optional(isString),
      exhausted: isBoolean,
      waiting: isBoolean,
    }),
  ),
} as const

export const isConversation = record<Conversation>(CONVERSATION_FIELDS)
const { items: _items, ...META_FIELDS } = CONVERSATION_FIELDS
export const isConversationMeta = record<Omit<Conversation, 'items'>>(META_FIELDS)

const isBlocker = record<Blocker>({
  kind: oneOf<BlockerKind>('not-installed', 'needs-update', 'untested-version', 'install-broken', 'no-folder', 'choose-folder', 'untrusted', 'folder-refused', 'agent-failed', 'agent-stopped', 'agent-unreachable'),
  title: isString,
  text: isString,
  details: arrayOf(isString),
  actions: arrayOf(isAction),
})
const isFolder = record<FolderView>({ path: isString, name: isString, several: isBoolean, roots: arrayOf(record<FolderView['roots'][number]>({ path: isString, name: isString })) })
const isAgent = record<AgentView>({ state: oneOf('off', 'starting', 'ready', 'reconnecting', 'failed'), dshVersion: optional(isString) })
const isServer = record<ServerView>({
  host: isString,
  state: oneOf('unknown', 'ok', 'loading', 'switching', 'unreachable', 'not-outcrop'),
  preset: optional(isString),
  readsPerSecond: optional(isNumber),
  checkedAt: optional(isNumber),
  subagents: optional(isString),
  workflows: optional(isString),
  rate: optional(isString),
  models: optional(
    record<ModelChoice>({
      models: arrayOf(
        record<ModelOption>({
          label: isString,
          detail: isString,
          running: isBoolean,
          about: isString,
          note: optional(isString),
          switchTo: optional(record<NonNullable<ModelOption['switchTo']>>({ preset: isString, enabled: isBoolean })),
          why: optional(isString),
          actions: optional(arrayOf(isAction)),
        }),
      ),
      progress: optional(isString),
    }),
  ),
})
const isStatus = record<StatusLine>({
  phase: oneOf<Phase>('server-off', 'model-loading', 'switching', 'queued', 'waiting-server', 'reading', 'thinking', 'writing', 'preparing-tool', 'running-tool', 'waiting-you', 'waiting-subagent', 'retrying', 'compacting', 'lost-request', 'done'),
  text: isString,
  since: optional(isNumber),
  progress: optional(record<NonNullable<StatusLine['progress']>>({ done: isNumber, total: isNumber })),
  note: optional(isString),
  tone: TONES,
  actions: arrayOf(isAction),
})
const isComposer = record<Composer>({
  enabled: isBoolean,
  placeholder: isString,
  offered: arrayOf(isChip),
  modes: arrayOf(record<Composer['modes'][number]>({ mode: MODES, label: isString, description: isString })),
  newSession: record<Composer['newSession']>({ mode: MODES, thinking: isBoolean, keepGoing: isBoolean }),
  keepGoing: isBoolean,
  goalRounds: isNumber,
  costs: arrayOf(record<ChipCost>({ key: isString, tokens: isNumber, inline: isBoolean, text: isString, detail: isString })),
  attach: record<Composer['attach']>({ images: isBoolean, problems: isBoolean, changes: isBoolean }),
  meter: record<Composer['meter']>({ compact: isBoolean, continueNew: isBoolean }),
  webSearch: optional(record<WebSearchView>({ on: isBoolean, state: oneOf('ready', 'restart', 'agent-off', 'no-scope'), ask: isBoolean, session: optional(oneOf('on', 'off', 'not-loaded')) })),
  chatCost: optional(isString),
})
const isNotice = record<PanelNotice>({ id: isString, tone: TONES, text: isString, actions: arrayOf(isAction) })
const isSettings = record<PanelSettings>({ sendWithEnter: isBoolean, showThinking: oneOf('folded', 'open', 'hidden') })

const isSessionRow = record<SessionRow>({
  id: isString,
  title: isString,
  editTitle: isString,
  folderName: isString,
  inFolder: isBoolean,
  status: oneOf<SessionStatus>('running', 'waiting', 'finished', 'failed', 'new'),
  updatedAt: optional(isNumber),
  unread: isBoolean,
  current: isBoolean,
  archived: isBoolean,
  parentId: optional(isString),
  fullAccess: optional(isBoolean),
})
const isSessions = record<SessionsView>({
  shown: isBoolean,
  allFolders: isBoolean,
  archived: isBoolean,
  rows: arrayOf(isSessionRow),
  search: optional(
    record<NonNullable<SessionsView['search']>>({
      query: isString,
      state: oneOf('searching', 'done', 'unavailable'),
      more: isBoolean,
      matches: arrayOf(record<NonNullable<SessionsView['search']>['matches'][number]>({ id: isString, snippet: isString })),
    }),
  ),
  can: record<SessionsView['can']>({ search: isBoolean, branch: isBoolean, archive: isBoolean, delete: isBoolean }),
})

const isChangedFile = record<ChangedFileView>({
  path: isString,
  status: oneOf('added', 'modified', 'deleted', 'type'),
  added: optional(isNumber),
  removed: optional(isNumber),
  protected: isBoolean,
})
const isTurnChanges = record<TurnChanges>({
  turn: isNumber,
  state: oneOf('running', 'done', 'unavailable'),
  files: arrayOf(isChangedFile),
  filesTotal: isNumber,
  added: isNumber,
  removed: isNumber,
  protected: arrayOf(isString),
  notes: arrayOf(isString),
  undone: isBoolean,
  canBranch: isBoolean,
})
const isCheckpoints = record<CheckpointsView>({ off: optional(isString), turns: arrayOf(isTurnChanges) })
const isSiteQuestion = record<SiteQuestionView>({
  id: isString,
  label: isString,
  host: isString,
  port: isNumber,
  lan: isBoolean,
  addresses: arrayOf(isString),
  subagent: isBoolean,
  openSession: isBoolean,
  session: isString,
  lookedUp: isBoolean,
  allowedAsInternet: isBoolean,
})

const isAnsweredSite = record<AnsweredSiteView>({
  key: isString,
  label: isString,
  answer: oneOf('allowed', 'denied'),
  internet: isBoolean,
  lanAddresses: arrayOf(isString),
})
const isSessionSites = record<SessionSitesView>({ sessionId: isString, everySite: isBoolean, sites: arrayOf(isAnsweredSite) })
const STEP_STATES = oneOf<FirstRunStepState>('todo', 'running', 'done', 'failed')
const isProblem = record<SetupProblem>({ text: isString, fix: arrayOf(isString), actions: arrayOf(isAction) })
const isProgress = record<{ readonly done: number; readonly total: number }>({ done: isNumber, total: isNumber })
const isFirstRun = record<FirstRunView>({
  install: record<FirstRunView['install']>({
    state: STEP_STATES,
    already: isBoolean,
    progress: optional(isProgress),
    doing: optional(isString),
    since: optional(isNumber),
    problem: optional(isProblem),
    sandbox: optional(isProblem),
    where: record<FirstRunView['install']['where']>({ data: isString, config: isString, command: isString, size: isString }),
  }),
  connect: record<FirstRunView['connect']>({
    state: STEP_STATES,
    how: optional(oneOf('pair', 'paste')),
    server: optional(isString),
    network: oneOf('per-site', 'every-site', 'ask'),
    webSearch: isBoolean,
    allowSwitch: optional(isBoolean),
    pairing: optional(record<NonNullable<FirstRunView['connect']['pairing']>>({ code: isString, name: isString, host: isString, expiresAt: isNumber, web: isBoolean, switch: optional(isBoolean) })),
    doing: optional(isString),
    problem: optional(isProblem),
  }),
  check: record<FirstRunView['check']>({ state: STEP_STATES, lines: arrayOf(record<CheckLine>({ mark: oneOf('ok', 'warn', 'fail'), text: isString })) }),
  ready: isBoolean,
  works: optional(record<NonNullable<FirstRunView['works']>>({ network: oneOf('per-site', 'every-site', 'ask', 'allow'), sandbox: isBoolean })),
  running: isBoolean,
  leave: optional(isString),
})
const isPrivacyLine = record<PrivacyLine>({
  id: oneOf('model', 'web', 'commands', 'tools', 'reports', 'upload', 'providers', 'extension'),
  label: isString,
  value: isString,
  detail: optional(isString),
  tone: oneOf('plain', 'warning', 'error'),
})
const isPrivacyView = record<PrivacyView>({
  lines: arrayOf(isPrivacyLine),
  checkedAt: optional(isNumber),
  checking: isBoolean,
  check: oneOf('passed', 'failed', 'not-run', 'unknown'),
  findings: arrayOf(isString),
  forget: optional(record<NonNullable<PrivacyView['forget']>>({ folder: isString, working: isBoolean, grant: oneOf('covers', 'inside', 'none', 'unknown'), through: optional(isString) })),
})

/** Every field of the state but the conversation: a `set` patch is checked by its key's guard. */
export const STATE_FIELDS: { readonly [K in Exclude<keyof PanelState, 'conversation'>]-?: Guard<PanelState[K]> } = {
  blocker: optional(isBlocker),
  folder: optional(isFolder),
  privacy: arrayOf(isString),
  agent: isAgent,
  server: optional(isServer),
  status: optional(isStatus),
  composer: isComposer,
  notices: arrayOf(isNotice),
  settings: isSettings,
  sessions: isSessions,
  checkpoints: optional(isCheckpoints),
  network: arrayOf(isSiteQuestion),
  answeredSites: optional(isSessionSites),
  firstRun: optional(isFirstRun),
  privacyPanel: optional(isPrivacyView),
}

export const isPanelState = record<PanelState>({ ...STATE_FIELDS, conversation: optional(isConversation) })
