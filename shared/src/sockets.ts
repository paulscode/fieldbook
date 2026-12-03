// Sockets on this computer that a command in the sandbox could connect to.
//
// The sandbox script empties /run and /tmp, where most services keep their sockets, and hides the sockets of a few
// services that keep theirs elsewhere (sandbox-runner.ts). Any other service that listens on a socket in a folder
// commands can see is in their reach: a VPN daemon's, a Tor control socket in the home folder, a database's. Setup
// and `fieldbook doctor` are to look for such sockets here and keep what they find in install.json (they do not
// yet), and the script hides each socket listed there. A socket made after that stays in reach until doctor looks
// again.
import { constants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { posix } from 'node:path'

/** Where to look, and for how long. */
export interface SocketSearch {
  /** The folders to look in, as absolute paths. */
  readonly roots: readonly string[]
  /** How many folders down from each root to look; 0 looks in the root itself only. 8 when left out. */
  readonly maxDepth?: number
  /** Folders not to look in, as absolute paths, besides those the sandbox empties or the kernel makes up. */
  readonly exclude?: readonly string[]
  /** How long to look for, in milliseconds. 5000 when left out. */
  readonly timeLimitMs?: number
}

export interface SocketSearchResult {
  /** The sockets this user may connect to (the socket file is writable to them), each once, sorted. */
  readonly sockets: string[]
  /** Whether every folder within reach was read: not when the time ran out first. */
  readonly complete: boolean
}

/**
 * Never looked in: the folders the sandbox empties (/run, /tmp), and those the kernel makes up, where nothing is a
 * socket of a service's (/proc, /sys, /dev).
 */
const NEVER_LOOKED_IN = ['/proc', '/sys', '/dev', '/run', '/tmp']

/**
 * Look for sockets this user could connect to, under each root. Symbolic links are not followed, so a folder is
 * read once at most and only where it is. A folder that cannot be read is passed over. The search stops when the time
 * is up, and says so: a folder that does not answer (a network share that is gone) does not hold it up.
 * @throws when a root or an excluded folder is not an absolute path.
 */
export async function findReachableSockets(search: SocketSearch): Promise<SocketSearchResult> {
  const { roots, maxDepth = 8, exclude = [], timeLimitMs = 5000 } = search
  for (const folder of [...roots, ...exclude]) {
    if (!posix.isAbsolute(folder)) throw new Error(`findReachableSockets: ${JSON.stringify(folder)} is not an absolute path.`)
  }
  const skipped = [...NEVER_LOOKED_IN, ...exclude].map((folder) => posix.normalize(folder))
  const isSkipped = (path: string): boolean => skipped.some((folder) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`))
  const deadline = Date.now() + timeLimitMs
  const found = new Set<string>()
  const queue: [string, number][] = roots.map((root) => [posix.normalize(root), 0])
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [folder, depth] = next
    if (isSkipped(folder)) continue
    const entries = await withinTime(readdir(folder, { withFileTypes: true }), deadline)
    if (entries === 'late') return { sockets: [...found].sort(), complete: false }
    for (const entry of entries ?? []) {
      const path = posix.join(folder, entry.name)
      if (entry.isSocket()) {
        const writable = await withinTime(access(path, constants.W_OK).then(() => true), deadline)
        if (writable === 'late') return { sockets: [...found].sort(), complete: false }
        if (writable === true) found.add(path)
      } else if (entry.isDirectory() && depth < maxDepth) {
        queue.push([path, depth + 1])
      }
    }
  }
  return { sockets: [...found].sort(), complete: true }
}

/** What `pending` gives, `undefined` when it fails, or 'late' when the deadline comes first. */
async function withinTime<T>(pending: Promise<T>, deadline: number): Promise<T | undefined | 'late'> {
  const left = deadline - Date.now()
  if (left <= 0) return 'late'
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
