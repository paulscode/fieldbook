import { describe, expect, it } from 'vitest'
import { changedFilesItRuns, programsOf } from '../../src/host/approvals/warnings.ts'

describe('which files a command runs, of those this session changed', () => {
  it('finds the programs a command line starts', () => {
    expect(programsOf('cd app && NODE_ENV=test npm install --save-dev vitest | tee log')).toEqual(['npm', 'tee'])
    expect(programsOf('sudo -E make install; ./scripts/build.sh')).toEqual(['make', 'build.sh'])
    expect(programsOf('python3 -m pip install -e .')).toEqual(['python3', 'pip'])
  })

  it("names a package manifest for npm, yarn and pnpm, and the tests for a test run", () => {
    const changed = ['package.json', 'src/retry.ts', 'tests/net.test.ts', 'vitest.config.ts', 'README.md']
    expect(changedFilesItRuns('npm install --save-dev vitest', changed)).toEqual(['package.json', 'tests/net.test.ts', 'vitest.config.ts'])
    expect(changedFilesItRuns('npx vitest run', changed)).toEqual(['package.json', 'tests/net.test.ts', 'vitest.config.ts'])
    expect(changedFilesItRuns('git push origin main', changed)).toEqual([])
  })

  it('names what other ecosystems run', () => {
    expect(changedFilesItRuns('pip install -r requirements.txt', ['requirements.txt', 'setup.py', 'app.py'])).toEqual(['requirements.txt', 'setup.py'])
    expect(changedFilesItRuns('make test', ['Makefile', 'src/a.c'])).toEqual(['Makefile'])
    expect(changedFilesItRuns('cargo build', ['Cargo.toml', 'build.rs', 'src/main.rs'])).toEqual(['Cargo.toml', 'build.rs'])
    expect(changedFilesItRuns('pytest -q', ['tests/test_api.py', 'conftest.py', 'api.py'])).toEqual(['conftest.py', 'tests/test_api.py'])
  })

  it('names a script the command runs by its path', () => {
    expect(changedFilesItRuns('bash scripts/deploy.sh --prod', ['scripts/deploy.sh', 'scripts/other.sh'])).toEqual(['scripts/deploy.sh'])
    expect(changedFilesItRuns('./build.sh', ['build.sh'])).toEqual(['build.sh'])
  })
})
