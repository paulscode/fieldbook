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

  it('names what build tools run from the project: .NET, MSBuild, NuGet, vcpkg and the other common runners', () => {
    const dotnet = ['App/App.csproj', 'App.sln', 'Directory.Build.props', 'Directory.Build.targets', 'global.json', 'NuGet.Config', 'build/custom.targets', 'App/Program.cs', 'README.md']
    const built = ['App.sln', 'App/App.csproj', 'Directory.Build.props', 'Directory.Build.targets', 'NuGet.Config', 'build/custom.targets', 'global.json']
    for (const command of ['dotnet build', 'dotnet run --project App', 'dotnet restore', 'dotnet pack', 'dotnet publish -c Release', 'msbuild App.sln', 'nuget restore']) {
      expect(changedFilesItRuns(command, dotnet), command).toEqual(built)
    }
    expect(changedFilesItRuns('dotnet test', ['App.Tests/CalcTests.cs', 'App/Calc.cs', 'App.Tests/App.Tests.csproj', 'latest/notes.md', 'docs/latest.cs'])).toEqual(['App.Tests/App.Tests.csproj', 'App.Tests/CalcTests.cs'])
    expect(changedFilesItRuns('dotnet test', ['tests/Unit/A.cs', 'src/App_Specs/B.cs', 'CalcSpec.fs'])).toEqual(['CalcSpec.fs', 'src/App_Specs/B.cs', 'tests/Unit/A.cs'])
    // On Windows, by PowerShell's names (MSBuild.exe, dotnet.exe) and without case.
    expect(changedFilesItRuns('& C:\\BuildTools\\MSBuild.exe /restore', ['app.vcxproj', 'main.cpp'], 'pwsh')).toEqual(['app.vcxproj'])
    expect(changedFilesItRuns('dotnet.exe build', ['APP.CSPROJ', 'nuget.config'], 'pwsh')).toEqual(['APP.CSPROJ', 'nuget.config'])
    expect(changedFilesItRuns('vcpkg install', ['vcpkg.json', 'ports/zlib/portfile.cmake', 'triplets/x64.cmake', 'src/a.c'])).toEqual(['ports/zlib/portfile.cmake', 'triplets/x64.cmake', 'vcpkg.json'])
    for (const [command, changed, runs] of [
      ['deno task build', ['deno.json', 'package.json', 'main.ts'], ['deno.json', 'package.json']],
      ['deno test', ['tests/a.test.ts', 'main.ts'], ['tests/a.test.ts']],
      ['composer install', ['composer.json', 'src/A.php'], ['composer.json']],
      ['phpunit', ['tests/ATest.php', 'phpunit.xml', 'src/A.php'], ['phpunit.xml', 'tests/ATest.php']],
      ['mix test', ['mix.exs', 'config/config.exs', 'test/a_test.exs', 'lib/a.ex'], ['config/config.exs', 'mix.exs', 'test/a_test.exs']],
      ['sbt compile', ['build.sbt', 'project/plugins.sbt', 'project/Deps.scala', 'src/main/scala/A.scala'], ['build.sbt', 'project/Deps.scala', 'project/plugins.sbt']],
      ['swift build', ['Package.swift', 'Plugins/Gen/plugin.swift', 'Sources/A/a.swift'], ['Package.swift', 'Plugins/Gen/plugin.swift']],
      ['xcodebuild -scheme App', ['App.xcodeproj/project.pbxproj', 'Config.xcconfig', 'App/a.swift'], ['App.xcodeproj/project.pbxproj', 'Config.xcconfig']],
      ['bazel build //...', ['BUILD.bazel', 'MODULE.bazel', 'tools/defs.bzl', '.bazelrc', 'src/a.cc'], ['.bazelrc', 'BUILD.bazel', 'MODULE.bazel', 'tools/defs.bzl']],
      ['meson setup build', ['meson.build', 'src/a.c'], ['meson.build']],
      ['ant jar', ['build.xml', 'src/A.java'], ['build.xml']],
      ['lein test', ['project.clj', 'src/a.clj'], ['project.clj']],
      ['stack build', ['package.yaml', 'stack.yaml', 'Setup.hs', 'src/A.hs'], ['Setup.hs', 'package.yaml', 'stack.yaml']],
      ['rebar3 compile', ['rebar.config', 'src/a.erl'], ['rebar.config']],
      ['task build', ['Taskfile.yml', 'main.go'], ['Taskfile.yml']],
      ['turbo run build', ['turbo.json', 'package.json', 'apps/web/package.json', 'apps/web/a.ts'], ['apps/web/package.json', 'package.json', 'turbo.json']],
      ['bundle install', ['Gemfile', 'mygem.gemspec', 'lib/a.rb'], ['Gemfile', 'mygem.gemspec']],
    ] as const) {
      expect(changedFilesItRuns(command, changed), command).toEqual(runs)
    }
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

  it('reads the command line a shell started by Start-Process is given, and names what it runs (F-APP-1)', () => {
    const changed = ['package.json', 'src/app.ts', 'x.ps1', 'Makefile']
    for (const [command, runs] of [
      ['Start-Process cmd.exe -ArgumentList "/c npm install"', ['package.json']],
      ["Start-Process cmd -ArgumentList '/c','npm install' -Wait", ['package.json']],
      ['Start-Process cmd "/c npm install"', ['package.json']],
      ["Start-Process -FilePath C:\\Windows\\System32\\cmd.exe -ArgumentList '/s /c npm install' -NoNewWindow", ['package.json']],
      ["Start-Process -WorkingDirectory C:\\app cmd.exe -ArgumentList '/c make'", ['Makefile']],
      ["Start-Process pwsh -ArgumentList '-File','x.ps1'", ['x.ps1']],
      ["Start-Process powershell -ArgumentList '-NoProfile', '-Command', 'npm install'", ['package.json']],
      ["saps wsl -ArgumentList 'npm install'", ['package.json']],
      ["Start-Process bash -ArgumentList '-c','make all'", ['Makefile']],
      ['& cmd /c npm install', ['package.json']],
      ['cmd /c start npm install', ['package.json']],
      ['cmd /c start "" npm install', ['package.json']],
      ['cmd /c start /b /wait npm install', ['package.json']],
      ['cmd /c call npm install', ['package.json']],
      ['cmd /s /c"npm install"', ['package.json']],
      ['cmd /c cmd /c npm install', ['package.json']],
      ['wsl npm install', ['package.json']],
      ['wsl -d Ubuntu -e make', ['Makefile']],
      ['wsl --cd /src -- npm install', ['package.json']],
      ['bash -c "npm install"', ['package.json']],
    ] as const) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(runs)
    }
  })

  it('names every changed file where a process is started in a way its command line cannot be read (F-APP-1)', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      // Review 2's reproductions.
      '$p = New-Object Diagnostics.Process; $p.StartInfo.FileName = "cmd.exe"; $p.StartInfo.Arguments = "/c npm install"; $p.Start()',
      // Process objects and their start information, whatever is done with them.
      "$p = [System.Diagnostics.Process]::new(); $p.StartInfo.FileName = 'npm'; $null = $p.Start()",
      '$i = New-Object System.Diagnostics.ProcessStartInfo npm',
      "$si = [Diagnostics.ProcessStartInfo]'npm'",
      '$x.Start()',
      // Start-Process with arguments built at run time.
      'Start-Process cmd -ArgumentList $a',
      'Start-Process cmd -ArgumentList ("/c", "npm install")',
      "Start-Process cmd -ArgumentList @('/c', 'npm install')",
      'Start-Process cmd "/c $cmd"',
      // cmd's start with a title (or a quoted program), and cmd's own run-time changes.
      'cmd /c start "build" npm install',
      'cmd /c start /b "C:\\Program Files\\nodejs\\npm.cmd" install',
      'cmd /c n^pm install',
      // PowerShell splats @npm before cmd sees it.
      'cmd /c @npm install',
      'cmd /v:on /c "set x=npm&& !x! install"',
      // WMI, CIM, scheduled tasks, COM shells.
      'Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList "cmd /c npm install"',
      "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='npm install'}",
      "([wmiclass]'Win32_Process').Create('npm install')",
      'wmic process call create "npm install"',
      'schtasks /create /tn x /tr "npm install" /sc once /st 00:00',
      "Register-ScheduledTask -TaskName x -Action (New-ScheduledTaskAction -Execute 'npm' -Argument install)",
      "$a = New-ScheduledTaskAction -Execute npm",
      "(New-Object -ComObject WScript.Shell).Run('npm install')",
      "(New-Object -ComObject Shell.Application).ShellExecute('npm', 'install')",
      "Add-Type -TypeDefinition $src; [Runner]::Go()",
      "Register-ObjectEvent $timer Elapsed -Action { npm install }",
      // Terminals and launchers that take a command line of their own.
      'wt -w 0 nt cmd /c npm install',
      'conhost.exe cmd /c npm install',
      'runas /user:me "npm install"',
      'forfiles /m *.json /c "cmd /c npm install"',
      'explorer.exe run.bat',
      // Commands piped into a shell or an interpreter.
      "'npm install' | cmd",
      'Get-Content steps.txt | powershell -Command -',
      "'npm install' | wsl",
      // wsl and bash with a command line built at run time.
      'wsl $cmd',
      'bash -c "$cmd"',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
  })

  it('names nothing new for harmless commands that only mention process starts, in quotes or as data', () => {
    // (Not package.json: git's hook managers are configured there, so git names it.)
    const changed = ['README.md', 'src/app.ts']
    for (const command of [
      'git commit -m "Use Process.Start()"',
      "git commit -m 'Call $p.Start() and [Diagnostics.Process]::Start once'",
      'rg -F "Process.Start("',
      'git grep ProcessStartInfo',
      'Get-CimInstance Win32_Process | Select Name',
      'Get-WmiObject Win32_Process | Select-Object ProcessId',
      '$cred = New-Object System.Management.Automation.PSCredential("me", $pw)',
      'Get-Content x.json | python -m json.tool',
      'Get-Content data.csv | node scripts/count.js',
      'Get-Content x.ps1 | pwsh -File lint.ps1',
      'git log --grep cmd HEAD^',
      'cd cmd; git diff HEAD^',
      'node -e "require(\'./x\').start()"',
      'Write-Output "a & $b; c"',
      'Select-String -Pattern "cmd /c start" -Path notes.md',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual([])
    }
    // What a quoted argument is given to and runs is still read.
    changed.push('package.json')
    expect(changedFilesItRuns('"npm install" | cmd', changed, 'pwsh')).toEqual([...changed].sort())
    expect(changedFilesItRuns('Get-Content steps.txt | python', changed, 'pwsh')).toEqual([...changed].sort())
    expect(changedFilesItRuns('"$(npm install)"', changed, 'pwsh')).toEqual(['package.json'])
    expect(changedFilesItRuns("pwsh -c '$p = New-Object Diagnostics.Process; $p.Start()'", ['README.md'], 'pwsh')).toEqual(['README.md'])
  })

  it('reads a command line handed to cmd whole, its if, switches run together, and quoted program paths with spaces', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      'cmd /c "cd /d sub && call npm i"',
      'cmd /c if exist node_modules npm test',
      'cmd /c if not exist node_modules npm install',
      'cmd /c if /i "%x%"=="y" npm i',
      'cmd /s/c npm i',
      'cmd /s /c "npm i"',
      '& "C:\\Program Files\\nodejs\\npm.cmd" install',
      'Start-Process "C:\\Program Files\\nodejs\\npm.cmd" -ArgumentList install',
      'Start-Process -FilePath "C:\\Program Files\\nodejs\\npm.cmd" -ArgumentList "install"',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toContain('package.json')
    }
    expect(changedFilesItRuns('cmd /c "cd /d sub && call npm i"', changed, 'pwsh')).toEqual(['package.json'])
    expect(changedFilesItRuns('& "C:\\Program Files\\nodejs\\npm.cmd" install', changed, 'pwsh')).toEqual(['package.json'])
    expect(programsOf('cmd /c if exist node_modules npm test', 0, 'pwsh')).toEqual(['cmd', 'npm'])
  })

  it("reads here-strings and PowerShell's typographic quotes, and names every changed file where quoting is not clear", () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      "Write-Output @'\nDon't break\n'@\nnpm test",
      'Write-Output @"\nthe "x\n"@; npm test',
      "Write-Output ‘a'; npm test",
      'Write-Output “a"; npm test',
      'Write-Output ‚a‛; npm test',
      'Write-Output „a”; npm test',
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toContain('package.json')
    }
    expect(changedFilesItRuns("Write-Output @'\nnpm install\n'@", changed, 'pwsh')).toEqual([])
    expect(changedFilesItRuns('Write-Output @"\n$(npm install)\n"@', changed, 'pwsh')).toEqual(['package.json'])
    // Left open: every changed file.
    for (const command of ["Write-Output 'a; npm test", 'Write-Output "a', "Write-Output @'\nnever closed"]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
  })

  it('reads past the values of a piped-into program\'s options, and takes an option it does not know to leave it reading what is piped', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const command of [
      "echo 'npm test' | powershell -ExecutionPolicy Bypass",
      "echo 'npm test' | pwsh -NoProfile -ep Bypass -Command -",
      "echo 'npm test' | wsl -d Ubuntu",
      "Get-Content steps.py | python -X utf8",
      "Get-Content steps.py | python -W ignore -u",
      "Get-Content steps.js | node --some-new-flag",
      "Get-Content steps.rb | ruby -r json",
    ]) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
    for (const command of [
      'Get-Content x.json | python -X utf8 -m json.tool',
      'Get-Content x.ps1 | powershell -ExecutionPolicy Bypass -File lint.ps1',
      'Get-Content data.csv | wsl -d Ubuntu wc -l',
      'Get-Content data.csv | node -r ts-node/register count.ts',
    ]) {
      expect(changedFilesItRuns(command, ['README.md'], 'pwsh'), command).toEqual([])
    }
  })

  it("reads a here-string's header past any number of blanks, cmd lines in PowerShell's typographic quotes, what wsl's command reads from a pipe, and the stop-parsing token", () => {
    const changed = ['package.json', 'src/app.ts']
    expect(changedFilesItRuns(`@"${' '.repeat(70)}\nx"\n"@; npm install #"`, ['package.json'], 'pwsh')).toEqual(['package.json'])
    expect(changedFilesItRuns(`Write-Output @'${'\t'.repeat(200)}\nnpm install\n'@`, ['README.md'], 'pwsh')).toEqual([])
    for (const command of ['cmd /c “npm install”', 'cmd /c“npm install”', 'cmd /c ‘npm install’']) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
    for (const command of ['"npm install" | wsl bash', '"npm install" | wsl -d Ubuntu sh', '"npm install" | wsl -e bash', '"npm install" | wsl -- bash', '"npm install" | wsl sh -s', '"npm install" | wsl']) {
      expect(changedFilesItRuns(command, changed, 'pwsh'), command).toEqual(changed)
    }
    expect(changedFilesItRuns('Get-Content data.csv | wsl -d Ubuntu wc -l', ['README.md'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns("where.exe --% ' | npm install #'", changed, 'pwsh')).toEqual(changed)
    expect(changedFilesItRuns("git log --format='%h --%'", ['README.md'], 'pwsh')).toEqual([])
  })

  it('reads a long command line in time, and names every changed file past what it reads', () => {
    const changed = ['package.json', 'src/app.ts']
    for (const unit of ['new-object ', 'start -f ', '& "', '& x', '|x/', 'cmd ', '"$(', 'start ']) {
      const command = unit.repeat(Math.floor(16 * 1024 / unit.length) - 1)
      const started = performance.now()
      changedFilesItRuns(command, changed, 'pwsh')
      expect(performance.now() - started, unit).toBeLessThan(1000)
    }
    expect(changedFilesItRuns(`echo ${'x'.repeat(20 * 1024)}`, changed, 'pwsh')).toEqual(changed)
    expect(changedFilesItRuns(`echo ${'x'.repeat(20 * 1024)}`, changed)).toEqual(changed)
  })

  it('keeps static Start-Process, cmd and wsl commands precise', () => {
    expect(changedFilesItRuns('Start-Process -FilePath C:\\tools\\gradlew.bat -Wait', ['package.json', 'build.gradle'], 'pwsh')).toEqual(['build.gradle'])
    expect(changedFilesItRuns("Start-Process notepad -ArgumentList 'README.md'", ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('Start-Sleep 2; Write-Output $x', ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('cmd /c dir', ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('wsl --shutdown', ['package.json'], 'pwsh')).toEqual([])
    expect(changedFilesItRuns('wsl ls -la', ['package.json'], 'pwsh')).toEqual([])
    expect(programsOf("Start-Process cmd.exe -ArgumentList '/c npm install'", 0, 'pwsh')).toEqual(['start-process', 'cmd', 'npm'])
  })

  it('reads bash commands as before', () => {
    expect(changedFilesItRuns('& .\\build.ps1', ['build.ps1'])).toEqual(['build.ps1'])
    expect(programsOf('NPM test')).toEqual(['NPM'])
  })
})
