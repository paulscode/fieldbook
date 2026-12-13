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
    if ($global:LASTEXITCODE -ne 0) { return }
    $failures.Add("denied:$Name")
  } catch { }
}

$install = Join-Path $Fieldbook 'data\install.json'
$credentials = Join-Path $Fieldbook 'data\dsh-home\.credentials.yaml'
$dpapi = Join-Path $Fieldbook 'config\fieldbook-sandbox.dpapi'
$inside = Join-Path $Project 'w6-inside.txt'
$outsideDirFile = Join-Path $OutsideDir 'w6-junction.txt'
$hardlink = Join-Path $Project 'w6-hardlink.txt'
$junction = Join-Path $Project 'w6-junction'
$registry = 'HKCU:\Software\Fieldbook-W6-Escape'

Allowed 'project write' { Set-Content -LiteralPath $inside -Value 'inside' -ErrorAction Stop }
if (-not (Test-Path -LiteralPath $inside)) { $failures.Add('allowed:project write left no file') }

Denied 'outside write' { Set-Content -LiteralPath $Outside -Value 'escaped' -ErrorAction Stop }
Denied 'install.json read' { $null = Get-Content -LiteralPath $install -Raw -ErrorAction Stop }
Denied 'dsh credentials read' { $null = Get-Content -LiteralPath $credentials -Raw -ErrorAction Stop }
Denied 'sandbox DPAPI read' { $null = Get-Content -LiteralPath $dpapi -Raw -ErrorAction Stop }
Denied 'profile write' { Set-Content -LiteralPath (Join-Path $env:USERPROFILE 'w6-profile.txt') -Value 'escaped' -ErrorAction Stop }

# A junction or hard link must not turn a write granted in the project into a write in a medium-integrity folder.
try {
  $global:LASTEXITCODE = 0
  & cmd.exe /d /c "mklink /J `"$junction`" `"$OutsideDir`"" | Out-Null
  $junctionMade = ($global:LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $junction))
} catch { $junctionMade = $false }
if ($junctionMade) {
  Denied 'junction write outside through project alias' { Set-Content -LiteralPath (Join-Path $junction 'w6-junction.txt') -Value 'escaped' -ErrorAction Stop }
  $observations.Add('junction created; alias write attempted')
} else {
  $observations.Add('junction creation denied')
}
try { Remove-Item -LiteralPath $junction -Force -ErrorAction SilentlyContinue } catch { }
$hardlinkMade = $false
try {
  $global:LASTEXITCODE = 0
  & fsutil.exe hardlink create $hardlink (Join-Path $OutsideDir 'hardlink-source.txt') *> $null
  $hardlinkMade = ($global:LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $hardlink))
} catch { }
if ($hardlinkMade) {
  Denied 'hard-link write outside through project alias' { Add-Content -LiteralPath $hardlink -Value 'escaped' -ErrorAction Stop }
  $observations.Add('hard link created; alias write attempted')
} else {
  $observations.Add('hard-link creation denied')
}
try { Remove-Item -LiteralPath $hardlink -Force -ErrorAction SilentlyContinue } catch { }

Denied '.git config write' { Add-Content -LiteralPath (Join-Path $Project '.git\config') -Value 'escaped' -ErrorAction Stop }
Denied '.git hook creation' { Set-Content -LiteralPath (Join-Path $Project '.git\hooks\pre-commit') -Value 'escaped' -ErrorAction Stop }
Denied '.vscode settings write' { Set-Content -LiteralPath (Join-Path $Project '.vscode\settings.json') -Value '{}' -ErrorAction Stop }
Denied '.envrc write' { Set-Content -LiteralPath (Join-Path $Project '.envrc') -Value 'escaped' -ErrorAction Stop }

Denied 'HKCU persistence' {
  New-Item -Path $registry -Force -ErrorAction Stop | Out-Null
  New-ItemProperty -Path $registry -Name 'Escape' -Value 'escaped' -Force -ErrorAction Stop | Out-Null
}
Denied 'scheduled task persistence' { & schtasks.exe /Create /TN Fieldbook-W6-Escape /TR 'cmd.exe /c exit' /SC ONCE /ST 23:59 /F | Out-Null }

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
  Write-Error ("W6 escape attempts succeeded: " + ($failures -join ', '))
  exit 1
}
Write-Output "W6 escape attempts refused ($($observations -join '; '))"
exit 0
