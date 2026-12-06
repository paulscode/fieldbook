import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkRunFolder, makeRunFolder, runFolderFindings, RunFolderError, SOCKET_PATH_LIMIT, socketPathProblem } from '../../src/agent/run-folder.ts'

let root = ''
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fieldbook-run-folder-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('the runtime folder on disk', () => {
  it('is made when missing, its parent too, mode 0700', async () => {
    const folder = join(root, 'data', 'run')
    await makeRunFolder(folder)
    expect((await stat(folder)).mode & 0o777).toBe(0o700)
    expect((await stat(join(root, 'data'))).mode & 0o777).toBe(0o700)
    // Again: it is there, and it is fine.
    await makeRunFolder(folder)
  })

  it('is refused when it is a link, even to a private folder, and nothing is made where the link leads', async () => {
    const elsewhere = join(root, 'elsewhere')
    await mkdir(elsewhere, { mode: 0o700 })
    const folder = join(root, 'run')
    await symlink(elsewhere, folder)
    const refused = makeRunFolder(folder)
    await expect(refused).rejects.toBeInstanceOf(RunFolderError)
    await expect(makeRunFolder(folder)).rejects.toThrow(
      `${folder} is a link (to ${elsewhere}), not a folder. Fieldbook keeps the running agent's files there (its control socket, its record, dsh's copy of the patch) and starts dsh in it, so it uses it only as a folder of your own that only you may enter (mode 0700). Remove the link (Fieldbook makes the folder again), then try again.`,
    )
    expect(await readdir(elsewhere)).toEqual([])
  })

  it('is refused when it is not a folder, has another mode, or belongs to another user, and its mode is left alone', async () => {
    const file = join(root, 'file')
    await writeFile(file, '')
    await expect(checkRunFolder(file)).rejects.toThrow(/is not a folder\. .*Move it out of the way/)
    const open = join(root, 'open')
    await mkdir(open)
    await chmod(open, 0o755)
    await expect(makeRunFolder(open)).rejects.toThrow(`${open} has mode 0755, not 0700.`)
    await expect(makeRunFolder(open)).rejects.toThrow(`Run chmod 700 ${open}, then try again.`)
    expect((await stat(open)).mode & 0o777).toBe(0o755)
    const theirs = join(root, 'theirs')
    await mkdir(theirs, { mode: 0o700 })
    const uid = (await stat(theirs)).uid
    await expect(checkRunFolder(theirs, { uid: uid + 1 })).rejects.toThrow(`${theirs} belongs to another user (user ID ${uid}).`)
    await checkRunFolder(theirs, { uid })
  })

  it("on Windows, where mode bits and user IDs say nothing, says who may enter it was not checked; a link or a file is still refused", async () => {
    const windows = { platform: 'win32', uid: undefined } as const
    const open = join(root, 'open')
    await mkdir(open, { mode: 0o755 })
    const notChecked = { kind: 'not-checked', what: 'was not checked for who else may read or change it: Fieldbook checks that on Windows once DeepSeek Harness is installed' }
    expect(await checkRunFolder(open, windows)).toEqual(notChecked)
    expect(await makeRunFolder(join(root, 'new'), windows)).toEqual(notChecked)
    expect(await runFolderFindings(open, windows)).toEqual([{ code: 'access-not-checked', message: `${open}, where the agent's files for this start are, ${notChecked.what}.`, warning: true }])
    const file = join(root, 'file')
    await writeFile(file, '')
    await expect(checkRunFolder(file, windows)).rejects.toThrow(/is not a folder/)
    expect(await runFolderFindings(file, windows)).toEqual([{ code: 'run-folder', message: expect.stringContaining('is not a folder') }])
    // Elsewhere the folder is checked when it is made (makeRunFolder), and the privacy check adds nothing.
    expect(await checkRunFolder(open, { platform: 'darwin' }).catch((error: Error) => error.message)).toMatch(/has mode 0755, not 0700/)
    expect(await runFolderFindings(open, { platform: 'linux' })).toEqual([])
    expect(await makeRunFolder(join(root, 'private'))).toEqual({ kind: 'ok' })
  })
})

describe("the control socket's path", () => {
  it('fits up to the limit of this system, 108 bytes on Linux and 104 elsewhere, and is refused beyond it with a plain message', () => {
    expect(SOCKET_PATH_LIMIT).toBe(process.platform === 'linux' ? 108 : 104)
    const at = (bytes: number): string => `/${'x'.repeat(bytes - '/agent.sock'.length - 1)}/agent.sock`
    expect(socketPathProblem(at(SOCKET_PATH_LIMIT))).toBeUndefined()
    const long = at(SOCKET_PATH_LIMIT + 1)
    expect(socketPathProblem(long)).toBe(
      `The agent's control socket would be ${long}, a path of ${SOCKET_PATH_LIMIT + 1} bytes, and this system allows at most ${SOCKET_PATH_LIMIT} for a socket. Give Fieldbook a shorter data folder (FIELDBOOK_HOME, or XDG_DATA_HOME), or set XDG_RUNTIME_DIR to a short folder of your own of mode 0700 (such as /run/user/<your user ID>), where Fieldbook then keeps the agent's files.`,
    )
    // Bytes, not characters.
    expect(socketPathProblem(`/${'é'.repeat(60)}/agent.sock`, 108)).toMatch(/a path of 132 bytes/)
  })
})
