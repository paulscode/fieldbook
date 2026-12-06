// The way to reach names without a link on the way, for this system (no-follow.ts): Linux's /proc as it is; on macOS
// and Windows the system's handle-relative calls, through koffi from Fieldbook's copy of dsh, which install.json names.
// Loaded once for each install record, and tried again after a failure (setup may have been run since).
import { readInstall } from '../agent/install.ts'
import { noFollowMethod } from '../no-follow.ts'
import type { NoFollowMethod } from '../no-follow.ts'
import { koffiFolderOf, loadKoffi } from './koffi.ts'
import type { Koffi } from './koffi.ts'
import { posixFiles } from './posix.ts'
import { windowsFiles } from './windows.ts'

/** The method of this system with koffi loaded from `koffiFolder`; none where koffi cannot be loaded or bound. */
export function methodWithKoffi(koffiFolder: string, platform: NodeJS.Platform = process.platform, load: (folder: string) => Koffi = loadKoffi): NoFollowMethod {
  if (platform === 'linux') return { kind: 'proc' }
  if (platform !== 'darwin' && platform !== 'win32') return { kind: 'unavailable' }
  try {
    const koffi = load(koffiFolder)
    return platform === 'darwin' ? { kind: 'at', files: posixFiles(koffi) } : { kind: 'nt', files: windowsFiles(koffi) }
  } catch {
    return { kind: 'unavailable' }
  }
}

/**
 * Why this system's method cannot be had with koffi from `koffiFolder` (for doctor), or `undefined` when it can (or
 * none is needed: Linux).
 */
export function koffiProblem(koffiFolder: string, platform: NodeJS.Platform = process.platform, load: (folder: string) => Koffi = loadKoffi): string | undefined {
  if (platform !== 'darwin' && platform !== 'win32') return undefined
  try {
    const koffi = load(koffiFolder)
    if (platform === 'darwin') posixFiles(koffi, { platform })
    else windowsFiles(koffi)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message.split('\n')[0] : String(error)
  }
}

const loaded = new Map<string, Promise<NoFollowMethod>>()

/**
 * The method for this system, with koffi from the dsh install.json names (`<dsh.root>/node_modules/koffi`): Linux's
 * without reading anything; none when there is no install or koffi cannot be loaded.
 */
export function noFollowMethodFor(installJson: string, platform: NodeJS.Platform = process.platform): Promise<NoFollowMethod> {
  if (platform !== 'darwin' && platform !== 'win32') return Promise.resolve(noFollowMethod(platform))
  const known = loaded.get(installJson)
  if (known !== undefined) return known
  const method = (async (): Promise<NoFollowMethod> => {
    const install = await readInstall(installJson).catch(() => undefined)
    return install === undefined ? { kind: 'unavailable' } : methodWithKoffi(koffiFolderOf(install.dsh.root), platform)
  })()
  loaded.set(installJson, method)
  // Not kept when it failed: setup may put koffi there later.
  void method.then((found) => {
    if (found.kind === 'unavailable') loaded.delete(installJson)
  })
  return method
}
