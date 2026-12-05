// The birth-time probe reaches undo: AgentCheckpoints gives the service a probe of Fieldbook's own cache and state
// folders (birth-times.ts), and the service gives it to restoreFiles. Both modules are stood in for, to see what each
// is given.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as BirthTimes from '../../src/checkpoints/birth-times.ts'
import type * as Restore from '../../src/checkpoints/restore.ts'
import type { RestoreOptions } from '../../src/checkpoints/restore.ts'
import type * as Service from '../../src/checkpoints/service.ts'

const probed = vi.hoisted(() => [] as { device: number; folders: readonly string[] }[])
const given = vi.hoisted(() => [] as RestoreOptions[])

vi.mock('../../src/checkpoints/birth-times.ts', async (original) => ({
  ...(await original<typeof BirthTimes>()),
  realBirthTimes: async (device: number, folders: readonly string[]) => (probed.push({ device, folders }), true),
}))
vi.mock('../../src/checkpoints/restore.ts', async (original) => {
  const actual = await original<typeof Restore>()
  return {
    ...actual,
    restoreFiles: async (...args: Parameters<typeof actual.restoreFiles>) => {
      given.push(args[2])
      await args[2].realBirthTimes?.(42)
      return actual.restoreFiles(...args)
    },
  }
})

const serviceOptions = vi.hoisted(() => [] as unknown[])
vi.mock('../../src/checkpoints/service.ts', async (original) => {
  const actual = await original<typeof Service>()
  class Recorded extends actual.CheckpointService {
    constructor(options: ConstructorParameters<typeof actual.CheckpointService>[0]) {
      super(options)
      serviceOptions.push(options)
    }
  }
  return { ...actual, CheckpointService: Recorded }
})

const { AgentCheckpoints } = await import('../../src/checkpoints/agent.ts')
const { CheckpointService, DEFAULT_CHECKPOINT_SETTINGS } = await import('../../src/checkpoints/service.ts')
const { fieldbookPaths } = await import('../../src/paths.ts')

let base = ''
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fieldbook-birth-wiring-'))
  probed.length = 0
  given.length = 0
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('the birth-time probe, from the agent to undo', () => {
  it("is given to restoreFiles by the service, which undo then asks", async () => {
    const asked: number[] = []
    const service = new CheckpointService({
      root: join(base, 'state', 'checkpoints'),
      settings: async () => DEFAULT_CHECKPOINT_SETTINGS,
      refusal: () => undefined,
      realBirthTimes: async (device) => (asked.push(device), false),
      log: () => undefined,
    })
    const project = join(base, 'project')
    await mkdir(project)
    await writeFile(join(project, 'keep.ts'), 'keep\n')
    const before = await service.snapshot(project)
    await service.openTurn(project, 's', 1, Date.now())
    await writeFile(join(project, 'made.ts'), 'made\n')
    const after = await service.snapshot(project)
    const attribution = { otherSessions: 0, backgroundCommands: false, own: new Set<string>(), others: new Set<string>() }
    await service.closeTurn({ folder: project, sessionId: 's', turn: 1, startedAt: before.startedAt, endedAt: Date.now(), before, after, late: false, attribution })
    const plan = await service.undoPlan(project, 's', 1)
    const outcome = await service.undo(project, 's', 1, plan.token, [])
    expect(outcome.deleted).toEqual(['made.ts'])
    expect(given).toHaveLength(1)
    expect(asked).toEqual([42])
  })

  it("is the probe of Fieldbook's cache and state folders, in the agent's service", async () => {
    const env = { FIELDBOOK_HOME: join(base, 'fb'), PATH: process.env['PATH'], HOME: join(base, 'home') }
    const paths = fieldbookPaths(env)
    serviceOptions.length = 0
    void new AgentCheckpoints({ paths, env, log: () => undefined })
    const options = serviceOptions[0] as { realBirthTimes?: (device: number) => Promise<boolean> } | undefined
    expect(await options?.realBirthTimes?.(7)).toBe(true)
    expect(probed).toEqual([{ device: 7, folders: [paths.cacheDir, paths.stateDir] }])
  })
})
