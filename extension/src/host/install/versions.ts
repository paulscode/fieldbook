// Which DeepSeek Harness this extension works with, and what to say when Fieldbook's copy is another.
//
// Each release of the extension names the exact dsh versions it supports: the pin it was built from (pin/pin.json),
// read at build time, so that the two cannot drift apart. install.json says what setup installed.
import pin from '../../../../pin/pin.json' with { type: 'json' }

/** The dsh versions this build of the extension works with. */
export const SUPPORTED_DSH_VERSIONS: readonly string[] = [pin.dsh.version]

/** What the installed version means for the extension. */
export type VersionVerdict =
  | { readonly kind: 'supported' }
  /** Older than every version this extension supports: Fieldbook's agent needs an update. */
  | { readonly kind: 'older'; readonly installed: string; readonly wanted: string }
  /** Newer than this extension knows, or not a version at all: an untested combination. */
  | { readonly kind: 'untested'; readonly installed: string; readonly wanted: string }

export function checkVersion(installed: string, supported: readonly string[] = SUPPORTED_DSH_VERSIONS): VersionVerdict {
  if (supported.includes(installed)) return { kind: 'supported' }
  const wanted = [...supported].sort(compareVersions).at(-1) ?? ''
  const order = compareVersions(installed, supported[0] ?? '')
  if (Number.isNaN(order)) return { kind: 'untested', installed, wanted }
  return supported.every((version) => compareVersions(installed, version) < 0) ? { kind: 'older', installed, wanted } : { kind: 'untested', installed, wanted }
}

interface Parsed {
  readonly core: readonly [number, number, number]
  readonly pre: readonly (number | string)[]
}

function parse(version: string): Parsed | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim())
  if (match === null) return undefined
  const pre = match[4] === undefined ? [] : match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre }
}

/**
 * Semantic versions in order: negative when `a` comes first, positive when `b` does, 0 when they are the same, `NaN`
 * when either is not a version. A pre-release comes before its release (0.2.2-rc.5 < 0.2.2), and pre-release parts
 * compare as numbers when they are numbers (rc.10 > rc.9).
 */
export function compareVersions(a: string, b: string): number {
  const left = parse(a)
  const right = parse(b)
  if (left === undefined || right === undefined) return Number.NaN
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (difference !== 0) return difference
  }
  if (left.pre.length === 0 || right.pre.length === 0) return (left.pre.length === 0 ? 1 : 0) - (right.pre.length === 0 ? 1 : 0)
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index]
    const y = right.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}
