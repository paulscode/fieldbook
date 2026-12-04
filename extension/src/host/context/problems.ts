// `@problems` and the quick fix (PLAN §4.7): the problems VS Code reports, as text for the message. Only problems in
// files of the session's folder, by their names; their messages are the language servers' own. The quick fix sends the
// one problem it is on and the lines around it, and nothing else of the file.
import { isAbsolute, relative, sep } from 'node:path'
import { showControls } from '../../shared/text.ts'

/** One problem, as VS Code reports it. Lines and columns are 1-based. */
export interface Problem {
  /** The file's absolute path. */
  readonly path: string
  readonly line: number
  readonly column: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  /** What reported it (`ts`, `eslint`), and its code, when it says. */
  readonly source: string | undefined
  readonly code: string | undefined
}

/** The most problems one chip carries, and the longest message of one, in characters. */
export const MAX_PROBLEMS = 100
const MAX_MESSAGE = 600
/** The longest line around a problem the quick fix sends, in characters. */
export const MAX_LINE = 400

/** The lines around a problem the quick fix sends, before and after it. */
export const AROUND = 3

/** The first line of what `@problems` sends: Fieldbook's own words, which reading a prompt back finds. */
export function problemsHeader(path: string | undefined): string {
  return path === undefined ? 'Problems VS Code reports in this folder:' : `Problems VS Code reports in ${path}:`
}

/** The first line of what the quick fix sends. */
export function problemHeader(path: string, line: number): string {
  return `A problem VS Code reports in ${path} at line ${line}, with the lines around it:`
}

export const PROBLEMS_HEADER = /^Problems VS Code reports in (?:this folder|(.+)):$/
export const PROBLEM_HEADER = /^A problem VS Code reports in (.+) at line (\d+), with the lines around it:$/

/** A file's path relative to the folder, when it is inside it by name; `undefined` otherwise. */
export function inFolder(path: string, folder: string): string | undefined {
  const inside = relative(folder, path)
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
  return inside.split(sep).join('/')
}

const ORDER: Readonly<Record<Problem['severity'], number>> = { error: 0, warning: 1, info: 2, hint: 3 }

/** One problem on one line: "src/retry.ts:40:3 error TS2322 (ts): Type 'string' is not …". */
function problemLine(problem: Problem, shownPath: string): string {
  const said = problem.message.replace(/\s+/g, ' ').trim()
  const cut = said.length > MAX_MESSAGE ? `${said.slice(0, MAX_MESSAGE - 1)}…` : said
  const who = [problem.code, problem.source === undefined ? undefined : `(${problem.source})`].filter((part) => part !== undefined).join(' ')
  return `- ${shownPath}:${problem.line}:${problem.column} ${problem.severity}${who === '' ? '' : ` ${who}`}: ${cut}`
}

/**
 * What `@problems` sends: the problems in the folder (or in one file of it), errors first, at most MAX_PROBLEMS, with
 * the number left out said. `undefined` when there are none to send.
 */
export function problemsText(problems: readonly Problem[], folder: string, path: string | undefined): { readonly text: string; readonly count: number } | undefined {
  const inside = problems
    .flatMap((problem) => {
      const shown = inFolder(problem.path, folder)
      return shown === undefined || (path !== undefined && shown !== path) ? [] : [{ problem, shown }]
    })
    .sort((a, b) => ORDER[a.problem.severity] - ORDER[b.problem.severity] || a.shown.localeCompare(b.shown) || a.problem.line - b.problem.line)
  if (inside.length === 0) return undefined
  const lines = inside.slice(0, MAX_PROBLEMS).map(({ problem, shown }) => problemLine(problem, shown))
  if (inside.length > MAX_PROBLEMS) lines.push(`(${inside.length - MAX_PROBLEMS} more not listed.)`)
  return { text: [problemsHeader(path), ...lines].join('\n'), count: inside.length }
}

/**
 * What the quick fix sends: the one problem, and its lines with AROUND before and after (numbered), in a fence.
 * @param lines - the file's lines from `first` on, as the editor has them.
 */
export function problemText(problem: Problem, shownPath: string, first: number, lines: readonly string[], language: string | undefined): string {
  // Each line cut at MAX_LINE characters: a minified file's one line is not sent whole.
  const numbered = lines.map((line, index) => `${String(first + index).padStart(4)}  ${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line}`).join('\n')
  let fence = '```'
  while (numbered.includes(fence)) fence += '`'
  return [problemHeader(shownPath, problem.line), problemLine(problem, shownPath), `${fence}${language ?? ''}`, numbered, fence].join('\n')
}

/** The lines the quick fix sends around a problem: from, to (1-based, inclusive, within the file). */
export function linesAround(line: number, lineCount: number): { readonly start: number; readonly end: number } {
  return { start: Math.max(1, line - AROUND), end: Math.min(Math.max(1, lineCount), line + AROUND) }
}

/** A problem's message, for a chip's tooltip: on one line, hidden characters named, cut short. */
export function problemLabel(problem: Problem): string {
  const said = showControls(problem.message.replace(/\s+/g, ' ').trim())
  return said.length > 120 ? `${said.slice(0, 119)}…` : said
}
