import { describe, expect, it } from 'vitest'
import * as shared from '../src/index.ts'

// What setup and the extension may import. A name that disappears from this list breaks them, so removing one is
// a decision, not an accident.
const PUBLIC_API: string[] = [
  // atomic
  'writeFileAtomic',
  // plain-file
  'NotPlainFileError',
  'readPlainFile',
  // config
  'canonicalJson',
  'CONFIG_VERSION',
  'ConfigError',
  'configHash',
  'DEFAULT_MODEL',
  'DEFAULT_OPTIONS',
  'DEFAULT_SERVER_PORT',
  'defaultConfig',
  'loadConfig',
  'normalizeServer',
  'parseConfig',
  'saveConfig',
  'ServerAddressError',
  'validateConfig',
  // credentials
  'CredentialsError',
  'readToken',
  'removeToken',
  'TOKEN_REF',
  'writeToken',
  // dump
  'DumpError',
  'parseDump',
  // lockdown
  'checkDump',
  'checkHomeFiles',
  'checkProfileBundles',
  'checkRunning',
  'parsePinnedDefaults',
  'parsePinnedRows',
  'pinnedRowsOf',
  'PROFILE_BUNDLES',
  // patch
  'generatePatch',
  // paths
  'fieldbookPaths',
  'isOwnRunDir',
  'networkFileSystemFindings',
  'networkFileSystemOf',
  'clearStoppedOnPurpose',
  'markStoppedOnPurpose',
  'readStoppedOnPurpose',
  'stoppedOnPurposePath',
  // presets
  'AGENT_PERSONA_PREFIX',
  'AGENT_PRESET_CHOICES',
  'ALL_PRESET_IDS',
  'CHAT_PERSONA_PREFIX',
  'CHAT_PRESET_ID',
  'COMPACTION_SUMMARY_MAX_TOKENS',
  'DEFAULT_PRESET_ID',
  'FILE_LINKS_SENTENCE',
  'GIT_READ_ONLY_SENTENCE',
  'NETWORK_SENTENCE',
  'PLAN_MODE_SECTION',
  'PRESET_PACKAGE',
  'presetIdFor',
  'presetPlugins',
  'presetRowId',
  'SUBAGENT_WAIT_SENTENCE',
  // rows
  'GUARD_ROW_ID',
  'MODEL_MAX_OUTPUT_TOKENS',
  'NOT_FOR_THIS_PANEL',
  'NOTHING_ELSE_IS_CONTACTED',
  'patchModel',
  'PROVIDER_ID',
  // guard
  'GUARD_PLUGIN_SHA256',
  'checkGuardPlugin',
  'guardPluginDigest',
  // sandbox-runner
  'sandboxFolders',
  'sandboxRunnerCommand',
  'sandboxRunnerScript',
  // session-folder
  'checkSessionFolder',
  // modules
  'checkModuleFolders',
  'optionalModulesOf',
  // pin
  'lockfileDigest',
  'lockfileEntries',
  'PIN_FILES',
  'pinDigest',
  // sockets
  'findReachableSockets',
  // shell
  'shellQuote',
  // values
  'JsExpression',
  // redact
  'LineRedactor',
  'REDACTED',
  'redactSecrets',
  // gateway
  'GatewayError',
  'isGatewayError',
  'EventChannel',
  'GatewayClient',
  'assistantTextOf',
  'eventsOfRecords',
  'expandCompactStream',
  'interactionOf',
  'parseEventsItem',
  'parseFollowFrame',
  'parseSessionEvent',
  'parseSessionSummary',
  'parseStreamChunk',
  'sessionNotice',
  'toolCallOf',
  'turnEndOf',
  'archiveSession',
  'cancelTurn',
  'createSession',
  'describeSettings',
  'executeCommand',
  'followSession',
  'forkSession',
  'listAgentPresets',
  'listJobs',
  'listSessions',
  'modelCatalog',
  'promptSession',
  'renameSession',
  'selectModel',
  'sessionEvents',
  'sessionState',
  'updateQueue',
  'waitForSession',
  // outcrop
  'OutcropError',
  'safeText',
  'getHealth',
  'parseHealth',
  'getStatus',
  'parseStatus',
  'canRevokeItself',
  'checkToken',
  'revokeToken',
  'capacityFromStatus',
  'subagentLimit',
  'UNREPORTED_CAPACITY',
  // agent
  'agentFiles',
  'readAgentRecord',
  'InstallError',
  'PinFilesError',
  'PIN_DIGEST',
  'readInstall',
  'readPinFiles',
  'resolveDshLauncher',
  'sandboxRunnerFor',
  'writeInstall',
  'checkPlan',
  'checkPlanDump',
  'checkPlanFiles',
  'dumpProgram',
  'NotSetUpError',
  'planStart',
  'webProgram',
  'locateAgent',
  'makeRunFolder',
  'readWhere',
  'runningElsewhere',
  'agentConfigHash',
  'dshEnvironment',
  'LEFT_OUT_VARIABLE',
  'STARTED_BY_VARIABLE',
  'supervisorEnvironment',
  'providerBaseUrl',
  'runningProviderFindings',
  'verifyRunningDsh',
  'DEFAULT_RESTART_POLICY',
  'serveAgent',
  'AgentError',
  'agentStatus',
  'findAgent',
  'findOrStartAgent',
  'setAgentSubagentLimit',
  'stopAgent',
]

describe('the package entry point', () => {
  it('exports exactly the public API', () => {
    expect(Object.keys(shared).sort()).toEqual([...PUBLIC_API].sort())
  })

  // dsh reads its home's configuration again at every settings write: only the supervisor writes settings, with a
  // check of dsh before and after, and the others ask it (setAgentSubagentLimit).
  it.each(['setSubagentLimit', 'updateSettings'])("does not offer dsh's settings writer %s", (name) => {
    expect(Object.keys(shared)).not.toContain(name)
  })
})
