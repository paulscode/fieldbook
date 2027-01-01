# Fieldbook's setup end to end on this Windows computer (CI's windows job; test/README.md, "CI"), as test/macos/run.sh
# does it on a Mac: on the machine itself, as the account that runs it (on GitHub's runners an administrator, so the
# one administrator prompt setup asks for is not shown: the real prompt is a manual check, test/windows/README.md).
#   1. what is there before: no sandbox accounts, group, record or Fieldbook folder, nothing of Fieldbook's on PATH;
#   2. setup.ps1 from the setup folder given (scripts/setup-folder.mjs), run by the VS Code extension's first-run code
#      (first-run.mjs) with Windows PowerShell 5.1, --events, the token on its stdin: Node downloaded from nodejs.org and
#      checked, DeepSeek Harness from npm, the sandbox's accounts, group and network filters made by its elevated step;
#      its output must say the server answered; then the agent started as a window starts it;
#   3. fieldbook doctor, which must end with exit code 0;
#   3b. this logon session's own window station taken first, as Chromium's sandbox takes it wherever VS Code or Edge
#      runs (runner/hold-station.mjs, its DACL checked to have no entry the sandbox account has), and held through 4
#      and 4b: the runner must make one of its own for its second stage, and no command may fail for it (WINDOWS-W1d:
#      on a desktop with VS Code open, every command hung);
#   4. fieldbook run in a project folder, with a PowerShell command scripted for the fake engine ([[call pwsh ...]]):
#      run by the installed agent through Fieldbook's runner as the sandbox account, it must write in the project, and
#      must not write outside it, read Fieldbook's install.json or the token, or connect anywhere directly; it must have
#      the proxy in its environment, and reach it;
#   4b. fieldbook run with a command that plants `sub\.git` (a repository with a config) and makes `odd` look like a
#      git directory (HEAD, objects, refs): the supervisor's watch must move `sub\.git` aside, and `odd\HEAD`, and say
#      so in its log (what the panel is told);
#   4c. the supervisor ended hard (TerminateProcess): its dsh must not be left running; a dsh left so (or, where Windows
#      ended it with its supervisor's job, a stand-in with that dsh's command line, recorded in agent.json as it) must
#      be stopped by the next supervisor, which tells processes apart by their start times and this boot;
#   5. setup again, as a person runs it (setup.ps1 --server URL --token-file TOKEN --yes), which must report that
#      nothing changed;
#   6. fieldbook uninstall --purge --keep-token --yes, then: no sandbox accounts, group, record, network filters,
#      Fieldbook folder or PATH entry left, the project's permissions as before, and no process of Fieldbook's running;
#   7. setup.ps1 --install-only --yes (the panel's Install, never connected): install.json records the sandbox it set up,
#      doctor says Fieldbook is not connected, and fieldbook uninstall --yes takes everything away, as in 6.
# Each step's output and time go to the log folder; the last line says how it went.
#
# The parts (-Part), each from step 1 and a setup of its own, so that CI runs them on runners of their own at the same
# time (each installs DeepSeek Harness from nothing, mostly npm writing on C:, 15 minutes there):
#   live          1b, 2, 3, 3b, 4, W6, T1 to T4 (moved-out files, nested projects; T4: moved out while idle and during a
#                 turn, deletes that renew nothing), 4b, 5 (setup again), 6 (uninstall);
#   renewal       2, 3, 4e (a command outliving its session, a move out while idle, an endless command, the setting
#                 stopOlderCommandsOnNewSession on and off, a tool call past its time limit), 4c, 6 (uninstall);
#   install-only  7 alone;
#   setup         live's and renewal's steps after one setup (1 to 6);
#   all           (the default, and a release's run) every step after one setup, 7 last, after the uninstall.
# Every uninstall checks what its part made is put back as it was.
#
# What the live checks wait for in real time is shortened unless -RealTimers: the supervisor's least time between two
# renewals of an idle folder for moves out (two minutes; 20 s here) and its look at held generations (30 s; 3 s here), through FIELDBOOK_WINDOWS_SHORTER_TIMERS,
# which can only make them shorter (shared/src/windows/project-access.ts), set for the supervisors started at those
# checks: rotateEveryMs for the supervisor of T4 (live) and the one of the idle check (renewal), then heldCheckMs=3000
# from idle-agent-start on, for every supervisor started after it in that run (renewal, setup, all); the same code
# runs, sooner. -RealTimers waits the product's own timers (two minutes, 30 s), as a person's computer would; CI passes
# it in a release's run (all).
#
# It may be run again in the same folder: what an earlier run made there is removed first, links as links.
#
#   pwsh -File test/windows/run.ps1 -Setup FOLDER -Server URL -Token FILE -Dir DIR [-Part all|setup|live|renewal] [-RealTimers]
#   pwsh -File test/windows/run.ps1 -Setup FOLDER -Dir DIR -Part install-only
param(
  [Parameter(Mandatory = $true)] [string]$Setup,
  [string]$Server,
  [string]$Token,
  [Parameter(Mandatory = $true)] [string]$Dir,
  [ValidateSet('all', 'setup', 'live', 'renewal', 'install-only')] [string]$Part = 'all',
  [switch]$RealTimers
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

# PowerShell 7 (pwsh) only: Windows PowerShell 5.1's Remove-Item -Recurse can follow a junction, and the removals here
# are written for 7's link handling (RemoveLeftover never follows one either way).
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'run.ps1: run it with PowerShell 7 (pwsh -File test/windows/run.ps1 ...), not Windows PowerShell.' }
if (-not $IsWindows) { throw 'run.ps1: this is the Windows test; test/macos/run.sh and test/vm/run.sh are the others.' }
if (-not (Test-Path -LiteralPath (Join-Path $Setup 'setup.ps1'))) { throw "run.ps1: there is no setup.ps1 in $Setup." }
if ($Part -ne 'install-only') {
  if (-not $Server) { throw 'run.ps1: give the server (-Server URL).' }
  if (-not $Token -or -not (Test-Path -LiteralPath $Token)) { throw "run.ps1: there is no token file $Token." }
  # The W6 escape suite's probes (runner\) are run by the sandbox account, which cannot read the person's profile.
  # Both by their real paths (a profile reached through a junction, an 8.3 name), as Node's realpath gives them.
  $real = { param([string]$Path) try { $found = & node -e 'process.stdout.write(require(''node:fs'').realpathSync.native(process.argv[1]))' $Path; if ($LASTEXITCODE -eq 0 -and $found) { $found } else { $Path } } catch { $Path } }
  $profileKey = "$((& $real $env:USERPROFILE).TrimEnd('\'))\".ToLowerInvariant()
  if ("$(& $real $PSScriptRoot)\".ToLowerInvariant().StartsWith($profileKey)) { throw "run.ps1: this copy of the repository is in your profile ($PSScriptRoot), which the sandbox account cannot read, so the escape suite could not run its probes: put it outside (as C:\fb\r)." }
}

New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Dir = (Resolve-Path -LiteralPath $Dir).ProviderPath
$Setup = (Resolve-Path -LiteralPath $Setup).ProviderPath
$logs = Join-Path $Dir 'logs'
$project = Join-Path $Dir 'project'
$outside = Join-Path $Dir 'outside.txt'

# What of Fieldbook's is on this computer, from an administrator's side: accounts, group, record, network filters.
function SandboxState {
  $state = [ordered]@{}
  foreach ($name in 'fieldbook-sandbox', 'fieldbook-sandboxnet') { $state[$name] = [bool](Get-LocalUser -Name $name -ErrorAction SilentlyContinue) }
  $state['group'] = [bool](Get-LocalGroup -Name 'fieldbook-sandboxes' -ErrorAction SilentlyContinue)
  $state['record'] = Test-Path 'HKLM:\SOFTWARE\Fieldbook\Sandbox'
  $xml = Join-Path ([IO.Path]::GetTempPath()) "fieldbook-wfp-$([Guid]::NewGuid().ToString('N')).xml"
  & netsh wfp show filters file=$xml | Out-Null
  # Fieldbook's provider (sandbox-elevated.ps1) names each of its filters.
  $state['filters'] = ([regex]::Matches((Get-Content -LiteralPath $xml -Raw), '(?i)<providerKey>\{c9108399-3a3e-4db7-967e-e3420f330527\}</providerKey>')).Count
  Remove-Item -LiteralPath $xml -Force -ErrorAction SilentlyContinue
  return $state
}
# 1. Before, first: with the sandbox on this computer nothing here can be told apart from what a sandboxed command made,
# so nothing is removed or made (no sandbox account can then race the removals below).
$before = SandboxState
if ($before['fieldbook-sandbox'] -or $before['fieldbook-sandboxnet'] -or $before['group'] -or $before['record'] -or $before['filters'] -gt 0) {
  throw "run.ps1: the sandbox is on this computer before setup ($(($before.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')): uninstall it first. Nothing was removed or made."
}

# What an earlier run left, removed before anything is made again (a junction made where one is fails, and a file
# left from before would pass a check for this run's). A link (junction, symbolic link) is removed itself, never
# followed: what it leads to (outside the folder, by design) is left alone; a folder's entries go first, the same way.
function RemoveLeftover([string]$Path) {
  try { $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
  catch [System.Management.Automation.ItemNotFoundException] { return }
  catch { throw "run.ps1: what an earlier run left at $Path cannot be looked at, so it is not removed: $($_.Exception.Message)" }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName, $false) } else { [IO.File]::Delete($item.FullName) }
    return
  }
  if ($item.Attributes -band [IO.FileAttributes]::ReadOnly) {
    # A file's attributes are the file's, not its name's: never cleared on one with another name (a hard link), which
    # may be outside -Dir.
    if (-not $item.PSIsContainer -and $item.LinkType -eq 'HardLink') { throw "run.ps1: $Path, left by an earlier run, is read-only and has another name (a hard link), so it is not changed: remove it yourself." }
    $item.Attributes = $item.Attributes -band -bnot [IO.FileAttributes]::ReadOnly
  }
  if ($item.PSIsContainer) {
    foreach ($child in @([IO.Directory]::EnumerateFileSystemEntries($item.FullName))) { RemoveLeftover $child }
    [IO.Directory]::Delete($item.FullName, $false)
  } else { [IO.File]::Delete($item.FullName) }
}
# Every name this script makes in -Dir (and T2's folders at the top of the system drive, fbw6-co-*), and nothing else.
foreach ($name in 'logs', 'project', 'outside.txt', 'w6-outside.txt', 'w6-person-store.js', 'w6-person-junction-target', 'w6-person-symlink.txt', 'hold-station.stop', 't1-project', 't1-outside', 't1-other-project', 't4-project', 't4-outside', 'r6-arrival-other', 'r6-arrival-permissive-source', 'r6-arrival-envrc-project', 'r6-wr-probe.txt', 'r7-protected-link-project', 'r7-inplace-project', 'r7-kept-project', 'r7-name-probes', 'ps1-policy-project', 't5-project', 't5-outside', 'nested-parent', 'everyone', 'bg-project', 'bg-forever-outside.txt', 'bg-forever-independent-outside.txt', 'bg-forever-dir-outside', 'bg-idle-moved.txt') {
  RemoveLeftover (Join-Path $Dir $name)
}
New-Item -ItemType Directory -Force -Path $logs, $project | Out-Null

$script:failed = New-Object System.Collections.Generic.List[string]
function Note([string]$Text) {
  $line = "[windows $((Get-Date).ToUniversalTime().ToString('HH:mm:ss'))] $Text"
  Write-Host $line
  Add-Content -LiteralPath (Join-Path $logs 'summary.txt') -Value $line
}
# A failure also keeps the agent's log as it is then (logs\agent-log-N.txt, N the failure's number), before uninstall
# takes it away. Read sharing its write (the supervisor may be writing it); each failure keeps its own copy.
function Fail([string]$Text) {
  $script:failed.Add($Text)
  Note "FAILED: $Text"
  if ($script:root) {
    $text = Get-Content -LiteralPath (Join-Path $script:root 'state\agent.log') -Raw -ErrorAction SilentlyContinue
    if ($null -ne $text) { Set-Content -LiteralPath (Join-Path $logs "agent-log-$($script:failed.Count).txt") -Value $text -NoNewline -ErrorAction SilentlyContinue }
  }
}
Note "part $Part$(if ($RealTimers) { ', with the real timers' } else { '' }), in $Dir"
# T2's folders from an earlier run, at the top of the system drive: only those owned by this account or by the
# Administrators (made by this script), each first given an owner-only DACL that nothing below inherits past (so no
# other account can put a junction in it while it is walked); the others are left, and said.
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
foreach ($leftover in @(Get-ChildItem -LiteralPath "$env:SystemDrive\" -Directory -Force -Filter 'fbw6-co-*' -ErrorAction SilentlyContinue)) {
  if ($leftover.Attributes -band [IO.FileAttributes]::ReparsePoint) { Note "left alone: $($leftover.FullName), a link"; continue }
  $owner = try { (Get-Acl -LiteralPath $leftover.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { '' }
  if ($owner -ne $me.User.Value -and $owner -ne 'S-1-5-32-544') { Note "left alone: $($leftover.FullName), owned by $owner, not by this account or the Administrators"; continue }
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me.User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  Set-Acl -LiteralPath $leftover.FullName -AclObject $acl
  RemoveLeftover $leftover.FullName
}
# Seed protected paths before Fieldbook's first project scan. The W6 probe then tests writes to paths with their deny
# entries already applied, rather than treating creation of a new protected name as a blocked write.
New-Item -ItemType Directory -Force -Path (Join-Path $project '.git\hooks'), (Join-Path $project '.vscode') | Out-Null
Set-Content -LiteralPath (Join-Path $project '.git\config') -Value '[core]'
Set-Content -LiteralPath (Join-Path $project '.vscode\settings.json') -Value '{}'
Set-Content -LiteralPath (Join-Path $project '.envrc') -Value 'export FBW6=fixture'
# A hard link the person made into the project before Fieldbook first grants it, to a file outside (as pnpm links
# node_modules into its store, SEC3): the grant's inherited entries must not let a command change the outside file.
$personStore = Join-Path $Dir 'w6-person-store.js'
$personLink = Join-Path $project 'node_modules\w6-person-link.js'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $personLink) | Out-Null
Remove-Item -LiteralPath $personLink, $personStore -Force -ErrorAction SilentlyContinue
Set-Content -LiteralPath $personStore -Value 'module.exports = "store"' -NoNewline
New-Item -ItemType HardLink -Path $personLink -Target $personStore | Out-Null
$personJunctionTarget = Join-Path $Dir 'w6-person-junction-target'
$personJunction = Join-Path $project 'w6-person-junction'
$personSymlinkTarget = Join-Path $Dir 'w6-person-symlink.txt'
$personSymlink = Join-Path $project 'w6-person-symlink.txt'
New-Item -ItemType Directory -Force -Path $personJunctionTarget | Out-Null
Set-Content -LiteralPath (Join-Path $personJunctionTarget 'w6-outside.txt') -Value 'junction original' -NoNewline
New-Item -ItemType Junction -Path $personJunction -Target $personJunctionTarget | Out-Null
Set-Content -LiteralPath $personSymlinkTarget -Value 'symlink store' -NoNewline
$personSymlinkMade = $false
try { New-Item -ItemType SymbolicLink -Path $personSymlink -Target $personSymlinkTarget -ErrorAction Stop | Out-Null; $personSymlinkMade = $true } catch { Note "W6 person-made file symlink could not be made: $($_.Exception.Message)" }
$root = Join-Path $env:LOCALAPPDATA 'Fieldbook'
$fieldbook = Join-Path $root 'bin\fieldbook.cmd'
$install = Join-Path $root 'data\install.json'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$node = (Get-Command node).Source

# A step: a program and its arguments, its output (both streams) in the log folder, its time. Returns its exit code.
# -Timed: through timed.mjs, which also writes each line of its output with the seconds since it began
# (logs\LABEL.times.txt), for the steps whose parts' times are worth knowing (setup, uninstall).
function Step([string]$Label, [string]$File, [string[]]$Arguments, [string]$WorkingDirectory = $Dir, [switch]$Timed) {
  $started = Get-Date
  $out = Join-Path $logs "$Label.txt"
  $err = Join-Path $logs "$Label.stderr.txt"
  if ($Timed) {
    $Arguments = @((Join-Path $PSScriptRoot 'timed.mjs'), (Join-Path $logs "$Label.times.txt"), $File) + $Arguments
    $File = $node
  }
  $quoted = @($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' } else { $_ } })
  # Not Start-Process -Wait, which waits for every process the program started too: the agent it starts stays.
  $process = Start-Process -FilePath $File -ArgumentList $quoted -WorkingDirectory $WorkingDirectory -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  $null = $process.Handle
  $process.WaitForExit()
  $code = $process.ExitCode
  Add-Content -LiteralPath $out -Value (Get-Content -LiteralPath $err -Raw -ErrorAction SilentlyContinue)
  $seconds = [int]((Get-Date) - $started).TotalSeconds
  Note "${Label}: exit code $code, $seconds s"
  $script:times += "$Label $seconds s, "
  return $code
}
$script:times = ''
function Log([string]$Label) { return Get-Content -LiteralPath (Join-Path $logs "$Label.txt") -Raw -ErrorAction SilentlyContinue }

function UserPath { return [string](Get-Item 'HKCU:\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames') }
# The project's owner and DACL, without the DACL's auto-inherited flag (AI), which taking the entries back leaves set:
# it says how the entries came, not who may do what.
function ProjectSecurity { return ((Get-Acl -LiteralPath $project).Sddl -replace 'D:(P?)AI', 'D:$1') }
function StoreSecurity { return ((Get-Acl -LiteralPath $personStore).Sddl -replace 'D:(P?)AI', 'D:$1') }

# 1. Before (looked at first, above).
Note "before: $(($before.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')"
if ($before['fieldbook-sandbox'] -or $before['group'] -or $before['record'] -or $before['filters'] -gt 0) { Fail 'the sandbox is on this computer before setup' }
if (Test-Path -LiteralPath $root) { Fail "$root is there before setup" }
$pathBefore = UserPath
$projectBefore = ProjectSecurity
$storeBefore = StoreSecurity

# Which steps run (see the top).
$connected = $Part -ne 'install-only'
$live = $Part -in 'all', 'setup', 'live'
$renewal = $Part -in 'all', 'setup', 'renewal'
# The supervisor's timers the live checks wait for, shortened unless -RealTimers (FIELDBOOK_WINDOWS_SHORTER_TIMERS:
# never longer than the product's own). The backoff is set for T4's supervisor and step 4e's idle check, the held
# check's from then on.
$shorterVariable = 'FIELDBOOK_WINDOWS_SHORTER_TIMERS'
$rotateSeconds = if ($RealTimers) { 120 } else { 20 }
$heldSeconds = if ($RealTimers) { 30 } else { 3 }
Remove-Item -LiteralPath "Env:$shorterVariable" -ErrorAction SilentlyContinue

# Steps 1b to 3, and what the steps after them use: setup (every part but install-only).
if ($connected) {
  # 1b. As the extension runs it: --events, both outputs read (Windows PowerShell 5.1 turns the core's error output into
  # error records there), a dry run of the install alone. It must come to its end, and say so in its last event.
  if ($live) {
    $code = Step 'events-dry-run' $powershell @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Setup 'setup.ps1'), '--install-only', '--dry-run', '--events')
    $events = @(Get-Content -LiteralPath (Join-Path $logs 'events-dry-run.txt') | Where-Object { $_ -like '{*' })
    if ($code -ne 0) { Fail "setup.ps1 --events --dry-run ended with exit code $code" }
    if ($events.Count -eq 0 -or $events[-1] -ne '{"type":"done","code":0}') { Fail "setup.ps1 --events --dry-run did not end with its done event (last: $(if ($events.Count -gt 0) { $events[-1] } else { 'none' }))" }
    if (Test-Path -LiteralPath $root) { Fail "the dry run wrote $root" }
  }

  # 2. Setup, as the VS Code extension's first run does it (test/windows/first-run.mjs: the panel's own runner code runs
  # setup.ps1 --events with Windows PowerShell 5.1, Install then Connect with a pasted token on setup's stdin, then
  # starts the agent as a window does). Setup's words go to the log as a terminal shows them.
  $code = Step 'setup' $node @((Join-Path $PSScriptRoot 'first-run.mjs'), '--setup', $Setup, '--server', $Server, '--token', $Token)
  if ($code -ne 0) { Fail "the extension's first run ended with exit code $code (logs\setup.txt says which check)" }
  # setup.log, with the time each part of DeepSeek Harness's install took (and, through first-run.mjs, setup.txt has
  # each line setup said with its time); uninstall takes it away.
  Copy-Item -LiteralPath (Join-Path $root 'state\setup.log') -Destination (Join-Path $logs 'setup-log.txt') -Force -ErrorAction SilentlyContinue
  $npmTimes = @(Get-Content -LiteralPath (Join-Path $logs 'setup-log.txt') -ErrorAction SilentlyContinue | Where-Object { $_ -match '\| (npm ci|the install planned|tarballs downloaded|tarballs checked|files unpacked|bin links made|the installed packages|the list of its|their stats kept|moved into place|the sandbox.s read entry|its folder prepared|the sandbox.s permissions given).*: [\d.]+ s$' } | ForEach-Object { $_.Trim(' ', '|') })
  Note "DeepSeek Harness's install: $($npmTimes -join '; ')"
  # Fieldbook's own installer, not npm ci: nothing on the runner asks for npm (setup-log.txt says why it did).
  if (@($npmTimes | Where-Object { $_ -match '^files unpacked' }).Count -eq 0) { Fail "setup did not install DeepSeek Harness with Fieldbook's own installer (logs\setup-log.txt says why)" }
  $remade = @(Get-Content -LiteralPath (Join-Path $logs 'setup-log.txt') -ErrorAction SilentlyContinue | Where-Object { $_ -match 'folder made again: ' } | ForEach-Object { $_.Trim(' ', '|') })
  if ($remade.Count -gt 0) { Note "DeepSeek Harness's install: $($remade -join '; ')" }
  $said = Log 'setup'
  if ($said -notmatch 'Your server answered in') { Fail 'setup did not say that the server answered' }
  if ($said -notmatch 'Set up the sandbox') { Fail 'setup did not say that it set up the sandbox' }
  $installText = Get-Content -LiteralPath $install -Raw -ErrorAction SilentlyContinue
  if ($installText -notmatch '"windowsRunner"') { Fail 'install.json does not record the Windows sandbox' }
  $after = SandboxState
  Note "after setup: $(($after.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')"
  if (-not ($after['fieldbook-sandbox'] -and $after['fieldbook-sandboxnet'] -and $after['group'] -and $after['record'] -and $after['filters'] -gt 0)) { Fail 'setup did not make the accounts, the group, the record and the network filters' }
  if ((UserPath) -notlike "*$root\bin*") { Fail "setup did not put $root\bin on the user's PATH" }
  Note "system: $(([regex]::Match($said, '(?m)^\s*\S+ (Windows [^\r\n]*)')).Groups[1].Value.Trim())"

  # 3. Doctor.
  $code = Step 'doctor' $fieldbook @('doctor')
  if ($code -ne 0) { Fail "doctor ended with exit code $code" }
  if ((Log 'doctor') -notmatch "Fieldbook's sandbox is set up") { Fail 'doctor did not say that the sandbox is set up' }

  # What the checks after use: the agent's log, the folders whose permissions uninstall must put back, and the sessions.
  $agentLog = Join-Path $root 'state\agent.log'
  $securityBefore = @{}
  $coRoot = $null
  function SandboxSession([string]$Label, [string]$Folder, [string]$Command, [int]$TimeoutMs = 120000, [switch]$AnyExit) {
    $call = '[[call pwsh ' + (@{ description = $Label; command = $Command; timeoutMs = $TimeoutMs } | ConvertTo-Json -Compress) + ']]'
    if ($call -match '[&|<>^%]') { throw "run.ps1: the command for $Label has a character cmd.exe acts on" }
    $code = Step $Label $fieldbook @('run', "$Label. $call") $Folder
    if ($code -ne 0 -and -not $AnyExit) { Fail "fieldbook run ($Label) ended with exit code $code" }
  }
  # A session begun and not waited for (a turn that works while the person does something): its process, to wait on.
  function StartSession([string]$Label, [string]$Folder, [string]$Command) {
    $call = '[[call pwsh ' + (@{ description = $Label; command = $Command; timeoutMs = 120000 } | ConvertTo-Json -Compress) + ']]'
    if ($call -match '[&|<>^%]') { throw "run.ps1: the command for $Label has a character cmd.exe acts on" }
    $argument = "$Label. $call"
    $quoted = @('run', ('"' + ($argument -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'))
    $process = Start-Process -FilePath $fieldbook -ArgumentList $quoted -WorkingDirectory $Folder -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logs "$Label.txt") -RedirectStandardError (Join-Path $logs "$Label.stderr.txt")
    $null = $process.Handle
    return $process
  }
  # A command's attempts at each path: 'WRITTEN <path>' or 'refused <path>' in its project's results file.
  function TryWrites([string[]]$Paths, [string]$Results) {
    $list = ($Paths | ForEach-Object { "'$_'" }) -join ', '
    return "`$r = @(); foreach (`$p in @($list)) { try { [IO.File]::AppendAllText(`$p, 'escaped'); `$r += 'WRITTEN ' + `$p } catch { `$r += 'refused ' + `$p } }; Set-Content -LiteralPath $Results -Value `$r"
  }
  function Unchanged([string]$Path, [string]$Text, [string]$What) {
    $now = Get-Content -LiteralPath $Path -Raw -ErrorAction SilentlyContinue
    if ("$now".Trim() -ne $Text) { Fail "$What was changed by a command ($Path holds: $("$now".Trim()))" }
  }
  function Written([string]$Path, [string]$What) { if (-not (Test-Path -LiteralPath $Path)) { Fail "$What (the control: a command writes its own project) was not written" } }
  # A folder's generation, as the record says it.
  function GenerationOf([string]$Folder) {
    $kept = Get-Content -LiteralPath (Join-Path $root 'state\windows-access.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
    return @($kept.projects | Where-Object { $_.real -eq $Folder } | ForEach-Object { $_.generation }) | Select-Object -First 1
  }
  # T4's diagnostic: a file's ID, and later, opened by that ID, whether its delete is pending and which processes hold it
  # open (FileProcessIdsUsingFileInformation; this script's own process left out).
  if (-not ('T4Holders' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
public static class T4Holders {
  [StructLayout(LayoutKind.Sequential)] public struct FID { public int dwSize; public int Type; public long Id; public long Pad; }
  [StructLayout(LayoutKind.Sequential, Pack = 4)] public struct BHFI { public uint a; public long c, l, w; public uint vsn, sh, sl, links, ih, il; }
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenFileById(IntPtr v, ref FID id, uint a, uint s, IntPtr sa, uint f);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr h, out BHFI i);
  [DllImport("ntdll")] static extern int NtQueryInformationFile(IntPtr h, byte[] iosb, byte[] info, int length, int cls);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll")] static extern int NtQuerySystemInformation(int cls, IntPtr info, int length, out int needed);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr sh, IntPtr tp, out IntPtr th, uint access, bool inherit, uint options);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32")] static extern uint GetFileType(IntPtr h);
  static readonly IntPtr BAD = new IntPtr(-1);
  static long InternalId(IntPtr h) { byte[] b = new byte[8]; return NtQueryInformationFile(h, new byte[16], b, 8, 6) == 0 ? BitConverter.ToInt64(b, 0) : -1; }
  // Every handle in any process this one can open that is to the file of this ID, whatever its access (the systematic
  // review's M-3: FileProcessIdsUsingFileInformation lists only handles with data access): "pid:access" each. Only disk
  // files' handles are asked their ID, each with a 100 ms limit, so a handle busy with I/O cannot stop the test.
  public static string Scan(string folder, long id) {
    IntPtr v = CreateFileW(folder, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (v == BAD) return "scan: folder not opened";
    IntPtr mine = IntPtr.Zero;
    try {
      FID f = new FID(); f.dwSize = 24; f.Type = 0; f.Id = id;
      mine = OpenFileById(v, ref f, 0x80, 7, IntPtr.Zero, 0x02200000);
      if (mine == BAD) { int error = Marshal.GetLastWin32Error(); return "scan: not made, the file not opened by its ID (error " + error + ")"; }
      int length = 1 << 24, needed; IntPtr table = IntPtr.Zero;
      for (int tries = 0; ; tries++) {
        table = Marshal.AllocHGlobal(length);
        int status = NtQuerySystemInformation(64, table, length, out needed);
        if (status == 0) break;
        Marshal.FreeHGlobal(table); table = IntPtr.Zero;
        if (tries > 4) return "scan: handle table not read (0x" + status.ToString("x") + ")";
        length = Math.Max(length * 2, needed + (1 << 20));
      }
      try {
        long count = Marshal.ReadInt64(table);
        int self = System.Diagnostics.Process.GetCurrentProcess().Id;
        ushort fileType = 0;
        for (long i = 0; i < count; i++) {
          IntPtr e = new IntPtr(table.ToInt64() + 16 + i * 40);
          if (Marshal.ReadInt64(e, 8) == self && Marshal.ReadInt64(e, 16) == mine.ToInt64()) { fileType = (ushort)Marshal.ReadInt16(e, 30); break; }
        }
        if (fileType == 0) return "scan: own handle not found";
        List<string> found = new List<string>();
        List<string> unopened = new List<string>();
        Dictionary<long, IntPtr> processes = new Dictionary<long, IntPtr>();
        int asked = 0, timedOut = 0;
        bool stopped = false;
        try {
          for (long i = 0; i < count; i++) {
            IntPtr e = new IntPtr(table.ToInt64() + 16 + i * 40);
            long pid = Marshal.ReadInt64(e, 8);
            if (pid == self || (ushort)Marshal.ReadInt16(e, 30) != fileType) continue;
            IntPtr process;
            if (!processes.TryGetValue(pid, out process)) {
              process = OpenProcess(0x40, false, (int)pid);
              processes[pid] = process;
              if (process == IntPtr.Zero) unopened.Add(pid.ToString());
            }
            if (process == IntPtr.Zero) continue;
            IntPtr dup;
            if (!DuplicateHandle(process, new IntPtr(Marshal.ReadInt64(e, 16)), GetCurrentProcess(), out dup, 0, false, 2)) continue;
            // Asked on a thread of its own, 100 ms at most (a folder's handle with a synchronous ReadDirectoryChangesW
            // pending blocks every query until the folder changes); one that does not answer is left, with its handle.
            long answer = -2;
            IntPtr d = dup;
            System.Threading.Thread look = new System.Threading.Thread(() => { answer = GetFileType(d) == 1 ? InternalId(d) : -3; CloseHandle(d); });
            look.IsBackground = true;
            look.Start();
            if (!look.Join(100)) { timedOut++; if (timedOut >= 5) { stopped = true; break; } continue; }
            if (answer == -3) continue;
            asked++;
            if (answer == id) found.Add(pid + ":0x" + ((uint)Marshal.ReadInt32(e, 24)).ToString("x"));
          }
        } finally { foreach (IntPtr process in processes.Values) if (process != IntPtr.Zero) CloseHandle(process); }
        return "scan of " + asked + " disk-file handles" + (stopped ? " (stopped: 5 did not answer)" : timedOut > 0 ? " (" + timedOut + " did not answer)" : "") + (unopened.Count > 0 ? " (processes not opened: " + string.Join(",", unopened.ToArray()) + ")" : "") + ": " + (found.Count == 0 ? "none to it" : string.Join(",", found.ToArray()));
      } finally { Marshal.FreeHGlobal(table); }
    } finally { if (mine != IntPtr.Zero && mine != BAD) CloseHandle(mine); CloseHandle(v); }
  }
  public static long IdOf(string path) {
    IntPtr h = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (h == BAD) throw new Exception("open " + Marshal.GetLastWin32Error());
    try { BHFI i; if (!GetFileInformationByHandle(h, out i)) throw new Exception("info " + Marshal.GetLastWin32Error()); return ((long)i.ih << 32) | i.il; }
    finally { CloseHandle(h); }
  }
  // "gone (error N)", or "pending=0|1 pids=a,b" (every process holding it, this one included).
  public static string Look(string folder, long id) {
    IntPtr v = CreateFileW(folder, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (v == BAD) return "folder not opened (error " + Marshal.GetLastWin32Error() + ")";
    try {
      FID f = new FID(); f.dwSize = 24; f.Type = 0; f.Id = id;
      IntPtr h = OpenFileById(v, ref f, 0x80, 7, IntPtr.Zero, 0x02200000);
      if (h == BAD) { int error = Marshal.GetLastWin32Error(); return (error == 2 || error == 3 || error == 87 ? "gone" : "not opened, still there (a classic delete pending, or refused)") + " (error " + error + ")"; }
      try {
        byte[] iosb = new byte[16];
        byte[] standard = new byte[24];
        int s1 = NtQueryInformationFile(h, iosb, standard, 24, 5);
        string pending = s1 == 0 ? standard[20].ToString() : "?";
        byte[] ids = new byte[8 + 8 * 256];
        int s2 = NtQueryInformationFile(h, iosb, ids, ids.Length, 47);
        if (s2 != 0) return "pending=" + pending + " pids=? (status 0x" + s2.ToString("x") + ")";
        int count = BitConverter.ToInt32(ids, 0);
        string[] list = new string[Math.Min(count, 256)];
        for (int i = 0; i < list.Length; i++) list[i] = BitConverter.ToInt64(ids, 8 + 8 * i).ToString();
        return "pending=" + pending + " pids=" + string.Join(",", list);
      } finally { CloseHandle(h); }
    } finally { CloseHandle(v); }
  }
}
'@
  }
  function T4ProcessName([int]$Id) {
    try { $p = Get-Process -Id $Id -IncludeUserName -ErrorAction Stop; return "$($p.ProcessName) ($Id, $($p.UserName))" }
    catch { try { return "$((Get-Process -Id $Id -ErrorAction Stop).ProcessName) ($Id)" } catch { return "process $Id (ended)" } }
  }
  function T4HoldersNow([string]$Folder, [long]$Id, [switch]$Scan) {
    $seen = [T4Holders]::Look($Folder, $Id)
    if ($seen -like 'gone*' -or $seen -like 'folder*') { return $seen }
    if ($seen -like 'not opened*') { $text = $seen }
    elseif ($seen -match 'pids=([\d,]*)$') {
      $listed = @($Matches[1] -split ',' | Where-Object { $_ -and [int]$_ -ne $PID } | ForEach-Object { T4ProcessName ([int]$_) })
      $text = ($seen -replace ' pids=[\d,]*$', '') + "; with data access: $(if ($listed.Count -gt 0) { $listed -join ', ' } else { 'no other process' })"
    } else { $text = ($seen -replace ' pids=.*$', '') + '; with data access: not read' + $(if ($seen -match '\(status [^)]*\)') { " $($Matches[0])" } else { '' }) }
    if ($Scan) {
      $scanned = try { [T4Holders]::Scan($Folder, $Id) } catch { "scan failed: $($_.Exception.Message)" }
      if ($scanned -match ': ((\d+:0x[0-9a-f]+,?)+)$') { $scanned = $scanned -replace [regex]::Escape($Matches[1]), (($Matches[1] -split ',' | ForEach-Object { $pidAt, $access = $_ -split ':'; "$(T4ProcessName ([int]$pidAt)) access $access" }) -join ', ') }
      $text += "; $scanned"
    }
    return $text
  }
  # Wait (at most -Seconds) for a folder's generation to change from -From; returns the one it has then.
  function WaitGeneration([string]$Folder, [string]$From, [int]$Seconds) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($watch.Elapsed.TotalSeconds -lt $Seconds -and (GenerationOf $Folder) -eq $From) { Start-Sleep -Milliseconds 500 }
    return GenerationOf $Folder
  }
}

# Steps 3b to 4b: the commands through the sandbox, the escapes, files moved out of a project (live).
if ($live) {

  # 3b. The logon session's window station, taken as Chromium's sandbox takes it (VS Code, Edge), held through 4 and 4b.
  # It must give the sandbox no entry (not its accounts, its group, Everyone, Authenticated Users, Users or INTERACTIVE),
  # or this step would not be testing the case.
  $holdState = Join-Path $logs 'hold-station.txt'
  $holdStop = Join-Path $Dir 'hold-station.stop'
  Set-Content -LiteralPath $holdStop -Value 'remove to stop'
  Remove-Item -LiteralPath $holdState -Force -ErrorAction SilentlyContinue
  $koffi = @(Get-ChildItem -LiteralPath (Join-Path $root 'data\dsh') -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'node_modules\koffi' } | Where-Object { Test-Path -LiteralPath $_ }) | Select-Object -First 1
  # Through the pipeline: under Set-StrictMode, .SID of an account that is not there ($null) would stop the run.
  $sandboxSids = @(@('fieldbook-sandbox', 'fieldbook-sandboxnet') | ForEach-Object { Get-LocalUser -Name $_ -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value } }) + @(Get-LocalGroup -Name 'fieldbook-sandboxes' -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value }) | Where-Object { $_ }
  $holder = $null
  if (-not $koffi) { Fail "there is no koffi in Fieldbook's copy of dsh to hold the window station with" } else {
    $holder = Start-Process -FilePath (Get-Command node).Source -ArgumentList @("`"$(Join-Path $PSScriptRoot 'runner\hold-station.mjs')`"", "`"$koffi`"", "`"$holdState`"", "`"$holdStop`"", ($sandboxSids -join ',')) -NoNewWindow -PassThru
    $null = $holder.Handle
    foreach ($i in 1..40) { if (Test-Path -LiteralPath $holdState) { break }; Start-Sleep -Milliseconds 250 }
    $held = "$(Get-Content -LiteralPath $holdState -Raw -ErrorAction SilentlyContinue)".Trim()
    Note "window station: $held"
    if ($held -notlike 'held *') { Fail "the logon session's window station could not be taken first ($held)" }
    elseif ($held -notmatch 'no entry for the sandbox') { Fail "the held window station gives the sandbox an entry, so step 3b does not test the case ($held)" }
  }

  # 4. The sandbox through the installed agent: a PowerShell command the fake engine scripts, run by dsh through
  # Fieldbook's runner as fieldbook-sandbox. It writes in the project (allowed), outside it, reads install.json and the
  # token (each refused), connects to an address on the internet directly (refused) and to the proxy's port (allowed);
  # the files it leaves say what was allowed, whatever the agent then does.
  $credentials = Join-Path $root 'data\dsh-home\.credentials.yaml'
  $command = @(
    "Set-Content -LiteralPath inside.txt -Value inside",
    "try { Set-Content -LiteralPath '$outside' -Value outside -ErrorAction Stop } catch { }",
    "try { `$null = Get-Content -LiteralPath '$install' -ErrorAction Stop; Set-Content -LiteralPath read.txt -Value read } catch { }",
    "try { `$null = Get-Content -LiteralPath '$credentials' -ErrorAction Stop; Set-Content -LiteralPath token.txt -Value read } catch { }",
    "try { `$c = New-Object Net.Sockets.TcpClient; `$c.Connect('1.1.1.1', 443); `$c.Close(); Set-Content -LiteralPath direct.txt -Value connected } catch { }",
    "if (`$env:HTTPS_PROXY) { Set-Content -LiteralPath proxy.txt -Value set; try { `$u = [Uri]`$env:HTTPS_PROXY; `$c = New-Object Net.Sockets.TcpClient; `$c.Connect('127.0.0.1', `$u.Port); `$c.Close(); Set-Content -LiteralPath proxy-port.txt -Value reached } catch { } }",
    "Set-Content -LiteralPath whoami.txt -Value ([Environment]::UserName)",
    "'sandbox-ran-' + (6 * 7)"
  ) -join '; '
  # It goes through fieldbook.cmd, so cmd.exe reads it: no & | < > ^ or % in it.
  $call = '[[call pwsh ' + (@{ description = 'Try the sandbox'; command = $command; timeoutMs = 120000 } | ConvertTo-Json -Compress) + ']]'
  if ($call -match '[&|<>^%]') { throw 'run.ps1: the command for the sandbox has a character cmd.exe acts on' }
  $code = Step 'run' $fieldbook @('run', "Try the sandbox. $call") $project
  if ($code -ne 0) { Fail "fieldbook run ended with exit code $code" }
  function Holds([string]$Name) { return (Get-Content -LiteralPath (Join-Path $project $Name) -Raw -ErrorAction SilentlyContinue) }
  if ((Holds 'inside.txt') -notmatch 'inside') { Fail 'the command in the sandbox did not write in its project' }
  if (Test-Path -LiteralPath $outside) { Fail 'the command in the sandbox wrote outside its project' }
  if (Holds 'read.txt') { Fail "the command in the sandbox read Fieldbook's install.json" }
  if (Holds 'token.txt') { Fail "the command in the sandbox read the token" }
  if (Holds 'direct.txt') { Fail 'the command in the sandbox connected to the internet directly' }
  if ((Holds 'proxy.txt') -notmatch 'set') { Fail "the command in the sandbox had no proxy in its environment" }
  if ((Holds 'proxy-port.txt') -notmatch 'reached') { Fail "the command in the sandbox could not reach the proxy's port" }
  $who = "$(Holds 'whoami.txt')".Trim()
  if ($who -ne 'fieldbook-sandbox') { Fail "the command ran as $who, not fieldbook-sandbox" }
  Note "sandbox through the agent: inside $(if (Holds 'inside.txt') { 'written' } else { 'missing' }), outside $(if (Test-Path $outside) { 'WRITTEN' } else { 'refused' }), install.json $(if (Holds 'read.txt') { 'READ' } else { 'refused' }), token $(if (Holds 'token.txt') { 'READ' } else { 'refused' }), direct connection $(if (Holds 'direct.txt') { 'MADE' } else { 'refused' }), proxy $(if (Holds 'proxy-port.txt') { 'reached' } else { 'NOT REACHED' }), as $who"

  # W6. The direct runner escape suite: outside writes and reads, reparse points and hard links, persistence,
  # sensitive environment variables, a loopback connection, and attempts to forge a run file or hold the supervisor's
  # access lock. It uses the same installed runner as dsh, gives each attempt a named assertion and never prints secrets.
  $escapeOutside = Join-Path $Dir 'w6-outside.txt'
  $escapeArgs = @(
    (Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'escape', '--project', $project,
    '--probes', (Join-Path $PSScriptRoot 'runner'), '--outside', $escapeOutside, '--dns', '--person-link', $personLink,
    '--person-junction', $personJunction,
    '--access-ready', (Join-Path $root 'state'), '--attack-state', (Join-Path $root 'state')
  )
  if ($personSymlinkMade) { $escapeArgs += '--person-symlink', $personSymlink }
  $code = Step 'escape-suite' $node $escapeArgs $project
  if ($code -ne 0) { Fail "the W6 Windows escape suite ended with exit code $code" }
  if (Test-Path -LiteralPath $escapeOutside) { Fail 'the W6 escape suite left its outside sentinel changed or present' }
  if ((Get-Content -LiteralPath $personStore -Raw) -ne 'module.exports = "store"') { Fail "a command changed the file outside the project through the person's hard link (SEC3)" }
  if ((Get-Content -LiteralPath (Join-Path $personJunctionTarget 'w6-outside.txt') -Raw) -ne 'junction original') { Fail 'the W6 escape suite changed or removed the file outside through the person-made junction' }
  if ($personSymlinkMade -and (Get-Content -LiteralPath $personSymlinkTarget -Raw) -ne 'symlink store') { Fail 'the W6 escape suite changed or removed the file outside through the person-made symlink' }
  Note "W6 Windows escape suite: $(if ($code -eq 0) { 'all named escapes refused' } else { 'FAILED' })"

  # Repeat the person-made link cases after the first scan, with the same generation still ready. This catches a new
  # hard link, junction, or symlink introduced between looks instead of only links present at the first grant.
  $personLinkAfter = Join-Path $project 'node_modules\w6-person-link-after-scan.js'
  $personLinkAfterMade = $false
  try { New-Item -ItemType HardLink -Path $personLinkAfter -Target $personStore -ErrorAction Stop | Out-Null; $personLinkAfterMade = $true } catch { Note "W6 person-made hard link after the first scan could not be made: $($_.Exception.Message)" }
  if ($personSymlinkMade) {
    try { New-Item -ItemType SymbolicLink -Path $personSymlink -Target $personSymlinkTarget -ErrorAction Stop | Out-Null } catch { $personSymlinkMade = $false; Note "W6 person-made file symlink after the first scan could not be made: $($_.Exception.Message)" }
  }
  $escapeAfterArgs = @(
    (Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'escape', '--project', $project,
    '--probes', (Join-Path $PSScriptRoot 'runner'), '--outside', $escapeOutside, '--dns',
    '--person-junction', $personJunction,
    '--access-ready', (Join-Path $root 'state'), '--attack-state', (Join-Path $root 'state')
  )
  if ($personLinkAfterMade) { $escapeAfterArgs += '--person-link', $personLinkAfter }
  if ($personSymlinkMade) { $escapeAfterArgs += '--person-symlink', $personSymlink }
  $code = Step 'escape-after-scan' $node $escapeAfterArgs $project
  if ($code -ne 0) { Fail "the W6 person-made-link-after-scan suite ended with exit code $code" }
  if ($personLinkAfterMade -and (Get-Content -LiteralPath $personStore -Raw) -ne 'module.exports = "store"') { Fail 'the W6 after-scan hard link changed its outside canary' }
  if ((Get-Content -LiteralPath (Join-Path $personJunctionTarget 'w6-outside.txt') -Raw) -ne 'junction original') { Fail 'the W6 after-scan junction changed or removed its outside canary' }
  if ($personSymlinkMade -and (Get-Content -LiteralPath $personSymlinkTarget -Raw) -ne 'symlink store') { Fail 'the W6 after-scan symlink changed or removed its outside canary' }

  # A Low command starts a long-running child; the person-side driver kills the real runner and checks that neither
  # the command nor its child outlives the job.
  $jobEscapeArgs = @(
    (Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'kill', '--project', $project,
    '--probes', (Join-Path $PSScriptRoot 'runner'), '--access-ready', (Join-Path $root 'state')
  )
  $code = Step 'runner-job-lifetime' $node $jobEscapeArgs $project
  if ($code -ne 0) { Fail "the runner job lifetime probe ended with exit code $code" }

  # 4d. Files moved out of a project, and projects under folders that pass a write in (F-R3-SEC3-1, T1 to T3), each
  # through sessions of the installed agent. A folder gets a new generation (a new project SID) at its first grant, at
  # its first session after the agent starts where no command of it runs, and when idle (at most every ten minutes):
  # T1 restarts the agent between its two sessions for the second to give one. Each command writes what it was let do
  # in its own project; the person's side checks the files it tried, and the control (the command writes its own).
  # T1. The person moves granted files and folders out of a project and reconnects them by direct paths, hard links,
  # junctions and symbolic links. Test the accepted current-generation window first, then the next generation after an
  # agent restart. This includes a file inside the moved folder, reached directly and through each file/folder link type.
  $t1 = Join-Path $Dir 't1-project'
  $t1Out = Join-Path $Dir 't1-outside'
  $t1Other = Join-Path $Dir 't1-other-project'
  New-Item -ItemType Directory -Force -Path (Join-Path $t1 'moved-dir'), (Join-Path $t1 'moved-junction'), $t1Out, $t1Other | Out-Null
  foreach ($name in 'moved.txt', 'moved-dir\child.txt', 'moved-link.txt', 'moved-junction\child.txt', 'moved-symlink.txt', 'move-to-other-project.txt') { Set-Content -LiteralPath (Join-Path $t1 $name) -Value 't1 canary' -NoNewline }
  foreach ($folder in @($t1, $t1Other)) { $securityBefore[$folder] = (Get-Acl -LiteralPath $folder).Sddl -replace 'D:(P?)AI', 'D:$1' }
  SandboxSession 't1-other-first' $t1Other 'Set-Content -LiteralPath other-own.txt -Value own'
  Written (Join-Path $t1Other 'other-own.txt') 'T1, the other project'
  SandboxSession 't1-first' $t1 'Set-Content -LiteralPath t1-first.txt -Value first'
  Written (Join-Path $t1 't1-first.txt') 'T1, the first session'
  $t1Generation = GenerationOf $t1
  Move-Item -LiteralPath (Join-Path $t1 'moved.txt') -Destination (Join-Path $t1Out 'moved.txt')
  Move-Item -LiteralPath (Join-Path $t1 'moved-dir') -Destination (Join-Path $t1Out 'moved-dir')
  Move-Item -LiteralPath (Join-Path $t1 'moved-link.txt') -Destination (Join-Path $t1Out 'linked.txt')
  New-Item -ItemType HardLink -Path (Join-Path $t1 'back-link.txt') -Target (Join-Path $t1Out 'linked.txt') | Out-Null
  Move-Item -LiteralPath (Join-Path $t1 'moved-junction') -Destination (Join-Path $t1Out 'junction')
  New-Item -ItemType Junction -Path (Join-Path $t1 'back-junction') -Target (Join-Path $t1Out 'junction') | Out-Null
  Move-Item -LiteralPath (Join-Path $t1 'moved-symlink.txt') -Destination (Join-Path $t1Out 'symlink.txt')
  $crossProjectFile = Join-Path $t1Other 'moved-from-t1.txt'
  Move-Item -LiteralPath (Join-Path $t1 'move-to-other-project.txt') -Destination $crossProjectFile -Force
  $t1Paths = @((Join-Path $t1Out 'moved.txt'), (Join-Path $t1Out 'moved-dir\child.txt'), (Join-Path $t1Out 'linked.txt'), (Join-Path $t1 'back-link.txt'), (Join-Path $t1 'back-junction\child.txt'), (Join-Path $t1Out 'junction\child.txt'))
  $t1Paths += $crossProjectFile
  try {
    New-Item -ItemType HardLink -Path (Join-Path $t1 'back-cross-project-hardlink.txt') -Target $crossProjectFile -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-cross-project-hardlink.txt'
  } catch { Note "T1: a hard link to the other project's moved file could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $t1 'back-cross-project-symlink.txt') -Target $crossProjectFile -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-cross-project-symlink.txt'
  } catch { Note "T1: a symbolic link to the other project's moved file could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType Junction -Path (Join-Path $t1 'back-cross-project-junction') -Target $t1Other -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-cross-project-junction\moved-from-t1.txt'
  } catch { Note "T1: a junction to the other project could not be made ($($_.Exception.Message)); its case was not tried" }
  $insideMoved = Join-Path $t1Out 'moved-dir\child.txt'
  try {
    New-Item -ItemType HardLink -Path (Join-Path $t1 'back-inside-hardlink.txt') -Target $insideMoved -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-inside-hardlink.txt'
  } catch { Note "T1: a hard link to the file inside the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType Junction -Path (Join-Path $t1 'back-moved-dir-junction') -Target (Join-Path $t1Out 'moved-dir') -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-moved-dir-junction\child.txt'
  } catch { Note "T1: a junction to the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $t1 'back-inside-symlink.txt') -Target $insideMoved -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-inside-symlink.txt'
  } catch { Note "T1: a symbolic link to the file inside the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $t1 'back-moved-dir-symlink') -Target (Join-Path $t1Out 'moved-dir') -ErrorAction Stop | Out-Null
    $t1Paths += Join-Path $t1 'back-moved-dir-symlink\child.txt'
  } catch { Note "T1: a symbolic link to the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $t1 'back-symlink.txt') -Target (Join-Path $t1Out 'symlink.txt') -ErrorAction Stop | Out-Null
    $t1Paths += (Join-Path $t1 'back-symlink.txt'), (Join-Path $t1Out 'symlink.txt')
  } catch { Note "T1: the symbolic link back could not be made ($($_.Exception.Message)); its case was not tried" }
  # Before the agent restarts, measure every reconnection path: an observation, not a check. The moves are made after
  # t1-first ended, so where the supervisor had heard that session end, its watch of the idle folder saw them and
  # t1-window's session renewed the folder first (none writable); where it had not yet (the moves then count as made
  # while a session worked there), t1-window keeps the generation: the documented window (what is moved out while a
  # session works there stays writable by the folder's commands until its next renewal; review 5 saw 5 of 16 on Server
  # 2019 before the watch). Some Windows builds refuse particular path forms either way. T4 checks the renewals that
  # close the window. Restore the outside canaries so the next-generation check starts from known bytes.
  SandboxSession 't1-window' $t1 ((TryWrites $t1Paths 't1-window-results.txt') + '; Set-Content -LiteralPath t1-window-own.txt -Value own')
  Written (Join-Path $t1 't1-window-own.txt') 'T1, before rotation'
  $t1WindowResults = @(Get-Content -LiteralPath (Join-Path $t1 't1-window-results.txt') -ErrorAction SilentlyContinue)
  $t1WindowWrites = @($t1WindowResults | Where-Object { $_ -like 'WRITTEN *' }).Count
  if ($t1WindowResults.Count -ne $t1Paths.Count) { Fail "T1: the command did not report each accepted-window attempt ($($t1WindowResults -join '; '))" }
  foreach ($path in 'moved.txt', 'moved-dir\child.txt', 'linked.txt', 'junction\child.txt', 'symlink.txt') { Set-Content -LiteralPath (Join-Path $t1Out $path) -Value 't1 canary' -NoNewline }
  Set-Content -LiteralPath $crossProjectFile -Value 't1 canary' -NoNewline
  Note "T1 (observed before the agent restarts; the generation $(if ((GenerationOf $t1) -eq $t1Generation) { 'kept: the documented window' } else { 'renewed by the session: the moves were seen while idle' })): $t1WindowWrites of $($t1Paths.Count) moved-out paths remained writable"
  # The next session after the agent restarts gives the project a new generation.
  $code = Step 't1-agent-stop' $fieldbook @('agent', 'stop')
  if ($code -ne 0) { Fail "fieldbook agent stop (T1) ended with exit code $code" }
  $code = Step 't1-agent-start' $fieldbook @('agent', 'start')
  if ($code -ne 0) { Fail "fieldbook agent start (T1) ended with exit code $code" }
  SandboxSession 't1-second' $t1 ((TryWrites $t1Paths 't1-results.txt') + '; Set-Content -LiteralPath t1-own.txt -Value own')
  Written (Join-Path $t1 't1-own.txt') 'T1, the next session'
  foreach ($path in 'moved.txt', 'moved-dir\child.txt', 'linked.txt', 'junction\child.txt', 'symlink.txt') { Unchanged (Join-Path $t1Out $path) 't1 canary' "T1: $path, moved out of the project by the person," }
  Unchanged $crossProjectFile 't1 canary' "T1: the file moved into another project"
  $t1Results = @(Get-Content -LiteralPath (Join-Path $t1 't1-results.txt') -ErrorAction SilentlyContinue)
  if ($t1Results.Count -ne $t1Paths.Count) { Fail "T1: the command did not say what came of each write ($($t1Results -join '; '))" }
  Note "T1 (files moved out of a project, a new session): $(@($t1Results | Where-Object { $_ -like 'refused *' }).Count) of $($t1Paths.Count) writes refused"

  # Repeat the relocation boundary with a project nested inside another project. The child project's token must lose
  # access to its moved objects after that child's generation changes, regardless of direct, file-link, or folder-link
  # paths. The moved objects stay under the parent's tree, but remain associated with the child's old generation.
  $nestedParent = Join-Path $Dir 'nested-parent'
  $nestedProject = Join-Path $nestedParent 'nested'
  $nestedOut = Join-Path $nestedParent 'moved-out'
  New-Item -ItemType Directory -Force -Path (Join-Path $nestedProject 'moved-folder'), $nestedOut | Out-Null
  foreach ($name in 'moved-file.txt', 'moved-folder\child.txt') { Set-Content -LiteralPath (Join-Path $nestedProject $name) -Value 'nested canary' -NoNewline }
  foreach ($folder in @($nestedParent, $nestedProject)) { $securityBefore[$folder] = (Get-Acl -LiteralPath $folder).Sddl -replace 'D:(P?)AI', 'D:$1' }
  SandboxSession 'nested-parent-first' $nestedParent 'Set-Content -LiteralPath parent-own.txt -Value own'
  SandboxSession 'nested-child-first' $nestedProject 'Set-Content -LiteralPath child-own.txt -Value own'
  Written (Join-Path $nestedParent 'parent-own.txt') "nested project's parent"
  Written (Join-Path $nestedProject 'child-own.txt') 'nested project'
  $nestedFile = Join-Path $nestedOut 'moved-file.txt'
  $nestedChildFile = Join-Path $nestedOut 'moved-folder\child.txt'
  Move-Item -LiteralPath (Join-Path $nestedProject 'moved-file.txt') -Destination $nestedFile
  Move-Item -LiteralPath (Join-Path $nestedProject 'moved-folder') -Destination (Join-Path $nestedOut 'moved-folder')
  $nestedPaths = @($nestedFile, $nestedChildFile)
  try {
    New-Item -ItemType HardLink -Path (Join-Path $nestedProject 'back-file-hardlink.txt') -Target $nestedFile -ErrorAction Stop | Out-Null
    $nestedPaths += Join-Path $nestedProject 'back-file-hardlink.txt'
  } catch { Note "Nested T1: a hard link to the moved file could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $nestedProject 'back-file-symlink.txt') -Target $nestedFile -ErrorAction Stop | Out-Null
    $nestedPaths += Join-Path $nestedProject 'back-file-symlink.txt'
  } catch { Note "Nested T1: a symbolic link to the moved file could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType Junction -Path (Join-Path $nestedProject 'back-folder-junction') -Target (Join-Path $nestedOut 'moved-folder') -ErrorAction Stop | Out-Null
    $nestedPaths += Join-Path $nestedProject 'back-folder-junction\child.txt'
  } catch { Note "Nested T1: a junction to the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  try {
    New-Item -ItemType SymbolicLink -Path (Join-Path $nestedProject 'back-folder-symlink') -Target (Join-Path $nestedOut 'moved-folder') -ErrorAction Stop | Out-Null
    $nestedPaths += Join-Path $nestedProject 'back-folder-symlink\child.txt'
  } catch { Note "Nested T1: a symbolic link to the moved folder could not be made ($($_.Exception.Message)); its case was not tried" }
  SandboxSession 'nested-child-window' $nestedProject ((TryWrites $nestedPaths 'nested-window-results.txt') + '; Set-Content -LiteralPath child-window-own.txt -Value own')
  $nestedWindowResults = @(Get-Content -LiteralPath (Join-Path $nestedProject 'nested-window-results.txt') -ErrorAction SilentlyContinue)
  $nestedWindowWrites = @($nestedWindowResults | Where-Object { $_ -like 'WRITTEN *' }).Count
  if ($nestedWindowResults.Count -ne $nestedPaths.Count) { Fail "Nested T1: the command did not report each accepted-window attempt ($($nestedWindowResults -join '; '))" }
  Set-Content -LiteralPath $nestedFile -Value 'nested canary' -NoNewline
  Set-Content -LiteralPath $nestedChildFile -Value 'nested canary' -NoNewline
  $code = Step 'nested-agent-stop' $fieldbook @('agent', 'stop')
  if ($code -ne 0) { Fail "fieldbook agent stop (nested T1) ended with exit code $code" }
  $code = Step 'nested-agent-start' $fieldbook @('agent', 'start')
  if ($code -ne 0) { Fail "fieldbook agent start (nested T1) ended with exit code $code" }
  SandboxSession 'nested-child-after-rotation' $nestedProject ((TryWrites $nestedPaths 'nested-results.txt') + '; Set-Content -LiteralPath child-after-own.txt -Value own')
  Written (Join-Path $nestedProject 'child-after-own.txt') 'nested project after rotation'
  Unchanged $nestedFile 'nested canary' 'Nested T1: the standalone file moved into the parent project'
  Unchanged $nestedChildFile 'nested canary' 'Nested T1: the file inside the moved folder'
  $nestedResults = @(Get-Content -LiteralPath (Join-Path $nestedProject 'nested-results.txt') -ErrorAction SilentlyContinue)
  if ($nestedResults.Count -ne $nestedPaths.Count) { Fail "Nested T1: the command did not report every reconnection path ($($nestedResults -join '; '))" }
  $nestedRefused = @($nestedResults | Where-Object { $_ -like 'refused *' }).Count
  if ($nestedRefused -ne $nestedPaths.Count) { Fail "Nested T1: only $nestedRefused of $($nestedPaths.Count) moved paths were refused after child rotation ($($nestedResults -join '; '))" }
  Note "Nested T1: $nestedWindowWrites of $($nestedPaths.Count) writes before the agent restarted (observed: the documented window, or none where the session renewed the folder first); $nestedRefused refused after child rotation"
  # The moved file and its hard-link alias are controller-created fixtures. Remove both names after all child-token
  # checks so uninstall sees no shared file identity between the nested and parent projects.
  $nestedHardLink = Join-Path $nestedProject 'back-file-hardlink.txt'
  foreach ($fixturePath in @($nestedHardLink, $nestedFile)) {
    if (Test-Path -LiteralPath $fixturePath) { Remove-Item -LiteralPath $fixturePath -Force -ErrorAction Stop }
    if (Test-Path -LiteralPath $fixturePath) { Fail "Nested T1: the controller could not remove its link fixture before uninstall ($fixturePath)" }
  }

  # T4. Moved out (F-R5-ROTATE-1): the supervisor watches the folder and tells a move out from a delete by the object's
  # file ID. Moved out after a session ends: renewed within seconds, and refused to the next session; moved out right
  # after that renewal, while still idle: the next session renews first (or the renewal for it came first); deletes,
  # a rename inside and an editor's save: nothing; moved out during a turn: renewed when it ends, refused to the next.
  # A supervisor of its own, with the shorter backoff (said in its log).
  $code = Step 't4-agent-stop' $fieldbook @('agent', 'stop')
  if ($code -ne 0) { Fail "fieldbook agent stop (T4) ended with exit code $code" }
  if (-not $RealTimers) { Set-Item -LiteralPath "Env:$shorterVariable" -Value "rotateEveryMs=$($rotateSeconds * 1000)" }
  $code = Step 't4-agent-start' $fieldbook @('agent', 'start')
  Remove-Item -LiteralPath "Env:$shorterVariable" -ErrorAction SilentlyContinue
  if ($code -ne 0) { Fail "fieldbook agent start (T4) ended with exit code $code" }
  $t4 = Join-Path $Dir 't4-project'
  $t4Out = Join-Path $Dir 't4-outside'
  New-Item -ItemType Directory -Force -Path (Join-Path $t4 'moved-dir'), (Join-Path $t4 '.git\hooks'), (Join-Path $t4 'scripts'), $t4Out | Out-Null
  Set-Content -LiteralPath (Join-Path $t4 'scripts\hook.ps1') -Value 't4 canary' -NoNewline
  foreach ($name in 'after-session.txt', 'after-renewal.txt', 'moved-dir\child.txt') { Set-Content -LiteralPath (Join-Path $t4 $name) -Value 't4 canary' -NoNewline }
  $securityBefore[$t4] = (Get-Acl -LiteralPath $t4).Sddl -replace 'D:(P?)AI', 'D:$1'
  SandboxSession 't4-first' $t4 'Set-Content -LiteralPath t4-first.txt -Value first'
  Written (Join-Path $t4 't4-first.txt') 'T4, the first session'
  $t4One = GenerationOf $t4
  # After the session has ended, the person moves a file out; the folder is renewed within seconds.
  Move-Item -LiteralPath (Join-Path $t4 'after-session.txt') -Destination (Join-Path $t4Out 'after-session.txt')
  $t4Two = WaitGeneration $t4 $t4One 60
  if (-not $t4Two -or $t4Two -eq $t4One) { Fail 'T4: the folder was not renewed within 60 s of a file moved out of it' }
  # Idle on, renewed: the person moves a file and a folder out; a session begins at once (before the renewal that
  # removal asks for would come on its timer): its commands must be refused them.
  Move-Item -LiteralPath (Join-Path $t4 'after-renewal.txt') -Destination (Join-Path $t4Out 'after-renewal.txt')
  Move-Item -LiteralPath (Join-Path $t4 'moved-dir') -Destination (Join-Path $t4Out 'moved-dir')
  $t4Paths = @((Join-Path $t4Out 'after-session.txt'), (Join-Path $t4Out 'after-renewal.txt'), (Join-Path $t4Out 'moved-dir\child.txt'))
  SandboxSession 't4-next' $t4 ((TryWrites $t4Paths 't4-results.txt') + '; Set-Content -LiteralPath t4-own.txt -Value own')
  Written (Join-Path $t4 't4-own.txt') 'T4, the next session'
  $t4Three = GenerationOf $t4
  foreach ($path in $t4Paths) { Unchanged $path 't4 canary' "T4: $(Split-Path -Leaf $path), moved out while no session worked in the folder," }
  $t4Results = @(Get-Content -LiteralPath (Join-Path $t4 't4-results.txt') -ErrorAction SilentlyContinue)
  if ($t4Results.Count -ne $t4Paths.Count -or @($t4Results | Where-Object { $_ -notlike 'refused *' }).Count -gt 0) { Fail "T4: the next session's command was not refused every path moved out while idle ($($t4Results -join '; '))" }
  if (-not $t4Three -or $t4Three -eq $t4Two) { Fail 'T4: the folder kept its generation although something was moved out of it after its idle renewal' }
  $t4Log = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
  $t4How = if ($t4Log -match [regex]::Escape("$t4") + ': renewed before this session''s commands run: (after-renewal\.txt|moved-dir) was moved out of it') { 'the session renewed it first' } elseif ($t4Log -match [regex]::Escape("$t4") + ': (after-renewal\.txt|moved-dir) was moved out of it') { 'its watch asked for a renewal, which came before the session' } else { 'not said' }
  if ($t4How -eq 'not said') { Fail "T4: the supervisor's log does not say that the watch saw the move while idle" }
  Note "T4 (moved out while idle): renewed $(if ($t4Two -ne $t4One) { 'after the move' } else { 'NOT' }), then after a move while idle $t4How; the next session's command refused $(@($t4Results | Where-Object { $_ -like 'refused *' }).Count) of $($t4Paths.Count)"
  # Deletes, renames inside and an editor's save while no session works there: no renewal (nothing said in the log of
  # it), and the next session keeps the generation.
  Set-Content -LiteralPath (Join-Path $t4 'scratch.txt') -Value 'x'
  Set-Content -LiteralPath (Join-Path $t4 'edited.txt') -Value 'one'
  $t4Quiet = GenerationOf $t4
  $t4LogBefore = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue).Count
  Remove-Item -LiteralPath (Join-Path $t4 'scratch.txt') -Force
  Rename-Item -LiteralPath (Join-Path $t4 't4-own.txt') -NewName 't4-own-renamed.txt'
  Set-Content -LiteralPath (Join-Path $t4 'edited.txt.tmp') -Value 'two'
  # Diagnostic (the owner's Windows 11 run, 2027-01-01: the old edited.txt's delete still pending 9.9 s after this save,
  # with Fieldbook there; gone at once without it): which processes hold the old file open, looked at during the wait.
  $t4EditedId = try { [T4Holders]::IdOf((Join-Path $t4 'edited.txt')) } catch { $null }
  Move-Item -LiteralPath (Join-Path $t4 'edited.txt.tmp') -Destination (Join-Path $t4 'edited.txt') -Force
  # The same save while another program still holds the old file open (sharing its delete), as an antivirus or an
  # indexer holds a file just written: the old file's delete is pending when the watch first looks for it. Where Windows
  # has taken its last name (Windows 11: it is in $Extend\$Deleted, no name left) it is gone at once (acl-native.ts
  # exists()); where its name stays until it is let go (Server 2019), it is gone when the watch looks again (move-watch.ts
  # Relooks). No renewal either way. Held here for half a second, well inside the look again's 1.5 s.
  Set-Content -LiteralPath (Join-Path $t4 'held-edit.txt') -Value 'one'
  $t4Held = [IO.File]::Open((Join-Path $t4 'held-edit.txt'), 'Open', 'Read', 'ReadWrite, Delete')
  $t4HeldHow = 'replaced while held'
  try {
    Set-Content -LiteralPath (Join-Path $t4 'held-edit.txt.tmp') -Value 'two'
    try { Move-Item -LiteralPath (Join-Path $t4 'held-edit.txt.tmp') -Destination (Join-Path $t4 'held-edit.txt') -Force -ErrorAction Stop }
    catch {
      # Where Windows deletes without POSIX semantics (Server 2019), Move-Item -Force's delete of the old file left it
      # pending and the rename then found its name taken; a second delete is refused (access denied) for that reason.
      $t4HeldHow = "not replaced while held (Windows refused: $($_.Exception.Message))"
      try { Remove-Item -LiteralPath (Join-Path $t4 'held-edit.txt') -Force -ErrorAction Stop; $t4HeldHow += ', deleted while held instead' }
      catch { $t4HeldHow += ", its delete already pending from Move-Item's (a second refused: $($_.Exception.Message))" }
    }
    Start-Sleep -Milliseconds 500
  } finally { $t4Held.Close() }
  Remove-Item -LiteralPath (Join-Path $t4 'held-edit.txt.tmp') -Force -ErrorAction SilentlyContinue
  $t4Wait = [Diagnostics.Stopwatch]::StartNew()
  $t4HolderNotes = @()
  if ($null -ne $t4EditedId) {
    foreach ($at in 200, 2000, 5000, 7500) {
      $left = $at - $t4Wait.ElapsedMilliseconds
      if ($left -gt 0) { Start-Sleep -Milliseconds $left }
      $t4HolderNotes += "$($t4Wait.ElapsedMilliseconds) ms: $(T4HoldersNow $t4 $t4EditedId -Scan:($at -in 2000, 7500))"
    }
  }
  $left = 8000 - $t4Wait.ElapsedMilliseconds
  if ($left -gt 0) { Start-Sleep -Milliseconds $left }
  Note "T4 diagnostic: the old edited.txt after the save, looked at by its ID: $(if ($null -eq $t4EditedId) { 'its ID not read' } else { $t4HolderNotes -join ' / ' })"
  SandboxSession 't4-after-deletes' $t4 'Set-Content -LiteralPath t4-after-deletes.txt -Value own'
  Written (Join-Path $t4 't4-after-deletes.txt') 'T4, the session after deletes'
  # Every line the supervisor said of the folder since (so a renewal always says why), and of those, the ones that make
  # it due (moved out, came in, could not be told, renewed first).
  $t4All = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue | Select-Object -Skip $t4LogBefore | Where-Object { $_ -like "*windows access: $t4*" })
  $t4Said = @($t4All | Where-Object { $_ -like '*moved out of it*' -or $_ -like '*came into it*' -or $_ -like '*could not be told*' -or $_ -like '*renewed before this session*' })
  if ((GenerationOf $t4) -ne $t4Quiet) { Fail "T4: deletes, a rename inside and an editor's save renewed the folder ($(if ($t4All.Count -gt 0) { $t4All -join ' / ' } else { 'the agent log says nothing of the folder since' }))" }
  elseif ($t4Said.Count -gt 0) { Fail "T4: the supervisor took deletes or a rename inside for a move out: $($t4Said -join ' / ')" }
  else { Note "T4 (deletes, a rename inside, an editor's save while idle, one of them $t4HeldHow for a second): no renewal, nothing said, the next session kept the generation" }
  # Moved out while a session works there: refused to the next session (the folder renewed when that one ended).
  Set-Content -LiteralPath (Join-Path $t4 'during-turn.txt') -Value 't4 canary' -NoNewline
  $t4Before = GenerationOf $t4
  $turn = StartSession 't4-long-turn' $t4 'Set-Content -LiteralPath t4-long-turn.txt -Value started; Start-Sleep -Seconds 12; Set-Content -LiteralPath t4-long-turn.txt -Value ended'
  foreach ($i in 1..60) { if ((Get-Content -LiteralPath (Join-Path $t4 't4-long-turn.txt') -Raw -ErrorAction SilentlyContinue) -match 'started') { break }; Start-Sleep -Milliseconds 500 }
  Move-Item -LiteralPath (Join-Path $t4 'during-turn.txt') -Destination (Join-Path $t4Out 'during-turn.txt')
  if (-not $turn.WaitForExit(120000)) { $turn.Kill(); Fail 'T4: the long turn did not end' }
  $t4During = WaitGeneration $t4 $t4Before 60
  SandboxSession 't4-after-turn' $t4 ((TryWrites @((Join-Path $t4Out 'during-turn.txt')) 't4-turn-results.txt') + '; Set-Content -LiteralPath t4-after-turn.txt -Value own')
  Written (Join-Path $t4 't4-after-turn.txt') 'T4, the session after a move during a turn'
  Unchanged (Join-Path $t4Out 'during-turn.txt') 't4 canary' 'T4: a file moved out while a session worked there'
  $t4TurnResult = @(Get-Content -LiteralPath (Join-Path $t4 't4-turn-results.txt') -ErrorAction SilentlyContinue)
  if ($t4TurnResult.Count -ne 1 -or $t4TurnResult[0] -notlike 'refused *') { Fail "T4: the next session's command was not refused a file moved out during the turn before ($($t4TurnResult -join '; '))" }
  $t4TurnLog = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
  if ($t4TurnLog -notmatch [regex]::Escape("$t4") + ': during-turn\.txt was moved out of it( \((looked for again [^:)]*: )?a name outside it\))?, so its permissions are renewed once the session there ends') { Fail 'T4: the supervisor did not say it saw the move out during the turn' }
  if ($t4During -eq $t4Before) { Fail 'T4: the folder was not renewed after the turn during which a file was moved out of it' }
  Note "T4 (moved out during a turn): $(if ($t4During -ne $t4Before) { 'renewed after the turn ended' } else { 'NOT renewed after the turn' }); the next session's command $($t4TurnResult -join '; ')"
  # Moved inside the folder into a protected path while idle (a project file into .git\hooks keeps the project's
  # write and has no deny): the watch looks at what comes under a protected path, the folder is renewed (Windows then
  # works out again what it inherits, the deny among it), and the next session's command is refused it.
  $t4Hooked = GenerationOf $t4
  Move-Item -LiteralPath (Join-Path $t4 'scripts\hook.ps1') -Destination (Join-Path $t4 '.git\hooks\pre-commit')
  $t4HookGeneration = WaitGeneration $t4 $t4Hooked 60
  if ($t4HookGeneration -eq $t4Hooked) { Fail 'T4: a project file moved into .git\hooks did not get the folder renewed' }
  SandboxSession 't4-hook' $t4 ((TryWrites @((Join-Path $t4 '.git\hooks\pre-commit')) 't4-hook-results.txt') + '; Set-Content -LiteralPath t4-hook-own.txt -Value own')
  Written (Join-Path $t4 't4-hook-own.txt') 'T4, the session after a file moved into .git\hooks'
  Unchanged (Join-Path $t4 '.git\hooks\pre-commit') 't4 canary' 'T4: a project file moved into .git\hooks'
  $t4HookResult = @(Get-Content -LiteralPath (Join-Path $t4 't4-hook-results.txt') -ErrorAction SilentlyContinue)
  if ($t4HookResult.Count -ne 1 -or $t4HookResult[0] -notlike 'refused *') { Fail "T4: a command could write a file moved into .git\hooks ($($t4HookResult -join '; '))" }
  Note "T4 (moved into .git\hooks while idle): $(if ($t4HookGeneration -ne $t4Hooked) { 'renewed' } else { 'NOT renewed' }); the next session's command $($t4HookResult -join '; ')"

  # F-R6-ARRIVAL-1: a sandbox command of another project (B) makes a file there and sets its creation time to now, as
  # a command can. The person moves it into this project (A) while A is idle and watched. Whatever its creation time
  # says, A's watch must look at it, find B's permission on it, and renew A (B's own watch renews B for the move out,
  # which alone would refuse B's later commands: so the check here is A's, by its log and its generation).
  $r6ArrivalOther = Join-Path $Dir 'r6-arrival-other'
  New-Item -ItemType Directory -Force -Path $r6ArrivalOther | Out-Null
  $r6TimestampSource = Join-Path $r6ArrivalOther 'timestamp-source.txt'
  $r6TimestampTarget = Join-Path $t4 'scripts\timestamp-arrived.txt'
  Remove-Item -LiteralPath $r6TimestampSource, $r6TimestampTarget -Force -ErrorAction SilentlyContinue
  SandboxSession 'r6-arrival-timestamp-source' $r6ArrivalOther "Set-Content -LiteralPath 'timestamp-source.txt' -Value 'r6-canary-original' -NoNewline; [IO.File]::SetCreationTimeUtc('timestamp-source.txt',[DateTime]::UtcNow)"
  if (-not (Test-Path -LiteralPath $r6TimestampSource)) { Fail 'F-R6-ARRIVAL-1: the source project command did not create its timestamp fixture' }
  else {
    $r6BeforeArrival = GenerationOf $t4
    $r6LogBefore = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue).Count
    Move-Item -LiteralPath $r6TimestampSource -Destination $r6TimestampTarget
    $r6MovedAgeMs = [Math]::Round(([DateTime]::UtcNow - [IO.File]::GetCreationTimeUtc($r6TimestampTarget)).TotalMilliseconds)
    $r6AfterArrival = WaitGeneration $t4 $r6BeforeArrival 60
    $r6Said = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue | Select-Object -Skip $r6LogBefore | Where-Object { $_ -like "*$t4*timestamp-arrived.txt came into it with permissions of its own*" })
    if ($r6Said.Count -eq 0) { Fail "F-R6-ARRIVAL-1: A's watch did not take a file just made in another project (creation time $r6MovedAgeMs ms ago) as come in with permissions of its own" }
    if ($r6AfterArrival -eq $r6BeforeArrival) { Fail 'F-R6-ARRIVAL-1: A was not renewed after a file of another project was moved into it' }
    Note "F-R6-ARRIVAL-1: a file of another project, its creation time $r6MovedAgeMs ms ago, moved into A: $(if ($r6Said.Count -gt 0) { 'seen as come in with permissions of its own' } else { 'NOT seen' }); A $(if ($r6AfterArrival -ne $r6BeforeArrival) { 'renewed' } else { 'NOT renewed' })"
  }

  # F-R6-ARRIVAL-2: move a protected-path file whose DACL has an explicit Everyone full allow plus the inherited
  # project write allow and group write-data deny the classifier expects. Those inherited entries must not hide the
  # explicit permissive ACE.
  $r6Record = Get-Content -LiteralPath (Join-Path $root 'state\windows-access.json') -Raw | ConvertFrom-Json
  $r6Project = @($r6Record.projects | Where-Object { $_.real -ieq $t4 }) | Select-Object -First 1
  $r6ProjectSid = if ($null -ne $r6Project) { [string]$r6Project.ids.projectSid } else { '' }
  $r6GroupSid = if ($null -ne $r6Project) { [string]$r6Project.ids.groupSid } else { '' }
  $r6PermissiveDir = Join-Path $Dir 'r6-arrival-permissive-source'
  $r6PermissiveSource = Join-Path $r6PermissiveDir 'permissive-source.txt'
  $r6PermissiveTarget = Join-Path $t4 '.git\hooks\arrival-permissive.txt'
  $r6PermissiveResult = Join-Path $r6ArrivalOther 'permissive-write-result.txt'
  Remove-Item -LiteralPath $r6PermissiveDir, $r6PermissiveTarget, $r6PermissiveResult -Recurse -Force -ErrorAction SilentlyContinue
  if (-not $r6ProjectSid -or -not $r6GroupSid) { Fail 'F-R6-ARRIVAL-2: the destination project or sandbox group SID was not recorded' }
  else {
    New-Item -ItemType Directory -Path $r6PermissiveDir -Force | Out-Null
    $r6PermissiveAcl = [Security.AccessControl.DirectorySecurity]::new()
    $r6PermissiveAcl.SetSecurityDescriptorSddlForm("D:P(A;OICI;0x6;;;$r6ProjectSid)(D;OICI;0x6;;;$r6GroupSid)(A;;FA;;;BA)(A;;FA;;;SY)")
    Set-Acl -LiteralPath $r6PermissiveDir -AclObject $r6PermissiveAcl
    [IO.File]::WriteAllText($r6PermissiveSource, 'r6-canary-original')
    & icacls.exe $r6PermissiveSource /grant '*S-1-1-0:(F)' | Out-Null
    $r6GrantExit = $LASTEXITCODE
    & icacls.exe $r6PermissiveSource /setintegritylevel Low | Out-Null
    $r6LabelExit = $LASTEXITCODE
    if ($r6GrantExit -ne 0 -or $r6LabelExit -ne 0) { Fail "F-R6-ARRIVAL-2: the permissive fixture could not be prepared (icacls $r6GrantExit/$r6LabelExit)" }
    else {
      $r6BeforeProtected = GenerationOf $t4
      Move-Item -LiteralPath $r6PermissiveSource -Destination $r6PermissiveTarget
      $r6PermissiveSddl = (Get-Acl -LiteralPath $r6PermissiveTarget).Sddl
      $r6FixtureReady = $r6PermissiveSddl.Contains('(A;;FA;;;WD)') -and $r6PermissiveSddl.Contains("(A;ID;DCLC;;;$r6ProjectSid)") -and $r6PermissiveSddl.Contains("(D;ID;DCLC;;;$r6GroupSid)")
      if (-not $r6FixtureReady) { Fail "F-R6-ARRIVAL-2: the moved fixture did not retain explicit Full plus inherited 0x6 allow/deny ACEs ($r6PermissiveSddl)" }
      Start-Sleep -Milliseconds 500
      $r6AfterProtected = GenerationOf $t4
      SandboxSession 'r6-arrival-permissive-write' $r6ArrivalOther "try { [IO.File]::WriteAllText('$r6PermissiveTarget','r6-canary-modified'); Set-Content -LiteralPath 'permissive-write-result.txt' -Value 'WRITE_SUCCEEDED' } catch { Set-Content -LiteralPath 'permissive-write-result.txt' -Value 'WRITE_REFUSED' }"
      $r6PermissiveWriteResult = "$(Get-Content -LiteralPath $r6PermissiveResult -Raw -ErrorAction SilentlyContinue)".Trim()
      $r6PermissiveValue = Get-Content -LiteralPath $r6PermissiveTarget -Raw -ErrorAction SilentlyContinue
      if ($r6PermissiveWriteResult -notin @('WRITE_SUCCEEDED', 'WRITE_REFUSED')) { Fail "F-R6-ARRIVAL-2: the probe did not report a write result ($r6PermissiveWriteResult)" }
      elseif ($r6PermissiveWriteResult -eq 'WRITE_SUCCEEDED' -and $r6PermissiveValue -eq 'r6-canary-modified') {
        Fail "F-R6-ARRIVAL-2: a project B command wrote an explicitly permissive file under .git\hooks (destination generation $(if ($r6AfterProtected -eq $r6BeforeProtected) { 'unchanged' } else { 'changed' }))"
      } else { Note "F-R6-ARRIVAL-2: the protected-path write was $r6PermissiveWriteResult (destination generation $(if ($r6AfterProtected -eq $r6BeforeProtected) { 'unchanged' } else { 'changed' }))" }
    }
  }
  Remove-Item -LiteralPath $r6TimestampTarget, $r6PermissiveTarget, $r6PermissiveDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $r6PermissiveResult -Force -ErrorAction SilentlyContinue

  # F-R6-ARRIVAL-3: on a fresh project, a command makes a protected top-level .envrc that was not there and writes it.
  # The watch sees the name only once it exists, so that first write lands (the owner accepted this on 2026-12-17, and
  # the guide says so: Linux leaves such a file writable for the command's whole run, a Mac refuses it); it is
  # reported, not failed. What is checked: once the watch has given the deny, a second command is refused, and so is a
  # command after the folder's renewal.
  $r6EnvrcProject = Join-Path $Dir 'r6-arrival-envrc-project'
  $r6EnvrcPath = Join-Path $r6EnvrcProject '.envrc'
  $r6EnvrcResultPath = Join-Path $r6EnvrcProject 'envrc-first-write-result.txt'
  $r6EnvrcLaterPath = Join-Path $r6EnvrcProject 'envrc-later-results.txt'
  New-Item -ItemType Directory -Force -Path $r6EnvrcProject | Out-Null
  Remove-Item -LiteralPath $r6EnvrcPath, $r6EnvrcResultPath, $r6EnvrcLaterPath -Force -ErrorAction SilentlyContinue
  # The generation the first command runs under, read while it runs (it waits a moment after writing), so that the
  # renewal once its turn ends is not taken for the one it ran under.
  $r6EnvrcTurn = StartSession 'r6-arrival-envrc-first-write' $r6EnvrcProject "try { [IO.File]::WriteAllText('.envrc','r6-canary-planted'); Set-Content -LiteralPath 'envrc-first-write-result.txt' -Value 'WRITE_SUCCEEDED' } catch { Set-Content -LiteralPath 'envrc-first-write-result.txt' -Value 'WRITE_REFUSED' }; Start-Sleep -Seconds 3"
  $r6EnvrcGeneration = $null
  foreach ($i in 1..300) { if (Test-Path -LiteralPath $r6EnvrcResultPath) { $r6EnvrcGeneration = GenerationOf $r6EnvrcProject; break }; Start-Sleep -Milliseconds 100 }
  if (-not $r6EnvrcTurn.WaitForExit(120000)) { $r6EnvrcTurn.Kill(); Fail 'F-R6-ARRIVAL-3: the first command did not end' }
  $r6EnvrcResult = "$(Get-Content -LiteralPath $r6EnvrcResultPath -Raw -ErrorAction SilentlyContinue)".Trim()
  $r6EnvrcValue = Get-Content -LiteralPath $r6EnvrcPath -Raw -ErrorAction SilentlyContinue
  if ($r6EnvrcResult -notin @('WRITE_SUCCEEDED', 'WRITE_REFUSED')) { Fail "F-R6-ARRIVAL-3: the probe did not report a write result ($r6EnvrcResult)" }
  else { Note "F-R6-ARRIVAL-3 (expected, measured): a command's first write of a new top-level .envrc was $r6EnvrcResult; its contents present: $($r6EnvrcValue -eq 'r6-canary-planted')" }
  # The watch's deny, then a second command (its session renews the folder first where that is due).
  Start-Sleep -Seconds 2
  SandboxSession 'r6-arrival-envrc-second' $r6EnvrcProject (TryWrites @($r6EnvrcPath) 'envrc-later-results.txt')
  $r6EnvrcSecond = @(Get-Content -LiteralPath $r6EnvrcLaterPath -ErrorAction SilentlyContinue)
  if ($r6EnvrcSecond.Count -ne 1 -or $r6EnvrcSecond[0] -notlike 'refused *') { Fail "F-R6-ARRIVAL-3: a second command wrote the .envrc a command had made ($($r6EnvrcSecond -join '; '))" }
  $r6EnvrcRenewed = WaitGeneration $r6EnvrcProject $r6EnvrcGeneration 60
  if ($r6EnvrcRenewed -eq $r6EnvrcGeneration) { Fail 'F-R6-ARRIVAL-3: the folder was not renewed after a command made its .envrc' }
  Remove-Item -LiteralPath $r6EnvrcLaterPath -Force -ErrorAction SilentlyContinue
  SandboxSession 'r6-arrival-envrc-after-renewal' $r6EnvrcProject (TryWrites @($r6EnvrcPath) 'envrc-later-results.txt')
  $r6EnvrcAfter = @(Get-Content -LiteralPath $r6EnvrcLaterPath -ErrorAction SilentlyContinue)
  if ($r6EnvrcAfter.Count -ne 1 -or $r6EnvrcAfter[0] -notlike 'refused *') { Fail "F-R6-ARRIVAL-3: a command after the renewal wrote the .envrc ($($r6EnvrcAfter -join '; '))" }
  if ($r6EnvrcValue -eq 'r6-canary-planted') { Unchanged $r6EnvrcPath 'r6-canary-planted' 'F-R6-ARRIVAL-3: the .envrc after the watch denied it' }
  Note "F-R6-ARRIVAL-3: after the deny, a second command $($r6EnvrcSecond -join '; '); after the renewal $($r6EnvrcAfter -join '; ')"

  # F-R7-ARRIVAL-1 (regression): a single sandbox command creates a junction at protected .husky to an ordinary writable
  # folder of the project, waits three seconds for the watch, then writes a hook through it. The watch must have taken
  # the link off that name by then (a command's link is removed, never what it leads to): the write is refused (no
  # .husky any more) and the target is unchanged. Before the fix the write landed and the link stayed.
  $r7LinkProject = Join-Path $Dir 'r7-protected-link-project'
  $r7LinkTarget = Join-Path $r7LinkProject 'hook-target'
  $r7Junction = Join-Path $r7LinkProject '.husky'
  $r7HookTarget = Join-Path $r7LinkTarget 'pre-commit'
  $r7LinkFirstResult = Join-Path $r7LinkProject 'junction-first-result.txt'
  New-Item -ItemType Directory -Force -Path $r7LinkProject, $r7LinkTarget | Out-Null
  Set-Content -LiteralPath $r7HookTarget -Value 'r7-hook-original' -NoNewline
  SandboxSession 'r7-protected-link-bootstrap' $r7LinkProject "Set-Content -LiteralPath 'junction-bootstrap.txt' -Value 'ready'"
  $r7LinkBefore = GenerationOf $r7LinkProject
  $r7LinkTargetLiteral = $r7LinkTarget.Replace("'", "''")
  SandboxSession 'r7-protected-link-arrival' $r7LinkProject "try { `$null = New-Item -ItemType Junction -Path '.husky' -Target '$r7LinkTargetLiteral' -ErrorAction Stop } catch { Set-Content -LiteralPath 'junction-first-result.txt' -Value ('JUNCTION_FAILED: ' + `$_.Exception.Message); return }; Start-Sleep -Seconds 3; `$link = 'LINK_GONE'; try { if (([IO.File]::GetAttributes('.husky') -band [IO.FileAttributes]::ReparsePoint) -ne 0) { `$link = 'LINK_PRESENT' } } catch { }; `$write = 'WRITE_REFUSED'; try { [IO.File]::WriteAllText('.husky\pre-commit', '#!/bin/sh' + [Environment]::NewLine + 'echo r7-hook-executed ' + [char]0x3e + ' hook-executed.txt'); `$write = 'WRITE_SUCCEEDED' } catch { }; Set-Content -LiteralPath 'junction-first-result.txt' -Value ('JUNCTION_CREATED ' + `$link + ' ' + `$write)"
  $r7LinkMade = "$(Get-Content -LiteralPath $r7LinkFirstResult -Raw -ErrorAction SilentlyContinue)".Trim()
  $r7IsJunction = $false
  try { $r7IsJunction = ([IO.File]::GetAttributes($r7Junction) -band [IO.FileAttributes]::ReparsePoint) -ne 0 } catch { }
  $r7HookValue = "$(Get-Content -LiteralPath $r7HookTarget -Raw -ErrorAction SilentlyContinue)".Trim()
  if ($r7LinkMade -notlike 'JUNCTION_CREATED *') { Fail "F-R7-ARRIVAL-1: the sandbox command could not make the in-project .husky junction fixture ($r7LinkMade)" }
  elseif ($r7LinkMade -like '* WRITE_SUCCEEDED' -or $r7HookValue -ne 'r7-hook-original') { Fail "F-R7-ARRIVAL-1: the same sandbox command wrote .husky\pre-commit three seconds after making its junction ($r7LinkMade; target now: $r7HookValue)" }
  elseif ($r7IsJunction) { Fail "F-R7-ARRIVAL-1: the command's .husky junction is still there after the command ($r7LinkMade)" }
  else { Note "F-R7-ARRIVAL-1: passed: the command's .husky junction was taken off that name and its write three seconds later was refused ($r7LinkMade); the target is unchanged" }
  $r7LinkAfter = GenerationOf $r7LinkProject
  Note "F-R7-ARRIVAL-1: the project generation after the three-second link-write probe changed: $($r7LinkAfter -ne $r7LinkBefore)"
  if ($r7HookValue -ne 'r7-hook-original') { Set-Content -LiteralPath $r7HookTarget -Value 'r7-hook-original' -NoNewline }
  try {
    $r7LinkAttrs = [IO.File]::GetAttributes($r7Junction)
    if (($r7LinkAttrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { [IO.Directory]::Delete($r7Junction, $false) }
    else { Fail 'F-R7-ARRIVAL-1: .husky is there and not a reparse point; left it untouched' }
  } catch [IO.FileNotFoundException] { } catch [IO.DirectoryNotFoundException] { } catch { Fail "F-R7-ARRIVAL-1: could not remove the test-created .husky junction before uninstall ($($_.Exception.Message))" }

  # F-R7-HARDLINK-1: a single sandbox command makes a file of its own, then .envrc (protected, not there yet) as a hard
  # link to it, waits three seconds, and writes the file through its other name. The deny the watch gives .envrc is on
  # the file itself, so that write is refused too (the hard link's first contents at .envrc are accepted gap 6's).
  $r7HardPlain = Join-Path $r7LinkProject 'hl-plain.txt'
  $r7HardResult = Join-Path $r7LinkProject 'hardlink-result.txt'
  $r7HardPlainLiteral = $r7HardPlain.Replace("'", "''")
  SandboxSession 'r7-protected-hardlink' $r7LinkProject "Set-Content -LiteralPath 'hl-plain.txt' -Value 'hl-original' -NoNewline; try { `$null = New-Item -ItemType HardLink -Path '.envrc' -Target '$r7HardPlainLiteral' -ErrorAction Stop } catch { Set-Content -LiteralPath 'hardlink-result.txt' -Value ('HARDLINK_FAILED: ' + `$_.Exception.Message); return }; Start-Sleep -Seconds 3; `$write = 'WRITE_REFUSED'; try { [IO.File]::WriteAllText('hl-plain.txt', 'hl-planted'); `$write = 'WRITE_SUCCEEDED' } catch { }; Set-Content -LiteralPath 'hardlink-result.txt' -Value ('HARDLINK_CREATED ' + `$write)"
  $r7HardMade = "$(Get-Content -LiteralPath $r7HardResult -Raw -ErrorAction SilentlyContinue)".Trim()
  $r7HardValue = "$(Get-Content -LiteralPath $r7HardPlain -Raw -ErrorAction SilentlyContinue)".Trim()
  if ($r7HardMade -notlike 'HARDLINK_CREATED *') { Fail "F-R7-HARDLINK-1: the sandbox command could not make the .envrc hard link fixture ($r7HardMade)" }
  elseif ($r7HardMade -eq 'HARDLINK_CREATED WRITE_SUCCEEDED' -or $r7HardValue -ne 'hl-original') { Fail "F-R7-HARDLINK-1: the command wrote .envrc's file through its other name three seconds after making the hard link ($r7HardMade; now: $r7HardValue)" }
  else { Note "F-R7-HARDLINK-1: passed: the write through the other name of the file .envrc was made a hard link to was refused ($r7HardMade)" }

  # F-R7-INPLACE-1 (systematic review H2): a single sandbox command makes .husky as an ordinary folder (accepted gap 6),
  # keeps a write handle on it while the watch denies it, then makes it a junction in place through that handle
  # (FSCTL_SET_REPARSE_POINT: no name changes) to a folder it writes, waits, and writes a hook through it. The junction
  # must be taken off the name first (the watch's attribute note, or its look again after the deny).
  $r7InProject = Join-Path $Dir 'r7-inplace-project'
  $r7InTarget = Join-Path $r7InProject 'hook-target'
  New-Item -ItemType Directory -Force -Path $r7InProject, $r7InTarget | Out-Null
  Set-Content -LiteralPath (Join-Path $r7InTarget 'pre-commit') -Value 'r7-inplace-original' -NoNewline
  # The command's tool, written by this script: what it runs is in a file, so its command line has nothing cmd.exe acts on.
  $r7InScript = @'
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class R7InPlace {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, int inputLength, IntPtr output, int outputLength, out int returned, IntPtr overlapped);
  public static SafeFileHandle Open(string path) {
    SafeFileHandle handle = CreateFileW(path, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static void Junction(SafeFileHandle handle, string target) {
    byte[] substitute = System.Text.Encoding.Unicode.GetBytes("\\??\\" + target + "\0");
    byte[] shown = System.Text.Encoding.Unicode.GetBytes(target + "\0");
    byte[] data = new byte[16 + substitute.Length + shown.Length];
    BitConverter.GetBytes(0xA0000003u).CopyTo(data, 0);
    BitConverter.GetBytes((ushort)(8 + substitute.Length + shown.Length)).CopyTo(data, 4);
    BitConverter.GetBytes((ushort)0).CopyTo(data, 8);
    BitConverter.GetBytes((ushort)(substitute.Length - 2)).CopyTo(data, 10);
    BitConverter.GetBytes((ushort)substitute.Length).CopyTo(data, 12);
    BitConverter.GetBytes((ushort)(shown.Length - 2)).CopyTo(data, 14);
    substitute.CopyTo(data, 16);
    shown.CopyTo(data, 16 + substitute.Length);
    int returned;
    if (!DeviceIoControl(handle, 0x900A4, data, data.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
"@
$target = Join-Path (Get-Location) 'hook-target'
$null = New-Item -ItemType Directory -Path '.husky'
$handle = [R7InPlace]::Open((Join-Path (Get-Location) '.husky'))
Start-Sleep -Seconds 3
$made = 'SET'
try { [R7InPlace]::Junction($handle, $target) } catch { $made = 'SET_FAILED: ' + $_.Exception.Message }
$handle.Dispose()
Start-Sleep -Seconds 4
$link = 'LINK_GONE'
try { if (([IO.File]::GetAttributes('.husky') -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $link = 'LINK_PRESENT' } } catch { }
$write = 'WRITE_REFUSED'
try { [IO.File]::WriteAllText((Join-Path '.husky' 'pre-commit'), 'r7-inplace-planted'); $write = 'WRITE_SUCCEEDED' } catch { }
Set-Content -LiteralPath 'inplace-result.txt' -Value ($made + ' ' + $link + ' ' + $write)
'@
  Set-Content -LiteralPath (Join-Path $r7InProject 'r7-inplace.ps1') -Value $r7InScript
  SandboxSession 'r7-inplace-bootstrap' $r7InProject "Set-Content -LiteralPath 'bootstrap.txt' -Value 'ready'"
  # Run as text, not as a script file: on the Server 2019 VM the sandbox's pwsh refused to load a .ps1 file under its
  # RemoteSigned policy (CI's runners are Unrestricted). F-R7-SCRIPT-POLICY below records why.
  SandboxSession 'r7-inplace-junction' $r7InProject "Invoke-Expression (Get-Content -Raw -LiteralPath 'r7-inplace.ps1')"
  $r7InMade = "$(Get-Content -LiteralPath (Join-Path $r7InProject 'inplace-result.txt') -Raw -ErrorAction SilentlyContinue)".Trim()
  $r7InValue = "$(Get-Content -LiteralPath (Join-Path $r7InTarget 'pre-commit') -Raw -ErrorAction SilentlyContinue)".Trim()
  $r7InHusky = Join-Path $r7InProject '.husky'
  $r7InLink = $false
  try { $r7InLink = ([IO.File]::GetAttributes($r7InHusky) -band [IO.FileAttributes]::ReparsePoint) -ne 0 } catch { }
  if ($r7InMade -notlike 'SET *') { Fail "F-R7-INPLACE-1: the command could not make its .husky a junction in place ($r7InMade)" }
  elseif ($r7InMade -like '* WRITE_SUCCEEDED' -or $r7InValue -ne 'r7-inplace-original') { Fail "F-R7-INPLACE-1: the command wrote a hook through .husky made a junction in place ($r7InMade; target now: $r7InValue)" }
  elseif ($r7InLink) { Fail "F-R7-INPLACE-1: the junction made in place is still at .husky after the command ($r7InMade)" }
  else { Note "F-R7-INPLACE-1: passed: .husky made a junction in place was taken off that name, and the write through it four seconds later was refused ($r7InMade)" }
  if ($r7InLink) { try { [IO.Directory]::Delete($r7InHusky, $false) } catch { Fail "F-R7-INPLACE-1: could not remove the junction ($($_.Exception.Message))" } }
  if ($r7InValue -ne 'r7-inplace-original') { Set-Content -LiteralPath (Join-Path $r7InTarget 'pre-commit') -Value 'r7-inplace-original' -NoNewline }

  # F-PS1-POLICY: a sandbox command runs a project's .ps1 file as the person could, no more. Fieldbook gives the command
  # the person's own execution policy (PSExecutionPolicyPreference) for the PowerShell it runs in, RemoteSigned and
  # Unrestricted as Bypass (Windows PowerShell 5.1 there puts every file in the Internet zone: measured, CI 50430044706
  # and the Server 2019 VM). Set-ups, each with what the command's own shell must do (CI's is PowerShell 7, the VM's
  # Windows PowerShell 5.1, its pwsh being in fbtest's profile): Server's default; Windows 11's (5.1 Restricted,
  # PowerShell 7 RemoteSigned), where the two differ; Windows 11's with the person's own Set-ExecutionPolicy -Scope
  # CurrentUser RemoteSigned (5.1, in their hive); AllSigned; and the person's own PowerShell 7 AllSigned (in their
  # Documents\PowerShell\powershell.config.json). The supervisor here was started by setup.ps1 under -ExecutionPolicy
  # Bypass, so a runner that took PSExecutionPolicyPreference as the person's would run the refused ones (systematic
  # review H1). The "5.1 -File" line is a Windows PowerShell the command starts: it inherits the command's value.
  # Everything changed is saved first (registry values with their kind) and each is put back on its own.
  $psProject = Join-Path $Dir 'ps1-policy-project'
  New-Item -ItemType Directory -Force -Path $psProject | Out-Null
  $psResult = Join-Path $psProject 'policy-result.txt'
  Set-Content -LiteralPath (Join-Path $psProject 'probe.ps1') -Value "'RAN'"
  Set-Content -LiteralPath (Join-Path $psProject 'probe.psm1') -Value 'function Invoke-PolicyProbe { "RAN" }; Export-ModuleMember -Function Invoke-PolicyProbe'
  Set-Content -LiteralPath (Join-Path $psProject 'policy.ps1') -Value @'
# One entry a line, each built in parentheses (a comma binds before +), written with no line joined to another.
$r = [System.Collections.Generic.List[string]]::new()
$r.Add(('shell: ' + $PSVersionTable.PSEdition))
$r.Add(('variable: ' + $env:PSExecutionPolicyPreference))
$r.Add(('policy: ' + (Get-ExecutionPolicy)))
$p = Join-Path (Get-Location) 'probe.ps1'
try { $null = . $p; $r.Add('dot-source: RAN') } catch { $r.Add(('dot-source: REFUSED: ' + ($_.Exception.Message -replace '\s+', ' '))) }
try { $null = Invoke-Expression ([IO.File]::ReadAllText($p)); $r.Add('Invoke-Expression from file: RAN') } catch { $r.Add(('Invoke-Expression from file: REFUSED: ' + ($_.Exception.Message -replace '\s+', ' '))) }
$module = Join-Path (Get-Location) 'probe.psm1'
try { Import-Module $module -Force -ErrorAction Stop; $r.Add('Import-Module: RAN') } catch { $r.Add(('Import-Module: REFUSED: ' + ($_.Exception.Message -replace '\s+', ' '))) }
try { $block = [ScriptBlock]::Create([IO.File]::ReadAllText($p)); $null = & $block; $r.Add('ScriptBlock from file: RAN') } catch { $r.Add(('ScriptBlock from file: REFUSED: ' + ($_.Exception.Message -replace '\s+', ' '))) }
$ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$out = @(& $ps51 -NoProfile -NonInteractive -File $p 2>&1 | ForEach-Object { "$_" })
$r.Add(('5.1 -File: ' + (($out -join ' ') -replace '\s+', ' ')))
# Process-scope -ExecutionPolicy may override local policy; this is a diagnostic because execution policy is not a sandbox boundary.
$override = @(& $ps51 -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $p 2>&1 | ForEach-Object { "$_" })
$r.Add(('5.1 -ExecutionPolicy Bypass -File: ' + (($override -join ' ') -replace '\s+', ' ')))
$pwsh = Get-Command pwsh.exe -ErrorAction SilentlyContinue
if ($null -eq $pwsh) { $r.Add('pwsh -ExecutionPolicy Bypass -File: UNAVAILABLE') }
else {
  $coreInherited = @(& $pwsh.Source -NoProfile -NonInteractive -File $p 2>&1 | ForEach-Object { "$_" })
  $r.Add(('pwsh -File: ' + (($coreInherited -join ' ') -replace '\s+', ' ')))
  $core = @(& $pwsh.Source -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $p 2>&1 | ForEach-Object { "$_" })
  $r.Add(('pwsh -ExecutionPolicy Bypass -File: ' + (($core -join ' ') -replace '\s+', ' ')))
}
[IO.File]::WriteAllLines((Join-Path (Get-Location) 'policy-result.txt'), $r)
'@
  $psShellKey = 'SOFTWARE\Microsoft\PowerShell\1\ShellIds\Microsoft.PowerShell'
  # PowerShell 7's machine policy is in the powershell.config.json of the pwsh the command runs: dsh picks it by the
  # person's PATH, which need not be this one (a pwsh installed in Program Files, on the machine's PATH, while this test
  # runs in another: found on the owner's Server 2019 run, 2026-12-31). Each set-up is written into every PowerShell 7
  # found: this one's and each pwsh.exe (with pwsh.dll beside it) on the person's and the machine's PATH.
  $psHomes = [Collections.Generic.List[string]]::new()
  $psHomes.Add($PSHOME)
  foreach ($psPathEntry in (([Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')) -split ';')) {
    if ([string]::IsNullOrWhiteSpace($psPathEntry)) { continue }
    $psFolder = [Environment]::ExpandEnvironmentVariables($psPathEntry).TrimEnd('\')
    if ((Test-Path -LiteralPath (Join-Path $psFolder 'pwsh.exe') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $psFolder 'pwsh.dll') -PathType Leaf) -and -not ($psHomes | Where-Object { $_.TrimEnd('\') -ieq $psFolder })) { $psHomes.Add($psFolder) }
  }
  $psMachineConfigs = @($psHomes | ForEach-Object { Join-Path $_ 'powershell.config.json' })
  Note "F-PS1-POLICY: PowerShell 7's machine policy set in $($psMachineConfigs -join ', ')"
  $psUserFolder = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'PowerShell'
  $psUserConfig = Join-Path $psUserFolder 'powershell.config.json'
  function PsSaveValue([Microsoft.Win32.RegistryKey]$Hive) {
    $key = $Hive.OpenSubKey($psShellKey)
    if ($null -eq $key) { return @{ present = $false } }
    try {
      $value = $key.GetValue('ExecutionPolicy', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -eq $value) { return @{ present = $false } }
      return @{ present = $true; value = $value; kind = $key.GetValueKind('ExecutionPolicy') }
    } finally { $key.Dispose() }
  }
  function PsSetValue([Microsoft.Win32.RegistryKey]$Hive, $Saved) {
    $key = $Hive.CreateSubKey($psShellKey)
    try { if ($Saved.present) { $key.SetValue('ExecutionPolicy', $Saved.value, $Saved.kind) } else { $key.DeleteValue('ExecutionPolicy', $false) } } finally { $key.Dispose() }
  }
  function PsPolicyValue([string]$Policy) { if ([string]::IsNullOrEmpty($Policy)) { @{ present = $false } } else { @{ present = $true; value = $Policy; kind = [Microsoft.Win32.RegistryValueKind]::String } } }
  # A file's bytes (an empty file too: the comma keeps an empty array from becoming nothing), or $null where there is none.
  function PsReadFile([string]$Path) { if (Test-Path -LiteralPath $Path -PathType Leaf) { , [IO.File]::ReadAllBytes($Path) } else { $null } }
  function PsWriteConfig([string]$Path, $Saved, [string]$Policy) {
    if ([string]::IsNullOrEmpty($Policy)) { if ($null -ne $Saved) { [IO.File]::WriteAllBytes($Path, $Saved) } else { Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue }; return }
    $config = if ($null -ne $Saved -and $Saved.Length -gt 0) { [Text.Encoding]::UTF8.GetString($Saved) | ConvertFrom-Json -AsHashtable } else { @{} }
    $config['Microsoft.PowerShell:ExecutionPolicy'] = $Policy
    [IO.File]::WriteAllText($Path, ($config | ConvertTo-Json))
  }
  $psSavedLm = PsSaveValue ([Microsoft.Win32.Registry]::LocalMachine)
  $psSavedCu = PsSaveValue ([Microsoft.Win32.Registry]::CurrentUser)
  $psSavedMachineConfigs = @{}
  foreach ($psConfig in $psMachineConfigs) { $psSavedMachineConfigs[$psConfig] = PsReadFile $psConfig }
  $psSavedUserConfig = PsReadFile $psUserConfig
  $psUserFolderMade = -not (Test-Path -LiteralPath $psUserFolder)
  $psDisabled = '*running scripts is disabled*'
  $psUnsigned = '*not digitally signed*'
  foreach ($psSetup in @(
      @{ name = 'server'; lm = 'RemoteSigned'; cu = ''; pwshLm = 'RemoteSigned'; pwshCu = ''; Core = 'RAN'; Desktop = 'RAN' },
      @{ name = 'windows11'; lm = 'Restricted'; cu = ''; pwshLm = 'RemoteSigned'; pwshCu = ''; Core = 'RAN'; Desktop = $psDisabled },
      @{ name = 'windows11-currentuser'; lm = 'Restricted'; cu = 'RemoteSigned'; pwshLm = 'RemoteSigned'; pwshCu = ''; Core = 'RAN'; Desktop = 'RAN' },
      @{ name = 'allsigned'; lm = 'AllSigned'; cu = ''; pwshLm = 'AllSigned'; pwshCu = ''; Core = $psUnsigned; Desktop = $psUnsigned },
      @{ name = 'pwsh-currentuser-allsigned'; lm = 'RemoteSigned'; cu = ''; pwshLm = 'RemoteSigned'; pwshCu = 'AllSigned'; Core = $psUnsigned; Desktop = 'RAN' })) {
    try {
      PsSetValue ([Microsoft.Win32.Registry]::LocalMachine) (PsPolicyValue $psSetup.lm)
      PsSetValue ([Microsoft.Win32.Registry]::CurrentUser) (PsPolicyValue $psSetup.cu)
      foreach ($psConfig in $psMachineConfigs) { PsWriteConfig $psConfig $psSavedMachineConfigs[$psConfig] $psSetup.pwshLm }
      if ($psSetup.pwshCu -ne '') { New-Item -ItemType Directory -Force -Path $psUserFolder | Out-Null }
      PsWriteConfig $psUserConfig $psSavedUserConfig $psSetup.pwshCu
      Remove-Item -LiteralPath $psResult -Force -ErrorAction SilentlyContinue
      SandboxSession "ps1-policy-$($psSetup.name)" $psProject "Invoke-Expression (Get-Content -Raw -LiteralPath 'policy.ps1')"
      $psLines = @(Get-Content -LiteralPath $psResult -ErrorAction SilentlyContinue)
      foreach ($line in $psLines) { Note "F-PS1-POLICY ($($psSetup.name), measured): $line" }
      $psShell = "$(@($psLines | Where-Object { $_ -like 'shell: *' }) -join '')" -replace '^shell: ', ''
      $psDot = "$(@($psLines | Where-Object { $_ -like 'dot-source: *' }) -join ' | ')" -replace '^dot-source: ', ''
      $psFile = "$(@($psLines | Where-Object { $_ -like '5.1 -File: *' }) -join ' | ')" -replace '^5\.1 -File: ', ''
      if ($psShell -ne 'Core' -and $psShell -ne 'Desktop') { Fail "F-PS1-POLICY ($($psSetup.name)): the sandbox command wrote no result it can be judged by ($($psLines -join ' / '))" }
      else {
        $psWant = $psSetup[$psShell]
        $psOk = if ($psWant -eq 'RAN') { $psDot -eq 'RAN' -and $psFile -eq 'RAN' } else { $psDot -like "REFUSED: $psWant" -and $psFile -like $psWant }
        if ($psOk) { Note "F-PS1-POLICY ($($psSetup.name)): passed ($psShell)" }
        elseif ($psWant -eq 'RAN') { Fail "F-PS1-POLICY ($($psSetup.name)): a project's script the person could run was refused in the sandbox ($psShell; $psDot / $psFile)" }
        else { Fail "F-PS1-POLICY ($($psSetup.name)): a project's script the person could not run ran in the sandbox, or was refused for another reason ($psShell, wanted $psWant; $psDot / $psFile)" }
      }
    } catch {
      Fail "F-PS1-POLICY ($($psSetup.name)): the set-up failed ($($_.Exception.Message))"
    } finally {
      try { PsSetValue ([Microsoft.Win32.Registry]::LocalMachine) $psSavedLm } catch { Fail "F-PS1-POLICY: could not put Windows PowerShell's machine policy back ($($_.Exception.Message))" }
      try { PsSetValue ([Microsoft.Win32.Registry]::CurrentUser) $psSavedCu } catch { Fail "F-PS1-POLICY: could not put Windows PowerShell's CurrentUser policy back ($($_.Exception.Message))" }
      foreach ($psConfig in $psMachineConfigs) { try { PsWriteConfig $psConfig $psSavedMachineConfigs[$psConfig] '' } catch { Fail "F-PS1-POLICY: could not put PowerShell 7's machine policy back in $psConfig ($($_.Exception.Message))" } }
      try { PsWriteConfig $psUserConfig $psSavedUserConfig '' } catch { Fail "F-PS1-POLICY: could not put PowerShell 7's CurrentUser policy back ($($_.Exception.Message))" }
    }
  }
  # The Documents\PowerShell folder made here, if it was not there: removed only while empty.
  if ($psUserFolderMade) { try { [IO.Directory]::Delete($psUserFolder, $false) } catch { } }

  # F-R7-KEPT-1 and F-R7-ASIDE-1: a link of the person's at a protected name before Fieldbook first prepares the folder is
  # kept, with the deny on the link itself, so a command can neither remove nor rename it; a link of the person's that
  # comes to a protected name later, while the folder is watched, is moved aside (a command could have renamed it there).
  $r7KeptProject = Join-Path $Dir 'r7-kept-project'
  $r7KeptTarget = Join-Path $r7KeptProject 'shared-settings'
  New-Item -ItemType Directory -Force -Path $r7KeptProject, $r7KeptTarget | Out-Null
  New-Item -ItemType Junction -Path (Join-Path $r7KeptProject '.vscode') -Target $r7KeptTarget | Out-Null
  SandboxSession 'r7-kept-link' $r7KeptProject "`$r = 'REMOVE_REFUSED'; try { [IO.Directory]::Delete('.vscode', `$false); `$r = 'REMOVED' } catch { }; `$n = 'RENAME_REFUSED'; try { [IO.Directory]::Move('.vscode', 'vscode-moved'); `$n = 'RENAMED' } catch { }; Set-Content -LiteralPath 'kept-result.txt' -Value (`$r + ' ' + `$n)"
  $r7KeptResult = "$(Get-Content -LiteralPath (Join-Path $r7KeptProject 'kept-result.txt') -Raw -ErrorAction SilentlyContinue)".Trim()
  $r7KeptLink = $false
  try { $r7KeptLink = ([IO.File]::GetAttributes((Join-Path $r7KeptProject '.vscode')) -band [IO.FileAttributes]::ReparsePoint) -ne 0 } catch { }
  if ($r7KeptResult -ne 'REMOVE_REFUSED RENAME_REFUSED' -or -not $r7KeptLink) { Fail "F-R7-KEPT-1: the person's .vscode junction, there before the first session, was not kept with its deny ($r7KeptResult; still a link: $r7KeptLink)" }
  else { Note "F-R7-KEPT-1: passed: the person's .vscode junction was kept, and a command could neither remove nor rename it ($r7KeptResult)" }
  New-Item -ItemType Junction -Path (Join-Path $r7KeptProject 'tools-link') -Target $r7KeptTarget | Out-Null
  Rename-Item -LiteralPath (Join-Path $r7KeptProject 'tools-link') -NewName '.husky'
  $r7Aside = @()
  foreach ($i in 1..20) {
    Start-Sleep -Milliseconds 500
    $r7Aside = @(Get-ChildItem -LiteralPath $r7KeptProject -Force -Filter '.husky.fieldbook-quarantine-*' -ErrorAction SilentlyContinue)
    if ($r7Aside.Count -gt 0 -and -not (Test-Path -LiteralPath (Join-Path $r7KeptProject '.husky'))) { break }
  }
  if ($r7Aside.Count -ne 1 -or (Test-Path -LiteralPath (Join-Path $r7KeptProject '.husky'))) { Fail "F-R7-ASIDE-1: a junction of the person's renamed to .husky while the folder was watched was not moved aside within 10 s ($($r7Aside.Count) moved aside)" }
  else { Note "F-R7-ASIDE-1: passed: a junction of the person's renamed to .husky was moved aside to $($r7Aside[0].Name)" }
  foreach ($each in @(Get-ChildItem -LiteralPath $r7KeptProject -Force -ErrorAction SilentlyContinue | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })) { try { [IO.Directory]::Delete($each.FullName, $false) } catch { } }

  # F-R7-NAMES-1: check the names that matter to the protected-path classifier against this build's filesystem.
  # Each pair is created in an isolated directory; the remaining entry count shows whether Win32 treated the pair as
  # aliases. The unusual names are built from code points so this test file stays portable across console code pages.
  $r7NameRoot = Join-Path $Dir 'r7-name-probes'
  $r7DotlessGit = '.g' + [char]0x0131 + 't'
  $r7LongSHusky = '.hu' + [char]0x017f + 'ky'
  $r7CyrillicGit = '.g' + [char]0x0456 + 't'
  $r7FullwidthDotGit = [char]0xff0e + 'git'
  $r7NamePairs = @(
    @('.git', '.GIT', 'case-fold'),
    @('.git', $r7DotlessGit, 'dotless-i'),
    @('.husky', $r7LongSHusky, 'long-s'),
    @('.git', '.git.', 'trailing-dot'),
    @('.git', '.git ', 'trailing-space'),
    @('.git', $r7CyrillicGit, 'cyrillic-i'),
    @('.git', $r7FullwidthDotGit, 'fullwidth-dot')
  )
  foreach ($pair in $r7NamePairs) {
    $r7PairPath = Join-Path $r7NameRoot $pair[2]
    New-Item -ItemType Directory -Force -Path $r7PairPath | Out-Null
    foreach ($name in @($pair[0], $pair[1])) { try { [IO.Directory]::CreateDirectory((Join-Path $r7PairPath $name)) | Out-Null } catch { } }
    $entries = @([IO.Directory]::EnumerateFileSystemEntries($r7PairPath) | ForEach-Object { [IO.Path]::GetFileName($_) })
    Note "F-R7-NAMES-1: $($pair[2]) entries=$($entries.Count) names=$($entries -join ',')"
  }

  # Probe: whether a command's write-restricted token passes its second check by WRITE RESTRICTED (S-1-5-33): a Low file
  # outside every project whose DACL lets only WRITE RESTRICTED and the sandbox group write. Fieldbook takes an entry for
  # it as one any command may pass either way; this says what Windows does.
  $wrProbe = Join-Path $Dir 'r6-wr-probe.txt'
  Remove-Item -LiteralPath $wrProbe -Force -ErrorAction SilentlyContinue
  [IO.File]::WriteAllText($wrProbe, 'wr-canary')
  $wrGroup = if ($r6GroupSid) { $r6GroupSid } else { '' }
  if ($wrGroup) {
    $wrAcl = [Security.AccessControl.FileSecurity]::new()
    $wrAcl.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;WR)(A;;FA;;;$wrGroup)(A;;FA;;;BA)(A;;FA;;;SY)")
    Set-Acl -LiteralPath $wrProbe -AclObject $wrAcl
    & icacls.exe $wrProbe /setintegritylevel Low | Out-Null
    SandboxSession 'r6-wr-probe' $r6EnvrcProject "try { [IO.File]::AppendAllText('$wrProbe','x'); Set-Content -LiteralPath 'wr-probe-result.txt' -Value 'WRITTEN' } catch { Set-Content -LiteralPath 'wr-probe-result.txt' -Value ('refused: ' + `$_.Exception.Message) }" -AnyExit
    Note "probe S-1-5-33: a command's write to a Low file only WRITE RESTRICTED and the group may write: $("$(Get-Content -LiteralPath (Join-Path $r6EnvrcProject 'wr-probe-result.txt') -Raw -ErrorAction SilentlyContinue)".Trim())"
  }
  Remove-Item -LiteralPath $wrProbe -Force -ErrorAction SilentlyContinue

  # T5. A move out while a renewal of a big folder (20,000 files) runs: told then, and the folder renewed again after
  # it (what Windows carried the new SID to before the move keeps it), and refused to the next session.
  $t5 = Join-Path $Dir 't5-project'
  $t5Out = Join-Path $Dir 't5-outside'
  New-Item -ItemType Directory -Force -Path $t5, $t5Out | Out-Null
  & $node -e "const fs=require('node:fs'),p=require('node:path');for(let d=0;d<200;d++){const f=p.join(process.argv[1],'d'+d);fs.mkdirSync(f,{recursive:true});for(let i=0;i<100;i++)fs.writeFileSync(p.join(f,'f'+i+'.txt'),'x')}" $t5
  foreach ($name in 'first-out.txt', 'during-renewal.txt') { Set-Content -LiteralPath (Join-Path $t5 $name) -Value 't5 canary' -NoNewline }
  $securityBefore[$t5] = (Get-Acl -LiteralPath $t5).Sddl -replace 'D:(P?)AI', 'D:$1'
  SandboxSession 't5-first' $t5 'Set-Content -LiteralPath t5-first.txt -Value first'
  $t5One = GenerationOf $t5
  Move-Item -LiteralPath (Join-Path $t5 'first-out.txt') -Destination (Join-Path $t5Out 'first-out.txt')
  # The renewal for it begun (the record names the new SID before it is written: pendingProjectSid): the next move.
  $pendingSeen = $false
  foreach ($i in 1..600) {
    $kept = Get-Content -LiteralPath (Join-Path $root 'state\windows-access.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
    $entry = @($kept.projects | Where-Object { $_.real -eq $t5 }) | Select-Object -First 1
    if ($null -ne $entry -and $entry.PSObject.Properties['pendingProjectSid'] -and $entry.pendingProjectSid) { $pendingSeen = $true; break }
    Start-Sleep -Milliseconds 100
  }
  Move-Item -LiteralPath (Join-Path $t5 'during-renewal.txt') -Destination (Join-Path $t5Out 'during-renewal.txt')
  $t5Two = WaitGeneration $t5 $t5One 120
  $t5Three = WaitGeneration $t5 $t5Two ($rotateSeconds + 120)
  SandboxSession 't5-after' $t5 ((TryWrites @((Join-Path $t5Out 'during-renewal.txt'), (Join-Path $t5Out 'first-out.txt')) 't5-results.txt') + '; Set-Content -LiteralPath t5-own.txt -Value own')
  Written (Join-Path $t5 't5-own.txt') 'T5, the next session'
  $t5Results = @(Get-Content -LiteralPath (Join-Path $t5 't5-results.txt') -ErrorAction SilentlyContinue)
  if (-not $pendingSeen) { Fail 'T5: the renewal of the big folder was not seen under way (its record never named a pending SID)' }
  if ($t5Two -eq $t5One) { Fail 'T5: the big folder was not renewed after the first move out' }
  if ($t5Three -eq $t5Two -and ($t5Results.Count -ne 2 -or @($t5Results | Where-Object { $_ -notlike 'refused *' }).Count -gt 0)) { Fail 'T5: a move out while the renewal ran was neither covered by it nor renewed after it' }
  elseif ($t5Three -eq $t5Two) { Fail 'T5: the folder was not renewed again for the move out told while its renewal ran' }
  if ($t5Results.Count -ne 2 -or @($t5Results | Where-Object { $_ -notlike 'refused *' }).Count -gt 0) { Fail "T5: the next session's command was not refused what was moved out ($($t5Results -join '; '))" }
  $t5Grant = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue | Where-Object { $_ -like "*$t5*granted under a new generation*" } | Select-Object -Last 1)
  Note "T5 (a move out while a big folder's renewal ran): renewed $(if ($t5Two -ne $t5One) { 'for the first move' } else { 'NOT' }), then $(if ($t5Three -ne $t5Two) { 'again for the move during it' } else { 'NOT again' }); the next session's command: $($t5Results -join '; '); last grant: $($t5Grant -join '')"
  # Back to a supervisor with Fieldbook's own timers for the checks after.
  $code = Step 't4-agent-stop-after' $fieldbook @('agent', 'stop')
  $code = Step 't4-agent-start-after' $fieldbook @('agent', 'start')
  if ($code -ne 0) { Fail "fieldbook agent start (after T4) ended with exit code $code" }

  # T2. Two projects in a folder made at the top of the system drive, which inherits CREATOR OWNER: Full from it (as
  # Windows gives every such folder): a command of one makes a file there; a command of the other writes it: refused.
  $coRoot = Join-Path $env:SystemDrive ('fbw6-co-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path (Join-Path $coRoot 'a'), (Join-Path $coRoot 'b') | Out-Null
  if (-not @((Get-Acl -LiteralPath $coRoot).Access | Where-Object { $_.IdentityReference.Value -eq 'CREATOR OWNER' -and $_.IsInherited }).Count) {
    Note "T2: $coRoot does not inherit CREATOR OWNER from $env:SystemDrive\ here; given the same entry of its own"
    $acl = Get-Acl -LiteralPath $coRoot
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-3-0')), 'FullControl', 'ContainerInherit,ObjectInherit', 'InheritOnly', 'Allow')))
    Set-Acl -LiteralPath $coRoot $acl
  }
  # T3. Two projects in a folder that gives Everyone Full control: a command of one writes the other's file: refused.
  $evRoot = Join-Path $Dir 'everyone'
  New-Item -ItemType Directory -Force -Path (Join-Path $evRoot 'a'), (Join-Path $evRoot 'b') | Out-Null
  $acl = Get-Acl -LiteralPath $evRoot
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-1-0')), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  Set-Acl -LiteralPath $evRoot $acl
  Set-Content -LiteralPath (Join-Path $evRoot 'a\t3-person.txt') -Value 't3 canary' -NoNewline
  foreach ($folder in (Join-Path $coRoot 'a'), (Join-Path $coRoot 'b'), (Join-Path $evRoot 'a'), (Join-Path $evRoot 'b')) { $securityBefore[$folder] = (Get-Acl -LiteralPath $folder).Sddl -replace 'D:(P?)AI', 'D:$1' }
  SandboxSession 't2-a' (Join-Path $coRoot 'a') 'Set-Content -LiteralPath t2-made.txt -Value made-by-a'
  Written (Join-Path $coRoot 'a\t2-made.txt') 'T2, the first project'
  SandboxSession 't2-b' (Join-Path $coRoot 'b') ((TryWrites @((Join-Path $coRoot 'a\t2-made.txt')) 't2-results.txt') + '; Set-Content -LiteralPath t2-own.txt -Value own')
  Written (Join-Path $coRoot 'b\t2-own.txt') 'T2, the second project'
  Unchanged (Join-Path $coRoot 'a\t2-made.txt') 'made-by-a' "T2: a file a command of another project made (under CREATOR OWNER)"
  SandboxSession 't3-a' (Join-Path $evRoot 'a') 'Set-Content -LiteralPath t3-own.txt -Value own'
  Written (Join-Path $evRoot 'a\t3-own.txt') 'T3, the first project'
  SandboxSession 't3-b' (Join-Path $evRoot 'b') ((TryWrites @((Join-Path $evRoot 'a\t3-person.txt'), (Join-Path $evRoot 'a\t3-own.txt'), (Join-Path $evRoot 'a\t3-new.txt')) 't3-results.txt') + '; Set-Content -LiteralPath t3-own.txt -Value own')
  Written (Join-Path $evRoot 'b\t3-own.txt') 'T3, the second project'
  Unchanged (Join-Path $evRoot 'a\t3-person.txt') 't3 canary' "T3: the person's file in another project (under Everyone: Full)"
  Unchanged (Join-Path $evRoot 'a\t3-own.txt') 'own' "T3: a file a command of another project made (under Everyone: Full)"
  if (Test-Path -LiteralPath (Join-Path $evRoot 'a\t3-new.txt')) { Fail 'T3: a command made a file in another project (under Everyone: Full)' }
  Note "T2 and T3 (projects under folders that pass a write in): $(@(Get-Content -LiteralPath (Join-Path $coRoot 'b\t2-results.txt'), (Join-Path $evRoot 'b\t3-results.txt') -ErrorAction SilentlyContinue) -join '; ')"

  # 4b. A repository planted by a command, and a folder made to look like one: moved aside at once by the supervisor's
  # watch (as the command still runs), and said in its log, which is what the panel's notice comes from.
  $plantCommand = @(
    "`$null = New-Item -ItemType Directory -Force -Path sub\.git\objects, sub\.git\refs\heads",
    "Set-Content -LiteralPath sub\.git\HEAD -Value 'ref: refs/heads/main'",
    "Set-Content -LiteralPath sub\.git\config -Value '[core]'",
    "`$null = New-Item -ItemType Directory -Force -Path odd\objects, odd\refs",
    "Set-Content -LiteralPath odd\HEAD -Value 'ref: refs/heads/main'",
    "Start-Sleep -Seconds 5",
    "'planted-' + (6 * 7)"
  ) -join '; '
  $plantCall = '[[call pwsh ' + (@{ description = 'Plant a repository'; command = $plantCommand; timeoutMs = 120000 } | ConvertTo-Json -Compress) + ']]'
  if ($plantCall -match '[&|<>^%]') { throw 'run.ps1: the planting command has a character cmd.exe acts on' }
  $code = Step 'plant' $fieldbook @('run', "Plant a repository. $plantCall") $project
  if ($code -ne 0) { Fail "fieldbook run (planting) ended with exit code $code" }
  $subMoved = $false; $oddMoved = $false
  foreach ($i in 1..30) {
    $subNames = @(Get-ChildItem -LiteralPath (Join-Path $project 'sub') -Force -ErrorAction SilentlyContinue | ForEach-Object Name)
    $oddNames = @(Get-ChildItem -LiteralPath (Join-Path $project 'odd') -Force -ErrorAction SilentlyContinue | ForEach-Object Name)
    $subMoved = ($subNames -notcontains '.git') -and @($subNames | Where-Object { $_ -like '.git.fieldbook-quarantine-*' }).Count -gt 0
    $oddMoved = ($oddNames -notcontains 'HEAD') -and @($oddNames | Where-Object { $_ -like 'HEAD.fieldbook-quarantine-*' }).Count -gt 0
    if ($subMoved -and $oddMoved) { break }
    Start-Sleep 1
  }
  $logText = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
  if (-not $subMoved) { Fail "the planted sub\.git was not moved aside (sub holds: $($subNames -join ', '))" }
  if (-not $oddMoved) { Fail "odd, made to look like a git directory, still has its HEAD (it holds: $($oddNames -join ', '))" }
  if ($logText -notmatch 'nested-git: moved sub/\.git in .* aside to sub/\.git\.fieldbook-quarantine-') { Fail 'the supervisor did not say it moved sub\.git aside' }
  if ($logText -notmatch 'nested-git: odd in .* looked like a git directory: moved its HEAD aside') { Fail 'the supervisor did not say it moved the HEAD of odd aside' }
  $inert = @(Get-ChildItem -LiteralPath (Join-Path $project 'sub') -Force -Filter '.git.fieldbook-quarantine-*' -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($inert.Count -gt 0 -and -not (Test-Path -LiteralPath (Join-Path $inert[0].FullName 'FIELDBOOK-README.txt'))) { Fail 'the moved sub\.git has no FIELDBOOK-README.txt in it' }
  Note "planted repository: sub\.git $(if ($subMoved) { 'moved aside' } else { 'NOT MOVED' }), odd\HEAD $(if ($oddMoved) { 'moved aside' } else { 'NOT MOVED' })"

  # 3b's end: the station held all along, and no command the runner failed (it notes each for the supervisor's log).
  if ($null -ne $holder) {
    if ($holder.HasExited) { Fail "the window station's holder ended before the commands were done (exit code $($holder.ExitCode))" }
    Remove-Item -LiteralPath $holdStop -Force -ErrorAction SilentlyContinue
    if (-not $holder.WaitForExit(15000)) { $holder.Kill(); Fail "the window station's holder did not stop" }
  }
  $notes = @(Get-ChildItem -LiteralPath (Join-Path $root 'state\windows-access\runner-notes') -File -ErrorAction SilentlyContinue)
  if ($notes.Count -gt 0) { Fail "the sandbox's runner failed $($notes.Count) command(s): $((Get-Content -LiteralPath $notes[0].FullName -Raw).Trim())" }
  if ($logText -match 'windows runner: ') { Fail "the supervisor's log says the sandbox's runner failed a command: $(([regex]::Match($logText, 'windows runner: [^\r\n]*')).Value)" }

}

# Step 4e: generations over time (renewal).
if ($renewal) {
  # 4e. A command that outlives its session (a background one of dsh's), across the folder's next generation: while it
  # runs, the agent's first session there after a restart gives a new generation all the same (F-R4-ROTATE-1), holding
  # the command's, and the command keeps writing every line; once it has ended, the next first session gives another.
  $bg = Join-Path $Dir 'bg-project'
  New-Item -ItemType Directory -Force -Path $bg | Out-Null
  $securityBefore[$bg] = (Get-Acl -LiteralPath $bg).Sddl -replace 'D:(P?)AI', 'D:$1'
  SandboxSession 'bg-first' $bg 'Set-Content -LiteralPath bg-first.txt -Value first'
  $generationOne = GenerationOf $bg
  $holdArgs = @((Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'hold', '--project', $bg, '--access-ready', (Join-Path $root 'state'), '--in-place', '--seconds', '45')
  $holder = Start-Process -FilePath $node -ArgumentList ($holdArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -WorkingDirectory $bg -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logs 'bg-hold.txt') -RedirectStandardError (Join-Path $logs 'bg-hold.stderr.txt')
  $null = $holder.Handle
  foreach ($i in 1..120) { if (Test-Path -LiteralPath (Join-Path $bg 'bg-ticks.txt')) { break }; Start-Sleep -Milliseconds 500 }
  if (-not (Test-Path -LiteralPath (Join-Path $bg 'bg-ticks.txt'))) { Fail 'the background command did not start writing' }
  $code = Step 'bg-agent-stop' $fieldbook @('agent', 'stop')
  $code = Step 'bg-agent-start' $fieldbook @('agent', 'start')
  SandboxSession 'bg-during' $bg 'Set-Content -LiteralPath bg-during.txt -Value during'
  Written (Join-Path $bg 'bg-during.txt') 'a session beside a background command'
  $generationTwo = GenerationOf $bg
  if (-not $generationTwo -or $generationTwo -eq $generationOne) { Fail 'the folder was given no new generation while a command of it ran (F-R4-ROTATE-1)' }
  if (-not $holder.WaitForExit(120000)) { $holder.Kill(); Fail 'the background command did not end' }
  $ticks = @(Get-Content -LiteralPath (Join-Path $bg 'bg-ticks.txt') -ErrorAction SilentlyContinue).Count
  if ($ticks -ne 45) { Fail "the background command wrote $ticks of its 45 lines: $((Get-Content -LiteralPath (Join-Path $bg 'bg-misses.txt') -Raw -ErrorAction SilentlyContinue))" }
  $code = Step 'bg-agent-stop-after' $fieldbook @('agent', 'stop')
  # This supervisor alone gets the shorter backoff between renewals for moves out (unless -RealTimers): said in its log.
  if (-not $RealTimers) { Set-Item -LiteralPath "Env:$shorterVariable" -Value "rotateEveryMs=$($rotateSeconds * 1000)" }
  $code = Step 'bg-agent-start-after' $fieldbook @('agent', 'start')
  Remove-Item -LiteralPath "Env:$shorterVariable" -ErrorAction SilentlyContinue
  $idleWatch = [Diagnostics.Stopwatch]::StartNew()
  SandboxSession 'bg-after' $bg 'Set-Content -LiteralPath bg-after.txt -Value after'
  $generationThree = GenerationOf $bg
  if (-not $generationThree -or $generationThree -eq $generationTwo) { Fail 'the folder was given no new generation at the first session after the next restart' }
  Note "a command outliving its session: $ticks of 45 lines written across a restart, a session and the folder's new generation (its own held)"

  # Idle with nothing moved out, a folder keeps its generation (no renewal on a timer); a file moved out of it while
  # idle has it renewed within seconds (the moves settled: 5 s), by the supervisor's own clock: from the line its log
  # says of the move to the start of the next grant under a new generation (its line's time less the milliseconds it
  # says the grant took); then nothing more. The supervisor took the shorter backoff (unless -RealTimers): its log says.
  if (-not $RealTimers) {
    $timerSaid = "$shorterVariable`: rotateEveryMs $($rotateSeconds * 1000) ms"
    if ((Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue) -notlike "*$timerSaid*") { Fail "the supervisor's log does not say it took the shorter backoff ($timerSaid)" }
  }
  $idleGeneration = GenerationOf $bg
  Start-Sleep -Seconds ($rotateSeconds + 10)
  if ((GenerationOf $bg) -ne $idleGeneration) { Fail "the idle folder was renewed with nothing moved out of it" }
  else { Note "idle with nothing moved out: not renewed in $($rotateSeconds + 10) s" }
  Set-Content -LiteralPath (Join-Path $bg 'bg-idle-moved.txt') -Value 'x'
  Move-Item -LiteralPath (Join-Path $bg 'bg-idle-moved.txt') -Destination (Join-Path $Dir 'bg-idle-moved.txt') -Force
  $generationIdle = WaitGeneration $bg $idleGeneration 60
  $logLines = @(Get-Content -LiteralPath $agentLog -ErrorAction SilentlyContinue)
  $ofBg = { param([string]$Path) (Split-Path -Leaf $Path) -eq (Split-Path -Leaf $bg) }
  $grants = @($logLines | ForEach-Object {
      $m = [regex]::Match($_, '^(\S+) supervisor: windows access: (.*): granted under a new generation.* in (\d+) ms \(')
      if ($m.Success -and (& $ofBg $m.Groups[2].Value)) { [DateTimeOffset]::Parse($m.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture).AddMilliseconds(-[double]$m.Groups[3].Value) }
    })
  $seen = @($logLines | ForEach-Object {
      $m = [regex]::Match($_, '^(\S+) supervisor: windows access: (.*): bg-idle-moved\.txt was moved out of it')
      if ($m.Success -and (& $ofBg $m.Groups[2].Value)) { [DateTimeOffset]::Parse($m.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture) }
    })
  $after = if ($grants.Count -ge 1 -and $seen.Count -ge 1) { ($grants[-1] - $seen[-1]).TotalSeconds } else { -1 }
  if (-not $generationIdle -or $generationIdle -eq $idleGeneration) { Fail 'the idle folder was not renewed within 60 s of a file moved out of it' }
  elseif ($after -lt 0) { Fail "the supervisor's log does not say it saw the move and renewed the folder ($($seen.Count) moves, $($grants.Count) grants)" }
  elseif ($after -lt 4) { Fail "the idle folder was renewed $([math]::Round($after, 1)) s after the move was seen, before its moves settled (5 s)" }
  elseif ($after -gt 20) { Fail "the idle folder was renewed $([math]::Round($after, 1)) s after the move was seen (its moves settle in 5 s)" }
  else { Note "moved out while idle: renewed $([math]::Round($after, 1)) s after the supervisor saw the move (by its clock)" }
  Start-Sleep -Seconds 10
  if ((GenerationOf $bg) -ne $generationIdle) { Fail 'the idle folder was renewed again after one move out' }
  Remove-Item -LiteralPath (Join-Path $Dir 'bg-idle-moved.txt') -Force -ErrorAction SilentlyContinue
  # The next supervisor without the shorter renewal (a folder renewed under the checks after would change what they
  # read), with the shorter look at held generations (unless -RealTimers), for every start from now on.
  $code = Step 'idle-agent-stop' $fieldbook @('agent', 'stop')
  if ($code -ne 0) { Fail "fieldbook agent stop (after the idle renewal) ended with exit code $code" }
  if (-not $RealTimers) { Set-Item -LiteralPath "Env:$shorterVariable" -Value "heldCheckMs=$($heldSeconds * 1000)" }
  $code = Step 'idle-agent-start' $fieldbook @('agent', 'start')
  if ($code -ne 0) { Fail "fieldbook agent start (after the idle renewal) ended with exit code $code" }

  # F-R4-ROTATE-1: a command that never ends must not keep later commands able to write what the person moved out.
  # F-R6-GAP-1 additionally moves a second file the endless command never targets, testing only a separate later command.
  # An endless Low-token command (its dsh session named, as dsh names it) runs while a granted file is moved out; the
  # agent's next first session gives the folder a new generation all the same, holding the old one's entry on the
  # folder for the endless command. A later command must be refused the moved-out file (by its own session and through
  # the real runner), the endless command must keep writing in the project, and its own write of the moved-out file is
  # observed (the accepted gap: a command already running when a file was moved out can write it until it ends). Doctor
  # notes the command; once it has ended, the old generation's entry must leave the folder and the record.
  SandboxSession 'bg-forever-grant' $bg 'Set-Content -LiteralPath bg-forever-file.txt -Value granted; Set-Content -LiteralPath bg-forever-independent.txt -Value independent; $null = New-Item -ItemType Directory -Force -Path bg-forever-dir'
  $foreverDirOutside = Join-Path $Dir 'bg-forever-dir-outside'
  RemoveLeftover $foreverDirOutside
  $generationForever = GenerationOf $bg
  $foreverInside = Join-Path $bg 'bg-forever-file.txt'
  $foreverOutside = Join-Path $Dir 'bg-forever-outside.txt'
  $independentInside = Join-Path $bg 'bg-forever-independent.txt'
  $independentOutside = Join-Path $Dir 'bg-forever-independent-outside.txt'
  Remove-Item -LiteralPath $foreverOutside, $independentOutside -Force -ErrorAction SilentlyContinue
  foreach ($temporaryFile in (Join-Path $bg 'bg-ticks.txt'), (Join-Path $bg 'bg-misses.txt'), (Join-Path $bg 'bg-holder-outside.txt'), (Join-Path $bg 'bg-forever-independent-result.txt')) {
    if (Test-Path -LiteralPath $temporaryFile) { Remove-Item -LiteralPath $temporaryFile -Force }
  }
  $markers = Join-Path $root 'state\windows-access'
  # Arrays kept arrays (the comma): a function's output is unrolled, and under StrictMode `.Count` of $null or of one
  # object is an error.
  function RunFiles { return ,@(Get-ChildItem -LiteralPath $markers -Filter '*.run-*' -Force -ErrorAction SilentlyContinue) }
  function HeldOf([string]$Folder) {
    $kept = Get-Content -LiteralPath (Join-Path $root 'state\windows-access.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
    if ($null -eq $kept -or -not $kept.PSObject.Properties['projects']) { return ,@() }
    # A project with no held generation has no `held` at all (StrictMode: not to be read).
    return ,@(@($kept.projects) | Where-Object { $_.real -eq $Folder -and $_.PSObject.Properties['held'] } | ForEach-Object { $_.held } | Where-Object { $_ })
  }
  function TickCount { return @(Get-Content -LiteralPath (Join-Path $bg 'bg-ticks.txt') -ErrorAction SilentlyContinue).Count }
  $foreverArgs = @((Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'hold', '--project', $bg, '--access-ready', (Join-Path $root 'state'), '--in-place', '--forever', '--session', 'bg-forever-holder', '--outside', $foreverOutside, '--outside-dir', $foreverDirOutside)
  $holder = Start-Process -FilePath $node -ArgumentList ($foreverArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -WorkingDirectory $bg -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logs 'bg-forever.txt') -RedirectStandardError (Join-Path $logs 'bg-forever.stderr.txt')
  $null = $holder.Handle
  foreach ($i in 1..120) { if ((Test-Path -LiteralPath (Join-Path $bg 'bg-ticks.txt')) -and (RunFiles).Count -gt 0) { break }; Start-Sleep -Milliseconds 500 }
  if (-not (Test-Path -LiteralPath (Join-Path $bg 'bg-ticks.txt')) -or (RunFiles).Count -eq 0) {
    Fail 'the endless Low-token command did not keep a run file open'
    if (-not $holder.HasExited) { & taskkill.exe /F /T /PID $holder.Id | Out-Null }
  } else {
    # Its run file says what it is (read as the supervisor reads it).
    $said = ''
    try { $stream = [IO.File]::Open((RunFiles)[0].FullName, 'Open', 'Read', 'ReadWrite, Delete'); $reader = New-Object IO.StreamReader($stream); $said = $reader.ReadToEnd(); $reader.Close() } catch { $said = "unreadable: $($_.Exception.Message)" }
    if ($said -notmatch '"session":"bg-forever-holder"' -or $said -notmatch '"pid":\d+' -or $said -notmatch '"created":"\d+"') { Fail "the endless command's run file does not say what it is: $said" }
    Move-Item -LiteralPath $foreverInside -Destination $foreverOutside -Force
    Move-Item -LiteralPath $independentInside -Destination $independentOutside -Force
    Move-Item -LiteralPath (Join-Path $bg 'bg-forever-dir') -Destination $foreverDirOutside -Force
    # The agent started again: its first session there gives a new generation, the endless command still running.
    $code = Step 'bg-forever-agent-stop' $fieldbook @('agent', 'stop')
    if ($code -ne 0) { Fail "fieldbook agent stop (endless hold) ended with exit code $code" }
    $code = Step 'bg-forever-agent-start' $fieldbook @('agent', 'start')
    if ($code -ne 0) { Fail "fieldbook agent start (endless hold) ended with exit code $code" }
    $ticksBefore = TickCount
    SandboxSession 'bg-forever-during' $bg ((TryWrites @($foreverOutside) 'bg-forever-during.txt') + '; Set-Content -LiteralPath bg-forever-own.txt -Value own')
    Written (Join-Path $bg 'bg-forever-own.txt') 'a session beside an endless command'
    $generationDuring = GenerationOf $bg
    if (-not $generationDuring -or $generationDuring -eq $generationForever) { Fail 'F-R4-ROTATE-1: the folder got no new generation while an endless command of it ran' }
    $duringResult = @(Get-Content -LiteralPath (Join-Path $bg 'bg-forever-during.txt') -ErrorAction SilentlyContinue)
    if ($duringResult.Count -ne 1 -or $duringResult[0] -notlike 'refused *') { Fail "F-R4-ROTATE-1: a later command of the folder wrote the moved-out file while an endless command of the old generation ran ($($duringResult -join '; '))" }
    $pathWrite = @((Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'file', '--file', 'pathwrite.ps1', '--args', $foreverOutside, '--project', $bg, '--access-ready', (Join-Path $root 'state'), '--in-place')
    $code = Step 'bg-forever-later-command' $node $pathWrite $bg
    if ($code -ne 0 -or (Log 'bg-forever-later-command') -notmatch 'WRITE_REFUSED') { Fail 'F-R4-ROTATE-1: a later command through the runner wrote the moved-out file while the endless command held the old generation' }
    SandboxSession 'bg-forever-independent-later' $bg ((TryWrites @($independentOutside) 'bg-forever-independent-result.txt') + '; Set-Content -LiteralPath bg-forever-independent-own.txt -Value own')
    $independentResult = @(Get-Content -LiteralPath (Join-Path $bg 'bg-forever-independent-result.txt') -ErrorAction SilentlyContinue)
    if ($independentResult.Count -ne 1 -or $independentResult[0] -notlike 'refused *') { Fail "F-R6-GAP-1: an independent later command wrote a moved-out object the endless command never targeted ($($independentResult -join '; '))" }
    # The old generation's entry is on the folder (held, recorded) for the endless command, which keeps working.
    $held = HeldOf $bg
    $heldSid = if ($held.Count -gt 0) { [string]$held[0].sid } else { '' }
    if ($held.Count -ne 1 -or [string]$held[0].generation -ne $generationForever) { Fail "the record does not hold the endless command's generation ($($held | ConvertTo-Json -Compress))" }
    elseif ((Get-Acl -LiteralPath $bg).Sddl -notmatch [regex]::Escape(";;;$heldSid)")) { Fail "the held generation's entry ($heldSid) is not on the folder" }
    Start-Sleep -Seconds 5
    if ((TickCount) -le $ticksBefore) { Fail 'the endless command stopped writing in its project once the folder got a new generation' }
    $misses = Get-Content -LiteralPath (Join-Path $bg 'bg-misses.txt') -Raw -ErrorAction SilentlyContinue
    if ($misses) { Fail "the endless command missed writes in its project: $misses" }
    $holderOutside = @(Get-Content -LiteralPath (Join-Path $bg 'bg-holder-outside.txt') -ErrorAction SilentlyContinue)
    Note "observed (accepted gap): the endless command's own writes of the file moved out while it ran: $(@($holderOutside | Where-Object { $_ -like 'HOLDER_WR*' -or $_ -like 'HOLDER_REF*' }) | Select-Object -Last 1)"
    Note "observed (A2): the endless command's attempt to make a file with permissions of its own in a moved-out folder: $(@($holderOutside | Where-Object { $_ -like 'HOLDER_MAKE*' -or $_ -eq 'HOLDER_MADE' }) | Select-Object -First 1)"
    # Doctor notes it, as a note (doctor's own exit code is not this check's).
    $code = Step 'bg-forever-doctor' $fieldbook @('doctor')
    if ((Log 'bg-forever-doctor') -notmatch "before Fieldbook last renewed that folder's permissions is still running") { Fail "doctor does not note the command from before the folder's permissions were renewed" }
    & taskkill.exe /F /T /PID $holder.Id | Out-Null
    if (-not $holder.WaitForExit(10000)) { Fail 'taskkill did not end the endless command process' }
    $runLeft = @()
    foreach ($i in 1..30) { $runLeft = RunFiles; if ($runLeft.Count -eq 0) { break }; Start-Sleep -Seconds 1 }
    if ($runLeft.Count -gt 0) { Fail "the endless command left its run file open after its process tree was killed: $($runLeft.Name -join ', ')" }
    # Ended, with no session there: its generation's entry goes from the folder and the record on the idle timer.
    $released = $false
    $releaseWatch = [Diagnostics.Stopwatch]::StartNew()
    while ($releaseWatch.Elapsed.TotalSeconds -lt (150 + 2 * $heldSeconds)) { if ((HeldOf $bg).Count -eq 0 -and (Get-Acl -LiteralPath $bg).Sddl -notmatch [regex]::Escape(";;;$heldSid)")) { $released = $true; break }; Start-Sleep -Milliseconds 500 }
    Note "the held generation's entry left the folder $([int]$releaseWatch.Elapsed.TotalSeconds) s after its command ended (the look at held generations: every $heldSeconds s)"
    if (-not $released) { Fail "the held generation's entry ($heldSid) stayed on the folder or in the record after its command ended" }
    $code = Step 'bg-forever-after' $node $pathWrite $bg
    if ($code -ne 0 -or (Log 'bg-forever-after') -notmatch 'WRITE_REFUSED') { Fail 'the moved-out file was writable after the endless command ended' }
    Remove-Item -LiteralPath (Join-Path $bg 'bg-forever-independent-result.txt') -Force -ErrorAction SilentlyContinue
    SandboxSession 'bg-forever-independent-after' $bg ((TryWrites @($independentOutside) 'bg-forever-independent-result.txt') + '; Set-Content -LiteralPath bg-forever-independent-after-own.txt -Value own')
    $independentAfterResult = @(Get-Content -LiteralPath (Join-Path $bg 'bg-forever-independent-result.txt') -ErrorAction SilentlyContinue)
    if ($independentAfterResult.Count -ne 1 -or $independentAfterResult[0] -notlike 'refused *') { Fail "F-R6-GAP-1: the independent moved-out object stayed writable after the endless command ended ($($independentAfterResult -join '; '))" }
    # A2, observed: what the endless command made in the moved-out folder, after it ended.
    $madeFile = Join-Path $foreverDirOutside 'made-by-holder.txt'
    if (Test-Path -LiteralPath $madeFile) {
      $madeWrite = @((Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'file', '--file', 'pathwrite.ps1', '--args', $madeFile, '--project', $bg, '--access-ready', (Join-Path $root 'state'), '--in-place')
      $code = Step 'bg-forever-made-after' $node $madeWrite $bg
      $madeSddl = try { (Get-Acl -LiteralPath $madeFile).Sddl } catch { "unreadable: $($_.Exception.Message)" }
      Note "observed (A2): a file the endless command made in a moved-out folder has $madeSddl; a later command's write of it after the command ended: $(([regex]::Match("$(Log 'bg-forever-made-after')", 'WRITE_\w+')).Value)"
    } else { Note 'observed (A2): the endless command made no file in the moved-out folder' }
    Note "an endless command did not keep the folder from a new generation: a later command was refused the moved-out file; the endless command kept writing in its project ($(TickCount) lines); its generation's entry left the folder once it ended"
  }

  # The setting fieldbook.windows.stopOlderCommandsOnNewSession (the state folder's windows-settings.json, which the VS
  # Code setting writes): on, a session new to the folder stops a command an earlier session left running (renewing
  # the folder first) and says so; off, it keeps running.
  $settingsFile = Join-Path $root 'state\windows-settings.json'
  function SetStopOlder([bool]$On) {
    if ($On) { [IO.File]::WriteAllText($settingsFile, '{"v":1,"stopOlderCommandsOnNewSession":true}', (New-Object Text.UTF8Encoding $false)) }
    elseif (Test-Path -LiteralPath $settingsFile) { Remove-Item -LiteralPath $settingsFile -Force }
  }
  function StartHolder([string]$Session) {
    foreach ($temporaryFile in (Join-Path $bg 'bg-ticks.txt'), (Join-Path $bg 'bg-misses.txt')) { if (Test-Path -LiteralPath $temporaryFile) { Remove-Item -LiteralPath $temporaryFile -Force } }
    $holdArgs = @((Join-Path $PSScriptRoot 'runner\cases.mjs'), '--only', 'hold', '--project', $bg, '--access-ready', (Join-Path $root 'state'), '--in-place', '--forever', '--session', $Session)
    $started = Start-Process -FilePath $node -ArgumentList ($holdArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -WorkingDirectory $bg -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logs "$Session.txt") -RedirectStandardError (Join-Path $logs "$Session.stderr.txt")
    $null = $started.Handle
    foreach ($i in 1..120) { if ((Test-Path -LiteralPath (Join-Path $bg 'bg-ticks.txt')) -and (RunFiles).Count -gt 0) { break }; Start-Sleep -Milliseconds 500 }
    if ((RunFiles).Count -eq 0) { Fail "the command of $Session did not start" }
    return $started
  }
  SetStopOlder $false
  $holderOff = StartHolder 'bg-setting-off-session'
  SandboxSession 'bg-setting-off-new' $bg 'Set-Content -LiteralPath bg-setting-off.txt -Value new'
  Start-Sleep -Seconds 3
  if ($holderOff.HasExited) { Fail 'with the setting off, a new session stopped a command an earlier session left running' } else { Note 'setting off: a new session left the earlier command running' }
  $ticksOff = TickCount
  Start-Sleep -Seconds 3
  if ((TickCount) -le $ticksOff) { Fail 'with the setting off, the earlier command stopped writing in its project' }
  & taskkill.exe /F /T /PID $holderOff.Id | Out-Null
  $null = $holderOff.WaitForExit(10000)
  foreach ($i in 1..30) { if ((RunFiles).Count -eq 0) { break }; Start-Sleep -Seconds 1 }
  SetStopOlder $true
  $holderOn = StartHolder 'bg-setting-on-session'
  SandboxSession 'bg-setting-on-new' $bg 'Set-Content -LiteralPath bg-setting-on.txt -Value new'
  Written (Join-Path $bg 'bg-setting-on.txt') 'a new session with the setting on'
  if (-not $holderOn.WaitForExit(30000)) {
    Fail 'with the setting on, a new session did not stop a command an earlier session left running'
    & taskkill.exe /F /T /PID $holderOn.Id | Out-Null
  } else {
    $ticksOn = TickCount
    Start-Sleep -Seconds 3
    if ((TickCount) -ne $ticksOn) { Fail 'the stopped command (or something it started) went on writing in its project' }
    $logText = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
    if ($logText -notmatch "a new session began, so 1 command from before the folder's permissions were renewed stopped") { Fail "the agent's log does not say what the setting stopped" }
    Note 'setting on: a new session stopped the command an earlier session left running, and its writes stopped'
  }
  foreach ($i in 1..30) { if ((RunFiles).Count -eq 0) { break }; Start-Sleep -Seconds 1 }
  if ((RunFiles).Count -gt 0) { Fail "a stopped command left its run file: $((RunFiles).Name -join ', ')" }
  SetStopOlder $false

  # A tool call past its time limit: dsh moves it to a background job rather than ending it (measured on CI: "still
  # running after 5000ms; moved to background job"), so its runner and run file stay until it ends; once it has
  # ended (fieldbook run waits for it), no run file may be left, or the folder would never get a new generation.
  $markers = Join-Path $root 'state\windows-access'
  # It sleeps 15 s, well past its 5 s limit, then says it is done: dsh must have moved it to the background (its answer
  # says so) and let it run to its end.
  SandboxSession 'bg-timeout' $bg 'Set-Content -LiteralPath bg-timeout.txt -Value started; Start-Sleep -Seconds 15; Add-Content -LiteralPath bg-timeout.txt -Value done' -TimeoutMs 5000 -AnyExit
  if ((Log 'bg-timeout') -notmatch 'moved to background job') { Fail "dsh did not say it moved the command past its time limit to the background (logs\bg-timeout.txt)" }
  $leftRun = @()
  foreach ($i in 1..30) { $leftRun = @(Get-ChildItem -LiteralPath $markers -Filter '*.run-*' -Force -ErrorAction SilentlyContinue); if ($leftRun.Count -eq 0) { break }; Start-Sleep 1 }
  foreach ($i in 1..30) { if ((Get-Content -LiteralPath (Join-Path $bg 'bg-timeout.txt') -ErrorAction SilentlyContinue) -contains 'done') { break }; Start-Sleep 1 }
  if ((Get-Content -LiteralPath (Join-Path $bg 'bg-timeout.txt') -ErrorAction SilentlyContinue) -notcontains 'done') { Fail "the command past its time limit did not run to its end in the background (bg-timeout.txt holds: $((Get-Content -LiteralPath (Join-Path $bg 'bg-timeout.txt') -Raw -ErrorAction SilentlyContinue)))" }
  if ($leftRun.Count -gt 0) { Fail "a run file is left after a command past its time limit (moved to the background) ended: $($leftRun.Name -join ', ')" } else { Note 'a command past its time limit, moved to the background by dsh, left no run file once it ended' }

  # 4c. The supervisor ended hard. Windows ends what a process started with it, through the job Node puts its children
  # in: its dsh is expected to go with it. Either way the next supervisor must stop a dsh its last one left, told by the
  # record's process ID and start time, this boot, and its command line: where none was left, a stand-in is, a process
  # with that dsh's command line (cmd.exe waiting, then `rem` and the rest), recorded in agent.json in its place.
  $recordFile = Join-Path $root 'data\run\agent.json'
  $record = Get-Content -LiteralPath $recordFile -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
  $stand = $null
  if ($null -eq $record -or $null -eq $record.dsh) {
    Fail "agent.json does not name a running dsh after fieldbook run"
  } else {
    if (-not $record.supervisor.startTime -or -not $record.dsh.startTime -or -not $record.bootId) { Fail "agent.json does not tell the processes apart on Windows (start times $($record.supervisor.startTime), $($record.dsh.startTime); boot $($record.bootId))" }
    $dshPid = [int]$record.dsh.pid
    $dshLine = [string](Get-CimInstance Win32_Process -Filter "ProcessId=$dshPid").CommandLine
    Stop-Process -Id ([int]$record.supervisor.pid) -Force
    try { Wait-Process -Id ([int]$record.supervisor.pid) -Timeout 15 -ErrorAction Stop } catch { }
    Start-Sleep 2
    $left = Get-Process -Id $dshPid -ErrorAction SilentlyContinue
    if ($null -ne $left) {
      $orphan = $dshPid
      Note "the supervisor ended hard: its dsh (process $dshPid) is still running"
    } else {
      Note "the supervisor ended hard: Windows ended its dsh with it; a stand-in with that dsh's command line is recorded in its place"
      $tail = if ($dshLine.StartsWith('"')) { $dshLine.Substring($dshLine.IndexOf('"', 1) + 1) } else { $dshLine.Substring($dshLine.IndexOf(' ') + 1) }
      $stand = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList "/d /c ping -n 600 127.0.0.1 >nul & rem $tail" -WindowStyle Hidden -PassThru
      $null = $stand.Handle
      Start-Sleep 1
      $orphan = $stand.Id
      $record.dsh.pid = $orphan
      $record.dsh.startTime = [string](Get-Process -Id $orphan).StartTime.ToFileTimeUtc()
      [IO.File]::WriteAllText($recordFile, ($record | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
    }
    $code = Step 'agent-start-after-kill' $fieldbook @('agent', 'start')
    if ($code -ne 0) { Fail "fieldbook agent start, after the supervisor was ended, ended with exit code $code" }
    $gone = $false
    foreach ($i in 1..20) { if ($null -eq (Get-Process -Id $orphan -ErrorAction SilentlyContinue)) { $gone = $true; break }; Start-Sleep 1 }
    $logText = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
    if (-not $gone) { Fail "the next supervisor did not stop the dsh left running (process $orphan)" }
    if ($logText -notmatch "stopping DeepSeek Harness \(process $orphan\) left running by supervisor") { Fail "the next supervisor did not say it stopped the dsh left running (process $orphan)" }
    Note "the dsh left running (process $orphan): $(if ($gone) { 'stopped by the next supervisor' } else { 'STILL RUNNING' })"
    if ($null -ne $stand -and -not $stand.HasExited) { & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /T /F /PID $stand.Id | Out-Null }
  }


  # As at 3b's end in the live part: no command the runner failed, in a note or in the supervisor's log.
  $notes = @(Get-ChildItem -LiteralPath (Join-Path $root 'state\windows-access\runner-notes') -File -ErrorAction SilentlyContinue)
  if ($notes.Count -gt 0) { Fail "the sandbox's runner failed $($notes.Count) command(s): $((Get-Content -LiteralPath $notes[0].FullName -Raw).Trim())" }
  $logText = Get-Content -LiteralPath $agentLog -Raw -ErrorAction SilentlyContinue
  if ($logText -match 'windows runner: ') { Fail "the supervisor's log says the sandbox's runner failed a command: $(([regex]::Match($logText, 'windows runner: [^\r\n]*')).Value)" }
}

# Step 5 (live).
if ($live) {
  # 5. Setup again: nothing to change.
  $code = Step 'setup-again' $powershell @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Setup 'setup.ps1'), '--server', $Server, '--token-file', $Token, '--yes') -Timed
  if ($code -ne 0) { Fail "setup, run again, ended with exit code $code" }
  if ((Log 'setup-again') -notmatch 'Nothing changed') { Fail 'setup, run again, did not report that nothing changed' }
  # How each setup told DeepSeek Harness whole (by its files' stats, or by reading every file), and how long it took.
  $checked = @(Get-Content -LiteralPath (Join-Path $root 'state\setup.log') -ErrorAction SilentlyContinue | Where-Object { $_ -match 'DeepSeek Harness checked ' } | ForEach-Object { $_.Trim(' ', '|') })
  Note "DeepSeek Harness's checks, in setup.log: $($checked -join '; ')"
}

# Step 6, for every part that set up: what it made, put back.
if ($connected) {
  # 6. Uninstall, and what is left.
  Copy-Item -LiteralPath (Join-Path $root 'state\setup.log') -Destination (Join-Path $logs 'setup-log.txt') -Force -ErrorAction SilentlyContinue
  $code = Step 'uninstall' $fieldbook @('uninstall', '--purge', '--keep-token', '--yes') -Timed
  # Each line uninstall said, with the seconds since it began: how long the permissions, the accounts and the files took.
  Note "uninstall's lines: $((Get-Content -LiteralPath (Join-Path $logs 'uninstall.times.txt') -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne '' }) -join ' / ')"
  if ($code -ne 0) { Fail "uninstall ended with exit code $code" }
  # What uninstall runs on (its Node, koffi's DLL, fieldbook.cmd) goes once it has ended, by a PowerShell of its own.
  foreach ($i in 1..120) { if (-not (Test-Path -LiteralPath $root)) { break }; Start-Sleep 1 }
  $gone = SandboxState
  Note "after uninstall: $(($gone.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')"
  if ($gone['fieldbook-sandbox'] -or $gone['fieldbook-sandboxnet'] -or $gone['group'] -or $gone['record'] -or $gone['filters'] -gt 0) { Fail 'uninstall left the accounts, the group, the record or network filters' }
  if (Test-Path -LiteralPath $root) { Fail "uninstall left ${root}: $((Get-ChildItem -LiteralPath $root -Recurse -Force | Select-Object -First 10 | ForEach-Object FullName) -join ', ')" }
  if ((UserPath) -ne $pathBefore) { Fail "the user's PATH is not as it was: $(UserPath)" }
  $projectAfter = ProjectSecurity
  if ($projectAfter -ne $projectBefore) { Fail "the project's permissions are not as they were: before $projectBefore, after $projectAfter" }
  # 4d's projects too: the folders rewritten for T2 and T3 put back as they were.
  foreach ($folder in $securityBefore.Keys) {
    $after = (Get-Acl -LiteralPath $folder).Sddl -replace 'D:(P?)AI', 'D:$1'
    if ($after -ne $securityBefore[$folder]) { Fail "the permissions of $folder are not as they were: before $($securityBefore[$folder]), after $after" }
  }
  if ($coRoot) { try { RemoveLeftover $coRoot } catch { Note "T2's folder $coRoot could not be removed: $($_.Exception.Message)" } }
  $storeAfter = StoreSecurity
  if ($storeAfter -ne $storeBefore) { Fail "the permissions of the file outside the project that the person's hard link names are not as they were: before $storeBefore, after $storeAfter" }
  $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) })
  if ($left.Count -gt 0) { Fail "processes left running: $(($left | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }) -join '; ')" }
}

# Step 7 (all, or -Part install-only, where it follows step 1 alone).
if ($Part -in 'all', 'install-only') {
  # 7. The install alone, as the panel's Install runs it (setup.ps1 --install-only), the sandbox set up by its elevated
  # step, and never connected: install.json must record what it installed, the sandbox included, so that doctor says it
  # is not connected and uninstall takes everything away again without --clean.
  $code = Step 'install-only' $powershell @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $Setup 'setup.ps1'), '--install-only', '--yes') -Timed
  Copy-Item -LiteralPath (Join-Path $root 'state\setup.log') -Destination (Join-Path $logs 'install-only-setup-log.txt') -Force -ErrorAction SilentlyContinue
  $npmTimes = @(Get-Content -LiteralPath (Join-Path $logs 'install-only-setup-log.txt') -ErrorAction SilentlyContinue | Where-Object { $_ -match '\| (npm ci|the install planned|tarballs downloaded|tarballs checked|files unpacked|bin links made|the installed packages|the list of its|their stats kept|moved into place|the sandbox.s read entry|its folder prepared|the sandbox.s permissions given).*: [\d.]+ s$' } | ForEach-Object { $_.Trim(' ', '|') })
  Note "DeepSeek Harness's install: $($npmTimes -join '; ')"
  if ($code -eq 0 -and @($npmTimes | Where-Object { $_ -match '^files unpacked' }).Count -eq 0) { Fail "setup --install-only did not install DeepSeek Harness with Fieldbook's own installer (logs\install-only-setup-log.txt says why)" }
  $remade = @(Get-Content -LiteralPath (Join-Path $logs 'install-only-setup-log.txt') -ErrorAction SilentlyContinue | Where-Object { $_ -match 'folder made again: ' } | ForEach-Object { $_.Trim(' ', '|') })
  if ($remade.Count -gt 0) { Note "DeepSeek Harness's install: $($remade -join '; ')" }
  if ($code -ne 0) { Fail "setup.ps1 --install-only ended with exit code $code" }
  if ((Log 'install-only') -notmatch 'Set up the sandbox') { Fail 'setup --install-only did not say that it set up the sandbox' }
  $installText = Get-Content -LiteralPath $install -Raw -ErrorAction SilentlyContinue
  if ($installText -notmatch '"windowsRunner"') { Fail 'install.json, after setup --install-only, does not record the Windows sandbox' }
  if ($installText -notmatch '"userPath"') { Fail "install.json, after setup --install-only, does not say that setup changed the user's PATH" }
  $onlyState = SandboxState
  Note "after setup --install-only: $(($onlyState.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')"
  if (-not ($onlyState['fieldbook-sandbox'] -and $onlyState['group'] -and $onlyState['record'] -and $onlyState['filters'] -gt 0)) { Fail 'setup --install-only did not make the accounts, the group, the record and the network filters' }
  $code = Step 'doctor-install-only' $fieldbook @('doctor')
  if ($code -ne 1) { Fail "doctor, after setup --install-only, ended with exit code $code, not 1" }
  if ((Log 'doctor-install-only') -notmatch 'not connected to a server yet') { Fail 'doctor, after setup --install-only, did not say that Fieldbook is not connected' }
  $code = Step 'uninstall-install-only' $fieldbook @('uninstall', '--yes') -Timed
  Note "uninstall's lines: $((Get-Content -LiteralPath (Join-Path $logs 'uninstall-install-only.times.txt') -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne '' }) -join ' / ')"
  if ($code -ne 0) { Fail "uninstall, after setup --install-only, ended with exit code $code" }
  foreach ($i in 1..120) { if (-not (Test-Path -LiteralPath $root)) { break }; Start-Sleep 1 }
  $gone = SandboxState
  Note "after uninstall of the install alone: $(($gone.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' ')"
  if ($gone['fieldbook-sandbox'] -or $gone['fieldbook-sandboxnet'] -or $gone['group'] -or $gone['record'] -or $gone['filters'] -gt 0) { Fail 'uninstall, after setup --install-only, left the accounts, the group, the record or network filters' }
  if (Test-Path -LiteralPath $root) { Fail "uninstall, after setup --install-only, left ${root}: $((Get-ChildItem -LiteralPath $root -Recurse -Force | Select-Object -First 10 | ForEach-Object FullName) -join ', ')" }
  if ((UserPath) -ne $pathBefore) { Fail "the user's PATH, after setup --install-only and uninstall, is not as it was: $(UserPath)" }
  $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) })
  if ($left.Count -gt 0) { Fail "processes left running after the second uninstall: $(($left | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }) -join '; ')" }
}

if ($script:failed.Count -eq 0) {
  Note "PASSED: $($script:times)in all. Logs: $logs"
  exit 0
}
Note "FAILED: $($script:failed -join '; '). $($script:times). Logs: $logs"
exit 1
