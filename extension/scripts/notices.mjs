// The licence notices of every package the build bundles, read from esbuild's metafile: each package whose code is in
// a bundle, with its version, its licence and the licence text it ships. The .vsix carries the result beside the
// bundles. A bundled package with no licence at all fails the build: nothing goes out whose terms are not known.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

/** The names a package's licence file goes by. */
const LICENCE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i

/**
 * The packages whose files are among the metafiles' inputs: by the folder each lives in (the last `node_modules`
 * on its path). Files of this repository (outside any `node_modules`) are Fieldbook's own.
 * @param {readonly { inputs: Record<string, unknown> }[]} metafiles
 * @param {string} workingDirectory - what esbuild's input paths are relative to.
 * @returns {string[]} package folders, sorted, each once.
 */
export function bundledPackageFolders(metafiles, workingDirectory) {
  const folders = new Set()
  for (const metafile of metafiles) {
    for (const input of Object.keys(metafile.inputs)) {
      const path = resolve(workingDirectory, input)
      const parts = path.split(sep)
      const at = parts.lastIndexOf('node_modules')
      if (at === -1) continue
      const scoped = parts[at + 1]?.startsWith('@') === true
      const end = at + (scoped ? 3 : 2)
      if (parts.length < end) continue
      folders.add(parts.slice(0, end).join(sep))
    }
  }
  return [...folders].sort()
}

/**
 * One package's notice: its name and version, its licence, and the text of its licence files.
 * @param {string} folder
 */
export function packageNotice(folder) {
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  const licence = typeof manifest.license === 'string' ? manifest.license : typeof manifest.license?.type === 'string' ? manifest.license.type : undefined
  const files = readdirSync(folder)
    .filter((name) => LICENCE_FILE.test(name))
    .sort()
  const texts = files.map((name) => readFileSync(join(folder, name), 'utf8').trim())
  return { name: String(manifest.name), version: String(manifest.version), licence, files, texts, homepage: typeof manifest.homepage === 'string' ? manifest.homepage : undefined }
}

/**
 * The notices file's text for the packages the metafiles bundle.
 * @throws when a bundled package states no licence and ships no licence file.
 */
export function noticesText(metafiles, workingDirectory) {
  const notices = bundledPackageFolders(metafiles, workingDirectory).map(packageNotice)
  const unknown = notices.filter((notice) => notice.licence === undefined && notice.texts.length === 0)
  if (unknown.length > 0) throw new Error(`These bundled packages state no licence: ${unknown.map((notice) => notice.name).join(', ')}.`)
  const sections = notices.map((notice) => {
    const head = `${notice.name} ${notice.version}${notice.licence === undefined ? '' : ` (${notice.licence})`}${notice.homepage === undefined ? '' : `\n${notice.homepage}`}`
    const body = notice.texts.length > 0 ? notice.texts.join('\n\n') : `This package ships no licence file; its package.json says: ${notice.licence}.`
    return `${'-'.repeat(78)}\n${head}\n\n${body}\n`
  })
  return [
    'Third-party software in this extension',
    '',
    `The extension's own code is under the MIT licence in LICENSE. Its two bundles (dist/extension.js and`,
    `dist/webview.js) also carry the code of the ${notices.length} packages below, each under its own licence, whose`,
    'text follows. THIRD_PARTY_NOTICES.md says what text Fieldbook copies from DeepSeek Harness.',
    '',
    ...sections,
  ].join('\n')
}
