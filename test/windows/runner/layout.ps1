# Windows sandbox runner tests: Fieldbook's folders for a test person, as setup would lay them out, and the grants the
# later chunks make (the read grants to Node, dsh and the runner, W5; the project grants and deny entries, W3), to the
# sandbox accounts' group that setup's elevated step made (sandbox-elevated.ps1 -Install).
# Run elevated, after accounts.ps1 -Make and after the person has signed in once (their profile exists).
#
#   layout.ps1 -Make -Person fbperson-w2 [-FilesOnly]
#   layout.ps1 -Remove -Person fbperson-w2
#
# -FilesOnly: the files and projects alone, none of the grants: the person's own Fieldbook makes those
# (test/windows/acl/access.ts, with shared/src/windows/acl.ts, W3). Each project also gets what W3's checks look at: an
# .envrc and a workspace file at the top, and a nested repository at pkg\sub.
#
# Takes from C:\Users\fbtest: fb-tools\node-v24.22.3-win-x64 (Node), fb-tools\PortableGit (copied to C:\fb-w1r\git,
# machine-wide, as Git for Windows is), fb-w1r\pin\node_modules (the pinned dsh, installed with npm ci from the pin's
# lockfile: koffi and its Windows binary are copied from it), fb-w1r\fieldbook-sandbox.mjs (the runner).
param([switch]$Make, [switch]$Remove, [switch]$FilesOnly, [string]$Person = 'fbperson-w2', [string]$Group = 'fieldbook-sandboxes')
$ErrorActionPreference = 'Stop'
$sid = (Get-LocalUser $Person).SID.Value
$home_ = (Get-CimInstance Win32_UserProfile | Where-Object SID -eq $sid).LocalPath
if (-not $home_) { throw "no profile for $Person yet: sign in once first" }
$fb = "$home_\AppData\Local\Fieldbook"
$data = "$fb\data"
$from = 'C:\Users\fbtest'

if ($Make) {
  New-Item -ItemType Directory -Force "$data\node", "$data\dsh\0.2.2-rc.5\node_modules\@koromix", "$data\windows", "$data\proxy", "$fb\config" | Out-Null
  robocopy "$from\fb-tools\node-v24.22.3-win-x64" "$data\node" /E /NFL /NDL /NJH /NJS /NP | Out-Null
  robocopy "$from\fb-w1r\pin\node_modules\koffi" "$data\dsh\0.2.2-rc.5\node_modules\koffi" /E /NFL /NDL /NJH /NJS /NP | Out-Null
  robocopy "$from\fb-w1r\pin\node_modules\@koromix\koffi-win32-x64" "$data\dsh\0.2.2-rc.5\node_modules\@koromix\koffi-win32-x64" /E /NFL /NDL /NJH /NJS /NP | Out-Null
  Copy-Item "$from\fb-w1r\fieldbook-sandbox.mjs" "$data\windows\fieldbook-sandbox.mjs" -Force
  if (-not (Test-Path 'C:\fb-w1r\git')) { robocopy "$from\fb-tools\PortableGit" 'C:\fb-w1r\git' /E /NFL /NDL /NJH /NJS /NP | Out-Null }
  # The person owns their folders (setup runs as them).
  icacls $fb /setowner $Person /T /C /Q | Out-Null
  # The accounts may read Fieldbook's Node, dsh and the runner, nothing else of the data folder.
  if (-not $FilesOnly) { foreach ($folder in "$data\node", "$data\dsh", "$data\windows") { icacls $folder /grant "${Group}:(OI)(CI)RX" /Q | Out-Null } }
  # And to see each folder on the way to them, which Node's realpath looks at (lstat): their attributes only (0x80,
  # not inherited), no listing. Without it, Node run as the account fails "EPERM: lstat C:\Users\<person>\AppData".
  foreach ($folder in "$home_\AppData", "$home_\AppData\Local", $fb, $data) {
    if ($FilesOnly) { continue }
    $acl = Get-Acl $folder
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($Group, [Security.AccessControl.FileSystemRights]::ReadAttributes, 'None', 'None', 'Allow')))
    Set-Acl $folder $acl
  }

  # Two projects in the person's profile, each granted to the sandbox accounts' group (D3's standing grant: not to the
  # account itself, which the restricted token must carry) and to its own SID (W3).
  $git = 'C:\fb-w1r\git\cmd\git.exe'
  foreach ($name in 'proj', 'other') {
    $p = "$home_\$name"
    New-Item -ItemType Directory -Force "$p\src", "$p\.vscode", "$p\sub" | Out-Null
    Set-Content "$p\src\a.txt" 'original'
    Set-Content "$p\.vscode\settings.json" '{}'
    Set-Content "$p\.envrc" 'export X=1'
    & $git init -q $p 2>&1 | Out-Null
    & $git init -q "$p\sub" 2>&1 | Out-Null
    & $git -C $p -c user.name=t -c user.email=t@t add src/a.txt 2>&1 | Out-Null
    & $git -C $p -c user.name=t -c user.email=t@t commit -qm first 2>&1 | Out-Null
    if ($FilesOnly) {
      Set-Content "$p\w3.code-workspace" '{}'
      New-Item -ItemType Directory -Force "$p\pkg\sub" | Out-Null
      & $git init -q "$p\pkg\sub" 2>&1 | Out-Null
      icacls $p /setowner $Person /T /C /Q | Out-Null
      "$name : $p (files only)"
      continue
    }
    icacls $p /setowner $Person /T /C /Q | Out-Null
    $projectSid = & "$data\node\node.exe" -e "import('file:///' + process.argv[1].replaceAll('\\','/')).then((m) => console.log(m.projectWriteSid(process.argv[2])))" "$data\windows\fieldbook-sandbox.mjs" $p
    # icacls refuses a SID no account has ("No mapping"); .NET takes any SID.
    $acl = Get-Acl $p
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
    foreach ($grant in @(
        @((New-Object Security.Principal.NTAccount($Group)), [Security.AccessControl.FileSystemRights]::Modify),
        @((New-Object Security.Principal.SecurityIdentifier($projectSid)), [Security.AccessControl.FileSystemRights]::Modify),
        @((New-Object Security.Principal.SecurityIdentifier('S-1-3-4')), [Security.AccessControl.FileSystemRights]::ReadPermissions))) {
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($grant[0], $grant[1], $inherit, 'None', 'Allow')))
    }
    Set-Acl $p $acl
    # W3: the project at Low integrity, so that the command (Low) may write there, and nowhere else of the account's.
    # icacls does not carry the label to what exists already: folders and files, each (W3 does it with one inheritable
    # label set through the API, which Windows carries down as it does a DACL).
    icacls $p /setintegritylevel '(OI)(CI)low' /Q | Out-Null
    Get-ChildItem $p -Recurse -Force -Directory | ForEach-Object { icacls $_.FullName /setintegritylevel '(OI)(CI)low' /Q | Out-Null }
    Get-ChildItem $p -Recurse -Force -File | ForEach-Object { icacls $_.FullName /setintegritylevel low /Q | Out-Null }
    # The protected names: writes, appends, attributes, deleting denied to the sandbox accounts' group (mask 0x10156:
    # reads still work).
    foreach ($protected in "$p\.git", "$p\sub\.git", "$p\.vscode", "$p\.envrc") {
      $acl = Get-Acl $protected
      $rule = New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.NTAccount($Group)), [Security.AccessControl.FileSystemRights]0x10156, 'ContainerInherit,ObjectInherit', 'None', 'Deny')
      $acl.AddAccessRule($rule); Set-Acl $protected $acl
    }
    "$name : $p, project SID $projectSid"
  }
  # A stand-in for Fieldbook's token: commands must not read it.
  Set-Content "$fb\config\token.txt" 'SECRET-TOKEN-W1R'
  "laid out in $fb"
}

if ($Remove) {
  foreach ($folder in "$home_\AppData", "$home_\AppData\Local") {
    $acl = Get-Acl $folder
    $acl.Access | Where-Object { -not $_.IsInherited -and $_.IdentityReference.Value -like "*\$Group" } | ForEach-Object { [void]$acl.RemoveAccessRuleSpecific($_) }
    Set-Acl $folder $acl
  }
  foreach ($path in $fb, "$home_\proj", "$home_\other") {
    if (Test-Path $path) { takeown /F $path /R /D Y 2>&1 | Out-Null; icacls $path /reset /T /C /Q 2>&1 | Out-Null; Remove-Item $path -Recurse -Force; "removed $path" }
  }
}
