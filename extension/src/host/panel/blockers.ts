// What the panel says when something keeps it from working, in the words of PLAN §4.12: what happened, in the
// person's terms, and the next step as a button.
import type { CheckFinding, NestedGitNotice, OlderCommandsNote, StoppedCommandsNotice } from '@fieldbook/shared'
import { windowsOlderCommandsMessage, windowsStoppedCommandsMessage } from '@fieldbook/shared'
import type { Action, Blocker, PanelNotice } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'

const INSTALL: Action = { id: 'install', label: 'Install' }
const CHECK_AGAIN: Action = { id: 'checkAgain', label: 'Check again' }
const OPEN_FOLDER: Action = { id: 'openFolder', label: 'Open Folder' }
const MANAGE_TRUST: Action = { id: 'manageTrust', label: 'Manage Workspace Trust' }
const RUN_DOCTOR: Action = { id: 'runDoctor', label: 'Run doctor' }
const SHOW_LOG: Action = { id: 'showLog', label: 'Show log' }
const RETRY: Action = { id: 'retry', label: 'Try again' }
const CHOOSE_FOLDER: Action = { id: 'chooseFolder', label: 'Choose a folder' }

// What the install needs is checked again each time the panel is shown, and on "Check again".

export function notInstalled(): Blocker {
  return {
    kind: 'not-installed',
    title: "The agent isn't installed yet.",
    text: "Fieldbook runs DeepSeek Harness, an open-source coding agent, on this computer. Fieldbook's setup installs it, connects it to your Outcrop server and checks it. Install opens a terminal with what to run.",
    details: [],
    actions: [INSTALL, CHECK_AGAIN],
  }
}

/**
 * The agent has an older DeepSeek Harness than this extension works with. Fieldbook's update does not move to
 * another version yet: the setup of the matching release does.
 */
export function needsUpdate(installed: string, wanted: string): Blocker {
  return {
    kind: 'needs-update',
    title: `This version of the extension needs DeepSeek Harness ${wanted}; Fieldbook's agent has ${installed}.`,
    text: "Run the setup from the Fieldbook release that matches this extension (./setup.sh in its bundle, or setup.cmd on Windows): it installs that version beside the one you have. Fieldbook's update command does not move to another version yet. Then choose Check again.",
    details: [],
    actions: [CHECK_AGAIN, RUN_DOCTOR],
  }
}

export function untestedVersion(installed: string, wanted: string): Blocker {
  return {
    kind: 'untested-version',
    title: 'This combination has not been tested.',
    text: `Fieldbook's agent has DeepSeek Harness ${installed}, and this version of the extension was tested with ${wanted} only. Install the extension that came with your Fieldbook, or the Fieldbook release that matches this extension (./setup.sh in its bundle, or setup.cmd on Windows). Then choose Check again.`,
    details: [],
    actions: [CHECK_AGAIN, RUN_DOCTOR],
  }
}

export function installBroken(message: string): Blocker {
  return { kind: 'install-broken', title: "Fieldbook's install is not complete.", text: message, details: [], actions: [INSTALL, CHECK_AGAIN, RUN_DOCTOR] }
}

export function noFolder(): Blocker {
  return { kind: 'no-folder', title: 'Open a folder to start.', text: 'Fieldbook works on the folder you have open.', details: [], actions: [OPEN_FOLDER] }
}

export function chooseFolder(count: number): Blocker {
  return {
    kind: 'choose-folder',
    title: 'Choose the folder Fieldbook works on.',
    text: `This workspace has ${count} folders. Fieldbook works on one at a time: its sessions start there, and its sandbox lets it change files only there.`,
    details: [],
    actions: [CHOOSE_FOLDER],
  }
}

export function untrusted(): Blocker {
  return {
    kind: 'untrusted',
    title: "Fieldbook is off in folders you haven't trusted.",
    text: "A project's own instructions go straight to the model, and the agent runs commands in the folder. Trust the folder to use Fieldbook here.",
    details: [],
    actions: [MANAGE_TRUST],
  }
}

export function folderRefused(message: string): Blocker {
  return { kind: 'folder-refused', title: 'Fieldbook does not work in this folder.', text: message, details: [], actions: [OPEN_FOLDER] }
}

/**
 * Findings that are not about what dsh is configured to do: Fieldbook is not set up, or dsh kept stopping. Every
 * other finding comes from a check of dsh's configuration, its home or its install (the lockdown check, PLAN §3.4).
 */
const NOT_PRIVACY = new Set(['not-set-up', 'keeps-stopping'])

/**
 * The agent will not start until something is fixed. A failed privacy check is said as such, with each finding in
 * words; anything else (not set up, dsh kept stopping) with the supervisor's own message.
 */
/** The agent was stopped on purpose (`fieldbook agent stop`, update, uninstall): it starts again only when asked. */
export function agentStopped(message: string): Blocker {
  return {
    kind: 'agent-stopped',
    title: 'The agent is stopped.',
    text: `${message} Start it when you want to use Fieldbook here.`,
    details: [],
    actions: [{ id: 'startAgent', label: 'Start the agent' }, SHOW_LOG],
  }
}

export function agentFailed(message: string, findings: readonly CheckFinding[]): Blocker {
  const problems = findings.filter((finding) => finding.warning !== true)
  const privacy = problems.some((finding) => !NOT_PRIVACY.has(finding.code))
  const details = problems.map((finding) => finding.message).filter((line) => line !== message)
  return {
    kind: 'agent-failed',
    title: privacy ? "Fieldbook won't start the agent: a privacy check failed." : "Fieldbook's agent could not start.",
    text: privacy ? 'Fieldbook checks what the agent is configured to do before it starts it, and found the following. Run doctor to see every check.' : message,
    details,
    actions: [RUN_DOCTOR, SHOW_LOG, RETRY],
  }
}

/** The connection was lost and is being made again. */
export function reconnecting(message: string, retryAt: number, now: number): PanelNotice {
  const seconds = Math.max(1, Math.round((retryAt - now) / 1000))
  return {
    id: 'agent-reconnecting',
    tone: 'warning',
    text: `Fieldbook lost its connection to the agent (${message}). Trying again in ${seconds} s.`,
    actions: [{ id: 'retry', label: 'Try now' }, SHOW_LOG],
  }
}

/**
 * The open session's last turn was cut off: dsh stopped while it ran and closed it when it started again
 * (`interrupted`), or the session was branched while it ran (`forked`). Worded to be true when the session is
 * reopened days later.
 */
export function turnCutOff(cause: 'interrupted' | 'forked'): PanelNotice {
  return {
    id: 'turn-cut-off',
    tone: 'warning',
    text:
      cause === 'forked'
        ? "This session was branched while its last turn ran, which cut that turn off. Your session is saved."
        : "The agent stopped while this session's last turn ran, and was started again. Your session is saved; that turn was cut off.",
    actions: cause === 'forked' ? [{ id: 'continue', label: 'Continue' }] : [{ id: 'continue', label: 'Continue' }, SHOW_LOG],
  }
}

export function tokenRefused(forbidden: boolean): PanelNotice {
  return {
    id: 'token-refused',
    tone: 'error',
    text: forbidden
      ? "The server refused this computer's token from this address. A token can be limited to one network; if this computer has moved, connect it again."
      : "The server no longer accepts this computer's token. It may have been revoked.",
    actions: [{ id: 'install', label: 'Connect again' }, RUN_DOCTOR],
  }
}

/** `startos`: the server's /health said where its StartOS dashboard is (kept from when it last answered). */
export function notOutcrop(host: string, startos = false): PanelNotice {
  return {
    id: 'not-outcrop',
    tone: 'warning',
    text: `The server at ${host} is on, but Outcrop isn't answering yet.`,
    actions: [{ id: 'tryNow', label: 'Try again' }, ...(startos ? [{ id: 'openStartos', label: 'Open StartOS' } as const] : [])],
  }
}

export function noSandbox(): PanelNotice {
  return {
    id: 'no-sandbox',
    tone: 'error',
    text: "Commands can't run here: this system won't let the sandbox start. Run doctor to see what to change (one command).",
    actions: [RUN_DOCTOR],
  }
}

/** An approval for a session of another folder: this window shows a notice, the window with that folder the card. */
/** Another session waits for an answer: one of this folder's can be opened here; another folder's is answered there. */
export function approvalElsewhere(sessionId: string, cwd: string | undefined, here: boolean, what: 'OK' | 'answer' = 'OK'): PanelNotice {
  if (here) {
    return { id: `elsewhere:${sessionId}`, tone: 'warning', text: `Another session in this folder is waiting for your ${what}.`, actions: [{ id: 'openSession', label: 'Open', target: sessionId }] }
  }
  const where = cwd === undefined ? 'another folder' : cwd
  return { id: `elsewhere:${sessionId}`, tone: 'info', text: `A session in ${where} is waiting for your ${what}.`, actions: [] }
}

/**
 * A `.git` came into a session's folder while the agent worked there (the supervisor's watch: nested-git-guard.ts),
 * which the person's git and VS Code's git extension would open, and run what its settings name, outside the
 * sandbox. Said in every window of that folder (or one inside or around it), until the person says they have read it.
 */
export function nestedGitNotice(notice: NestedGitNotice): PanelNotice {
  const path = showControls(notice.path)
  const folder = showControls(notice.folder)
  const movedTo = showControls(notice.movedTo ?? '')
  const why = showControls(notice.why ?? '')
  const name = (shown: string): string => shown.slice(shown.lastIndexOf('/') + 1)
  // A folder: the session's own (`.`), or one in it.
  const theFolder = notice.path === '.' ? `the folder ${folder}` : `the folder ${path} in ${folder}`
  const risk = "A repository's settings can make your git, and VS Code's git extension, run a program outside the sandbox"
  let text: string
  switch (notice.kind) {
    case 'unreadable':
      text =
        notice.outcome === 'opened'
          ? `While the agent worked, ${theFolder} was made unreadable to you, which could hide a git repository in it from Fieldbook. Fieldbook made it readable to you again, to look inside.`
          : `While the agent worked, ${theFolder} was made unreadable to you, and Fieldbook could not look inside it (${why}). Before you use git there, check it for a .git or a git repository's files.`
      break
    case 'gitdir':
      text =
        notice.outcome === 'moved'
          ? `While the agent worked, ${theFolder} came to look like a git repository (a HEAD file with objects and refs folders), which git would open. ${risk}, so Fieldbook renamed its HEAD to ${movedTo}. If it is meant to be a repository, read its config file and hooks folder, then rename that file back to HEAD.`
          : `While the agent worked, ${theFolder} came to look like a git repository (a HEAD file with objects and refs folders), which git would open. ${risk}. It was left as it is: ${why}. Before you use git there, read its config file and hooks folder.`
      break
    case 'repo-file':
      text =
        notice.outcome === 'moved'
          ? `While the agent worked, ${path} in ${folder} changed: a file of a git repository's settings or hooks. ${risk}, so Fieldbook moved it aside to ${movedTo}. If the change was meant, read it, then rename it back to ${name(path)}.`
          : `While the agent worked, ${path} in ${folder} changed: a file of a git repository's settings or hooks. ${risk}. It was left as it is: ${why}. Read it before you use git there.`
      break
    default: {
      const what =
        notice.kind === 'file'
          ? `a .git file, which points git at a repository in another folder, appeared at ${path} in ${folder}`
          : notice.kind === 'link'
            ? `a link named .git appeared at ${path} in ${folder}`
            : `a git repository appeared at ${path} in ${folder}`
      const check = notice.kind === 'file' ? 'read it, and the config file and hooks folder of the repository it names' : `read its config file and hooks folder, rename the file inside it named HEAD.fieldbook-quarantine-… back to HEAD`
      text =
        notice.outcome === 'moved'
          ? `While the agent worked, ${what}. ${risk}, so Fieldbook moved it aside to ${movedTo}. If you or the agent meant to make it (a git init, a clone, a submodule update), ${check}, then rename it back to ${name(path)}.`
          : `While the agent worked, ${what}. ${risk}. It was left where it is: ${why}. Before you use git in that folder, ${notice.kind === 'file' ? check : 'read its config file and hooks folder'}, or delete it.`
    }
  }
  return { id: `nested-git:${notice.id}`, tone: 'warning', text, actions: [{ id: 'dismissNestedGit', label: 'Got it', target: notice.id }] }
}

/**
 * Windows: commands of this folder that started before its permissions were last renewed still run (a dev server left
 * by an earlier session, say): quietly said, with Stop, for as long as they run.
 */
export function olderCommandsNotice(note: OlderCommandsNote): PanelNotice {
  const text = showControls(windowsOlderCommandsMessage(note.folder, note.commands, { generations: note.generations }))
  return { id: `older-commands:${note.folder.toLowerCase()}`, tone: 'info', text, actions: [{ id: 'stopOlderCommands', label: note.commands.length === 1 ? 'Stop it' : 'Stop them', target: note.folder }] }
}

/** Windows: the setting stopped commands of earlier generations as a new session began here: said until read. */
export function stoppedCommandsNotice(notice: StoppedCommandsNotice): PanelNotice {
  return { id: `stopped-commands:${notice.id}`, tone: 'info', text: showControls(windowsStoppedCommandsMessage(notice.folder, notice.commands)), actions: [{ id: 'dismissStoppedCommands', label: 'Got it', target: notice.id }] }
}

/**
 * The open session is in Full access: said at the top of the panel, in red, for as long as it is, with the way out.
 * `offered` is false when the person's settings no longer offer it: the session then takes no message until it leaves.
 */
export function fullAccessOn(offered: boolean): PanelNotice {
  return {
    id: 'full-access',
    tone: 'error',
    text: offered
      ? 'Full access: this session runs every command without the sandbox and never asks. Its commands can use the network and change every file you can.'
      : 'Full access: this session runs every command without the sandbox and never asks, and your settings no longer offer it. Fieldbook puts it back in "Edit this folder", and it takes no message until then.',
    actions: [{ id: 'leaveFullAccess', label: 'Leave Full access' }],
  }
}

/** The open session is in a mode the panel does not offer (it was set elsewhere): said in red, with what it means. */
export function modeNotOffered(label: string, description: string): PanelNotice {
  return {
    id: 'mode-not-offered',
    tone: 'error',
    text: `This session is in ${label}, which Fieldbook does not offer here. ${description} Choose another mode to leave it.`,
    actions: [],
  }
}

/** VS Code is set to use a proxy, which Fieldbook does not use for the server. */
export function proxyNote(proxy: string, server: string | undefined): string {
  const where = server === undefined || server === '' ? 'your server' : server
  return `VS Code is set to use a proxy (${proxy}). Fieldbook does not use it for your server: the panel and the agent reach ${where} directly. The agent's commands may use the proxies set in your environment.`
}

export function failedAction(id: string, message: string): PanelNotice {
  return { id: `failed:${id}`, tone: 'error', text: message, actions: [SHOW_LOG] }
}

/** The session the panel showed was archived (in another window): it no longer runs, and can be restored. */
export function sessionArchived(sessionId: string): PanelNotice {
  return {
    id: 'session-archived',
    tone: 'warning',
    text: 'The session open here was archived, so it no longer runs: the panel left it. Restore it to go on with it.',
    actions: [{ id: 'restoreSession', label: 'Restore', target: sessionId }],
  }
}
