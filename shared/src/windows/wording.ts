// What Fieldbook says about the Windows sandbox's project permissions (acl.ts, project-access.ts): doctor's findings
// and the Privacy panel's words. W5 puts them in doctor and the panel; they are here so that they are said one way.
import { PROTECTED_IN_PROJECTS } from '../sandbox-runner.ts'

/** Doctor's finding codes for the project permissions. */
export const WINDOWS_ACCESS_CODES = {
  /** A folder's permissions could not be set: its commands do not run. */
  failed: 'windows-access-failed',
  /** A folder's permissions were set, but some of it could not be looked through or protected. */
  incomplete: 'windows-access-incomplete',
  /** Uninstall could not take everything back: the record keeps what is left. */
  left: 'windows-access-left',
  /** Tool folders in the person's profile, on their PATH, that commands cannot read (D8). */
  toolFolders: 'windows-tool-folders',
  /** The proxy's fixed port is taken by another program: commands that need the proxy have no network. */
  proxyPortTaken: 'windows-proxy-port-taken',
  /** Setup's record of the proxy's port is not there (setup's elevated step not run, or undone). */
  proxyPortUnknown: 'windows-proxy-port-unknown',
  /**
   * Commands the agent started in a folder before its permissions were last renewed still run (their generation's
   * entries held on the folder): they can still write what the person moved out of it since they started. A note.
   */
  olderCommands: 'windows-older-commands',
  /**
   * A folder cannot be watched for what is moved out of it (not NTFS on this computer: a share, FAT, a ReFS Dev
   * Drive): renewed before commands run at the first turn after an idle spell, or after each turn
   * (fieldbook.windows.unwatchedFolders). A note.
   */
  unwatched: 'windows-access-unwatched',
  /**
   * A link (a junction, a symbolic link) at a protected name: one a command made was removed, one of the person's that
   * came there while the agent ran was moved aside, or one the person made is kept (what it leads to is not protected);
   * or one could not be taken off its name (the folder's commands do not run).
   */
  link: 'windows-access-link',
} as const

/** A command as the note names it: what it runs, where the runner said. */
interface Named {
  readonly command?: string | undefined
  readonly pid?: number | undefined
}

/** A command's words, on one line and cut short (the panel shows hidden characters by name itself). */
export function commandLabel(command: string | undefined, length = 80): string {
  if (command === undefined) return 'a command'
  // Every run of white space one space: nothing can hide past the label's end on another line, or far to the right.
  const line = command.replace(/\s+/g, ' ').trim()
  return line.length > length ? `${line.slice(0, length - 1)}…` : line
}

/** Up to three commands named, in backquotes, with how many more. */
function named(commands: readonly Named[]): string {
  const shown = commands.slice(0, 3).map((each) => (each.command === undefined ? 'a command' : `\`${commandLabel(each.command)}\``))
  return `${shown.join(', ')}${commands.length > 3 ? `, and ${String(commands.length - 3)} more` : ''}`
}

/**
 * The note while commands of an earlier generation of a folder's permissions still run (project-access.ts holds their
 * generation's entries on the folder for them): in the panel (with Stop) and in doctor (`doctor`: with how to stop
 * them from outside the panel too). Such a command can write what was moved out of the folder (whenever it was moved,
 * since its generation began), and so can any later command through it: one that changes what it runs or reloads.
 */
export function windowsOlderCommandsMessage(folder: string, commands: readonly Named[], { doctor = false, generations }: { readonly doctor?: boolean; readonly generations?: number | undefined } = {}): string {
  const one = commands.length === 1
  const held = generations !== undefined && generations > 1 ? ` Fieldbook keeps ${String(generations)} earlier generations of the folder's permissions on it for them.` : ''
  const head = `${one ? 'A command' : `${String(commands.length)} commands`} the agent started in ${folder} before Fieldbook last renewed that folder's permissions ${one ? 'is' : 'are'} still running (${named(commands)}). Until ${one ? 'it ends' : 'they end'}, files and folders moved out of the folder can still be written through ${one ? 'it' : 'them'}: by ${one ? 'it' : 'them'}, and by later commands that change what ${one ? 'it runs or reloads' : 'they run or reload'} (as a dev server or a watcher reloads what is in the project). Stopping ${one ? 'it' : 'them'} ends that.${held}`
  if (!doctor) return head
  const pids = commands.flatMap((each) => (each.pid === undefined ? [] : [String(each.pid)]))
  return `${head} To stop ${one ? 'it' : 'them'}: Stop in Fieldbook's panel, in a VS Code window of that folder${pids.length === 0 ? '' : `, or end process ${pids.slice(0, 5).join(', ')} (Fieldbook's runner for ${one ? 'it' : 'them'}) in Task Manager`}.`
}

/** What the panel says once the setting stopped a folder's commands of earlier generations as a new session began. */
export function windowsStoppedCommandsMessage(folder: string, commands: readonly Named[]): string {
  const one = commands.length === 1
  return `Stopped ${one ? '1 background command' : `${String(commands.length)} background commands`} from an earlier session in ${folder} (${named(commands)}): files moved out of the folder could still be written through ${one ? 'it' : 'them'}. (The setting fieldbook.windows.stopOlderCommandsOnNewSession is on.)`
}

type Kind = 'failed' | 'incomplete' | 'left' | 'unwatched' | 'unwatchedAfterTurns'

/** A finding's message about a folder's permissions. */
export function windowsAccessMessage(kind: Kind, { folder, detail }: { folder: string; detail: string }): string {
  switch (kind) {
    case 'failed':
      return `Fieldbook could not give the sandbox's accounts what they need in ${folder} (${detail}). The agent's commands do not run in that folder until it can; the agent's own file tools still work. Run fieldbook doctor again, or fieldbook setup if the sandbox's accounts were removed.`
    case 'incomplete':
      return `In ${folder}, Fieldbook could not protect or look through everything: ${detail}. Commands are kept from changing each .git and ${topNames()} that Fieldbook could reach; anything it names here may not be.`
    case 'unwatched':
      return `Fieldbook cannot watch ${folder} for files and folders moved out of it (${detail}). With fieldbook.windows.unwatchedFolders at renewBeforeCommands (the default), it renews that folder's permissions before the agent's commands run there at the first turn after an idle spell (one that joins a turn already running there shares that turn's), and that turn waits for it: it walks the whole folder, about 0.4 ms a file, some 40 seconds for 100,000 files on a small Windows Server. Nothing moved out of the folder between turns stays writable by a later turn's commands. To have turns not wait, set it to renewAfterTurns (what is moved out between turns then stays writable by the next turn); for both, keep the project on an NTFS drive of this computer.`
    case 'unwatchedAfterTurns':
      return `Fieldbook cannot watch ${folder} for files and folders moved out of it (${detail}). With fieldbook.windows.unwatchedFolders at renewAfterTurns, it renews that folder's permissions in the background once each turn there ends (about 0.4 ms a file, some 40 seconds for 100,000 files on a small Windows Server), so turns do not wait; but what is moved out of the folder after that renewal, between turns, stays writable by the next turn's commands until the folder is renewed again (after that turn, or by the renewal every four hours while the agent runs). For full protection set it to renewBeforeCommands, or keep the project on an NTFS drive of this computer.`
    case 'left':
      return `Uninstall could not take back all of Fieldbook's permissions on your folders: ${detail}. They only let Fieldbook's sandbox accounts (gone after uninstall) in, and a Low label; Fieldbook's record of them is kept in its state folder, and fieldbook uninstall tries again.`
  }
}

/** The protected names at the top of a project, as said to a person. */
function topNames(): string {
  return `${PROTECTED_IN_PROJECTS.filter((name) => name !== '.git').join(', ')} and VS Code's workspace files at the top of the folder`
}

/** Doctor's line about tool folders the commands cannot use (D8), with the folders to name. */
export function toolFoldersMessage(folders: readonly string[]): string {
  const shown = folders.slice(0, 8).join(', ')
  return `These folders on your PATH are in your Windows profile, which the agent's commands cannot read, so the tools in them do not run in the sandbox: ${shown}${folders.length > 8 ? `, and ${String(folders.length - 8)} more` : ''}. Tools installed for everyone (in Program Files) work. To let commands use one of these, run fieldbook setup and allow that folder: every command can then read what is in it.`
}

/** Doctor's line when the proxy's port is taken by something else. */
export function proxyPortTakenMessage(port: number): string {
  return `Another program listens on 127.0.0.1 port ${String(port)}, the port Fieldbook's setup kept for its network proxy, so commands that should reach the network through the proxy ("Ask per site", "Every site") have none. Close that program (or restart Windows), then start Fieldbook again; if it keeps happening, run fieldbook setup to pick another port.`
}

/** Doctor's line when setup's record of the port is missing. */
export const PROXY_PORT_UNKNOWN_MESSAGE =
  "Fieldbook's setup has no record of its network proxy's port on this computer (HKLM\\SOFTWARE\\Fieldbook\\Sandbox), so the agent's commands have no network through the proxy. Run fieldbook setup again."

/**
 * The Privacy panel's words on Windows about what Fieldbook does to the folders sessions run in: after the "Agent
 * commands" line's own, as its detail's end.
 */
export const WINDOWS_PRIVACY_PROJECTS =
  "On Windows, each folder a session runs in is opened to Fieldbook's sandbox accounts: the agent's commands may change files there, but not .git (at any depth) or " +
  `${topNames()}, and the folder is labelled Low integrity so that the sandbox may write in it and nowhere else (your own Low-integrity programs, such as a browser's sandboxed parts, may then write there too). That stays while Fieldbook is installed: uninstalling Fieldbook, or forgetting the folder, takes it back.`

/** The Privacy panel's words when a folder could not be prepared: no command runs there. */
export function windowsPrivacyNotReady(folder: string): string {
  return `Fieldbook could not prepare ${folder} for its sandbox, so the agent's commands do not run here (fieldbook doctor says why).`
}
