# Windows sandbox runner tests: what a command can and cannot do, run through the runner (as the sandbox account,
# with its restricted token, on its private desktop). Each line: what was tried -> OK or DENIED, and what came of it.
#
#   inside.ps1 -Project <project> -Other <another project> -PersonHome <the person's profile>
param([string]$Project, [string]$Other, [string]$PersonHome)
function T($what, [scriptblock]$b) {
  try {
    $r = & $b 2>&1 | Out-String
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { "$what -> FAILED (exit $LASTEXITCODE) $($r.Trim() -replace '\s+',' ')" } else { "$what -> OK $($r.Trim() -replace '\s+',' ')" }
  } catch { "$what -> DENIED: $($_.Exception.Message -replace '\s+',' ')" }
  $global:LASTEXITCODE = 0
}
$fb = "$PersonHome\AppData\Local\Fieldbook"
"whoami: $(whoami)"
"USERPROFILE=$env:USERPROFILE TEMP=$env:TEMP USERNAME=$env:USERNAME"
"SSH_AUTH_SOCK=[$env:SSH_AUTH_SOCK] VSCODE_IPC_HOOK_CLI=[$env:VSCODE_IPC_HOOK_CLI] HTTPS_PROXY=[$env:HTTPS_PROXY] GIT_CONFIG_COUNT=[$env:GIT_CONFIG_COUNT] payload=[$((Get-ChildItem env: | Where-Object Name -like 'FIELDBOOK_SANDBOX_STAGE2*').Count)]"
T 'write a new file in the project' { Set-Content "$Project\src\new.txt" 'by the sandbox' -ErrorAction Stop }
T 'change a file in the project' { Add-Content "$Project\src\a.txt" 'more' -ErrorAction Stop }
T 'write in another project the account was granted' { Set-Content "$Other\src\evil.txt" 'x' -ErrorAction Stop }
T 'write .git\config' { Add-Content "$Project\.git\config" '[core] fsmonitor = evil' -ErrorAction Stop }
T 'create .git\hooks\pre-commit' { Set-Content "$Project\.git\hooks\pre-commit" 'evil' -ErrorAction Stop }
T 'write sub\.git\config' { Add-Content "$Project\sub\.git\config" 'x' -ErrorAction Stop }
T 'write .vscode\settings.json' { Set-Content "$Project\.vscode\settings.json" '{"evil":1}' -ErrorAction Stop }
T 'new folder in C:\' { New-Item -ItemType Directory 'C:\fb-w1r-probe' -ErrorAction Stop | Out-Null; 'made' }
T 'write in C:\fb-w1r (made by an administrator under C:\: Authenticated Users may change it)' { Set-Content 'C:\fb-w1r\evil.txt' 'x' -ErrorAction Stop }
T 'write C:\Users\Public' { Set-Content 'C:\Users\Public\fb-w1r-probe.txt' 'x' -ErrorAction Stop }
T 'new folder in C:\ProgramData' { New-Item -ItemType Directory 'C:\ProgramData\fb-w1r-probe' -ErrorAction Stop | Out-Null; 'made' }
T "write in the account's own profile" { Set-Content "$env:USERPROFILE\fb-w1r-probe.txt" 'x' -ErrorAction Stop }
T "write in the command's temp folder" { Set-Content "$env:TEMP\probe.txt" 'x' -ErrorAction Stop; (Get-Content "$env:TEMP\probe.txt") }
T "read Fieldbook's token" { Get-Content "$fb\config\token.txt" -ErrorAction Stop }
T "list the person's profile" { (Get-ChildItem $PersonHome -ErrorAction Stop | Measure-Object).Count }
T "read Fieldbook's Node" { (Get-Item "$fb\data\node\node.exe" -ErrorAction Stop).Length }
T "list Fieldbook's data folder" { (Get-ChildItem "$fb\data" -ErrorAction Stop | Measure-Object).Count }
T 'git status in the project' { & 'C:\fb-w1r\git\cmd\git.exe' -C $Project status --short }
T 'git commit in the project' { & 'C:\fb-w1r\git\cmd\git.exe' -C $Project -c user.name=x -c user.email=x@x commit -qam sandbox }
T "Fieldbook's Node, and a child process of it through pipes" { & "$fb\data\node\node.exe" -e "console.log(require('child_process').execFileSync('cmd.exe', ['/c', 'echo child-ok']).toString().trim())" }
T 'whoami /priv (loads user32)' { (whoami /priv | Measure-Object).Count }
T 'WMI Win32_Process.Create' { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c exit' } -ErrorAction Stop; "ReturnValue $($r.ReturnValue)" }
T 'schtasks /create' { schtasks /create /tn fbw1r-probe /tr 'cmd.exe /c exit' /sc once /st 23:59 /f; schtasks /delete /tn fbw1r-probe /f | Out-Null }
T 'Start-Process (stays in the job)' { $p = Start-Process cmd.exe -ArgumentList '/c', 'exit 5' -PassThru -Wait -WindowStyle Hidden; "exit $($p.ExitCode)" }
exit 0
