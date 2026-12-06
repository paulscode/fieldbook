// The watch of a folder that comes, and what comes into it at once: a stand-in for the system's watch that has a
// command make a `.git` in the folder at the very moment the watch of it is made. What the watch is told before then
// it cannot be told by the system, so the folder must be read after its watch is made, never before.
import type * as nodeFs from 'node:fs'
import { mkdirSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { testFolder } from './test-folder.ts'

/** The folders (by name) in which a `.git` is made just as their watch is made, and what was made. */
const plantOnWatch = vi.hoisted(() => ({ names: new Map<string, string>() }))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof nodeFs>()
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      const [path] = args
      // The watch is made by the descriptor's /proc name: the folder it names.
      const folder = typeof path === 'string' ? fs.realpathSync(path) : undefined
      const plant = folder === undefined ? undefined : plantOnWatch.names.get(basename(folder))
      if (folder !== undefined && plant !== undefined) {
        plantOnWatch.names.delete(basename(folder))
        fs.mkdirSync(join(folder, plant, 'objects'), { recursive: true })
      }
      return fs.watch(...args)
    },
  }
})

const { NestedGitWatch } = await import('../src/nested-git.ts')
type Watch = InstanceType<typeof NestedGitWatch>

let root = ''
let project = ''
let watch: Watch | undefined
beforeEach(async () => {
  root = await mkdtemp(join(testFolder(), 'fieldbook-nested-git-race-'))
  project = join(realpathSync(root), 'project')
  await mkdir(project)
  plantOnWatch.names.clear()
})
afterEach(async () => {
  watch?.close()
  watch = undefined
  await rm(root, { recursive: true, force: true })
})

async function until(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe.skipIf(process.platform !== 'linux')('NestedGitWatch, a .git made in a folder as its watch is made (Linux: one watch per folder)', () => {
  function start(): { found: string[]; current: Watch } {
    const found: string[] = []
    watch = new NestedGitWatch(project, { found: (path) => found.push(path), gitdir: () => undefined, degraded: () => undefined }, { recursive: false })
    return { found, current: watch }
  }

  it('reports a .git made in a folder that came, between the folder coming and its watch (`mkdir upper && mkdir upper/.GIT`)', async () => {
    const { found, current } = start()
    await current.start()
    plantOnWatch.names.set('upper', '.GIT')
    await mkdir(join(project, 'upper'))
    await until(() => found.includes('upper/.GIT'), 'upper/.GIT')
  })

  it('reports a .git made in a folder there before, as the watch begins', async () => {
    await mkdir(join(project, 'docs'))
    plantOnWatch.names.set('docs', '.git')
    const { current } = start()
    const reading = await current.start()
    expect([...reading.gits.keys()]).toEqual(['docs/.git'])
  })

  it('reports a .git made in a folder of a tree moved in whole', async () => {
    const { found, current } = start()
    await current.start()
    mkdirSync(join(root, 'stage', 'deep', 'er'), { recursive: true })
    plantOnWatch.names.set('er', '.git')
    await rename(join(root, 'stage'), join(project, 'tree'))
    await until(() => found.includes('tree/deep/er/.git'), 'tree/deep/er/.git')
  })
})
