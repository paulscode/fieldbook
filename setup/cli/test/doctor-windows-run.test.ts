// doctor on Windows: one command through the installed runner (shared's checkWindowsRunner), said as a check of its own.
import { describe, expect, it } from 'vitest'
import type { FieldbookPaths, InstallRecord, WindowsRunnerOptions } from '@fieldbook/shared'
import { windowsOlderCommandsCheck, windowsRunnerRunCheck, windowsTooManyInnerCheck } from '../src/commands/doctor.ts'
import type { Io } from '../src/context.ts'

const PATHS = { configDir: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\config' } as FieldbookPaths
const INSTALL = { node: { path: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\node\\24.22.3\\node.exe' } } as InstallRecord
const SANDBOX = { windowsRunner: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\windows\\fieldbook-sandbox.mjs', koffi: 'C:\\Users\\you\\AppData\\Local\\Fieldbook\\data\\dsh\\0.2.2-rc.5\\node_modules\\koffi' }

describe("doctor's command through the Windows sandbox", () => {
  it("runs it with Fieldbook's Node and the installed runner, and says how long it took", async () => {
    const asked: Omit<WindowsRunnerOptions, 'network'>[] = []
    const io = { windowsRunnerCheck: async (options: Omit<WindowsRunnerOptions, 'network'>) => (asked.push(options), { ok: true as const, ms: 412 }) } as unknown as Io
    expect(await windowsRunnerRunCheck(io, PATHS, INSTALL, SANDBOX)).toMatchObject({ id: 'sandbox-run', mark: 'ok', headline: 'A command ran through the sandbox as fieldbook-sandbox (412 ms)' })
    expect(asked).toEqual([{ kind: 'windows', nodePath: INSTALL.node.path, scriptPath: SANDBOX.windowsRunner, koffiFolder: SANDBOX.koffi, group: 'fieldbook-sandboxes', accounts: { offline: { name: 'fieldbook-sandbox', passwordFile: `${PATHS.configDir}\\fieldbook-sandbox.dpapi` }, online: { name: 'fieldbook-sandboxnet', passwordFile: `${PATHS.configDir}\\fieldbook-sandboxnet.dpapi` } } }])
  })

  it("fails plainly with the runner's message", async () => {
    const io = { windowsRunnerCheck: async () => ({ ok: false as const, message: 'fieldbook-sandbox: the second stage ended (0xC0000142)' }) } as unknown as Io
    const result = await windowsRunnerRunCheck(io, PATHS, INSTALL, SANDBOX)
    expect(result).toMatchObject({ id: 'sandbox-run', mark: 'fail', headline: "A command could not run through Fieldbook's sandbox: fieldbook-sandbox: the second stage ended (0xC0000142)" })
  })
})

describe("doctor's note of commands from before a folder's permissions were renewed", () => {
  const generation = 'a'.repeat(32)
  const earlier = 'b'.repeat(32)
  const record = { v: 1 as const, reads: [], projects: [{ folder: 'C:\\p', real: 'C:\\p', generation, ids: { groupSid: 'S-1-5-21-1', personSid: 'S-1-5-21-2', projectSid: 'S-1-4-1-1-2' }, root: [], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }] }
  const paths = { stateDir: 'C:\\state' } as FieldbookPaths

  it('says, as a note (never a failure), which folder, how many, what they are, that they can write what was moved out, and how to stop them', async () => {
    const io = { windowsRunningCommands: async () => [{ file: 'x', generation: earlier, pid: 4242, command: 'npm run dev' }, { file: 'y', generation, command: 'npm test' }] } as unknown as Io
    const found = await windowsOlderCommandsCheck(io, paths, record)
    expect(found).toMatchObject({ id: 'windows-older-commands', mark: 'info' })
    expect(found?.headline).toMatch(/^A command the agent started in C:\\p before Fieldbook last renewed that folder's permissions is still running \(`npm run dev`\)\. Until it ends, files and folders moved out of the folder can still be written through it: by it, and by later commands that change what it runs or reloads .* To stop it: Stop in Fieldbook's panel, .* end process 4242/)
  })

  it('says nothing where only commands of the present generation run, or none, or they cannot be told', async () => {
    for (const running of [[{ file: 'y', generation }], [], 'unknown' as const]) {
      const io = { windowsRunningCommands: async () => running } as unknown as Io
      expect(await windowsOlderCommandsCheck(io, paths, record)).toBeUndefined()
    }
  })
})

describe("doctor's warning of a folder with too many of the person's things to rewrite", () => {
  it('says it from the record (no agent needed), naming the folder, and that commands still run', () => {
    const project = { folder: 'C:\\p', real: 'C:\\p', ids: { groupSid: 'S-1-5-21-1', personSid: 'S-1-5-21-2', projectSid: 'S-1-4-1-1-2' }, root: [], label: undefined, protected: [], grantedAt: 1, refreshedAt: 1 }
    expect(windowsTooManyInnerCheck({ v: 1, reads: [], projects: [project] })).toBeUndefined()
    const found = windowsTooManyInnerCheck({ v: 1, reads: [], projects: [{ ...project, tooManyInner: true }] })
    expect(found).toMatchObject({ id: 'windows-access-inner', mark: 'warn' })
    expect(found?.headline).toMatch(/^In C:\\p, more than 1000 of your files and folders .* The agent's commands still run there/)
  })
})
