// "This session changed package.json, which this command runs." An approved command runs the project's scripts as
// they are now, whoever wrote them: so the approval card names the files this session changed that the command will
// run. The rules are by the program the command starts; they are a reading of the command line, not a proof, and
// they err on the side of naming a file.
import { basename } from 'node:path'

interface Rule {
  /** A program at the start of a command, or after `&&`, `;`, `|`, `sudo`, `env`, `npx`, … */
  readonly programs: RegExp
  /** The files it runs, by name. */
  readonly files: RegExp
}

const TEST_FILES = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|(^|\/)conftest\.py$/
const TEST_CONFIG = /(^|\/)(vitest|jest|playwright|karma|cypress)\.config\.[cm]?[jt]s$|(^|\/)\.mocharc(\.[a-z]+)?$|(^|\/)(pytest\.ini|tox\.ini|noxfile\.py|setup\.cfg)$/
/**
 * What git runs: its hooks, and what its configuration names (`core.fsmonitor` and `core.hooksPath`, aliases,
 * filters and diff drivers, which `.gitattributes` and `.gitmodules` bring in); and the hook managers it runs through
 * them (husky, pre-commit, lefthook, lint-staged), with their configuration, some of it in package.json.
 */
const GIT_FILES =
  /(^|\/)\.git\/(config|hooks\/[^/]+)$|(^|\/)\.(husky|githooks)\/.+$|(^|\/)\.git(attributes|modules)$|(^|\/)\.pre-commit-(config|hooks)\.ya?ml$|(^|\/)\.?lefthook(-local)?\.ya?ml$|(^|\/)(\.lintstagedrc[^/]*|lint-staged\.config\.[cm]?[jt]s)$|(^|\/)package\.json$/

/** What .NET's builds run: project, solution and MSBuild files, and the SDK, tool and package sources they use. */
const DOTNET_FILES =
  /\.(csproj|fsproj|vbproj|vcxproj|proj|sln|slnx|props|targets|nuspec)$|(^|\/)(Directory\.Build\.rsp|Directory\.Packages\.props|global\.json|nuget\.config|packages\.config|dotnet-tools\.json)$/i
/**
 * .NET's tests: in a folder named for them (`tests/`) or a project so named (`App.Tests/`, `App_Specs/`), or a file so
 * named (`CalcTests.cs`); not any folder whose name ends so (`latest/`).
 */
const DOTNET_TEST_FILES = /(^|\/)([^/]*[._-])?([Tt]ests?|[Ss]pecs?)\/|(^|\/|[a-z0-9_])(Tests?|Specs?)\.(cs|fs|vb)$/

const RULES: readonly Rule[] = [
  // npm, yarn, pnpm and bun run the scripts of package.json (install runs the lifecycle scripts).
  { programs: /^(npm|npx|yarn|pnpm|pnpx|bun|bunx|corepack)$/, files: /(^|\/)(package\.json|\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs)$/ },
  // Python's installers build and run the project's own packaging.
  { programs: /^(pip|pip3|uv|poetry|pipenv|pdm|hatch)$/, files: /(^|\/)(setup\.py|setup\.cfg|pyproject\.toml|requirements[^/]*\.txt|Pipfile)$/ },
  { programs: /^(make|gmake)$/, files: /(^|\/)(GNUmakefile|[Mm]akefile|[^/]+\.mk)$/ },
  { programs: /^cargo$/, files: /(^|\/)(Cargo\.toml|build\.rs|\.cargo\/config(\.toml)?)$/ },
  { programs: /^go$/, files: /(^|\/)go\.(mod|sum)$|_test\.go$/ },
  { programs: /^(gradle|gradlew|\.\/gradlew)$/, files: /\.gradle(\.kts)?$|(^|\/)gradle\.properties$/ },
  { programs: /^(mvn|mvnw|\.\/mvnw)$/, files: /(^|\/)pom\.xml$/ },
  { programs: /^(docker|podman)$/, files: /(^|\/)(Dockerfile|Containerfile|[^/]*compose[^/]*\.ya?ml)$/ },
  { programs: /^(cmake|ctest)$/, files: /(^|\/)CMakeLists\.txt$|\.cmake$/ },
  { programs: /^(just)$/, files: /(^|\/)[Jj]ustfile$/ },
  { programs: /^(rake|bundle)$/, files: /(^|\/)(Rakefile|Gemfile)$|\.gemspec$/ },
  // .NET: every command of dotnet's that builds evaluates the project's MSBuild files, which run tasks and targets of
  // their own; NuGet's restore does too, and its configuration names where packages (with their build files) come from.
  { programs: /^(dotnet|msbuild|nuget)$/, files: DOTNET_FILES },
  { programs: /^vcpkg$/, files: /(^|\/)(vcpkg(-configuration)?\.json|portfile\.cmake)$|\.cmake$|(^|\/)(ports|overlay-ports|triplets)\// },
  // deno runs its tasks (deno.json, and package.json's scripts) and its own tests.
  { programs: /^deno$/, files: /(^|\/)(deno\.jsonc?|package\.json|import_map\.json)$/ },
  { programs: /^composer$/, files: /(^|\/)composer\.json$/ },
  { programs: /^(mix|iex)$/, files: /(^|\/)mix\.exs$|(^|\/)config\/[^/]+\.exs$/ },
  { programs: /^(sbt|sbtn)$/, files: /\.sbt$|(^|\/)project\/[^/]+\.(scala|sbt)$/ },
  { programs: /^(swift)$/, files: /(^|\/)Package(@swift-[^/]+)?\.swift$|(^|\/)Plugins\// },
  { programs: /^(xcodebuild)$/, files: /\.pbxproj$|\.xcconfig$|\.xcscheme$|(^|\/)Package\.swift$/ },
  { programs: /^(bazel|bazelisk)$/, files: /(^|\/)(BUILD|BUILD\.bazel|WORKSPACE|WORKSPACE\.bazel|WORKSPACE\.bzlmod|MODULE\.bazel|\.bazelrc)$|\.bzl$/ },
  { programs: /^(meson|ninja)$/, files: /(^|\/)(meson\.build|meson_options\.txt|meson\.options|build\.ninja)$/ },
  { programs: /^(ant)$/, files: /(^|\/)build\.xml$/ },
  { programs: /^(lein)$/, files: /(^|\/)project\.clj$/ },
  { programs: /^(cabal|stack)$/, files: /\.cabal$|(^|\/)(Setup\.l?hs|stack\.yaml|package\.yaml|cabal\.project(\.local)?)$/ },
  { programs: /^(rebar3)$/, files: /(^|\/)rebar\.config(\.script)?$/ },
  { programs: /^(task)$/, files: /(^|\/)Taskfile(\.dist)?\.ya?ml$/ },
  // Monorepo runners run package.json's scripts, by their own configuration.
  { programs: /^(turbo|nx|lerna)$/, files: /(^|\/)(package\.json|turbo\.json|nx\.json|project\.json|lerna\.json)$/ },
  // Test runners run the tests and their configuration; package managers run them through a test script.
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox|ctest)$/, files: TEST_FILES },
  { programs: /^(npm|yarn|pnpm|bun|npx|vitest|jest|mocha|playwright|pytest|py\.test|tox|nox)$/, files: TEST_CONFIG },
  { programs: /^(go|cargo|deno)$/, files: TEST_FILES },
  { programs: /^(dotnet|vstest\.console)$/, files: DOTNET_TEST_FILES },
  { programs: /^(phpunit|pest|composer)$/, files: /(^|\/)(tests?)\/|Test\.php$|(^|\/)phpunit\.xml(\.dist)?$/ },
  { programs: /^(mix)$/, files: /_test\.exs$|(^|\/)test_helper\.exs$/ },
  { programs: /^(git|pre-commit|husky|lefthook|lint-staged)$/, files: GIT_FILES },
]

/**
 * Words that start another program rather than being one (prefixes, and the shell's own keywords), with the options
 * of each that take a value of their own (`sudo -u me make`, `nice -n 5 make`).
 */
const PREFIXES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--chdir'],
    doas: ['-u', '-C'],
    env: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'],
    exec: ['-a'],
    time: ['-f', '-o', '--format', '--output'],
    nice: ['-n', '--adjustment'],
    nohup: [],
    command: [],
    builtin: [],
    xargs: ['-n', '-I', '-L', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file'],
    timeout: ['-s', '-k', '--signal', '--kill-after'],
    stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
    ionice: ['-c', '-n', '-p'],
    chrt: [],
    if: [],
    then: [],
    else: [],
    elif: [],
    do: [],
    while: [],
    until: [],
    '!': [],
  }).map(([word, options]) => [word, new Set(options)]),
)

/** Shells, whose `-c` takes a command line of its own. */
const SHELLS = /^(sh|bash|zsh|dash|ksh|mksh|ash|fish)$/

/** The shell a command line is written for: dsh's bash tool, or its pwsh tool (Windows). */
export type CommandShell = 'bash' | 'pwsh'

/** PowerShell's words before a program: `.` (dot-sourcing a script; `&`, its call operator, splits) and keywords. */
const POWERSHELL_PREFIXES: ReadonlySet<string> = new Set(['.', 'if', 'else', 'elseif', 'foreach', 'while', 'do', 'try', 'finally'])

/** PowerShell's own shells: `-c` and `-Command` (or a prefix of it) take a command line. */
const POWERSHELL_SHELLS = /^(pwsh|powershell)$/
/** PowerShell's eval: `iex`, `Invoke-Expression`. */
const POWERSHELL_EVAL = /^(iex|invoke-expression)$/
/** Starting a program by name: Start-Process (or start, saps), whose -FilePath is the program. */
const POWERSHELL_START = /^(start-process|start|saps)$/
/**
 * PowerShell cmdlets/aliases and Windows programs whose dynamic command resolution or indirect dispatch cannot be
 * statically bounded: WMI's and CIM's process creation, scheduled tasks and jobs, event actions, compiled code
 * (Add-Type), terminals and launchers that take a command line of their own (wt, conhost, runas, forfiles), and what
 * opens a file by its type (explorer, rundll32, mshta).
 */
const POWERSHELL_UNRESOLVED =
  /^(get-command|gcm|invoke-expression|iex|invoke-command|icm|invoke-item|ii|start-job|sajb|start-threadjob|invoke-wmimethod|iwmi|invoke-cimmethod|wmic|schtasks|at|register-scheduledtask|set-scheduledtask|new-scheduledtaskaction|start-scheduledtask|register-scheduledjob|register-objectevent|register-engineevent|register-wmievent|add-type|new-service|wt|wtd|conhost|openconsole|runas|psexec|psexec64|forfiles|explorer|rundll32|mshta)$/
/** POSIX shells on Windows (Git Bash's, WSL's `bash.exe`): `-c` takes a command line, read as bash's. */
const POSIX_SHELLS_ON_WINDOWS = /^(bash|sh|zsh|dash)$/
/** Start-Process's own options that take a value, by the names PowerShell takes a prefix of. */
const START_PROCESS_VALUED = ['argumentlist', 'args', 'credential', 'workingdirectory', 'redirectstandarderror', 'redirectstandardinput', 'redirectstandardoutput', 'verb', 'windowstyle', 'environment']
const START_PROCESS_SWITCHES = ['wait', 'passthru', 'nonewwindow', 'loaduserprofile', 'usenewenvironment']
/** wsl's options that take a value; `-e`, `--exec` and `--` end its options. */
const WSL_VALUED = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--distribution-id'])

/** Whether a word is one of Start-Process's own options that takes a value (`-WorkingDirectory C:\x`). */
function isStartProcessValued(word: string): boolean {
  if (!/^-[a-z]+$/i.test(word)) return false
  const prefix = word.slice(1).toLowerCase()
  if (START_PROCESS_SWITCHES.some((name) => name.startsWith(prefix))) return false
  return START_PROCESS_VALUED.some((name) => name.startsWith(prefix))
}
/** `-FilePath`, or any prefix PowerShell accepts for it, or its alias `-Path`. */
const POWERSHELL_FILEPATH = /^-(f|fi|fil|file|filep|filepa|filepat|filepath|path)$/i
/** `-File`, or any prefix PowerShell accepts for it (on pwsh / powershell). */
const POWERSHELL_FILE_FLAG = /^-(f|fi|fil|file)$/i
/** `-Command`, or any prefix PowerShell accepts for it (on pwsh / powershell). */
const POWERSHELL_COMMAND_FLAG = /^-(c|co|com|comm|comma|comman|command)$/i

/**
 * The programs a command line starts: the first word of each part, past `cd …`, assignments, prefixes and the
 * shell's keywords; and those of the command lines it hands on (`bash -c "…"`, `eval "…"`; in PowerShell `pwsh -c`,
 * `cmd /c`, `iex`, `Start-Process`). In bash, quotes are not followed: a quoted `;` splits too, which can only find
 * more. In PowerShell (and the cmd lines it hands on) they are: what is in quotes is a program's data, read again where
 * a program runs it (`pwsh -c '…'`, `cmd /c "…"`, `iex '…'`).
 * In PowerShell, names are compared without case and without `.exe`, `.cmd`, `.bat` or `.com` (`npm.cmd` is npm).
 */
export function programsOf(command: string, depth = 0, shell: CommandShell = 'bash'): string[] {
  if (shell === 'pwsh') return powershellProgramsOf(command, depth)
  const programs: string[] = []
  for (const part of command.split(/&&|\|\||[;|&\n(){}]|\$\(|`/)) {
    const words = part
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/^['"]+|['"]+$/g, ''))
      .filter((word) => word !== '')
    let index = 0
    let prefix: string | undefined
    while (index < words.length) {
      // A backslash before a word only stops an alias from being used: `\git` runs git.
      const word = (words[index] ?? '').replace(/^\\/, '')
      const options = PREFIXES.get(word)
      if (options !== undefined) {
        prefix = word
        index += 1
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        index += 1
        continue
      }
      if (/^-/.test(word)) {
        // An option of the prefix that takes a value: the value goes with it (`-n 5`, `-u me`).
        index += prefix !== undefined && PREFIXES.get(prefix)?.has(word) === true ? 2 : 1
        continue
      }
      // timeout's duration comes before the program.
      if (prefix === 'timeout' && /^\d/.test(word)) {
        index += 1
        prefix = undefined
        continue
      }
      break
    }
    const program = words[index]?.replace(/^\\/, '')
    if (program === undefined || program === 'cd' || program === 'fi' || program === 'done' || program === 'esac') continue
    const name = basename(program)
    programs.push(name)
    // `python -m pip`, `python -m pytest`: the module is the program.
    if (/^python[0-9.]*$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) programs.push(words[index + 2] ?? '')
    if (depth >= 3) continue
    // A command line handed on: what `bash -c` and `eval` run.
    if (name === 'eval') programs.push(...programsOf(words.slice(index + 1).join(' '), depth + 1))
    if (SHELLS.test(name)) {
      const flag = words.findIndex((word, at) => at > index && /^-[A-Za-z]*c[A-Za-z]*$/.test(word))
      if (flag !== -1) programs.push(...programsOf(words.slice(flag + 1).join(' '), depth + 1))
    }
  }
  return programs
}

/** A program's name as PowerShell finds it: its last part, without case, without the extensions Windows runs. */
function powershellName(program: string): string {
  return basename(program.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com)$/, '')
}

/**
 * A path as PowerShell's command line and a changed file are compared: `/` for `\`, without case, without a leading
 * `./`, and without the extension Windows (or PowerShell) adds when the program is named without it.
 */
function powershellWritten(path: string): string {
  return path
    .replace(/\\/g, '/')
    .toLowerCase()
    .replace(/^(\.\/)+/, '')
    .replace(/\.(ps1|bat|cmd|exe|com)$/, '')
}

/** What a PowerShell command line starts: the programs' names, the programs as written, and whether any target is unresolved. */
interface PowerShellRuns {
  readonly names: string[]
  readonly written: string[]
  /**
   * Encoded commands (`-EncodedCommand`), dynamic command resolution (`Get-Command`, variable/subexpression `-FilePath`
   * or `&`/`.` targets), `Invoke-Expression`, or reflective dispatch whose target cannot be determined statically.
   */
  unresolved: boolean
}

/** `-EncodedCommand`, or any prefix PowerShell takes for it (`-e`, `-ec`, `-enc`, …). */
const ENCODED = /^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i

/** Whether a single PowerShell word depends on runtime resolution (variable, splatting, or backtick escape). */
function isDynamicPowerShellWord(word: string): boolean {
  return word === '' || word.includes('$') || word.includes('`') || /^@[A-Za-z_]/.test(word)
}

/** The most of a command line read (16 KB): past it, every changed file is named (and nothing slow is tried). */
export const MAX_COMMAND_READ = 16 * 1024

/**
 * How each character of a PowerShell (or cmd) command line is read: `c` code, `d` a quote's delimiter, `q` quoted text.
 * PowerShell: '…' is literal; "…" is text but for `$(…)` in it, which is code (its own quotes in turn), and a backtick
 * escapes the next character. cmd: only "…", and `^` escapes the next character. A quote left open runs to the end.
 */
function readModes(text: string, dialect: 'pwsh' | 'cmd'): string {
  return scanModes(text, dialect).modes
}

/** PowerShell's single quotes (' and the typographic ‘ ’ ‚ ‛, any of which closes any) and double quotes (" “ ” „). */
const SINGLE_QUOTES = "'‘’‚‛"
const DOUBLE_QUOTES = '"“”„'

/** A here-string's header past its `@'`/`@"`: blanks, then the line's end (sticky: read where it is set). */
const HERE_HEADER = /[ \t]*\r?\n/y

/** Whether a character (one, never none: `''` is in every string) is one of these. */
function oneOf(set: string, char: string | undefined): boolean {
  return char !== undefined && char.length === 1 && set.includes(char)
}

/**
 * readModes, and whether every quote was closed. PowerShell here-strings (`@'`/`@"` at a line's end, closed only by
 * `'@`/`"@` at a line's start) are quoted text; in `@"…"@`, as in "…", `$(…)` is code. A quote left open (or a
 * here-string) runs to the end, and the command line is then not clear (`closed` false).
 */
function scanModes(text: string, dialect: 'pwsh' | 'cmd'): { readonly modes: string; readonly closed: boolean } {
  const modes: string[] = []
  const pwsh = dialect === 'pwsh'
  const singles = pwsh ? SINGLE_QUOTES : ''
  const doubles = pwsh ? DOUBLE_QUOTES : '"'
  let mode: 'c' | 'sq' | 'dq' | 'hsq' | 'hdq' = 'c'
  // Where each `$(…)` inside "…" (or @"…"@) began: its `)` returns to that text.
  const returns: { readonly depth: number; readonly to: 'dq' | 'hdq' }[] = []
  let depth = 0
  const lineStart = (at: number): boolean => at === 0 || text[at - 1] === '\n'
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string
    if (mode === 'c') {
      // A here-string: @' or @" and nothing but blanks to the end of the line.
      if (pwsh && char === '@' && (oneOf(singles, text[at + 1]) || oneOf(doubles, text[at + 1]))) {
        // As many blanks as there are (pwsh takes any number): read where they are, never in a window.
        HERE_HEADER.lastIndex = at + 2
        if (HERE_HEADER.test(text)) {
          mode = oneOf(singles, text[at + 1]) ? 'hsq' : 'hdq'
          modes.push('d', 'd')
          at += 1
          continue
        }
      }
      if (oneOf(doubles, char) || oneOf(singles, char)) {
        mode = oneOf(doubles, char) ? 'dq' : 'sq'
        modes.push('d')
        continue
      }
      if ((char === '`' && pwsh) || (char === '^' && !pwsh)) {
        modes.push('c', 'c')
        at += 1
        continue
      }
      if (char === '(') depth += 1
      if (char === ')') {
        depth -= 1
        const back = returns[returns.length - 1]
        if (back !== undefined && back.depth === depth) {
          returns.pop()
          modes.push('c')
          mode = back.to
          continue
        }
      }
      modes.push('c')
      continue
    }
    if (mode === 'hsq' || mode === 'hdq') {
      const closing = mode === 'hsq' ? singles : doubles
      if (lineStart(at) && oneOf(closing, char) && text[at + 1] === '@') {
        modes.push('d', 'd')
        at += 1
        mode = 'c'
        continue
      }
      if (mode === 'hdq' && char === '`') {
        modes.push('q', 'q')
        at += 1
      } else if (mode === 'hdq' && char === '$' && text[at + 1] === '(') {
        modes.push('c', 'c')
        returns.push({ depth, to: 'hdq' })
        depth += 1
        at += 1
        mode = 'c'
      } else modes.push('q')
      continue
    }
    if (mode === 'sq') {
      // A quote doubled inside '…' is a quote.
      if (oneOf(singles, char) && oneOf(singles, text[at + 1])) {
        modes.push('q', 'q')
        at += 1
      } else if (oneOf(singles, char)) {
        modes.push('d')
        mode = 'c'
      } else modes.push('q')
      continue
    }
    if (char === '`' && pwsh) {
      modes.push('q', 'q')
      at += 1
    } else if (oneOf(doubles, char)) {
      modes.push('d')
      mode = 'c'
    } else if (char === '$' && text[at + 1] === '(' && pwsh) {
      // A subexpression in "…": code, run where the text is made.
      modes.push('c', 'c')
      returns.push({ depth, to: 'dq' })
      depth += 1
      at += 1
      mode = 'c'
    } else modes.push('q')
  }
  // PowerShell's stop-parsing token (--%): what follows it to the line's end is passed as it is, quotes not read.
  const stopParsing = pwsh && /(^|\s)--%(\s|$)/.test(modes.reduce((code, kind, at) => (kind === 'c' ? code + (text[at] ?? '') : `${code} `), ''))
  return { modes: modes.join('').slice(0, text.length), closed: mode === 'c' && returns.length === 0 && !stopParsing }
}

/**
 * The command line with what is in quotes blanked (`_`), but for `$` and the backtick in "…" (where a variable is put in
 * at run time): what is in quotes is data to the program given it, never code PowerShell runs; what a program runs of
 * it (pwsh -c '…', iex '…', cmd /c "…") is read again when that program is.
 */
function masked(text: string, modes: string): string {
  let out = ''
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] as string
    out += modes[at] === 'q' && char !== '$' && char !== '`' ? '_' : char
  }
  return out
}

/** The statements of a command line: split at its separators where they are code, never in quotes. */
function statements(text: string, modes: string, dialect: 'pwsh' | 'cmd'): string[] {
  const parts: string[] = []
  let start = 0
  const cut = (at: number, width: number): void => {
    parts.push(text.slice(start, at))
    start = at + width
  }
  for (let at = 0; at < text.length; at += 1) {
    if (modes[at] !== 'c') continue
    const pair = text.slice(at, at + 2)
    if (pair === '&&' || pair === '||' || (pair === '$(' && dialect === 'pwsh')) {
      cut(at, 2)
      at += 1
    } else if (/[;|&\n(){}]/.test(text[at] as string) && !(dialect === 'cmd' && text[at] === ';')) cut(at, 1)
  }
  parts.push(text.slice(start))
  return parts
}

/** A statement's words, split at spaces that are code: each as written, and without its quotes. */
function wordsOf(text: string, dialect: 'pwsh' | 'cmd'): { readonly text: string; readonly word: string }[] {
  const modes = readModes(text, dialect)
  const found: { text: string; word: string }[] = []
  let current = ''
  let bare = ''
  for (let at = 0; at <= text.length; at += 1) {
    const char = text[at]
    if (char === undefined || (modes[at] === 'c' && /\s/.test(char))) {
      if (current !== '') found.push({ text: current, word: bare })
      current = ''
      bare = ''
      continue
    }
    current += char
    if (modes[at] !== 'd') bare += char
  }
  return found.filter(({ word }) => word !== '')
}

/**
 * Each piped-into program's options: those that take a value (passed over with it), those that do not, and those
 * after which it runs something of its own instead of what it is given (a script, a command, code, a module).
 */
const PIPED_OPTIONS: readonly { readonly names: RegExp; readonly valued: RegExp; readonly switches: RegExp; readonly own: RegExp }[] = [
  {
    names: /^(pwsh|powershell)$/,
    valued: /^-(ex|ep|executionpolicy|v|version|w|windowstyle|config|configurationname|wd|workingdirectory|o|of|outputformat|if|inp|inputformat|psconsolefile|custompipename|settingsfile)$/i,
    switches: /^-(nop|noprofile|nol|nologo|noni|noninteractive|noe|noexit|sta|mta|l|login|nprl|noprofileloadtime|i|interactive)$/i,
    own: /^-(c|co|com|comm|comma|comman|command|f|fi|fil|file|e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i,
  },
  { names: /^(bash|sh|zsh|dash)$/, valued: /^(-o|\+o|--rcfile|--init-file)$/, switches: /^(-[eluvxfnhBCHPT]+|--login|--norc|--noprofile|--posix|--restricted|-r)$/, own: /^-[A-Za-z]*c[A-Za-z]*$/ },
  { names: /^wsl$/, valued: /^(-d|--distribution|-u|--user|--cd|--shell-type|--distribution-id)$/i, switches: /^$/, own: /^(-e|--exec|--)$/ },
  { names: /^(python[0-9.]*|py)$/, valued: /^-[XW]$/, switches: /^-([bBdEhiIOqsSuvVx]|OO|bb|-?[0-9.]+)$/, own: /^-[cm]$/ },
  { names: /^node$/, valued: /^(-r|--require|--import|--loader|--experimental-loader|--conditions|-C|--title|--env-file|--stack-size)$/, switches: /^--(no-warnings|no-deprecation|trace-warnings|enable-source-maps|expose-gc|experimental-[a-z-]+|max-old-space-size=\d+|inspect(-brk)?(=\S*)?)$/, own: /^(-e|-p|--eval|--print)$/ },
  { names: /^(ruby|perl|php)$/, valued: /^(-I|-r|-d)$/, switches: /^-[wWvq]$/, own: /^(-e|-E)$/ },
]

/**
 * What follows a pipe that runs what it is given: cmd always; another shell or interpreter unless it is given a script,
 * a command, code or a module of its own (`| python -m json.tool`, `| node script.js`, `| pwsh -File x.ps1`), past the
 * values of its options (`-ExecutionPolicy Bypass`, `wsl -d Ubuntu`, `python -X utf8`). An option it does not know is
 * taken to leave it reading what it is given.
 */
function runsWhatIsPiped(words: readonly string[]): boolean {
  const [program, ...rest] = words
  if (program === undefined) return false
  const name = powershellName(program)
  if (name === 'cmd') return true
  const options = PIPED_OPTIONS.find((each) => each.names.test(name))
  if (options === undefined) return false
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] as string
    if (word === '-') return true
    // wsl hands what is piped to the command it runs (its default shell where none is given): that one decides.
    if (name === 'wsl' && (options.own.test(word) || !/^[-+]/.test(word))) {
      const command = options.own.test(word) ? rest.slice(at + 1) : rest.slice(at)
      return command.length === 0 || runsWhatIsPiped(command)
    }
    if (options.own.test(word)) {
      // `pwsh -Command -` (or wsl/bash's command line `-`) reads it after all.
      return rest[at + 1] === undefined || rest[at + 1] === '-'
    }
    if (options.valued.test(word)) {
      at += 1
      continue
    }
    if (options.switches.test(word)) continue
    // An option it does not know: it may well read what it is given.
    if (/^[-+]/.test(word)) return true
    // A script (or, for wsl, a command of its own), which reads what it is given as data.
    return false
  }
  return true
}

/**
 * Detect PowerShell dynamic dispatch forms in a command line's masked text (what is in quotes is blanked): call operator
 * `&` (not `&&`) or dot-sourcing `.` with a variable/subexpression/splat/backtick target, Start-Process with anything
 * worked out at run time in its line, reflective `.NET`/`$ExecutionContext`/`.Invoke(...)` execution, the types and
 * objects that start processes, and commands piped into a shell or interpreter that runs them. Linear in the text:
 * every pattern is bounded or anchored to one statement.
 */
function hasDynamicPowerShellDispatch(command: string, dialect: 'pwsh' | 'cmd' = 'pwsh'): boolean {
  const modes = readModes(command, dialect)
  const text = masked(command, modes)
  const lower = text.toLowerCase()
  // Call operator `&` (never `&&`) followed by a subexpression, variable, splat, or interpolated/backtick-escaped token.
  if (/(?<!&)&(?!&)\s*(?:\(|\$\(|\$|@|['"][^'"]{0,1024}[$`]|[^\s;|&()'"]{0,1024}[$`])/.test(text)) return true
  // Dot-sourcing `.` at command position followed by a dynamic target.
  if (/(?:^|[;|&({\n=])\s*\.\s+(?:\(|\$\(|\$|@|['"][^'"]{0,1024}[$`]|[^\s;|&()'"]{0,1024}[$`])/.test(text)) return true
  for (const segment of lower.split(/[;|&\n]/)) {
    // Start-Process (start, saps) with anything worked out at run time in its line: a variable, a subexpression, a
    // splat, a backtick (`-FilePath $exe`, `-ArgumentList (…)`, `Start-Process @params`).
    const started = /^[\s({]*(?:\$[\w:]+\s*=\s*)?(?:start-process|start|saps)\s/.exec(segment)
    if (started !== null && /[($@`]/.test(segment.slice(started[0].length))) return true
    // New-Object of a process, WMI, COM shell, activator or task scheduler type.
    const made = segment.indexOf('new-object')
    if (made !== -1 && /-com|process|wmi|managementclass|shell|activator|schedul/.test(segment.slice(made))) return true
  }
  // Reflective process/scriptblock creation and execution: a static `::Start(` or `::Create(`, and a method on any
  // object that starts or runs something (`$p.Start()` on a Diagnostics.Process, `([wmiclass]'Win32_Process').Create(…)`,
  // a COM shell's `.Run(`, `.ShellExecute(`, `.Exec(`).
  if (/::\s*(?:start|create)\s*\(/.test(lower)) return true
  if (/\.\s*(?:start|create|run|shellexecute|exec|execute)\s*\(/.test(lower)) return true
  if (/\$executioncontext\b|\.invoke(?:script|command|withcontext)?\s*\(/.test(lower)) return true
  // The types that start processes, as types (`[Diagnostics.Process]`, `[wmiclass]`), and COM shells by name.
  if (/\[\s*(?:system\.)?diagnostics\.process(?:startinfo)?\s*\]|\[\s*wmi(?:class|searcher)?\s*\]|\[\s*(?:system\.)?activator\s*\]|\bwscript\.shell\b|\bshell\.application\b|\bschedule\.service\b/.test(lower)) return true
  // Commands piped into a shell or an interpreter, which reads them as its own.
  let offset = 0
  for (const [index, segment] of text.split(/(?<!\|)\|(?!\|)/).entries()) {
    const from = offset
    offset += segment.length + 1
    if (index === 0) continue
    const end = segment.search(/[;&|\n)}]/)
    const piped = command.slice(from, end === -1 ? from + segment.length : from + end)
    if (runsWhatIsPiped(wordsOf(piped.trim().replace(/^&\s*/, ''), dialect).map(({ word }) => word))) return true
  }
  return false
}

/** programsOf, for PowerShell's command lines. */
function powershellProgramsOf(command: string, depth: number): string[] {
  return powershellRuns(command, depth).names
}

/**
 * What a PowerShell command line runs (`dialect` `cmd`: a command line cmd.exe reads, handed on by `cmd /c`, where
 * `start` is cmd's own, `call` and `@` come before a program, and `^`, `%x%` and `!x!` change it at run time).
 */
function powershellRuns(command: string, depth: number, into: PowerShellRuns = { names: [], written: [], unresolved: false }, dialect: 'pwsh' | 'cmd' = 'pwsh'): PowerShellRuns {
  const { names, written } = into
  if (hasDynamicPowerShellDispatch(command, dialect)) into.unresolved = true
  // Quotes (or a here-string) left open: what is code and what is text cannot be told.
  if (!scanModes(command, dialect).closed) into.unresolved = true
  if (dialect === 'cmd' && /\^|%[^%\s]+%|![^!\s]+!/.test(command)) into.unresolved = true
  const add = (program: string): string => {
    const name = powershellName(program)
    names.push(name)
    written.push(powershellWritten(program))
    return name
  }
  // A command line handed on, read in turn; past the deepest level read, its program alone, and what else is in it
  // not known.
  const handOn = (inner: string, innerDialect: 'pwsh' | 'cmd' = 'pwsh'): void => {
    if (depth < 3) powershellRuns(inner, depth + 1, into, innerDialect)
    else {
      into.unresolved = true
      const first = inner.split(/\s+/)[0]
      if (first !== undefined && first !== '') add(first)
    }
  }
  // PowerShell's separators: ; | && || newlines, script blocks and subexpressions (`$(…)` in "…" too), where they are
  // code; `&` is its call operator. cmd's: & && | || newlines and parentheses. Never in quotes.
  for (const part of statements(command, readModes(command, dialect), dialect)) {
    // Each word, and the word as written (with its quotes: cmd's `start "title"`).
    const raw = wordsOf(
      part
        .trim()
        // An assignment's `=`, spaced or not (`$x=npm`, `$x = npm`), stands apart.
        .replace(/^(\$[A-Za-z_][A-Za-z0-9_:]*)\s*=\s*/, '$1 = '),
      dialect,
    )
    const words = raw.map(({ word }) => word)
    let index = 0
    while (index < words.length) {
      const word = (words[index] ?? '').toLowerCase()
      if (POWERSHELL_PREFIXES.has(word) || (dialect === 'cmd' && word === 'call')) {
        index += 1
        // cmd's if: `if [/i] [not] exist|defined|errorlevel X …`, `if a==b …`, `if a equ b …`: past its condition.
        if (dialect === 'cmd' && word === 'if') {
          while (/^(\/i|not)$/i.test(words[index] ?? '')) index += 1
          const condition = (words[index] ?? '').toLowerCase()
          if (/^(exist|defined|errorlevel|cmdextversion)$/.test(condition)) index += 2
          else if (/^(==|equ|neq|lss|leq|gtr|geq)$/i.test(words[index + 1] ?? '')) index += 3
          else if (condition.includes('==')) index += 1
        }
        continue
      }
      // An assignment's left side (`$x = …`): what follows is the program.
      if (/^\$[A-Za-z_][A-Za-z0-9_:]*$/.test(word) && words[index + 1] === '=') {
        index += 2
        continue
      }
      break
    }
    // cmd's `@` before a program only keeps it from being echoed.
    const program = dialect === 'cmd' ? words[index]?.replace(/^@/, '') : words[index]
    if (program === undefined || program === '') continue
    if (program.includes('`')) into.unresolved = true
    const name = powershellName(program)
    if (name === 'cd' || name === 'set-location' || name === 'sl' || name === 'pushd' || name === 'push-location' || name === 'chdir') continue
    add(program)
    if (POWERSHELL_UNRESOLVED.test(name)) into.unresolved = true
    if (/^python[0-9.]*$|^py$/.test(name) && words[index + 1] === '-m' && words[index + 2] !== undefined) names.push(words[index + 2] ?? '')
    const rest = words.slice(index + 1)
    if (POWERSHELL_SHELLS.test(name) && rest.some((word) => ENCODED.test(word))) into.unresolved = true
    if (dialect === 'cmd' && name === 'start') {
      // cmd's start: its options (`/b`, `/wait`, `/d <folder>`), then a window title if the next word is quoted (or a
      // program whose path has spaces: which of the two cannot be told), then the program and its arguments.
      let at = 0
      while (at < rest.length && /^\//.test(rest[at] ?? '')) at += /^\/(d|node|affinity)$/i.test(rest[at] ?? '') ? 2 : 1
      const first = raw[index + 1 + at]
      if (first === undefined || /^"/.test(first.text)) into.unresolved = true
      else handOn(rest.slice(at).join(' '), 'cmd')
    } else if (POWERSHELL_START.test(name)) {
      // Start-Process: its -FilePath (or first positional word, past its own options and their values), started with
      // its -ArgumentList (or second positional word), read as a command line of its own: `Start-Process cmd.exe
      // -ArgumentList "/c npm install"` runs npm. The arguments are taken as every other word, quotes and commas
      // dropped (`-ArgumentList '-File','x.ps1'`): Start-Process's own switches among them can only find more.
      const named = rest.findIndex((word) => POWERSHELL_FILEPATH.test(word))
      const splatted = rest.some((word) => /^@[A-Za-z_]/.test(word))
      let startedAt = named !== -1 ? named + 1 : -1
      for (let at = 0; named === -1 && at < rest.length; at += 1) {
        const word = rest[at] ?? ''
        if (isStartProcessValued(word)) at += 1
        else if (!/^-/.test(word)) {
          startedAt = at
          break
        }
      }
      const started = rest[startedAt]
      if (splatted || started === undefined || /^-/.test(started) || isDynamicPowerShellWord(started)) {
        into.unresolved = true
      } else {
        // The -ArgumentList option itself is Start-Process's, not the program's (`saps wsl -Args 'npm install'`).
        const listed = rest.findIndex((word, at) => at !== startedAt && /^-a[a-z]*$/i.test(word) && ['argumentlist', 'args'].some((option) => option.startsWith(word.slice(1).toLowerCase())))
        const others = rest.filter((_, at) => at !== startedAt && at !== named && at !== listed)
        if (others.some(isDynamicPowerShellWord)) into.unresolved = true
        const args = others
          .join(' ')
          .replace(/['",]/g, ' ')
          .trim()
        if (args === '') add(started)
        // A program path with spaces stays one word (`"C:\Program Files\nodejs\npm.cmd"`).
        else handOn(`${/\s/.test(started) ? `"${started}"` : started} ${args}`)
      }
    }
    if (depth >= 3) continue
    if (POWERSHELL_EVAL.test(name)) powershellRuns(rest.filter((word) => !/^-/.test(word)).join(' '), depth + 1, into)
    if (POWERSHELL_SHELLS.test(name)) {
      const flag = rest.findIndex((word) => POWERSHELL_COMMAND_FLAG.test(word))
      if (flag !== -1) {
        const inner = rest.slice(flag + 1)
        if (inner.length === 0 || inner.some(isDynamicPowerShellWord)) into.unresolved = true
        powershellRuns(inner.join(' '), depth + 1, into)
      }
      const fileFlag = rest.findIndex((word) => POWERSHELL_FILE_FLAG.test(word))
      if (fileFlag !== -1) {
        const fileArg = rest[fileFlag + 1]
        if (fileArg === undefined || /^-/.test(fileArg) || isDynamicPowerShellWord(fileArg)) into.unresolved = true
        else add(fileArg)
      }
    }
    if (name === 'cmd') {
      // Its switches, each `/x` (also run together: `/s/c`); `/c`, `/k` or `/r` takes the rest of the line, also written
      // against it (`/c"npm install"`). Delayed expansion (`/v`) changes the line at run time.
      let flag = -1
      let glued = ''
      for (let at = 0; at < rest.length && flag === -1; at += 1) {
        // (Start-Process's own options may come first in a line handed on from it: passed over.)
        const text = raw[index + 1 + at]?.text ?? ''
        if (!text.startsWith('/')) continue
        const switches = text.split('/').slice(1)
        const taking = switches.findIndex((one) => /^[ckr]/i.test(one))
        if (switches.slice(0, taking === -1 ? undefined : taking).some((one) => /^v(:on)?$/i.test(one))) into.unresolved = true
        if (taking !== -1) {
          flag = at
          glued = switches.slice(taking).join('/').slice(1)
        }
      }
      if (flag !== -1) {
        const after = raw.slice(index + 2 + flag).map(({ text }) => text)
        // Handed on as written, quotes kept (cmd's `start "title"` is told by them), but for one pair around the whole
        // line, which cmd takes off (`cmd /c "cd sub && npm i"`).
        let innerText = [glued, ...after].join(' ').trim()
        // PowerShell's own quoting of these words (its typographic quotes too) is PowerShell's, not cmd's: what cmd is
        // given cannot be told exactly, so every changed file is named; read as if they were cmd's own quotes.
        if (new RegExp(`[${SINGLE_QUOTES.slice(1)}${DOUBLE_QUOTES.slice(1)}]`).test(innerText)) {
          into.unresolved = true
          innerText = innerText.replace(new RegExp(`[${DOUBLE_QUOTES.slice(1)}]`, 'g'), '"').replace(new RegExp(`[${SINGLE_QUOTES.slice(1)}]`, 'g'), '"')
        }
        if (/^".*"$/s.test(innerText) && innerText.length > 1) innerText = innerText.slice(1, -1)
        if (innerText === '' || isDynamicPowerShellWord(innerText) || /%[^%\s]+%/.test(innerText)) into.unresolved = true
        powershellRuns(innerText, depth + 1, into, 'cmd')
      }
    }
    if (name === 'wsl' || POSIX_SHELLS_ON_WINDOWS.test(name)) {
      // What WSL (or a POSIX shell) runs is read as bash reads it: `wsl npm install`, `wsl -e make`, `bash -c "…"`.
      let inner: string[] | undefined
      if (name === 'wsl') {
        for (let at = 0; at < rest.length; at += 1) {
          const word = rest[at] ?? ''
          if (WSL_VALUED.has(word.toLowerCase())) at += 1
          else if (/^(-e|--exec|--)$/i.test(word)) {
            inner = rest.slice(at + 1)
            break
          } else if (/^-/.test(word)) break
          else {
            inner = rest.slice(at)
            break
          }
        }
      } else {
        const flag = rest.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$/.test(word))
        if (flag !== -1) inner = rest.slice(flag + 1)
      }
      if (inner !== undefined) {
        if (inner.length === 0 || inner.some(isDynamicPowerShellWord)) into.unresolved = true
        for (const found of programsOf(inner.join(' '), depth + 1)) {
          names.push(powershellName(found))
          written.push(powershellWritten(found))
        }
      }
    }
  }
  return into
}

/** The rules, without case: for PowerShell's command lines (Windows' names have none). */
const RULES_ANY_CASE: readonly Rule[] = RULES.map((rule) => ({ programs: new RegExp(rule.programs.source, 'i'), files: new RegExp(rule.files.source, 'i') }))

/**
 * The files of `changed` that the command runs, by the rules above, or because the command names them (a script
 * run by path: `./build.sh`, `python tools/gen.py`; in PowerShell `& .\build.ps1`, `. .\env.ps1`, `.\build`).
 * PowerShell's are compared with either slash, without case, by whole path components, and a script named without its
 * extension counts (`.\build` runs build.ps1). Encoded commands (`pwsh -EncodedCommand`) and dynamic/unresolved
 * dispatch (`Get-Command`, `Invoke-Expression`, variable or subexpression `-FilePath` / `&` / `.` targets) cannot be
 * bounded statically: every changed file is named then.
 * @param changed - paths relative to the session's folder (or absolute ones), as the session's tools reported them.
 * @param shell - the shell the command is for.
 */
export function changedFilesItRuns(command: string, changed: Iterable<string>, shell: CommandShell = 'bash'): string[] {
  // A command line too long to read here (it is read on the extension's own thread): every changed file.
  if (command.length > MAX_COMMAND_READ) return [...new Set(changed)].sort()
  if (shell === 'pwsh') return powershellFilesItRuns(command, changed)
  const programs = programsOf(command)
  const found = new Set<string>()
  for (const path of changed) {
    const normal = path.replace(/^\.\//, '')
    const named = commandNames(command, normal)
    const byRule = RULES.some((rule) => programs.some((program) => rule.programs.test(program)) && rule.files.test(normal))
    if (named || byRule) found.add(path)
  }
  return [...found].sort()
}

/** changedFilesItRuns, for PowerShell's command lines. */
function powershellFilesItRuns(command: string, changed: Iterable<string>): string[] {
  const runs = powershellRuns(command, 0)
  const all = [...changed]
  if (runs.unresolved) return [...new Set(all)].sort()
  const line = command.replace(/\\/g, '/').toLowerCase()
  const found = new Set<string>()
  for (const path of all) {
    const normal = path.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
    const lower = normal.toLowerCase()
    const asWritten = runs.written.some((program) => program === powershellWritten(normal) || program.endsWith(`/${powershellWritten(normal)}`))
    const named = componentNames(line, lower)
    const byRule = RULES_ANY_CASE.some((rule) => runs.names.some((program) => rule.programs.test(program)) && rule.files.test(normal))
    if (asWritten || named || byRule) found.add(path)
  }
  return [...found].sort()
}

/** A path in a PowerShell command line by whole components: `.\data.ps1` does not name `a.ps1`. */
function componentNames(line: string, path: string): boolean {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const edge = `(^|[\\s/'"=(,;&|])`
  const end = `($|[\\s/'";|&),])`
  if (new RegExp(`${edge}${escape(path)}${end}`).test(line)) return true
  const name = basename(path)
  if (!/\.[A-Za-z0-9]+$/.test(name)) return false
  return new RegExp(`${edge}${escape(name)}${end}`).test(line)
}

/** Whether the command names the file: as written, or by its name alone when that is distinctive. */
function commandNames(command: string, path: string): boolean {
  if (command.includes(path)) return true
  const name = basename(path)
  if (!/\.[A-Za-z0-9]+$/.test(name)) return false
  return new RegExp(`(^|[\\s/'"=])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s'";|&)])`).test(command)
}
