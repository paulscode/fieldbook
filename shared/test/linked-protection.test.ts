import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CheckFinding } from '../src/agent/files.ts'
import { forgetLinkedPlans, LINE_BREAK_WHY, LinkedProtection, LinkedSessions, linkedFilesFileOf, linkedFilesText, linkedSessionFolderHandler, MAX_LINKED_MOUNTS, planLinkedFiles, TOO_MANY_WHY } from '../src/linked-protection.ts'
import type { LinkedFiles } from '../src/linked-files.ts'
import { testFolder } from './test-folder.ts'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const step of cleanup.splice(0)) step()
})

/** pnpm's layout: node_modules/.pnpm/<name>@1.0.0/node_modules/<name>/<file>, with its own two files beside them. */
function pnpmFiles(root: string, packages: number, files = 3): { files: string[]; mixed: string[] } {
  const found: string[] = []
  for (let at = 0; at < packages; at += 1) {
    for (let file = 0; file < files; file += 1) found.push(`${root}/node_modules/.pnpm/p${String(at)}@1.0.0/node_modules/p${String(at)}/lib/f${String(file)}.js`)
  }
  return { files: found, mixed: [root, `${root}/node_modules`, `${root}/node_modules/.pnpm`] }
}

describe('planLinkedFiles: what to keep read-only, in at most MAX_LINKED_MOUNTS mounts', () => {
  it('keeps a few files one by one, with each folder on the way to them, shallowest first', () => {
    const result = planLinkedFiles('/p', ['/p/a/b/one.js', '/p/a/two.js'], ['/p', '/p/a', '/p/a/b'])
    expect(result).toEqual({ ok: true, plan: { pins: ['/p/a', '/p/a/b'], files: ['/p/a/b/one.js', '/p/a/two.js'], folders: [] } })
  })

  it("keeps a folder that holds nothing of the project's own read-only whole: the highest such folder", () => {
    const { files, mixed } = pnpmFiles('/p', 2)
    expect(planLinkedFiles('/p', files, mixed)).toEqual({
      ok: true,
      plan: { pins: ['/p/node_modules', '/p/node_modules/.pnpm'], files: [], folders: ['/p/node_modules/.pnpm/p0@1.0.0', '/p/node_modules/.pnpm/p1@1.0.0'] },
    })
    // A package with a file of its own (built by its install script) is kept file by file, down to that folder.
    const built = planLinkedFiles('/p', ['/p/node_modules/.pnpm/b@1.0.0/node_modules/b/lib/x.js', '/p/node_modules/.pnpm/b@1.0.0/node_modules/b/index.js'], [...mixed, '/p/node_modules/.pnpm/b@1.0.0/node_modules/b/build'])
    expect(built).toEqual({
      ok: true,
      plan: {
        pins: ['/p/node_modules', '/p/node_modules/.pnpm', '/p/node_modules/.pnpm/b@1.0.0', '/p/node_modules/.pnpm/b@1.0.0/node_modules', '/p/node_modules/.pnpm/b@1.0.0/node_modules/b'],
        files: ['/p/node_modules/.pnpm/b@1.0.0/node_modules/b/index.js'],
        folders: ['/p/node_modules/.pnpm/b@1.0.0/node_modules/b/lib'],
      },
    })
  })

  it('keeps the folder that holds the most of them whole, deepest first, when they are more than the mounts allowed', () => {
    // 500 packages, 50 000 files: node_modules/.pnpm whole, with its lock.yaml.
    const { files, mixed } = pnpmFiles('/p', 500, 100)
    expect(planLinkedFiles('/p', files, mixed)).toEqual({ ok: true, plan: { pins: ['/p/node_modules'], files: [], folders: ['/p/node_modules/.pnpm'] } })
    // Two stores of packages, in two workspaces: each one's .pnpm, not the whole project.
    const two = [...pnpmFiles('/p/a', 40).files, ...pnpmFiles('/p/b', 40).files]
    const twoMixed = [...pnpmFiles('/p/a', 0).mixed, ...pnpmFiles('/p/b', 0).mixed, '/p']
    expect(planLinkedFiles('/p', two, twoMixed)).toEqual({ ok: true, plan: { pins: ['/p/a', '/p/b', '/p/a/node_modules', '/p/b/node_modules'], files: [], folders: ['/p/a/node_modules/.pnpm', '/p/b/node_modules/.pnpm'] } })
    // Never more than the mounts allowed.
    for (const count of [1, 31, 32, 33, 64, 1000]) {
      const scattered = Array.from({ length: count }, (_, at) => `/p/d${String(at % 7)}/e${String(at % 13)}/f${String(at)}.js`)
      const result = planLinkedFiles('/p', scattered, ['/p', ...Array.from({ length: 7 }, (_, at) => `/p/d${String(at)}`), ...scattered.map((file) => file.slice(0, file.lastIndexOf('/')))])
      expect(result.ok, String(count)).toBe(true)
      if (result.ok) expect(result.plan.pins.length + result.plan.files.length + result.plan.folders.length).toBeLessThanOrEqual(MAX_LINKED_MOUNTS)
    }
  })

  it('never keeps the folder itself read-only: too many at its top is refused', () => {
    const top = Array.from({ length: MAX_LINKED_MOUNTS + 1 }, (_, at) => `/p/f${String(at)}.js`)
    expect(planLinkedFiles('/p', top, ['/p'])).toEqual({ ok: false, why: TOO_MANY_WHY })
    expect(planLinkedFiles('/p', top.slice(1), ['/p']).ok).toBe(true)
  })

  it('refuses a path with a line break, which the script reads a line at a time', () => {
    expect(planLinkedFiles('/p', ['/p/a\nb/c.js'], ['/p', '/p/a\nb'])).toEqual({ ok: false, why: LINE_BREAK_WHY })
  })

  it('writes each folder as a section the script reads, and leaves out a folder with a line break in its path', () => {
    const text = linkedFilesText([
      { real: '/p', ok: true, plan: { pins: ['/p/n'], files: ['/p/n/a.js'], folders: ['/p/n/b'] } },
      { real: '/q', ok: false, why: 'it is\ntoo big' },
      { real: '/r\nfolder /p', ok: true, plan: { pins: [], files: [], folders: [] } },
    ])
    expect(text.split('\n').slice(1)).toEqual(['folder /p', 'ok', 'pin /p/n', 'file /p/n/a.js', 'dir /p/n/b', 'folder /q', 'refuse it is too big', ''])
  })
})

describe('LinkedProtection: the supervisor looks folders through and writes the plan', () => {
  function project(): { root: string; folder: string; store: string; file: string } {
    const root = mkdtempSync(join(testFolder(), 'linked-plan-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const folder = join(realpathSync(root), 'project')
    const store = join(realpathSync(root), 'store')
    mkdirSync(join(folder, 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(store)
    writeFileSync(join(folder, 'package.json'), '{}')
    writeFileSync(join(folder, 'node_modules', '.modules.yaml'), '')
    writeFileSync(join(store, 'index.js'), 'store')
    linkSync(join(store, 'index.js'), join(folder, 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg', 'index.js'))
    mkdirSync(join(root, 'data'))
    return { root, folder, store, file: join(root, 'data', 'linked-files') }
  }

  it("writes each folder's plan, and the warning doctor shows, which says what commands cannot do", async () => {
    const { folder, file } = project()
    const findings: CheckFinding[][] = []
    const protection = new LinkedProtection({ file, findings: (each) => findings.push(each) })
    await protection.reset()
    expect(readFileSync(file, 'utf8').split('\n').slice(1)).toEqual([''])
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8').split('\n').slice(1)).toEqual([`folder ${folder}`, 'ok', `pin ${folder}/node_modules`, `dir ${folder}/node_modules/.pnpm`, ''])
    const finding = findings.at(-1)?.[0]
    expect(finding).toMatchObject({ code: 'project-hard-links', row: folder, warning: true })
    expect(finding?.message).toContain('has 1 file that is a hard link (node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.js)')
    expect(finding?.message).toContain('Commands in the sandbox can read it but not change, move or remove it')
    expect(finding?.message).toContain('Fieldbook keeps node_modules/.pnpm read-only whole')
    expect(finding?.message).toContain("set packageImportMethod: copy in the project's pnpm-workspace.yaml")
    // Where Fieldbook's sandbox does not run the commands (it could not be set up), the warning says nothing is kept.
    const unkept: CheckFinding[][] = []
    await new LinkedProtection({ file, findings: (each) => unkept.push(each), enforced: () => false }).ensure(folder, 5000)
    expect(unkept.at(-1)?.[0]?.message).toContain("Fieldbook's sandbox, which keeps such files read-only, is not running the agent's commands here (doctor says why), so a command that changes one changes it everywhere it is")
  })

  it('looks again when what it kept read-only is no longer there, or a session starts; not otherwise', async () => {
    const { folder, file } = project()
    let looks = 0
    const protection = new LinkedProtection({
      file,
      find: async (real) => {
        looks += 1
        const { findLinkedFiles } = await import('../src/linked-files.ts')
        return findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })
      },
    })
    await protection.ensure(folder, 5000)
    await protection.ensure(folder, 5000)
    expect(looks).toBe(1)
    // Moved aside, by something outside the sandbox: looked through again before the next command.
    renameSync(join(folder, 'node_modules', '.pnpm'), join(folder, 'node_modules', '.pnpm-old'))
    await protection.ensure(folder, 5000)
    expect(looks).toBe(2)
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules/.pnpm-old\n`)
    // A session starting: afresh.
    await protection.ensure(folder, 5000, { fresh: true })
    expect(looks).toBe(3)
  })

  it('fails closed: a look that is not whole, or that failed, keeps the folder read-only, and says why', async () => {
    const { folder, file } = project()
    const partial: LinkedFiles = { files: [], count: 0, partial: true, unreadable: [`${folder}/secret: EACCES: permission denied`], mixed: [] }
    const findings: CheckFinding[][] = []
    const protection = new LinkedProtection({ file, find: () => Promise.resolve(partial), findings: (each) => findings.push(each) })
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse Fieldbook could not look through all of it for files that are also somewhere else (hard links, such as pnpm's node_modules), which it keeps commands from changing: it could not read ${folder}/secret: EACCES: permission denied. Make that readable`)
    expect(findings.at(-1)?.[0]?.message).toMatch(/^Commands in the sandbox can only read .*, not write in it: Fieldbook could not look through all of it/)
    const tooBig = new LinkedProtection({ file, find: () => Promise.resolve({ ...partial, unreadable: [] }), maxEntries: 10 })
    await tooBig.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain('refuse it is too big for Fieldbook to look through whole (more than 10 files and folders)')
    const failing = new LinkedProtection({ file, find: () => Promise.reject(new Error('EIO')) })
    await failing.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse Fieldbook could not look through it for files that are also somewhere else`)
  })

  it('looks again when something is new in the folder, as after an install a command ran outside the sandbox', async () => {
    const { folder, file, store } = project()
    rmSync(join(folder, 'node_modules'), { recursive: true })
    const protection = new LinkedProtection({ file })
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toBe(linkedFilesText([{ real: folder, ok: true, plan: { pins: [], files: [], folders: [] } }]))
    // As pnpm installs, outside the sandbox: node_modules, linked into its store.
    mkdirSync(join(folder, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(folder, 'node_modules', '.modules.yaml'), '')
    linkSync(join(store, 'index.js'), join(folder, 'node_modules', 'pkg', 'index.js'))
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules/pkg\n`)
  })

  it('keeps no plan in force while it looks again after a kept path moved, however long that takes', async () => {
    const { folder, file } = project()
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    let release: () => void = () => undefined
    let slow = false
    const protection = new LinkedProtection({
      file,
      find: async (real) => {
        if (slow) await new Promise<void>((resolve) => (release = resolve))
        return findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })
      },
    })
    await protection.ensure(folder, 5000)
    renameSync(join(folder, 'node_modules', '.pnpm'), join(folder, 'node_modules', '.pnpm-old'))
    slow = true
    await protection.ensure(folder, 50)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse files Fieldbook keeps read-only in it`)
    slow = false
    release()
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules/.pnpm-old\n`)
  })

  it('walks again where a folder went while the walk came to it, and refuses where that goes on', async () => {
    const { folder, file } = project()
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    let walks = 0
    const changing = new LinkedProtection({ file, find: async (real) => ({ ...(await findLinkedFiles(real, { mixed: true })), changed: (walks += 1) < 2 }) })
    await changing.ensure(folder, 5000)
    expect(walks).toBe(2)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nok\n`)
    const always = new LinkedProtection({ file, find: async (real) => ({ ...(await findLinkedFiles(real, { mixed: true })), changed: true }) })
    await always.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse its files changed while Fieldbook looked through it`)
    // The walk itself says so: a folder listed, gone when it came to it.
    const fs = { readdir: async (path: string) => (path === '/p' ? [{ name: 'gone', directory: true, link: false }] : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))), links: async () => 1 }
    expect((await findLinkedFiles('/p', { fs, mixed: true })).changed).toBe(true)
  })

  it('keeps no plan it could not write, and looks again', async () => {
    const { folder, root } = project()
    const blocked = join(root, 'blocked')
    mkdirSync(join(blocked, 'linked-files', 'in the way'), { recursive: true })
    // A folder, not empty, where the file goes: the write fails; the plan is not kept, so the next tool call looks
    // again (and the file, where there is one, is removed: commands can only read every folder).
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    let looks = 0
    const protection = new LinkedProtection({ file: join(blocked, 'linked-files'), find: (real) => ((looks += 1), findLinkedFiles(real, { mixed: true })) })
    await protection.ensure(folder, 5000)
    await protection.ensure(folder, 5000)
    expect(looks).toBe(2)
  })

  it('fails closed while a look after something new takes long: no older plan in force meanwhile', async () => {
    const { folder, file, store } = project()
    rmSync(join(folder, 'node_modules'), { recursive: true })
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    let release: () => void = () => undefined
    let slow = false
    const protection = new LinkedProtection({
      file,
      find: async (real) => {
        if (slow) await new Promise<void>((resolve) => (release = resolve))
        return findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })
      },
    })
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nok\n`)
    // An install in a terminal, and a look longer than the tool call waits: the folder is read-only meanwhile.
    mkdirSync(join(folder, 'node_modules', 'pkg'), { recursive: true })
    linkSync(join(store, 'index.js'), join(folder, 'node_modules', 'pkg', 'index.js'))
    slow = true
    await protection.ensure(folder, 50)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse something new in it may be a file that is also somewhere else`)
    // Further tool calls meanwhile: still refused, no look begun before it puts an older plan back.
    await protection.ensure(folder, 50)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse`)
    slow = false
    release()
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules\n`)
  })

  it('never puts back the plan of a look begun before what made it refuse the folder', async () => {
    const { folder, file, store } = project()
    rmSync(join(folder, 'node_modules'), { recursive: true })
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    const releases: (() => void)[] = []
    let slow = false
    const protection = new LinkedProtection({
      file,
      find: async (real) => {
        // The walk is made at once; the look ends only when released.
        const found = await findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })
        if (slow) await new Promise<void>((resolve) => releases.push(resolve))
        return found
      },
    })
    await protection.ensure(folder, 5000)
    // A session starting: a look begins, and walks the folder as it is now, with nothing linked.
    slow = true
    void protection.ensure(folder, 0, { fresh: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Then an install outside the sandbox, and a tool call: refused until a new look ends.
    mkdirSync(join(folder, 'node_modules', 'pkg'), { recursive: true })
    linkSync(join(store, 'index.js'), join(folder, 'node_modules', 'pkg', 'index.js'))
    await protection.ensure(folder, 50)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse something new in it`)
    // The look begun before ends: its plan, with nothing linked, is not put back.
    releases.shift()?.()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse`)
    slow = false
    for (const release of releases.splice(0)) release()
    await protection.ensure(folder, 5000)
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules\n`)
  })

  it('takes in, without a whole look, what is new and cannot be a hard link to elsewhere: a file, a folder of its own', async () => {
    const { folder, file } = project()
    let looks = 0
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    const protection = new LinkedProtection({ file, find: (real) => ((looks += 1), findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })) })
    await protection.ensure(folder, 5000)
    const plan = readFileSync(file, 'utf8')
    // As commands do all the time: a file at the top, a folder of build output with cargo's two names of one file.
    writeFileSync(join(folder, 'notes.md'), '')
    mkdirSync(join(folder, 'target', 'debug', 'deps'), { recursive: true })
    writeFileSync(join(folder, 'target', 'debug', 'deps', 'app-1234'), '')
    linkSync(join(folder, 'target', 'debug', 'deps', 'app-1234'), join(folder, 'target', 'debug', 'app'))
    writeFileSync(join(folder, 'node_modules', '.vite'), '')
    await protection.ensure(folder, 5000)
    expect(looks).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(plan)
    // And now unchanged: nothing more to look at.
    await protection.ensure(folder, 5000)
    expect(looks).toBe(1)
  })

  it('looks again where a hard link to elsewhere was renamed over a file that was there (same names, another file)', async () => {
    const { folder, file, store } = project()
    let looks = 0
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    const protection = new LinkedProtection({ file, find: (real) => ((looks += 1), findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })) })
    writeFileSync(join(folder, 'index.js'), 'own')
    await protection.ensure(folder, 5000)
    expect(looks).toBe(1)
    // Outside the sandbox: a link to the store made beside, then renamed over index.js. The same names at the top.
    linkSync(join(store, 'index.js'), join(folder, '.index.js.tmp'))
    renameSync(join(folder, '.index.js.tmp'), join(folder, 'index.js'))
    await protection.ensure(folder, 5000)
    expect(looks).toBe(2)
    expect(readFileSync(file, 'utf8')).toContain(`file ${folder}/index.js\n`)
    // The same in a folder on the way (node_modules), over the file pnpm keeps there.
    linkSync(join(store, 'index.js'), join(folder, 'node_modules', '.tmp'))
    renameSync(join(folder, 'node_modules', '.tmp'), join(folder, 'node_modules', '.modules.yaml'))
    await protection.ensure(folder, 5000)
    // node_modules now holds nothing of the project's own: kept whole.
    expect(readFileSync(file, 'utf8')).toContain(`dir ${folder}/node_modules\n`)
  })

  it('looks again where a new name at the top is not valid UTF-8, which it cannot look at by name: refused', async () => {
    const { folder, file, store } = project()
    let looks = 0
    const { findLinkedFiles } = await import('../src/linked-files.ts')
    const protection = new LinkedProtection({ file, find: (real) => ((looks += 1), findLinkedFiles(real, { limit: Number.POSITIVE_INFINITY, mixed: true })) })
    await protection.ensure(folder, 5000)
    expect(looks).toBe(1)
    // Outside the sandbox: a link to the store under a name that is not valid UTF-8 (lstat by its decoded name fails).
    linkSync(join(store, 'index.js'), Buffer.concat([Buffer.from(`${folder}/bad`), Buffer.from([0xff]), Buffer.from('.js')]))
    await protection.ensure(folder, 5000)
    expect(looks).toBe(2)
    expect(readFileSync(file, 'utf8')).toContain(`folder ${folder}\nrefuse `)
  })

  it('makes no data folder: one that is not there (uninstalled) gets no plan', async () => {
    const { folder, root } = project()
    await new LinkedProtection({ file: join(root, 'gone', 'linked-files') }).ensure(folder, 5000)
    expect(existsSync(join(root, 'gone'))).toBe(false)
  })

  it('names its file in the data folder', () => {
    expect(linkedFilesFileOf({ dataDir: '/home/you/.local/share/fieldbook' })).toBe('/home/you/.local/share/fieldbook/linked-files')
  })
})

describe("the supervisor's use of it", () => {
  it('answers the guard once the folder is looked through, only for a folder the rule allows, not on Windows, nor for Full access only', async () => {
    const asked: string[] = []
    const linked = { ensure: async (folder: string) => void asked.push(folder) }
    const rule = (request: Readonly<Record<string, unknown>>) => ({ allowed: request['folder'] !== '/refused' })
    const sessions = new LinkedSessions()
    const handler = linkedSessionFolderHandler(rule, linked, { platform: 'linux', sessions })
    expect(await handler({ folder: '/p' })).toEqual({ allowed: true })
    expect(await handler({ folder: '/refused' })).toEqual({ allowed: false })
    expect(asked).toEqual(['/p'])
    sessions.started('/full', true)
    await handler({ folder: '/full' })
    expect(asked).toEqual(['/p'])
    // A sandboxed session there too: looked through.
    sessions.started('/full', false)
    await handler({ folder: '/full' })
    expect(asked).toEqual(['/p', '/full'])
    await linkedSessionFolderHandler(rule, linked, { platform: 'win32', sessions })({ folder: '/q' })
    expect(asked).toEqual(['/p', '/full'])
  })

  it('waits for the look before it answers', async () => {
    let done = false
    const linked = { ensure: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); done = true } }
    await linkedSessionFolderHandler(() => ({ allowed: true }), linked, { platform: 'linux' })({ folder: '/p' })
    expect(done).toBe(true)
  })

  it('forgets every plan as the supervisor starts: the file emptied, or removed where it cannot be written', async () => {
    const root = mkdtempSync(join(testFolder(), 'linked-reset-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const file = join(root, 'linked-files')
    writeFileSync(file, 'folder /p\nok\n')
    await forgetLinkedPlans(new LinkedProtection({ file }), file, () => undefined)
    expect(readFileSync(file, 'utf8')).toBe(linkedFilesText([]))
    writeFileSync(file, 'folder /p\nok\n')
    const lines: string[] = []
    await forgetLinkedPlans({ reset: () => Promise.reject(new Error('EROFS')) }, file, (line) => lines.push(line))
    expect(existsSync(file)).toBe(false)
    expect(lines).toEqual(['hard links: could not empty the plan of hard-linked files: EROFS'])
  })
})
