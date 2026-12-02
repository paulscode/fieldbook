// What setup and the extension share. Everything is exported by name from here; nothing else is public.
export { writeFileAtomic } from './atomic.ts'
export type { AtomicWriteOptions } from './atomic.ts'
export {
  canonicalJson,
  CONFIG_VERSION,
  ConfigError,
  configHash,
  DEFAULT_MODEL,
  DEFAULT_OPTIONS,
  DEFAULT_SERVER_PORT,
  defaultConfig,
  loadConfig,
  normalizeServer,
  parseConfig,
  saveConfig,
  ServerAddressError,
  validateConfig,
} from './config.ts'
export type { CommandsNetwork, ConfigProblem, ConfigValidation, FieldbookConfig } from './config.ts'
export { CredentialsError, readToken, removeToken, TOKEN_REF, writeToken } from './credentials.ts'
export type { CredentialsErrorCode, CredentialsWriteOptions } from './credentials.ts'
export { DumpError, parseDump } from './dump.ts'
export type { DumpRow } from './dump.ts'
export { checkDump, checkHomeFiles, checkProfileBundles, checkRunning, parsePinnedDefaults, parsePinnedRows, pinnedRowsOf, PROFILE_BUNDLES } from './lockdown.ts'
export type { DumpCheckInput, Finding, LockdownCode, LockdownResult, PinnedRow, RunningCheckInput } from './lockdown.ts'
export { generatePatch } from './patch.ts'
export { fieldbookPaths } from './paths.ts'
export type { FieldbookPaths, PathEnvironment } from './paths.ts'
export {
  AGENT_PERSONA_PREFIX,
  AGENT_PRESET_CHOICES,
  ALL_PRESET_IDS,
  CHAT_PERSONA_PREFIX,
  CHAT_PRESET_ID,
  COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_PRESET_ID,
  FILE_LINKS_SENTENCE,
  NETWORK_SENTENCE,
  PLAN_MODE_SECTION,
  PRESET_PACKAGE,
  presetIdFor,
  presetPlugins,
  presetRowId,
  SUBAGENT_WAIT_SENTENCE,
} from './presets.ts'
export type { AgentPresetId, PluginRow, PresetChoices, PresetId, PresetSettings } from './presets.ts'
export { MODEL_MAX_OUTPUT_TOKENS, NOT_FOR_THIS_PANEL, NOTHING_ELSE_IS_CONTACTED, patchModel, PROVIDER_ID } from './rows.ts'
export type { InsertedRow, PatchModel, PatchOptions, PatchSection, RowRule } from './rows.ts'
export { sandboxRunnerScript } from './sandbox-runner.ts'
export type { SandboxRunnerOptions } from './sandbox-runner.ts'
export { checkSessionFolder } from './session-folder.ts'
export type { SessionFolderCheck, SessionFolderProblem } from './session-folder.ts'
export { shellQuote } from './shell.ts'
export { JsExpression } from './values.ts'
export type { DumpValue, PatchValue } from './values.ts'
