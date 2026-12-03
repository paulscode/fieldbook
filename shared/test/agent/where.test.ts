import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentFiles } from '../../src/agent/files.ts'
import { identityOf } from '../../src/agent/processes.ts'
import { isLive, locateAgent, parseWhere, readWhere, removeWhere, runningElsewhere, thisMachine, writeWhere } from '../../src/agent/where.ts'
import type { WhereRecord } from '../../src/agent/where.ts'
import { fieldbookPaths, runDirName } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'

const linux = process.platform === 'linux'

let root = ''
/** One person's Fieldbook, seen from a session with a runtime folder and from one without. */
let withRuntime: FieldbookPaths
let withoutRuntime: FieldbookPaths
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-where-'))
  const runtime = join(root, 'runtime')
  await mkdir(runtime, { mode: 0o700 })
  await chmod(runtime, 0o700)
  withRuntime = fieldbookPaths({ HOME: join(root, 'home'), XDG_RUNTIME_DIR: runtime })
  withoutRuntime = fieldbookPaths({ HOME: join(root, 'home') })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A record naming this test's own process, which is alive, as the supervisor. */
async function recordOfThisProcess(runDir: string): Promise<WhereRecord> {
  const machine = await thisMachine()
  return { version: 1, runDir, host: machine.host, bootId: machine.bootId, supervisor: await identityOf(process.pid) }
}

describe('agent.where', () => {
  it('is in the data folder, the same for every session; the runtime folders differ', () => {
    expect(withRuntime.runDir).toBe(join(root, 'runtime', runDirName(withRuntime.dataDir)))
    expect(withoutRuntime.runDir).toBe(join(withoutRuntime.dataDir, 'run'))
    expect(agentFiles(withRuntime).where).toBe(agentFiles(withoutRuntime).where)
    expect(agentFiles(withRuntime).where).toBe(join(withRuntime.dataDir, 'agent.where'))
    expect(agentFiles(withoutRuntime, withRuntime.runDir)).toMatchObject({
      runDir: withRuntime.runDir,
      socket: join(withRuntime.runDir, 'agent.sock'),
      record: withRuntime.agentJson,
      clientsDir: withRuntime.clientsDir,
      log: withoutRuntime.agentLog,
    })
  })

  it('round-trips, readable by the person alone, and refuses what is not a record', async () => {
    const file = agentFiles(withRuntime).where
    await expect(readWhere(file)).resolves.toBeUndefined()
    const record: WhereRecord = { version: 1, runDir: '/run/user/1000/fieldbook', host: 'your-computer', bootId: 'b', supervisor: { pid: 4242, startTime: '123' } }
    await writeWhere(file, record)
    await expect(readWhere(file)).resolves.toEqual(record)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    for (const value of [
      { ...record, version: 2 },
      { ...record, runDir: 'run' },
      { ...record, supervisor: { pid: 1, startTime: '1' } },
      { ...record, supervisor: { pid: 4242, startTime: 'soon' } },
      { ...record, host: 7 },
      [record],
    ]) {
      expect(parseWhere(value)).toBeUndefined()
    }
    await writeFile(file, '{ half')
    await expect(readWhere(file)).resolves.toBeUndefined()
  })

  it.skipIf(!linux)('counts a supervisor as alive only on this computer, in this boot, and the very process', async () => {
    const machine = await thisMachine()
    const live = await recordOfThisProcess(withRuntime.runDir)
    expect(await isLive(live, machine)).toBe(true)
    expect(await isLive({ ...live, host: `${hostname()}-other` }, machine)).toBe(false)
    expect(await isLive({ ...live, bootId: '00000000-0000-0000-0000-000000000000' }, machine)).toBe(false)
    expect(await isLive({ ...live, supervisor: { pid: process.pid, startTime: '1' } }, machine)).toBe(false)
    expect(await isLive({ ...live, supervisor: { pid: 2147483646, startTime: live.supervisor.startTime } }, machine)).toBe(false)
    expect(await isLive({ ...live, supervisor: { pid: process.pid, startTime: null } }, machine)).toBe(false)
  })

  it.skipIf(!linux)("leads a session to the live agent's runtime folder, and to its own otherwise", async () => {
    const files = agentFiles(withoutRuntime)
    await expect(locateAgent(withoutRuntime)).resolves.toEqual(files)
    await writeWhere(files.where, await recordOfThisProcess(withRuntime.runDir))
    await expect(locateAgent(withoutRuntime)).resolves.toEqual(agentFiles(withoutRuntime, withRuntime.runDir))
    await expect(runningElsewhere(withoutRuntime)).resolves.toMatchObject({ runDir: withRuntime.runDir })
    // The session whose folder it is: nothing elsewhere.
    await expect(runningElsewhere(withRuntime)).resolves.toBeUndefined()
    await expect(locateAgent(withRuntime)).resolves.toEqual(agentFiles(withRuntime))
    // A live record that names a folder that is not one of this home's leads nowhere either: another home's run
    // folder, a folder of the old name, or one inside this home's.
    for (const runDir of [join(root, 'other', 'data', 'run'), join(root, 'runtime', 'fieldbook'), join(withRuntime.runDir, 'inner')]) {
      await writeWhere(files.where, await recordOfThisProcess(runDir))
      await expect(runningElsewhere(withoutRuntime)).resolves.toBeUndefined()
      await expect(locateAgent(withoutRuntime)).resolves.toEqual(files)
    }
    // A record of a supervisor that has gone leads nowhere.
    await writeWhere(files.where, { ...(await recordOfThisProcess(withRuntime.runDir)), supervisor: { pid: 2147483646, startTime: '1' } })
    await expect(locateAgent(withoutRuntime)).resolves.toEqual(files)
  })

  it('is removed only by the supervisor it names', async () => {
    const file = agentFiles(withRuntime).where
    const record = await recordOfThisProcess(withRuntime.runDir)
    await writeWhere(file, record)
    await removeWhere(file, { pid: record.supervisor.pid + 1, startTime: record.supervisor.startTime })
    await expect(readWhere(file)).resolves.toEqual(record)
    await removeWhere(file, record.supervisor)
    await expect(readWhere(file)).resolves.toBeUndefined()
  })
})
