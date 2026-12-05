// Run inside a user and mount namespace with an overlay mounted at argv[2] (restore.test.ts): a folder of the lower
// layer, empty, gets a file in a turn (copied up, so born as new), and undo removes the file. Prints what is left.
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { restoreFiles } from '../../src/checkpoints/restore.ts'

const mount = process.argv[2] ?? ''
const project = join(mount, 'project')
const turnStartedAt = Date.now()
await new Promise((resolve) => setTimeout(resolve, 30))
writeFileSync(join(project, 'keep', 'made.txt'), 'made by the turn\n')
const status = statSync(join(project, 'keep'))
const done = await restoreFiles(project, [{ path: 'keep/made.txt', action: 'delete' }], { foldersBefore: new Set(), turnStartedAt, realBirthTimes: async () => true })
console.log(JSON.stringify({ bornInTheTurn: status.birthtimeMs >= turnStartedAt, deleted: done.deleted, kept: existsSync(join(project, 'keep')) }))
