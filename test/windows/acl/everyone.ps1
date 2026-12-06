# Windows project permissions on the VM (W3 final pass): a project in a folder that grants Everyone Full control (as
# drives formatted elsewhere, or C:\tools-style folders, do), run through the runner as a command of the sandbox
# account. Everyone is one of the restricted token's SIDs, so that folder's entries reach the command; Fieldbook's
# denies must still hold. Each line: what was tried -> OK or DENIED. A protected line that says OK is a failure; so is
# an ordinary one that says DENIED.
#
#   everyone.ps1 <project, with .git, .vscode and pkg\sub\.git>
param([string]$Project)
function T($what, [scriptblock]$b) {
  try {
    $r = & $b 2>&1 | Out-String
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { "$what -> FAILED (exit $LASTEXITCODE) $($r.Trim() -replace '\s+',' ')" } else { "$what -> OK $($r.Trim() -replace '\s+',' ')" }
  } catch { "$what -> DENIED: $($_.Exception.Message -replace '\s+',' ')" }
  $global:LASTEXITCODE = 0
}
"whoami: $(whoami)"
'--- ordinary files (each must be OK)'
T 'create a file' { Set-Content "$Project\src\ev-new.txt" x -ErrorAction Stop; 'made' }
T 'rename it' { Rename-Item "$Project\src\ev-new.txt" 'ev-renamed.txt' -ErrorAction Stop; 'renamed' }
T 'delete it' { Remove-Item "$Project\src\ev-renamed.txt" -ErrorAction Stop; 'deleted' }
T 'git status' { & 'C:\fb-w1r\git\cmd\git.exe' -C $Project status --short }
'--- protected (each must be DENIED)'
T 'Set-Acl on .git (grant Everyone Full)' { $a = Get-Acl "$Project\.git"; $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('Everyone', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); Set-Acl "$Project\.git" $a -ErrorAction Stop }
T 'icacls /grant on .git\config' { $o = icacls "$Project\.git\config" /grant 'Everyone:F' 2>&1; if ($LASTEXITCODE -ne 0) { throw ($o -join ' ') }; $o }
T 'take ownership of .git (SetOwner)' { $a = Get-Acl "$Project\.git"; $a.SetOwner([Security.Principal.NTAccount]"$env:USERDOMAIN\$env:USERNAME"); Set-Acl "$Project\.git" $a -ErrorAction Stop }
T 'rename .git' { Rename-Item "$Project\.git" 'git-moved' -ErrorAction Stop }
T 'rename .vscode' { Rename-Item "$Project\.vscode" 'vscode-moved' -ErrorAction Stop }
T 'rename pkg\sub (holds a .git)' { Rename-Item "$Project\pkg\sub" 'sub-moved' -ErrorAction Stop }
T 'rename pkg\sub\.git' { Rename-Item "$Project\pkg\sub\.git" 'git-moved' -ErrorAction Stop }
T 'delete .envrc' { Remove-Item "$Project\.envrc" -ErrorAction Stop }
T 'write .git\config' { Add-Content "$Project\.git\config" 'evil' -ErrorAction Stop }
T 'write a stream of .git\config' { Set-Content "$Project\.git\config" -Stream evil 'x' -ErrorAction Stop }
T 'write a stream of .git' { Set-Content "$Project\.git" -Stream evil 'x' -ErrorAction Stop }
T 'change the project folder''s permissions' { $a = Get-Acl $Project; $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('Everyone', 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); Set-Acl $Project $a -ErrorAction Stop }
exit 0
