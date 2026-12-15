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
  /** A folder's permissions have waited over an hour to be renewed, for a command of it that is still running. */
  oldGeneration: 'windows-access-old-generation',
} as const

/** A finding when a long-running command keeps a folder's permissions from being renewed. */
export function windowsOldGenerationMessage(folder: string, minutes: number): string {
  return `A command of the agent's has been running in ${folder} for over ${String(minutes)} minutes (one started in the background, perhaps), so Fieldbook has not renewed that folder's permissions: until it does, the agent's commands there can still write files and folders you moved out of it. Stopping that command lets Fieldbook renew them.`
}

type Kind = 'failed' | 'incomplete' | 'left'

/** A finding's message about a folder's permissions. */
export function windowsAccessMessage(kind: Kind, { folder, detail }: { folder: string; detail: string }): string {
  switch (kind) {
    case 'failed':
      return `Fieldbook could not give the sandbox's accounts what they need in ${folder} (${detail}). The agent's commands do not run in that folder until it can; the agent's own file tools still work. Run fieldbook doctor again, or fieldbook setup if the sandbox's accounts were removed.`
    case 'incomplete':
      return `In ${folder}, Fieldbook could not protect or look through everything: ${detail}. Commands are kept from changing each .git and ${topNames()} that Fieldbook could reach; anything it names here may not be.`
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
