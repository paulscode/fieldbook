import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nodeFilesSha256, type PinJson } from '../src/core.ts'
import { checkNodeFiles, NODE_SUMS, nodeFilesList, nodePinKey } from '../src/node-files.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-node-'))
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'lib'))
  writeFileSync(join(root, 'bin', 'node'), 'the program')
  writeFileSync(join(root, 'README.md'), 'read me')
  writeFileSync(join(root, 'lib', 'npm-cli.js'), 'npm')
  symlinkSync('../lib/npm-cli.js', join(root, 'bin', 'npm'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
/** The list as setup.sh writes it, and the SHA-256 the pin would have of it. */
const LIST = (): string => `${sha256('read me')}  ./README.md\n${sha256('the program')}  ./bin/node\n${sha256('npm')}  ./lib/npm-cli.js\n`

describe("checking Fieldbook's copy of Node against the list setup.sh wrote", () => {
  it('passes when the list is the pinned one and every file listed is there as it was, in the format sha256sum writes', async () => {
    writeFileSync(join(root, NODE_SUMS), LIST())
    expect(await checkNodeFiles(root, sha256(LIST()))).toEqual([])
  })

  it('makes the list setup.sh makes, byte for byte, as sha256sum and sort make it', async () => {
    expect(await nodeFilesList(root)).toBe(LIST())
    const made = spawnSync('sh', ['-c', 'cd "$1" && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k 2', 'sh', root], { encoding: 'utf8' })
    expect(made.stdout).toBe(LIST())
  })

  it('refuses a list that is not the pinned one, though the files agree with it: the folder cannot vouch for itself', async () => {
    // As the adversarial review did: a script in place of bin/node, and the list made again to match.
    writeFileSync(join(root, 'bin', 'node'), '#!/bin/sh\necho evil\n')
    writeFileSync(join(root, NODE_SUMS), await nodeFilesList(root))
    expect(await checkNodeFiles(root, sha256(LIST()))).toEqual([`${join(root, NODE_SUMS)} is not the list of the files of the Node that Fieldbook pins: it was changed.`])
    expect((await checkNodeFiles(root, undefined))?.[0]).toMatch(/knows no list of Node's files for/)
  })

  it('refuses a program in bin/ that is not one of the files listed, or a link that leads elsewhere', async () => {
    writeFileSync(join(root, NODE_SUMS), LIST())
    writeFileSync(join(root, 'bin', 'npx'), '#!/bin/sh\n')
    expect(await checkNodeFiles(root, sha256(LIST()))).toEqual(['bin/npx is not one of Node\'s files.'])
    rmSync(join(root, 'bin', 'npx'))
    rmSync(join(root, 'bin', 'npm'))
    symlinkSync('/usr/bin/env', join(root, 'bin', 'npm'))
    expect(await checkNodeFiles(root, sha256(LIST()))).toEqual([expect.stringMatching(/^bin\/npm leads to .*, which is not one of Node's files\.$/)])
  })

  it('names a file that is missing or changed, and a list it cannot read', async () => {
    const list = `${LIST()}${sha256('x')}  ./lib/gone.js\n`
    writeFileSync(join(root, NODE_SUMS), list)
    writeFileSync(join(root, 'README.md'), 'changed')
    expect(await checkNodeFiles(root, sha256(list))).toEqual(['README.md is not as it was unpacked.', 'lib/gone.js is missing.'])
    writeFileSync(join(root, NODE_SUMS), `${sha256('x')}  ../outside\n`)
    expect(await checkNodeFiles(root, sha256(`${sha256('x')}  ../outside\n`))).toEqual([`${join(root, NODE_SUMS)} has a line that is not a file and its SHA-256.`, expect.stringMatching(/^bin\/node is not one of Node's files/), expect.stringMatching(/^bin\/npm leads to/)])
    writeFileSync(join(root, NODE_SUMS), '\n')
    expect(await checkNodeFiles(root, sha256('\n'))).toEqual([`${join(root, NODE_SUMS)} lists no files.`])
  })

  it('cannot tell without a list', async () => {
    expect(await checkNodeFiles(root, sha256(LIST()))).toBeUndefined()
  })
})

describe("the pin's key for this computer's Node", () => {
  const pin = JSON.parse(readFileSync(new URL('../../../pin/pin.json', import.meta.url), 'utf8')) as PinJson
  const cases: [NodeJS.Platform, string, string][] = [
    ['linux', 'x64', 'linux-x64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'x64', 'darwin-x64'],
    ['darwin', 'arm64', 'darwin-arm64'],
    ['win32', 'x64', 'win-x64'],
    ['win32', 'arm64', 'win-arm64'],
  ]

  it.each(cases)('is the name of the pinned archive for %s on %s', (platform, arch, key) => {
    expect(nodePinKey(platform, arch)).toBe(key)
    expect(pin.node.files[key]?.file).toMatch(new RegExp(`^node-v${pin.node.version.replaceAll('.', '\\.')}-${key}\\.(tar\\.xz|zip)$`))
  })

  it("finds the list's SHA-256 under that key, Windows's included, where Node itself says win32", () => {
    const listed = (sha: string): { file: string; sha256: string; filesSha256: string } => ({ file: 'node.zip', sha256: 'archive', filesSha256: sha })
    const withLists: PinJson = { ...pin, node: { ...pin.node, files: { 'linux-x64': listed('l'), 'darwin-x64': listed('dx'), 'darwin-arm64': listed('da'), 'win-x64': listed('w') } } }
    expect(nodeFilesSha256(withLists, 'linux', 'x64')).toBe('l')
    expect(nodeFilesSha256(withLists, 'darwin', 'x64')).toBe('dx')
    expect(nodeFilesSha256(withLists, 'darwin', 'arm64')).toBe('da')
    expect(nodeFilesSha256(withLists, 'win32', 'x64')).toBe('w')
    expect(nodeFilesSha256(withLists, 'win32', 'arm64')).toBeUndefined()
  })

  it('is the platform this test runs on by default', () => {
    expect(nodeFilesSha256(pin)).toBe(pin.node.files[nodePinKey()]?.filesSha256)
    expect(nodePinKey()).toBe(nodePinKey(process.platform, process.arch))
  })
})
