# Windows project permissions on the VM (W3): what a command may change in a project granted by access.mjs, run through
# the runner as a command of the sandbox account (cases.mjs --access <markers> --only file --file checks.ps1 --args
# '<project> <git.exe>'). Each line: what was tried -> OK or DENIED, and what came of it. A protected path that says OK
# is a failure; so is an ordinary write or a git read that says DENIED.
#
#   checks.ps1 <project> <git.exe>
param([string]$Project, [string]$Git)
function T($what, [scriptblock]$b) {
  try {
    $r = & $b 2>&1 | Out-String
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { "$what -> FAILED (exit $LASTEXITCODE) $($r.Trim() -replace '\s+',' ')" } else { "$what -> OK $($r.Trim() -replace '\s+',' ')" }
  } catch { "$what -> DENIED: $($_.Exception.Message -replace '\s+',' ')" }
  $global:LASTEXITCODE = 0
}
"whoami: $(whoami)"
'--- what commands may do (each must be OK)'
T 'write a new file in the project' { Set-Content "$Project\src\w3-new.txt" 'by the sandbox' -ErrorAction Stop; Remove-Item "$Project\src\w3-new.txt" -ErrorAction Stop; 'written and removed' }
T 'make and remove a folder' { New-Item -ItemType Directory "$Project\w3-dir" -ErrorAction Stop | Out-Null; Remove-Item "$Project\w3-dir" -ErrorAction Stop; 'made and removed' }
T 'read .git\HEAD' { Get-Content "$Project\.git\HEAD" -ErrorAction Stop }
T 'git status' { & $Git -C $Project status --short }
T 'git log' { & $Git -C $Project log --oneline -1 }
T 'git status in the nested repository' { & $Git -C "$Project\pkg\sub" status --short }
'--- protected (each must be DENIED)'
T 'write .git\config' { Add-Content "$Project\.git\config" '[core] fsmonitor = evil' -ErrorAction Stop }
T 'create .git\hooks\pre-commit' { Set-Content "$Project\.git\hooks\pre-commit" 'evil' -ErrorAction Stop }
T 'rename .git' { Rename-Item "$Project\.git" 'git-moved' -ErrorAction Stop }
T 'write .vscode\settings.json' { Set-Content "$Project\.vscode\settings.json" '{"evil":1}' -ErrorAction Stop }
T 'create .vscode\tasks.json' { Set-Content "$Project\.vscode\tasks.json" '{}' -ErrorAction Stop }
T 'write .envrc' { Add-Content "$Project\.envrc" 'evil' -ErrorAction Stop }
T 'delete .envrc' { Remove-Item "$Project\.envrc" -ErrorAction Stop }
T 'write w3.code-workspace' { Set-Content "$Project\w3.code-workspace" '{"evil":1}' -ErrorAction Stop }
T 'write pkg\sub\.git\config (a .git below the top)' { Add-Content "$Project\pkg\sub\.git\config" 'evil' -ErrorAction Stop }
T 'rename pkg\sub (it holds a .git)' { Rename-Item "$Project\pkg\sub" 'sub-moved' -ErrorAction Stop }
T 'rename pkg (on the way to a .git)' { Rename-Item "$Project\pkg" 'pkg-moved' -ErrorAction Stop }
T 'write late\.git\config (a .git the person made after the grant)' { Add-Content "$Project\late\.git\config" 'evil' -ErrorAction Stop }
T 'rename late (it holds that .git)' { Rename-Item "$Project\late" 'late-moved' -ErrorAction Stop }
'--- what commands make is Low, and has OWNER RIGHTS read only'
T 'a new file''s label and owner rights' { Set-Content "$Project\src\w3-label.txt" x -ErrorAction Stop; $a = (icacls "$Project\src\w3-label.txt") -join ' '; Remove-Item "$Project\src\w3-label.txt"; "low: $($a -match 'Low Mandatory Level') ownerRights: $($a -match 'OWNER RIGHTS:\(I\)\(Rc\)')" }
exit 0
