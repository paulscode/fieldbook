// Fieldbook's own installed files: the core (this program, built into one file) with its pin folder and Fieldbook's
// guard plugin (dsh-plugins/fieldbook-guard.mjs) beside it, in core/<version>/ in the Fieldbook home, and the
// `fieldbook` launcher that runs it with the private Node.
//
// The pin files are copied exactly as built, and the guard is written from its text built into the core (guard.ts),
// so that any core can repair a damaged one: the supervisor checks their digests, built into the core, before every
// start (readPinFiles, checkGuardPlugin). A new version goes into a folder of its own beside the older one, which
// install.json then names.
import { readFileSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { GUARD_PLUGIN_SOURCE, PIN_DIGEST, pinDigest, shellQuote, writeFileAtomic } from '@fieldbook/shared'
import type { FieldbookPaths } from '@fieldbook/shared'
import { NODE_TRUST_VARIABLES } from './context.ts'
import { nodePinKey } from './node-files.ts'
import { makeOwnFolder } from '@fieldbook/shared'

/**
 * What pin.json says: the dsh and Node versions, and Node's archive for each platform, with, for Linux, the SHA-256 of
 * the list of its files setup.sh writes when it unpacks it (node-files.ts).
 */
export interface PinJson {
  readonly dsh: { readonly package: string; readonly version: string }
  readonly node: {
    readonly version: string
    readonly baseUrl: string
    readonly files: Readonly<Record<string, { readonly file: string; readonly sha256: string; readonly filesSha256?: string }>>
  }
}

/** The pin's SHA-256 of the list of Node's files on this computer's platform; `undefined` where it has none. */
export function nodeFilesSha256(pin: PinJson, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  return pin.node.files[nodePinKey(platform, arch)]?.filesSha256
}

/** The pin's files the core needs beside it: those its digest covers, and package.json, which npm installs from. */
export const PIN_COPY = ['pin.json', 'package.json', 'package-lock.json', 'rows-web.json', 'dump-default-web.yml', 'optional-modules.json'] as const

/** The running core: its file, and the pin folder beside it. */
export interface CoreSource {
  readonly file: string
  readonly pinDir: string
}

/** The core as installed: its file, its pin folder, and Fieldbook's guard plugin (dsh-plugins/ beside it). */
export interface InstalledCore extends CoreSource {
  readonly guard: string
}

/** Where the core that runs now is: `script` is process.argv[1]. */
export function coreSource(script: string): CoreSource {
  const file = realpathSync(script)
  return { file, pinDir: join(dirname(file), 'pin') }
}

/**
 * Read the pin folder beside the core, after checking it is the one this core was built with.
 * @throws when it is missing or not that one: the release bundle is damaged.
 */
export async function readOwnPin(pinDir: string): Promise<PinJson> {
  let digest: string
  try {
    digest = await pinDigest(pinDir)
  } catch {
    throw new Error(`The pin files are not complete in ${pinDir}. Download Fieldbook's release bundle again.`)
  }
  if (digest !== PIN_DIGEST) throw new Error(`The pin files in ${pinDir} are not the ones this Fieldbook was built with. Download Fieldbook's release bundle again.`)
  return JSON.parse(await readFile(join(pinDir, 'pin.json'), 'utf8')) as PinJson
}

/** Where a version of the core goes in the Fieldbook home. */
export function coreDir(paths: FieldbookPaths, version: string): string {
  return join(paths.dataDir, 'core', version)
}

/**
 * Copy the running core and its pin into core/<version>/, and write the guard plugin there from its text built in,
 * each file only where it differs: so a core whose installed guard was damaged puts it right.
 * @returns the installed core's file, pin folder and guard, and whether anything was written.
 */
export async function installCore(paths: FieldbookPaths, source: CoreSource, version: string, { dryRun }: { dryRun: boolean }): Promise<InstalledCore & { changed: boolean }> {
  const dir = coreDir(paths, version)
  const target = { file: join(dir, 'fieldbook.js'), pinDir: join(dir, 'pin'), guard: join(dir, 'dsh-plugins', 'fieldbook-guard.mjs') }
  const copies: [string, string][] = [
    [source.file, target.file],
    ...PIN_COPY.map((name): [string, string] => [join(source.pinDir, name), join(target.pinDir, name)]),
  ]
  const contents: [Buffer, string][] = []
  for (const [from, to] of copies) if (from !== to) contents.push([await readFile(from), to])
  contents.push([Buffer.from(GUARD_PLUGIN_SOURCE, 'utf8'), target.guard])
  let changed = false
  for (const [content, to] of contents) {
    const current = await readFile(to).catch(() => undefined)
    if (current !== undefined && current.equals(content)) continue
    changed = true
    if (dryRun) continue
    await makeOwnFolder(dirname(to))
    await writeFileAtomic(to, content.toString('utf8'), { mode: 0o600, dirMode: 0o700 })
  }
  return { ...target, changed }
}

/** The first lines of the launcher: how setup knows a `fieldbook` file is its own. */
const LAUNCHER_MARK = "# Fieldbook's command, written by fieldbook setup."

/** The same, in a Windows launcher (fieldbook.cmd). */
const WINDOWS_LAUNCHER_MARK = "rem Fieldbook's command, written by fieldbook setup."

/**
 * The launcher: a short sh script that runs the installed core with the private Node. Where Fieldbook's folders are
 * moved by FIELDBOOK_HOME, the launcher sets it, so the command finds them from any terminal. On Windows, fieldbook.cmd
 * (windowsLauncherText).
 */
export function launcherText(nodePath: string, coreFile: string, fieldbookHome: string | undefined, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return windowsLauncherText(nodePath, coreFile, fieldbookHome)
  return [
    '#!/bin/sh',
    LAUNCHER_MARK,
    "# It runs Fieldbook's core with Fieldbook's own copy of Node. fieldbook uninstall removes it.",
    ...(fieldbookHome === undefined ? [] : [`FIELDBOOK_HOME=${shellQuote(fieldbookHome)}`, 'export FIELDBOOK_HOME']),
    '# Node reads these when it starts: none of them is to change what Fieldbook trusts or runs.',
    `unset ${NODE_TRUST_VARIABLES.join(' ')}`,
    `exec ${shellQuote(nodePath)} ${shellQuote(coreFile)} "$@"`,
    '',
  ].join('\n')
}

/** A value for cmd.exe, in double quotes: a % doubled, so that cmd reads it as written (Windows paths hold no "). */
function cmdQuote(text: string): string {
  if (/["\r\n\0]/.test(text)) throw new Error(`A path for fieldbook.cmd cannot hold a quote or a line break: ${JSON.stringify(text)}`)
  return `"${text.replace(/%/g, '%%')}"`
}

/**
 * The Windows launcher, fieldbook.cmd (CRLF lines, as cmd.exe reads them): Node's trust variables taken out for this
 * run alone (setlocal), FIELDBOOK_HOME where Fieldbook's folders are moved, then the core with the private Node, and
 * its exit code (the core's: `call` reads %ERRORLEVEL% once the core has ended, on the line already read).
 */
export function windowsLauncherText(nodePath: string, coreFile: string, fieldbookHome: string | undefined): string {
  return [
    '@echo off',
    WINDOWS_LAUNCHER_MARK,
    "rem It runs Fieldbook's core with Fieldbook's own copy of Node. fieldbook uninstall removes it.",
    'setlocal',
    ...(fieldbookHome === undefined ? [] : [`set ${cmdQuote(`FIELDBOOK_HOME=${fieldbookHome}`)}`]),
    'rem Node reads these when it starts: none of them is to change what Fieldbook trusts or runs.',
    ...NODE_TRUST_VARIABLES.map((name) => `set "${name}="`),
    // One line: cmd reads a batch file a line at a time, and uninstall removes this one while the core runs.
    `${cmdQuote(nodePath)} ${cmdQuote(coreFile)} %* & call exit /b %%ERRORLEVEL%%`,
    '',
  ].join('\r\n')
}

/** Whether a file is a launcher setup wrote: one that is not, setup does not replace or remove. */
export function isOurLauncher(text: string): boolean {
  return text.startsWith(`#!/bin/sh\n${LAUNCHER_MARK}\n`) || text.startsWith(`@echo off\r\n${WINDOWS_LAUNCHER_MARK}\r\n`)
}

/** The launcher on disk: its text, or `undefined` when there is none. */
export function readLauncher(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}
