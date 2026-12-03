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
// What stays open: dsh writes after this decision, and its sandboxing backend looks the path up again just before
// the write. A link that a command running at the same time swaps in between would send the write elsewhere. dsh
// documents that race for its own check of the sandbox ("an ancestor symlink swapped between the containment
// re-check and the syscall", dsh-fs-sandbox) and accepts it; the same holds here, for the same time between check
// and write.
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

/** The plugin's name, which dsh's loader knows it by. */
export const name = 'fieldbook-guard'

/** The services it needs: dsh's file service, for the path a target is at. The approval service it takes as found. */
export const inject = ['fs']

/** Names at the top of a session's folder whose files other programs run what is in. */
export const PROTECTED_AT_TOP = ['.vscode', '.envrc', '.devcontainer', '.devcontainer.json', '.husky']

/**
 * What the model is told when a change to a protected file is not allowed: the person said no, or could not be
 * asked. `{path}` is the file. Model-facing text, tested with the model as it is: change it only with a new test.
 */
export const REFUSAL =
  'Changing {path} was not allowed: other programs run what is in it, so the person decides each change to it. Leave it as it is, and do not change it another way. If the change is needed, tell the person exactly what to change and ask them to make it.'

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
 * Listen first on dsh's three decisions before a change, and ask before each change to a protected path.
 * @param {object} ctx - the plugin's context (cordis).
 */
export function apply(ctx) {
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
}
