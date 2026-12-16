// Sockets on this computer that a command in the sandbox could connect to.
//
// The sandbox script empties /run and /tmp, where most services keep their sockets, and hides the sockets of a few
// services that keep theirs elsewhere, and every socket in the folders of the home where ssh and gpg keep theirs
// (sandbox-runner.ts). Any other service that listens on a socket in a folder commands can see is in their reach: a
// VPN daemon's, a Tor control socket in the home folder, a database's, on any disk mounted anywhere. Setup and
// `fieldbook doctor` look for such sockets here: each file system mounted (searchRoots) to eight folders below its
// mount point, and the home folder to eight below it, for 20 seconds at most (doctor: 60; setup/cli/src/sandbox.ts); they keep
// what they find in install.json, and the script hides each socket listed there. A search that stops at that depth,
// or when the time is up, says it is not complete, and the list before is kept beside what it found. A socket made
// after a search, or deeper than it looked, stays in reach until a search finds it.
import { constants } from 'node:fs'
import { access, readdir, readFile } from 'node:fs/promises'
import { posix } from 'node:path'

/** Where to look, and for how long. */
export interface SocketSearch {
  /** The folders to look in, as absolute paths. */
  readonly roots: readonly string[]
  /** How many folders down from each root to look; 0 looks in the root itself only. 8 when left out. */
  readonly maxDepth?: number
  /**
   * Count the depth from / instead of from each root: a folder n names below / is n deep, wherever the search came to
   * it from (a root that is a mount point below another, or the other). Off when left out.
   */
  readonly fromSlash?: boolean
  /** Folders not to look in, as absolute paths, besides those the sandbox empties or the kernel makes up. */
  readonly exclude?: readonly string[]
  /** How long to look for, in milliseconds. 5000 when left out. */
  readonly timeLimitMs?: number
}

export interface SocketSearchResult {
  /** The sockets this user may connect to (the socket file is writable to them), each once, sorted. */
  readonly sockets: string[]
  /** Whether every folder within reach was read: not when the time ran out first, nor when the depth stopped it. */
  readonly complete: boolean
  /** Why not: the time ran out, or folders below the depth searched were left out. */
  readonly stopped?: 'time' | 'depth'
}

/**
 * Never looked in: the folders the sandbox empties (/run, /tmp), and those the kernel makes up, where nothing is a
 * socket of a service's (/proc, /sys, /dev).
 */
const NEVER_LOOKED_IN = ['/proc', '/sys', '/dev', '/run', '/tmp']

/** How many folders are read at once. */
const AT_ONCE = 16

/**
 * Look for sockets this user could connect to, under each root. Symbolic links are not followed, and each folder is
 * read once at most, however many roots lead to it. A folder that cannot be read is passed over. The search stops when
 * the time is up, and says so: a folder that does not answer (a network share that is gone) does not hold it up.
 * @throws when a root or an excluded folder is not an absolute path.
 */
export async function findReachableSockets(search: SocketSearch): Promise<SocketSearchResult> {
  const { roots, maxDepth = 8, exclude = [], timeLimitMs = 5000, fromSlash = false } = search
  for (const folder of [...roots, ...exclude]) {
    if (!posix.isAbsolute(folder)) throw new Error(`findReachableSockets: ${JSON.stringify(folder)} is not an absolute path.`)
  }
  const skipped = [...NEVER_LOOKED_IN, ...exclude].map((folder) => posix.normalize(folder))
  const isSkipped = (path: string): boolean => skipped.some((folder) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`))
  const deadline = Date.now() + timeLimitMs
  const found = new Set<string>()
  const seen = new Set<string>()
  const queue: [string, number][] = []
  const add = (folder: string, depth: number): void => {
    if (seen.has(folder) || isSkipped(folder)) return
    seen.add(folder)
    queue.push([folder, depth])
  }
  for (const root of roots) {
    const folder = posix.normalize(root)
    const depth = fromSlash ? folder.split('/').filter((name) => name !== '').length : 0
    if (depth <= maxDepth) add(folder, depth)
  }
  let late = false
  let deeper = false
  /** Read one folder: its sockets noted, its folders queued. */
  const visit = async (folder: string, depth: number): Promise<void> => {
    const entries = await withinTime(readdir(folder, { withFileTypes: true }), deadline)
    if (entries === 'late') {
      late = true
      return
    }
    for (const entry of entries ?? []) {
      if (late) return
      // A name with a line break in it cannot be a line of the list the sandbox reads: left out, never looked in.
      if (/[\n\r]/.test(entry.name)) continue
      const path = posix.join(folder, entry.name)
      if (entry.isSocket()) {
        const writable = await withinTime(access(path, constants.W_OK).then(() => true), deadline)
        if (writable === 'late') late = true
        else if (writable === true) found.add(path)
      } else if (entry.isDirectory()) {
        if (depth < maxDepth) add(path, depth + 1)
        else if (!isSkipped(path)) deeper = true
      }
    }
  }
  // AT_ONCE folders read at a time, each started as soon as one ends, until none is left or the time is up.
  await new Promise<void>((resolve) => {
    let active = 0
    const pump = (): void => {
      while (!late && active < AT_ONCE && queue.length > 0) {
        const [folder, depth] = queue.shift() ?? ['', 0]
        active += 1
        void visit(folder, depth).finally(() => {
          active -= 1
          pump()
        })
      }
      if (active === 0 && (late || queue.length === 0)) resolve()
    }
    pump()
  })
  return { sockets: [...found].sort(), complete: !late && !deeper, ...(late ? { stopped: 'time' as const } : deeper ? { stopped: 'depth' as const } : {}) }
}

/**
 * Where to look: the mount points of this computer's file systems, as /proc/self/mountinfo lists them, but /proc,
 * /sys, /dev, /run and /tmp and what is mounted in them (the sandbox empties /run and /tmp; the others the kernel makes
 * up); and the home folder. The sandbox shows commands the whole of / (dsh mounts it read-only), so every file system
 * mounted in it is in their reach. Without /proc/self/mountinfo, / alone.
 * @param mountinfo - the text of /proc/self/mountinfo; read from there when left out.
 */
export async function searchRoots(home: string | undefined, mountinfo?: string): Promise<string[]> {
  let text = mountinfo
  if (text === undefined) text = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '')
  const points = text
    .split('\n')
    .map((line) => line.split(' ')[4])
    .filter((point): point is string => point !== undefined && point.startsWith('/'))
    // mountinfo writes a space, a tab, a line break and a backslash in a path as octal escapes.
    .map((point) => point.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8))))
  const roots = [...(points.length === 0 ? ['/'] : points), ...(home === undefined ? [] : [home])]
    .map((root) => posix.normalize(root))
    .filter((root) => !NEVER_LOOKED_IN.some((folder) => root === folder || root.startsWith(`${folder}/`)))
  return [...new Set(roots)].sort()
}

/** What `pending` gives, `undefined` when it fails, or 'late' when the deadline comes first. */
async function withinTime<T>(pending: Promise<T>, deadline: number): Promise<T | undefined | 'late'> {
  const left = deadline - Date.now()
  // Too late already: what was begun is let go, its failure handled (a folder removed meanwhile is no one's error).
  if (left <= 0) {
    pending.catch(() => undefined)
    return 'late'
  }
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), left)
  })
  try {
    return await Promise.race([pending.catch(() => undefined), late])
  } finally {
    clearTimeout(timer)
  }
}
