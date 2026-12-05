// The order of a folder's first snapshot and the ones asked for after prepare returned, with the folder's path
// resolved slowly while prepare runs: on a loaded machine, a path asked for later can be resolved first. Nothing here
// waits on time: the slow resolutions wait for turns of the event loop, a fixed number of them.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as FsPromises from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({ slow: false }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    // While `slow`, each path is resolved only after many turns of the event loop: as a loaded machine may.
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (gate.slow) for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve))
      return actual.realpath(...args)
    },
  }
})

const { CheckpointService, DEFAULT_CHECKPOINT_SETTINGS } = await import('../../src/checkpoints/service.ts')

let base = ''
let project = ''
const notes: string[] = []

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fieldbook-ckpt-order-'))
  project = join(base, 'project')
  await mkdir(project)
  notes.length = 0
})
afterEach(async () => {
  gate.slow = false
  await rm(base, { recursive: true, force: true })
})

describe('prepare', () => {
  it('puts the first snapshot in line before it returns, however slowly the folder\'s path is resolved', async () => {
    const service = new CheckpointService({ root: join(base, 'state', 'checkpoints'), settings: async () => DEFAULT_CHECKPOINT_SETTINGS, refusal: () => undefined, log: (line) => notes.push(line) })
    await writeFile(join(project, 'a'), '1')
    gate.slow = true
    expect(await service.prepare(project)).toEqual({ state: 'preparing' })
    // Asked for once prepare has returned, its path resolved at once: it still waits for the first snapshot.
    gate.slow = false
    await service.snapshot(project)
    expect(await service.prepare(project)).toEqual({ state: 'ready' })
    expect(notes.filter((line) => line.startsWith('checkpoints: first snapshot of'))).toHaveLength(1)
  })
})
