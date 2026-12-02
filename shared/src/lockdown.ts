// The lockdown check: what makes the generated patch trustworthy.
//
// dsh composes its configuration from layers Fieldbook does not control (its own bundles, the profile folder in its
// home, a patch for the whole home) and Fieldbook's patch comes last. A patch that names a row dsh does not have is
// only a warning, and the other layers can add rows the patch cannot prevent. So the patch is verified, not trusted:
//
// - before dsh starts, `checkDump` reads dsh's own account of the configuration it would start with
//   (`dsh web --patch FILE --dump-config`, which starts nothing), and `checkProfileBundles` reads the list of
//   bundles in dsh's profile folder;
// - after it starts, `checkRunning` reads what dsh reports: the dump cannot see a row that fails to load.
//
// What is required is rows.ts, the same data the patch is written from, so the two cannot drift apart. Each check
// returns findings, each with a stable code and a plain message that names the row and says why it matters; no
// finding means the check passed. The checks are pure: text and data in, findings out.
import type { FieldbookConfig } from './config.ts'
import { parseConfig } from './config.ts'
import { DumpError, parseDump } from './dump.ts'
import type { DumpRow } from './dump.ts'
import { ALL_PRESET_IDS, PRESET_PACKAGE } from './presets.ts'
import { allRules, patchModel, PROVIDER_ID } from './rows.ts'
import type { InsertedRow, PatchOptions, RowRule } from './rows.ts'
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
  /** One of Fieldbook's presets is not as Fieldbook wrote it. */
  | 'preset-differs'
  /** An agent preset that is not Fieldbook's is offered. */
  | 'preset-not-ours'
  // checkDump: every other row
  /** A row is neither one the pinned dsh ships nor one of Fieldbook's. */
  | 'unknown-row'
  /**
   * A row is marked as a group: dsh runs it whatever its `disabled` says, and none of dsh's own rows is a group at
   * the pinned version.
   */
  | 'group-row'
  /** A row of a package that can reach the network is on. */
  | 'network-row'
  // checkProfileBundles
  /** The profile's package.json cannot be read. */
  | 'profile-unreadable'
  /** The profile names bundles other than dsh's own two. */
  | 'profile-bundles'
  /** The profile names packages of its own. */
  | 'profile-packages'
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
  /** What is wrong and why it matters, in a sentence or two. */
  readonly message: string
}

export interface LockdownResult {
  /** No findings: the check passed. */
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

// --- Before dsh starts: its dump ---

/** What checkDump needs: dsh's output, and what Fieldbook's patch was made from. */
export interface DumpCheckInput extends PatchOptions {
  /** What `dsh web --patch FILE --dump-config` printed on stdout. */
  readonly dump: string
  /** What it printed on stderr. */
  readonly stderr: string
  /** The configuration the patch was generated from. */
  readonly config: FieldbookConfig
  /** The rows the pinned dsh ships (`parsePinnedRows`). */
  readonly pinnedRows: readonly PinnedRow[]
}

/**
 * Check dsh's account of the configuration it would start with.
 *
 * It fails when: dsh printed anything on stderr (a patch row it did not find, or any other warning); a row
 * Fieldbook states is missing, there twice, or not exactly as stated (off means literally `disabled: true`, never a
 * condition; a row with a configuration must be on and have exactly that configuration); a provider other than
 * Outcrop exists, or Outcrop's address is not the configured server's; the default model or preset is not
 * Fieldbook's; the sandbox policy, the approval policy or the sandbox runner is not the one stated; one of
 * Fieldbook's presets is missing or changed, or any other preset is on; any row is neither one the pinned dsh ships
 * (by id and name) nor one of Fieldbook's, or is marked as a group (dsh runs a group whatever its `disabled` says);
 * or a row of a package that can reach the network is on.
 * @throws ConfigError when the configuration is not valid, and an Error when the options are not usable: both are
 * Fieldbook's own mistakes, not findings about dsh.
 */
export function checkDump(input: DumpCheckInput): LockdownResult {
  const model = patchModel(parseConfig(input.config), { appVersion: input.appVersion, sandboxRunner: input.sandboxRunner })
  const findings: Finding[] = stderrFindings(input.stderr)

  let rows: DumpRow[]
  try {
    rows = parseDump(input.dump)
  } catch (error) {
    if (!(error instanceof DumpError)) throw error
    findings.push({ code: 'dump-unreadable', message: `${error.message} Fieldbook cannot check a configuration it cannot read.` })
    return result(findings)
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

  const rules = allRules(model)
  for (const rule of rules) findings.push(...ruleFindings(rule, byId.get(rule.id)))
  if (!rules.some((rule) => rule.id === SANDBOX_ROW)) findings.push(...ownSandboxFindings(byId.get(SANDBOX_ROW)))
  for (const inserted of model.inserted) findings.push(...insertedFindings(inserted, byId.get(inserted.id)))

  const stated = new Set<string>(rules.map((rule) => rule.id))
  const ours = new Set<string>(model.inserted.map((row) => row.id))
  const pinned = new Map(input.pinnedRows.map((row) => [row.id, row.name]))
  for (const { row, off, group } of placed) {
    if (row.id !== undefined && ours.has(row.id)) continue
    if (row.id === undefined || pinned.get(row.id) !== row.name) findings.push(unknownRow(row))
    if (group) {
      findings.push({
        code: 'group-row',
        ...rowField(row),
        message: `${label(row)} is marked as a group of rows (group: ${shown(row.group)}). dsh runs such a row whatever its disabled says, and the rows inside it too, and none of dsh's own rows is a group at the pinned version.`,
      })
    }
    // A row Fieldbook states was checked against that above; any other row that runs is looked at by its package.
    if (off || (row.id !== undefined && stated.has(row.id))) continue
    const how = group ? 'runs whatever its disabled says, being marked as a group' : notOffText(row.disabled)
    if (row.name === PRESET_PACKAGE) {
      findings.push({
        code: 'preset-not-ours',
        ...rowField(row),
        message: `${label(row)}, the agent preset ${presetName(row)}, ${how}. Only Fieldbook's presets may be offered: their tools are the ones the lockdown allows.`,
      })
    }
    const network = networkPackage(row.name ?? '')
    if (network !== undefined) {
      findings.push({ code: 'network-row', ...rowField(row), message: `${label(row)} ${how}. It is ${network}, which can reach the network, so it must be disabled: true.` })
    }
  }
  return result(findings)
}

/** A row in a message: its id and package, or what it lacks. */
function label(row: DumpRow): string {
  return row.id === undefined ? `A row with no id (${row.name ?? 'and no package name'})` : `The row "${row.id}" (${row.name ?? 'no package name'})`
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
    const group = row.group instanceof JsExpression || Boolean(row.group)
    const disabled = row.disabled === true
    const placed = { row, group, off: !group && (disabled || inDisabledGroup) }
    if (!group || !Array.isArray(row.config)) return [placed]
    return [placed, ...placeRows(row.config.map((child) => childRow(child, row.origin)), inDisabledGroup || disabled)]
  })
}

function childRow(value: DumpValue, origin: string | undefined): DumpRow {
  const entry = isMapping(value) ? value : {}
  return {
    id: typeof entry['id'] === 'string' ? entry['id'] : undefined,
    name: typeof entry['name'] === 'string' ? entry['name'] : undefined,
    disabled: entry['disabled'],
    group: entry['group'],
    config: entry['config'],
    origin,
  }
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
 * Without a sandbox script of Fieldbook's, the patch leaves dsh's `sandbox` row alone, and dsh chooses its own way
 * to run sandboxed commands. Then no other program may be named for that.
 */
function ownSandboxFindings(entries: readonly Placed[] | undefined): Finding[] {
  const why = "dsh runs every sandboxed command through the program this row names, and without Fieldbook's script that must be dsh's own choice"
  if (entries === undefined || entries.length === 0) {
    return [{ code: 'row-missing', row: SANDBOX_ROW, message: `The row "${SANDBOX_ROW}" is not in dsh's configuration: ${why}.` }]
  }
  const [entry] = entries
  if (entry === undefined || entries.length > 1) return []
  const findings: Finding[] = []
  if (!certainlyOn(entry.row)) {
    findings.push({ code: 'row-not-on', row: SANDBOX_ROW, message: `The row "${SANDBOX_ROW}" ${notOnText(entry.row.disabled)}, and dsh needs it to sandbox commands at all.` })
  }
  // No configuration (or null, which dsh reads as none) and no runnerCommand, or an empty one, leave dsh its own choice.
  const { config } = entry.row
  const runner = isMapping(config) ? config['runnerCommand'] : config
  if (runner !== undefined && runner !== null && !(Array.isArray(runner) && runner.length === 0)) {
    findings.push({ code: 'sandbox-runner', row: SANDBOX_ROW, message: `The row "${SANDBOX_ROW}" names ${shown(runner)} to run sandboxed commands, and Fieldbook has no sandbox script on this computer: ${why}.` })
  }
  return findings
}

function insertedFindings(inserted: InsertedRow, entries: readonly Placed[] | undefined): Finding[] {
  const preset = isMapping(inserted.config) && typeof inserted.config['id'] === 'string' ? `"${inserted.config['id']}"` : `"${inserted.id}"`
  if (entries === undefined || entries.length === 0) {
    return [{ code: 'preset-missing', row: inserted.id, message: `Fieldbook's agent preset ${preset} (row "${inserted.id}") is not in dsh's configuration.` }]
  }
  const [entry] = entries
  if (entry === undefined || entries.length > 1) return []
  const { row } = entry
  const problems = [
    ...(row.name === inserted.name ? [] : [`it loads ${shown(row.name)}, not ${shown(inserted.name)}`]),
    ...(certainlyOn(row) ? [] : [`it ${notOnText(row.disabled)}`]),
    ...(row.group === undefined ? [] : [`it has group: ${shown(row.group)}, which Fieldbook did not write`]),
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
    return result([{ code: 'profile-unreadable', message: `${file} is not JSON, so Fieldbook cannot tell which bundles dsh would load.` }])
  }
  if (!isRecord(manifest)) return result([{ code: 'profile-unreadable', message: `${file} is not a JSON object, so Fieldbook cannot tell which bundles dsh would load.` }])
  const findings: Finding[] = []
  const dsh = manifest['dsh']
  const profile = isRecord(dsh) ? dsh['profile'] : undefined
  const bundles = isRecord(profile) ? profile['bundles'] : undefined
  if (!sameValue(bundles, PROFILE_BUNDLES)) {
    findings.push({
      code: 'profile-bundles',
      message: `${file} names the bundles ${shown(bundles)}, not dsh's own ${shown(PROFILE_BUNDLES)}. Every other bundle adds rows of its own to dsh's configuration.`,
    })
  }
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    const value = manifest[key]
    // dsh reads a missing or null list as an empty one.
    const empty = value === undefined || value === null || (isRecord(value) && Object.keys(value).length === 0) || (Array.isArray(value) && value.length === 0)
    if (!empty) findings.push({ code: 'profile-packages', message: `${file} names packages of its own under "${key}": ${shown(value)}. dsh can load them as plugins, and none of them is Fieldbook's or part of the pinned dsh.` })
  }
  return result(findings)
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
  return result([...runningPresetFindings(input.presets), ...catalogFindings(input.providers), ...activationFindings(input.output)])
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
  return { ok: findings.length === 0, findings }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The first place where `found` is not `expected`, as text: "path is X, not Y". */
function differenceAt(expected: unknown, found: unknown, path = ''): string | undefined {
  if (sameValue(expected, found)) return undefined
  if (isMapping(expected) && isMapping(found)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(found)])) {
      const inner = differenceAt(expected[key], found[key], path === '' ? key : `${path}.${key}`)
      if (inner !== undefined) return inner
    }
  }
  if (Array.isArray(expected) && Array.isArray(found) && expected.length === found.length) {
    for (const [index, item] of expected.entries()) {
      const inner = differenceAt(item, found[index], `${path}[${index}]`)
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
  if (expected === undefined) return `${where} is ${shown(found)}, which Fieldbook does not state`
  if (found === undefined) return `${where} is missing, where Fieldbook states ${shown(expected)}`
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

/** Text from dsh, one line, at most 200 characters, with the userinfo of any address and any sign-in token taken out. */
function clip(text: string): string {
  const safe = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/\/\/[^/\s"'@]*@/g, '//…@')
    .replace(/([?&]token=)[^&\s"']+/g, '$1…')
  return safe.length <= 200 ? safe : `${safe.slice(0, 197)}...`
}
