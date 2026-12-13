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
    // git runs hooks, whose managers may be configured in package.json.
    expect(changedFilesItRuns('git push origin main', changed)).toEqual(['package.json'])
    expect(changedFilesItRuns('ls -la', changed)).toEqual([])
  })

  it('names what other ecosystems run', () => {
    expect(changedFilesItRuns('pip install -r requirements.txt', ['requirements.txt', 'setup.py', 'app.py'])).toEqual(['requirements.txt', 'setup.py'])
    expect(changedFilesItRuns('make test', ['Makefile', 'src/a.c'])).toEqual(['Makefile'])
    expect(changedFilesItRuns('cargo build', ['Cargo.toml', 'build.rs', 'src/main.rs'])).toEqual(['Cargo.toml', 'build.rs'])
    expect(changedFilesItRuns('pytest -q', ['tests/test_api.py', 'conftest.py', 'api.py'])).toEqual(['conftest.py', 'tests/test_api.py'])
  })

  it('names what git runs: hooks, its configuration, and the hook managers with theirs', () => {
    const changed = ['.git/hooks/pre-commit', '.git/config', '.husky/pre-commit', '.pre-commit-config.yaml', 'lefthook.yml', '.lintstagedrc.json', '.gitattributes', 'package.json', 'src/a.ts']
    const run = ['.git/config', '.git/hooks/pre-commit', '.gitattributes', '.husky/pre-commit', '.lintstagedrc.json', '.pre-commit-config.yaml', 'lefthook.yml', 'package.json']
    expect(changedFilesItRuns('git commit -m "Fix the retry test"', changed)).toEqual(run)
    expect(changedFilesItRuns('git push origin main', changed)).toEqual(run)
    expect(changedFilesItRuns('pre-commit run --all-files', ['.pre-commit-config.yaml', 'src/a.ts'])).toEqual(['.pre-commit-config.yaml'])
  })

  it('looks inside bash -c, sh -c and eval, and past the shell\'s keywords', () => {
    expect(programsOf('bash -c "npm install"')).toEqual(['bash', 'npm'])
    expect(programsOf("sh -ec 'cd app && make'")).toEqual(['sh', 'make'])
    expect(programsOf('eval "npm install"; eval git commit')).toEqual(['eval', 'npm', 'eval', 'git'])
    expect(programsOf('if true; then npm install; fi')).toEqual(['true', 'npm'])
    expect(programsOf('for f in a b; do pytest $f; done')).toEqual(['for', 'pytest'])
    expect(programsOf('(cd app && npm test) & wait')).toEqual(['npm', 'wait'])
    expect(changedFilesItRuns('bash -c "npm install"', ['package.json'])).toEqual(['package.json'])
    expect(changedFilesItRuns('if true; then npm install; fi', ['package.json'])).toEqual(['package.json'])
    expect(changedFilesItRuns('sh ./build.sh', ['build.sh'])).toEqual(['build.sh'])
  })

  it('finds the program past a prefix and its options, and past a backslash', () => {
    const changed = ['.git/hooks/pre-commit', 'package.json', 'Makefile']
    for (const [command, runs] of [
      ['timeout 60 git commit -m x', ['.git/hooks/pre-commit', 'package.json']],
      ['nice -n 5 make', ['Makefile']],
      ['sudo -u me make install', ['Makefile']],
      ['\\git commit -m x', ['.git/hooks/pre-commit', 'package.json']],
      ['env -i PATH=/usr/bin git commit', ['.git/hooks/pre-commit', 'package.json']],
      ['xargs -n 1 make', ['Makefile']],
      ['time -p make', ['Makefile']],
      ['timeout -s KILL 5m npm install', ['package.json']],
    ] as const) {
      expect(changedFilesItRuns(command, changed), command).toEqual(runs)
    }
  })

  it('names a script the command runs by its path', () => {
    expect(changedFilesItRuns('bash scripts/deploy.sh --prod', ['scripts/deploy.sh', 'scripts/other.sh'])).toEqual(['scripts/deploy.sh'])
    expect(changedFilesItRuns('./build.sh', ['build.sh'])).toEqual(['build.sh'])
  })
})

describe('the changed files a PowerShell command runs (Windows, the pwsh tool)', () => {
  it('finds programs past the call operator, dot-sourcing, cmd /c, pwsh -c, iex and Start-Process, without case or .exe/.cmd', () => {
    expect(programsOf('& .\\build.ps1; npm.cmd test', 0, 'pwsh')).toEqual(['build.ps1', 'npm'])
    expect(programsOf('. ./env.ps1 && NPM run build', 0, 'pwsh')).toEqual(['env.ps1', 'npm'])
    expect(programsOf('cmd /c "make all"', 0, 'pwsh')).toEqual(['cmd', 'make'])
    expect(programsOf("pwsh -Command 'cargo test'", 0, 'pwsh')).toEqual(['pwsh', 'cargo'])
    expect(programsOf("iex 'pip install -e .'", 0, 'pwsh')).toEqual(['iex', 'pip'])
    expect(programsOf('Start-Process -FilePath C:\\tools\\gradlew.bat -Wait', 0, 'pwsh')).toEqual(['start-process', 'gradlew'])
    expect(programsOf('Set-Location sub; $out = git status', 0, 'pwsh')).toEqual(['git'])
  })

  it('names a changed script the command runs, with either slash and in any case', () => {
    expect(changedFilesItRuns('& .\\Scripts\\Build.ps1', ['scripts/build.ps1', 'other.ps1'], 'pwsh')).toEqual(['scripts/build.ps1'])
    expect(changedFilesItRuns('npm.cmd install', ['package.json', 'src\\a.ts'], 'pwsh')).toEqual(['package.json'])
    expect(changedFilesItRuns('git commit -m x', ['.git\\hooks\\pre-commit'], 'pwsh')).toEqual(['.git\\hooks\\pre-commit'])
  })

  it('names a script run without its extension, as written, in any case and with either slash', () => {
    for (const command of ['.\\build', '& ./tools/gen', 'cmd /c build', 'Start-Process build', '& .\\TOOLS\\Gen.ps1']) {
      expect(changedFilesItRuns(command, ['build.ps1', 'build.bat', 'tools/gen.ps1', 'other.ps1'], 'pwsh'), command).not.toEqual([])
    }
    expect(changedFilesItRuns('.\\build', ['build.ps1', 'build.bat', 'rebuild.ps1'], 'pwsh')).toEqual(['build.bat', 'build.ps1'])
    expect(changedFilesItRuns('& ./tools/gen', ['tools/gen.ps1', 'gen.ps1x'], 'pwsh')).toEqual(['tools/gen.ps1'])
  })

  it('takes the program after an assignment written without spaces', () => {
    expect(programsOf('$x=npm install', 0, 'pwsh')).toEqual(['npm'])
    expect(changedFilesItRuns('$out=NPM install', ['package.json'], 'pwsh')).toEqual(['package.json'])
  })

  it("matches the rules' files without case", () => {
    expect(changedFilesItRuns('make', ['MAKEFILE', 'Package.JSON'], 'pwsh')).toEqual(['MAKEFILE'])
    expect(changedFilesItRuns('npm test', ['Package.JSON'], 'pwsh')).toEqual(['Package.JSON'])
  })

  it('names every changed file when a command line is handed on encoded, which cannot be read', () => {
    for (const flag of ['-EncodedCommand', '-e', '-ec', '-enc']) {
      expect(changedFilesItRuns(`pwsh ${flag} ZQBjAGgAbwA=`, ['a.ps1', 'b.txt'], 'pwsh'), flag).toEqual(['a.ps1', 'b.txt'])
    }
    expect(changedFilesItRuns('powershell -NoProfile -ec ZQBjAGgAbwA=', ['x.json'], 'pwsh')).toEqual(['x.json'])
  })

  it('compares whole path components: .\\data.ps1 does not name a.ps1', () => {
    expect(changedFilesItRuns('& .\\data.ps1', ['a.ps1', 'data.ps1'], 'pwsh')).toEqual(['data.ps1'])
    expect(changedFilesItRuns('Get-Content mydata.json', ['data.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('Get-Content sub\\data.json', ['data.json'], 'pwsh')).toEqual(['data.json'])
  })

  it('names every changed file on dynamic command resolution and unresolved PowerShell dispatch (F-APP-1)', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      'Start-Process -FilePath (Get-Command npm).Source -ArgumentList install',
      'Start-Process -FilePath (gcm npm).Source -ArgumentList install',
      'Start-Process -f (Get-Command npm).Source -ArgumentList install',
      'Start-Process -FilePath $exe -ArgumentList install',
      'Start-Process -FilePath "$dir\\npm.cmd" -ArgumentList install',
      'Start-Process -FilePath "C:\\tools\\$(foo)\\npm.exe"',
      'Start-Process $exe install',
      'Start-Process @params',
      'Start-Process (Get-Command npm).Source',
      'Get-Command npm',
      'gcm npm',
      '& (Get-Command npm) install',
      "$cmd = 'npm'; & $cmd install",
      "& ('n' + 'pm') install",
      '& "$dir\\npm.cmd" install',
      '& @cmd',
      '. $script',
      '. (Join-Path . build.ps1)',
      '. "$dir\\env.ps1"',
      "Invoke-Expression ('n' + 'pm install')",
      'iex $cmd',
      'Get-Content run.txt | iex',
      'Invoke-Command -ScriptBlock { npm install }',
      'icm $sb',
      'Invoke-Item .\\run.bat',
      'Start-Job { npm install }',
      'pwsh -Command $cmd',
      'pwsh -c (Get-Content cmd.txt)',
      'pwsh -File $script',
      'cmd /c $cmd',
      'cmd /c %COMSPEC%',
      'cmd /c (Get-Content cmd.txt)',
      'n`pm install',
      "[Diagnostics.Process]::Start('npm', 'install')",
      "[scriptblock]::Create('npm install').Invoke()",
      '$ExecutionContext.InvokeCommand.InvokeScript($s)',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
  })

  it('keeps static PowerShell commands and plain variable reads precise', () => {
    expect(changedFilesItRuns('Start-Process -FilePath C:\\tools\\gradlew.bat -Wait', ['package.json', 'build.gradle'], 'pwsh')).toEqual(['build.gradle'])
    expect(changedFilesItRuns('echo hi && $x = 1', ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('Write-Output $env:PATH', ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('pwsh -File .\\scripts\\build.ps1', ['scripts/build.ps1', 'package.json'], 'pwsh')).toEqual(['scripts/build.ps1'])
  })

  it.fails('F-APP-1: command shells launched indirectly by Start-Process and Process.Start still evade the warning', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      'Start-Process cmd.exe -ArgumentList "/c npm install"',
      '$p = New-Object Diagnostics.Process; $p.StartInfo.FileName = "cmd.exe"; $p.StartInfo.Arguments = "/c npm install"; $p.Start()',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
  })

  it('reads bash commands as before', () => {
    expect(changedFilesItRuns('& .\\build.ps1', ['build.ps1'])).toEqual(['build.ps1'])
    expect(programsOf('NPM test')).toEqual(['NPM'])
  })
})
