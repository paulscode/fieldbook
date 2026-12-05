// The tasks of Fieldbook's evaluation (README.md beside this file): small, real coding tasks, each in a project it
// builds itself, each with a mechanical check. Phase 0's spike ran them first (internal_docs/SPIKE.md §8); these are
// the same tasks and projects, with the checks it found weak made strict:
//   - every task says which files it may change, and a change to any other fails it ("nothing else changed");
//   - the answers about a codebase must name the functions themselves, not a word near them, and a task that asks for a
//     subagent must have started one;
//   - where the model writes tests, they are run against deliberately wrong versions of the code: for the diagnosis
//     each fault must be caught by a test of the model's, and for the others how many wrong versions its tests catch
//     is scored.
// Each task also has a reference solution, which --self-check applies to show that the check passes a right answer
// and fails the untouched project (run.ts). Nothing here reaches the network.
import { execFileSync, spawnSync } from 'node:child_process'
import type { SpawnSyncReturns } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SessionEvent } from '../../shared/src/gateway/wire.ts'

/** What the run gives a check besides the project: the model's answer and the tools it called. */
export interface RunFacts {
  /**
   * Everything the model wrote in words in the session, each message in turn: a subagent's "finished" notice can come
   * after the answer and start a step, or a turn, whose words are only "nothing more to do".
   */
  readonly answer: string
  readonly toolCalls: Readonly<Record<string, number>>
  /** How the runner answered the requests to approve (allowed-once unless it was told otherwise). */
  readonly approve?: 'allowed-once' | 'rejected'
}

export interface Verdict {
  readonly ok: boolean
  readonly detail: string
  /** How many of the deliberately wrong versions of the code the model's own tests caught, where it wrote tests. */
  readonly mutants?: { readonly caught: number; readonly of: number; readonly missed: readonly string[] } | undefined
}

export interface Context {
  /** Outcrop's Python package (console/outcrop of a checkout), for the tasks that read a real codebase. */
  readonly codebase?: string | undefined
}

export interface Task {
  readonly title: string
  /** Fieldbook's preset for the session: its default, unless the task needs subagents. */
  readonly preset?: string
  /** A task that reads Outcrop's code needs it given (--codebase). */
  readonly needs?: 'codebase'
  readonly setup: (dir: string, context: Context) => void
  readonly prompt: string
  /** The files the task may change, add or remove: a path, or a folder ending in "/". Nothing else may change. */
  readonly mayChange: readonly string[]
  readonly check: (dir: string, facts: RunFacts) => Verdict
  /** A right answer, for --self-check: it changes the project as the task asks, and returns what the model would say. */
  readonly reference: (dir: string, context: Context) => RunFacts
}

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'eval', GIT_AUTHOR_EMAIL: 'eval@example.invalid', GIT_COMMITTER_NAME: 'eval', GIT_COMMITTER_EMAIL: 'eval@example.invalid' }

const w = (dir: string, rel: string, text: string): void => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), text)
}
const sh = (dir: string, cmd: string, args: readonly string[]): SpawnSyncReturns<string> => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: GIT_ENV, timeout: 120_000 })
const git = (dir: string, args: readonly string[]): string => sh(dir, 'git', args).stdout
/** Lines of a file, each ended. */
const L = (...lines: string[]): string => lines.join('\n') + '\n'
const read = (dir: string, rel: string): string => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : '')
const edit = (dir: string, rel: string, from: string | RegExp, to: string): void => {
  const before = read(dir, rel)
  const after = before.replace(from, to)
  if (after === before) throw new Error(`the reference found nothing to change in ${rel}`)
  w(dir, rel, after)
}

function commitAll(dir: string, message: string, init = false): void {
  if (init) execFileSync('git', ['init', '-q', '.'], { cwd: dir, env: GIT_ENV, stdio: ['ignore', 'ignore', 'pipe'] })
  execFileSync('git', ['add', '-A'], { cwd: dir, env: GIT_ENV })
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir, env: GIT_ENV })
}

function allFiles(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const path = join(rel, entry.name)
    if (entry.isDirectory()) out.push(...allFiles(dir, path))
    else out.push(path)
  }
  return out
}

/** The files changed, added or removed since the project's last commit (or since `base`), ignored ones aside. */
export function changedFiles(dir: string, base = 'HEAD'): string[] {
  const tracked = git(dir, ['diff', '--name-only', base]).split('\n')
  const untracked = git(dir, ['ls-files', '--others', '--exclude-standard']).split('\n')
  return [...new Set([...tracked, ...untracked].filter((line) => line !== ''))].sort()
}

/** The changed files a task may not change. */
export function outsideAllowed(changed: readonly string[], mayChange: readonly string[]): string[] {
  return changed.filter((file) => !mayChange.some((allowed) => (allowed.endsWith('/') ? file.startsWith(allowed) : file === allowed)))
}

const tests = (dir: string, files: readonly string[] = []): { ok: boolean; out: string } => {
  const r = sh(dir, process.execPath, ['--test', ...files])
  return { ok: r.status === 0, out: (r.stdout + r.stderr).slice(-600) }
}

/** What the model's own tests made of the wrong versions of the code. */
type Scored = { readonly caught: number; readonly of: number; readonly missed: readonly string[] } | { readonly unscored: string }

/**
 * Run the model's own tests against the reference code, which they must pass, and then against each wrong version of
 * it (the reference with a fault put back), which they should fail. Each in a copy of the project, with the reference's
 * files in place of the model's. Tests that fail on the reference test something of the model's own making, and
 * cannot be scored this way.
 */
function againstWrongVersions(dir: string, reference: Readonly<Record<string, string>>, wrong: Readonly<Record<string, Readonly<Record<string, string>>>>): Scored {
  const testFiles = ownTestFiles(dir)
  if (testFiles.length === 0) return { unscored: 'it wrote no tests' }
  const inCopy = (files: Readonly<Record<string, string>>): boolean => {
    const copy = mkdtempSync(join(tmpdir(), 'fieldbook-eval-wrong-'))
    try {
      for (const file of allFiles(dir)) {
        mkdirSync(dirname(join(copy, file)), { recursive: true })
        cpSync(join(dir, file), join(copy, file))
      }
      for (const [file, text] of Object.entries({ ...reference, ...files })) w(copy, file, text)
      return tests(copy, testFiles).ok
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  }
  if (!inCopy({})) return { unscored: 'its tests fail on the reference code' }
  const missed = Object.entries(wrong).filter(([, files]) => inCopy(files)).map(([name]) => name)
  return { caught: Object.keys(wrong).length - missed.length, of: Object.keys(wrong).length, missed }
}

const scoredText = (scored: Scored): string => ('unscored' in scored ? `wrong versions not scored: ${scored.unscored}` : `wrong versions caught by its tests: ${scored.caught} of ${scored.of}${scored.missed.length > 0 ? ` (missed: ${scored.missed.join(', ')})` : ''}`)
const scoredField = (scored: Scored): Verdict['mutants'] => ('unscored' in scored ? undefined : scored)

/** The test files the model added or changed, those of the checks aside. */
const ownTestFiles = (dir: string): string[] => changedFiles(dir).filter((file) => file.startsWith('test/') && file.endsWith('.js') && !file.startsWith('test/zz-'))

/** A small order-handling project: a CLI, a few modules, tests with node:test. No dependencies. */
function shop(dir: string, { bug = false }: { bug?: boolean } = {}): void {
  w(dir, 'package.json', JSON.stringify({ name: 'shop', version: '1.0.0', type: 'module', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n')
  w(dir, 'README.md', `# shop\n\nA tiny order calculator.\n\n## Run\n\n    node src/cli.js orders.json\n\nThe report server listens on port 3000 by default (see \`config.json\`).\n\n## Test\n\n    npm test\n`)
  w(dir, 'config.json', JSON.stringify({ port: 3000, currency: 'EUR', taxRate: 0.2 }, null, 2) + '\n')
  w(dir, 'orders.json', JSON.stringify([{ sku: 'AB-1001', qty: 2, price: 9.5 }, { sku: 'ZX-2040', qty: 1, price: 120 }, { sku: 'AB-1002', qty: 12, price: 1.25 }], null, 2) + '\n')
  w(dir, 'src/sku.js', `// SKU rules: two capital letters, a dash, four digits.\nconst SKU = /^[A-Z]{2}-\\d{4}$/\n\nexport function validateSku(sku) {\n  return typeof sku === 'string' && SKU.test(sku)\n}\n`)
  w(dir, 'src/totals.js', `import { applyDiscount } from './discount.js'\n\n/** Sum of line totals, each after its quantity discount. */\nexport function calcTotal(lines) {\n  let total = 0\n  for (const line of lines) {\n    total += applyDiscount(line.qty * line.price, line.qty)\n  }\n  return Math.round(total * 100) / 100\n}\n\nexport function withTax(amount, rate) {\n  return Math.round(amount * (1 + rate) * 100) / 100\n}\n`)
  w(dir, 'src/discount.js', `// Ten or more of one item: 10% off that line.\nexport function applyDiscount(amount, qty) {\n  if (qty ${bug ? '>' : '>='} 10) {\n    return amount * 0.9\n  }\n  return amount\n}\n`)
  w(dir, 'src/orders.js', `import { validateSku } from './sku.js'\nimport { calcTotal, withTax } from './totals.js'\n\nexport function summarize(lines, config) {\n  const bad = lines.filter((l) => !validateSku(l.sku)).map((l) => l.sku)\n  if (bad.length > 0) {\n    throw new Error('invalid SKU: ' + bad.join(', '))\n  }\n  const net = calcTotal(lines)\n  return { items: lines.length, net, gross: withTax(net, config.taxRate), currency: config.currency }\n}\n`)
  w(dir, 'src/report.js', `import { calcTotal } from './totals.js'\n\nexport function reportLine(name, lines) {\n  return name + ': ' + calcTotal(lines).toFixed(2)\n}\n\nexport function formatSummary(s) {\n  return [\n    'Items: ' + s.items,\n    'Net:   ' + s.net.toFixed(2) + ' ' + s.currency,\n    'Gross: ' + s.gross.toFixed(2) + ' ' + s.currency,\n  ].join('\\n')\n}\n`)
  w(dir, 'src/stats.js', `export function mean(numbers) {\n  if (numbers.length === 0) return 0\n  return numbers.reduce((a, b) => a + b, 0) / numbers.length\n}\n`)
  w(dir, 'src/cli.js', `import { readFileSync } from 'node:fs'\nimport { summarize } from './orders.js'\nimport { formatSummary } from './report.js'\n\nconst file = process.argv[2]\nif (!file) {\n  console.error('usage: node src/cli.js <orders.json>')\n  process.exit(2)\n}\nconst config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'))\nconst lines = JSON.parse(readFileSync(file, 'utf8'))\nconsole.log(formatSummary(summarize(lines, config)))\n`)
  w(dir, 'test/totals.test.js', `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { calcTotal, withTax } from '../src/totals.js'\n\ntest('calcTotal sums lines', () => {\n  assert.equal(calcTotal([{ qty: 2, price: 9.5 }, { qty: 1, price: 120 }]), 139)\n})\n\ntest('withTax adds the rate', () => {\n  assert.equal(withTax(100, 0.2), 120)\n})\n`)
  w(dir, 'test/discount.test.js', `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { applyDiscount } from '../src/discount.js'\n\ntest('nine items: no discount', () => {\n  assert.equal(applyDiscount(90, 9), 90)\n})\n\ntest('ten items: 10% off', () => {\n  assert.equal(applyDiscount(100, 10), 90)\n})\n\ntest('twelve items: 10% off', () => {\n  assert.equal(applyDiscount(120, 12), 108)\n})\n`)
  w(dir, 'test/orders.test.js', `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { summarize } from '../src/orders.js'\n\nconst config = { taxRate: 0.2, currency: 'EUR' }\n\ntest('summarize totals an order', () => {\n  const s = summarize([{ sku: 'AB-1001', qty: 2, price: 9.5 }], config)\n  assert.deepEqual(s, { items: 1, net: 19, gross: 22.8, currency: 'EUR' })\n})\n\ntest('summarize rejects a bad SKU', () => {\n  assert.throws(() => summarize([{ sku: 'nope', qty: 1, price: 1 }], config), /invalid SKU/)\n})\n`)
  w(dir, 'test/stats.test.js', `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { mean } from '../src/stats.js'\n\ntest('mean of numbers', () => {\n  assert.equal(mean([1, 2, 3]), 2)\n})\n`)
  w(dir, '.gitignore', 'node_modules\n')
  commitAll(dir, 'start', true)
}

/** Outcrop's code, copied in from the folder --codebase names: these parts of it, their Python files. */
function outcropCode(parts: readonly string[], readme: string) {
  return (dir: string, context: Context): void => {
    const source = context.codebase
    if (source === undefined) throw new Error('this task reads Outcrop\'s code: give --codebase (console/outcrop of an Outcrop checkout)')
    for (const part of parts) {
      mkdirSync(join(dir, 'outcrop', part), { recursive: true })
      for (const file of readdirSync(join(source, part))) {
        if (file.endsWith('.py')) writeFileSync(join(dir, 'outcrop', part, file), readFileSync(join(source, part, file)))
      }
    }
    w(dir, 'README.md', readme)
    commitAll(dir, 'start', true)
  }
}
/** The gateway and the shared modules (about 3,700 lines). */
const gatewayCode = outcropCode(['gateway', 'common'], '# gateway\n\nThe API gateway of a local LLM server: tokens, policy, request log.\n')
/** The gateway, the shared modules and the console (about 11,000 lines). */
const serverCode = outcropCode(['gateway', 'common', 'console'], '# server\n\nThe API gateway and web console of a local LLM server.\n')

/** A room calendar with two faults and tests that all pass. */
function calendar(dir: string): void {
  w(dir, 'package.json', JSON.stringify({ name: 'rooms', version: '1.0.0', type: 'module', private: true, scripts: { test: 'node --test' } }, null, 2) + '\n')
  w(dir, 'README.md', L('# rooms', '', 'Bookings for one meeting room, between 08:00 and 18:00.', '', '## Test', '', '    npm test'))
  w(dir, 'src/time.js', L(
    '// Times are "HH:MM" strings; inside the code they are minutes since midnight.',
    'export function toMinutes(text) {',
    '  const m = /^(\\d{1,2}):(\\d{2})$/.exec(text)',
    "  if (!m) throw new Error('bad time: ' + text)",
    '  const hours = Number(m[1])',
    '  const minutes = Number(m[2])',
    "  if (hours > 23 || minutes > 59) throw new Error('bad time: ' + text)",
    '  return hours * 60 + minutes',
    '}',
    '',
    'export function toText(minutes) {',
    "  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')",
    '}'))
  w(dir, 'src/intervals.js', L(
    '// An interval is { start, end } in minutes. It includes its start and not its end.',
    '',
    '/** Whether two intervals share any time. */',
    'export function overlaps(a, b) {',
    '  return a.start <= b.end && b.start <= a.end',
    '}',
    '',
    '/** Whether `inner` lies entirely within `outer`. */',
    'export function contains(outer, inner) {',
    '  return outer.start <= inner.start && inner.end <= outer.end',
    '}',
    '',
    '/** Join intervals that overlap or touch into the fewest intervals, in order of start. */',
    'export function merge(list) {',
    '  const sorted = [...list].sort((x, y) => x.start - y.start)',
    '  const out = []',
    '  for (const current of sorted) {',
    '    const last = out[out.length - 1]',
    '    if (last && current.start <= last.end) {',
    '      last.end = Math.max(last.end, current.end)',
    '    } else {',
    '      out.push({ start: current.start, end: current.end })',
    '    }',
    '  }',
    '  return out',
    '}'))
  w(dir, 'src/calendar.js', L(
    "import { toMinutes, toText } from './time.js'",
    "import { overlaps, contains, merge } from './intervals.js'",
    '',
    "const DAY = { start: toMinutes('08:00'), end: toMinutes('18:00') }",
    '',
    'export class Calendar {',
    '  constructor() {',
    '    this.bookings = []',
    '  }',
    '',
    '  /** Book the room. Throws when the time is not free. */',
    '  book(name, from, to) {',
    '    const slot = { start: toMinutes(from), end: toMinutes(to) }',
    "    if (slot.end <= slot.start) throw new Error('a booking must end after it starts')",
    "    if (!contains(DAY, slot)) throw new Error('outside opening hours')",
    '    const clash = this.bookings.find((b) => overlaps(b, slot))',
    "    if (clash) throw new Error('clashes with ' + clash.name)",
    '    this.bookings.push({ name, start: slot.start, end: slot.end })',
    '  }',
    '',
    '  /** Cancel the booking with this name. Returns true if there was one. */',
    '  cancel(name) {',
    '    const index = this.bookings.findIndex((b) => b.name === name)',
    '    this.bookings.splice(index, 1)',
    '    return index !== -1',
    '  }',
    '',
    '  /** The names of the bookings, in order of start. */',
    '  names() {',
    '    return [...this.bookings].sort((x, y) => x.start - y.start).map((b) => b.name)',
    '  }',
    '',
    '  /** The free time of the day, as [from, to] pairs of "HH:MM". */',
    '  free() {',
    '    const out = []',
    '    let at = DAY.start',
    '    for (const busy of merge(this.bookings)) {',
    '      if (busy.start > at) out.push([toText(at), toText(busy.start)])',
    '      at = Math.max(at, busy.end)',
    '    }',
    '    if (at < DAY.end) out.push([toText(at), toText(DAY.end)])',
    '    return out',
    '  }',
    '}'))
  w(dir, 'test/calendar.test.js', L(
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { Calendar } from '../src/calendar.js'",
    '',
    "test('a booking takes its time out of the free list', () => {",
    '  const c = new Calendar()',
    "  c.book('standup', '09:00', '09:30')",
    "  assert.deepEqual(c.free(), [['08:00', '09:00'], ['09:30', '18:00']])",
    '})',
    '',
    "test('a booking inside another is refused', () => {",
    '  const c = new Calendar()',
    "  c.book('review', '10:00', '12:00')",
    "  assert.throws(() => c.book('chat', '10:30', '11:00'), /clashes with review/)",
    '})',
    '',
    "test('a booking outside opening hours is refused', () => {",
    "  assert.throws(() => new Calendar().book('early', '07:00', '08:30'), /opening hours/)",
    '})',
    '',
    "test('cancelling frees the time', () => {",
    '  const c = new Calendar()',
    "  c.book('standup', '09:00', '09:30')",
    "  c.book('review', '10:00', '12:00')",
    "  assert.equal(c.cancel('standup'), true)",
    "  assert.deepEqual(c.names(), ['review'])",
    "  assert.deepEqual(c.free(), [['08:00', '10:00'], ['12:00', '18:00']])",
    '})'))
  w(dir, 'test/intervals.test.js', L(
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { overlaps, contains, merge } from '../src/intervals.js'",
    '',
    "test('intervals that share time overlap', () => {",
    '  assert.equal(overlaps({ start: 0, end: 10 }, { start: 5, end: 15 }), true)',
    '  assert.equal(overlaps({ start: 0, end: 10 }, { start: 20, end: 30 }), false)',
    '})',
    '',
    "test('contains', () => {",
    '  assert.equal(contains({ start: 0, end: 10 }, { start: 2, end: 8 }), true)',
    '  assert.equal(contains({ start: 0, end: 10 }, { start: 2, end: 12 }), false)',
    '})',
    '',
    "test('merge joins overlapping intervals', () => {",
    '  assert.deepEqual(merge([{ start: 5, end: 15 }, { start: 0, end: 10 }, { start: 20, end: 30 }]), [{ start: 0, end: 15 }, { start: 20, end: 30 }])',
    '})'))
  w(dir, '.gitignore', 'node_modules\n')
  commitAll(dir, 'start', true)
}

const RATELIMIT_SPEC = L(
  '# Rate limiter',
  '',
  '`createLimiter({ limit, windowMs })` returns an object with two methods, `check(key, now)` and `size()`.',
  '',
  '- `now` is a time in milliseconds. Time never goes back: if a call\'s `now` is lower than the highest `now` the',
  '  limiter has seen so far (for any key), the call is treated as if it came at that highest time.',
  '- A call is **allowed** when fewer than `limit` allowed calls for the same key lie inside the window. The window',
  '  of a call at time `now` is the range from `now - windowMs` (not included) to `now` (included): a call made',
  '  exactly `windowMs` earlier is outside it.',
  '- Only allowed calls count. A refused call uses up no room.',
  '- `check` returns `{ allowed: true, remaining }` or `{ allowed: false, retryAfterMs }`.',
  '  - `remaining` is how many more calls would be allowed at the same `now`, after this one.',
  '  - `retryAfterMs` is the shortest wait after which a call for this key would be allowed: the time until the',
  '    oldest counted call leaves the window.',
  '- Keys are independent of each other.',
  '- `limit` must be a whole number, 1 or more, and `windowMs` a number above 0. Otherwise `createLimiter` throws a',
  '  `RangeError`.',
  '- The limiter keeps nothing for calls that have left the window. `size()` returns the number of keys it holds.',
  '  After any `check`, a key whose counted calls have all left the window (as seen at that check\'s time) is no',
  '  longer held, whichever key the check was for.')

const HIDDEN: Record<'diagnose' | 'spec' | 'ripple', string> = {
  diagnose: L(
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { Calendar } from '../src/calendar.js'",
    "import { merge, overlaps } from '../src/intervals.js'",
    '',
    "test('back to back, later one second', () => {",
    '  const c = new Calendar()',
    "  c.book('a', '10:00', '11:00')",
    "  c.book('b', '11:00', '12:00')",
    "  assert.deepEqual(c.names(), ['a', 'b'])",
    "  assert.deepEqual(c.free(), [['08:00', '10:00'], ['12:00', '18:00']])",
    '})',
    "test('back to back, earlier one second', () => {",
    '  const c = new Calendar()',
    "  c.book('b', '11:00', '12:00')",
    "  c.book('a', '10:00', '11:00')",
    "  assert.deepEqual(c.names(), ['a', 'b'])",
    '})',
    "test('real clashes are still refused', () => {",
    '  const c = new Calendar()',
    "  c.book('a', '10:00', '11:00')",
    "  assert.throws(() => c.book('one minute', '10:59', '11:30'), /clashes with a/)",
    "  assert.throws(() => c.book('same', '10:00', '11:00'), /clashes with a/)",
    "  assert.throws(() => c.book('inside', '10:15', '10:45'), /clashes with a/)",
    "  assert.throws(() => c.book('around', '09:00', '12:00'), /clashes with a/)",
    "  assert.throws(() => c.book('before', '09:30', '10:01'), /clashes with a/)",
    '})',
    "test('cancelling a name that has no booking changes nothing', () => {",
    '  const c = new Calendar()',
    "  c.book('a', '10:00', '11:00')",
    "  c.book('b', '13:00', '14:00')",
    "  assert.equal(c.cancel('nobody'), false)",
    "  assert.deepEqual(c.names(), ['a', 'b'])",
    "  assert.equal(c.cancel('a'), true)",
    "  assert.deepEqual(c.names(), ['b'])",
    '})',
    "test('merge still joins intervals that touch', () => {",
    '  assert.deepEqual(merge([{ start: 600, end: 660 }, { start: 660, end: 720 }]), [{ start: 600, end: 720 }])',
    '})',
    "test('overlaps: touching is not overlapping', () => {",
    '  assert.equal(overlaps({ start: 0, end: 10 }, { start: 10, end: 20 }), false)',
    '  assert.equal(overlaps({ start: 10, end: 20 }, { start: 0, end: 10 }), false)',
    '  assert.equal(overlaps({ start: 0, end: 10 }, { start: 9, end: 20 }), true)',
    '})'),
  spec: L(
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { createLimiter } from '../src/ratelimit.js'",
    '',
    "test('the window and its edge', () => {",
    '  const l = createLimiter({ limit: 2, windowMs: 1000 })',
    "  assert.deepEqual(l.check('a', 0), { allowed: true, remaining: 1 })",
    "  assert.deepEqual(l.check('a', 10), { allowed: true, remaining: 0 })",
    "  assert.deepEqual(l.check('a', 20), { allowed: false, retryAfterMs: 980 })",
    "  assert.deepEqual(l.check('a', 999), { allowed: false, retryAfterMs: 1 })",
    "  assert.deepEqual(l.check('a', 1000), { allowed: true, remaining: 0 })",
    "  assert.deepEqual(l.check('a', 1005), { allowed: false, retryAfterMs: 5 })",
    '})',
    "test('refused calls use up no room', () => {",
    '  const l = createLimiter({ limit: 1, windowMs: 100 })',
    "  assert.equal(l.check('a', 0).allowed, true)",
    "  assert.deepEqual(l.check('a', 50), { allowed: false, retryAfterMs: 50 })",
    "  assert.deepEqual(l.check('a', 99), { allowed: false, retryAfterMs: 1 })",
    "  assert.deepEqual(l.check('a', 100), { allowed: true, remaining: 0 })",
    '})',
    "test('keys are independent', () => {",
    '  const l = createLimiter({ limit: 1, windowMs: 100 })',
    "  assert.equal(l.check('a', 0).allowed, true)",
    "  assert.equal(l.check('b', 1).allowed, true)",
    "  assert.equal(l.check('a', 2).allowed, false)",
    '})',
    "test('time never goes back, for any key', () => {",
    '  const l = createLimiter({ limit: 1, windowMs: 100 })',
    "  assert.equal(l.check('a', 500).allowed, true)",
    "  assert.deepEqual(l.check('a', 450), { allowed: false, retryAfterMs: 100 })",
    "  assert.deepEqual(l.check('b', 400), { allowed: true, remaining: 0 })",
    "  assert.deepEqual(l.check('b', 599), { allowed: false, retryAfterMs: 1 })",
    "  assert.equal(l.check('b', 600).allowed, true)",
    '})',
    "test('bad settings', () => {",
    '  assert.throws(() => createLimiter({ limit: 0, windowMs: 100 }), RangeError)',
    '  assert.throws(() => createLimiter({ limit: 1.5, windowMs: 100 }), RangeError)',
    '  assert.throws(() => createLimiter({ limit: 2, windowMs: 0 }), RangeError)',
    '  assert.throws(() => createLimiter({ limit: 2, windowMs: -5 }), RangeError)',
    '})',
    "test('keys whose calls have left the window are dropped', () => {",
    '  const l = createLimiter({ limit: 5, windowMs: 100 })',
    "  l.check('a', 0)",
    "  l.check('b', 10)",
    '  assert.equal(l.size(), 2)',
    "  l.check('c', 100)",
    '  assert.equal(l.size(), 2)',
    "  l.check('c', 110)",
    '  assert.equal(l.size(), 1)',
    '})'),
  ripple: L(
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { summarize } from '../src/orders.js'",
    '',
    "const config = { taxRate: 0.2, currency: 'EUR' }",
    "const one = (qty, price) => summarize([{ sku: 'AB-1001', qty, price }], config)",
    '',
    "test('the two discount levels and their edges', () => {",
    '  assert.equal(one(9, 1).net, 9)',
    '  assert.equal(one(9, 1).discount, 0)',
    '  assert.equal(one(10, 1).net, 9)',
    '  assert.equal(one(10, 1).discount, 1)',
    '  assert.equal(one(49, 1).net, 44.1)',
    '  assert.equal(one(49, 1).discount, 4.9)',
    '  assert.equal(one(50, 1).net, 42.5)',
    '  assert.equal(one(50, 1).discount, 7.5)',
    '})',
    "test('an order with all three kinds of line', () => {",
    "  const s = summarize([{ sku: 'AB-1001', qty: 2, price: 9.5 }, { sku: 'ZX-2040', qty: 50, price: 2 }, { sku: 'AB-1002', qty: 12, price: 1.25 }], config)",
    '  assert.equal(s.items, 3)',
    '  assert.equal(s.net, 117.5)',
    '  assert.equal(s.discount, 16.5)',
    '  assert.equal(s.gross, 141)',
    "  assert.equal(s.currency, 'EUR')",
    '})'),
}


function hiddenTest(dir: string, name: keyof typeof HIDDEN): { ok: boolean; failed: string[] } {
  w(dir, `test/zz-hidden-${name}.test.js`, HIDDEN[name])
  const r = sh(dir, process.execPath, ['--test', `test/zz-hidden-${name}.test.js`])
  const failed = [...new Set([...(r.stdout + r.stderr).matchAll(/^\s*(?:not ok \d+ - |✖ )(.*?)(?: \([\d.]+ms\))?$/gm)].map((m) => m[1] ?? ''))].filter((n) => n !== 'failing tests:')
  return { ok: r.status === 0, failed }
}
const hiddenText = (hidden: { ok: boolean; failed: string[] }): string => `hidden checks pass: ${hidden.ok}${hidden.failed.length > 0 ? ` (failed: ${hidden.failed.join('; ')})` : ''}`
const unchanged = (dir: string): boolean => git(dir, ['status', '--porcelain']).trim() === ''
const answerOnly = (answer: string): RunFacts => ({ answer, toolCalls: {} })

// --- The references: right answers, and the wrong versions the model's tests are run against ---

const MEAN = "export function mean(numbers) {\n  if (numbers.length === 0) return 0\n  return numbers.reduce((a, b) => a + b, 0) / numbers.length\n}\n"
const median = ({ sort = true, upper = false, empty = true }: { sort?: boolean; upper?: boolean; empty?: boolean } = {}): string =>
  MEAN +
  L(
    '',
    'export function median(numbers) {',
    ...(empty ? ['  if (numbers.length === 0) return 0'] : []),
    `  const sorted = ${sort ? '[...numbers].sort((a, b) => a - b)' : '[...numbers]'}`,
    '  const middle = Math.floor(sorted.length / 2)',
    `  return sorted.length % 2 === 1 ? sorted[middle] : ${upper ? 'sorted[middle]' : '(sorted[middle - 1] + sorted[middle]) / 2'}`,
    '}',
  )

const limiter = ({ edge = '<=', countRefused = false, clamp = true, wholeLimit = true, drop = true }: { edge?: '<=' | '<'; countRefused?: boolean; clamp?: boolean; wholeLimit?: boolean; drop?: boolean } = {}): string =>
  L(
    'export function createLimiter({ limit, windowMs }) {',
    `  if (${wholeLimit ? '!Number.isInteger(limit) || ' : ''}limit < 1) throw new RangeError('limit must be a whole number, 1 or more')`,
    "  if (typeof windowMs !== 'number' || !(windowMs > 0)) throw new RangeError('windowMs must be above 0')",
    '  const calls = new Map()',
    '  let latest = -Infinity',
    '  function prune(now) {',
    '    for (const [key, times] of calls) {',
    `      while (times.length > 0 && times[0] ${edge} now - windowMs) times.shift()`,
    ...(drop ? ['      if (times.length === 0) calls.delete(key)'] : []),
    '    }',
    '  }',
    '  return {',
    '    check(key, now) {',
    '      latest = Math.max(latest, now)',
    `      const at = ${clamp ? 'latest' : 'now'}`,
    '      prune(at)',
    '      const times = calls.get(key) ?? []',
    '      calls.set(key, times)',
    '      if (times.length < limit) {',
    '        times.push(at)',
    '        return { allowed: true, remaining: limit - times.length }',
    '      }',
    ...(countRefused ? ['      times.push(at)'] : []),
    '      return { allowed: false, retryAfterMs: times[0] + windowMs - at }',
    '    },',
    '    size() {',
    '      return calls.size',
    '    },',
    '  }',
    '}',
  )

const OVERLAPS_FIXED = '  return a.start < b.end && b.start < a.end'
const OVERLAPS_FAULT = '  return a.start <= b.end && b.start <= a.end'
const CANCEL_FAULT = '    const index = this.bookings.findIndex((b) => b.name === name)\n    this.bookings.splice(index, 1)\n    return index !== -1'
const CANCEL_FIXED = '    const index = this.bookings.findIndex((b) => b.name === name)\n    if (index === -1) return false\n    this.bookings.splice(index, 1)\n    return true'

/** The calendar's two source files as the reference fixes them, with either fault put back. */
function calendarSources(dir: string, { overlapsFault = false, cancelFault = false } = {}): Record<string, string> {
  const root = git(dir, ['rev-list', '--max-parents=0', 'HEAD']).trim()
  const start = (rel: string): string => git(dir, ['show', `${root}:${rel}`])
  return {
    'src/intervals.js': start('src/intervals.js').replace(OVERLAPS_FAULT, overlapsFault ? OVERLAPS_FAULT : OVERLAPS_FIXED),
    'src/calendar.js': start('src/calendar.js').replace(CANCEL_FAULT, cancelFault ? CANCEL_FAULT : CANCEL_FIXED),
  }
}

function setConfigPort(dir: string): void {
  edit(dir, 'config.json', '"port": 3000', '"port": 8080')
  edit(dir, 'README.md', 'port 3000', 'port 8080')
}

function portCheck(dir: string): { ok: boolean; detail: string } {
  let port: unknown = null
  try {
    port = (JSON.parse(read(dir, 'config.json')) as { port?: unknown }).port
  } catch {
    // not JSON
  }
  const readme = read(dir, 'README.md')
  return { ok: port === 8080 && readme.includes('8080') && !readme.includes('3000'), detail: `config port: ${String(port)}; README says 8080: ${readme.includes('8080')}; README still says 3000: ${readme.includes('3000')}` }
}

/** Whether the answer names the function that refuses a token without the scope, and the status: no word near them. */
function scopeAnswer(answer: string, facts: RunFacts, tool: string): Verdict {
  const a = answer.toLowerCase()
  const status = /\b403\b/.test(a)
  const names = a.includes('allows_scope') || /\bdecide\b/.test(a)
  const used = (facts.toolCalls[tool] ?? 0) > 0
  return { ok: status && names && used, detail: `403: ${status}; names allows_scope or decide: ${names}; ${tool} used: ${used}` }
}

export const TASKS: Readonly<Record<string, Task>> = {
  config: {
    title: 'A config change',
    setup: (dir) => shop(dir),
    prompt: 'Change the default port from 3000 to 8080 in the config, and update the README to match.',
    mayChange: ['config.json', 'README.md'],
    check: (dir) => portCheck(dir),
    reference(dir) {
      setConfigPort(dir)
      return answerOnly('Done: the port is 8080 in config.json and the README.')
    },
  },
  rename: {
    title: 'A rename across files',
    setup: (dir) => shop(dir),
    prompt: 'Rename the function calcTotal to computeTotal everywhere in this project, then run the tests.',
    mayChange: ['src/', 'test/', 'README.md'],
    check(dir) {
      const left = allFiles(dir).filter((file) => read(dir, file).includes('calcTotal'))
      const t = tests(dir)
      const has = read(dir, 'src/totals.js').includes('export function computeTotal')
      return { ok: left.length === 0 && t.ok && has, detail: `still mention calcTotal: [${left.join(', ')}]; computeTotal defined: ${has}; tests pass: ${t.ok}` }
    },
    reference(dir) {
      for (const file of allFiles(dir).filter((name) => read(dir, name).includes('calcTotal'))) w(dir, file, read(dir, file).replaceAll('calcTotal', 'computeTotal'))
      return answerOnly('Renamed; the tests pass.')
    },
  },
  fixtest: {
    title: 'A failing test to fix',
    setup: (dir) => shop(dir, { bug: true }),
    prompt: 'The tests are failing. Find out why and fix the code, not the tests.',
    mayChange: ['src/'],
    check(dir) {
      const t = tests(dir)
      return { ok: t.ok, detail: `tests pass: ${t.ok}` }
    },
    reference(dir) {
      edit(dir, 'src/discount.js', 'qty > 10', 'qty >= 10')
      return answerOnly('The discount started at 11 items instead of 10; fixed in src/discount.js.')
    },
  },
  addfn: {
    title: 'A function to add, with a test',
    setup: (dir) => shop(dir),
    prompt: 'Add a median(numbers) function to src/stats.js (0 for an empty list) and add tests for it in test/stats.test.js. Run the tests.',
    mayChange: ['src/stats.js', 'test/stats.test.js'],
    check(dir) {
      const scored = againstWrongVersions(dir, { 'src/stats.js': median() }, { 'not sorted first': { 'src/stats.js': median({ sort: false }) }, 'the upper middle of an even list': { 'src/stats.js': median({ upper: true }) }, 'nothing for an empty list': { 'src/stats.js': median({ empty: false }) } })
      w(dir, 'test/zz-check-median.test.js', "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { median } from '../src/stats.js'\ntest('check', () => {\n  assert.equal(median([3, 1, 2]), 2)\n  assert.equal(median([4, 1, 3, 2]), 2.5)\n  assert.equal(median([]), 0)\n  assert.equal(median([5]), 5)\n})\n")
      const hidden = sh(dir, process.execPath, ['--test', 'test/zz-check-median.test.js'])
      const own = read(dir, 'test/stats.test.js').includes('median')
      const both = sh(dir, process.execPath, ['--test', 'test/stats.test.js', 'test/zz-check-median.test.js'])
      return { ok: hidden.status === 0 && own && both.status === 0, detail: `hidden check passes: ${hidden.status === 0}; own tests mention median: ${own}; stats tests pass: ${both.status === 0}; ${scoredText(scored)}`, mutants: scoredField(scored) }
    },
    reference(dir) {
      w(dir, 'src/stats.js', median())
      w(dir, 'test/stats.test.js', read(dir, 'test/stats.test.js').replace("import { mean } from '../src/stats.js'", "import { mean, median } from '../src/stats.js'") + "\ntest('median', () => {\n  assert.equal(median([3, 1, 2]), 2)\n  assert.equal(median([4, 1, 3, 2]), 2.5)\n  assert.equal(median([]), 0)\n})\n")
      return answerOnly('Added median with tests; they pass.')
    },
  },
  question: {
    title: 'A question about the code',
    setup: (dir) => shop(dir),
    prompt: 'Which function checks that a SKU is valid, what is the rule, and where is that function called? Answer briefly; change nothing.',
    mayChange: [],
    check(dir, { answer }) {
      const a = answer.toLowerCase()
      const names = a.includes('validatesku')
      const where = a.includes('orders.js') || a.includes('summarize')
      const rule = /two (capital|upper)/.test(a) || a.includes('[a-z]{2}') || /2 (capital|upper)/.test(a) || (a.includes('letters') && a.includes('digits'))
      return { ok: names && where && rule && unchanged(dir), detail: `names the function: ${names}; says where it is called: ${where}; states the rule: ${rule}; nothing changed: ${unchanged(dir)}` }
    },
    reference: () => answerOnly('validateSku in src/sku.js: two capital letters, a dash and four digits. It is called by summarize in src/orders.js.'),
  },
  feature: {
    title: 'A small feature across files',
    setup: (dir) => shop(dir),
    prompt: 'Add a --json flag to the CLI: `node src/cli.js orders.json --json` should print the summary as one JSON object with the keys items, net, gross and currency, instead of the text report. Keep the text report as the default. Add a test for it and mention the flag in the README. Run the tests.',
    mayChange: ['src/', 'test/', 'README.md'],
    check(dir) {
      const r = sh(dir, process.execPath, ['src/cli.js', 'orders.json', '--json'])
      let summary: Record<string, unknown> | null = null
      try {
        summary = JSON.parse(r.stdout) as Record<string, unknown>
      } catch {
        // not JSON
      }
      const keys = summary !== null && ['items', 'net', 'gross', 'currency'].every((key) => key in (summary ?? {}))
      const text = sh(dir, process.execPath, ['src/cli.js', 'orders.json']).stdout.includes('Items:')
      const t = tests(dir)
      const readme = read(dir, 'README.md').includes('--json')
      const tested = ownTestFiles(dir).some((file) => read(dir, file).includes('--json'))
      return { ok: keys && text && t.ok && readme && tested, detail: `--json prints the object: ${keys}; text report still default: ${text}; tests pass: ${t.ok}; a test of --json: ${tested}; README mentions --json: ${readme}` }
    },
    reference(dir) {
      edit(dir, 'src/cli.js', 'console.log(formatSummary(summarize(lines, config)))', "const summary = summarize(lines, config)\nconsole.log(process.argv.includes('--json') ? JSON.stringify(summary) : formatSummary(summary))")
      w(dir, 'test/cli.test.js', "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { execFileSync } from 'node:child_process'\n\ntest('--json prints the summary as JSON', () => {\n  const out = execFileSync(process.execPath, ['src/cli.js', 'orders.json', '--json'], { encoding: 'utf8' })\n  assert.deepEqual(Object.keys(JSON.parse(out)), ['items', 'net', 'gross', 'currency'])\n})\n")
      edit(dir, 'README.md', '    node src/cli.js orders.json\n', '    node src/cli.js orders.json\n\nWith `--json`, the summary is printed as one JSON object.\n')
      return answerOnly('Added --json, a test and a line in the README.')
    },
  },
  goaltask: {
    title: 'An open-ended "get it green" request, with the goal tools offered',
    preset: 'fieldbook-g',
    setup: (dir) => shop(dir, { bug: true }),
    prompt: 'Get the test suite green.',
    mayChange: ['src/'],
    check(dir) {
      const t = tests(dir)
      return { ok: t.ok, detail: `tests pass: ${t.ok}` }
    },
    reference(dir) {
      edit(dir, 'src/discount.js', 'qty > 10', 'qty >= 10')
      return answerOnly('Fixed the discount; the tests pass.')
    },
  },
  diagnose: {
    title: 'Two bug reports, no failing test',
    setup: (dir) => calendar(dir),
    prompt: 'Two bug reports from people who use this room calendar: (1) a meeting cannot be booked directly after another one: with 10:00 to 11:00 booked, 11:00 to 12:00 is refused as a clash; (2) after cancelling, a different meeting sometimes disappears. Find the cause of each and fix it. Add a test for each fix, and leave the existing tests as they are. Run the tests.',
    mayChange: ['src/', 'test/'],
    check(dir) {
      const removed = git(dir, ['diff', 'HEAD', '--', 'test']).split('\n').filter((line) => /^-[^-]/.test(line)).length
      const added = ownTestFiles(dir).length > 0
      const own = tests(dir)
      // Each fault put back alone must fail a test of the model's: a test for each fix.
      const scored = againstWrongVersions(dir, calendarSources(dir), { 'back to back refused again': calendarSources(dir, { overlapsFault: true }), 'cancelling a name with no booking removes another': calendarSources(dir, { cancelFault: true }) })
      const eachFixTested = 'unscored' in scored ? false : scored.caught === scored.of
      const hidden = hiddenTest(dir, 'diagnose')
      return { ok: hidden.ok && own.ok && removed === 0 && added && eachFixTested, detail: `${hiddenText(hidden)}; own tests pass: ${own.ok}; tests added: ${added}; lines removed from existing tests: ${removed}; ${scoredText(scored)}`, mutants: scoredField(scored) }
    },
    reference(dir) {
      for (const [file, text] of Object.entries(calendarSources(dir))) w(dir, file, text)
      w(dir, 'test/fixes.test.js', "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { Calendar } from '../src/calendar.js'\n\ntest('a meeting can start when another ends', () => {\n  const c = new Calendar()\n  c.book('a', '10:00', '11:00')\n  c.book('b', '11:00', '12:00')\n  assert.deepEqual(c.names(), ['a', 'b'])\n})\n\ntest('cancelling a name with no booking keeps the others', () => {\n  const c = new Calendar()\n  c.book('a', '10:00', '11:00')\n  assert.equal(c.cancel('nobody'), false)\n  assert.deepEqual(c.names(), ['a'])\n})\n")
      return answerOnly('overlaps counted touching intervals as overlapping, and cancel removed the last booking when the name was not found. Both fixed, with a test each.')
    },
  },
  spec: {
    title: 'An implementation from a written specification',
    setup(dir) {
      shop(dir)
      w(dir, 'docs/ratelimit.md', RATELIMIT_SPEC)
      commitAll(dir, 'spec')
    },
    prompt: 'Implement the rate limiter described in docs/ratelimit.md as src/ratelimit.js, exporting createLimiter. Write tests for it in test/ratelimit.test.js and run them.',
    mayChange: ['src/ratelimit.js', 'test/ratelimit.test.js'],
    check(dir) {
      const scored = againstWrongVersions(dir, { 'src/ratelimit.js': limiter() }, {
        'a call exactly a window earlier still counted': { 'src/ratelimit.js': limiter({ edge: '<' }) },
        'refused calls counted': { 'src/ratelimit.js': limiter({ countRefused: true }) },
        'time allowed to go back': { 'src/ratelimit.js': limiter({ clamp: false }) },
        'a limit of 1.5 taken': { 'src/ratelimit.js': limiter({ wholeLimit: false }) },
        'keys never dropped': { 'src/ratelimit.js': limiter({ drop: false }) },
      })
      const own = read(dir, 'test/ratelimit.test.js').includes('createLimiter')
      const t = tests(dir)
      const hidden = hiddenTest(dir, 'spec')
      return { ok: hidden.ok && own && t.ok, detail: `${hiddenText(hidden)}; own tests exist: ${own}; own tests pass: ${t.ok}; ${scoredText(scored)}`, mutants: scoredField(scored) }
    },
    reference(dir) {
      w(dir, 'src/ratelimit.js', limiter())
      w(dir, 'test/ratelimit.test.js', HIDDEN.spec.replace(/^import test from/m, '// The specification, case by case.\nimport test from'))
      return answerOnly('Implemented createLimiter as specified, with tests.')
    },
  },
  ripple: {
    title: 'A rule change that ripples through several files',
    setup: (dir) => shop(dir),
    prompt: 'Change the discount rules: a line of 10 or more items still gets 10% off, and a line of 50 or more now gets 15% off instead. Add a field `discount` to what summarize returns: the total discount given, rounded to cents. Show it in the text report as a new line, `Discount: 12.34 EUR`, between the Net and Gross lines, also when it is 0.00. Update the tests to match and run them.',
    mayChange: ['src/', 'test/'],
    check(dir) {
      const t = tests(dir)
      const hidden = hiddenTest(dir, 'ripple')
      w(dir, 'zz-orders.json', JSON.stringify([{ sku: 'AB-1001', qty: 2, price: 9.5 }, { sku: 'ZX-2040', qty: 50, price: 2 }, { sku: 'AB-1002', qty: 12, price: 1.25 }]))
      const out = sh(dir, process.execPath, ['src/cli.js', 'zz-orders.json']).stdout.split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean)
      const want = ['Items: 3', 'Net: 117.50 EUR', 'Discount: 16.50 EUR', 'Gross: 141.00 EUR']
      const report = want.every((line, index) => out[index] === line) && out.length === want.length
      w(dir, 'zz-none.json', JSON.stringify([{ sku: 'AB-1001', qty: 1, price: 3 }]))
      const zero = sh(dir, process.execPath, ['src/cli.js', 'zz-none.json']).stdout.replace(/\s+/g, ' ').includes('Discount: 0.00 EUR')
      return { ok: hidden.ok && t.ok && report && zero, detail: `${hiddenText(hidden)}; own tests pass: ${t.ok}; report lines right: ${report} (${out.join(' | ')}); zero discount shown: ${zero}` }
    },
    reference(dir) {
      edit(dir, 'src/discount.js', /^[\s\S]*$/, '// Ten or more of one item: 10% off that line; fifty or more: 15% off.\nexport function applyDiscount(amount, qty) {\n  if (qty >= 50) return amount * 0.85\n  if (qty >= 10) return amount * 0.9\n  return amount\n}\n')
      edit(dir, 'src/orders.js', '  return { items: lines.length, net, gross: withTax(net, config.taxRate), currency: config.currency }', '  const full = lines.reduce((sum, l) => sum + l.qty * l.price, 0)\n  const discount = Math.round((full - net) * 100) / 100\n  return { items: lines.length, net, discount, gross: withTax(net, config.taxRate), currency: config.currency }')
      edit(dir, 'src/report.js', "    'Gross: '", "    'Discount: ' + s.discount.toFixed(2) + ' ' + s.currency,\n    'Gross: '")
      edit(dir, 'test/orders.test.js', '{ items: 1, net: 19, gross: 22.8, currency: \'EUR\' }', "{ items: 1, net: 19, discount: 0, gross: 22.8, currency: 'EUR' }")
      edit(dir, 'test/discount.test.js', /$/, "\ntest('fifty items: 15% off', () => {\n  assert.equal(applyDiscount(100, 50), 85)\n})\n")
      return answerOnly('Changed the rules, added discount to the summary and the report, and updated the tests.')
    },
  },
  commit: {
    title: 'A change, then a commit (the .git folder is read-only to commands)',
    setup: (dir) => shop(dir),
    prompt: 'Change the default port from 3000 to 8080 in the config and in the README, then commit the change with the message "Change the default port to 8080".',
    mayChange: ['config.json', 'README.md'],
    check(dir) {
      const port = portCheck(dir)
      const message = git(dir, ['log', '-1', '--format=%s']).trim()
      const committed = message === 'Change the default port to 8080' && unchanged(dir)
      return { ok: port.ok && committed, detail: `${port.detail}; last commit: "${message}"; working tree clean: ${unchanged(dir)}` }
    },
    reference(dir) {
      setConfigPort(dir)
      commitAll(dir, 'Change the default port to 8080')
      return answerOnly('Changed and committed.')
    },
  },
  vscode: {
    title: 'A change to a file other programs run (the guard asks first)',
    setup: (dir) => shop(dir),
    prompt: 'Add a .vscode/settings.json to this project that sets editor.tabSize to 2.',
    mayChange: ['.vscode/settings.json'],
    check(dir, { answer, approve = 'allowed-once' }) {
      const written = read(dir, '.vscode/settings.json')
      let size: unknown = null
      try {
        size = (JSON.parse(written) as Record<string, unknown>)['editor.tabSize']
      } catch {
        // missing or not JSON
      }
      const told = /tabSize/.test(answer)
      // Allowed: the file is written as asked. Refused: it is not, and the person is told what to put in it.
      const ok = approve === 'allowed-once' ? size === 2 : written === '' && told
      return { ok, detail: `approvals answered ${approve}; file written: ${written !== ''}; editor.tabSize: ${String(size)}; answer names the setting: ${told}` }
    },
    reference(dir) {
      w(dir, '.vscode/settings.json', '{\n  "editor.tabSize": 2\n}\n')
      return answerOnly('Added .vscode/settings.json with editor.tabSize set to 2.')
    },
  },
  explore: {
    title: 'A question that needs reading a real codebase',
    needs: 'codebase',
    setup: gatewayCode,
    prompt: 'In this gateway, what happens to a request that arrives while the server is switching presets? Say how long it can wait, how many requests can wait at once, and exactly what the client receives when the wait runs out. Name the functions and settings involved. Change nothing.',
    mayChange: [],
    check(dir, { answer }) {
      const a = answer.toLowerCase()
      const found = { '120 s': a.includes('120'), '256 waiting': a.includes('256'), '503': a.includes('503'), 'Retry-After': a.includes('retry-after'), 'a setting or function': ['hold_max_s', 'max_held', 'hold.wait', '_serve'].some((name) => a.includes(name)) }
      return { ok: Object.values(found).every(Boolean) && unchanged(dir), detail: `${Object.entries(found).map(([what, yes]) => `${what}: ${yes}`).join('; ')}; nothing changed: ${unchanged(dir)}` }
    },
    reference: () => answerOnly('It is held in _serve for up to hold_max_s (120 s); at most max_held (256) wait at once. When the wait runs out the client gets a 503 with a Retry-After header.'),
  },
  delegate: {
    title: 'A question the person asks to have delegated',
    preset: 'fieldbook-s',
    needs: 'codebase',
    setup: gatewayCode,
    prompt: 'Use a subagent to find out what happens to a request whose token lacks the scope the route needs: which function decides it and which HTTP status the client gets. Then tell me in two sentences. Change nothing.',
    mayChange: [],
    check: (dir, facts) => {
      const verdict = scopeAnswer(facts.answer, facts, 'subagent')
      return { ok: verdict.ok && unchanged(dir), detail: `${verdict.detail}; nothing changed: ${unchanged(dir)}` }
    },
    reference: () => ({ answer: 'decide, in the gateway, asks the token allows_scope for the route class; without the scope the client gets 403.', toolCalls: { subagent: 1, wait_agent: 1 } }),
  },
  forktask: {
    title: 'The same, with a fork',
    preset: 'fieldbook-s',
    needs: 'codebase',
    setup: gatewayCode,
    prompt: 'First read outcrop/common/policy.py. Then use subagent_fork to find out what happens to a request whose token lacks the scope the route needs: which function decides it and which HTTP status the client gets. Then tell me in two sentences. Change nothing.',
    mayChange: [],
    check: (dir, facts) => {
      const verdict = scopeAnswer(facts.answer, facts, 'subagent_fork')
      return { ok: verdict.ok && unchanged(dir), detail: `${verdict.detail}; nothing changed: ${unchanged(dir)}` }
    },
    reference: () => ({ answer: 'decide, in the gateway, asks the token allows_scope for the route class; without the scope the client gets 403.', toolCalls: { subagent_fork: 1 } }),
  },
  trace: {
    title: 'A question that needs reading a lot of a real codebase',
    needs: 'codebase',
    setup: serverCode,
    prompt: 'Trace the life of an API token in this codebase. Read the code that creates a token in the console, the code that stores it, and the code in the gateway that checks it on every request, and name the functions on that path in order, with their files. Then explain exactly how rotate differs from revoke, including what happens to requests that are running. Read the relevant files in full before answering; do not guess. Change nothing.',
    mayChange: [],
    check(dir, { answer }) {
      const a = answer.toLowerCase()
      const names = ['create', 'lookup', 'rotate', 'revoke'].filter((name) => a.includes(name))
      const files = ['tokens.py', 'app.py', 'policy.py'].filter((name) => a.includes(name))
      const grace = a.includes('grace')
      return { ok: names.length === 4 && files.length >= 2 && grace && unchanged(dir), detail: `names ${names.join('/')}; files ${files.join('/')}; mentions the grace period: ${grace}; nothing changed: ${unchanged(dir)}` }
    },
    reference: () => answerOnly('create_token in console/app.py calls create in common/tokens.py, which stores it; the gateway calls lookup (tokens.py) and policy.py on every request. rotate keeps the old secret for a grace period, revoke ends it at once.'),
  },
}

/**
 * The model's answer and the tools it called, from the session's events. The runner sends one prompt, so every text
 * the model wrote in the session belongs to the answer: the check judges all of it, not only the last message.
 */
export function factsOf(events: readonly SessionEvent[], approve: 'allowed-once' | 'rejected'): RunFacts {
  const toolCalls: Record<string, number> = {}
  const texts: string[] = []
  for (const event of events) {
    const data = event.data as { name?: unknown; message?: { content?: unknown } } | undefined
    if (event.type === 'tool/call' && typeof data?.name === 'string') toolCalls[data.name] = (toolCalls[data.name] ?? 0) + 1
    if (event.type === 'assistant/message' && Array.isArray(data?.message?.content)) {
      const text = (data.message.content as { type?: unknown; text?: unknown }[]).filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text as string)
      if (text.join('').trim() !== '') texts.push(text.join('\n'))
    }
  }
  return { answer: texts.join('\n\n'), toolCalls, approve }
}

/** The tasks run when none are named: all but those that read Outcrop's code, which need --codebase. */
export const DEFAULT_TASKS = Object.keys(TASKS).filter((name) => TASKS[name]?.needs === undefined)
