// Where the evaluation's results may go (results-folder.ts): never into the repository but its internal_docs/.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { resultsFolderProblem } from './results-folder.ts'

const root = mkdtempSync(join(tmpdir(), 'fieldbook-eval-out-'))
const repo = join(root, 'repo')
mkdirSync(join(repo, 'internal_docs'), { recursive: true })
mkdirSync(join(root, 'elsewhere'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("the evaluation's folder for results", () => {
  it('may be outside the repository, or in its internal_docs/, made or not yet', () => {
    expect(resultsFolderProblem(repo, join(root, 'elsewhere', 'run-1'))).toBeUndefined()
    expect(resultsFolderProblem(repo, join(repo, 'internal_docs'))).toBeUndefined()
    expect(resultsFolderProblem(repo, join(repo, 'internal_docs', 'eval', 'new', 'deeper'))).toBeUndefined()
    expect(resultsFolderProblem(repo, join(repo, 'internal_docs', '..', '..', 'elsewhere'))).toBeUndefined()
  })

  it('may not be the repository, nor a folder in it named like internal_docs or like the folder above', () => {
    for (const out of [repo, join(repo, 'shared'), join(repo, 'internal_docsX'), join(repo, 'internal_docsX', 'eval'), join(repo, '..r'), join(repo, 'internal_docs', '..', 'shared')]) {
      expect(resultsFolderProblem(repo, out), out).toMatch(/is in the repository/)
    }
  })

  it('follows links: one from outside into the repository is in it, one from it to outside is not', () => {
    symlinkSync(repo, join(root, 'into-repo'))
    expect(resultsFolderProblem(repo, join(root, 'into-repo', 'shared', 'x'))).toMatch(/is in the repository/)
    expect(resultsFolderProblem(repo, join(root, 'into-repo', 'internal_docs', 'x'))).toBeUndefined()
    symlinkSync(join(root, 'elsewhere'), join(repo, 'out-link'))
    expect(resultsFolderProblem(repo, join(repo, 'out-link', 'run'))).toBeUndefined()
    // The repository reached through a link is the same repository.
    expect(resultsFolderProblem(join(root, 'into-repo'), join(repo, 'src'))).toMatch(/is in the repository/)
  })
})
