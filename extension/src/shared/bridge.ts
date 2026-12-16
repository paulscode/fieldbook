// The messages between the extension host and the panel.
//
// The host holds the state. When the panel's page appears (or is made again: VS Code does not keep it while hidden)
// it says `ready`, and the host sends the whole state; after that, small patches. The page sends intents: "send
// this", "stop", "allow once", "open this file". Nothing else crosses, and nothing secret ever does.
//
// `diffState` and `applyPatches` are each other's inverse: `applyPatches(a, diffState(a, b))` equals `b`. The host
// diffs what it sent last against what it has now; the panel applies. Text being written grows by `append` patches,
// a few characters each, so a long answer is not sent again with every token.
import { failed, isConversation, isConversationMeta, isItem, isPanelState, isString, STATE_FIELDS, whereItFails } from './check.ts'
import type { ActionId, ContextChip, Conversation, Item, Mode, NetworkChoice, PanelState, PlanDecision } from './model.ts'

// --- Host to panel ---

export type HostMessage =
  /** Everything: the first message after `ready` or `resync`. */
  | { readonly type: 'state'; readonly seq: number; readonly state: PanelState }
  /** What changed since the message before, which had `seq - 1`. */
  | { readonly type: 'patch'; readonly seq: number; readonly patches: readonly Patch[] }
  /** Put the keyboard focus in the message box. */
  | { readonly type: 'focus' }
  /** "Fieldbook: Steer": send what the message box holds into the running turn (or put the focus there). */
  | { readonly type: 'steer' }
  /** Words the person wrote that were not sent: back into the message box (after what it holds). */
  | { readonly type: 'draft'; readonly text: string }

/** The fields of the state other than the conversation, which has patches of its own. */
export type TopKey = Exclude<keyof PanelState, 'conversation'>

/** The conversation's own fields, without its items. */
export type ConversationMeta = Omit<Conversation, 'items'>

export type Patch =
  /** A field of the state, replaced whole. */
  | { [K in TopKey]: { readonly op: 'set'; readonly key: K; readonly value: PanelState[K] } }[TopKey]
  /** Another conversation, or none: replaced whole. */
  | { readonly op: 'conversation'; readonly value: Conversation | undefined }
  /** The conversation's own fields changed (its title, whether it runs, …). */
  | { readonly op: 'meta'; readonly value: ConversationMeta }
  /** This item, new or changed, now at this position in the conversation's items. */
  | { readonly op: 'upsert'; readonly item: Item; readonly index: number }
  /** More text at the end of a text or thinking item; nothing else about it changed. */
  | { readonly op: 'append'; readonly id: string; readonly text: string }
  | { readonly op: 'remove'; readonly id: string }

// --- Panel to host ---

export type PanelMessage =
  /** The page is ready for the state. */
  | { readonly type: 'ready' }
  /** The page lost track of the patches (a gap in `seq`): send the whole state again. */
  | { readonly type: 'resync' }
  | { readonly type: 'intent'; readonly intent: Intent }

export type Intent =
  /**
   * Send a message. `queue` while a turn runs makes it a turn of its own after that one; `steer` puts it into the
   * running turn at its next step. With no turn running, both start one. With no session open, the message starts
   * one, with `session`'s mode and thinking (the settings' when left out). With `goal`, the message is also the
   * session's goal: the agent keeps going, a round at a time, until it is done ("Keep going until done").
   */
  | {
      readonly type: 'send'
      readonly text: string
      readonly chips: readonly ContextChip[]
      readonly how: 'queue' | 'steer'
      readonly session?: { readonly mode: Mode; readonly thinking: boolean }
      readonly goal?: boolean
    }
  /** Pause the open session's goal (stopping the round that runs), resume it, or clear it. */
  | { readonly type: 'goal'; readonly action: 'pause' | 'resume' | 'clear' }
  /** Stop the running turn. */
  | { readonly type: 'stop' }
  | { readonly type: 'answerApproval'; readonly id: string; readonly decision: ApprovalAnswer }
  /**
   * Answer a site's question from Fieldbook's proxy (`network` in the state, by its id): allow the site for the
   * session, or deny it. Allow only asks for VS Code's own dialog, which shows the host's copy of the question.
   */
  | { readonly type: 'answerSite'; readonly id: string; readonly allow: boolean }
  /**
   * Forget the open session's answer for a site (`answeredSites` in the state: its session, and the site's key). The
   * host forgets only a site its own copy of the list has, for that session, while it is the one open.
   */
  | { readonly type: 'forgetSite'; readonly sessionId: string; readonly key: string }
  /**
   * Answer the questions a question item shows: for each, the options chosen (by their place in the item's list) and
   * any text typed. The host reads the options' labels from its own copy.
   */
  | { readonly type: 'answerQuestion'; readonly id: string; readonly answers: readonly QuestionChoice[] }
  /** Decline to answer the questions an item shows: the agent is told so, and the turn goes on. */
  | { readonly type: 'declineQuestion'; readonly id: string }
  | { readonly type: 'newSession'; readonly mode: Mode; readonly thinking: boolean }
  /** Start a chat: a session with no tools, which answers from what is in the conversation (PLAN §4.7). */
  | { readonly type: 'newChat'; readonly thinking: boolean }
  /**
   * Make an always-allow rule of the approval an item shows, and allow it: the host does so only for an approval it
   * offered a rule for (`ruleOffered`), once the person has made the rule in VS Code's own dialog.
   */
  | { readonly type: 'alwaysAllow'; readonly id: string }
  /**
   * Turn web search on or off for new sessions in this folder. On is asked for in VS Code's own dialog, which says what
   * it allows; off needs none.
   */
  | { readonly type: 'setWebSearch'; readonly on: boolean }
  /** Change the open session's mode. */
  | { readonly type: 'setMode'; readonly mode: Mode }
  /**
   * Turn the open session's thinking on or off. The server reuses nothing of the conversation across the switch: the
   * next step reads it all again. The host does it only between turns.
   */
  | { readonly type: 'setThinking'; readonly on: boolean }
  /**
   * Open a file the conversation mentions, in the editor: a path relative to the agent's working folder, or absolute.
   * The host opens it only when its real path is inside the folder.
   */
  | { readonly type: 'openFile'; readonly path: string; readonly line?: number; readonly endLine?: number }
  /**
   * Open a web link the model wrote: the host opens it (http and https only) once VS Code's own dialog has shown its
   * whole address and the person chose to open it.
   */
  | { readonly type: 'openLink'; readonly href: string }
  /** Open a plan of the open conversation as a Markdown document of its own, to read, keep or edit. */
  | { readonly type: 'openPlan'; readonly id: string }
  /** A button of a blocker, a notice or the status line, with what it acts on when it says. */
  | { readonly type: 'action'; readonly action: ActionId; readonly target?: string | undefined }
  /** Show older history. */
  | { readonly type: 'loadOlder' }
  /**
   * In a workspace of several folders, start the next session in this one (one of `folder.roots`): the panel moves
   * there, to a new session. The host takes only a folder of the workspace.
   */
  | { readonly type: 'newSessionIn'; readonly path: string }
  /** Pick a file of the folder to attach (VS Code's own picker): it joins what the message box offers. */
  | { readonly type: 'pickFile' }
  /**
   * Attach, from the message box's menu: the problems VS Code reports in the open file or in the folder, the
   * uncommitted changes, or a picture chosen in VS Code's own file dialog. The host reads each itself.
   */
  | { readonly type: 'attach'; readonly what: 'problems-file' | 'problems-folder' | 'changes' | 'picture' }
  /**
   * A picture the person pasted or dropped into the message box: its name and bytes (base64). The host takes only a
   * picture of the four kinds the model reads, by its first bytes, up to its size limit.
   */
  | { readonly type: 'attachPicture'; readonly name: string; readonly data: string }
  /** Take back something attached to the next message (its chip's key). */
  | { readonly type: 'unattach'; readonly key: string }
  /**
   * The page could not read a message of the host's, and asks for the whole state again: `where` says which field
   * (`state.conversation.items[3].state`), by its name alone, for the log.
   */
  | { readonly type: 'unreadable'; readonly where: string }
  /**
   * Answer the review of the plan an item shows: carry it out here (`here`: the session leaves plan mode for the mode
   * new sessions get, and the agent goes on), in a new session that starts from the plan (`newSession`: this turn ends,
   * and this session stays in plan mode), or keep planning, with the person's words for the agent when they give some.
   * The plan the new session gets is the host's own copy.
   */
  | { readonly type: 'answerPlan'; readonly id: string; readonly decision: PlanDecision; readonly feedback?: string | undefined }
  /** Change the words of a message waiting to be taken (its id, from the conversation's `queued`). */
  | { readonly type: 'editQueued'; readonly id: string; readonly text: string }
  /** Take a waiting message back before the agent takes it. */
  | { readonly type: 'removeQueued'; readonly id: string }
  /** Send a queued message into the running turn now, at its next step, rather than after it. */
  | { readonly type: 'steerQueued'; readonly id: string }
  /** Open or close the sessions list. */
  | { readonly type: 'showSessions'; readonly show: boolean }
  /** Which sessions the list shows: every folder's or this one's, and archived ones or not. */
  | { readonly type: 'sessionFilter'; readonly allFolders: boolean; readonly archived: boolean }
  /** Search the sessions' own words (dsh's search); an empty query ends the search. */
  | { readonly type: 'searchSessions'; readonly query: string }
  /**
   * Open a session the list shows: one of this folder's in the panel; another folder's in a new window on that folder,
   * which opens it.
   */
  | { readonly type: 'openSession'; readonly id: string }
  | { readonly type: 'renameSession'; readonly id: string; readonly title: string }
  /**
   * A new session with a session's history: up to the end of the turn whose summary item `at` names (of the open
   * session), or up to its last finished turn. The new one opens.
   */
  | { readonly type: 'branchSession'; readonly id: string; readonly at?: string | undefined }
  /** The session's conversation as Markdown, in a new editor, to save or copy. */
  | { readonly type: 'exportSession'; readonly id: string }
  | { readonly type: 'archiveSession'; readonly id: string; readonly archived: boolean }
  /** Delete a session's files; the host asks first, in a dialog of VS Code's own. */
  | { readonly type: 'deleteSession'; readonly id: string }
  /** Open what a turn of the open session changed in VS Code's multi-file diff editor: before it, and the files now. */
  | { readonly type: 'reviewTurn'; readonly turn: number }
  /**
   * Put back the files a turn of the open session changed, as they were before it, once VS Code's own dialog has said
   * what will happen; with `branch`, then start a new session from the conversation before that turn.
   */
  | { readonly type: 'undoTurn'; readonly turn: number; readonly branch: boolean }
  /** The diff of one file a turn changed (its place in the turn's list): before the turn, and now. */
  | { readonly type: 'diffChanged'; readonly turn: number; readonly index: number }
  /** The diff of the file an edit card's call changed: before its turn, and now. */
  | { readonly type: 'diffEdit'; readonly id: string }
  /** The first run: install the agent (Fieldbook's setup, its steps 1, 2 and 7). */
  | { readonly type: 'setupInstall' }
  /**
   * The first run: connect to the server named, with these choices: pairing where the server can, otherwise the page is
   * asked for a token. Every site, and web search on, are asked first in VS Code's own dialog.
   */
  | { readonly type: 'setupConnect'; readonly server: string; readonly network: NetworkChoice; readonly webSearch: boolean; readonly allowSwitch?: boolean }
  /** The first run: paste a token instead of pairing (pairing, if it waits, is stopped). */
  | { readonly type: 'setupPaste' }
  /**
   * The first run: the token the person pasted into the hidden field, for the server the connection was asked for.
   * It goes to the host alone, which hands it to setup on its stdin: never into the state, a log or a file but dsh's
   * credentials file.
   */
  | { readonly type: 'setupToken'; readonly token: string }
  /** The first run: stop what setup is doing (nothing half-written is left). */
  | { readonly type: 'setupCancel' }
  /** The first run: try the step that failed again, with the same choices. */
  | { readonly type: 'setupRetry'; readonly step: 'install' | 'connect' }
  /** The first run: back to the server's step, to change the name or the choices. */
  | { readonly type: 'setupChange' }
  /** The first run is done: the panel starts. */
  | { readonly type: 'setupFinish' }
  /** The first run, begun while Fieldbook was connected, is left as it began ("Keep using NAME"): the panel starts. */
  | { readonly type: 'setupLeave' }
  /** Open or close the privacy panel. */
  | { readonly type: 'showPrivacy'; readonly show: boolean }

/** One question's answer, as the panel sends it. */
export interface QuestionChoice {
  /** The question's id. */
  readonly id: string
  /** The options chosen, by their place in the question's list. */
  readonly options: readonly number[]
  /** Text typed ("Other"). */
  readonly text?: string | undefined
}

/** How the person answers an approval: once, or not. A rule for a file is made apart (`alwaysAllow`), never for a command. */
export type ApprovalAnswer = 'allow-once' | 'deny'

// --- Diff and apply ---

/** The patches that turn `before` into `after`. Fields are compared by value; items by identity first. */
export function diffState(before: PanelState, after: PanelState): Patch[] {
  const patches: Patch[] = []
  for (const key of TOP_KEYS) {
    if (before[key] !== after[key] && !sameValue(before[key], after[key])) {
      patches.push({ op: 'set', key, value: after[key] } as Patch)
    }
  }
  patches.push(...diffConversation(before.conversation, after.conversation))
  return patches
}

/** Every field but the conversation: the compiler checks that none is missing, so that every change reaches the panel. */
const TOP_KEY_SET = {
  blocker: true,
  folder: true,
  privacy: true,
  agent: true,
  server: true,
  status: true,
  composer: true,
  notices: true,
  settings: true,
  sessions: true,
  checkpoints: true,
  network: true,
  answeredSites: true,
  firstRun: true,
  privacyPanel: true,
} as const satisfies Record<TopKey, true>
const TOP_KEYS = Object.keys(TOP_KEY_SET) as readonly TopKey[]

/** The patches that turn one conversation into another. */
export function diffConversation(before: Conversation | undefined, after: Conversation | undefined): Patch[] {
  if (before === after) return []
  if (before === undefined || after === undefined || before.sessionId !== after.sessionId) return [{ op: 'conversation', value: after }]
  const patches: Patch[] = []
  if (!sameMeta(before, after)) patches.push({ op: 'meta', value: metaOf(after) })
  if (before.items === after.items) return patches
  const keep = new Set(after.items.map((item) => item.id))
  const previous = new Map(before.items.map((item) => [item.id, item]))
  for (const item of before.items) if (!keep.has(item.id)) patches.push({ op: 'remove', id: item.id })
  // The ids in the order the panel will have them, kept up to date as the patches are made: so that every patch is
  // made against exactly the list the panel will apply it to.
  const order = before.items.filter((item) => keep.has(item.id)).map((item) => item.id)
  after.items.forEach((item, index) => {
    const old = previous.get(item.id)
    if (order[index] === item.id && old !== undefined) {
      if (old === item || sameValue(old, item)) return
      const grown = grownText(old, item)
      patches.push(grown === undefined ? { op: 'upsert', item, index } : { op: 'append', id: item.id, text: grown })
      return
    }
    const at = order.indexOf(item.id)
    if (at !== -1) order.splice(at, 1)
    order.splice(index, 0, item.id)
    patches.push({ op: 'upsert', item, index })
  })
  return patches
}

/** The state after the patches. Patches that do not fit (an append to an item that is not there) are ignored. */
export function applyPatches(state: PanelState, patches: readonly Patch[]): PanelState {
  let next = state
  let items: Item[] | undefined
  const conversation = (): Conversation | undefined => next.conversation
  const flushItems = (): void => {
    const current = conversation()
    if (items !== undefined && current !== undefined) next = { ...next, conversation: { ...current, items } }
    items = undefined
  }
  const editable = (): Item[] | undefined => {
    if (items === undefined) {
      const current = conversation()
      if (current === undefined) return undefined
      items = [...current.items]
    }
    return items
  }
  for (const patch of patches) {
    switch (patch.op) {
      case 'set':
        flushItems()
        next = { ...next, [patch.key]: patch.value }
        break
      case 'conversation':
        items = undefined
        next = { ...next, conversation: patch.value }
        break
      case 'meta': {
        flushItems()
        const current = conversation()
        if (current !== undefined && current.sessionId === patch.value.sessionId) next = { ...next, conversation: { ...patch.value, items: current.items } }
        break
      }
      case 'upsert': {
        const list = editable()
        if (list === undefined) break
        const at = list.findIndex((item) => item.id === patch.item.id)
        if (at === patch.index) {
          list[at] = patch.item
        } else {
          if (at !== -1) list.splice(at, 1)
          list.splice(Math.min(patch.index, list.length), 0, patch.item)
        }
        break
      }
      case 'append': {
        const list = editable()
        if (list === undefined) break
        const at = list.findIndex((item) => item.id === patch.id)
        const item = list[at]
        if (item !== undefined && (item.kind === 'text' || item.kind === 'thinking')) list[at] = { ...item, text: item.text + patch.text }
        break
      }
      case 'remove': {
        const list = editable()
        if (list === undefined) break
        const at = list.findIndex((item) => item.id === patch.id)
        if (at !== -1) list.splice(at, 1)
        break
      }
    }
  }
  flushItems()
  return next
}

function metaOf(conversation: Conversation): ConversationMeta {
  const { items: _items, ...meta } = conversation
  return meta
}

function sameMeta(a: Conversation, b: Conversation): boolean {
  for (const key of Object.keys({ ...a, ...b }) as (keyof Conversation)[]) {
    if (key === 'items') continue
    if (a[key] !== b[key] && !sameValue(a[key], b[key])) return false
  }
  return true
}

/** The text added at the end, when that is the only change to a text or thinking item. */
function grownText(old: Item, item: Item): string | undefined {
  if ((old.kind !== 'text' && old.kind !== 'thinking') || old.kind !== item.kind) return undefined
  const grown = item as typeof old
  if (grown.text.length <= old.text.length || !grown.text.startsWith(old.text)) return undefined
  return sameValue({ ...old, text: '' }, { ...grown, text: '' }) ? grown.text.slice(old.text.length) : undefined
}

/** Deep equality for plain data (what JSON can carry). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    return a.every((value, index) => sameValue(value, b[index]))
  }
  if (Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (!sameValue(left[key], right[key])) return false
  return true
}

// --- Reading what the host sends ---

/**
 * A message from the host, checked field by field against the model (check.ts): the message, or where it does not
 * have the model's shape (`state.conversation.items[3].state`: names only, fit for a log). The page applies nothing it
 * cannot read, and asks for the whole state again instead.
 */
export function readHostMessage(value: unknown): { readonly message: HostMessage } | { readonly problem: string } {
  if (!isRecord(value)) return { problem: '(not an object)' }
  switch (value['type']) {
    case 'focus':
      return { message: { type: 'focus' } }
    case 'steer':
      return { message: { type: 'steer' } }
    case 'draft': {
      const text = value['text']
      return typeof text === 'string' && text.length <= MAX_MESSAGE_LENGTH ? { message: { type: 'draft', text } } : { problem: 'text' }
    }
    case 'state': {
      const seq = value['seq']
      if (!isSeq(seq)) return { problem: 'seq' }
      const problem = whereItFails(isPanelState, value['state'])
      return problem === undefined ? { message: { type: 'state', seq, state: value['state'] as PanelState } } : { problem: `state.${problem}` }
    }
    case 'patch': {
      const seq = value['seq']
      const patches = value['patches']
      if (!isSeq(seq)) return { problem: 'seq' }
      if (!Array.isArray(patches)) return { problem: 'patches' }
      for (const [index, patch] of patches.entries()) {
        const problem = whereItFails(isPatch, patch)
        if (problem !== undefined) return { problem: `patches[${index}].${problem}` }
      }
      return { message: { type: 'patch', seq, patches: patches as Patch[] } }
    }
    default:
      return { problem: 'type' }
  }
}

/** The message, when the host's message has the model's shape (`readHostMessage`). */
export function parseHostMessage(value: unknown): HostMessage | undefined {
  const read = readHostMessage(value)
  return 'message' in read ? read.message : undefined
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPatch(value: unknown): value is Patch {
  if (!isRecord(value)) return false
  switch (value['op']) {
    case 'set': {
      const key = value['key']
      if (typeof key !== 'string' || !Object.hasOwn(STATE_FIELDS, key)) return failed('key')
      return STATE_FIELDS[key as TopKey](value['value']) || failed(`value(${key})`)
    }
    case 'conversation':
      return value['value'] === undefined || isConversation(value['value']) || failed('value')
    case 'meta':
      return isConversationMeta(value['value']) || failed('value')
    case 'upsert':
      if (!isItem(value['item'])) return failed('item')
      return (typeof value['index'] === 'number' && Number.isSafeInteger(value['index']) && value['index'] >= 0) || failed('index')
    case 'append':
      return (isString(value['id']) && isString(value['text'])) || failed('text')
    case 'remove':
      return isString(value['id']) || failed('id')
    default:
      return failed('op')
  }
}

// --- Reading what the panel sends ---

const MODES: readonly Mode[] = ['edit', 'askBeforeEdits', 'plan', 'fullAccess']
/** Every action a button may ask for: the compiler checks that none is missing. */
const ACTION_SET = {
  install: true,
  update: true,
  checkAgain: true,
  startAgent: true,
  openFolder: true,
  manageTrust: true,
  runDoctor: true,
  showLog: true,
  retry: true,
  tryNow: true,
  sendAgain: true,
  continue: true,
  newSession: true,
  chooseFolder: true,
  openSession: true,
  showOutput: true,
  restoreSession: true,
  compactNow: true,
  continueNew: true,
  dismissBudget: true,
  leaveFullAccess: true,
  restartAgent: true,
  manageRules: true,
  newChat: true,
  showSetupDetails: true,
  setUpSandbox: true,
  openConsole: true,
  pasteToken: true,
  compareAgain: true,
  usePlainHttp: true,
  checkPrivacy: true,
  forgetFolder: true,
  pairAgain: true,
  changeServer: true,
  openStartos: true,
  serverMenu: true,
  switchModel: true,
  pairForSwitch: true,
  openServerConsole: true,
  dismissNestedGit: true,
  stopOlderCommands: true,
  dismissStoppedCommands: true,
} as const satisfies Record<ActionId, true>
const ACTIONS = Object.keys(ACTION_SET) as readonly ActionId[]

/** The longest message the person can send through the panel, in characters. */
export const MAX_MESSAGE_LENGTH = 200_000

/** The most characters of a pasted picture's bytes in base64 the panel may send: a little over 8 MB of picture. */
export const MAX_PICTURE_DATA = Math.ceil((8 * 1024 * 1024) / 3) * 4

/** The longest title the host passes on, in characters: a bound on what the page sends; dsh's own limit applies. */
export const MAX_TITLE_LENGTH = 4096

/** The longest search the sessions list sends dsh, in characters (dsh takes 500). */
export const MAX_SEARCH_LENGTH = 500

/** The longest server name or address the first run takes, in characters (a host name is at most 253). */
export const MAX_SERVER_LENGTH = 300

/** The longest token the paste field sends, in characters: Outcrop's are about 50. */
export const MAX_TOKEN_LENGTH = 1024

/**
 * A message from the panel, checked field by field; `undefined` for anything else. The panel is Fieldbook's own page,
 * but it draws what the model writes, so the host trusts nothing it says without looking.
 */
export function parsePanelMessage(value: unknown): PanelMessage | undefined {
  if (!isRecord(value)) return undefined
  if (value['type'] === 'ready' || value['type'] === 'resync') return { type: value['type'] }
  if (value['type'] !== 'intent') return undefined
  const intent = parseIntent(value['intent'])
  return intent === undefined ? undefined : { type: 'intent', intent }
}

function parseChoice(value: unknown): QuestionChoice | undefined {
  if (!isRecord(value)) return undefined
  const id = value['id']
  const options = value['options']
  const text = value['text']
  if (!isShortText(id) || !Array.isArray(options) || options.length > 50 || !options.every((option) => Number.isSafeInteger(option) && (option as number) >= 0)) return undefined
  if (text !== undefined && (typeof text !== 'string' || text.length > 20_000)) return undefined
  return text === undefined ? { id, options: options as number[] } : { id, options: options as number[], text }
}

/** A turn's number, or a place in a list: a whole number, 0 or more. */
function isTurnNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseIntent(value: unknown): Intent | undefined {
  if (!isRecord(value)) return undefined
  switch (value['type']) {
    case 'send': {
      const text = value['text']
      const how = value['how']
      const chips = value['chips']
      if (typeof text !== 'string' || text.length > MAX_MESSAGE_LENGTH || (how !== 'queue' && how !== 'steer') || !Array.isArray(chips)) return undefined
      const parsed = chips.map(parseChip)
      if (parsed.length > 50 || parsed.some((chip) => chip === undefined)) return undefined
      const goal = value['goal']
      if (goal !== undefined && typeof goal !== 'boolean') return undefined
      const withGoal = goal === true ? { goal: true } : {}
      const session = value['session']
      if (session === undefined) return { type: 'send', text, how, chips: parsed as ContextChip[], ...withGoal }
      if (!isRecord(session) || !MODES.includes(session['mode'] as Mode) || typeof session['thinking'] !== 'boolean') return undefined
      return { type: 'send', text, how, chips: parsed as ContextChip[], session: { mode: session['mode'] as Mode, thinking: session['thinking'] }, ...withGoal }
    }
    case 'goal': {
      const action = value['action']
      return action === 'pause' || action === 'resume' || action === 'clear' ? { type: 'goal', action } : undefined
    }
    case 'newSessionIn': {
      const path = value['path']
      return isShortText(path) ? { type: 'newSessionIn', path } : undefined
    }
    case 'stop':
    case 'loadOlder':
    case 'pickFile':
      return { type: value['type'] }
    case 'attach': {
      const what = value['what']
      return what === 'problems-file' || what === 'problems-folder' || what === 'changes' || what === 'picture' ? { type: 'attach', what } : undefined
    }
    case 'attachPicture': {
      const name = value['name']
      const data = value['data']
      return typeof name === 'string' && name.length <= 1000 && typeof data === 'string' && data.length <= MAX_PICTURE_DATA && /^[A-Za-z0-9+/]*={0,2}$/.test(data) ? { type: 'attachPicture', name, data } : undefined
    }
    case 'unattach': {
      const key = value['key']
      return isShortText(key) ? { type: 'unattach', key } : undefined
    }
    case 'answerApproval': {
      const id = value['id']
      const decision = value['decision']
      if (!isShortText(id) || (decision !== 'allow-once' && decision !== 'deny')) return undefined
      return { type: 'answerApproval', id, decision }
    }
    case 'answerSite': {
      const id = value['id']
      const allow = value['allow']
      if (!isShortText(id) || typeof allow !== 'boolean') return undefined
      return { type: 'answerSite', id, allow }
    }
    case 'forgetSite': {
      const sessionId = value['sessionId']
      const key = value['key']
      if (!isShortText(sessionId) || !isShortText(key)) return undefined
      return { type: 'forgetSite', sessionId, key }
    }
    case 'answerQuestion': {
      const id = value['id']
      const answers = value['answers']
      if (!isShortText(id) || !Array.isArray(answers) || answers.length > 20) return undefined
      const parsed = answers.map(parseChoice)
      return parsed.some((choice) => choice === undefined) ? undefined : { type: 'answerQuestion', id, answers: parsed as QuestionChoice[] }
    }
    case 'declineQuestion': {
      const id = value['id']
      return isShortText(id) ? { type: 'declineQuestion', id } : undefined
    }
    case 'newSession': {
      const mode = value['mode']
      const thinking = value['thinking']
      if (!MODES.includes(mode as Mode) || typeof thinking !== 'boolean') return undefined
      return { type: 'newSession', mode: mode as Mode, thinking }
    }
    case 'newChat': {
      const thinking = value['thinking']
      return typeof thinking === 'boolean' ? { type: 'newChat', thinking } : undefined
    }
    case 'alwaysAllow': {
      const id = value['id']
      return isShortText(id) ? { type: 'alwaysAllow', id } : undefined
    }
    case 'setWebSearch': {
      const on = value['on']
      return typeof on === 'boolean' ? { type: 'setWebSearch', on } : undefined
    }
    case 'setMode': {
      const mode = value['mode']
      return MODES.includes(mode as Mode) ? { type: 'setMode', mode: mode as Mode } : undefined
    }
    case 'setThinking': {
      const on = value['on']
      return typeof on === 'boolean' ? { type: 'setThinking', on } : undefined
    }
    case 'openFile': {
      const path = value['path']
      const line = value['line']
      const endLine = value['endLine']
      if (!isShortText(path) || !isOptionalLine(line) || !isOptionalLine(endLine)) return undefined
      return { type: 'openFile', path, ...(line === undefined ? {} : { line }), ...(endLine === undefined ? {} : { endLine }) }
    }
    case 'unreadable': {
      const where = value['where']
      return typeof where === 'string' && /^[\w .()[\]-]{1,300}$/.test(where) ? { type: 'unreadable', where } : undefined
    }
    case 'openLink': {
      const href = value['href']
      return isShortText(href) ? { type: 'openLink', href } : undefined
    }
    case 'answerPlan': {
      const id = value['id']
      const decision = value['decision']
      const feedback = value['feedback']
      if (!isShortText(id) || (decision !== 'here' && decision !== 'newSession' && decision !== 'keepPlanning')) return undefined
      if (feedback === undefined) return { type: 'answerPlan', id, decision }
      return typeof feedback === 'string' && feedback.length <= 20_000 && decision === 'keepPlanning' ? { type: 'answerPlan', id, decision, feedback } : undefined
    }
    case 'editQueued': {
      const id = value['id']
      const text = value['text']
      return isShortText(id) && typeof text === 'string' && text.trim() !== '' && text.length <= MAX_MESSAGE_LENGTH ? { type: 'editQueued', id, text } : undefined
    }
    case 'openPlan':
    case 'removeQueued':
    case 'steerQueued':
    case 'openSession':
    case 'exportSession':
    case 'deleteSession':
    case 'diffEdit': {
      const id = value['id']
      return isShortText(id) ? { type: value['type'], id } : undefined
    }
    case 'reviewTurn': {
      const turn = value['turn']
      return isTurnNumber(turn) ? { type: 'reviewTurn', turn } : undefined
    }
    case 'undoTurn': {
      const turn = value['turn']
      const branch = value['branch']
      return isTurnNumber(turn) && typeof branch === 'boolean' ? { type: 'undoTurn', turn, branch } : undefined
    }
    case 'diffChanged': {
      const turn = value['turn']
      const index = value['index']
      return isTurnNumber(turn) && isTurnNumber(index) && index < 100_000 ? { type: 'diffChanged', turn, index } : undefined
    }
    case 'showSessions': {
      const show = value['show']
      return typeof show === 'boolean' ? { type: 'showSessions', show } : undefined
    }
    case 'sessionFilter': {
      const { allFolders, archived } = value
      return typeof allFolders === 'boolean' && typeof archived === 'boolean' ? { type: 'sessionFilter', allFolders, archived } : undefined
    }
    case 'searchSessions': {
      const query = value['query']
      return typeof query === 'string' && query.length <= MAX_SEARCH_LENGTH ? { type: 'searchSessions', query } : undefined
    }
    case 'renameSession': {
      const id = value['id']
      const title = value['title']
      return isShortText(id) && typeof title === 'string' && title.trim() !== '' && title.length <= MAX_TITLE_LENGTH ? { type: 'renameSession', id, title } : undefined
    }
    case 'branchSession': {
      const id = value['id']
      const at = value['at']
      if (!isShortText(id)) return undefined
      if (at === undefined) return { type: 'branchSession', id }
      return isShortText(at) ? { type: 'branchSession', id, at } : undefined
    }
    case 'archiveSession': {
      const id = value['id']
      const archived = value['archived']
      return isShortText(id) && typeof archived === 'boolean' ? { type: 'archiveSession', id, archived } : undefined
    }
    case 'setupInstall':
    case 'setupPaste':
    case 'setupCancel':
    case 'setupChange':
    case 'setupFinish':
    case 'setupLeave':
      return { type: value['type'] }
    case 'setupConnect': {
      const server = value['server']
      const network = value['network']
      const webSearch = value['webSearch']
      const allowSwitch = value['allowSwitch']
      if (typeof server !== 'string' || server.trim() === '' || server.length > MAX_SERVER_LENGTH) return undefined
      if ((network !== 'per-site' && network !== 'every-site' && network !== 'ask') || typeof webSearch !== 'boolean') return undefined
      if (allowSwitch !== undefined && typeof allowSwitch !== 'boolean') return undefined
      return { type: 'setupConnect', server, network, webSearch, ...(allowSwitch === true ? { allowSwitch } : {}) }
    }
    case 'setupToken': {
      const token = value['token']
      // A token is one word of printable ASCII: anything else is not one, and is not passed on.
      return typeof token === 'string' && token.length <= MAX_TOKEN_LENGTH && /^[\x21-\x7e]+$/.test(token.trim()) ? { type: 'setupToken', token: token.trim() } : undefined
    }
    case 'setupRetry': {
      const step = value['step']
      return step === 'install' || step === 'connect' ? { type: 'setupRetry', step } : undefined
    }
    case 'showPrivacy': {
      const show = value['show']
      return typeof show === 'boolean' ? { type: 'showPrivacy', show } : undefined
    }
    case 'action': {
      const action = value['action']
      const target = value['target']
      if (!ACTIONS.includes(action as ActionId)) return undefined
      if (target === undefined) return { type: 'action', action: action as ActionId }
      return typeof target === 'string' && target.length <= 200 ? { type: 'action', action: action as ActionId, target } : undefined
    }
    default:
      return undefined
  }
}

function parseChip(value: unknown): ContextChip | undefined {
  if (!isRecord(value)) return undefined
  if (value['kind'] === 'file' && isShortText(value['path'])) return { kind: 'file', path: value['path'] }
  if (value['kind'] === 'selection' && isShortText(value['path']) && isRecord(value['lines'])) {
    const { start, end } = value['lines']
    if (isLine(start) && isLine(end) && start <= end) return { kind: 'selection', path: value['path'], lines: { start, end } }
  }
  // What the host made when it was attached: named by its id, which the host looks up in its own copies.
  const id = value['id']
  if (!isShortText(id)) return undefined
  if (value['kind'] === 'image' && isShortText(value['name'])) return { kind: 'image', name: value['name'], id }
  if (value['kind'] === 'changes') return { kind: 'changes', id }
  if (value['kind'] === 'problems') {
    const path = value['path']
    const line = value['line']
    if ((path !== undefined && !isShortText(path)) || !isOptionalLine(line)) return undefined
    return { kind: 'problems', path: path as string | undefined, ...(line === undefined ? {} : { line }), id }
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isShortText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 4096
}

function isLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isOptionalLine(value: unknown): value is number | undefined {
  return value === undefined || isLine(value)
}
