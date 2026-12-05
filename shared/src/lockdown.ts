// The lockdown check: what makes the generated patch trustworthy.
//
// dsh composes its configuration from layers Fieldbook does not control (its own bundles, the profile folder in its
// home, a patch for the whole home) and Fieldbook's patch comes last. A patch that names a row dsh does not have is
// only a warning, and the other layers can add rows the patch cannot prevent. So the patch is verified, not trusted:
//
// - before dsh starts, `checkDump` reads dsh's own account of the configuration it would start with
//   (`dsh web --patch FILE --dump-config`, which starts nothing), `checkProfileBundles` reads the list of bundles in
//   dsh's profile folder, and `checkHomeFiles` looks for files in dsh's home that would change dsh without showing in
//   the dump;
// - after it starts, `checkRunning` reads what dsh reports: the dump cannot see a row that fails to load.
//
// What is required is rows.ts, the same data the patch is written from, so the two cannot drift apart. Each check
// returns findings, each with a stable code and a plain message that names the row and says why it matters; no
// finding means the check passed. The checks are pure, text and data in and findings out, but for checkHomeFiles,
// which reads the folders it checks.
import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FieldbookConfig } from './config.ts'
import { parseConfig } from './config.ts'
import { DumpError, dumpRow, parseDump, parseDumpMappings } from './dump.ts'
import type { DumpRow } from './dump.ts'
import type { FieldbookPaths } from './paths.ts'
import { NotPlainFileError, readPlainFile } from './plain-file.ts'
import { ALL_PRESET_IDS, MCP_CLIENT_PACKAGE, PRESET_PACKAGE, presetHasWeb, webToolsRow, webToolsUrl } from './presets.ts'
import { redactSecrets } from './redact.ts'
import { allRules, patchModel, PROVIDER_ID } from './rows.ts'
import type { InsertedPlugin, InsertedRow, PatchOptions, RowRule } from './rows.ts'
import { isMapping, JsExpression, sameValue } from './values.ts'
import type { DumpValue } from './values.ts'

/** What a finding is about. Stable: the panel and doctor may act on a code. */
export type LockdownCode =
  // checkDump: what dsh printed
  /** dsh's dump is not a list of rows that can be read. */
  | 'dump-unreadable'
  /** dsh reported a patch that names a row it does not have. */
  | 'patch-row-not-found'
  /** dsh printed something else on stderr; a clean composition prints nothing. */
  | 'dsh-warning'
  // checkDump: the rows Fieldbook states
  /** A row Fieldbook states is not in dsh's configuration. */
  | 'row-missing'
  /** Two rows have the same id; a patch reaches only one of them. */
  | 'row-twice'
  /** A row that must be off is on. */
  | 'row-enabled'
  /** A row that must be off is off only by a `!!js` condition, which is not proof. */
  | 'row-disabled-by-expression'
  /** A row Fieldbook configures is off, or may be. */
  | 'row-not-on'
  /** A row Fieldbook configures has another configuration. */
  | 'row-config-differs'
  /** dsh has a model provider besides Outcrop. */
  | 'provider-not-only-outcrop'
  /** The Outcrop provider points at another address than the configured server. */
  | 'provider-base-url'
  /** dsh's default model is not Outcrop's configured model. */
  | 'default-model'
  /** dsh's default agent preset is not Fieldbook's. */
  | 'default-preset'
  /** The sandbox policy is not the plain `workspace-write` Fieldbook states. */
  | 'sandbox-policy'
  /** The approval policy is not the plain `ask` Fieldbook states. */
  | 'approval-policy'
  /**
   * The permission presets are not the ones stated, with no default: a default, or a changed preset, would give a
   * new session another sandbox mode or approval policy.
   */
  | 'default-permission'
  /** Sandboxed commands run through something other than Fieldbook's script (or dsh's own choice, without one). */
  | 'sandbox-runner'
  // checkDump and checkRunning: the agent presets
  /** One of Fieldbook's presets is missing. */
  | 'preset-missing'
  /** Fieldbook's guard plugin is not in dsh's configuration. */
  | 'guard-missing'
  /** Fieldbook's guard plugin is not as Fieldbook wrote it: another module, switched off, or with keys of its own. */
  | 'guard-differs'
  /** One of Fieldbook's presets is not as Fieldbook wrote it. */
  | 'preset-differs'
  /** An agent preset that is not Fieldbook's is offered. */
  | 'preset-not-ours'
  /**
   * An agent preset that can run carries an MCP client other than the web row of Fieldbook's `x` presets (the one
   * server allowed: Outcrop's web tools at the configured server), or that row connects elsewhere or otherwise.
   */
  | 'mcp-server'
  // checkDump: every other row
  /** A row is neither one the pinned dsh ships nor one of Fieldbook's. */
  | 'unknown-row'
  /**
   * A row is marked as a group where the pinned dsh's is not: dsh runs a group whatever its `disabled` says, and
   * the rows inside it too.
   */
  | 'group-row'
  /**
   * A key of one of dsh's own rows (`config`, `disabled`, `inject`, ...) is not as the pinned dsh ships it, where
   * Fieldbook's patch does not set it: something else changed it. The finding names the key.
   */
  | 'row-changed'
  /** A row of a package that can reach the network is on. */
  | 'network-row'
  // checkProfileBundles
  /** The profile's package.json cannot be read. */
  | 'profile-unreadable'
  /** The profile names bundles other than dsh's own two. */
  | 'profile-bundles'
  /** The profile names packages of its own. */
  | 'profile-packages'
  // checkHomeFiles
  /** A `.env` file in dsh's home or in the folder it starts in. */
  | 'env-file'
  /** A `node_modules` folder in dsh's profiles. */
  | 'profile-node-modules'
  /** A file in dsh's profile folder that dsh does not write there itself. */
  | 'profile-file'
  /** Instructions for every session: an `AGENTS.md` in dsh's home, or in the agents' home Fieldbook gives dsh. */
  | 'home-instructions'
  /** Skills for every session: a `skills` folder in dsh's home, or in the agents' home Fieldbook gives dsh. */
  | 'home-skills'
  /** A patch layer in dsh's home itself, which dsh applies after its profile's. */
  | 'home-patch'
  /** A patch layer or a `node_modules` folder in the agents' home dsh is given. */
  | 'agents-home-file'
  /**
   * The profile's patch layer holds more than the subagent limits Fieldbook sets and dsh's record of the configured
   * default model, or cannot be read.
   */
  | 'profile-patch'
  /** A file of dsh's profile whose text dsh fixes (cordis.yml, pnpm-workspace.yaml) says something else, or is not a plain file. */
  | 'profile-changed'
  // checkModuleFolders
  /** A module dsh asks for and its install leaves out, where Node would find it. */
  | 'module-folder'
  /** A `node_modules` folder above dsh's install, without any such module (a warning). */
  | 'ancestor-node-modules'
  // checkRunning
  /** What the running dsh reported cannot be read. */
  | 'running-unreadable'
  /** A preset reports that it cannot compose a session. */
  | 'preset-broken'
  /** The model catalog does not list Outcrop. */
  | 'provider-missing'
  /** Rows failed to load. */
  | 'did-not-activate'

/** One thing the check found wrong. */
export interface Finding {
  readonly code: LockdownCode
  /** The row (or for checkRunning, the preset or provider) concerned, when there is one. */
  readonly row?: string
  /** The key of the row that differs from the pinned dsh's (`config`, `disabled`, ...), for a `row-changed`. */
  readonly key?: string
  /** What is wrong and why it matters, in a sentence or two. */
  readonly message: string
  /** Something to look at that does not stop a start. Every other finding does. */
  readonly warning?: boolean
}

export interface LockdownResult {
  /** No findings but warnings: the check passed. */
  readonly ok: boolean
  readonly findings: readonly Finding[]
}

/** A row the pinned dsh ships: `pin/rows-web.json`. */
export interface PinnedRow {
  readonly id: string
  readonly name: string
}

/**
 * Read `pin/rows-web.json`, the list of rows the pinned dsh ships in its `web` profile.
 * @throws when the text is not a list of `{id, name}` with each id once: the file is part of Fieldbook, not input.
 */
export function parsePinnedRows(text: string): PinnedRow[] {
  const value: unknown = JSON.parse(text)
  if (!Array.isArray(value)) throw new Error('The pinned row list must be a JSON list.')
  const seen = new Set<string>()
  return value.map((item: unknown, index) => {
    if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['name'] !== 'string') {
      throw new Error(`Item ${index + 1} of the pinned row list is not {id, name}.`)
    }
    if (seen.has(item['id'])) throw new Error(`The pinned row list names ${item['id']} twice.`)
    seen.add(item['id'])
    return { id: item['id'], name: item['name'] }
  })
}

/**
 * Read `pin/dump-default-web.yml`: the pinned dsh's own default composition, as `dsh web --dump-default-config`
 * printed it.
 * @throws when it cannot be read, or a row has no id or no name, or an id is there twice: the file is part of
 * Fieldbook, not input.
 */
export function parsePinnedDefaults(text: string): DumpRow[] {
  const rows = parseDump(text)
  pinnedRowsOf(rows)
  return rows
}

/**
 * The rows of a default composition, the rows inside groups included, as `pin/rows-web.json` lists them: id and
 * name, sorted by id.
 * @throws when a row has no id or no name, or an id is there twice.
 */
export function pinnedRowsOf(defaults: readonly DumpRow[]): PinnedRow[] {
  const rows = placeRows(defaults).map(({ row }): PinnedRow => {
    if (row.id === undefined || row.name === undefined) throw new Error("A row of the pinned dsh's default composition has no id or no name.")
    return { id: row.id, name: row.name }
  })
  rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  for (const [index, row] of rows.entries()) {
    if (index > 0 && rows[index - 1]?.id === row.id) throw new Error(`The pinned dsh's default composition has two rows called ${row.id}.`)
  }
  return rows
}

// --- Before dsh starts: its dump ---

/** What checkDump needs: dsh's output, and what Fieldbook's patch was made from. */
export interface DumpCheckInput extends PatchOptions {
  /** What `dsh web --patch FILE --dump-config` printed on stdout. */
  readonly dump: string
  /** What it printed on stderr. */
  readonly stderr: string
  /** The configuration the patch was generated from. */
  readonly config: FieldbookConfig
  /** The rows the pinned dsh ships (`parsePinnedRows` of `pin/rows-web.json`). */
  readonly pinnedRows: readonly PinnedRow[]
  /** The pinned dsh's own default composition (`parsePinnedDefaults` of `pin/dump-default-web.yml`). */
  readonly pinnedDefaults: readonly DumpRow[]
}

/**
 * Check dsh's account of the configuration it would start with: it must be the pinned dsh's own default
 * composition with Fieldbook's patch applied, and nothing else.
 *
 * It fails when: dsh printed anything on stderr (a patch row it did not find, or any other warning); a row
 * Fieldbook states is missing, there twice, or not exactly as stated (off means literally `disabled: true`, never a
 * condition; a row with a configuration must be on and have exactly that configuration); a provider other than
 * Outcrop exists, or Outcrop's address is not the configured server's; the default model or preset is not
 * Fieldbook's; the sandbox policy, the approval policy, the permission presets or the sandbox runner are not the
 * ones stated; Fieldbook's guard is not there exactly as inserted, by its path, and on; one of Fieldbook's presets is
 * missing or changed, or any other preset is on; any row is neither one
 * the pinned dsh ships (by id and name) nor one of Fieldbook's; any key of any other row, inside groups too, is not
 * exactly as the pinned dsh ships it (a `!!js` expression compared by its text), but for the subagent limits that
 * Fieldbook changes while dsh runs; a pinned row is missing; or a row of a package that can reach the network runs.
 * @throws ConfigError when the configuration is not valid, and an Error when the options are not usable or the two
 * pinned lists do not agree: all Fieldbook's own mistakes, not findings about dsh.
 */
export function checkDump(input: DumpCheckInput): LockdownResult {
  const model = patchModel(parseConfig(input.config), { appVersion: input.appVersion, sandboxRunner: input.sandboxRunner, guardPlugin: input.guardPlugin, serverCaFile: input.serverCaFile })
  const defaults = pinnedDefaultsById(input.pinnedDefaults, input.pinnedRows)
  const findings: Finding[] = stderrFindings(input.stderr)

  let rows: DumpRow[]
  try {
    rows = parseDump(input.dump)
  } catch (error) {
    if (!(error instanceof DumpError)) throw error
    findings.push({ code: 'dump-unreadable', message: `${redactSecrets(error.message)} Fieldbook cannot check a configuration it cannot read.` })
    return result(findings.map((finding) => withRemedy(finding, undefined)))
  }
  const placed = placeRows(rows)
  const byId = new Map<string, Placed[]>()
  for (const entry of placed) {
    if (entry.row.id === undefined) continue
    byId.set(entry.row.id, [...(byId.get(entry.row.id) ?? []), entry])
  }
  for (const [id, entries] of byId) {
    if (entries.length > 1) {
      findings.push({ code: 'row-twice', row: id, message: `The row "${id}" is there ${entries.length} times. A patch reaches only one of them, so Fieldbook cannot tell which one dsh would use.` })
    }
  }

  findings.push(...mcpFindings(placed, model.webServer))
  const rules = allRules(model)
  for (const rule of rules) findings.push(...ruleFindings(rule, byId.get(rule.id)))
  for (const plugin of model.plugins) findings.push(...pluginFindings(plugin, byId.get(plugin.id)))
  for (const inserted of model.inserted) findings.push(...insertedFindings(inserted, byId.get(inserted.id)))

  const stated = new Map<string, RowRule>(rules.map((rule) => [rule.id, rule]))
  const ours = new Set<string>([...model.plugins.map((plugin) => plugin.id), ...model.inserted.map((row) => row.id)])
  for (const { row, off, group } of placed) {
    if (row.id !== undefined && ours.has(row.id)) continue
    const pinned = row.id === undefined ? undefined : defaults.get(row.id)
    const known = pinned !== undefined && pinned.name === row.name
    if (!known) findings.push(unknownRow(row))
    const rule = row.id === undefined ? undefined : stated.get(row.id)
    // A row Fieldbook does not state that runs is looked at by its package, whatever the pinned dsh has for it.
    const running: Finding[] = []
    if (!off && rule === undefined) {
      const how = group ? 'runs whatever its disabled says, being marked as a group' : notOffText(row.disabled)
      if (row.name === PRESET_PACKAGE) {
        running.push({
          code: 'preset-not-ours',
          ...rowField(row),
          message: `${label(row)}, the agent preset ${presetName(row)}, ${how}. Only Fieldbook's presets may be offered: their tools are the ones the lockdown allows.`,
        })
      }
      const network = networkPackage(row.name ?? '')
      if (network !== undefined) {
        running.push({ code: 'network-row', ...rowField(row), message: `${label(row)} ${how}. It is ${network}, which can reach the network, so it must be disabled: true.` })
      }
    }
    findings.push(...running)
    if (known) findings.push(...changedFindings(row, pinned, rule, running.length > 0))
    else if (group) findings.push(groupFinding(row))
  }
  // The pinned dsh's own rows that the dump does not have (a row Fieldbook states is reported above).
  for (const [id, pinned] of defaults) {
    if (byId.has(id) || stated.has(id)) continue
    findings.push({
      code: 'row-missing',
      row: id,
      message: `The row "${id}" (${pinned.name ?? 'no package name'}), which the pinned dsh ships, is not in dsh's configuration: this is not the composition Fieldbook was pinned to, so Fieldbook cannot vouch for it.`,
    })
  }
  // Each says what to do, by where dsh says the row comes from.
  return result(findings.map((finding) => withRemedy(finding, finding.row === undefined ? undefined : byId.get(finding.row)?.[0]?.row.origin)))
}

/** Fieldbook's own patch, which it writes again from config.json before each start: never where a change stays. */
const FIELDBOOK_PATCH = 'dsh.patch.yml'

/**
 * A finding about dsh's dump, with what to do about it: take the entry out of the file dsh says the row comes from,
 * where that is a file other than Fieldbook's own patch; otherwise find where it comes from, or install the pinned
 * dsh again.
 */
function withRemedy(finding: Finding, origin: string | undefined): Finding {
  const files = (origin?.match(/\/[^\s,]+\.ya?ml/g) ?? []).filter((file) => !file.endsWith(`/${FIELDBOOK_PATCH}`))
  const remedy =
    files.length > 0
      ? `Remove that entry from ${files.join(' and ')}, then run \`fieldbook doctor\`.`
      : "Run `fieldbook doctor` to see where it comes from; if dsh's installed files were changed, `fieldbook setup` installs the pinned dsh again."
  return { ...finding, message: `${finding.message} ${remedy}` }
}

/**
 * What Fieldbook changes in dsh's configuration while dsh runs, through dsh's settings, which dsh then writes into its
 * profile folder: the subagent limits (they follow the server: see the plan's "Extra conversations"). Only these keys
 * of the row's configuration may differ from the pinned dsh's, and only as whole numbers.
 */
const LIVE_KEYS: Readonly<Record<string, readonly string[]>> = { subagent: ['maxDepth', 'maxActiveSubagents'] }

/** The pinned rows by id, the rows inside groups included, after checking that the two pinned lists agree. */
function pinnedDefaultsById(defaults: readonly DumpRow[], rows: readonly PinnedRow[]): Map<string, DumpRow> {
  const listed = pinnedRowsOf(defaults)
  const sorted = [...rows].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  if (!sameValue(listed, sorted.map(({ id, name }) => ({ id, name })))) {
    throw new Error('pin/rows-web.json and pin/dump-default-web.yml do not list the same rows: run scripts/pin-rows.mjs again.')
  }
  return new Map(placeRows(defaults).map(({ row }) => [row.id ?? '', row]))
}

/** A row's keys as dsh prints them (but its id), each with its value. A configuration of null is none, as for dsh. */
function rowFields(row: DumpRow): Map<string, DumpValue | undefined> {
  const fields = new Map<string, DumpValue | undefined>([
    ['name', row.name],
    ['disabled', row.disabled],
    ['group', row.group],
    ['config', row.config === null ? undefined : row.config],
  ])
  for (const key of Object.keys(row.extra).sort()) fields.set(key, row.extra[key])
  return fields
}

/** Whether a `group` value makes dsh treat the row as a group: any value that is true, or any expression. */
function isGroupValue(value: DumpValue | undefined): boolean {
  return value instanceof JsExpression || Boolean(value)
}

/**
 * Where a row of the pinned dsh's differs from the pinned row: each key, but the ones Fieldbook's rule for the row
 * governs (checked above), the rows inside a group (each compared as a row of its own), and `disabled` when the row
 * was already reported for running.
 */
function changedFindings(row: DumpRow, pinned: DumpRow, rule: RowRule | undefined, reportedRunning: boolean): Finding[] {
  const governed = rule === undefined ? [] : 'off' in rule ? ['disabled'] : ['disabled', 'config']
  const live = LIVE_KEYS[pinned.id ?? ''] ?? []
  const found = rowFields(row)
  const expected = rowFields(pinned)
  const findings: Finding[] = []
  for (const key of new Set([...expected.keys(), ...found.keys()])) {
    if (governed.includes(key) || (key === 'disabled' && reportedRunning) || (key === 'config' && isGroupValue(row.group))) continue
    let foundValue = found.get(key)
    let expectedValue = expected.get(key)
    if (key === 'config' && live.length > 0) {
      const wrong = isMapping(foundValue) ? live.find((name) => isMapping(foundValue) && foundValue[name] !== undefined && !isWholeNumber(foundValue[name])) : undefined
      if (wrong !== undefined && isMapping(foundValue)) {
        findings.push({
          code: 'row-changed',
          ...rowField(row),
          key,
          message: `${label(row)} has config.${wrong} ${shown(foundValue[wrong])}: while dsh runs Fieldbook sets it, and only ever to a whole number.${fromText(row)}`,
        })
        continue
      }
      foundValue = withoutKeys(foundValue, live)
      expectedValue = withoutKeys(expectedValue, live)
    }
    const difference = differenceAt(expectedValue, foundValue, key, PINNED_WORDS)
    if (difference === undefined) continue
    if (key === 'group' && isGroupValue(foundValue)) {
      findings.push(groupFinding(row))
      continue
    }
    findings.push({
      code: rule === undefined && row.id === SANDBOX_ROW ? 'sandbox-runner' : 'row-changed',
      ...rowField(row),
      key,
      message: `${label(row)} is not as the pinned dsh ships it: ${difference}.${fromText(row)} Something other than Fieldbook changed it, and Fieldbook cannot tell what that does.`,
    })
  }
  return findings
}

function groupFinding(row: DumpRow): Finding {
  return {
    code: 'group-row',
    ...rowField(row),
    message: `${label(row)} is marked as a group of rows (group: ${shown(row.group)}), which the pinned dsh's row is not. dsh runs such a row whatever its disabled says, and the rows inside it too.`,
  }
}

/** Where the dump says a row comes from, as a sentence, when it says. */
function fromText(row: DumpRow): string {
  return row.origin === undefined ? '' : ` It comes from ${row.origin}.`
}

function isWholeNumber(value: DumpValue | undefined): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** A configuration without some of its keys; one left with none is no configuration. */
function withoutKeys(value: DumpValue | undefined, keys: readonly string[]): DumpValue | undefined {
  if (!isMapping(value)) return value
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
  return Object.keys(rest).length === 0 ? undefined : rest
}

/** A row in a message: its id and package, or what it lacks. */
function label(row: DumpRow): string {
  const name = row.name === undefined ? undefined : clip(row.name)
  return row.id === undefined ? `A row with no id (${name ?? 'and no package name'})` : `The row "${clip(row.id)}" (${name ?? 'no package name'})`
}

/** The `row` of a finding, when the row has an id. */
function rowField(row: DumpRow): { readonly row?: string } {
  return row.id === undefined ? {} : { row: row.id }
}

/** dsh's `sandbox` row: the program that runs every sandboxed command. */
const SANDBOX_ROW = 'sandbox'

/**
 * Specific codes for the rows whose configuration the panel explains on its own. Every other configured row gets
 * `row-config-differs`, and `llm-pi-ai` is looked at more closely (providerFindings). What each row must be is in
 * rows.ts; this only names the finding.
 */
const CONFIG_CODES: Readonly<Record<string, LockdownCode>> = {
  'agent-default-model': 'default-model',
  'agent-preset-registry': 'default-preset',
  'sandbox-policy': 'sandbox-policy',
  approval: 'approval-policy',
  permission: 'default-permission',
  [SANDBOX_ROW]: 'sandbox-runner',
}

/**
 * Packages that can reach something other than the model server, by name: those of the pinned dsh, found by reading
 * its sources, and those of its optional bundles. A row Fieldbook states is checked against what it states; any
 * other row of these packages must be off for certain. A family is matched by its prefix, so that a sibling package
 * under a new name is caught too.
 */
const NETWORK_PACKAGES: readonly { readonly name: RegExp; readonly what: string }[] = [
  { name: /^@deepseek-ai\/dsh-(llm-deepseek|deepseek-account|deepseek-chat-import)/, what: "a client of DeepSeek's own services" },
  { name: /^@deepseek-ai\/dsh-[a-z0-9-]*-deepseek(\/|$)/, what: 'an add-on to DeepSeek services' },
  { name: /^@deepseek-ai\/dsh-web-deepseek-api/, what: "DeepSeek's search and fetch service" },
  { name: /^@deepseek-ai\/dsh-[a-z0-9-]*(telemetry|analytics)/, what: 'a telemetry or analytics exporter' },
  { name: /^@deepseek-ai\/dsh-(experimental-|client-ui-)?plugin-market/, what: "dsh's plugin market" },
  { name: /^@deepseek-ai\/dsh-plugin-manager/, what: "dsh's plugin manager" },
  { name: /^@deepseek-ai\/dsh-(tool-web|web-fetch-|web-search-)/, what: 'a web search or fetch tool' },
  { name: /^@deepseek-ai\/dsh-mcp-client/, what: 'an MCP client' },
  { name: /^@deepseek-ai\/dsh-experimental-(liveshare|forge|translator|cot-translation|voice-input|speech-to-text)/, what: 'an optional dsh feature that uses the network' },
]

/**
 * What a package is, when it is one that can reach the network.
 * @returns a few words for a message, or `undefined` for any other package.
 */
export function networkPackage(name: string): string | undefined {
  return NETWORK_PACKAGES.find((family) => family.name.test(name))?.what
}

/** A row in dsh's tree: at the top, or inside a group. */
interface Placed {
  readonly row: DumpRow
  /** Marked as a group (`group` set, an expression included). dsh runs such a row whatever its `disabled` says. */
  readonly group: boolean
  /** Switched off for certain: not a group, and `disabled: true` on the row or on a group it is in. */
  readonly off: boolean
}

/**
 * Every row, the rows inside groups included (dsh's patches reach those by id too), in order. As dsh's loader has
 * it: a row marked as a group always runs, and any other row is off when it, or a group it is in, says so.
 */
function placeRows(rows: readonly DumpRow[], inDisabledGroup = false): Placed[] {
  return rows.flatMap((row) => {
    const group = isGroupValue(row.group)
    const disabled = row.disabled === true
    const placed = { row, group, off: !group && (disabled || inDisabledGroup) }
    if (!group || !Array.isArray(row.config)) return [placed]
    // A child that is not a mapping becomes a row with no id and no name: unknown, so reported.
    const children = row.config.map((child) => dumpRow(isMapping(child) ? child : {}, row.origin))
    return [placed, ...placeRows(children, inDisabledGroup || disabled)]
  })
}

/** Whether dsh runs a row for certain: no `disabled`, or one that is false (dsh reads it as a truth value). */
function certainlyOn(row: DumpRow): boolean {
  return row.disabled === undefined || (!(row.disabled instanceof JsExpression) && !row.disabled)
}

/** A rule that sets a configuration, rather than switching its row off. */
type ConfigRule = Extract<RowRule, { readonly config: unknown }>

/** Why a rule is there, from rows.ts, as the last sentence of a message. */
function reason(rule: RowRule): string {
  return `${'off' in rule ? 'Fieldbook switches it off' : 'Fieldbook sets it'} for this reason: ${rule.why}.`
}

function ruleFindings(rule: RowRule, entries: readonly Placed[] | undefined): Finding[] {
  if (entries === undefined || entries.length === 0) {
    return [{ code: 'row-missing', row: rule.id, message: `The row "${rule.id}" is not in dsh's configuration, so what Fieldbook states for it cannot hold. ${reason(rule)}` }]
  }
  // A row that is there twice is reported once, above: which of the two dsh would use cannot be told.
  const [entry] = entries
  if (entry === undefined || entries.length > 1) return []
  const { row } = entry
  if ('off' in rule) {
    if (row.disabled === true) return []
    if (row.disabled instanceof JsExpression) {
      return [{
        code: 'row-disabled-by-expression',
        row: rule.id,
        message: `The row "${rule.id}" is switched off only by a condition dsh works out when it starts (disabled: !!js ${clip(row.disabled.source)}), which is not proof that it is off. It must be disabled: true. ${reason(rule)}`,
      }]
    }
    if (row.name === PRESET_PACKAGE) {
      return [{ code: 'preset-not-ours', row: rule.id, message: `dsh's own agent preset ${presetName(row)} (row "${rule.id}") is switched on${disabledText(row.disabled)}. Only Fieldbook's presets may be offered. ${reason(rule)}` }]
    }
    return [{ code: 'row-enabled', row: rule.id, message: `The row "${rule.id}" is switched on${disabledText(row.disabled)}. It must be disabled: true. ${reason(rule)}` }]
  }
  const findings: Finding[] = []
  if (!certainlyOn(row)) {
    findings.push({ code: 'row-not-on', row: rule.id, message: `The row "${rule.id}" ${notOnText(row.disabled)}, and it must be on with Fieldbook's configuration. ${reason(rule)}` })
  }
  if (rule.id === 'llm-pi-ai') return [...findings, ...providerFindings(rule, row.config)]
  const difference = differenceAt(rule.config, row.config)
  if (difference !== undefined) {
    findings.push({ code: CONFIG_CODES[rule.id] ?? 'row-config-differs', row: rule.id, message: `The row "${rule.id}" is not configured as Fieldbook states it: ${difference}. ${reason(rule)}` })
  }
  return findings
}

/**
 * The provider row, looked at closely: another provider, and another address for Outcrop, are findings of their
 * own; any other difference is reported once besides.
 */
function providerFindings(rule: ConfigRule, found: DumpValue | undefined): Finding[] {
  const stated = rule.config
  const statedOutcrop = isStatedMapping(stated) && isStatedMapping(stated['providers']) ? stated['providers'][PROVIDER_ID] : undefined
  const statedURL = isStatedMapping(statedOutcrop) ? statedOutcrop['baseURL'] : undefined
  const findings: Finding[] = []
  let comparable: unknown = found
  if (isMapping(found) && isMapping(found['providers'])) {
    const providers = found['providers']
    const others = Object.keys(providers).filter((name) => name !== PROVIDER_ID)
    if (others.length > 0) {
      findings.push({
        code: 'provider-not-only-outcrop',
        row: rule.id,
        message: `The row "${rule.id}" has model providers besides Outcrop: ${others.map((name) => shown(name)).join(', ')}. A session could be given one of them, and its code and prompts would go there.`,
      })
    }
    const outcrop = providers[PROVIDER_ID]
    let comparableOutcrop: unknown = outcrop
    if (isMapping(outcrop) && !sameValue(outcrop['baseURL'], statedURL)) {
      findings.push({
        code: 'provider-base-url',
        row: rule.id,
        message: `The row "${rule.id}" sends Outcrop's requests to ${shown(outcrop['baseURL'])}, not to the configured server's ${shown(statedURL)}. Your code and prompts would go there.`,
      })
      comparableOutcrop = { ...outcrop, baseURL: statedURL }
    }
    comparable = { ...found, providers: comparableOutcrop === undefined ? {} : { [PROVIDER_ID]: comparableOutcrop } }
  }
  const difference = differenceAt(stated, comparable)
  if (difference !== undefined) {
    findings.push({ code: 'row-config-differs', row: rule.id, message: `The row "${rule.id}" is not configured as Fieldbook states it: ${difference}. ${reason(rule)}` })
  }
  return findings
}

/** A mapping in what Fieldbook states (rows.ts), as opposed to one found in the dump. */
function isStatedMapping(value: unknown): value is { readonly [key: string]: unknown } {
  return isRecord(value) && !(value instanceof JsExpression)
}

/**
 * Fieldbook's own plugin: the row that names its module, at exactly that path (dsh shows it as a file: URL), on, and
 * with nothing Fieldbook did not write: exactly its configuration (the server's certificate authority, for the guard)
 * or none, no group, no other key.
 */
function pluginFindings(plugin: InsertedPlugin, entries: readonly Placed[] | undefined): Finding[] {
  const expected = pathToFileURL(plugin.path).href
  if (entries === undefined || entries.length === 0) {
    return [
      {
        code: 'guard-missing',
        row: plugin.id,
        message: `Fieldbook's guard (row "${plugin.id}", ${clip(plugin.path)}) is not in dsh's configuration, so dsh's file tools would change the files other programs run without asking.`,
      },
    ]
  }
  const [entry] = entries
  if (entry === undefined || entries.length > 1) return []
  const { row } = entry
  const problems = [
    ...(row.name === expected ? [] : [`it loads ${shown(row.name)}, not ${shown(expected)}`]),
    ...(certainlyOn(row) ? [] : [`it ${notOnText(row.disabled)}`]),
    ...(row.disabled === undefined || !certainlyOn(row) ? [] : [`it has disabled: ${shown(row.disabled)}, which Fieldbook did not write`]),
    ...(row.group === undefined ? [] : [`it has group: ${shown(row.group)}, which Fieldbook did not write`]),
    ...configProblems(plugin.config, row.config),
    ...Object.entries(row.extra).map(([key, value]) => `it has ${clip(key)}: ${shown(value)}, which Fieldbook did not write`),
  ]
  if (problems.length === 0) return []
  return [{ code: 'guard-differs', row: plugin.id, message: `Fieldbook's guard (row "${plugin.id}") is not as Fieldbook wrote it: ${problems.join('; ')}.` }]
}

/** How a plugin's configuration in the dump differs from the one Fieldbook wrote: nothing when it is exactly that. */
function configProblems(written: InsertedPlugin['config'], found: DumpValue | undefined): string[] {
  if (written === undefined) return found === undefined ? [] : [`it has config: ${shown(found)}, which Fieldbook did not write`]
  if (found === undefined) return [`it has no config, where Fieldbook wrote ${shown(written)}`]
  const difference = differenceAt(written, found)
  return difference === undefined ? [] : [`its config differs: ${difference}`]
}

/**
 * The MCP servers sessions can reach, looked at on their own: every agent preset that is not switched off for certain,
 * Fieldbook's or not, with the rows inside its groups. The one MCP client allowed is the web row of Fieldbook's `x`
 * presets, exactly as presets.ts writes it: Outcrop's web tools at the configured server's `/tools/mcp`, with this
 * computer's token by its name. dsh's own MCP manager is held to no servers by its row (rows.ts), and an MCP client
 * outside any preset that runs is a `network-row`. A preset that differs in any other way is a `preset-differs` too;
 * this says, in so many words, which server it would reach.
 */
function mcpFindings(placed: readonly Placed[], serverUrl: string | undefined): Finding[] {
  const allowed = serverUrl === undefined ? undefined : webToolsRow(serverUrl)
  const findings: Finding[] = []
  for (const { row, off } of placed) {
    if (off || row.name !== PRESET_PACKAGE || !isMapping(row.config)) continue
    const presetId = typeof row.config['id'] === 'string' ? row.config['id'] : undefined
    const ours = presetId !== undefined && row.id === `preset-${presetId}` && (ALL_PRESET_IDS as readonly string[]).includes(presetId)
    for (const client of mcpClientsIn(row.config['plugins'])) {
      const where = `The agent preset ${presetName(row)} (row "${clip(row.id ?? '')}")`
      const url = isMapping(client['config']) ? client['config']['url'] : undefined
      if (!ours || !presetHasWeb(presetId) || allowed === undefined) {
        findings.push({
          code: 'mcp-server',
          ...rowField(row),
          message: `${where} has an MCP client (${shown(client['id'])}, to ${shown(url ?? client['config'])}). The only MCP server Fieldbook allows is Outcrop's web tools, in its own presets with web search, and only while config.json's options.webSearch is on (it is ${allowed === undefined ? 'off' : 'on'}); any other would get the session's tools' calls, and what it answers goes to the model.`,
        })
      } else if (!sameValue(client, allowed)) {
        findings.push({
          code: 'mcp-server',
          ...rowField(row),
          message: `${where} has its web row not as Fieldbook writes it: ${differenceAt(allowed, client, '', STATED_WORDS) ?? `${shown(client)}, not ${shown(allowed)}`}. Fieldbook allows Outcrop's web tools only at the configured server's ${shown(webToolsUrl(serverUrl ?? ''))}, with this computer's token by its name.`,
        })
      }
    }
  }
  return findings
}

/** The rows of dsh's MCP client in a preset's list of plugins, the rows inside its groups included. */
function mcpClientsIn(plugins: DumpValue | undefined): { readonly [key: string]: DumpValue }[] {
  if (!Array.isArray(plugins)) return []
  return plugins.flatMap((plugin): { readonly [key: string]: DumpValue }[] => {
    if (!isMapping(plugin)) return []
    return [...(plugin['name'] === MCP_CLIENT_PACKAGE ? [plugin] : []), ...(Array.isArray(plugin['config']) ? mcpClientsIn(plugin['config']) : [])]
  })
}

function insertedFindings(inserted: InsertedRow, entries: readonly Placed[] | undefined): Finding[] {
  const preset = isMapping(inserted.config) && typeof inserted.config['id'] === 'string' ? `"${inserted.config['id']}"` : `"${inserted.id}"`
  if (entries === undefined || entries.length === 0) {
    return [{ code: 'preset-missing', row: inserted.id, message: `Fieldbook's agent preset ${preset} (row "${inserted.id}") is not in dsh's configuration.` }]
  }
  const [entry] = entries
  if (entry === undefined || entries.length > 1) return []
  const { row } = entry
  // Fieldbook writes the id, the name and the configuration of its presets and nothing else: any other key (disabled,
  // group, inject, intercept, isolate) changes how dsh runs the row, or what it gives the row.
  const problems = [
    ...(row.name === inserted.name ? [] : [`it loads ${shown(row.name)}, not ${shown(inserted.name)}`]),
    ...(certainlyOn(row) ? [] : [`it ${notOnText(row.disabled)}`]),
    ...(row.disabled === undefined || !certainlyOn(row) ? [] : [`it has disabled: ${shown(row.disabled)}, which Fieldbook did not write`]),
    ...(row.group === undefined ? [] : [`it has group: ${shown(row.group)}, which Fieldbook did not write`]),
    ...Object.entries(row.extra).map(([key, value]) => `it has ${clip(key)}: ${shown(value)}, which Fieldbook did not write`),
  ]
  const difference = differenceAt(inserted.config, row.config)
  if (difference !== undefined) problems.push(difference)
  if (problems.length === 0) return []
  return [{ code: 'preset-differs', row: inserted.id, message: `Fieldbook's agent preset ${preset} (row "${inserted.id}") is not as Fieldbook wrote it: ${problems.join('; ')}.` }]
}

function unknownRow(row: DumpRow): Finding {
  return {
    code: 'unknown-row',
    ...rowField(row),
    message: `${label(row)}${row.origin === undefined ? '' : `, from ${row.origin},`} is neither one of the rows the pinned dsh ships nor one of Fieldbook's. Something other than Fieldbook added it, and Fieldbook cannot tell what it does.`,
  }
}

/** dsh's warnings while it composes the configuration. A clean composition prints nothing at all. */
function stderrFindings(stderr: string): Finding[] {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line): Finding => {
      const notFound = /\bpatch(?: insert)?: entry ("(?:[^"\\]|\\.)*") not found/.exec(line)
      if (notFound === null) {
        return { code: 'dsh-warning', message: `dsh printed this while composing its configuration, which it does only when something is not as expected: ${clip(line)}` }
      }
      let id: unknown
      try {
        id = JSON.parse(notFound[1] ?? '')
      } catch {
        id = undefined
      }
      return {
        code: 'patch-row-not-found',
        ...(typeof id === 'string' ? { row: id } : {}),
        message: `dsh has no row ${notFound[1] ?? ''} for a patch to change, so that patch did nothing: ${clip(line)}`,
      }
    })
}

// --- Before dsh starts: its profile folder ---

/** The bundles of dsh's `web` profile as dsh itself writes them: its base and its web app, in this order. */
export const PROFILE_BUNDLES: readonly string[] = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

/**
 * Check `dsh-home/profiles/web/package.json`. dsh composes its configuration from the bundles it names, so it must
 * name dsh's own two and nothing else: no other bundle, and no package of its own.
 */
export function checkProfileBundles(packageJsonText: string): LockdownResult {
  const file = "dsh's profile list (dsh-home/profiles/web/package.json)"
  let manifest: unknown
  try {
    manifest = JSON.parse(packageJsonText.replace(/^\uFEFF/, ''))
  } catch {
    return result([{ code: 'profile-unreadable', message: `${file} is not JSON, so Fieldbook cannot tell which bundles dsh would load. ${REWRITTEN_BY_DSH}` }])
  }
  if (!isRecord(manifest)) return result([{ code: 'profile-unreadable', message: `${file} is not a JSON object, so Fieldbook cannot tell which bundles dsh would load. ${REWRITTEN_BY_DSH}` }])
  const findings: Finding[] = []
  const dsh = manifest['dsh']
  const profile = isRecord(dsh) ? dsh['profile'] : undefined
  const bundles = isRecord(profile) ? profile['bundles'] : undefined
  if (!sameValue(bundles, PROFILE_BUNDLES)) {
    findings.push({
      code: 'profile-bundles',
      message: `${file} names the bundles ${shown(bundles)}, not dsh's own ${shown(PROFILE_BUNDLES)}. Every other bundle adds rows of its own to dsh's configuration. ${REWRITTEN_BY_DSH}`,
    })
  }
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    const value = manifest[key]
    // dsh reads a missing or null list as an empty one.
    const empty = value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0) || (Array.isArray(value) && value.length === 0)
    if (!empty) findings.push({ code: 'profile-packages', message: `${file} names packages of its own under "${key}": ${shown(value)}. dsh can load them as plugins, and none of them is Fieldbook's or part of the pinned dsh. Remove them from that file, then run \`fieldbook doctor\`.` })
  }
  return result(findings)
}

/** What to do about dsh's profile list: dsh writes it anew, as it should be, when it is not there. */
const REWRITTEN_BY_DSH = 'Delete that file (dsh writes it again, with its own bundles and no packages, at its next start), then run `fieldbook doctor`.'

// --- Before dsh starts: its home ---

/**
 * What dsh writes into its profile folder itself, seen by running it: the bundle list, the root and the patch of the
 * composition, and pnpm's workspace file. Anything else there was put there by something else.
 */
const PROFILE_FILES = new Set(['cordis.patch.yml', 'cordis.yml', 'package.json', 'pnpm-workspace.yaml'])

/**
 * Two files of the profile whose text the pinned dsh fixes (seen in its code and by running it):
 * - `cordis.yml`, the root of the composition, an empty list: dsh writes it anew, with this text, at every start and
 *   every dump, before it reads it (prepareProfile). While it runs it reads it again only through hot reload, which
 *   Fieldbook's patch switches off; its loader can also write the tree it loaded back into it (cordis-plugin-include).
 * - `pnpm-workspace.yaml`, pnpm's settings for the plugins a profile could install: written once, when dsh makes the
 *   profile, and read by pnpm only when dsh installs a plugin, which Fieldbook switches off.
 * Fieldbook cannot tell when another text would be read, or what it would do, so it refuses any other.
 */
const PROFILE_TEXTS: Readonly<Record<string, string>> = {
  'cordis.yml':
    "# dsh profile root — an empty entry list. The tree is composed as patches:\n# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any\n# --patch overlays. Edit cordis.patch.yml, not this file.\n[]\n",
  'pnpm-workspace.yaml': 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
}

/** The agents' home dsh is given, and whether it is the person's own (agentsHomeFor, launch.ts). */
export interface AgentsHomeInUse {
  readonly path: string
  readonly persons: boolean
}

/** What to do about each of PROFILE_TEXTS when it says something else. */
const PROFILE_REMEDY: Readonly<Record<string, string>> = {
  'cordis.yml': 'Delete it (dsh writes it again at its next start), then run `fieldbook doctor`.',
  'pnpm-workspace.yaml': 'Delete it (dsh needs it only to install a plugin, which Fieldbook switches off), then run `fieldbook doctor`.',
}

/** A row the profile's patch layer may hold, and its only keys: the subagent limits Fieldbook sets live. */
const SUBAGENT_ROW = { id: 'subagent', name: '@deepseek-ai/dsh-subagent' }

/**
 * The other row the profile's patch layer may hold: dsh's record of the default model, which it writes there whenever
 * a session's model is chosen (session/selectModel saves the choice as the default for new sessions). Only naming
 * Outcrop's provider, with any model (the server's model changes with its preset, and config.json's with the next run
 * of setup, while the row keeps what dsh wrote), and nothing else: Fieldbook's patch sets that row too, and ranks
 * above the profile's, so such a row changes nothing dsh composes, whatever model it names (the dump check of the
 * composed configuration says so, and an integration test proves it). dsh never writes a reasoning effort there while
 * Fieldbook's patch sets the row: its settings write refuses a value the patch overrides.
 */
const DEFAULT_MODEL_ROW = { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' }

/** The default model config.json configures: the provider the profile's default-model row may name (with any model). */
export interface ConfiguredModel {
  readonly provider: string
  readonly model: string
}

/**
 * Check the files in dsh's home that would change dsh without showing in its dump, or only after it starts. What
 * the pinned dsh reads there, when it starts and while it runs, and what this does with each:
 * - `.env`, in dsh's home and in the folder dsh starts in: settings and keys for dsh. Refused.
 * - `cordis.patch.yml` in dsh's home: a patch layer dsh applies after its profile's. Refused.
 * - `AGENTS.md` and `skills/`, in dsh's home and in the agents' home dsh is given (DSH_AGENTS_HOME): instructions
 *   and skills for every session (dsh-agent-instructions, dsh-skill-filesystem). Refused in dsh's home always, and in
 *   the agents' home when it is Fieldbook's own empty folder (`paths.agentsHome`). With config.json's
 *   options.useAgentsHome, dsh is given the person's ~/.agents instead (agentsHomeFor, launch.ts), whose
 *   instructions and skills are theirs to choose: there they pass.
 * - `cordis.patch.yml` and `node_modules` in the agents' home, whichever it is: refused. The pinned dsh reads neither
 *   there (only AGENTS.md and skills/), but a patch layer or a package folder where dsh reads its own files has no
 *   place there.
 * - `profiles/web/package.json`: the bundles and packages of the profile; checkProfileBundles checks it.
 * - `profiles/web/cordis.yml` and `pnpm-workspace.yaml`: must be exactly as dsh writes them.
 * - `profiles/web/cordis.patch.yml`, where dsh's settings write: may hold the subagent limits and, given `model`, a
 *   default-model row naming exactly that provider, with any model (dsh writes it when a session's model is chosen),
 *   and nothing else.
 * - anything else in `profiles/web`, and a `node_modules` anywhere in the profiles: refused (dsh would load a
 *   package from there before its own).
 * - `.credentials.yaml` (Fieldbook's token), `sessions/`, `storages/`, `dsh-runtimes/`, `cache/`: dsh's state and
 *   Fieldbook's token, not checked here.
 * A home that does not exist yet has nothing to refuse. The supervisor runs this before each start, and again while
 * dsh runs: when its watch reports a change, every 30 s, and before and after a settings change Fieldbook makes. Each
 * time it sees the files only as they are then: dsh reads its layers again at every settings write, and what it
 * reads between two checks this cannot see. The watch acts on the names it reports in between (home-watch.ts).
 */
export async function checkHomeFiles(
  paths: FieldbookPaths,
  agentsHome: AgentsHomeInUse = { path: paths.agentsHome, persons: false },
  model?: ConfiguredModel,
): Promise<LockdownResult> {
  const findings: Finding[] = []
  for (const [folder, what] of [
    [paths.dshHome, "dsh's home"],
    [paths.runDir, 'the folder dsh is started in'],
  ] as const) {
    const file = join(folder, '.env')
    if (await present(file)) {
      findings.push({
        code: 'env-file',
        message: `Fieldbook found ${file}. dsh reads a .env file in ${what} and takes settings and keys from it, which could change what dsh does or where it connects. Delete it, or move it out of ${folder}, then run \`fieldbook doctor\`.`,
      })
    }
  }
  const profiles = join(paths.dshHome, 'profiles')
  for (const folder of await nodeModulesIn(profiles)) {
    findings.push({
      code: 'profile-node-modules',
      message: `Fieldbook found ${folder}. dsh loads a package from a node_modules folder in its profiles before its own installed copy, so a package there would run in place of dsh's own. Delete that folder, then run \`fieldbook doctor\`.`,
    })
  }
  const homes: (readonly [string, string])[] = [[paths.dshHome, "dsh's home"]]
  // The person's own ~/.agents holds the instructions and skills they chose for dsh.
  if (!agentsHome.persons) homes.push([agentsHome.path, "the agents' home Fieldbook gives dsh"])
  for (const [folder, what] of homes) {
    const instructions = join(folder, 'AGENTS.md')
    if (await present(instructions)) {
      findings.push({
        code: 'home-instructions',
        message: `Fieldbook found ${instructions}. dsh adds an AGENTS.md in ${what} to the instructions of every session, in every project, where nobody sees it. Delete it, or move it out of ${folder}, then run \`fieldbook doctor\`.`,
      })
    }
    const skills = join(folder, 'skills')
    if (await present(skills)) {
      findings.push({
        code: 'home-skills',
        message: `Fieldbook found ${skills}. dsh offers the agent every skill in a skills folder in ${what}, in every session, and a skill can tell it to do anything. Delete that folder, or move it out of ${folder}, then run \`fieldbook doctor\`.`,
      })
    }
  }
  for (const name of ['cordis.patch.yml', 'node_modules']) {
    const file = join(agentsHome.path, name)
    if (await present(file)) {
      findings.push({
        code: 'agents-home-file',
        message: `Fieldbook found ${file}. The pinned dsh reads only instructions and skills from ${agentsHome.persons ? 'your ~/.agents' : "the agents' home Fieldbook gives it"}, but Fieldbook keeps patch layers and package folders out of every folder dsh reads its files from, so that none can be loaded into dsh. Move it out of ${agentsHome.path}, then run \`fieldbook doctor\`.`,
      })
    }
  }
  const homePatch = join(paths.dshHome, 'cordis.patch.yml')
  if (await present(homePatch)) {
    findings.push({
      code: 'home-patch',
      message: `Fieldbook found ${homePatch}. dsh applies a cordis.patch.yml in its home after its profile's, so it could change any row of dsh's configuration. Delete it, then run \`fieldbook doctor\`.`,
    })
  }
  const web = dirname(paths.profilePackageJson)
  for (const [name, text] of Object.entries(PROFILE_TEXTS)) {
    const file = join(web, name)
    const found = await textOf(file)
    if (found === undefined || found === text) continue
    findings.push({
      code: 'profile-changed',
      message: typeof found === 'string' ? `${file} is not as dsh writes it: something else wrote it, and Fieldbook cannot tell what that does. ${PROFILE_REMEDY[name] ?? ''}` : notPlainMessage(found),
    })
  }
  const profilePatch = join(web, 'cordis.patch.yml')
  const patchText = await textOf(profilePatch)
  if (typeof patchText === 'string') findings.push(...profilePatchFindings(profilePatch, patchText, model))
  else if (patchText !== undefined) findings.push({ code: 'profile-patch', message: notPlainMessage(patchText) })
  for (const name of await entries(web)) {
    if (PROFILE_FILES.has(name) || name === 'node_modules') continue
    findings.push({
      code: 'profile-file',
      message: `Fieldbook found ${join(web, name)} in dsh's profile folder, where dsh does not write it itself. dsh composes its configuration from that folder, so Fieldbook cannot tell what this does. Delete it, or move it elsewhere, then run \`fieldbook doctor\`.`,
    })
  }
  return result(findings)
}

/**
 * The profile's patch layer, where dsh's settings write: an empty list as dsh makes it; the subagent row with whole
 * numbers for its two limits, which Fieldbook sets while dsh runs; and, given `model`, the default-model row naming
 * that provider (DEFAULT_MODEL_ROW). Anything else could change a row unseen. A row's `name` is read as written: one
 * that is not text (a number, `~`, an expression) is refused, not taken for none.
 */
function profilePatchFindings(file: string, text: string, model: ConfiguredModel | undefined): Finding[] {
  const finding = (what: string): Finding => ({
    code: 'profile-patch',
    message: `${file} ${what}, where only the subagent limits Fieldbook sets, and dsh's record of the default model of Outcrop's provider, belong. dsh applies it after its bundles, so it could change dsh's configuration. Remove what is not those from that file, then run \`fieldbook doctor\`.`,
  })
  let mappings: ReturnType<typeof parseDumpMappings>
  try {
    mappings = parseDumpMappings(text)
  } catch {
    return [finding('cannot be read as a list of rows')]
  }
  const findings: Finding[] = []
  for (const { mapping, origin } of mappings) {
    const row = dumpRow(mapping, origin)
    const keys = Object.keys(row.extra)
    if (Object.hasOwn(mapping, 'name') && typeof mapping['name'] !== 'string') {
      findings.push(finding(`gives ${row.id === undefined ? 'a row' : `the row ${shown(row.id)}`} a name that is not text (${shown(mapping['name'] ?? null)})`))
      continue
    }
    if (row.id === DEFAULT_MODEL_ROW.id && model !== undefined) {
      findings.push(...defaultModelFindings(row, model, finding))
      continue
    }
    if (row.id !== SUBAGENT_ROW.id) findings.push(finding(`has a row ${row.id === undefined ? 'with no id' : `with the id ${shown(row.id)}`}`))
    else if (row.name !== undefined && row.name !== SUBAGENT_ROW.name) findings.push(finding(`names the package ${shown(row.name)} for the subagent row`))
    else if (row.disabled !== undefined || row.group !== undefined || keys.length > 0) {
      findings.push(finding(`sets ${[...(row.disabled === undefined ? [] : ['disabled']), ...(row.group === undefined ? [] : ['group']), ...keys].join(', ')} on the subagent row`))
    } else if (row.config !== undefined) {
      const config = row.config
      if (!isMapping(config)) findings.push(finding('sets a configuration of the subagent row that is not a mapping'))
      else {
        for (const [key, value] of Object.entries(config)) {
          if (!(LIVE_KEYS[SUBAGENT_ROW.id] ?? []).includes(key)) findings.push(finding(`sets config.${key} of the subagent row`))
          else if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) findings.push(finding(`sets config.${key} of the subagent row to something other than a whole number`))
        }
      }
    }
  }
  return findings
}

/**
 * The default-model row of the profile's patch layer, as dsh writes it: its id, its package's name or none, and a
 * configuration of exactly the configured provider and a model, any, as text; no reasoning effort, no other key, not
 * switched off.
 */
function defaultModelFindings(row: DumpRow, model: ConfiguredModel, finding: (what: string) => Finding): Finding[] {
  const extra = [...(row.disabled === undefined ? [] : ['disabled']), ...(row.group === undefined ? [] : ['group']), ...Object.keys(row.extra)]
  if (row.name !== undefined && row.name !== DEFAULT_MODEL_ROW.name) return [finding(`names the package ${shown(row.name)} for the default-model row`)]
  if (extra.length > 0) return [finding(`sets ${extra.join(', ')} on the default-model row`)]
  const config = row.config
  if (!isMapping(config)) return [finding('sets a configuration of the default-model row that is not a mapping')]
  const others = Object.keys(config).filter((key) => key !== 'provider' && key !== 'model')
  if (others.length > 0) return [finding(`sets ${others.map((key) => `config.${key}`).join(', ')} of the default-model row`)]
  if (config['provider'] !== model.provider) return [finding(`names the provider ${shown(config['provider'] ?? null)} in the default-model row, not ${shown(model.provider)}`)]
  if (typeof config['model'] !== 'string' || config['model'] === '') return [finding(`names ${shown(config['model'] ?? null)} as the model in the default-model row, which is not a model's name`)]
  return []
}

/** The most a file of dsh's profile may hold for checkHomeFiles to read it: dsh writes a few hundred bytes there. */
export const PROFILE_FILE_LIMIT = 1024 * 1024

/**
 * The text of a file in dsh's profile: `undefined` when there is none. Only a plain file, not a link, of at most
 * PROFILE_FILE_LIMIT bytes is read, without waiting on anything else (plain-file.ts); anything else at the path comes
 * back as what is wrong with it, for the finding.
 */
async function textOf(path: string): Promise<string | NotPlainFileError | undefined> {
  try {
    return (await readPlainFile(path, { maxBytes: PROFILE_FILE_LIMIT }))?.toString('utf8')
  } catch (error) {
    if (error instanceof NotPlainFileError) return error
    throw error
  }
}

/** The message for a file of dsh's profile that is not a plain file Fieldbook reads. */
function notPlainMessage(error: NotPlainFileError): string {
  return `${error.message} dsh writes a small plain file there, and Fieldbook checks no other kind. Delete it, then run \`fieldbook doctor\`.`
}

/** Whether something is at a path: a file, a folder or a link, even a broken one. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** The names in a folder, sorted; none when it does not exist. */
async function entries(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** Every `node_modules` under a folder, of any kind, without going into one or following a link. */
async function nodeModulesIn(folder: string): Promise<string[]> {
  let found: Dirent[]
  try {
    found = await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const folders: string[] = []
  for (const entry of found.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
    const path = join(folder, entry.name)
    if (entry.name === 'node_modules') folders.push(path)
    else if (entry.isDirectory()) folders.push(...(await nodeModulesIn(path)))
  }
  return folders
}

// --- After dsh starts ---

/** What checkRunning reads, as the running dsh reported it. */
export interface RunningCheckInput {
  /** The result of `agentPresets/list`: `{presets: [{id, isDefault, name?, description?, broken?}]}`. */
  readonly presets: unknown
  /** The result of `session/modelCatalog`: `{default, routableProviders, groups, failures}`. */
  readonly providers: unknown
  /** What dsh has printed since it started, stdout and stderr. */
  readonly output: string
}

/**
 * Check the running dsh: it offers exactly Fieldbook's presets and none of them is broken; its model catalog has
 * Outcrop and no other provider; and it has not reported rows that failed to load ("did not activate"), which the
 * dump cannot show because it never loads a module.
 */
export function checkRunning(input: RunningCheckInput): LockdownResult {
  const remedy = "Fieldbook stopped dsh. Run `fieldbook doctor` to see what changed it; if dsh's installed files were changed, `fieldbook setup` installs the pinned dsh again."
  const findings = [...runningPresetFindings(input.presets), ...catalogFindings(input.providers), ...activationFindings(input.output)]
  return result(findings.map((finding) => ({ ...finding, message: `${finding.message} ${remedy}` })))
}

function runningPresetFindings(roster: unknown): Finding[] {
  const presets = isRecord(roster) ? roster['presets'] : undefined
  if (!Array.isArray(presets) || !presets.every((preset) => isRecord(preset) && typeof preset['id'] === 'string')) {
    return [{ code: 'running-unreadable', message: "dsh's list of agent presets (agentPresets/list) is not a list of presets, so Fieldbook cannot tell what dsh offers." }]
  }
  const offered = presets as readonly Record<string, unknown>[]
  const ids = offered.map((preset) => preset['id'] as string)
  const ours: readonly string[] = ALL_PRESET_IDS
  return [
    ...ALL_PRESET_IDS.filter((id) => !ids.includes(id)).map((id): Finding => ({ code: 'preset-missing', row: id, message: `dsh does not offer Fieldbook's agent preset "${id}".` })),
    ...ids.filter((id) => !ours.includes(id)).map((id): Finding => ({ code: 'preset-not-ours', row: id, message: `dsh offers the agent preset "${id}", which is not one of Fieldbook's. Only Fieldbook's presets may be offered: their tools are the ones the lockdown allows.` })),
    // dsh leaves `broken` out for a preset that works; null or empty says the same.
    ...offered
      .filter((preset) => preset['broken'] !== undefined && preset['broken'] !== null && preset['broken'] !== '')
      .map((preset): Finding => ({ code: 'preset-broken', row: preset['id'] as string, message: `dsh cannot start a session with the agent preset "${String(preset['id'])}": ${clip(String(preset['broken']))}` })),
  ]
}

function catalogFindings(catalog: unknown): Finding[] {
  const ids = (list: unknown): string[] | undefined =>
    Array.isArray(list) && list.every((item) => isRecord(item) && typeof item['id'] === 'string') ? list.map((item) => (item as Record<string, string>)['id'] ?? '') : undefined
  const groups = isRecord(catalog) ? ids(catalog['groups']) : undefined
  const failures = isRecord(catalog) ? ids(catalog['failures']) : undefined
  const routable = isRecord(catalog) ? catalog['routableProviders'] : undefined
  const selection = isRecord(catalog) ? catalog['default'] : undefined
  if (groups === undefined || failures === undefined || !Array.isArray(routable) || !routable.every((name) => typeof name === 'string') || !isRecord(selection) || typeof selection['provider'] !== 'string') {
    return [{ code: 'running-unreadable', message: "dsh's model catalog (session/modelCatalog) is not in the form Fieldbook knows, so Fieldbook cannot tell which providers dsh has." }]
  }
  const named = [...new Set([...groups, ...failures, ...(routable as string[]), selection['provider']])]
  const others = named.filter((name) => name !== PROVIDER_ID)
  const findings: Finding[] = []
  if (others.length > 0) {
    findings.push({ code: 'provider-not-only-outcrop', message: `dsh's model catalog names providers besides Outcrop: ${others.map((name) => shown(name)).join(', ')}. A session could be given one of them and send your code and prompts there.` })
  }
  if (!groups.includes(PROVIDER_ID)) {
    findings.push({ code: 'provider-missing', row: PROVIDER_ID, message: "dsh's model catalog does not list Outcrop's model, so a session has no model to use." })
  }
  return findings
}

function activationFindings(output: string): Finding[] {
  const lines = output.split(/\r?\n/)
  return lines.flatMap((line, index): Finding[] => {
    if (!line.includes('did not activate')) return []
    // dsh lists the rows on the lines after its warning, each "<id> (<package>): <why>", where the why can go on for
    // lines (a stack trace). The list ends at an empty line or at dsh's next message.
    const rows: string[] = []
    for (const next of lines.slice(index + 1, index + 401)) {
      if (next.trim() === '' || next.startsWith('dsh:')) break
      const listed = /^([^\s()]+) \(([^)]*)\): /.exec(next)
      if (listed !== null && rows.length < 10) rows.push(`${listed[1] ?? ''} (${listed[2] ?? ''})`)
    }
    return [{
      code: 'did-not-activate',
      message: `dsh reported rows that failed to load: ${clip(line)}${rows.length === 0 ? '' : ` ${rows.join(', ')}.`} A row of the lockdown that did not load may leave something on that Fieldbook switched off.`,
    }]
  })
}

// --- Writing the findings ---

function result(findings: readonly Finding[]): LockdownResult {
  return { ok: findings.every((finding) => finding.warning === true), findings }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whose values a difference is against, for the two cases where one side has nothing. */
interface Wording {
  /** After a value that the other side does not have. */
  readonly absent: string
  /** Before the value the other side has, where this one has none. */
  readonly present: string
}

const STATED_WORDS: Wording = { absent: 'which Fieldbook does not state', present: 'where Fieldbook states' }
const PINNED_WORDS: Wording = { absent: 'which the pinned dsh does not have', present: 'where the pinned dsh has' }

/** The first place where `found` is not `expected`, as text: "path is X, not Y". */
function differenceAt(expected: unknown, found: unknown, path = '', words: Wording = STATED_WORDS): string | undefined {
  if (sameValue(expected, found)) return undefined
  if (isMapping(expected) && isMapping(found)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(found)])) {
      const inner = differenceAt(expected[key], found[key], path === '' ? key : `${path}.${key}`, words)
      if (inner !== undefined) return inner
    }
  }
  if (Array.isArray(expected) && Array.isArray(found) && expected.length === found.length) {
    for (const [index, item] of expected.entries()) {
      const inner = differenceAt(item, found[index], `${path}[${index}]`, words)
      if (inner !== undefined) return inner
    }
  }
  const where = path === '' ? 'its configuration' : path
  if (typeof expected === 'string' && typeof found === 'string' && Math.max(expected.length, found.length) > 60) {
    // Long text: where it starts to differ, rather than two beginnings that look the same.
    let at = 0
    while (at < expected.length && at < found.length && expected[at] === found[at]) at += 1
    return `${where} differs from character ${at + 1}, where it has ${shown(found.slice(at, at + 40))}, not ${shown(expected.slice(at, at + 40))}`
  }
  if (expected === undefined) return `${where} is ${shown(found)}, ${words.absent}`
  if (found === undefined) return `${where} is missing, ${words.present} ${shown(expected)}`
  return `${where} is ${shown(found)}, not ${shown(expected)}`
}

function disabledText(disabled: DumpValue | undefined): string {
  return disabled === undefined ? '' : ` (disabled: ${shown(disabled)})`
}

/** How a row that is not off for certain is: on, or off only by a condition. */
function notOffText(disabled: DumpValue | undefined): string {
  return disabled instanceof JsExpression
    ? `is switched off only by a condition dsh works out when it starts${disabledText(disabled)}, which is not proof that it is off`
    : `is switched on${disabledText(disabled)}`
}

/** How a row that is not on for certain is: off, or maybe off by a condition. */
function notOnText(disabled: DumpValue | undefined): string {
  return disabled instanceof JsExpression
    ? `may be switched off, by a condition dsh works out when it starts${disabledText(disabled)}`
    : `is switched off${disabledText(disabled)}`
}

function presetName(row: DumpRow): string {
  return isMapping(row.config) && typeof row.config['id'] === 'string' ? shown(row.config['id']) : shown(row.id)
}

/** A value from dsh's configuration, short enough for a message, and with no password from an address in it. */
function shown(value: unknown): string {
  if (value === undefined) return 'nothing'
  if (value instanceof JsExpression) return `!!js ${clip(value.source)}`
  const text = JSON.stringify(value, (_key, item: unknown) => (item instanceof JsExpression ? `!!js ${item.source}` : item)) ?? String(value)
  return clip(text)
}

/**
 * Text from dsh, one line, at most 200 characters, with the userinfo of any address and every secret redactSecrets
 * knows taken out: a sign-in token, a cookie, a bearer token, an Outcrop token.
 */
function clip(text: string): string {
  const safe = redactSecrets(text.replace(/[\r\n]+/g, ' ')).replace(/\/\/[^/\s"'@]*@/g, '//…@')
  return safe.length <= 200 ? safe : `${safe.slice(0, 197)}...`
}
