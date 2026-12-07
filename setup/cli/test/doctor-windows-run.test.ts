// doctor on Windows: one command through the installed runner (shared's checkWindowsRunner), said as a check of its own.
import { describe, expect, it } from 'vitest'
import type { FieldbookPaths, InstallRecord, WindowsRunnerOptions } from '@fieldbook/shared'
import { windowsRunnerRunCheck } from '../src/commands/doctor.ts'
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
