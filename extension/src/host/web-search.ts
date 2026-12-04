// Web search, per folder (PLAN §3.4, §4.11): which folders the person turned it on for, and what the panel says of it.
//
// Two switches, both the person's: the folder's, which decides whether new agent sessions here get a preset with web
// search (`fieldbook-x`, …); and the agent's (config.json's options.webSearch), which decides whether those presets
// carry Outcrop's web tools at all. The panel turns the second on with the first, and off when no folder has the first
// on: dsh connects to the server's MCP endpoint when it starts, once for each preset with web search, so with no folder
// using it, it should not connect at all.
//
// The folders are kept in VS Code's global storage, by their real paths, and not in a VS Code setting: a folder's own
// `.vscode/settings.json`, which a repository can carry, could otherwise turn web search on for itself. Turning it on
// is asked in VS Code's own dialog; turning it off is not.
import { isAbsolute } from 'node:path'
import { showControls } from '../shared/text.ts'
import type { Confirmation } from './approvals/confirm.ts'

/** Where the folders with web search on are remembered: VS Code's global storage, for every window. */
export const WEB_FOLDERS_KEY = 'fieldbook.webSearchFolders'

/** The folders with web search on, from what VS Code's global storage holds: absolute paths only, each once. */
export function parseWebFolders(saved: string | undefined): string[] {
  if (saved === undefined) return []
  try {
    const value: unknown = JSON.parse(saved)
    if (!Array.isArray(value)) return []
    return [...new Set(value.filter((folder): folder is string => typeof folder === 'string' && isAbsolute(folder)))].slice(-500)
  } catch {
    return []
  }
}

/** VS Code's dialog before web search is turned on for a folder; `agentToo` when the agent's switch goes on with it. */
export function webSearchConfirmation(folder: string, agentToo: boolean): Confirmation {
  return {
    message: 'Turn on web search for new sessions in this folder?',
    detail: [
      `Folder: ${showControls(folder)}`,
      '',
      "New agent sessions here get your Outcrop server's two web tools: web_search, which searches the web through the server, and open_page, which reads a page from those results. The model calls them without asking, as it reads a file. Chats, and sessions already started, do not get them.",
      '',
      'What a page says goes to the model, and a page can be written to steer it. Where commands may use the network, a page could lead the agent to send out what it read.',
      '',
      "It works only with a token the server lets use the web tools (the web scope) and with the server's Internet access on.",
      ...(agentToo ? ['', "Fieldbook's agent loads the web tools when it next starts: it is restarted now if nothing is running, and otherwise when you choose to."] : []),
    ].join('\n'),
    action: 'Turn on web search',
  }
}

/** What the panel says while web search is on for this folder and waits for the agent to restart. */
export const RESTART_TEXT = "Web search is on for this folder. Fieldbook's agent loads the web tools when it restarts, which it can do once nothing is running."

/** What the panel says when the server does not let this computer's token use the web tools. */
export const NO_SCOPE_TEXT =
  "Web search is on for this folder, but the server says this computer's token may not use the web tools, or its Internet access is off: sessions here get no web tools. In the Outcrop console, give this computer's token the web scope (or pair this computer again, asking for web search), and check that Internet access is on in its Settings."

/** What the panel says when the agent could not be restarted because something runs. */
export const BUSY_TEXT = "Fieldbook's agent was not restarted: a session is running, here or in another window. Choose Restart agent once it has finished."
