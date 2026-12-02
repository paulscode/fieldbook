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
export { fieldbookPaths } from './paths.ts'
export type { FieldbookPaths, PathEnvironment } from './paths.ts'
export { shellQuote } from './shell.ts'
