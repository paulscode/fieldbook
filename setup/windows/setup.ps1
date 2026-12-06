# Fieldbook's setup for Windows. It installs the Node that Fieldbook runs on, then hands over to `fieldbook setup`
# with the options it was given. Windows PowerShell 5.1 (every Windows 10 and 11 has it), run from this folder with
# the execution policy set aside for this one run (setup.cmd beside it does that):
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 [--server NAME] [--pair | --token-file FILE]
#       [--ca-sha256 FINGERPRINT] [--https | --http] [--network SETTING] [--web-search on|off] [--yes] [--dry-run]
#       [--events [--token-stdin]]
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 --install-only [--yes] [--dry-run] [--events]
#
# With --events (Fieldbook's VS Code extension runs it so), what it says goes to stderr, and stdout has one JSON
# object a line saying where it is, as fieldbook setup --events does after it.
#
# It checks Windows' version and the processor; downloads the pinned Node for it from nodejs.org; checks the archive's
# SHA-256 against the one written below when this bundle was built (never fetched); unpacks it into Fieldbook's folder
# (%LOCALAPPDATA%\Fieldbook, or FIELDBOOK_HOME), with the SHA-256 of each file it unpacked beside them; and runs
# Fieldbook's core with it, which does the rest (its sandbox's one step as an administrator among it: Windows asks
# for that permission once). A Node already there and whole is not downloaded again. With --dry-run it writes nothing
# of Fieldbook's: a Node it needs for the dry run goes in a temporary folder, removed afterwards.
#
# Exit codes before the hand-over (fieldbook setup's own after it, listed by fieldbook setup --help):
#   20  not Windows                        25  the archive's SHA-256 is not the pinned one
#   21  not x86-64 or arm64                26  the archive could not be unpacked
#   22  Windows older than 10 version 1809 27  this folder is not a whole release bundle
#   23  .NET cannot unpack zip archives     28  LOCALAPPDATA or FIELDBOOK_HOME does not say where Fieldbook goes, or
#   24  the download failed                    FIELDBOOK_HOME is not a folder Fieldbook may use (one in the profile)
#   17  another setup is running in this   29  Fieldbook's folders cannot be written (no permission, a full disk)
#       Fieldbook home (fieldbook setup's own code for it too)
#
# No param block: every argument is fieldbook setup's, passed on as it is.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

# Written in by the build from pin/pin.json.
$NodeVersion = '@NODE_VERSION@'
$NodeBaseUrl = '@NODE_BASE_URL@'
$NodeSha256 = @{ x64 = '@NODE_SHA256_WIN_X64@'; arm64 = '@NODE_SHA256_WIN_ARM64@' }
# The SHA-256 of the list of the files each archive unpacks into, as written below (scripts/pin-node-files.mjs).
$NodeFilesSha256 = @{ x64 = '@NODE_FILES_SHA256_WIN_X64@'; arm64 = '@NODE_FILES_SHA256_WIN_ARM64@' }
# The oldest Windows Fieldbook takes: Windows 10 version 1809 (system.ts, WINDOWS_NEEDED).
$WindowsBuildNeeded = 17763
# The list of Node's files and their SHA-256, beside them, sorted by path (fieldbook doctor and update check it, and
# its SHA-256 is the pinned one above).
$Sums = '.fieldbook-sha256sums'

# Where both its outputs are read by a program (the extension's first run), they are written in UTF-8: Windows
# PowerShell 5.1 writes the console's code page otherwise, which spoils a path with a name outside it. (Not where one
# is a console: that would change the console's own code page.)
if ([Console]::IsOutputRedirected -and [Console]::IsErrorRedirected) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) }

$arguments = @($args | ForEach-Object { [string]$_ })
$events = $arguments -contains '--events'
function Say([string]$Text) { if ($events) { [Console]::Error.WriteLine($Text) } else { [Console]::Out.WriteLine($Text) } }
# An event for the program that runs setup.ps1 with --events: its type and one word of state, nothing else.
function Event([string]$State) { if ($events) { [Console]::Out.WriteLine('{"type":"node","state":"' + $State + '"}') } }
function Fail([int]$Code, [string]$Text) {
  [Console]::Error.WriteLine("setup.ps1: $Text")
  exit $Code
}

$here = $PSScriptRoot
$core = Join-Path $here 'fieldbook.js'
if (-not (Test-Path -LiteralPath $core -PathType Leaf) -or -not (Test-Path -LiteralPath (Join-Path $here 'pin\pin.json') -PathType Leaf)) {
  Fail 27 "$here is not a whole Fieldbook release bundle (fieldbook.js and pin\ belong beside setup.ps1). Unpack the bundle again."
}

# Node reads these when it starts: none of them is to change what Fieldbook trusts over HTTPS, or what it runs.
foreach ($name in @('NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED')) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }

if ($arguments -contains '-h' -or $arguments -contains '--help') {
  Say 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 [--server NAME] [--pair | --token-file FILE]'
  Say '         [--ca-sha256 FINGERPRINT] [--https | --http] [--network SETTING] [--web-search on|off] [--yes] [--dry-run]'
  Say '         [--events [--token-stdin]]'
  Say '       powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 --install-only [--yes] [--dry-run] [--events]'
  Say "(or setup.cmd with the same options). It installs Node $NodeVersion for Fieldbook, then runs fieldbook setup with them."
  Say 'Its own exit codes: 20 not Windows, 21 not x86-64 or arm64, 22 Windows older than 10 version 1809, 23 .NET cannot'
  Say 'unpack zip archives, 24 the download failed, 25 the archive is not the pinned one, 26 it could not be unpacked, 27 the'
  Say 'bundle is not whole, 28 LOCALAPPDATA or FIELDBOOK_HOME is not usable, 29 Fieldbook''s folders cannot be written; and'
  Say '17, another setup is running in this Fieldbook home. fieldbook setup --help says the rest, once Node is installed.'
  exit 0
}
$dryRun = $arguments -contains '--dry-run'

# This computer.
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { Fail 20 'this is Fieldbook''s setup for Windows; setup.sh is the one for Linux and macOS.' }
$build = [Environment]::OSVersion.Version.Build
if ($build -lt $WindowsBuildNeeded) { Fail 22 "this is Windows build $build, and Fieldbook needs Windows 10 version 1809 (build $WindowsBuildNeeded) or newer." }
# The processor, not this PowerShell's: a 32-bit PowerShell on 64-bit Windows says x86 in PROCESSOR_ARCHITECTURE.
$processor = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
switch ($processor) {
  'AMD64' { $arch = 'x64' }
  'ARM64' { $arch = 'arm64' }
  default { Fail 21 "Fieldbook runs on x86-64 and arm64, and this computer is $processor." }
}
try { Add-Type -AssemblyName System.IO.Compression.FileSystem } catch { Fail 23 "it needs .NET's zip support (.NET Framework 4.5 or newer, which Windows 10 and 11 have): $($_.Exception.Message)" }
$sha = $NodeSha256[$arch]
$filesSha = $NodeFilesSha256[$arch]

# Where Fieldbook's files go: as fieldbook works it out (FIELDBOOK_HOME, or %LOCALAPPDATA%\Fieldbook).
function IsDrivePath([string]$Path) { return $Path -match '^[A-Za-z]:\\' -and $Path.Substring(2) -notmatch '[\x00-\x1f"*?<>|/:]' }
if ($env:FIELDBOOK_HOME) {
  $root = $env:FIELDBOOK_HOME.TrimEnd('\')
  if (-not (IsDrivePath "$root\") -or $root -match '\\\.\.?(\\|$)' -or $root -match '\\\\') { Fail 28 "FIELDBOOK_HOME must name a folder plainly, by its full path on a drive (C:\...), without . or .. in it (it is `"$($env:FIELDBOOK_HOME)`")." }
  $profileFolder = [Environment]::GetFolderPath('UserProfile').TrimEnd('\')
  if ($profileFolder -ieq $root -or $profileFolder.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
    Fail 28 "FIELDBOOK_HOME is $root, your profile folder or a folder that holds it. Fieldbook puts folders named data, config, state, cache and bin there, so it needs a folder of its own: give it a new one, such as $root\fieldbook."
  }
  # In the profile only, for now (paths.ts says the same): a folder elsewhere takes the permissions of the folder it is
  # made in, which commonly let every account of the computer read it.
  if (-not $root.StartsWith("$profileFolder\", [StringComparison]::OrdinalIgnoreCase)) {
    Fail 28 "FIELDBOOK_HOME must be a folder in your profile folder ($profileFolder), such as $profileFolder\fieldbook: a folder elsewhere would let other accounts of this computer read Fieldbook's files."
  }
  foreach ($name in @('data', 'config', 'state', 'cache')) {
    $own = Join-Path $root $name
    if (Test-Path -LiteralPath $own) {
      if ((Get-Item -LiteralPath $own -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail 28 "in FIELDBOOK_HOME, $own is a link: Fieldbook uses only folders of its own there. Give it a new folder of its own, such as $root\fieldbook." }
      if (-not (Test-Path -LiteralPath (Join-Path $root 'data\install.json')) -and -not (Test-Path -LiteralPath (Join-Path $root 'data\made-folders'))) {
        Fail 28 "FIELDBOOK_HOME, $root, already holds $name, and it is not Fieldbook's. Give it a new folder of its own, such as $root\fieldbook."
      }
    }
  }
} else {
  $local = $env:LOCALAPPDATA
  if (-not $local -or -not (IsDrivePath "$($local.TrimEnd('\'))\")) { Fail 28 'LOCALAPPDATA is not set to a folder, so where Fieldbook goes cannot be told.' }
  $root = Join-Path $local.TrimEnd('\') 'Fieldbook'
}
$data = Join-Path $root 'data'
$cache = Join-Path $root 'cache'
$nodeDir = Join-Path $data "node\$NodeVersion"
$file = "node-v$NodeVersion-win-$arch.zip"
$url = "$NodeBaseUrl$file"

# A file's SHA-256, in lowercase hex.
$hasher = [Security.Cryptography.SHA256]::Create()
function Sha256Of([string]$Path) {
  $stream = [IO.File]::OpenRead($Path)
  try { return -join ($hasher.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose() }
}
function Sha256OfBytes([byte[]]$Bytes) { return -join ($hasher.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') }) }

# The list of a folder's files as fieldbook writes it (node-files.ts, filesList): for each file below it, but the list
# itself, "<SHA-256>  ./<path with />", sorted by path (ordinal: byte by byte for these names), one a line (LF).
function FilesList([string]$Folder) {
  $base = (Resolve-Path -LiteralPath $Folder).ProviderPath.TrimEnd('\')
  $files = New-Object System.Collections.Generic.List[string]
  foreach ($item in [IO.Directory]::EnumerateFiles($base, '*', [IO.SearchOption]::AllDirectories)) {
    $relative = $item.Substring($base.Length + 1).Replace('\', '/')
    if ($relative -ceq $Sums) { continue }
    $files.Add("./$relative")
  }
  $sorted = $files.ToArray()
  [Array]::Sort($sorted, [StringComparer]::Ordinal)
  $text = New-Object Text.StringBuilder
  foreach ($path in $sorted) { [void]$text.Append((Sha256Of (Join-Path $base $path.Substring(2).Replace('/', '\')))).Append('  ').Append($path).Append("`n") }
  return $text.ToString()
}

# Whether a copy of Node is there and whole: its list of files is the pinned one, every file in it still has its
# SHA-256, and nothing is beside node.exe that the list does not have (a program or a DLL there would run with it).
function Whole([string]$Folder) {
  $list = Join-Path $Folder $Sums
  if (-not (Test-Path -LiteralPath (Join-Path $Folder 'node.exe') -PathType Leaf) -or -not (Test-Path -LiteralPath $list -PathType Leaf)) { return $false }
  $bytes = [IO.File]::ReadAllBytes($list)
  if ((Sha256OfBytes $bytes) -ne $filesSha) { return $false }
  $listed = @{}
  foreach ($line in ([Text.Encoding]::UTF8.GetString($bytes) -split "`n")) {
    if ($line -eq '') { continue }
    if ($line -cnotmatch '^([0-9a-f]{64})  \./(.+)$') { return $false }
    $path = $Matches[2]
    $listed[$path.Split('/')[0]] = $true
    $full = Join-Path $Folder $path.Replace('/', '\')
    if (-not (Test-Path -LiteralPath $full -PathType Leaf) -or (Sha256Of $full) -ne $Matches[1]) { return $false }
  }
  foreach ($item in @(Get-ChildItem -LiteralPath $Folder -Force)) {
    if ($item.Name -ceq $Sums) { continue }
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $listed.ContainsKey($item.Name)) { return $false }
  }
  return $true
}

# The archive's SHA-256 is the pinned one.
function Pinned([string]$Path) { return (Test-Path -LiteralPath $Path -PathType Leaf) -and (Sha256Of $Path) -eq $sha }

# Download the archive to $Path, and check it.
function Download([string]$Path) {
  Say "Downloading Node $NodeVersion for $arch from nodejs.org..."
  Event 'downloading'
  Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  # Windows PowerShell 5.1 may offer TLS 1.0 alone by default: nodejs.org takes 1.2 and 1.3.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Path
  } catch {
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($_.Exception -is [IO.IOException]) { Fail 29 "the download of $url could not be written in $(Split-Path $Path). Is the disk full? Make room there, then run setup again." }
    Fail 24 "the download of $url failed ($($_.Exception.Message -replace '\s+', ' ')). Check the network connection (and the proxy, if one is set), then run setup again."
  }
  if (-not (Pinned $Path)) {
    Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    Fail 25 "the archive downloaded from $url is not the one Fieldbook pins: its SHA-256 differs. It was deleted. Run setup again; if it happens again, the download is being changed on its way."
  }
}

# This process, as the lock names it: its ID and when it started (UTC, as YYYYMMDDHHMMSS: setup-lock.ts says it so).
function StartOf([int]$Id) {
  try { return (Get-Process -Id $Id -ErrorAction Stop).StartTime.ToUniversalTime().ToString('yyyyMMddHHmmss') } catch { return '' }
}
$selfStart = StartOf $PID

# Unpack the archive $Zip into the folder $Target, with the list of its files, all or nothing. What a run that was
# stopped while it unpacked left beside it goes first.
function Unpack([string]$Zip, [string]$Target) {
  Event 'unpacking'
  $parent = Split-Path $Target
  foreach ($left in @(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$(Split-Path $Target -Leaf).part-*" })) {
    $owner = $left.Name.Substring($left.Name.LastIndexOf('.part-') + 6)
    $holder, $since = $owner.Split('-', 2)
    if ($holder -cnotmatch '^[0-9]+$') { continue }
    if ([int]$holder -ne $PID -and (Alive ([int]$holder) $since)) { continue }
    Remove-Item -LiteralPath $left.FullName -Recurse -Force
  }
  $part = "$Target.part-$PID-$selfStart"
  $inner = "$part-zip"
  Remove-Item -LiteralPath $part, $inner -Recurse -Force -ErrorAction SilentlyContinue
  try {
    [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $inner)
    $top = @(Get-ChildItem -LiteralPath $inner -Force)
    if ($top.Count -ne 1 -or -not $top[0].PSIsContainer) { throw 'the archive does not hold one folder' }
    Move-Item -LiteralPath $top[0].FullName -Destination $part
    Remove-Item -LiteralPath $inner -Recurse -Force
  } catch {
    Remove-Item -LiteralPath $part, $inner -Recurse -Force -ErrorAction SilentlyContinue
    Fail 26 "the Node archive could not be unpacked into $parent ($($_.Exception.Message -replace '\s+', ' ')). Is there room?"
  }
  try {
    $list = FilesList $part
    [IO.File]::WriteAllText((Join-Path $part $Sums), $list, (New-Object Text.UTF8Encoding($false)))
  } catch {
    Remove-Item -LiteralPath $part -Recurse -Force -ErrorAction SilentlyContinue
    Fail 26 "the list of Node's files could not be written in $parent."
  }
  if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
  Move-Item -LiteralPath $part -Destination $Target
}

# Whether process $Id is there, whoever's it is, and, where $Since says when it started, started then.
function Alive([int]$Id, [string]$Since) {
  if ($Id -le 0) { return $false }
  if (-not (Get-Process -Id $Id -ErrorAction SilentlyContinue)) { return $false }
  if (-not $Since) { return $true }
  $now = StartOf $Id
  return $now -eq '' -or $now -eq $Since
}

# A dry run writes nothing of Fieldbook's: with no Node of its own yet, it gets one in a temporary folder.
if ($dryRun -and -not (Whole $nodeDir)) {
  Say "Would download Node $NodeVersion for $arch from $url, check its SHA-256, and unpack it into $nodeDir."
  $temp = Join-Path ([IO.Path]::GetTempPath()) "fieldbook-dry-run-$([Guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path $temp | Out-Null
  try {
    Download (Join-Path $temp $file)
    Unpack (Join-Path $temp $file) (Join-Path $temp 'node')
    # 'Continue' around the core: see the hand-over below.
    $ErrorActionPreference = 'Continue'
    & (Join-Path $temp 'node\node.exe') $core setup @arguments
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
  } finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
  exit $code
}

# One setup at a time in this home: the lock fieldbook setup keeps for its whole run (setup/cli/src/setup-lock.ts), in
# the data folder, holding this process's ID and start time. The core this runs keeps it (it is told whose it is), and
# this lets it go when the core is done. A lock whose holder is gone is taken over, under a claim of its own.
$lock = Join-Path $data 'setup.lock'
$me = if ($selfStart) { "$PID $selfStart" } else { "$PID" }
$locked = $false
function Holder([string]$Path) {
  try { $line = @([IO.File]::ReadAllLines($Path))[0] } catch { return $null }
  if ($line -cnotmatch '^([0-9]+)(?: ([0-9]+))?\s*$') { return @(0, '') }
  return @([int]$Matches[1], $(if ($Matches[2]) { $Matches[2] } else { '' }))
}
function Running([string]$Path) {
  $holder = Holder $Path
  if ($null -eq $holder) { return $false }
  return Alive $holder[0] $holder[1]
}
function PlainOrNone([string]$Path) {
  if ((Test-Path -LiteralPath $Path) -and (((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Test-Path -LiteralPath $Path -PathType Container))) {
    Fail 29 "$Path is not a plain file (a link, or a folder): Fieldbook does not use it as its setup lock. Remove it, then run setup again."
  }
}
function CreateNew([string]$Path, [string]$Text) {
  try {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  } catch [IO.IOException] { return $false }
  try { $bytes = [Text.Encoding]::ASCII.GetBytes("$Text`n"); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  return $true
}
function TakeLock {
  for ($try = 0; $try -lt 5; $try++) {
    PlainOrNone $lock
    PlainOrNone "$lock.claim"
    if (CreateNew $lock $me) { $script:locked = $true; return }
    if (Running $lock) {
      $holder = (Holder $lock)[0]
      $said = "Fieldbook's setup is running already (process $holder), in another window or a terminal. Wait for it to end, then run setup again. If no setup is running (one was stopped by force, and another program has its process ID now), remove $lock, then run setup again."
      if ($events) {
        $json = ($said -replace '[\x00-\x1f]', '' -replace '\\', '\\' -replace '"', '\"')
        [Console]::Out.WriteLine('{"type":"failed","code":17,"reason":"setup-running","message":"' + $json + '","fix":[]}')
        [Console]::Out.WriteLine('{"type":"done","code":17}')
      }
      Fail 17 $said
    }
    if (CreateNew "$lock.claim" $me) {
      if (-not (Running $lock)) { Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue }
      Remove-Item -LiteralPath "$lock.claim" -Force -ErrorAction SilentlyContinue
    } elseif (-not (Running "$lock.claim")) {
      Remove-Item -LiteralPath "$lock.claim" -Force -ErrorAction SilentlyContinue
    }
  }
  Fail 17 "Fieldbook's setup lock ($lock) could not be taken. Is another setup running? If not, remove the file and run setup again."
}
# Let go of the lock where it still names this process.
function ReleaseLock {
  if (-not $script:locked) { return }
  $holder = Holder $lock
  if ($null -ne $holder -and $holder[0] -eq $PID) { Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue }
}

# The folders on the way that are not there yet: fieldbook setup notes them, and uninstall removes them when empty.
function MissingAbove([string]$Folder) {
  $found = @()
  $profileFolder = [Environment]::GetFolderPath('UserProfile').TrimEnd('\')
  $at = Split-Path $Folder
  while ($at -and -not (Test-Path -LiteralPath $at) -and $at -ine $profileFolder) {
    $found += $at
    $at = Split-Path $at
  }
  return $found
}

$code = 1
try {
  if (Test-Path -LiteralPath $data -PathType Container) { TakeLock }
  Event 'checking'
  $made = @()
  if (Whole $nodeDir) {
    Say "Node $NodeVersion is installed in $nodeDir, and whole."
    Event 'ready'
  } else {
    $made = @(@(MissingAbove $data) + @(MissingAbove $cache) | Select-Object -Unique)
    try {
      New-Item -ItemType Directory -Force -Path (Join-Path $data 'node'), $cache | Out-Null
      if ($made.Count -gt 0) { [IO.File]::AppendAllText((Join-Path $data 'made-folders'), (($made | ForEach-Object { "$_`n" }) -join ''), (New-Object Text.UTF8Encoding($false))) }
    } catch {
      Fail 29 "Fieldbook's folders cannot be made in $(Split-Path $data) ($($_.Exception.Message -replace '\s+', ' ')): you may not write there, or the disk is full. Make room, or give Fieldbook a new folder of its own in your profile folder: set FIELDBOOK_HOME=$([Environment]::GetFolderPath('UserProfile'))\fieldbook."
    }
    if (-not $locked) { TakeLock }
    $archive = Join-Path $cache $file
    if (Pinned $archive) { Say "Using the Node archive downloaded before ($archive)." }
    else {
      Download "$archive.part"
      Move-Item -LiteralPath "$archive.part" -Destination $archive -Force
    }
    Unpack $archive $nodeDir
    Say "Installed Node $NodeVersion in $nodeDir."
    Event 'ready'
  }

  # The hand-over: the core keeps the lock under this process's ID and start time (FIELDBOOK_SETUP_LOCK_HOLDER, whose
  # process is the core's parent), and this lets it go when the core ends.
  $env:FIELDBOOK_BOOTSTRAP_MADE = ($made -join "`n")
  $env:FIELDBOOK_SETUP_LOCK_HOLDER = $me
  # With 'Continue', not 'Stop', while the core runs: where this script's error output is redirected, Windows PowerShell
  # 5.1 turns each line the core writes there into an error record, which 'Stop' would make end this script at the
  # first. The core's own output is not taken in here (not in a function, nor assigned): it goes straight out.
  $ErrorActionPreference = 'Continue'
  & (Join-Path $nodeDir 'node.exe') $core setup @arguments
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
} finally {
  ReleaseLock
  $hasher.Dispose()
}
exit $code
