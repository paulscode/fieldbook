// What the panel draws: the conversation of one session, and everything around it (the agent, the server, the
// status line, what stops the panel from working). The extension host builds it; the webview only draws it.
//
// Plain data only: it crosses to the webview as JSON. Every list is in the order it is drawn. Every item has an id
// that is the same each time the same session events are read, so the panel can keep what it has drawn (a card
// opened, a scroll position) while the host replaces or extends the item.

// --- Small shared pieces ---

/**
 * What a session may change without asking.
 * - `edit`: "Edit this folder" (dsh's `workspace-write`), the default.
 * - `askBeforeEdits`: "Ask before edits" (dsh's `read-only`).
 * - `plan`: "Plan" (dsh's `read-only` with its plan mode on): it explores and writes a plan, which the person reviews.
 * - `fullAccess`: "Full access" (dsh's `danger-full-access`), offered only when the person's own settings allow it.
 */
export type Mode = 'edit' | 'askBeforeEdits' | 'plan' | 'fullAccess'

/** Every mode's name and what it means (PLAN §4.5): to draw a session's mode, whether or not the panel offers it. */
export const MODES: Readonly<Record<Mode, { readonly label: string; readonly description: string }>> = {
  edit: { label: 'Edit this folder', description: 'Changes files in this folder and runs commands in the sandbox. Asks before changing anything outside it.' },
  askBeforeEdits: { label: 'Ask before edits', description: 'Reads and explores freely. Asks before every change. Slower: each change is an extra round trip.' },
  plan: { label: 'Plan', description: 'Explores and writes a plan. Changes nothing until you approve the plan.' },
  fullAccess: { label: 'Full access', description: 'No sandbox, and it never asks: commands use the network and can change every file you can.' },
}

/**
 * Fieldbook's chat preset (`fieldbook-chat` in @fieldbook/shared, which the panel cannot import): a session with no
 * tools, which answers from what is in the conversation (PLAN §4.7). A unit test keeps the two the same.
 */
export const CHAT_PRESET = 'fieldbook-chat'

/** Whether a session of this preset is a chat: no tools, created so and never anything else. */
export function isChat(preset: string | undefined): boolean {
  return preset === CHAT_PRESET
}

/**
 * Whether a session of this preset has Outcrop's web tools when Fieldbook's agent loads them: one of the presets with
 * web search, `fieldbook-x`, `fieldbook-gx`, … (the letters g, s, w, then x). A unit test keeps this to the shared list.
 */
export function hasWebTools(preset: string | undefined): boolean {
  return preset !== undefined && WEB_PRESETS.includes(preset)
}

const WEB_PRESETS: readonly string[] = ['fieldbook-x', 'fieldbook-gx', 'fieldbook-sx', 'fieldbook-gsx', 'fieldbook-swx', 'fieldbook-gswx']

/** Lines of a file, 1-based and inclusive. */
export interface LineRange {
  readonly start: number
  readonly end: number
}

/**
 * Something sent with a message, drawn as a chip. Paths are relative to the session's folder, or absolute. What the
 * host made when it was attached (a picture, the problems, the changes) carries the host's `id` for it: the host sends
 * its own copy, never what a page says.
 */
export type ContextChip =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'selection'; readonly path: string; readonly lines: LineRange }
  | { readonly kind: 'image'; readonly name: string; readonly id?: string | undefined }
  /** The problems VS Code reports: in a file (`path`), at one line of it (`line`, from the quick fix), or in the folder. */
  | { readonly kind: 'problems'; readonly path: string | undefined; readonly line?: number | undefined; readonly id?: string | undefined }
  /** The uncommitted changes in the folder (`git diff HEAD`, as VS Code's Git has them). */
  | { readonly kind: 'changes'; readonly id?: string | undefined }

/** A chip, as a key: the same chip always gives the same key, and the panel finds a chip's cost by it. */
export function chipKey(chip: ContextChip): string {
  switch (chip.kind) {
    case 'file':
      return `file:${chip.path}`
    case 'selection':
      return `selection:${chip.lines.start}-${chip.lines.end}:${chip.path}`
    case 'image':
      return `image:${chip.id ?? chip.name}`
    case 'problems':
      return `problems:${chip.id ?? `${chip.line ?? ''}:${chip.path ?? ''}`}`
    case 'changes':
      return `changes:${chip.id ?? ''}`
  }
}

/**
 * What a chip adds to the message, as the host worked it out when it offered it (PLAN §4.7): "about 1,900 tokens · 10 s
 * to read". A small file or a selection goes in the message (`inline`); a large file is named, and the model reads
 * the parts it needs.
 */
export interface ChipCost {
  /** The chip's `chipKey`. */
  readonly key: string
  /** Tokens it adds to the message, about; 0 for a file named, not sent. */
  readonly tokens: number
  readonly inline: boolean
  /** In a few words, on the chip: "about 1,900 tokens · 10 s to read". */
  readonly text: string
  /** In full, for its tooltip and a screen reader. */
  readonly detail: string
}

/** One entry of the agent's to-do list. */
export interface Todo {
  readonly content: string
  /** `pending`, `in_progress`, `completed`, or newer. */
  readonly status: string
}

/** A button: what it does, and what it says. */
export interface Action {
  readonly id: ActionId
  readonly label: string
  /** What it acts on, when it needs saying: the session `openSession` opens. */
  readonly target?: string | undefined
}

/** What a button asks the host to do. */
export type ActionId =
  /** Open a terminal with the command that installs Fieldbook's agent. */
  | 'install'
  /** Open a terminal with Fieldbook's update command (which repairs the install; it does not change versions yet). */
  | 'update'
  /** Look again at what the install needs (after the person ran its setup, say). */
  | 'checkAgain'
  /** Start the agent, which was stopped on purpose (`fieldbook agent stop`). */
  | 'startAgent'
  | 'openFolder'
  | 'manageTrust'
  | 'runDoctor'
  | 'showLog'
  /** Connect to the agent again, now. */
  | 'retry'
  /** Ask the server again, now. */
  | 'tryNow'
  /** Stop the turn and send its message again. */
  | 'sendAgain'
  /** Continue a session whose turn was cut off. */
  | 'continue'
  | 'newSession'
  /** Choose the folder Fieldbook works on, in a workspace with several. */
  | 'chooseFolder'
  /** Open another session of this folder in the panel (its `target`): one waiting for an answer, say. */
  | 'openSession'
  /** Follow the output of a running command (its tool item is the `target`) as it is written. */
  | 'showOutput'
  /** Restore an archived session (its `target`) and open it. */
  | 'restoreSession'
  /** Summarise the open session now (dsh's compaction), once VS Code's own dialog has said what it costs. */
  | 'compactNow'
  /** Ask the agent for a summary of the open session, and start a new session from it. */
  | 'continueNew'
  /** Say no more about this session's length. */
  | 'dismissBudget'
  /** Take the open session out of Full access: back to "Edit this folder". */
  | 'leaveFullAccess'
  /** Restart Fieldbook's agent, when nothing runs, so that it loads a change of its settings (web search, say). */
  | 'restartAgent'
  /** Windows: take back what Fieldbook's sandbox was given in the open folder (the Privacy panel's "Forget this folder"). */
  | 'forgetFolder'
  /** "Fieldbook: Manage Always-Allow Rules": VS Code's own list of the rules, to remove some. */
  | 'manageRules'
  /** Start a chat: a session with no tools. */
  | 'newChat'
  /** The first run: Fieldbook's setup's own words, in an output channel ("Show details"). */
  | 'showSetupDetails'
  /** The first run (Windows): run setup's install again, which asks for the administrator's permission for the sandbox first. */
  | 'setUpSandbox'
  /** The first run: open the server's Outcrop console (its name, on its usual address), once VS Code's dialog has shown it. */
  | 'openConsole'
  /** The first run: a pairing that cannot go on (not open, refused, ended): the page asks for a token made in the console. */
  | 'pasteToken'
  /** The first run: compare the server's certificate authority's fingerprint again, in VS Code's own dialog. */
  | 'compareAgain'
  /** The first run: keep plain HTTP, once VS Code's own dialog has said what it means. */
  | 'usePlainHttp'
  /** The privacy panel: run the lockdown check again, and read the configuration again. */
  | 'checkPrivacy'
  /** "Pair this computer again with web search on" (a token without the web scope): Fieldbook's setup in a terminal. */
  | 'pairAgain'
  /** "Can't reach the server": the first run's Connect step, to connect to another server ("Fieldbook: Connect to a Server"). */
  | 'changeServer'
  /** "Outcrop isn't answering": the StartOS dashboard, where the server's /health said it is, in the browser. */
  | 'openStartos'
  /** The server menu opened: the server's status asked once, for its Model section. */
  | 'serverMenu'
  /** "Switch the server to Dense…": the preset is the `target`; VS Code's own dialog says what it costs first. */
  | 'switchModel'
  /** A token that may not switch the server's model: the first run's server step with the switch asked for. */
  | 'pairForSwitch'
  /** The server's Outcrop console, where its /health said it is ("Fieldbook: Open Outcrop Console"). */
  | 'openServerConsole'
  /** The person has read the notice of a `.git` moved aside (its `target`): it goes, in every window. */
  | 'dismissNestedGit'
  /** Windows: stop the commands of the folder (its `target`) from before its permissions were last renewed. */
  | 'stopOlderCommands'
  /** Windows: the person has read what the setting stopped (the notice's `target`): it goes, in every window. */
  | 'dismissStoppedCommands'

// --- The conversation ---

export type Item = UserItem | ThinkingItem | TextItem | ToolItem | ApprovalItem | QuestionItem | PlanItem | NoticeItem | SummaryItem

interface ItemBase {
  /** Unique in the conversation, and stable: the same events always give the same id. */
  readonly id: string
  /** dsh's turn number; `undefined` for what happened outside a turn. */
  readonly turn: number | undefined
  /** When it began, in milliseconds since 1970 (by this computer's clock: dsh runs here). */
  readonly time: number
}

/** A message from the person. */
export interface UserItem extends ItemBase {
  readonly kind: 'user'
  readonly text: string
  /** What was attached. */
  readonly chips: readonly ContextChip[]
  /** Sent into a turn that was already running ("Steer"), rather than as a turn of its own. */
  readonly steered: boolean
}

/** The model's thinking before a step. Folded by default to "Thought for 14 s". */
export interface ThinkingItem extends ItemBase {
  readonly kind: 'thinking'
  readonly text: string
  /** Still being written: drawn live, in a dimmer style. */
  readonly streaming: boolean
  /** How long it took, from dsh's timing of the stream; `undefined` while it runs or when dsh kept no timing. */
  readonly durationMs: number | undefined
}

/** What the model wrote to the person: Markdown. */
export interface TextItem extends ItemBase {
  readonly kind: 'text'
  readonly text: string
  readonly streaming: boolean
  /** The turn was stopped while this was written: it ends where it was cut off. */
  readonly interrupted: boolean
}

/** The kinds of tool call the panel draws differently. */
export type ToolKind = 'command' | 'read' | 'search' | 'edit' | 'todo' | 'job' | 'web' | 'other'

/**
 * - `preparing`: the model is still writing the call.
 * - `running`: dsh is running it (or it waits for an approval: see the approval item with the same `callId`).
 * - `done`, `failed`: it finished. A command that exits with another code than 0 has `failed`.
 * - `cancelled`: the turn ended before it finished.
 */
export type ToolState = 'preparing' | 'running' | 'done' | 'failed' | 'cancelled'

/** A change a file tool made: the changed part of the file before and after (not the whole file). */
export interface FileDiff {
  readonly path: string
  readonly oldText: string
  readonly newText: string
}

/**
 * The change a file tool asks to make, read from its call (before it runs): what an approval for it is about. The
 * texts have their hidden characters named (`⟨U+202E⟩`), and are cut short at their end when long.
 */
export interface ProposedChange {
  /** `edit`: `oldText` replaced by `newText` (every match when `replaceAll`). `write`: the file becomes `newText`. */
  readonly kind: 'edit' | 'write'
  /** What an edit replaces; empty for a write. */
  readonly oldText: string
  readonly newText: string
  readonly replaceAll: boolean
  /** Lines of each whole text. */
  readonly oldLines: number
  readonly newLines: number
  /** Characters of each text left out at its end; 0 when it is whole. */
  readonly oldCut: number
  readonly newCut: number
}

/** What the panel knows of a call, by kind. */
export type ToolDetail =
  | {
      readonly tool: 'command'
      /** The command line, exactly as the model wrote it. */
      readonly command: string
      /** The model's own one-line description of it. */
      readonly description: string | undefined
      /** The model asked to run it outside the sandbox (an approval decides). */
      readonly fullAccess: boolean
      /**
       * The folder it runs in: its `workdir` resolved against the agent's working folder (which a `cd` moves), and,
       * once it ran, the folder dsh says it ran in. `undefined` while neither is known.
       */
      readonly runsIn: string | undefined
      /** `runsIn` is outside the session's folder. */
      readonly outsideFolder: boolean
      readonly exitCode: number | undefined
      /** It runs in the background: started so (`run_in_background`), or it went on running after its call answered. */
      readonly background: boolean
    }
  | {
      readonly tool: 'read'
      /** The file: absolute once the model's path is resolved against the agent's working folder. */
      readonly path: string
      readonly lines: LineRange | undefined
    }
  | {
      readonly tool: 'search'
      /** What was looked for: a pattern of text, or of file names. */
      readonly pattern: string
      /** Where, when the model said. */
      readonly path: string | undefined
      /** How many matches or files, when the tool said. */
      readonly found: number | undefined
    }
  | {
      readonly tool: 'edit'
      /** The file: absolute once the model's path is resolved against the agent's working folder. */
      readonly path: string
      readonly added: number
      readonly removed: number
      /** The file did not exist before. */
      readonly created: boolean
      /** The parts that changed; empty while running, or for a new file. Long texts are cut short (`…`). */
      readonly diffs: readonly FileDiff[]
      /** The change the model asked for, from the call's arguments: known before it runs. */
      readonly proposed: ProposedChange | undefined
    }
  | { readonly tool: 'todo'; readonly todos: readonly Todo[] }
  | { readonly tool: 'job'; readonly jobId: string | undefined }
  | { readonly tool: 'web'; readonly query: string | undefined; readonly url: string | undefined }
  | {
      readonly tool: 'other'
      /** The arguments as the model wrote them, cut short when long. */
      readonly arguments: string
    }

/** One tool call: one line until opened. */
export interface ToolItem extends ItemBase {
  readonly kind: 'tool'
  /** dsh's ID for the call; an approval names its call by it. */
  readonly callId: string
  /** The tool's name in dsh: `bash`, `read`, `edit`, … */
  readonly name: string
  /** One line saying what it does: "$ npm test", "Read src/retry.ts", "Edited src/net/retry.ts". */
  readonly title: string
  readonly state: ToolState
  readonly detail: ToolDetail
  /** When it finished. */
  readonly endedAt: number | undefined
  /** What the tool answered, or why it failed: its end, when long (`outputTruncated`). */
  readonly output: string | undefined
  readonly outputTruncated: boolean
  /** dsh's own name for why it failed (`SANDBOX_UNAVAILABLE`, `INVALID_ARGS`, …), from the result's structured error. */
  readonly errorCode: string | undefined
  /** Its output is followed as the command writes it ("Show output"): the card shows it open. */
  readonly following: boolean
}

/**
 * - `waiting`: nobody has answered yet. Nothing is approved in the person's absence and nothing times out.
 * - `allowed`, `denied`: answered (here, in another window, or before this window opened).
 * - `gone`: it no longer needs an answer, and dsh did not record one (the turn ended first).
 */
export type ApprovalState = 'waiting' | 'allowed' | 'denied' | 'gone'

/**
 * dsh asks whether a call may leave the sandbox, or (in "Ask before edits") change a file. The card shows the call as
 * the model wrote it: the command line, or the file and the change asked for; what a command then runs (a project's
 * scripts) it names where it can (`changedFilesItRuns`), never in full. There is deliberately no "always allow" for
 * a command (A13): an approved command runs whatever the project's scripts say at that moment. A file tool's change
 * can be covered by a rule (`ruleOffered`, `byRule`).
 */
export interface ApprovalItem extends ItemBase {
  readonly kind: 'approval'
  /** dsh's ID for the call it is about. A call ID need not be unique: `toolItemId` names the call's item. */
  readonly callId: string | undefined
  /** The tool item of the call it is about, once that call is known. */
  readonly toolItemId: string | undefined
  /**
   * This window has seen the call it is about, so what would run is known. Until then the card says so, and it
   * cannot be answered here (a request for an answer can come before its call does).
   */
  readonly callKnown: boolean
  /** The tool's name in dsh: `bash` for a command, or a file tool. */
  readonly toolName: string
  /** The command line, as the model wrote it, or the path a file tool will change. */
  readonly subject: string
  /**
   * The same, with control and bidirectional characters made visible (`⟨U+202E⟩`) and each line break marked at the
   * end of its line (`⏎`): what the card shows.
   */
  readonly subjectShown: string
  /** How many lines the subject has: the card says so when there is more than one. */
  readonly subjectLines: number
  /** It runs outside the sandbox: with the network, and every file the person can change. */
  readonly fullAccess: boolean
  /**
   * For a command, the folder it runs in: its `workdir` resolved against the agent's working folder, which a `cd`
   * moves. `undefined` for a file tool, and while the call is not known.
   */
  readonly runsIn: string | undefined
  /** For a file tool, the file it changes, resolved the same way. */
  readonly path: string | undefined
  /**
   * Where `runsIn` or `path` really is, symbolic links followed, once the host has looked and found it differs; and
   * `undefined` until then. The host looks as soon as the approval arrives.
   */
  readonly realPath: string | undefined
  /** `runsIn`, or `path`, is outside the session's folder, by its name or (once looked at) by its real path: the card warns. */
  readonly outsideFolder: boolean
  /** A command started in the background (`run_in_background`): it keeps running after it is allowed. */
  readonly background: boolean
  /** For `edit` and `write`: the change it asks to make, which the card shows. */
  readonly change: ProposedChange | undefined
  /** Why, in the agent's own words (to be labelled as such), with control characters made visible. */
  readonly reason: string | undefined
  /** Files this session changed that the command will run: a package manifest's scripts, a Makefile, tests. */
  readonly changedFilesItRuns: readonly string[]
  readonly state: ApprovalState
  /**
   * This window can answer it now: it got the request, and knows the call. Every window hears of an approval; the
   * first answer settles it everywhere.
   */
  readonly answerable: boolean
  /**
   * Why "Allow once" is confirmed in a dialog of VS Code's own, which the host raises with its own copy of what will
   * run: the call leaves the sandbox (`full-access`), or changes a file that other programs run on their own
   * (`protected-file`: `.git`, `.vscode`, `.envrc`, …). The panel's button only asks for that dialog; Deny needs none.
   */
  readonly confirmation: 'full-access' | 'protected-file' | undefined
  /**
   * The host may make a rule of it: "Always allow" changes to this file (PLAN §4.5, A13): an edit or write by the
   * agent's file tools, in "Ask before edits", to a file inside the session's folder that other programs do not run.
   * Never for a command. The panel's button only asks for VS Code's own dialog, where the person makes the rule.
   */
  readonly ruleOffered?: boolean
  /** It was allowed by one of the person's always-allow rules, not by a click: the transcript says so. */
  readonly byRule?: boolean
  /** A web search or page this folder lets run without asking was allowed so, not by a click. */
  readonly byFolder?: boolean
  /**
   * The file tool's path, as the model wrote it, has a `..` part or starts with `~`: where it lands is worked out by
   * the system (through links on the way, or in the home folder of whoever runs the agent), and may not be what the
   * card's path says by its name. No rule answers for it.
   */
  readonly pathUnclear?: boolean
  /**
   * Fieldbook's guard asks about this change: its own words, which name the file the change really lands in, whatever
   * the path's spelling (`change l/../config (.git/config): other programs run what is in it`). Not the agent's.
   */
  readonly guardReason?: string
}

/** One question the agent asks. Its texts have their hidden characters named: the model writes them. */
export interface Question {
  readonly id: string
  readonly question: string
  readonly header: string | undefined
  /** More about it, drawn with it. */
  readonly detail: string | undefined
  readonly options: readonly { readonly label: string; readonly description: string | undefined }[]
  /** More than one option may be chosen. */
  readonly multiSelect: boolean
}

/**
 * The agent asks the person (`ask_user_question`), and the turn waits for the answer: the card answers it (options,
 * and text of one's own), or declines, which tells the agent no answer is coming.
 */
export interface QuestionItem extends ItemBase {
  readonly kind: 'question'
  readonly callId: string | undefined
  readonly questions: readonly Question[]
  readonly state: 'waiting' | 'answered' | 'gone'
  readonly answerable: boolean
}

/**
 * How a plan's review ended.
 * - `proposed`: not decided yet.
 * - `approved`: "Do it": the agent carries it out in this session, which leaves plan mode.
 * - `rejected`: "Keep planning": the agent revises it, with the person's words when they gave some.
 * - `set-aside`: neither, in this session: the turn ended there and the session stays in plan mode ("Do it in a new
 *   session", or dsh's own page dismissed the review).
 */
export type PlanState = 'proposed' | 'approved' | 'rejected' | 'set-aside'

/** A plan the agent presents for review (plan mode's `exit_plan_mode`), and the turn waits for the person. */
export interface PlanItem extends ItemBase {
  readonly kind: 'plan'
  readonly callId: string | undefined
  /** The plan's own name, its first heading, with its hidden characters named; `undefined` when it has none. */
  readonly title: string | undefined
  /** The plan, in Markdown, as the model wrote it (drawn through the sanitizer, as all the model's Markdown is). */
  readonly markdown: string
  readonly state: PlanState
  /** This window can answer the review now: it got dsh's request for it. */
  readonly answerable: boolean
}

/** How the person answers a plan's review. */
export type PlanDecision = 'here' | 'newSession' | 'keepPlanning'

/**
 * - `woke`: a turn nobody typed began (a background command finished, a subagent finished, a goal round).
 * - `goal`: the session's goal was set, changed, reached, paused, stopped or cleared.
 * - `compaction`: dsh summarised the conversation to keep it inside the model's window.
 * - `retry`: a request to the server failed and is tried again.
 * - `error`: a turn ended with an error.
 * - `unknown`: dsh recorded something this version of Fieldbook does not know. It is shown, never hidden.
 */
export type NoticeKind = 'woke' | 'goal' | 'compaction' | 'retry' | 'error' | 'mode' | 'unknown'

/** Something that happened, on one line. */
export interface NoticeItem extends ItemBase {
  readonly kind: 'notice'
  readonly notice: NoticeKind
  readonly tone: 'info' | 'warning' | 'error'
  readonly text: string
  /** More, shown on request. */
  readonly detail: string | undefined
}

/** How a turn ended. `other` is a reason this version of Fieldbook does not know (`SummaryItem.reason` names it). */
export type TurnOutcome = 'completed' | 'stopped' | 'error' | 'max-tokens' | 'blocked' | 'interrupted' | 'forked' | 'other'

/** Tokens a turn's requests read and wrote, as the server counted them. */
export interface TokenCount {
  /** Read new: not found in the server's cache. */
  readonly read: number
  /** Reused from the server's cache: why a follow-up is fast. */
  readonly reused: number
  readonly written: number
}

/** The line under a finished turn: "1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640". */
export interface SummaryItem extends ItemBase {
  readonly kind: 'summary'
  readonly outcome: TurnOutcome
  /** dsh's own name for how the turn ended. */
  readonly reason: string
  readonly durationMs: number | undefined
  readonly tokens: TokenCount | undefined
  /** The model's steps in the turn: one request each. */
  readonly steps: number
  /** Files the agent's file tools changed in the turn. Changes made by commands are not seen (that needs checkpoints). */
  readonly filesChanged: readonly string[]
  /** For `error`: what went wrong, in plain words where Fieldbook knows them. */
  readonly error: string | undefined
}

/** A message waiting to be taken by the agent. */
export interface QueuedMessage {
  readonly id: string
  readonly text: string
  readonly chips: readonly ContextChip[]
  readonly steering: boolean
  /** Its words can be changed before the agent takes it: not when it carries a picture, which dsh's edit would drop. */
  readonly editable: boolean
}

/** One session's conversation. */
export interface Conversation {
  readonly sessionId: string
  /** The session's folder: where it was started, and what its sandbox lets it change. */
  readonly cwd: string | undefined
  /**
   * The agent's working folder: where its commands run and its relative paths start. The session's folder, until the
   * agent moves it (`working_directory` with `cd`); its sandbox stays the session's folder.
   */
  readonly workingDirectory: string | undefined
  readonly title: string | undefined
  /** The agent preset the session was created with (Fieldbook's: `fieldbook`, `fieldbook-chat`, …). */
  readonly preset: string | undefined
  readonly mode: Mode | undefined
  /** The model thinks before each step. Off unless chosen. */
  readonly thinking: boolean
  /** A turn is running. */
  readonly running: boolean
  /** The agent's to-do list, while it has one. */
  readonly todos: readonly Todo[] | undefined
  readonly items: readonly Item[]
  /**
   * Messages sent while a turn ran, waiting: `steering` ones go into the running turn at its next step, the others
   * become turns of their own after it. They leave this list when the agent takes them.
   */
  readonly queued: readonly QueuedMessage[]
  /** Older history exists that is not shown yet. */
  readonly hasOlder: boolean
  /** The model's context window, and how much of it the last request took (both in tokens). */
  readonly context: { readonly window: number | undefined; readonly used: number | undefined }
  /** The session's goal ("Keep going until done"), while it has one that is not complete. */
  readonly goal: GoalView | undefined
}

/**
 * A goal: the agent keeps going, a round at a time, until it marks the goal complete, it is paused or cleared, or it
 * has run its rounds (PLAN §6, Phase 4). Each round is a turn of its own, in the session's own mode.
 */
export interface GoalView {
  /** What the goal is, with its hidden characters named. */
  readonly objective: string
  /**
   * - `active`: a round runs, or the next starts when the session is idle.
   * - `paused`: no round starts until it is resumed.
   * - `blocked`: it stopped: it ran its rounds, or the agent said it cannot go on (`blocked` says which).
   */
  readonly phase: 'active' | 'paused' | 'blocked'
  /** Rounds begun so far, and the most it may run. */
  readonly rounds: number
  readonly maxRounds: number
  /** Why it stopped, in the panel's words; the agent's own reason, said as such. */
  readonly blocked: string | undefined
  /** It ran out of rounds: Resume is not offered (dsh refuses it). */
  readonly exhausted: boolean
  /** Active, but dsh will not start its next round by itself (after the agent restarted): Resume does. */
  readonly waiting: boolean
}

// --- Around the conversation ---

/**
 * What keeps the panel from working, drawn instead of the conversation with its way out. In the words of PLAN
 * §4.12; `details` lists what a check found, one line each.
 */
export interface Blocker {
  readonly kind: BlockerKind
  readonly title: string
  readonly text: string
  readonly details: readonly string[]
  readonly actions: readonly Action[]
}

export type BlockerKind =
  | 'not-installed'
  | 'needs-update'
  | 'untested-version'
  | 'install-broken'
  | 'no-folder'
  /** The workspace has several folders, and none is chosen yet. */
  | 'choose-folder'
  | 'untrusted'
  | 'folder-refused'
  | 'agent-failed'
  /** The agent was stopped on purpose, and is not started again by itself. */
  | 'agent-stopped'
  | 'agent-unreachable'

/** Where the connection to Fieldbook's agent stands. */
export interface AgentView {
  /**
   * - `off`: not connected, and not trying (the panel has not been shown, or something blocks it).
   * - `starting`: finding the agent, or starting it, and signing in.
   * - `reconnecting`: the connection was lost; trying again.
   */
  readonly state: 'off' | 'starting' | 'ready' | 'reconnecting' | 'failed'
  readonly dshVersion: string | undefined
}

/** The server, as `/health` and the status endpoint describe it. */
export interface ServerView {
  /** Its name as the person knows it: `ai-server.local`. */
  readonly host: string
  /**
   * - `unknown`: not asked yet. `ok`: answering. `loading`: loading its model. `switching`: changing presets.
   * - `unreachable`: nothing answers. `not-outcrop`: something answers that is not Outcrop, or Outcrop is starting.
   */
  readonly state: 'unknown' | 'ok' | 'loading' | 'switching' | 'unreachable' | 'not-outcrop'
  /** The preset it runs, when its status says: `speed`. */
  readonly preset: string | undefined
  /** Tokens of prompt it reads each second, as it measured. */
  readonly readsPerSecond: number | undefined
  /** When it was last asked, in ms since 1970. */
  readonly checkedAt: number | undefined
  /** What the subagent setting means here, and why (PLAN §4.9): "Subagents: none. This server answers …". */
  readonly subagents?: string | undefined
  /** What the workflows setting means here, when it is on. */
  readonly workflows?: string | undefined
  /** The token's limit of requests a minute, in words, when it has one. */
  readonly rate?: string | undefined
  /** The server's models, where it has more than one and says so (the Model section). */
  readonly models?: ModelChoice | undefined
}

/** The server menu's Model section (DESIGN-model-choice §2.2): the server's model, for everyone, not a session's. */
export interface ModelChoice {
  readonly models: readonly ModelOption[]
  /** A switch under way, or how the last one asked from here ended, in words. */
  readonly progress?: string | undefined
}

export interface ModelOption {
  /** Its short name: `Flash-Next`, `Dense`. */
  readonly label: string
  /** In brackets: the preset that runs, or the model's full name. */
  readonly detail: string
  readonly running: boolean
  /** What it trades, and its figures. */
  readonly about: string
  /** Under it: what running several conversations at once gives and costs. */
  readonly note?: string | undefined
  /** "Switch the server to …", for this preset; disabled (with `why`) while it cannot be asked. */
  readonly switchTo?: { readonly preset: string; readonly enabled: boolean } | undefined
  /** Why there is no button, or why it is disabled. */
  readonly why?: string | undefined
  /** Beside `why`: How to allow it, Open the console. */
  readonly actions?: readonly Action[] | undefined
}

/** The phases of a turn, PLAN §4.4. */
export type Phase =
  | 'server-off'
  | 'model-loading'
  | 'switching'
  | 'queued'
  | 'waiting-server'
  | 'reading'
  | 'thinking'
  | 'writing'
  | 'preparing-tool'
  | 'running-tool'
  | 'waiting-you'
  | 'waiting-subagent'
  | 'retrying'
  | 'compacting'
  | 'lost-request'
  | 'done'

/** The status line: what is happening, always, while something is. */
export interface StatusLine {
  readonly phase: Phase
  /** In the words of PLAN §4.4, without the clock. */
  readonly text: string
  /** The clock: the panel adds the time since this (`· 0:18`), in ms since 1970. */
  readonly since: number | undefined
  /** For a bar: how much of how much (tokens read of the prompt, say). */
  readonly progress: { readonly done: number; readonly total: number } | undefined
  /** A second line: "You can keep working. You'll be told when it's done." */
  readonly note: string | undefined
  readonly tone: 'info' | 'warning' | 'error'
  readonly actions: readonly Action[]
}

/** The message box. */
export interface Composer {
  /** A message can be sent now (a turn running takes one too: it is queued). */
  readonly enabled: boolean
  readonly placeholder: string
  /**
   * What the message box offers to attach: the editor's open file or selection, and the files the person picked
   * (until the message is sent). The person can remove each; the host accepts no other.
   */
  readonly offered: readonly ContextChip[]
  /**
   * The modes the panel offers, in order: the host accepts no other. Full access is among them only when the
   * person's settings allow it, and is confirmed in a dialog of VS Code's own when chosen.
   */
  readonly modes: readonly { readonly mode: Mode; readonly label: string; readonly description: string }[]
  /** What a new session gets, from the settings: "Keep going until done" ticked when `fieldbook.goals` is on. */
  readonly newSession: { readonly mode: Mode; readonly thinking: boolean; readonly keepGoing: boolean }
  /**
   * "Keep going until done" can be ticked for the open session's next message: it has the goal tools (or nothing was
   * sent in it yet) and no goal. Its rounds are at most `goalRounds`.
   */
  readonly keepGoing: boolean
  readonly goalRounds: number
  /** What each chip offered costs, by its key; a chip without one is not known yet. */
  readonly costs: readonly ChipCost[]
  /**
   * What else can be attached here: pictures (the model takes them), the problems VS Code reports, the uncommitted
   * changes (VS Code's Git knows the folder's repository).
   */
  readonly attach: { readonly images: boolean; readonly problems: boolean; readonly changes: boolean }
  /** What the context meter offers for the open session now (between turns): "Compact now", "Continue in a new session". */
  readonly meter: { readonly compact: boolean; readonly continueNew: boolean }
  /** Web search in this folder (PLAN §3.4, §4.11): `undefined` while there is no folder. */
  readonly webSearch?: WebSearchView
  /**
   * What a chat started now costs the session that runs beside it, on a server that keeps one conversation ready:
   * said where a chat begins (PLAN §4.9). `undefined` when it costs nothing worth saying.
   */
  readonly chatCost?: string
}

/**
 * Web search for this folder: whether new agent sessions here get Outcrop's web tools, and whether they work.
 * - `ready`: on, and nothing known stands in the way.
 * - `restart`: on, and Fieldbook's agent loads the web tools when it next starts (nothing may run then).
 * - `agent-off`: on for this folder, but Fieldbook's agent has its web tools off (config.json): new sessions get none.
 * - `no-scope`: on, but the server says this computer's token may not use the web tools, or its Internet access is off.
 */
export interface WebSearchView {
  readonly on: boolean
  readonly state: 'ready' | 'restart' | 'agent-off' | 'no-scope'
  /** Each search and page waits for the person's OK (the default), or the folder lets them run without asking. */
  readonly ask: boolean
  /**
   * The open agent session's own web tools, fixed when it began: it has them (`on`), its preset has them but the agent
   * does not load them now (`not-loaded`), or none (`off`). `undefined` with no agent session open.
   */
  readonly session?: 'on' | 'off' | 'not-loaded'
}

/** A notice about the panel rather than the conversation: another folder's session waits for an OK, say. */
export interface PanelNotice {
  readonly id: string
  readonly tone: 'info' | 'warning' | 'error'
  readonly text: string
  readonly actions: readonly Action[]
}

// --- The sessions ---

/**
 * Where a session stands, for the list (PLAN §4.8).
 * - `running`: a turn runs (the model writes, a tool runs, or a subagent of it works).
 * - `waiting`: it waits for the person: an approval, questions, or a plan's review.
 * - `finished`: its last turn ended.
 * - `failed`: its last turn ended in a failure of the server's, which "Continue" picks up again.
 * - `new`: nothing was sent in it yet.
 */
export type SessionStatus = 'running' | 'waiting' | 'finished' | 'failed' | 'new'

/** One session in the list. */
export interface SessionRow {
  readonly id: string
  /** Its title (from its first prompt, or the person's), with hidden characters named; "Untitled session" without one. */
  readonly title: string
  /**
   * Its title as dsh keeps it, on one line, for the rename box to start from: so that a rename does not write the
   * names the panel gives hidden characters back into it. Empty without one.
   */
  readonly editTitle: string
  /** The last part of its folder's path: said when the list shows every folder's sessions. */
  readonly folderName: string
  /** Its folder is the one this panel works on: only those open here. */
  readonly inFolder: boolean
  readonly status: SessionStatus
  /** When it last changed, in ms since 1970. */
  readonly updatedAt: number | undefined
  /** Something happened in it since the person last had it open here. */
  readonly unread: boolean
  /** The session the panel shows. */
  readonly current: boolean
  readonly archived: boolean
  /** For a subagent's session: the session that started it. It is listed under that one. */
  readonly parentId: string | undefined
  /** It is in Full access: no sandbox, and it never asks. The list says so, in red. */
  readonly fullAccess?: boolean
}

/** The sessions list (the ≡ button, a click on the title, or "Fieldbook: Show Sessions"). */
export interface SessionsView {
  /** The list is open in the panel. */
  readonly shown: boolean
  /** Every folder's sessions, not only this one's. */
  readonly allFolders: boolean
  /** Archived sessions too. */
  readonly archived: boolean
  /** Newest first, each subagent's session after the session that started it. */
  readonly rows: readonly SessionRow[]
  /**
   * What dsh found for the words searched in the sessions' own text (`searching` until it answers; `unavailable` when
   * it cannot search). The page matches titles itself.
   */
  readonly search:
    | {
        readonly query: string
        readonly state: 'searching' | 'done' | 'unavailable'
        /** dsh found more sessions than it returns (20, in every folder): the words could be narrower. */
        readonly more: boolean
        readonly matches: readonly { readonly id: string; readonly snippet: string }[]
      }
    | undefined
  /** What the agent can do to a session here: buttons for the rest are not drawn. */
  readonly can: { readonly search: boolean; readonly branch: boolean; readonly archive: boolean; readonly delete: boolean }
}

/** The list before anything is known of the sessions: closed, empty, nothing it can do. */
export const NO_SESSIONS: SessionsView = { shown: false, allFolders: false, archived: false, rows: [], search: undefined, can: { search: false, branch: false, archive: false, delete: false } }

// --- What each turn changed, from the agent's checkpoints (PLAN §4.6) ---

/** One file a turn changed, as the turn summary lists it. */
export interface ChangedFileView {
  /** Relative to the session's folder, with its hidden characters named. */
  readonly path: string
  readonly status: 'added' | 'modified' | 'deleted' | 'type'
  /** Lines added and removed; `undefined` for a file that is not text. */
  readonly added: number | undefined
  readonly removed: number | undefined
  /** A file other programs run what is in: .vscode, .envrc, .devcontainer, a workspace file. */
  readonly protected: boolean
}

/** What a turn changed in the folder, however it changed it: from the snapshots of its start and its end. */
export interface TurnChanges {
  readonly turn: number
  /**
   * - `running`: its end's snapshot is not taken yet.
   * - `done`: both snapshots exist: `files` is what changed.
   * - `unavailable`: it has no checkpoint; `notes` says why.
   */
  readonly state: 'running' | 'done' | 'unavailable'
  /** At most a screenful; `filesTotal` counts them all. */
  readonly files: readonly ChangedFileView[]
  readonly filesTotal: number
  readonly added: number
  readonly removed: number
  /**
   * What it changed that other programs run on their own (A11), however it changed it: `.git/config`, a hook,
   * `.vscode/…`, `.envrc`, `.devcontainer/…`, or a new `.git` folder. Shown names.
   */
  readonly protected: readonly string[]
  /** The limits that bite here, one sentence each: why there is no checkpoint, files too large, overlap, late. */
  readonly notes: readonly string[]
  /** Its changes were undone. */
  readonly undone: boolean
  /** "Undo and branch" can start a new session from the conversation before this turn. */
  readonly canBranch: boolean
}

/** The open session's checkpoints. */
export interface CheckpointsView {
  /** Why checkpoints are off for this folder ("Undo is off: it needs git."), or `undefined` when they work. */
  readonly off: string | undefined
  /** The turns the agent has checkpoints of, by turn number. */
  readonly turns: readonly TurnChanges[]
}

/** Settings that change how the panel draws. */
export interface PanelSettings {
  readonly sendWithEnter: boolean
  readonly showThinking: 'folded' | 'open' | 'hidden'
}

/** The folder Fieldbook works on, as the panel names it. */
export interface FolderView {
  readonly path: string
  /** Its last part: `project`. */
  readonly name: string
  /** The workspace has several folders: this one was chosen, and another can be. */
  readonly several: boolean
  /** The workspace's folders, when it has several: a new session is started in the one chosen among them. */
  readonly roots: readonly { readonly path: string; readonly name: string }[]
}

/**
 * A site a command of a session in this window's folder wants to reach through Fieldbook's proxy, waiting for the
 * person's answer (PLAN §4.5, "Ask per site"): the card "Allow registry.npmjs.org for this session?". Nothing goes
 * through until it is answered, and the answer lasts as long as the session does in the agent. Once answered (here,
 * in another window or in `fieldbook run`), or refused because nobody answered in time, the agent drops it and the
 * card goes.
 */
export interface SiteQuestionView {
  /** The agent's ID for the question. */
  readonly id: string
  /** The site as the person reads it: the host, with `:port` when the port is not 443; hidden characters named. */
  readonly label: string
  /** The host alone, hidden characters named. */
  readonly host: string
  readonly port: number
  /** The host is on the person's own network: the card says so, with `addresses`. */
  readonly lan: boolean
  readonly addresses: readonly string[]
  /** A subagent of the session asked (its answer is the session's). */
  readonly subagent: boolean
  /** It is the session this panel shows (or a subagent of it). */
  readonly openSession: boolean
  /** The session's title, as the list has it (or its ID's start), for a card of another session than the one shown. */
  readonly session: string
  /**
   * The name was looked up already (`addresses` are its own). "Ask per site" first asks by the name alone, before any
   * lookup: the card says the name is checked once allowed.
   */
  readonly lookedUp: boolean
  /** A host on the local network the person had allowed as a site on the internet: its name now leads there. */
  readonly allowedAsInternet: boolean
}

/**
 * A site the open session's commands were allowed or denied through Fieldbook's proxy (PLAN §4.5), as the agent keeps
 * it: a row of "Sites this session", where the person can forget the answer. Forgetting allows nothing the setting
 * did not: with "Ask per site" the site is asked about again (allowing takes the card, and VS Code's dialog); with
 * "Every site" one on the internet goes through without a question.
 */
export interface AnsweredSiteView {
  /** The host's name for it, `host:port`: what the page sends back to forget it. */
  readonly key: string
  /** The site as the person reads it: the host, with `:port` when the port is not 443; hidden characters named. */
  readonly label: string
  readonly answer: 'allowed' | 'denied'
  /** Allowed at its addresses on the internet. */
  readonly internet: boolean
  /** Allowed on the person's local network, at these addresses only; empty otherwise. */
  readonly lanAddresses: readonly string[]
}

/** "Sites this session": the open session's answers, with what forgetting one means under the setting. */
export interface SessionSitesView {
  /** The session the list is of, as the page sends it back with a site to forget. */
  readonly sessionId: string
  /** Commands reach the network with "Every site": a site on the internet forgotten goes through without asking. */
  readonly everySite: boolean
  readonly sites: readonly AnsweredSiteView[]
}

// --- The first run (PLAN §4.3) ---

/** "Commands and the network", as the first run offers it: setup's `--network` choices, "Ask per site" first. */
export type NetworkChoice = 'per-site' | 'every-site' | 'ask'

/** One step of the first run. */
export type FirstRunStepState = 'todo' | 'running' | 'done' | 'failed'

/** What a run of setup said when it stopped: its words, what to do, and the buttons for what can be done here. */
export interface SetupProblem {
  readonly text: string
  readonly fix: readonly string[]
  readonly actions: readonly Action[]
}

/** One line of the check, in plain words: ✓ done, ! worth a look, ✗ failed. */
export interface CheckLine {
  readonly mark: 'ok' | 'warn' | 'fail'
  readonly text: string
}

/**
 * The first run in the panel: what exists, and only the steps still needed, each with where it stands. Everything here
 * is the host's: the code and name to show come from the pairing setup asked for, never from the page. No token is
 * ever in it.
 */
export interface FirstRunView {
  readonly install: {
    readonly state: FirstRunStepState
    /** Setup was run before (in a terminal, say): the agent is installed, and the step is ticked. */
    readonly already: boolean
    /** How far the install is, in its stages (Node, this computer, DeepSeek Harness, the command). */
    readonly progress: { readonly done: number; readonly total: number } | undefined
    /** What it is doing now, in a few words. */
    readonly doing: string | undefined
    /** When it began, in ms since 1970: the panel shows the time since. */
    readonly since: number | undefined
    readonly problem: SetupProblem | undefined
    /**
     * Installed, but Fieldbook's sandbox is not set up (Windows): why, as setup said it, and, where that can change (the
     * administrator's prompt answered no or not in time), the action that runs setup again to set it up.
     */
    readonly sandbox?: SetupProblem | undefined
    /** Where setup puts things here, as the host finds them (the Fieldbook home in use), and what it takes. */
    readonly where: { readonly data: string; readonly config: string; readonly command: string; readonly size: string }
  }
  readonly connect: {
    readonly state: FirstRunStepState
    /** How the token comes: pairing, a pasted token (a server too old to pair, or the person's choice), or not chosen. */
    readonly how: 'pair' | 'paste' | undefined
    /** The server's name as the person gave it, as the host took it (normalized). */
    readonly server: string | undefined
    /** The choices the connection was made with, or the defaults (setup's): "Ask per site", web search off. */
    readonly network: NetworkChoice
    readonly webSearch: boolean
    /** Pairing asks that this computer may switch the server's model too (setup's --allow-switch); off unless chosen. */
    readonly allowSwitch?: boolean | undefined
    /** Waiting for the approval in the console: the code and name setup asked under, and when the request ends. */
    readonly pairing: { readonly code: string; readonly name: string; readonly host: string; readonly expiresAt: number; readonly web: boolean; readonly switch?: boolean | undefined } | undefined
    /** What setup is doing, while it runs and is not waiting for the approval. */
    readonly doing: string | undefined
    readonly problem: SetupProblem | undefined
  }
  readonly check: {
    readonly state: FirstRunStepState
    readonly lines: readonly CheckLine[]
  }
  /** Every step is done: the panel shows how it works here, and "Start". */
  readonly ready: boolean
  /**
   * What "How it works here" says of commands and the network, as setup left it: "Commands and the network" in use
   * (`allow` where the sandbox cannot keep commands off the network), and whether the sandbox works.
   */
  readonly works: { readonly network: 'per-site' | 'every-site' | 'ask' | 'allow'; readonly sandbox: boolean } | undefined
  /** A run of setup is going: Cancel stops it, and leaves nothing half-written. */
  readonly running: boolean
  /**
   * Fieldbook was connected when the first run began, and nothing of it has run or been written since: the name of the
   * server it keeps using, for "Keep using NAME" (empty where config.json names none). `undefined` once it cannot be left.
   */
  readonly leave?: string | undefined
}

/**
 * The tools that run a command: dsh's bash, or on Windows its pwsh (Fieldbook's presets mount one of them, by system),
 * with the same arguments (command, workdir, timeoutMs, run_in_background).
 */
export const COMMAND_TOOLS: readonly string[] = ['bash', 'pwsh']

/** Whether a tool runs a command (COMMAND_TOOLS). */
export function isCommandTool(name: string): boolean {
  return COMMAND_TOOLS.includes(name)
}

// --- Privacy made visible (PLAN §4.10) ---

/** One line of the privacy panel: what it is about, what is so, and a line under it, in a tone. */
export interface PrivacyLine {
  readonly id: 'model' | 'web' | 'commands' | 'tools' | 'reports' | 'upload' | 'providers' | 'extension'
  readonly label: string
  readonly value: string
  readonly detail: string | undefined
  /** `warning` in amber (a public server address, plain HTTP, commands with the network); `error`: the check failed here. */
  readonly tone: 'plain' | 'warning' | 'error'
}

/** The privacy panel: what this computer's configuration and the lockdown check say, as last read. */
export interface PrivacyView {
  readonly lines: readonly PrivacyLine[]
  /** When the configuration was last read and checked, in ms since 1970; `undefined` before the first check ended. */
  readonly checkedAt: number | undefined
  readonly checking: boolean
  /** The lockdown check's outcome: passed, failed (with `findings`), or could not run (with `findings` saying why). */
  readonly check: 'passed' | 'failed' | 'not-run' | 'unknown'
  readonly findings: readonly string[]
  /**
   * Windows: "Forget this folder", which takes back what Fieldbook's sandbox was given in the open folder (its
   * permission entry and Low label); `working` while the agent does it. Not there where there is nothing to forget.
   */
  readonly forget?:
    | {
        readonly folder: string
        readonly working: boolean
        /**
         * What the record of the folders' permissions says of it: given to the sandbox (`through` the recorded folder
         * that holds it, or itself), only folders inside it, or nothing; `unknown` where the record cannot be read.
         */
        readonly grant: 'covers' | 'inside' | 'none' | 'unknown'
        readonly through?: string | undefined
      }
    | undefined
}

/** Everything the panel draws. */
export interface PanelState {
  /** When set, the panel draws this alone. */
  readonly blocker: Blocker | undefined
  /** The folder Fieldbook works on, once there is one. */
  readonly folder: FolderView | undefined
  /**
   * What this window's configuration means for where requests go (VS Code's proxy, say), one sentence each: the
   * panel says it where it introduces itself.
   */
  readonly privacy: readonly string[]
  readonly agent: AgentView
  readonly server: ServerView | undefined
  readonly status: StatusLine | undefined
  readonly conversation: Conversation | undefined
  readonly composer: Composer
  readonly notices: readonly PanelNotice[]
  readonly settings: PanelSettings
  readonly sessions: SessionsView
  /** What the open session's turns changed in the folder; `undefined` until it is known. */
  readonly checkpoints: CheckpointsView | undefined
  /** Sites commands of sessions in this folder want to reach, waiting for the person's answer, oldest first. */
  readonly network: readonly SiteQuestionView[]
  /** The sites the open session's commands were allowed or denied, by name; `undefined` with no proxy, or no session. */
  readonly answeredSites: SessionSitesView | undefined
  /** The first run (PLAN §4.3): while set, the panel draws it alone. */
  readonly firstRun?: FirstRunView | undefined
  /** The privacy panel (PLAN §4.10), while it is open: drawn in place of the conversation. */
  readonly privacyPanel?: PrivacyView | undefined
}
