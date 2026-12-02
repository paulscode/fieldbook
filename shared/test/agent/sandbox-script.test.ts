import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkSandboxScript } from '../../src/agent/sandbox-script.ts'
import { fieldbookPaths } from '../../src/paths.ts'
import type { FieldbookPaths } from '../../src/paths.ts'
import { sandboxRunnerScript } from '../../src/sandbox-runner.ts'

const BWRAP = '/usr/bin/bwrap'

let root = ''
let paths: FieldbookPaths
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-script-'))
  paths = fieldbookPaths({ FIELDBOOK_HOME: root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** The script as setup writes it, and the empty file. */
async function install(network: 'ask' | 'allow' = 'ask'): Promise<void> {
  await mkdir(dirname(paths.sandboxRunner), { recursive: true, mode: 0o700 })
  const text = sandboxRunnerScript({ bwrapPath: BWRAP, credentialsFile: paths.credentialsFile, runDir: paths.runDir, emptyFile: paths.emptyFile, network })
  await writeFile(paths.sandboxRunner, text, { mode: 0o700 })
  await chmod(paths.sandboxRunner, 0o700)
  await writeFile(paths.emptyFile, '', { mode: 0o600 })
}

async function messages(network: 'ask' | 'allow' = 'ask', uid?: number): Promise<string[]> {
  return (await checkSandboxScript({ paths, bwrapPath: BWRAP, network, ...(uid === undefined ? {} : { uid }) })).map((finding) => finding.message)
}

describe('the check of the sandbox script', () => {
  it('passes the script Fieldbook writes for this home and these settings, mode 0700, with the empty file', async () => {
    await install('ask')
    await expect(messages('ask')).resolves.toEqual([])
    await install('allow')
    await expect(messages('allow')).resolves.toEqual([])
  })

  it('finds a script for other settings, or changed by a byte, and says how to repair it', async () => {
    await install('allow')
    const [message, ...rest] = await messages('ask')
    expect(rest).toEqual([])
    expect(message).toBe(
      `The sandbox script ${paths.sandboxRunner} is not the one Fieldbook writes for this home and your settings (commands' network: ask): it was changed, or written for other settings. dsh runs every sandboxed command through it, so it decides what commands can reach. Run fieldbook setup again: it writes the script anew.`,
    )
    await install('ask')
    await writeFile(paths.sandboxRunner, `${sandboxRunnerScript({ bwrapPath: BWRAP, credentialsFile: paths.credentialsFile, runDir: paths.runDir, emptyFile: paths.emptyFile, network: 'ask' })}\n`)
    expect(await messages('ask')).toEqual([expect.stringContaining('is not the one Fieldbook writes')])
    // A script for another bwrap is another script.
    expect(await checkSandboxScript({ paths, bwrapPath: '/opt/bwrap', network: 'ask' })).toHaveLength(1)
  })

  it('finds a script others could read or change, or that belongs to another user', async () => {
    await install()
    await chmod(paths.sandboxRunner, 0o755)
    expect(await messages()).toEqual([expect.stringMatching(/has mode 0755; Fieldbook writes it with mode 0700, so that only you can read, change or run it\. Run fieldbook setup again/)])
    await chmod(paths.sandboxRunner, 0o700)
    const other = (process.getuid?.() ?? 0) + 1
    const found = await messages('ask', other)
    // Neither the folder nor the script is that user's.
    expect(found).toEqual([expect.stringContaining('is not a folder of yours that only you can write in'), expect.stringContaining('belongs to another user')])
    await chmod(dirname(paths.sandboxRunner), 0o770)
    expect(await messages()).toEqual([expect.stringContaining('is not a folder of yours that only you can write in')])
  })

  it('finds a script that is missing, or a link', async () => {
    await install()
    await rm(paths.sandboxRunner)
    expect(await messages()).toEqual([`The sandbox script ${paths.sandboxRunner} is missing, and dsh would run every sandboxed command through it. Run fieldbook setup again: it writes the script anew.`])
    await writeFile(join(root, 'elsewhere'), sandboxRunnerScript({ bwrapPath: BWRAP, credentialsFile: paths.credentialsFile, runDir: paths.runDir, emptyFile: paths.emptyFile, network: 'ask' }), { mode: 0o700 })
    await symlink(join(root, 'elsewhere'), paths.sandboxRunner)
    expect(await messages()).toEqual([expect.stringContaining('is not a plain file (it is a link, or a folder)')])
  })

  it('finds the empty file missing, or not empty', async () => {
    await install()
    await rm(paths.emptyFile)
    expect(await messages()).toEqual([expect.stringContaining(`${paths.emptyFile} is missing: the sandbox script shows it to commands in place of dsh's credentials file`)])
    await writeFile(paths.emptyFile, 'something')
    expect(await messages()).toEqual([expect.stringContaining(`${paths.emptyFile} is not an empty file`)])
  })

  it("says so when the script cannot be made for this home's paths", async () => {
    await install()
    const found = await checkSandboxScript({ paths, bwrapPath: 'bwrap', network: 'ask' })
    expect(found).toEqual([{ code: 'sandbox-script', message: expect.stringMatching(/^Fieldbook cannot make its sandbox script for this home: .*bwrapPath must be an absolute path.* Run fieldbook setup again/) }])
  })
})
