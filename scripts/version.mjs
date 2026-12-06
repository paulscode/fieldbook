// Fieldbook's version. Its one source is the root package.json; every other copy must say the same, since the release
// bundle, the .vsix and the command's --version are each named by one of them:
//   extension/package.json, shared/package.json, setup/cli/package.json, their dependencies on @fieldbook/shared,
//   package-lock.json's entries for the root and the workspaces, setup/cli/src/context.ts (VERSION), and the
//   artifacts' names in the READMEs that show how to unpack or install them.
// CHANGELOG.md must have a heading for it ("## 0.1.0" or "## 0.1.0 (2026-12-20)"), which the .vsix carries.
//
//   node scripts/version.mjs           checks, and says what disagrees (exit 1)
//   node scripts/version.mjs --set X   writes X into every copy (the changelog's heading is yours to write)
//   node scripts/version.mjs --release checks besides what a release needs (the release workflow runs it on a tag):
//                                      the changelog's heading dated, "## 0.1.0 (2026-12-20)", and no "not released
//                                      yet" left in extension/README.md, the Marketplace's page
//   node scripts/version.mjs --notes   prints the changelog's entry for the version, for the release's notes
//
// npm test runs the check (test/ci/version.test.ts).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'

const REPO = fileURLToPath(new URL('..', import.meta.url))

/** A version as the Marketplace takes it: three numbers, no pre-release after a hyphen (a pre-release is published with
 * vsce's --pre-release instead, which this release workflow does not do). */
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

const WORKSPACES = ['extension', 'shared', 'setup/cli']
const CONTEXT = 'setup/cli/src/context.ts'
const CONTEXT_LINE = /^export const VERSION = '([^']*)'$/m
/** The documents that show the artifacts by name. test/vm/RESULTS.md is a record of past builds, and keeps its own. */
const DOCUMENTS = ['README.md', 'setup/README.md', 'extension/README.md', 'test/vm/README.md', 'docs/guide.md']
const ARTIFACT_NAMES = /fieldbook-setup-(\d[0-9A-Za-z.-]*?)-(?:unix|windows)|fieldbook-(\d[0-9A-Za-z.-]*?)\.vsix/g

const read = (repo, path) => readFileSync(join(repo, path), 'utf8')
const readJson = (repo, path) => JSON.parse(read(repo, path))
const tryRead = (repo, path) => {
  try {
    return read(repo, path)
  } catch {
    return undefined
  }
}

/** The version, from the root package.json. */
export function sourceVersion(repo = REPO) {
  return readJson(repo, 'package.json').version
}

/** Whether CHANGELOG.md has a heading for the version. */
export function changelogHas(text, version) {
  const escaped = version.replace(/[.+-]/g, '\\$&')
  return new RegExp(`^## \\[?${escaped}\\]?(\\s|$)`, 'm').test(text)
}

/** Whether the changelog's heading for the version has its date: "## 1.2.3 (2027-01-02)". */
export function changelogDated(text, version) {
  const escaped = version.replace(/[.+-]/g, '\\$&')
  return new RegExp(`^## \\[?${escaped}\\]? \\(\\d{4}-\\d{2}-\\d{2}\\)\\s*$`, 'm').test(text)
}

/** The changelog's entry for the version: what is under its heading, up to the next. */
export function changelogSection(text, version) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => changelogHas(`${line}\n`, version))
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line))
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim()
}

/** What disagrees with the root package.json's version, one line each; empty when everything agrees. */
export function versionProblems(repo = REPO, { release = false } = {}) {
  const version = sourceVersion(repo)
  const problems = []
  const expect = (where, found) => {
    if (found !== version) problems.push(`${where} says ${found ?? 'nothing'}, and package.json ${version}.`)
  }
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) return [`package.json's version is not a version: ${String(version)}`]
  for (const workspace of WORKSPACES) {
    const manifest = readJson(repo, `${workspace}/package.json`)
    expect(`${workspace}/package.json`, manifest.version)
    const dependency = manifest.dependencies?.['@fieldbook/shared']
    if (dependency !== undefined) expect(`${workspace}/package.json's dependency on @fieldbook/shared`, dependency)
  }
  const lock = readJson(repo, 'package-lock.json')
  expect('package-lock.json', lock.version)
  for (const path of ['', ...WORKSPACES]) {
    const entry = lock.packages?.[path]
    expect(`package-lock.json's entry for ${path || 'the root'}`, entry?.version)
    const dependency = entry?.dependencies?.['@fieldbook/shared']
    if (dependency !== undefined) expect(`package-lock.json's entry for ${path}, its dependency on @fieldbook/shared`, dependency)
  }
  expect(CONTEXT, CONTEXT_LINE.exec(read(repo, CONTEXT))?.[1])
  for (const document of DOCUMENTS) {
    const text = tryRead(repo, document)
    if (text === undefined) continue
    for (const found of text.matchAll(ARTIFACT_NAMES)) expect(`${document}, in ${found[0]},`, found[1] ?? found[2])
  }
  const changelog = tryRead(repo, 'CHANGELOG.md')
  if (changelog === undefined) problems.push('CHANGELOG.md is missing.')
  else if (!changelogHas(changelog, version)) problems.push(`CHANGELOG.md has no heading "## ${version}".`)
  else if (release && !changelogDated(changelog, version)) problems.push(`CHANGELOG.md's heading for ${version} has no date: "## ${version} (YYYY-MM-DD)".`)
  if (release && /not released yet/i.test(tryRead(repo, 'extension/README.md') ?? '')) problems.push('extension/README.md still says "not released yet".')
  return problems
}

/** Write the version into every copy but the changelog. */
export function setVersion(version, repo = REPO) {
  if (!VERSION_PATTERN.test(version)) throw new Error(`not a version: ${version}`)
  const old = sourceVersion(repo)
  const writeJson = (path, change) => {
    const value = readJson(repo, path)
    change(value)
    writeFileSync(join(repo, path), `${JSON.stringify(value, null, 2)}\n`)
  }
  writeJson('package.json', (manifest) => {
    manifest.version = version
  })
  for (const workspace of WORKSPACES) {
    writeJson(`${workspace}/package.json`, (manifest) => {
      manifest.version = version
      if (manifest.dependencies?.['@fieldbook/shared'] !== undefined) manifest.dependencies['@fieldbook/shared'] = version
    })
  }
  writeJson('package-lock.json', (lock) => {
    lock.version = version
    for (const path of ['', ...WORKSPACES]) {
      const entry = lock.packages[path]
      entry.version = version
      if (entry.dependencies?.['@fieldbook/shared'] !== undefined) entry.dependencies['@fieldbook/shared'] = version
    }
  })
  writeFileSync(join(repo, CONTEXT), read(repo, CONTEXT).replace(CONTEXT_LINE, `export const VERSION = '${version}'`))
  for (const document of DOCUMENTS) {
    const text = tryRead(repo, document)
    if (text === undefined) continue
    const changed = text.replace(ARTIFACT_NAMES, (name) => name.replace(old, version))
    if (changed !== text) writeFileSync(join(repo, document), changed)
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  if (args[0] === '--set' && args.length === 2) {
    try {
      setVersion(args[1])
    } catch (error) {
      process.stderr.write(`version: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    }
  } else if (args[0] === '--notes' && args.length === 1) {
    const section = changelogSection(read(REPO, 'CHANGELOG.md'), sourceVersion())
    if (section === undefined) {
      process.stderr.write(`version: CHANGELOG.md has no heading "## ${sourceVersion()}".\n`)
      process.exit(1)
    }
    process.stdout.write(`${section}\n`)
    process.exit(0)
  } else if (args.length > 0 && !(args[0] === '--release' && args.length === 1)) {
    process.stderr.write('usage: node scripts/version.mjs [--set VERSION | --release | --notes]\n')
    process.exit(2)
  }
  const problems = versionProblems(REPO, { release: args[0] === '--release' })
  for (const problem of problems) process.stderr.write(`version: ${problem}\n`)
  if (problems.length > 0) process.exit(1)
  process.stdout.write(`${sourceVersion()}\n`)
}
