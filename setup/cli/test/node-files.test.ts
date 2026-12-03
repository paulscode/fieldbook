import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkNodeFiles, NODE_SUMS } from '../src/node-files.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-node-'))
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin', 'node'), 'the program')
  writeFileSync(join(root, 'README.md'), 'read me')
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

describe("checking Fieldbook's copy of Node against the list setup.sh wrote", () => {
  it('passes when every file listed is there as it was, in the format sha256sum writes', async () => {
    writeFileSync(join(root, NODE_SUMS), `${sha256('the program')}  ./bin/node\n${sha256('read me')}  ./README.md\n`)
    expect(await checkNodeFiles(root)).toEqual([])
  })

  it('names a file that is missing or changed, and a list it cannot read', async () => {
    writeFileSync(join(root, NODE_SUMS), `${sha256('the program')}  ./bin/node\n${sha256('read me')}  ./README.md\n${sha256('x')}  ./lib/gone.js\n`)
    writeFileSync(join(root, 'README.md'), 'changed')
    expect(await checkNodeFiles(root)).toEqual(['README.md is not as it was unpacked.', 'lib/gone.js is missing.'])
    writeFileSync(join(root, NODE_SUMS), `${sha256('x')}  ../outside\n`)
    expect(await checkNodeFiles(root)).toEqual([`${join(root, NODE_SUMS)} has a line that is not a file and its SHA-256.`])
    writeFileSync(join(root, NODE_SUMS), '\n')
    expect(await checkNodeFiles(root)).toEqual([`${join(root, NODE_SUMS)} lists no files.`])
  })

  it('cannot tell without a list', async () => {
    expect(await checkNodeFiles(root)).toBeUndefined()
  })
})
