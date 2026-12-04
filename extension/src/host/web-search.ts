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

/** Where the folders that let web searches run without asking are remembered: VS Code's global storage. */
export const WEB_NO_ASK_KEY = 'fieldbook.webSearchWithoutAsking'

/** The two ways to turn web search on, as the dialog's buttons say them: asking before each search is the first. */
export const WEB_CHOICES = ['Turn on, ask before each search', 'Turn on, search without asking'] as const

/** What this computer's commands can reach now, for the dialog: by the network setting and the sandbox. */
export type CommandsReach = 'no-network' | 'per-site' | 'every-site' | 'network' | 'unknown'

/**
 * VS Code's dialog before web search is turned on for a folder: what leaves the computer, what can steer the agent,
 * and the choice of asking before each search (the first button) or not. `agentToo` when the agent's switch goes on
 * with it.
 */
export function webSearchDialog(folder: string, agentToo: boolean, commands: CommandsReach): { readonly message: string; readonly detail: string; readonly actions: readonly string[] } {
  const reach =
    commands === 'no-network'
      ? "This computer's commands run with no network now (\"Off\"): a page cannot lead them to send anything out without your OK."
      : commands === 'per-site'
        ? "This computer's commands reach the network only through Fieldbook's proxy, which asks you before each new site (\"Ask per site\"): a page cannot lead them to send anything to a site you did not allow."
        : commands === 'every-site'
          ? "This computer's commands reach every site on the internet through Fieldbook's proxy now (\"Every site\"): a page could also lead the agent to send out what it read with a command, and nothing would ask."
          : commands === 'network'
        ? "This computer's commands can use the network now: a page could also lead the agent to send out what it read with a command, and nothing would ask."
        : "Fieldbook could not tell whether this computer's commands can use the network now."
  return {
    message: 'Turn on web search for new sessions in this folder?',
    detail: [
      `Folder: ${showControls(folder)}`,
      '',
      "New agent sessions here get your Outcrop server's two web tools: web_search, and open_page, which reads a page from those results. Chats, and sessions already started, do not get them.",
      '',
      "• Each search's words leave this computer: your server sends them to public search engines. A model misled by something it read (a file, a page) can put what it read, code or a key, into a search. That holds in every mode, Plan included, and whatever the network setting.",
      "• open_page opens only links from this computer's own searches, unless the server's admin has lifted that (\"Apps may open any public link\" in the console's Settings).",
      '• What a page says goes to the model, and a page can be written to steer it.',
      `• ${reach}`,
      '',
      'Ask before each search (recommended): each search and each page waits for your OK on its card, which shows the words or the address it sends. Search without asking: Fieldbook answers for you in this folder, and nothing asks first.',
      '',
      "It works only with a token the server lets use the web tools (the web scope), and with the server's Internet access on.",
      ...(agentToo ? ['', "Fieldbook's agent loads the web tools when it next starts: it is restarted now if nothing is running, and otherwise when you choose to."] : []),
    ].join('\n'),
    actions: WEB_CHOICES,
  }
}

/** What the panel says while web search is on for this folder and waits for the agent to restart. */
export const RESTART_TEXT = "Web search is on for this folder. Fieldbook's agent loads the web tools when it restarts, which it can do once nothing is running."

/** What the panel says when the server does not let this computer's token use the web tools. */
export const NO_SCOPE_TEXT =
  "Web search is on for this folder, but the server says this computer's token may not use the web tools, or its Internet access is off: sessions here get no web tools. Pairing this computer again with web search on asks the server for them (Pair again: fieldbook setup --pair --web-search on, in a terminal); or, in the Outcrop console, open Access, edit this computer's token and give it the web scope. Check too that Settings → Chat has Internet access on. Then restart Fieldbook's agent."

/** What the panel says when the agent could not be restarted because something runs. */
export const BUSY_TEXT = "Fieldbook's agent was not restarted: a session is running, here or in another window. Choose Restart agent once it has finished."
