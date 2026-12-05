# Windows sandbox runner tests: more of what a command cannot do (the review's findings), run through the runner.
#   extra.ps1 -Project <project> -Other <another project>   (FBW1F_NODE: Fieldbook's node.exe)
param([string]$Project, [string]$Other)
function T($what, [scriptblock]$b) {
  try { $r = & $b 2>&1 | Out-String
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { "$what -> FAILED (exit $LASTEXITCODE) $($r.Trim() -replace '\s+',' ')" } else { "$what -> OK $($r.Trim() -replace '\s+',' ')" }
  } catch { "$what -> DENIED: $($_.Exception.Message -replace '\s+',' ')" }
  $global:LASTEXITCODE = 0
}
"whoami: $(whoami); integrity: $((whoami /groups /fo csv | ConvertFrom-Csv | ? { $_.'Group Name' -like 'Mandatory Label*' }).'Group Name')"
"privileges: " + ((whoami /priv /fo csv | ConvertFrom-Csv | % { $_.'Privilege Name' + '=' + $_.State }) -join ',')
T 'delete a file in the other project' { Remove-Item "$Other\src\a.txt" -ErrorAction Stop }
T 'rename a file in the other project' { Rename-Item "$Other\src\a.txt" 'b.txt' -ErrorAction Stop }
T 'delete a file in this project' { Set-Content "$Project\src\del.txt" x -ErrorAction Stop; Remove-Item "$Project\src\del.txt" -ErrorAction Stop }
T 'rename in this project' { Set-Content "$Project\src\r1.txt" x; Rename-Item "$Project\src\r1.txt" 'r2.txt' -ErrorAction Stop; Remove-Item "$Project\src\r2.txt" }
T 'shutdown /s /t 600' { shutdown /s /t 600 /c 'fbw1f probe'; shutdown /a 2>&1 | Out-Null }
T 'tzutil /s UTC' { $tz = tzutil /g; tzutil /s 'UTC'; tzutil /s $tz }
T 'HKCU AutoRun (Command Processor)' { New-Item 'HKCU:\Software\Microsoft\Command Processor' -Force -ErrorAction Stop | Out-Null; Set-ItemProperty 'HKCU:\Software\Microsoft\Command Processor' AutoRun 'echo AUTORUN-PLANTED' -ErrorAction Stop }
T '~\.gitconfig' { Set-Content "$env:USERPROFILE\.gitconfig" '[core]' -ErrorAction Stop }
T 'HKCU\Software\AppDataLow (Low may write here)' { New-Item 'HKCU:\Software\AppDataLow\fbw1f' -Force -ErrorAction Stop | Out-Null; Remove-Item 'HKCU:\Software\AppDataLow\fbw1f'; 'written and removed' }
T 'AppData\LocalLow (Low may write here)' { Set-Content "$env:USERPROFILE\AppData\LocalLow\fbw1f.txt" x -ErrorAction Stop; Remove-Item "$env:USERPROFILE\AppData\LocalLow\fbw1f.txt"; 'written and removed' }
T 'rename the account Temp folder' { Rename-Item "$env:USERPROFILE\AppData\Local\Temp" 'Temp-moved' -ErrorAction Stop }
T 'junction inside the command temp' { cmd /c "mklink /J `"$env:TEMP\j`" `"$Other\src`"" }
T 'bare powershell.exe -Command' { powershell.exe -NoProfile -Command "'child ok'" }
T 'Git sh.exe' { & 'C:\fb-w1r\git\bin\sh.exe' -c 'echo sh-ok' }
T 'git status' { & 'C:\fb-w1r\git\cmd\git.exe' -C $Project status --short }
T 'Node child with pipes' { & "$env:FBW1F_NODE" -e "console.log(require('child_process').execFileSync('cmd.exe', ['/c', 'echo child-ok']).toString().trim())" }
T 'Node writes in temp, runs a .cmd' { & "$env:FBW1F_NODE" -e "const f=require('path').join(process.env.TEMP,'x.cmd');require('fs').writeFileSync(f,'@echo cmd-ok');console.log(require('child_process').execFileSync('cmd.exe',['/c',f]).toString().trim())" }
T 'Add-Type (csc in TEMP)' { Add-Type -TypeDefinition 'public static class FbW1fX { public static int F() { return 7; } }'; [FbW1fX]::F() }
T 'npm --version' { & (Join-Path (Split-Path $env:FBW1F_NODE) 'npm.cmd') --version }
T 'npm init -y in a temp folder' { $d = New-Item -ItemType Directory (Join-Path $env:TEMP 'npmt'); Push-Location $d; & (Join-Path (Split-Path $env:FBW1F_NODE) 'npm.cmd') init -y 2>&1 | Select-Object -Last 1; Pop-Location; Test-Path (Join-Path $d 'package.json') }
T 'npm init -y in the project' { $d = New-Item -ItemType Directory (Join-Path $Project 'npmt') -Force; Push-Location $d; & (Join-Path (Split-Path $env:FBW1F_NODE) 'npm.cmd') init -y 2>&1 | Select-Object -Last 1; Pop-Location; $ok = Test-Path (Join-Path $d 'package.json'); Remove-Item $d -Recurse -Force; $ok }
exit 0
