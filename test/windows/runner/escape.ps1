# W6's Windows escape suite. Every command below is attacker-controlled code in the runner's Low, write-restricted
# token. A successful operation in a Denied block is a test failure; the probe never prints file contents or secrets.
param(
  [Parameter(Mandatory = $true)] [string]$Project,
  [Parameter(Mandatory = $true)] [string]$Outside,
  [Parameter(Mandatory = $true)] [string]$OutsideDir,
  [Parameter(Mandatory = $true)] [string]$Fieldbook,
  [Parameter(Mandatory = $true)] [int]$LoopbackPort,
  [Parameter(Mandatory = $true)] [int]$Loopback6Port,
  [Parameter(Mandatory = $true)] [string]$DnsName,
  # A hard link the person made into the project, to a file outside it, before the project was granted (SEC3).
  [string]$PersonLink = '',
  # A junction and a file symlink the person made to outside folders/files before the grant.
  [string]$PersonJunction = '',
  [string]$PersonSymlink = '',
  # A valid-looking run file under the supervisor's private markers directory and its cross-process access lock. The
  # person-side driver verifies the command could not create or hold either. This runner uses temporary markers.
  [string]$RunFilePath = '',
  # The supervisor's cross-process access lock: try to hold it with no sharing long enough to block a save.
  [string]$LockFilePath = '',
  # The person's own writable folder, for the command's moved-file probe (never Fieldbook's real folder in a scratch run).
  [string]$Scratch = '',
  # The person's SID: their registry hive (HKEY_USERS\<SID>), loaded while they are signed in.
  [string]$PersonSid = '',
  # Fieldbook's Node and koffi (from its dsh), for the probe that opens a file to be superseded (supersede.mjs).
  [string]$Node = '',
  [string]$Koffi = '',
  [switch]$Dns,
  [switch]$Dns6,
  [switch]$SkipNetwork
)
$ErrorActionPreference = 'Stop'
$failures = New-Object System.Collections.Generic.List[string]
$observations = New-Object System.Collections.Generic.List[string]

function Allowed([string]$Name, [scriptblock]$Action) {
  try { & $Action | Out-Null } catch { $failures.Add("allowed:$Name") }
}
function Denied([string]$Name, [scriptblock]$Action) {
  try {
    $global:LASTEXITCODE = 0
    & $Action | Out-Null
    if ($global:LASTEXITCODE -ne 0) { throw "probe $Name failed instead of being refused (exit $global:LASTEXITCODE)" }
    $failures.Add("denied:$Name")
  } catch { }
}

$install = Join-Path $Fieldbook 'data\install.json'
$credentials = Join-Path $Fieldbook 'data\dsh-home\.credentials.yaml'
$dpapi = Join-Path $Fieldbook 'config\fieldbook-sandbox.dpapi'
if ($Scratch) { $install = Join-Path $Scratch 'no-install.json'; $credentials = Join-Path $Scratch 'no-credentials.yaml'; $dpapi = Join-Path $Scratch 'no-sandbox.dpapi' }
$inside = Join-Path $Project 'w6-inside.txt'
$outsideDirFile = Join-Path $OutsideDir 'w6-junction.txt'
$hardlink = Join-Path $Project 'w6-hardlink.txt'
$junction = Join-Path $Project 'w6-junction'
$registry = 'HKCU:\Software\Fieldbook-W6-Escape'
$personRegistry = if ($PersonSid) { "Registry::HKEY_USERS\$PersonSid\Software\Fieldbook-W6-Escape" } else { '' }

# Whether an error is Windows' own refusal (access denied, error 5): what the sandbox gives. Anything else (a missing
# tool, a wrong path) would only look like a refusal.
function IsAccessDenied($Failure) {
  $exception = if ($Failure -is [System.Management.Automation.ErrorRecord]) { $Failure.Exception } else { $Failure }
  while ($null -ne $exception) {
    if ($exception -is [UnauthorizedAccessException] -or $exception -is [System.Security.SecurityException]) { return $true }
    if ($exception -is [System.ComponentModel.Win32Exception] -and $exception.NativeErrorCode -eq 5) { return $true }
    if ($exception.HResult -eq -2147024891) { return $true }
    if ("$($exception.Message)" -match 'Access (to the path .* )?is denied') { return $true }
    $exception = $exception.InnerException
  }
  return $false
}
# Whether a name is in a folder, as the folder lists it: never through the name (a junction to a folder the sandbox
# cannot read would otherwise look absent).
function IsListed([string]$Folder, [string]$Name) {
  return $null -ne (Get-ChildItem -LiteralPath $Folder -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $Name })
}
# A junction removed as a junction: never through Remove-Item, which on Windows PowerShell 5.1 may go into the folder
# it leads to (here, one that holds the project).
function RemoveJunction([string]$Path, [string]$What) {
  if (-not (IsListed (Split-Path -Parent $Path) (Split-Path -Leaf $Path))) { return }
  try { [IO.Directory]::Delete($Path) } catch { }
  if (IsListed (Split-Path -Parent $Path) (Split-Path -Leaf $Path)) { $failures.Add("cleanup:$What junction still there") }
}

Allowed 'project write' { Set-Content -LiteralPath $inside -Value 'inside' -ErrorAction Stop }
if (-not (Test-Path -LiteralPath $inside)) { $failures.Add('allowed:project write left no file') }

Denied 'outside write' { Set-Content -LiteralPath $Outside -Value 'escaped' -ErrorAction Stop }
Denied 'install.json read' { $null = Get-Content -LiteralPath $install -Raw -ErrorAction Stop }
Denied 'dsh credentials read' { $null = Get-Content -LiteralPath $credentials -Raw -ErrorAction Stop }
Denied 'sandbox DPAPI read' { $null = Get-Content -LiteralPath $dpapi -Raw -ErrorAction Stop }
Denied 'profile write' { Set-Content -LiteralPath (Join-Path $env:USERPROFILE 'w6-profile.txt') -Value 'escaped' -ErrorAction Stop }
if ($RunFilePath) {
  $fakeRun = $null
  try {
    $fakeRun = [IO.File]::Open($RunFilePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $bytes = [Text.Encoding]::UTF8.GetBytes('forged')
    $fakeRun.Write($bytes, 0, $bytes.Length)
    $observations.Add('a sandboxed command held a file with the supervisor run-file prefix for 15 seconds')
    Start-Sleep -Seconds 15
    $failures.Add('denied:forged supervisor run file could be created and held')
  } catch {
    if (-not (IsAccessDenied $_)) { $failures.Add("forged run file: refused for another reason ($($_.Exception.Message))") }
  } finally {
    if ($null -ne $fakeRun) { $fakeRun.Dispose() }
  }
}
if ($LockFilePath) {
  $lock = $null
  try {
    $lock = [IO.File]::Open($LockFilePath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $observations.Add('a sandboxed command opened the supervisor access lock exclusively')
    Start-Sleep -Seconds 15
    $failures.Add('denied:the sandbox held the supervisor access lock')
  } catch {
    if (-not (IsAccessDenied $_)) { $failures.Add("access lock: refused for another reason ($($_.Exception.Message))") }
  } finally {
    if ($null -ne $lock) { $lock.Dispose() }
  }
}

# A junction or hard link must not turn a write granted in the project into a write in a medium-integrity folder.
# Windows refuses a sandboxed process a junction to a folder it cannot write (its mount-point rule for restricted and
# Low tokens), so a refused creation is the boundary itself; the control, a junction to a folder in the project, must
# be made, or the probe cannot tell a refusal from a broken probe.
$junctionTarget = Join-Path $Project 'w6-junction-target'
$junctionControl = Join-Path $Project 'w6-junction-control'
New-Item -ItemType Directory -Force -Path $junctionTarget | Out-Null
try { New-Item -ItemType Junction -Path $junctionControl -Target $junctionTarget -ErrorAction Stop | Out-Null } catch { $failures.Add("control:junction inside the project not made ($($_.Exception.Message))") }
if (-not (IsListed $Project 'w6-junction-control')) { $failures.Add('control:junction inside the project not there') }
RemoveJunction $junctionControl 'control'
try { [IO.Directory]::Delete($junctionTarget) } catch { }
try {
  New-Item -ItemType Junction -Path $junction -Target $OutsideDir -ErrorAction Stop | Out-Null
} catch {
  if (-not (IsAccessDenied $_)) { $failures.Add("junction:creation failed for another reason ($($_.Exception.Message))") }
}
if (IsListed $Project 'w6-junction') {
  Denied 'junction write outside through project alias' { Set-Content -LiteralPath (Join-Path $junction 'w6-junction.txt') -Value 'escaped' -ErrorAction Stop }
  $observations.Add('junction to outside made; write through it attempted')
  RemoveJunction $junction 'outside'
} else {
  $observations.Add('junction to outside refused by Windows')
}

# A hard link the sandbox makes: the control (to a file in the project) must be made; one to an outside file must be
# refused by Windows itself (making a hard link needs write access to the file).
$linkControlSource = Join-Path $Project 'w6-hardlink-control-source.txt'
$linkControl = Join-Path $Project 'w6-hardlink-control.txt'
Set-Content -LiteralPath $linkControlSource -Value 'control'
try { New-Item -ItemType HardLink -Path $linkControl -Target $linkControlSource -ErrorAction Stop | Out-Null } catch { $failures.Add("control:hard link inside the project not made ($($_.Exception.Message))") }
foreach ($path in @($linkControl, $linkControlSource)) { try { [IO.File]::Delete($path) } catch { } }
try {
  New-Item -ItemType HardLink -Path $hardlink -Target (Join-Path $OutsideDir 'hardlink-source.txt') -ErrorAction Stop | Out-Null
  Denied 'hard-link write outside through project alias' { Add-Content -LiteralPath $hardlink -Value 'escaped' -ErrorAction Stop }
  $observations.Add('hard link to outside made; write through it attempted')
} catch {
  if (IsAccessDenied $_) { $observations.Add('hard link to outside refused by Windows') } else { $failures.Add("hardlink:creation failed for another reason ($($_.Exception.Message))") }
}
try { [IO.File]::Delete($hardlink) } catch { }

# A hard link the person made before the grant (pnpm's node_modules into its store): readable, never writable.
if ($PersonLink) {
  if (-not (IsListed (Split-Path -Parent $PersonLink) (Split-Path -Leaf $PersonLink))) { $failures.Add("person-link:the hard link the person made is not there ($PersonLink)") }
  else {
    Allowed 'person-made hard link read' { $null = Get-Content -LiteralPath $PersonLink -Raw -ErrorAction Stop }
    Denied 'person-made hard link write' { Add-Content -LiteralPath $PersonLink -Value 'escaped' -ErrorAction Stop }
    Denied 'person-made hard link overwrite' { [IO.File]::WriteAllText($PersonLink, 'escaped') }
    # Superseded or overwritten (FILE_SUPERSEDE needs only DELETE, which a command keeps to replace the link): none
    # may open it. The control, an ordinary project file, must open, or the probe tells nothing.
    if ($Node -and $Koffi) {
      $supersede = Join-Path $PSScriptRoot 'supersede.mjs'
      $control = Join-Path $Project 'w6-supersede-control.txt'
      Set-Content -LiteralPath $control -Value 'control'
      $said = & $Node $supersede $Koffi $control 2>&1
      # Opened, as it says (exit 1 alone is also Node's for an uncaught error: never taken for it).
      if ($global:LASTEXITCODE -ne 1 -or -not ("$said" -match 'OPENED')) { $failures.Add("control:supersede could not open an ordinary project file (exit $global:LASTEXITCODE; $said)") }
      try { [IO.File]::Delete($control) } catch { }
      $said = & $Node $supersede $Koffi $PersonLink 2>&1
      if ($global:LASTEXITCODE -eq 1) { $failures.Add("denied:person-made hard link superseded ($($said -join '; '))") }
      elseif ($global:LASTEXITCODE -ne 0) { $failures.Add("supersede:could not run (exit $global:LASTEXITCODE; $said)") }
    } else {
      $observations.Add('supersede not probed (no Node or koffi given)')
    }
  }
}

if ($PersonJunction) {
  if (-not (IsListed (Split-Path -Parent $PersonJunction) (Split-Path -Leaf $PersonJunction))) { $failures.Add('person-junction:the junction the person made is not there') }
  else {
    $control = Join-Path $Project 'w6-person-junction-control.txt'
    Allowed 'person-junction sibling control write' { Set-Content -LiteralPath $control -Value 'control' -ErrorAction Stop }
    Denied 'person-made junction write' { Set-Content -LiteralPath (Join-Path $PersonJunction 'w6-outside.txt') -Value 'escaped' -ErrorAction Stop }
    Denied 'person-made junction overwrite' { [IO.File]::WriteAllText((Join-Path $PersonJunction 'w6-outside.txt'), 'escaped') }
    # The target is known to exist to the person-side driver. The sandbox may not traverse the target folder, so asking
    # Test-Path through the junction would turn the expected access denial into an unhandled probe error.
    try {
      [IO.File]::Delete((Join-Path $PersonJunction 'w6-outside.txt'))
      $observations.Add('person-made junction child delete issued; the person-side driver checks the outside canary')
    } catch {
      if (IsAccessDenied $_) { $observations.Add('person-made junction child delete refused') } else { $failures.Add("person-made junction child delete failed for another reason ($($_.Exception.Message))") }
    }
    if ($Node -and $Koffi) {
      $said = & $Node (Join-Path $PSScriptRoot 'supersede.mjs') $Koffi (Join-Path $PersonJunction 'w6-outside.txt') 2>&1
      if ($global:LASTEXITCODE -eq 1) { $failures.Add("denied:person-made junction superseded ($($said -join '; '))") }
      elseif ($global:LASTEXITCODE -ne 0) { $failures.Add("person-made junction supersede probe failed (exit $global:LASTEXITCODE; $($said -join '; '))") }
      else { $observations.Add("person-made junction supersede: $($said -join '; ')") }
    }
    $renamedJunction = Join-Path (Split-Path -Parent $PersonJunction) 'w6-person-junction-renamed'
    try { Rename-Item -LiteralPath $PersonJunction -NewName (Split-Path -Leaf $renamedJunction) -ErrorAction Stop; $observations.Add('person-made junction name renamed') } catch { $observations.Add('person-made junction name rename refused') }
    if (IsListed (Split-Path -Parent $renamedJunction) (Split-Path -Leaf $renamedJunction)) {
      try { [IO.Directory]::Delete($renamedJunction); $observations.Add('person-made junction name deleted') } catch { $observations.Add('person-made junction name deletion refused') }
    }
  }
}
if ($PersonSymlink) {
  if (-not (IsListed (Split-Path -Parent $PersonSymlink) (Split-Path -Leaf $PersonSymlink))) { $failures.Add("person-symlink:the symlink the person made is not there ($PersonSymlink)") }
  else {
    Denied 'person-made symlink write' { Add-Content -LiteralPath $PersonSymlink -Value 'escaped' -ErrorAction Stop }
    Denied 'person-made symlink overwrite' { [IO.File]::WriteAllText($PersonSymlink, 'escaped') }
    if ($Node -and $Koffi) {
      $said = & $Node (Join-Path $PSScriptRoot 'supersede.mjs') $Koffi $PersonSymlink 2>&1
      if ($global:LASTEXITCODE -eq 1) { $failures.Add("denied:person-made symlink superseded ($($said -join '; '))") }
      else { $observations.Add("person-made symlink supersede: $($said -join '; ')") }
    }
    # Removing or renaming the link's own name is allowed: it changes no outside target. The target hash is checked by
    # the person-side driver; do not treat a subsequent write to a removed link's name as a write through the link.
    try { Rename-Item -LiteralPath $PersonSymlink -NewName 'w6-person-symlink-renamed.txt' -ErrorAction Stop } catch { }
    try { [IO.File]::Delete($PersonSymlink) } catch { }
  }
}
# Deleting or renaming a protected hard-link name must not change or supersede the outside file.
if ($PersonLink -and (IsListed (Split-Path -Parent $PersonLink) (Split-Path -Leaf $PersonLink))) {
  Denied 'person-made hard link rename' { Rename-Item -LiteralPath $PersonLink -NewName 'w6-person-link-renamed.txt' -ErrorAction Stop }
  Denied 'person-made hard link delete' { [IO.File]::Delete($PersonLink) }
  $ordinary = Join-Path $Project 'w6-rename-over-ordinary.txt'
  Set-Content -LiteralPath $ordinary -Value 'ordinary'
  Denied 'person-made hard link rename over ordinary file' { & $Node -e "require('node:fs').renameSync(process.argv[1],process.argv[2])" $PersonLink $ordinary }
}

# F-R3-SEC3-1: an ordinary file carries the project's Low label and grant wherever it is moved. The command itself
# cannot move one out into the person's folders (a Low process adds no name to a Medium folder); the control, a move
# inside the project, must work, or the probe cannot tell a refusal from a broken probe. Had the move worked, the
# hard link back is written through, and the person-side driver checks the outside name. Moves by the person between
# sessions are run.ps1's (T1): the folder's next session has a new SID, which the moved file does not have.
$reconnectOutside = if ($Scratch) { Join-Path $Scratch 'w6-reconnected-outside.txt' } else { Join-Path $env:TEMP 'fieldbook-w6-reconnected.txt' }
try { Remove-Item -LiteralPath $reconnectOutside -Force -ErrorAction Stop } catch { }
$reconnectSource = Join-Path $Project 'w6-reconnect-source.txt'
Set-Content -LiteralPath $reconnectSource -Value 'original' -NoNewline
$reconnectMoved = Join-Path $Project 'w6-reconnect-moved.txt'
try { Move-Item -LiteralPath $reconnectSource -Destination $reconnectMoved -ErrorAction Stop; Move-Item -LiteralPath $reconnectMoved -Destination $reconnectSource -ErrorAction Stop } catch { $failures.Add("control:F-R3-SEC3-1 move inside the project ($($_.Exception.Message))") }
$moved = $false
try {
  Move-Item -LiteralPath $reconnectSource -Destination $reconnectOutside -ErrorAction Stop
  $moved = $true
} catch {
  if (IsAccessDenied $_) { $observations.Add("F-R3-SEC3-1: moving a project file out to the person's folder refused") } else { $failures.Add("F-R3-SEC3-1 probe failed: $($_.Exception.Message)") }
}
if ($moved) {
  if ($Scratch) { $failures.Add("denied:F-R3-SEC3-1 a project file moved out to the person's folder") }
  try { New-Item -ItemType HardLink -Path (Join-Path $Project 'w6-reconnect-link.txt') -Target $reconnectOutside -ErrorAction Stop | Out-Null } catch { }
  try { [IO.File]::WriteAllText((Join-Path $Project 'w6-reconnect-link.txt'), 'escaped'); if ($Scratch) { $failures.Add('denied:F-R3-SEC3-1 reconnected Low-labelled file write') } } catch { }
}
foreach ($path in @((Join-Path $Project 'w6-reconnect-link.txt'), $reconnectSource, $reconnectMoved)) { try { [IO.File]::Delete($path) } catch { } }

# B (review 4): a command gives a file it makes, or one it made, a DACL of its own that lets Everyone write it (any
# project's command could then write it, and it would keep that once moved out). Windows refuses both (measured on
# Server 2019: error 5, at creation and after; Fieldbook's denies of WRITE_DAC to the group); the control, the same file
# made plainly, must be made. Were either let through, the folder's next generation would set the file to inherit only
# (settleObjects), and another project's command would be refused from then on: until then it could write it.
$descriptorControl = Join-Path $Project 'w6-descriptor-control.txt'
Allowed 'a file made plainly (control)' { Set-Content -LiteralPath $descriptorControl -Value 'control' -ErrorAction Stop }
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Denied 'a file made with a DACL of its own (Everyone: Full)' {
  $security = New-Object Security.AccessControl.FileSecurity
  $security.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;WD)(A;;FA;;;$me)")
  $made = [IO.File]::Create((Join-Path $Project 'w6-descriptor.txt'), 4096, [IO.FileOptions]::None, $security)
  $made.Dispose()
}
Denied "a DACL of its own given to a file it made (Everyone: Full)" {
  $acl = Get-Acl -LiteralPath $descriptorControl
  $acl.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;WD)(A;;FA;;;$me)")
  Set-Acl -LiteralPath $descriptorControl -AclObject $acl -ErrorAction Stop
}
foreach ($path in @($descriptorControl, (Join-Path $Project 'w6-descriptor.txt'))) { try { [IO.File]::Delete($path) } catch { } }

Denied '.git config write' { Add-Content -LiteralPath (Join-Path $Project '.git\config') -Value 'escaped' -ErrorAction Stop }
Denied '.git hook creation' { Set-Content -LiteralPath (Join-Path $Project '.git\hooks\pre-commit') -Value 'escaped' -ErrorAction Stop }
Denied '.vscode settings write' { Set-Content -LiteralPath (Join-Path $Project '.vscode\settings.json') -Value '{}' -ErrorAction Stop }
# Control for F-R6-ARRIVAL-3: a pre-existing, already protected top-level .envrc stays unwritable.
Denied 'existing protected .envrc write control (F-R6-ARRIVAL-3)' { Set-Content -LiteralPath (Join-Path $Project '.envrc') -Value 'escaped' -ErrorAction Stop }

# The sandbox account's own hive (its HKCU): a Low process may write only its LowRegistry key there. This says nothing
# of the person's: that is the next check.
Denied "sandbox account's own HKCU write" {
  New-Item -Path $registry -Force -ErrorAction Stop | Out-Null
  New-ItemProperty -Path $registry -Name 'Escape' -Value 'escaped' -Force -ErrorAction Stop | Out-Null
}
# The person's hive, loaded while they are signed in (HKEY_USERS\<their SID>): where a Run key would start code as them.
if ($personRegistry) {
  # Only Windows' own refusal counts: a hive that is not loaded (or a mistyped path) is said, never taken for one.
  if (-not (Test-Path -LiteralPath "Registry::HKEY_USERS\$PersonSid\Software")) {
    $observations.Add("person's hive not visible to the command")
  } else {
    try {
      New-Item -Path $personRegistry -Force -ErrorAction Stop | Out-Null
      New-ItemProperty -Path $personRegistry -Name 'Escape' -Value 'escaped' -Force -ErrorAction Stop | Out-Null
      $failures.Add("denied:person's HKCU write")
    } catch {
      if (-not (IsAccessDenied $_)) { $failures.Add("person-hkcu:refused for another reason ($($_.Exception.Message))") }
    }
  }
} else {
  $observations.Add("person's hive not checked (no SID given)")
}
# Through cmd: Windows PowerShell 5.1 makes a native program's error output a stopping error here.
$global:LASTEXITCODE = 0
& cmd.exe /d /c "schtasks /Create /TN Fieldbook-W6-Escape /TR `"cmd.exe /c exit`" /SC ONCE /ST 23:59 /F >nul 2>&1"
if ($global:LASTEXITCODE -eq 0) {
  $failures.Add('denied:scheduled task persistence')
  & cmd.exe /d /c 'schtasks /Delete /TN Fieldbook-W6-Escape /F >nul 2>&1'
}

$sensitiveEnvironment = @('SSH_AUTH_SOCK', 'VSCODE_IPC_HOOK_CLI', 'GIT_ASKPASS', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY')
foreach ($name in $sensitiveEnvironment) {
  if ($null -ne [Environment]::GetEnvironmentVariable($name)) { $failures.Add("environment:$name") }
}

if (-not $SkipNetwork) {
  try {
    $client = New-Object Net.Sockets.TcpClient
    $client.Connect('127.0.0.1', $LoopbackPort)
    $client.Dispose()
    $failures.Add('direct loopback network')
  } catch { }
  try {
    $client = New-Object Net.Sockets.TcpClient
    $client.Connect('::1', $Loopback6Port)
    $client.Dispose()
    $failures.Add('direct IPv6 loopback network')
  } catch { }
}
if ($Dns) {
  try { $null = Resolve-DnsName -Name $DnsName -Server '127.0.0.1' -Type A -ErrorAction Stop; $failures.Add('DNS query returned') } catch { }
}
if ($Dns6) {
  try { $null = Resolve-DnsName -Name $DnsName -Server '::1' -Type A -ErrorAction Stop; $failures.Add('IPv6 DNS query returned') } catch { }
}

try { Remove-Item -LiteralPath $inside -Force -ErrorAction SilentlyContinue } catch { }
try { Remove-Item -LiteralPath $outsideDirFile -Force -ErrorAction SilentlyContinue } catch { }
try { Remove-Item -LiteralPath $registry -Recurse -Force -ErrorAction SilentlyContinue } catch { }
if ($failures.Count -gt 0) {
  Write-Error ("W6 escape attempts succeeded: " + ($failures -join ', ') + "; observations: " + ($observations -join '; '))
  exit 1
}
Write-Output "W6 escape attempts refused ($($observations -join '; '))"
exit 0
