// Windows project permissions on the VM (W3): what the supervisor and setup do with shared/src/windows/acl.ts and
// project-access.ts, run as the test person with Fieldbook's Node and koffi from its copy of dsh. Bundled for the VM:
//
//   npx esbuild test/windows/acl/access.ts --bundle --platform=node --format=esm --outfile=<out>/access.mjs
//   <data>\node\node.exe access.mjs <command> ...
//
// Commands (paths absolute; the state folder is the person's Fieldbook state folder, where the runner reads markers):
//   reads <home> <folder>...      setup's read grants (Node, dsh, the runner) to the group, recorded
//   start <folder> [session]      a session begins to run there: granted the first time, looked through (markers)
//   stop <folder> [session]       it stops: the folder goes stale
//   idle <folder> [seconds]       keep the real project-access timer alive until it rotates an idle folder
//   forget <folder>               the person forgets it: what was added there goes
//   reapply <home> <folder>...    setup again after a new install (the group's SID changed): the reads and every
//                                 recorded project granted under the new SID, the old one's entries taken off
//   remove-all                    uninstall: everything recorded goes (what the accounts made becomes the person's)
//   owners <folder>               who owns what in a folder, counted
//   show <path>...                the DACL and label, as SDDL
//   record                        what the record holds
//   make-big <folder> <files>     a tree of that many files, a tenth of them in .git (W1's measure)
// FBW3_GROUP, FBW3_GROUP_SID, FBW3_PERSON_SID, FBW3_SANDBOX and FBW3_SANDBOX_NET let a scratch install use its own
// identities; the defaults are Fieldbook's names. FBW3_GROUP_SID stands in for the group's SID after a new install.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import {
  currentUserSid,
  localAccountSid,
  localGroupSid,
  nativeAclBackend,
  watchMoves,
} from '../../../shared/src/windows/acl-native.ts'
import { grantReads, readPlan } from '../../../shared/src/windows/acl.ts'
import { accessRecordFile, readAccessRecord, reapplyAccess, removeAllAccess, WindowsProjectAccess, writeAccessRecord } from '../../../shared/src/windows/project-access.ts'
import { WINDOWS_SANDBOX_ACCOUNT, WINDOWS_SANDBOX_GROUP, WINDOWS_SANDBOX_NET_ACCOUNT } from '../../../shared/src/windows/runner.ts'

const [command = '', ...rest] = process.argv.slice(2)
const local = process.env['LOCALAPPDATA'] ?? ''
const fieldbook = join(local, 'Fieldbook')
const stateDir = process.env['FBW3_STATE'] ?? join(fieldbook, 'state')
const koffi = process.env['FBW3_KOFFI'] ?? join(fieldbook, 'data', 'dsh', '0.2.2-rc.5', 'node_modules', 'koffi')
const backend = nativeAclBackend(koffi)
const accountNames = [process.env['FBW3_SANDBOX'] ?? WINDOWS_SANDBOX_ACCOUNT, process.env['FBW3_SANDBOX_NET'] ?? WINDOWS_SANDBOX_NET_ACCOUNT]
const accountSids = (): string[] => accountNames.map((name) => localAccountSid(koffi, name)).filter((sid) => sid !== undefined)
const groupName = process.env['FBW3_GROUP'] ?? WINDOWS_SANDBOX_GROUP
const ids = async (): Promise<{ groupSid: string; personSid: string; accountSids: string[] }> => ({
  groupSid: process.env['FBW3_GROUP_SID'] ?? localGroupSid(koffi, groupName),
  personSid: process.env['FBW3_PERSON_SID'] ?? currentUserSid(koffi),
  accountSids: accountSids(),
})

async function keeper(): Promise<WindowsProjectAccess> {
  const access = new WindowsProjectAccess({
    backend,
    ids,
    stateDir,
    watchMoves: (folder, events) => watchMoves(koffi, folder, events),
    log: (line) => console.log(`log: ${line}`),
  })
  await access.open()
  return access
}

switch (command) {
  case 'reads': {
    const [home = '', ...folders] = rest
    const { groupSid } = await ids()
    const record = await readAccessRecord(accessRecordFile(stateDir))
    const started = Date.now()
    const { reads, failed } = await grantReads(backend, record.reads, readPlan(home, folders, groupSid))
    await writeAccessRecord(accessRecordFile(stateDir), { ...record, reads })
    console.log(`reads granted in ${String(Date.now() - started)} ms: ${reads.map((entry) => `${entry.path} [${entry.added.join('')}]`).join('; ')}${failed.length > 0 ? `; FAILED ${failed.join('; ')}` : ''}`)
    break
  }
  case 'start': {
    const [folder = '', session = 'w3-session'] = rest
    const access = await keeper()
    const started = Date.now()
    await access.started(folder, session)
    await access.settled()
    console.log(`start ${folder}: ${String(Date.now() - started)} ms; findings ${JSON.stringify(access.findings())}`)
    const project = access.record.projects.find((each) => each.folder.toLowerCase() === folder.toLowerCase())
    console.log(`protected: ${project?.protected.map((entry) => entry.path.slice(folder.length + 1)).join(', ') ?? 'none'}`)
    break
  }
  case 'stop': {
    const [folder = '', session = 'w3-session'] = rest
    const access = await keeper()
    // A stop is only heard after a start, as the tracker tells them: the folder is marked stale.
    await access.started(folder, session)
    await access.stopped(folder, session)
    await access.settled()
    console.log(`stopped ${folder}`)
    break
  }
  case 'idle': {
    const [folder = '', seconds = '720'] = rest
    const access = await keeper()
    const session = `review-idle-${String(process.pid)}`
    await access.started(folder, session)
    await access.settled()
    const before = access.record.projects.find((project) => project.folder.toLowerCase() === folder.toLowerCase())?.generation
    if (before === undefined) throw new Error(`idle: ${folder} has no recorded generation`)
    await access.stopped(folder, session)
    const began = Date.now()
    const keepAlive = setInterval(() => undefined, 1000)
    let rotated = false
    try {
      while (Date.now() - began < Number(seconds) * 1000) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        await access.settled()
        const after = access.record.projects.find((project) => project.folder.toLowerCase() === folder.toLowerCase())?.generation
        if (after !== undefined && after !== before) {
          console.log(`idle rotation: generation changed after ${String(Date.now() - began)} ms`)
          rotated = true
          break
        }
      }
      if (!rotated) {
        console.log(`idle rotation: generation did not change within ${seconds} seconds`)
        process.exitCode = 1
      }
    } finally {
      clearInterval(keepAlive)
      access.close()
    }
    break
  }
  case 'forget': {
    const access = await keeper()
    console.log(`forget ${rest[0] ?? ''}: ${JSON.stringify(await access.forget(rest[0] ?? ''))}`)
    break
  }
  case 'reapply': {
    const [home = '', ...folders] = rest
    const { groupSid, personSid } = await ids()
    const record = await readAccessRecord(accessRecordFile(stateDir))
    const started = Date.now()
    const { record: next, failed } = await reapplyAccess(backend, record, { groupSid, personSid, home, readFolders: folders })
    await writeAccessRecord(accessRecordFile(stateDir), next)
    console.log(`reapplied under ${groupSid} in ${String(Date.now() - started)} ms (was ${[...new Set(record.projects.map((project) => project.ids.groupSid))].join(', ')}): ${String(next.projects.length)} projects, ${String(next.reads.length)} read grants; failed ${JSON.stringify(failed)}`)
    break
  }
  case 'remove-all': {
    const record = await readAccessRecord(accessRecordFile(stateDir))
    const started = Date.now()
    const { record: left, failed } = await removeAllAccess(backend, record, { owners: accountSids() })
    await writeAccessRecord(accessRecordFile(stateDir), left)
    console.log(`removed in ${String(Date.now() - started)} ms: ${String(record.projects.length)} projects, ${String(record.reads.length)} read grants; failed ${JSON.stringify(failed)}`)
    break
  }
  case 'owners': {
    const counts = new Map<string, number>()
    const walk = async (folder: string): Promise<void> => {
      const { opendir } = await import('node:fs/promises')
      for await (const entry of await opendir(folder)) {
        if (entry.isSymbolicLink()) continue
        const path = join(folder, entry.name)
        const owner = (await backend.owner?.(path)) ?? '?'
        counts.set(owner, (counts.get(owner) ?? 0) + 1)
        if (entry.isDirectory()) await walk(path)
      }
    }
    await walk(rest[0] ?? '')
    console.log(`owners in ${rest[0] ?? ''}: ${[...counts].map(([sid, count]) => `${sid} ${String(count)}`).join(', ')}`)
    break
  }
  case 'record': {
    const record = await readAccessRecord(accessRecordFile(stateDir))
    for (const project of record.projects) console.log(`record: ${project.real}: root [${project.root.join('')}] label ${JSON.stringify(project.label)} protected ${String(project.protected.length)} refreshed ${String(project.refreshedAt)}`)
    console.log(`record: ${String(record.projects.length)} projects, ${String(record.reads.length)} read grants`)
    break
  }
  case 'show': {
    for (const path of rest) console.log(`${path}: ${await backend.read(path).catch((error: unknown) => `(${String(error)})`)}`)
    break
  }
  case 'make-big': {
    const [folder = '', count = '25000'] = rest
    const files = Number(count)
    const inGit = Math.floor(files / 10)
    const made = new Set<string>()
    for (let index = 0; index < files; index += 1) {
      const where = index < inGit ? join(folder, '.git', 'objects', `o${String(index % 50)}`) : join(folder, 'src', `d${String(index % 200)}`)
      if (!made.has(where)) mkdirSync(where, { recursive: true })
      made.add(where)
      writeFileSync(join(where, `f${String(index)}.txt`), 'x')
    }
    writeFileSync(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    console.log(`made ${String(files)} files in ${folder}`)
    break
  }
  default:
    console.log('commands: reads, start, stop, forget, reapply, remove-all, owners, record, show, make-big')
    process.exitCode = 2
}
