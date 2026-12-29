// What setup and the extension share. Everything is exported by name from here; nothing else is public.
export { writeFileAtomic } from './atomic.ts'
export type { AtomicWriteOptions } from './atomic.ts'
export { NotPlainFileError, readPlainFile } from './plain-file.ts'
export { noFollowMethod } from './no-follow.ts'
export type { NoFollowMethod } from './no-follow.ts'
export { koffiProblem, methodWithKoffi, noFollowMethodFor } from './held/load.ts'
export { koffiFolderOf } from './held/koffi.ts'
export { readThrough } from './held/read.ts'
export type { HeldRead } from './held/read.ts'
export {
  canonicalJson,
  COMMANDS_NETWORK_SETTINGS,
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
  throughProxy,
  validateConfig,
} from './config.ts'
export type { ChosenNetwork, CommandsNetwork, ConfigProblem, ConfigValidation, FieldbookConfig } from './config.ts'
export { CredentialsError, readToken, removeToken, TOKEN_REF, writeToken } from './credentials.ts'
export type { CredentialsErrorCode, CredentialsWriteOptions } from './credentials.ts'
export { DumpError, parseDump } from './dump.ts'
export type { DumpRow } from './dump.ts'
export { checkDump, checkHomeFiles, checkProfileBundles, checkRunning, parsePinnedDefaults, parsePinnedRows, pinnedRowsOf, PROFILE_BUNDLES } from './lockdown.ts'
export type { DumpCheckInput, Finding, LockdownCode, LockdownResult, PinnedRow, RunningCheckInput } from './lockdown.ts'
export { generatePatch } from './patch.ts'
export { fieldbookPaths, isOwnRunDir, runDirName } from './paths.ts'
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
  GIT_READ_ONLY_SENTENCE,
  MCP_CLIENT_PACKAGE,
  NETWORK_SENTENCE,
  PLAN_MODE_SECTION,
  PRESET_PACKAGE,
  presetHasWeb,
  presetIdFor,
  PROXY_EVERY_SITE_SENTENCE,
  PROXY_NETWORK_SENTENCE,
  presetPlugins,
  presetRowId,
  SUBAGENT_WAIT_SENTENCE,
  WEB_ROW_ID,
  WEB_SERVER_NAME,
  webToolsRow,
  webToolsUrl,
} from './presets.ts'
export type { AgentPresetId, PluginRow, PresetChoices, PresetId, PresetSettings } from './presets.ts'
export { GUARD_ROW_ID, MODEL_MAX_OUTPUT_TOKENS, NOT_FOR_THIS_PANEL, NOTHING_ELSE_IS_CONTACTED, patchModel, PROVIDER_ID } from './rows.ts'
export type { InsertedPlugin, InsertedRow, PatchModel, PatchOptions, PatchSection, RowRule, SandboxRunner } from './rows.ts'
export { checkGuardCopy, checkGuardPlugin, GUARD_PLUGIN_SHA256, GUARD_PLUGIN_SOURCE, guardCopyIn, guardPluginDigest, writeGuardCopy } from './guard.ts'
export type { GuardFinding } from './guard.ts'
export { FORWARDER, hiddenByRule, PROXY_PORT, PROXY_SOCKET, PROXY_URL, PROXY_VARIABLES, sandboxFolders, sandboxRunnerCommand, sandboxRunnerScript } from './sandbox-runner.ts'
export { isSeatbeltRunner, SANDBOX_EXEC, sandboxTempFolder, SEATBELT_FAILURE_SIGNATURES, seatbeltFolders, seatbeltRunnerCommand, seatbeltRunnerScript } from './seatbelt-runner.ts'
export type { SeatbeltRunnerOptions } from './seatbelt-runner.ts'
export { LINKED_FILES_FILE, linkedFilesText } from './linked-protection.ts'
export type { SandboxRunnerOptions } from './sandbox-runner.ts'
export { checkSessionFolder } from './session-folder.ts'
export type { SessionFolderCheck, SessionFolderProblem } from './session-folder.ts'
export { checkModuleFolders, optionalModulesOf } from './modules.ts'
export type { ModuleFolderInput } from './modules.ts'
export { lockfileDigest, lockfileEntries, PIN_FILES, pinDigest } from './pin.ts'
export type { LockfileEntry } from './pin.ts'
export { findReachableSockets, searchRoots } from './sockets.ts'
export type { SocketSearch, SocketSearchResult } from './sockets.ts'
export { shellQuote } from './shell.ts'
export { JsExpression } from './values.ts'
export type { DumpValue, PatchValue } from './values.ts'
export { LineRedactor, REDACTED, redactSecrets } from './redact.ts'
export { GatewayError, isGatewayError } from './gateway/errors.ts'
export type { ClientErrorCode } from './gateway/errors.ts'
export { EventChannel, GatewayClient } from './gateway/client.ts'
export type {
  CallOptions,
  EventHandlers,
  EventOutcome,
  GatewayRpc,
  GatewayStream,
  GatewayStreams,
  QuestionAnswer,
  SocketOptions,
  StreamEnd,
  StreamHandlers,
} from './gateway/client.ts'
export {
  assistantTextOf,
  eventsOfRecords,
  expandCompactStream,
  interactionOf,
  parseEventsItem,
  parseFollowFrame,
  parseSessionEvent,
  parseSessionSummary,
  parseStreamChunk,
  sessionNotice,
  toolCallOf,
  turnEndOf,
} from './gateway/wire.ts'
export type {
  ActiveAttempt,
  ApprovalDecision,
  ApprovalInteraction,
  AssistantStreamFrame,
  EventsEmit,
  EventsItem,
  FollowFrame,
  FollowSnapshot,
  Interaction,
  OtherInteraction,
  Question,
  QuestionOption,
  QuestionsInteraction,
  SessionEvent,
  SessionHeader,
  SessionNotice,
  SessionSummary,
  StreamChunk,
  TokenUsage,
  ToolCall,
  TurnEnd,
} from './gateway/wire.ts'
// dsh's settings writers (setSubagentLimit, updateSettings) are not here: dsh reads its home's configuration again
// at every settings write, so only the supervisor writes settings, with a check of dsh before and after. Others ask
// it (setAgentSubagentLimit, below).
export {
  archivedSessions,
  archiveSession,
  cancelTurn,
  createSession,
  describeSettings,
  executeCommand,
  followSession,
  forkSession,
  listAgentPresets,
  listJobs,
  listSessions,
  modelCatalog,
  promptSession,
  renameSession,
  searchSessions,
  selectModel,
  sessionEvents,
  sessionState,
  unarchiveSession,
  updateQueue,
  waitForSession,
} from './gateway/api.ts'
export type {
  AgentPreset,
  BackgroundJob,
  CommandOutcome,
  CreateSessionRequest,
  EventsPage,
  EventsRequest,
  FollowHandlers,
  FollowOptions,
  ModelCatalog,
  ModelChoice,
  PromptPart,
  PromptRequest,
  QueueAction,
  QueuedPrompt,
  SessionAddress,
  SessionMatch,
  SessionState,
  SettingsNamespace,
  SubagentLimit,
  TurnWindow,
  WaitRequest,
  WaitResult,
} from './gateway/api.ts'
export { capGoal, changeGoal, createGoal, getGoal, GOAL_ROUND_LIMIT, parseGoalState } from './gateway/goals.ts'
export type { GoalPhase, GoalRef, GoalState } from './gateway/goals.ts'
export { OutcropError } from './outcrop/http.ts'
export { safeText } from './outcrop/values.ts'
export type { Fetcher as OutcropFetcher, FetcherInit as OutcropFetcherInit, OutcropErrorCode, RequestOptions as OutcropRequestOptions, ServerTrust } from './outcrop/http.ts'
export { nodeFetch } from './outcrop/node-fetch.ts'
export { askToPair, canPair, collectPairing, HOW_TO_OPEN, howToApprove, isPairingName, MAX_POLL_MS, MAX_WINDOW_MS, PairingError, PairingLostError, pairingConnection, pairingName, REAL_CLOCK, waitForApproval } from './outcrop/pairing.ts'
export type { Collected, PairedHttps, PairedToken, PairingClock, PairingOutcome, PairRequest, PairWants, WaitOptions } from './outcrop/pairing.ts'
export { CA_PATH, fetchServerCa, fingerprintOf, isFingerprint, isLimitedTo, nameConstraintsOf, normalizeFingerprint, parseServerCa, readServerCa, ServerCaError, serverTrustOf, writeServerCa } from './server-ca.ts'
export type { NameConstraints, ServerCa, ServerCaProblem, ServerCaRead } from './server-ca.ts'
export { getHealth, parseHealth } from './outcrop/health.ts'
export type { OutcropHealth } from './outcrop/health.ts'
export { getStatus, parseStatus } from './outcrop/status.ts'
export type { OutcropLastSwitch, OutcropPreset, OutcropRequest, OutcropStatus, OutcropSwitch, OutcropSwitchRequest, StatusOptions, SwitchBy, TokenLimit } from './outcrop/status.ts'
export { canRevokeItself, checkToken, revokeToken } from './outcrop/token.ts'
export { canSwitch, requestSwitch } from './outcrop/switch.ts'
export type { SwitchAnswer } from './outcrop/switch.ts'
export type { TokenCheck } from './outcrop/token.ts'
export { AUTO_MIN_CONTEXT, capacityFromStatus, keptReadyAt, LONG_SESSION_TOKENS, subagentLimit, UNREPORTED_CAPACITY } from './outcrop/limit.ts'
export type { CacheFigures, ServerCapacity, SessionSize, SubagentLimitDecision, SubagentLimitInput, SubagentSetting } from './outcrop/limit.ts'
export { agentFiles, readAgentRecord } from './agent/files.ts'
export type { AgentFailure, AgentFiles, AgentRecord, AgentState, CheckFinding, EnvironmentReport, ProcessIdentity } from './agent/files.ts'
export { checkSocketsFile, DSH_DOWNLOAD, dshDownload, extraSocketsOf, InstallError, isSeatbeltRecord, isWindowsSandboxRecord, unusableOf, PinFilesError, readInstall, readPinFiles, proxySocketsDir, resolveDshLauncher, sandboxRunnerFor, SOCKETS_FILE, socketsFileOf, socketsFileText, writeInstall, writeSocketsFile } from './agent/install.ts'
export type { DshLauncher, InstallRecord, PinFiles, SandboxProblem, SandboxProblemKind, SandboxRecord, SeatbeltRecord, WindowsSandboxRecord } from './agent/install.ts'
export { checkPlan, checkPlanDump, checkPlanFiles, dumpProgram, NotSetUpError, planStart, webProgram, writePlanCopies } from './agent/plan.ts'
export type { DumpCheck, PlanOptions, StartPlan } from './agent/plan.ts'
export { PIN_DIGEST } from './agent/pin-digest.ts'
export { locateAgent, readWhere, runningElsewhere } from './agent/where.ts'
export { makeRunFolder, readRunFolders, RUN_FOLDERS_FILE } from './agent/run-folder.ts'
export { fileSystemOf, networkFileSystemFindings, networkFileSystemOf } from './agent/network-fs.ts'
export type { FileSystemKind } from './agent/network-fs.ts'
export { clearStoppedOnPurpose, markStoppedOnPurpose, readStoppedOnPurpose, stoppedOnPurposePath } from './agent/stopped.ts'
export type { StoppedOnPurpose } from './agent/stopped.ts'
export type { WhereRecord } from './agent/where.ts'
export { agentConfigHash, dshEnvironment, LEFT_OUT_VARIABLE, STARTED_BY_VARIABLE, supervisorEnvironment } from './agent/launch.ts'
export type { AgentConfigFacts, DshEnvironment } from './agent/launch.ts'
export { providerBaseUrl, runningProviderFindings, verifyRunningDsh } from './agent/dsh.ts'
export type { CheckResult, RunningExpectation, VerifyRunning } from './agent/dsh.ts'
export { DEFAULT_RESTART_POLICY } from './agent/restart.ts'
export type { RestartPolicy } from './agent/restart.ts'
export { serveAgent } from './agent/supervisor.ts'
export type { AgentStatus, ServeAgentOptions, ServeOutcome } from './agent/supervisor.ts'
export { AgentError, agentStatus, findAgent, findOrStartAgent, launchSupervisor, setAgentSubagentLimit, stopAgent, stopAgentIfIdle, supervisorAlive } from './agent/client.ts'
export type { AgentConnection, AgentErrorCode, FindOrStartOptions, SupervisorCommand } from './agent/client.ts'

// Undo's checkpoints (PLAN §4.6): the supervisor keeps them; clients ask through its control socket.
export { checkpointBefore, checkpointFile, CheckpointRequestError, forgetCheckpoints, parseTurnCheckpoint, parseUndoPlan, prepareCheckpoints, turnCheckpoints, undoPlan, undoTurn } from './checkpoints/client.ts'
export type { ChangedFile, CheckpointAvailability, CheckpointProblem, TurnCheckpoint, UndoEntry, UndoOutcome, UndoPlan } from './checkpoints/types.ts'
export { isProtectedRelative, isSafeRelative } from './checkpoints/changes.ts'
export { MAX_UNDO_PATHS } from './agent/control.ts'
export { checkpointSettingsOf, DEFAULT_CHECKPOINT_SETTINGS } from './checkpoints/service.ts'
export { appleToolsInstalled, findGit, gitSearch } from './checkpoints/git.ts'
export type { CheckpointSettings } from './checkpoints/service.ts'
export type { CheckpointOptions } from './config.ts'
export { answerNetworkQuestion, forgetNetworkSite, networkQuestions, networkSites, parseNetworkQuestion, parseSiteAnswer, POLL_WAIT_MS, rebindingWords, watchNetworkQuestions } from './proxy/client.ts'
export type { NetworkMode, NetworkQuestions, NetworkWatchOptions } from './proxy/client.ts'
export type { NetworkQuestion, SiteAnswer } from './proxy/policy.ts'
export { siteLabel } from './proxy/sites.ts'
export { classifyAddress } from './proxy/addresses.ts'
export type { AddressKind, AddressVerdict } from './proxy/addresses.ts'
export { forgetOwnFolders, makeOwnFolder, makeOwnFolderSync, openOwnFile, openOwnFileSync, OwnFolderError, writeOwnFile } from './own-folders.ts'
export { dismissNestedGitNotice, nestedGitNotices, NESTED_GIT_WAIT_MS, parseNestedGitNotice, watchNestedGitNotices } from './agent/nested-git-client.ts'
export type { NestedGitWatchOptions } from './agent/nested-git-client.ts'
export type { NestedGitKind, NestedGitNotice } from './agent/nested-git-guard.ts'

// The Windows sandbox (setup's elevated step makes the accounts and group; the runner runs commands as them).
export { isWindowsRunner, projectMarkerName, WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_GROUP, WINDOWS_SANDBOX_NET_ACCOUNT, windowsKoffiFolder, windowsRunnerPath, windowsSandboxAccounts } from './windows/runner.ts'
export { WINDOWS_RUNNER_SHA256, WINDOWS_RUNNER_SOURCE } from './windows/runner-digest.ts'
export { checkWindowsRunner, RUNNER_CHECK_TIMEOUT_MS, RUNNER_CHECK_WORD, windowsRunnerCheckOptions } from './windows/runner-check.ts'
export type { CheckChild, CheckSpawn, RunnerCheck } from './windows/runner-check.ts'
export { LockTimeoutError } from './agent/lock.ts'
export { ACCESS_LOCK_FILE_NAME, accessLockFile, accessMarkersDir, accessRecordFile, openUnderAccessLock, readAccessRecord, reapplyAccess, readsCovered, recordedGroupSids, removeAllAccess, runningCommands, SESSIONS_SEEN_NAME, withAccessLock, writeAccessRecord } from './windows/project-access.ts'
export type { RunningCommand } from './windows/project-access.ts'
export { currentUserSid, keepStdioFromChildren, localAccountSid, localGroupSid, nativeAclBackend, readOwnerAndDacl, sidResolves, windowsSecurityFrom } from './windows/acl-native.ts'
export { ace, aceText, MAX_INNER_RECORDS, parseAce, parseSddl, profileToolFolders, removeFromPath, RIGHTS, sameAce, withPlannedReads } from './windows/acl.ts'
export type { AccessRecord, AclBackend } from './windows/acl.ts'
export { PROXY_PORT_RANGE, readWindowsProxyPort, SANDBOX_RECORD_KEY } from './windows/proxy-port.ts'
export { commandLabel, proxyPortTakenMessage, toolFoldersMessage, WINDOWS_ACCESS_CODES, WINDOWS_PRIVACY_PROJECTS, windowsOlderCommandsMessage, windowsPrivacyNotReady, windowsStoppedCommandsMessage } from './windows/wording.ts'
export { dismissWindowsCommandsNotice, readStopOlderSetting, readUnwatchedSetting, stopOlderWindowsCommands, writeStopOlderSetting, writeUnwatchedSetting, WINDOWS_SETTINGS_NAME, watchWindowsCommandNotes, windowsCommandNotes, WINDOWS_COMMANDS_WAIT_MS } from './windows/older-commands.ts'
export type { OlderCommand, UnwatchedFolders, OlderCommandsNote, StopOutcome, StoppedCommandsNotice, WindowsCommandsState } from './windows/older-commands.ts'
export { checkWindowsSessionFolder } from './windows/session-folder.ts'
export { ForgetError, forgetWindowsFolder } from './windows/forget.ts'
export type { ForgetOutcome } from './windows/forget.ts'
export { judgeWindowsSecurity, useWindowsSecurity, windowsSecurityReader } from './file-access.ts'
export { useWindowsSecurityOf } from './agent/plan.ts'
export { isTrustedWindowsPath, windowsGitFolders } from './checkpoints/git.ts'
export { killTree } from './agent/processes.ts'
export { WINDOWS_COMMAND_NAME } from './paths.ts'
export type { WindowsRunnerOptions, WindowsSandboxAccount } from './windows/runner.ts'
