// Fieldbook's guard: a dsh plugin, shipped with Fieldbook and loaded by its patch, that holds dsh's own file tools to
// the rule Fieldbook's sandbox script holds commands to. It is plain JavaScript, with nothing but Node's own modules,
// because dsh imports it from Fieldbook's folder, by path; Fieldbook checks its SHA-256 before each start.
//
// dsh's file tools (write, edit, apply_patch) run inside dsh, not in the sandbox commands run in. In the default
// mode they could write a project's .git/config with no approval, and git would then run whatever it names
// (core.fsmonitor, a clean filter) with the person's rights, the next time anything runs git there. VS Code runs
// what .vscode's tasks and settings and a workspace file name; direnv runs .envrc; dev containers and husky run theirs.
//
// Before each change through its file service, dsh asks for one decision: fs/write-intent, fs/edit-intent or
// fs/delete-intent (dsh-fs), with the resolved target and the tool call making it. The guard listens first on each.
// For a protected path it asks the person through dsh's own approval, the card a command that leaves the sandbox
// raises, allowed once; anything but "allowed once" refuses the change. Then the decision goes on to dsh's own policy.
// A subagent's change is refused without a question: dsh rejects every approval a subagent asks for (it pins a
// delegated child's approval policy to "never"), and so does a session whose approval policy is "never".
//
// Protected, where the folder is the session's:
// - any path with a `.git` component, at any depth: the repository, a submodule's, a nested one;
// - at the top of the folder: .vscode, .envrc, .devcontainer, .devcontainer.json, .husky and any *.code-workspace.
// Each path is looked at as the tool gave it and as the kernel finds it (dsh resolves a target with its links
// followed), so neither a link in the project that leads into .git nor a .git that is itself a link gets past.
//
// It also asks before every call of a tool that reaches an MCP server (Outcrop's web tools, `mcp__web__*`, and
// dsh's MCP resource tools): through dsh's own `tools/pre-execute` decision, which turns an `ask` into the same
// approval. What such a call sends (a search's words, a page's address) leaves the computer; the person decides each
// one, or lets the panel answer for them in a folder where they chose so. Where nobody can be asked (a subagent, a
// session in Full access, whose approval policy is "never"), dsh refuses the call.
//
// Before any of that, each tool call is held to the rule of which folders a session may be opened in (Fieldbook's
// checkSessionFolder: not the home folder, nor one that holds Fieldbook's own folders, and the rest). The panel and
// `fieldbook run` ask before they make a session; a session made any other way (in dsh's own web page, which
// `fieldbook web` opens, or through dsh's API) is not asked about when it is made, so the guard asks for every tool
// call: it sends the session's folder, and the working directory it is in now where `working_directory` moved it, to
// the supervisor that started this dsh, on its control socket (agent.sock in the runtime folder, the folder dsh is
// started in: process.cwd() when the guard is loaded), and the supervisor answers with the rule's verdict. A refused
// folder, a session whose folder is not known, and a supervisor that cannot be asked or answers anything else all
// refuse the call, and the model is told why; a call cancelled meanwhile stops waiting at once. A change of the working
// directory to a refused folder is refused before it is made (dsh's `working-directory/access`), the target taken as
// dsh takes it. These look at paths as they are when asked: a link renamed on the way to the folder afterwards is the
// sandbox script's to catch (sandbox-runner.ts), which looks at what each folder commands may write in is when each
// command starts.
//
// And it holds goals ("keep going until done") to Fieldbook's rule, through the same decision, where nothing the model
// says can change it: dsh lets the model make a goal, or change one, in any turn the person started, with any round
// limit. The guard refuses `create_goal` and `update_goal` naming a limit above GOAL_ROUND_LIMIT, and `create_goal` in
// a session where nobody is asked before anything runs (Full access, whose approval policy is "never", or no sandbox):
// a goal there runs round after round without the sandbox, so only the person makes one, in the panel, after VS
// Code's own dialog. The model is told why, plainly.
//
// It also gives dsh the server's own certificate authority, where Fieldbook has one (its row's configuration names the
// file and the fingerprint config.json keeps): it reads the file, holds it to that fingerprint, and adds it to what
// this process trusts (tls.setDefaultCACertificates, on top of what Node trusts already). That reaches dsh's requests
// to the server, fetch's and node:https's, in this process alone: nothing is put in the environment, so no command
// dsh runs, in the sandbox or out of it, trusts the authority. A file that is not the one named stops the guard with
// an error before anything else: dsh then reports the row as not activated, and Fieldbook stops dsh. That stop is
// Fieldbook's check after a start (lockdown.ts, checkRunning, which reads "did not activate" in dsh's output), not dsh's
// own: dsh refuses to start only for a failed row of its required list, which is built into it and cannot name this
// one. Until Fieldbook stops it, dsh cannot verify the server (nothing else trusts the authority). Once the
// authority is trusted (or there is none), the guard provides SERVER_TRUST_SERVICE, which the row of Outcrop's web
// tools waits for: dsh starts its rows all at once, and that row connects to the server as it starts.
//
// What stays open: dsh writes after this decision, and its sandboxing backend looks the path up again just before
// the write. A link that a command running at the same time swaps in between would send the write elsewhere. dsh
// documents that race for its own check of the sandbox ("an ancestor symlink swapped between the containment
// re-check and the syscall", dsh-fs-sandbox) and accepts it; the same holds here, for the same time between check
// and write.
import { createHash, X509Certificate } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { isAbsolute, join, relative, sep } from 'node:path'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'
import tls from 'node:tls'

/** The plugin's name, which dsh's loader knows it by. */
export const name = 'fieldbook-guard'

/** The services it needs: dsh's file service, for the path a target is at. The approval service it takes as found. */
export const inject = ['fs']

/**
 * The service the guard provides once the server's certificate authority is trusted (or there is none to trust): the
 * row of Outcrop's web tools waits for it (presets.ts). Its value says which authority, by fingerprint.
 */
export const SERVER_TRUST_SERVICE = 'fieldbookServerTrust'

/** The most a certificate authority's file may be: Outcrop's is under 1 KiB (server-ca.ts has the same). */
const MAX_CA_BYTES = 64 * 1024

/** A fingerprint as config.json keeps it: `3F:A2:...:9C`. */
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/

/** The SHA-256 fingerprint of a certificate's DER bytes, as config.json keeps it. */
function fingerprintOf(der) {
  return createHash('sha256').update(der).digest('hex').toUpperCase().replace(/(..)(?!$)/g, '$1:')
}

/**
 * Windows, as Fieldbook's core says it before it reads the access control list (shared/src/file-access.ts,
 * checkWindowsAccess): whether only the person may reach `path` is not checked here. The core reads the file's owner
 * and list, and refuses one another account may read or change, before every start of dsh, which this runs in; the
 * guard has nobody to show a finding to, so it says the check was not made rather than read the list again.
 * @param {string} path
 * @returns {{ kind: 'ok' } | { kind: 'refused', what: string } | { kind: 'not-checked', what: string }}
 */
export function checkWindowsAccess(path) {
  void path
  return { kind: 'not-checked', what: 'was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed' }
}

/**
 * Read the server's certificate authority and check it as Fieldbook's start does (server-ca.ts, readServerCa): a
 * plain file, not a link, of this process's user, that no one else may read or change, holding one PEM certificate
 * and nothing else, a CA, valid now, whose SHA-256 fingerprint is `sha256`. On Windows, which has no user ID and whose
 * mode bits say nothing of who may reach a file, the owner and the mode are not checked here (checkWindowsAccess):
 * Fieldbook's own check of the same file, just before it starts dsh, shows that as a warning.
 * @param {{ file: unknown, sha256: unknown }} named - the file and fingerprint the row's configuration names.
 * @param {{ uid?: number, now?: Date, platform?: string }} [facts] - the user, the time and the system to check
 *   against; this process's, now, and this one.
 * @returns {string} the certificate, PEM.
 * @throws an Error saying what is wrong.
 */
export function readServerCa(named, { uid = process.getuid?.(), now = new Date(), platform = process.platform } = {}) {
  const { file, sha256 } = named ?? {}
  const fail = (what) => new Error(`Fieldbook's guard does not trust the server's certificate authority: ${what} Fieldbook stops dsh; run fieldbook setup again.`)
  if (typeof file !== 'string' || !isAbsolute(file)) throw fail('its configuration names no file by an absolute path.')
  if (typeof sha256 !== 'string' || !FINGERPRINT.test(sha256)) throw fail('its configuration names no fingerprint.')
  let fd
  try {
    const seen = lstatSync(file)
    if (!seen.isFile()) throw fail(`${file} is not a plain file${seen.isSymbolicLink() ? ' (it is a link)' : ''}.`)
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) throw fail(`${file} changed while the guard read it.`)
    if (platform === 'win32') {
      const access = checkWindowsAccess(file)
      if (access.kind === 'refused') throw fail(`${file} ${access.what}.`)
    } else {
      if (uid !== undefined && opened.uid !== uid) throw fail(`${file} belongs to another user.`)
      if ((opened.mode & 0o077) !== 0) throw fail(`${file} may be read or changed by others (mode ${(opened.mode & 0o777).toString(8)}).`)
    }
    if (opened.size > MAX_CA_BYTES) throw fail(`${file} is larger than a certificate authority is.`)
    // At most one byte more than the limit, whatever the file grew to since its size was read.
    const buffer = Buffer.alloc(MAX_CA_BYTES + 1)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    if (length > MAX_CA_BYTES) throw fail(`${file} is larger than a certificate authority is.`)
    const text = buffer.subarray(0, length).toString('utf8')
    const blocks = text.match(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g) ?? []
    const rest = blocks.reduce((left, block) => left.replace(block, ''), text).trim()
    if (blocks.length !== 1 || rest !== '' || !blocks[0].startsWith('-----BEGIN CERTIFICATE-----')) throw fail(`${file} is not one certificate in PEM.`)
    let certificate
    try {
      certificate = new X509Certificate(blocks[0])
    } catch {
      throw fail(`${file} is not a certificate the guard can read.`)
    }
    if (!certificate.ca) throw fail(`${file} is not a certificate authority's.`)
    if (certificate.validToDate.getTime() <= now.getTime() || certificate.validFromDate.getTime() > now.getTime()) throw fail(`${file} is not valid now.`)
    const found = fingerprintOf(certificate.raw)
    if (found !== sha256) throw fail(`${file} is not the one config.json names: its fingerprint is ${found}, and config.json's is ${sha256}.`)
    return certificate.toString()
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Fieldbook's guard")) throw error
    throw fail(`${file} cannot be read (${error?.code ?? error?.message ?? String(error)}).`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Add a certificate authority to what this process trusts, on top of what it trusts already (Node's own, and the
 * system's with --use-system-ca), for every TLS connection made from now on. Nothing goes in the environment.
 * @param {string} pem - the certificate, PEM.
 * @throws an Error when this Node cannot (it has no tls.setDefaultCACertificates).
 */
export function trustCa(pem) {
  if (typeof tls.setDefaultCACertificates !== 'function' || typeof tls.getCACertificates !== 'function') {
    throw new Error("Fieldbook's guard does not trust the server's certificate authority: this Node cannot add one to what it trusts (it has no tls.setDefaultCACertificates). Fieldbook stops dsh; run fieldbook setup again.")
  }
  const current = tls.getCACertificates('default')
  if (!current.includes(pem)) tls.setDefaultCACertificates([...current, pem])
}

/** The most rounds a goal may run: Fieldbook's GOAL_ROUND_LIMIT (shared/src/gateway/goals.ts; a test keeps them equal). */
export const GOAL_ROUND_LIMIT = 12

/** What the model is told when it names a larger round limit. Model-facing text. */
export const GOAL_LIMIT_REFUSAL = `A goal may run at most ${GOAL_ROUND_LIMIT} rounds here: Fieldbook refuses a larger max_goal_rounds. Leave max_goal_rounds out (the limit is then ${GOAL_ROUND_LIMIT}), or give ${GOAL_ROUND_LIMIT} or fewer.`

/** What the model is told when it makes a goal where nobody is asked before anything runs. Model-facing text. */
export const GOAL_FULL_ACCESS_REFUSAL =
  'This session runs without the sandbox and nobody is asked before anything runs, so Fieldbook does not let a goal be made here: its rounds would run on their own. Carry on with the work in this turn; if the person wants a goal, they set it in the panel.'

/**
 * Whether a goal tool's call is refused, and why: a round limit above GOAL_ROUND_LIMIT (create_goal, update_goal), or
 * create_goal where nobody can be asked.
 * @param {string} tool - the tool's name.
 * @param {unknown} args - its parsed arguments.
 * @param {boolean} unattended - the session runs with no sandbox, or with no one to ask.
 * @returns {string | undefined} the reason to give the model, or `undefined` when the call goes on.
 */
export function goalRefusal(tool, args, unattended) {
  if (tool !== 'create_goal' && tool !== 'update_goal') return undefined
  const given = args !== null && typeof args === 'object' ? args : {}
  const limit = given.max_goal_rounds
  // Any limit given that is not a whole number up to GOAL_ROUND_LIMIT (a string, a fraction, a larger one).
  if (limit !== undefined && limit !== null && !(typeof limit === 'number' && Number.isSafeInteger(limit) && limit <= GOAL_ROUND_LIMIT)) return GOAL_LIMIT_REFUSAL
  if (tool === 'create_goal' && unattended) return GOAL_FULL_ACCESS_REFUSAL
  return undefined
}

/** The session runs with no sandbox (Full access), or nobody is asked in it (approval policy "never"). */
function unattended(ctx, agent) {
  const session = agent?.session
  if (session === undefined) return true
  try {
    if (ctx.get('approval')?.effectivePolicy(session) === 'never') return true
    if (ctx.get('sandboxPolicy')?.resolve({ session }).mode === 'danger-full-access') return true
  } catch {
    // Not known: counted as unattended, the cautious case.
    return true
  }
  return false
}

/** The control socket's request that asks the session-folder rule about a folder: Fieldbook's (a test keeps them equal). */
export const SESSION_FOLDER_REQUEST = 'session-folder'

/** How long the guard waits for the supervisor's verdict on a folder. */
const FOLDER_CHECK_MS = 10_000

/** The longest answer read from the supervisor. */
const MAX_ANSWER_BYTES = 64 * 1024

/**
 * What the model is told when its session's folder is one Fieldbook does not let the agent work in. `{why}` is the
 * rule's own message. Model-facing text.
 */
export const FOLDER_REFUSAL =
  "No tool runs in this session: {why} Do not try again, with this tool or another, here or through another path. Tell the person this, and that Fieldbook works in a session opened in the project's own folder."

/**
 * What the model is told when it asks to change the working directory to a folder the rule refuses, or one that could
 * not be checked. `{why}` is the rule's message, or what went wrong. Model-facing text.
 */
export const CD_REFUSAL =
  "The working directory was not changed: {why} Work in this session's own folder, and do not try to reach that folder another way."

/** What the model is told when the folder could not be checked. `{why}` says what went wrong. Model-facing text. */
export const FOLDER_UNCHECKED =
  "No tool runs in this session for now: Fieldbook could not check this session's folder ({why}), and a tool runs only where it could. Tell the person this; it may work again once Fieldbook's agent runs."

/**
 * Send one request to the supervisor's control socket (shared/src/agent/control.ts: one JSON object per line each
 * way) and wait for its answer.
 * @param {string} socketPath - the control socket.
 * @param {Record<string, unknown>} request - the request, with its `type`.
 * @param {number} [timeoutMs]
 * @param {AbortSignal} [signal] - the tool call's: once it is cancelled, the guard stops waiting at once.
 * @returns {Promise<Record<string, unknown>>} the answer, `ok` true or false.
 * @throws an Error saying why there is none: nothing listens, no answer in time, not an answer, or the call was
 *   cancelled (the signal's reason).
 */
export function askSupervisor(socketPath, request, timeoutMs = FOLDER_CHECK_MS, signal = undefined) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason ?? new Error('the call was cancelled'))
      return
    }
    const socket = new net.Socket()
    socket.setEncoding('utf8')
    let buffer = ''
    let settled = false
    const finish = (error, answer) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      if (error === undefined) resolve(answer)
      else reject(error)
    }
    const onAbort = () => finish(signal?.reason ?? new Error('the call was cancelled'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error(`the agent did not answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...request, id: 1 })}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk
      const lineBreak = buffer.indexOf('\n')
      if (lineBreak === -1) {
        if (buffer.length > MAX_ANSWER_BYTES) finish(new Error('the agent answered something that is not an answer'))
        return
      }
      let answer
      try {
        answer = JSON.parse(buffer.slice(0, lineBreak))
      } catch {
        answer = undefined
      }
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) finish(new Error('the agent answered something that is not an answer'))
      else finish(undefined, answer)
    })
    socket.on('error', (error) => finish(new Error(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'the agent is not running' : `the agent could not be asked: ${error.code ?? error.message}`)))
    socket.on('close', () => finish(new Error('the agent closed the connection without an answer')))
    controlPath(socketPath).then(
      (path) => {
        if (!settled) socket.connect(path)
      },
      (error) => finish(error),
    )
  })
}

/**
 * Where to connect for the supervisor's control socket: the socket itself; on Windows, the named pipe that the file of
 * that path names (control.ts: `\\.\pipe\fieldbook-` and 32 hex digits, a new one for each supervisor).
 * @param {string} socketPath
 * @returns {Promise<string>}
 */
export async function controlPath(socketPath) {
  if (process.platform !== 'win32') return socketPath
  let text
  try {
    text = await readFile(socketPath, 'utf8')
  } catch {
    throw new Error('the agent is not running')
  }
  const name = text.split(/\r?\n/)[0]?.trim() ?? ''
  if (!/^\\\\\.\\pipe\\fieldbook-[0-9a-f]{32}$/.test(name)) throw new Error('the agent is not running')
  return name
}

/** The rule's message, on one line, at most 2000 characters: it goes into what the model is told. */
function ruleMessage(value) {
  const text = String(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  return text.length <= 2000 ? text : `${text.slice(0, 1997)}...`
}

/**
 * The supervisor's verdict on a folder, when it is not "tools may run there": refused by the rule (its message), or
 * not checked (what went wrong).
 * @param {string | undefined} folder - an absolute path; none when it is not known.
 * @param {(folder: string) => Promise<Record<string, unknown>>} ask - asks the supervisor (askSupervisor).
 * @returns {Promise<{ refused: boolean, why: string } | undefined>} `undefined` when tools may run there.
 */
async function folderVerdict(folder, ask) {
  if (folder === undefined) return { refused: false, why: 'which folder it is in is not known' }
  let answer
  try {
    answer = await ask(folder)
  } catch (error) {
    return { refused: false, why: ruleMessage(error instanceof Error ? error.message : String(error)) }
  }
  if (answer?.ok === true && answer.allowed === true) return undefined
  if (answer?.ok === true && answer.allowed === false && typeof answer.message === 'string') return { refused: true, why: ruleMessage(answer.message) }
  return { refused: false, why: answer?.ok === false && typeof answer.error?.message === 'string' ? `the agent said: ${ruleMessage(answer.error.message)}` : 'the agent gave no verdict' }
}

/**
 * Why no tool runs in a session's folder, from the supervisor's verdict: the rule refuses it, or it could not be
 * checked.
 * @param {string | undefined} folder - the session's folder, as an absolute path; none when it is not known.
 * @param {(folder: string) => Promise<Record<string, unknown>>} ask - asks the supervisor (askSupervisor).
 * @returns {Promise<string | undefined>} what the model is told, or `undefined` when tools may run there.
 */
export async function folderRefusal(folder, ask) {
  const verdict = await folderVerdict(folder, ask)
  if (verdict === undefined) return undefined
  return (verdict.refused ? FOLDER_REFUSAL : FOLDER_UNCHECKED).replace('{why}', verdict.why)
}

/**
 * Why the working directory may not move to a folder: the rule refuses it, or it could not be checked.
 * @param {string | undefined} folder - the target, as an absolute path; none when it is not known.
 * @param {(folder: string) => Promise<Record<string, unknown>>} ask - asks the supervisor (askSupervisor).
 * @returns {Promise<string | undefined>} what the model is told, or `undefined` when it may.
 */
export async function cdRefusal(folder, ask) {
  const verdict = await folderVerdict(folder, ask)
  if (verdict === undefined) return undefined
  return CD_REFUSAL.replace('{why}', verdict.refused ? verdict.why : `Fieldbook could not check that folder (${verdict.why}).`)
}

/** Names at the top of a session's folder whose files other programs run what is in. */
export const PROTECTED_AT_TOP = ['.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky']

/**
 * What the model is told when a change to a protected file is not allowed: the person said no, or could not be
 * asked. `{path}` is the file. Model-facing text, tested with the model as it is: change it only with a new test.
 */
export const REFUSAL =
  'Changing {path} was not allowed: other programs run what is in it, so the person decides each change to it. Leave it as it is, and do not change it another way. If the change is needed, tell the person exactly what to change and ask them to make it.'

/**
 * Whether a tool reaches an MCP server: an MCP tool (`mcp__<server>__<tool>`), or one of dsh's MCP resource tools.
 * @param {string} tool - the tool's name, as the model calls it.
 * @returns {boolean}
 */
export function isMcpTool(tool) {
  return typeof tool === 'string' && (tool.startsWith('mcp__') || tool === 'list_mcp_resources' || tool === 'list_mcp_resource_templates' || tool === 'read_mcp_resource')
}

/**
 * Whether a session's preset can have MCP tools: Fieldbook's presets with web search, `fieldbook-x`, `fieldbook-gx` and the rest.
 * A session whose preset is not known is taken to have them, and asked about.
 */
function hasMcpTools(agent) {
  const preset = agent?.session?.header?.agentPreset
  return typeof preset !== 'string' || !preset.startsWith('fieldbook') || preset.endsWith('x')
}

/** Text from the model, on one line and at most 300 characters, for a question's reason. */
function oneLine(value) {
  // Control characters and line separators, by their categories: none of them stays in a one-line reason.
  const text = String(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  return text.length <= 300 ? text : `${text.slice(0, 297)}...`
}

/**
 * What an MCP call asks to do, in a few words: the reason of its question. Built from its arguments, which the model
 * wrote.
 * @param {string} tool - the tool's name.
 * @param {unknown} args - its parsed arguments.
 * @returns {string}
 */
export function mcpReason(tool, args) {
  const given = args !== null && typeof args === 'object' ? args : {}
  if (tool.endsWith('__web_search') && typeof given.query === 'string') return `search the web for "${oneLine(given.query)}": the words leave this computer`
  if (tool.endsWith('__open_page') && typeof given.url === 'string') return `open the page ${oneLine(given.url)}: the address leaves this computer`
  return `use ${oneLine(tool)} on an MCP server: what it sends leaves this computer`
}

/**
 * Whether a path is protected: it has a `.git` component, or at the top of `folder` it is one of PROTECTED_AT_TOP
 * (or in one) or a *.code-workspace file. Names are compared without regard to case.
 * @param {string} path - an absolute path.
 * @param {string | undefined} folder - the session's folder, as an absolute path; none for a call outside a session.
 * @returns {boolean}
 */
export function isProtectedPath(path, folder) {
  if (path.split(sep).some((part) => part.toLowerCase() === '.git')) return true
  if (folder === undefined) return false
  const inside = relative(folder, path)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false
  const [top = '', ...rest] = inside.split(sep)
  const lower = top.toLowerCase()
  return PROTECTED_AT_TOP.includes(lower) || (rest.length === 0 && lower.endsWith('.code-workspace'))
}

/**
 * Whether a change is to a protected path, looked at both as the tool gave it and as the kernel finds it.
 * @param {{ given: string, real: string, folder: string | undefined }} change - the target's path as given, its real
 *   path, and the session's folder as written.
 * @returns {boolean}
 */
export function isProtectedChange({ given, real, folder }) {
  return isProtectedPath(given, folder) || isProtectedPath(real, folder === undefined ? undefined : realOr(folder))
}

/** A path with its links followed, or the path itself when that cannot be done. */
function realOr(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The session's folder of the tool call making a change, when it has one. */
function sessionFolder(actor) {
  const folder = actor?.agent?.session?.header?.cwd
  return typeof folder === 'string' && isAbsolute(folder) ? folder : undefined
}

/** A path for the person and the model: relative to the session's folder when it is in it. */
function shownPath(path, folder) {
  if (folder === undefined) return path
  const inside = relative(folder, path)
  return inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? path : inside
}

/**
 * Ask the person, through dsh's approval, whether the tool call may make this change.
 * @returns {Promise<void>} when it may.
 * @throws an Error carrying REFUSAL when it may not, or cannot be asked; the call's own cancellation when cancelled.
 */
async function ask(ctx, actor, path, verb) {
  const refusal = () => new Error(REFUSAL.replace('{path}', path))
  const approval = ctx.get('approval')
  const agent = actor?.agent
  if (approval === undefined || agent === undefined || typeof actor.callId !== 'string' || typeof actor.name !== 'string') throw refusal()
  let outcome
  try {
    outcome = await approval.request({
      agent,
      toolName: actor.name,
      callId: actor.callId,
      reason: `${verb} ${path}: other programs run what is in it`,
      displayReason: { en: `The agent wants to ${verb} ${path}; other programs run what is in it.` },
      ...(actor.signal === undefined ? {} : { signal: actor.signal }),
    })
  } catch {
    // dsh could not ask (outside a turn, or its record of the question failed): not allowed.
    outcome = 'unavailable'
  }
  if (outcome === 'allowed-once') return
  if (outcome === 'cancelled') actor.signal?.throwIfAborted()
  throw refusal()
}

/**
 * Trust the server's certificate authority, where the row's configuration names one; then provide
 * SERVER_TRUST_SERVICE; then listen first on dsh's three decisions before a change, and ask before each change to a
 * protected path.
 * @param {object} ctx - the plugin's context (cordis).
 * @param {{ serverCa?: { file: string, sha256: string }, askFolder?: (folder: string, signal?: AbortSignal) => Promise<Record<string, unknown>> } | undefined} config -
 *   the row's configuration; `askFolder` stands in for the supervisor in tests (a patch, which is YAML, cannot give a
 *   function).
 * @throws an Error, before anything else, when the authority named cannot be trusted (readServerCa, trustCa).
 */
export function apply(ctx, config) {
  // The supervisor that started this dsh listens in the runtime folder, the folder it started dsh in.
  // On Windows a file there names its named pipe instead (controlPath).
  const socketPath = join(process.cwd(), process.platform === 'win32' ? 'agent.pipe' : 'agent.sock')
  const askFolder =
    typeof config?.askFolder === 'function' ? config.askFolder : (folder, signal) => askSupervisor(socketPath, { type: SESSION_FOLDER_REQUEST, folder }, FOLDER_CHECK_MS, signal)
  /** The session's working directory now (dsh's working-directory service: the folder `working_directory` moved it to). */
  const workingDirectory = (agent) => {
    try {
      const folder = ctx.get('workingDirectory')?.get(agent.session)
      return typeof folder === 'string' && isAbsolute(folder) ? folder : undefined
    } catch {
      return undefined
    }
  }
  const serverCa = config?.serverCa
  if (serverCa !== undefined) trustCa(readServerCa(serverCa))
  ctx.provide(SERVER_TRUST_SERVICE, Object.freeze({ serverCa: serverCa === undefined ? null : serverCa.sha256 }))
  const guard = (verb) => async (target, actor, next) => {
    const folder = sessionFolder(actor)
    const given = target.displayPath
    const real = ctx.fs.processPath(target)
    if (isProtectedChange({ given, real, folder })) {
      // As the tool gave it, and where it leads when a link sends it elsewhere.
      const shown = shownPath(given, folder)
      const leadsTo = folder === undefined ? real : shownPath(real, realOr(folder))
      await ask(ctx, actor, real === given || leadsTo === shown ? shown : `${shown} (${leadsTo})`, verb)
    }
    return next()
  }
  ctx.on('fs/write-intent', guard('change'), { prepend: true })
  ctx.on('fs/edit-intent', guard('change'), { prepend: true })
  ctx.on('fs/delete-intent', guard('delete'), { prepend: true })
  // No change of the working directory, by the working_directory tool or anything else, to a folder the session-folder
  // rule refuses: the target as dsh will take it (resolved from the current one, links followed), asked about first.
  ctx.on(
    'working-directory/access',
    async (request, next) => {
      const session = request?.agent?.session
      if (typeof request?.path !== 'string' || session === undefined) return next()
      let target
      try {
        const base = ctx.get('workingDirectory')?.get(session) ?? sessionFolder({ agent: request.agent })
        target = ctx.fs.processPath(await ctx.fs.resolve(request.path, { cwd: base, signal: request.signal }))
      } catch {
        // Not a path dsh can take either: dsh says so itself.
        return next()
      }
      const refused = await cdRefusal(typeof target === 'string' && isAbsolute(target) ? target : undefined, (path) => askFolder(path, request.signal))
      request.signal?.throwIfAborted()
      if (refused !== undefined) throw new Error(refused)
      return next()
    },
    { prepend: true },
  )
  // Every call is held to the session-folder rule; and every call that reaches an MCP server asks first, whatever the mode.
  ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      // No tool runs in a session whose folder the session-folder rule refuses, however the session was made: its
      // folder as made, and the working directory it is in now, each.
      const signal = exec?.signal
      const made = sessionFolder(exec)
      const now = exec?.agent === undefined ? undefined : workingDirectory(exec.agent)
      for (const folder of now === undefined || now === made ? [made] : [made, now]) {
        const refused = await folderRefusal(folder, (path) => askFolder(path, signal))
        signal?.throwIfAborted()
        if (refused !== undefined) return { kind: 'deny', reason: refused }
      }
      const goal = goalRefusal(exec?.name, exec?.arguments, exec?.name === 'create_goal' && unattended(ctx, exec.agent))
      if (goal !== undefined) return { kind: 'deny', reason: goal }
      // A session of a preset without MCP tools (a chat, say) has none to call: dsh answers "unknown tool".
      if (!isMcpTool(exec?.name) || !hasMcpTools(exec.agent)) return next()
      const reason = mcpReason(exec.name, exec.arguments)
      return { kind: 'ask', reason, displayReason: { en: `The agent wants to ${reason}.` } }
    },
    { prepend: true },
  )
}
