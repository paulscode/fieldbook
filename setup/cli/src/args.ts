// Reading the command line: words, and `--name` or `--name value` options. Nothing is guessed: an option a command
// does not take is an error, so that a typo is not silently ignored.

/** The command line was not understood. Exit code 2. */
export class UsageError extends Error {
  override name = 'UsageError'
}

export interface ParsedArgs {
  /** The words that are not options, in order. */
  readonly words: readonly string[]
  /** Options that take no value, by name, set when given. */
  readonly flags: ReadonlySet<string>
  /** Options that take a value. */
  readonly values: ReadonlyMap<string, string>
}

/**
 * @param argv - the arguments after the command's words.
 * @param flags - the options without a value this command takes.
 * @param valued - the options with a value (`--cwd DIR` or `--cwd=DIR`).
 * @throws UsageError for an option not among them, or one with its value missing.
 */
export function parseArgs(argv: readonly string[], flags: readonly string[] = [], valued: readonly string[] = []): ParsedArgs {
  const words: string[] = []
  const given = new Set<string>()
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--') {
      words.push(...argv.slice(index + 1))
      break
    }
    if (!arg.startsWith('-') || arg === '-') {
      words.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const name = (equals === -1 ? arg : arg.slice(0, equals)).replace(/^--?/, '')
    if (flags.includes(name) && equals === -1) {
      given.add(name)
      continue
    }
    if (valued.includes(name)) {
      const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
      if (value === undefined || value === '' || (equals === -1 && value.startsWith('--'))) throw new UsageError(`--${name} needs a value.`)
      values.set(name, value)
      if (equals === -1) index += 1
      continue
    }
    throw new UsageError(`${arg.slice(0, 40)} is not an option of this command.`)
  }
  return { words, flags: given, values }
}
