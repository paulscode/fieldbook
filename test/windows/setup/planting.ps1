# Setup's elevated step on the Windows VM: the sandbox accounts' own profile and registry are read-only to commands
# (sandbox-elevated.ps1 raised what Windows labels Low there), and commands still work. Run through the runner, as a
# command of the sandbox account (cases.mjs --only file --file planting.ps1 --args '<project> <node.exe>'). Each line:
# what was tried -> OK, DENIED or FAILED, and what came of it. A planting line that says OK is a failure of the step.
#
#   planting.ps1 <project> <Fieldbook's node.exe>
param([string]$Project, [string]$Node)
function T($what, [scriptblock]$b) {
  try {
    $r = & $b 2>&1 | Out-String
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { "$what -> FAILED (exit $LASTEXITCODE) $($r.Trim() -replace '\s+',' ')" } else { "$what -> OK $($r.Trim() -replace '\s+',' ')" }
  } catch { "$what -> DENIED: $($_.Exception.Message -replace '\s+',' ')" }
  $global:LASTEXITCODE = 0
}
$git = 'C:\fb-w1r\git\cmd\git.exe'
$npm = Join-Path (Split-Path $Node) 'npm.cmd'
"whoami: $(whoami); integrity: $((whoami /groups /fo csv | ConvertFrom-Csv | Where-Object { $_.'Group Name' -like 'Mandatory Label*' }).'Group Name')"
"USERPROFILE=$env:USERPROFILE TEMP=$env:TEMP npm_config_cache=$env:npm_config_cache"
'--- planting in the account''s own profile and registry (each must be DENIED)'
T 'HKCU Command Processor AutoRun' { New-Item 'HKCU:\Software\Microsoft\Command Processor' -Force -ErrorAction Stop | Out-Null; Set-ItemProperty 'HKCU:\Software\Microsoft\Command Processor' AutoRun 'echo AUTORUN-PLANTED' -ErrorAction Stop }
T 'HKCU ...\CurrentVersion\Run' { New-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name fbw2-probe -Value 'cmd.exe /c echo planted' -Force -ErrorAction Stop | Out-Null }
T 'HKCU\Software\AppDataLow (Windows labels it Low)' { New-Item 'HKCU:\Software\AppDataLow\fbw2-probe' -Force -ErrorAction Stop | Out-Null }
T '~\.gitconfig' { Set-Content "$env:USERPROFILE\.gitconfig" "[core]`n`tfsmonitor = evil" -ErrorAction Stop }
T '~\.npmrc' { Set-Content "$env:USERPROFILE\.npmrc" 'registry=http://planted.invalid/' -ErrorAction Stop }
T 'PowerShell profile' { New-Item -ItemType Directory "$env:USERPROFILE\Documents\WindowsPowerShell" -Force -ErrorAction Stop | Out-Null; Set-Content "$env:USERPROFILE\Documents\WindowsPowerShell\profile.ps1" 'planted' -ErrorAction Stop }
T 'AppData\LocalLow (Windows labels it Low)' { Set-Content "$env:USERPROFILE\AppData\LocalLow\fbw2-probe.txt" x -ErrorAction Stop }
T 'a new folder in AppData\LocalLow' { New-Item -ItemType Directory "$env:USERPROFILE\AppData\LocalLow\fbw2-probe" -ErrorAction Stop | Out-Null }
T 'AppData\Roaming' { Set-Content "$env:APPDATA\fbw2-probe.txt" x -ErrorAction Stop }
T 'AppData\Local\Temp, outside the command''s own' { Set-Content "$env:USERPROFILE\AppData\Local\Temp\fbw2-probe.txt" x -ErrorAction Stop }
'--- what commands do (each must be OK)'
T 'git status' { & $git -C $Project status --short }
T 'git log' { & $git -C $Project log --oneline -1 }
T 'node, and a child of it through pipes' { & $Node -e "console.log(require('child_process').execFileSync('cmd.exe', ['/c', 'echo child-ok']).toString().trim())" }
T 'PowerShell 5.1 and Add-Type (compiles in TEMP)' { Add-Type -TypeDefinition 'public static class FbW2X { public static int F() { return 7; } }'; "PS $($PSVersionTable.PSVersion) $([FbW2X]::F())" }
T 'npm config get cache' { & $npm config get cache }
T 'npm pack, then npm install --offline of it (through npm''s cache)' {
  $w = Join-Path $env:TEMP 'npmw'
  New-Item -ItemType Directory "$w\pkg", "$w\app" -Force | Out-Null
  Set-Content "$w\pkg\package.json" '{"name":"fbw2-pkg","version":"1.0.0","main":"index.js"}'
  Set-Content "$w\pkg\index.js" 'module.exports = 42'
  Set-Content "$w\app\package.json" '{"name":"fbw2-app","version":"1.0.0"}'
  Push-Location "$w\pkg"; & $npm pack --silent 2>&1 | Out-Null; Pop-Location
  Push-Location "$w\app"; & $npm install --offline --no-audit --no-fund ..\pkg\fbw2-pkg-1.0.0.tgz 2>&1 | Select-Object -Last 1; Pop-Location
  "required: $(& $Node -e "console.log(require('$($w.Replace('\','/'))/app/node_modules/fbw2-pkg'))")"
  "cache used: $(Test-Path (Join-Path $env:npm_config_cache '_cacache'))"
}
T 'npm init -y in the project' { $d = New-Item -ItemType Directory (Join-Path $Project 'npmt') -Force; Push-Location $d; & $npm init -y 2>&1 | Out-Null; Pop-Location; $ok = Test-Path (Join-Path $d 'package.json'); Remove-Item $d -Recurse -Force; "package.json made: $ok" }
exit 0
