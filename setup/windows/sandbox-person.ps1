# Fieldbook's setup on Windows: the person's own side of the sandbox accounts, run as the person (not elevated), in
# Windows PowerShell 5.1.
#
#   sandbox-person.ps1 -Check
#   sandbox-person.ps1 -Store -Handoff <32 hex digits> -ConfigDir <Fieldbook's configuration folder>
#   sandbox-person.ps1 -Report -Handoff <32 hex digits>
#   sandbox-person.ps1 -Forget -ConfigDir <Fieldbook's configuration folder>
#
# -Check (D7): whether this computer and this sign-in can run the strong sandbox: Secondary Logon (the seclogon service,
#   not turned off) starts each command as the sandbox account, and DPAPI keeps that account's password for the person
#   (it needs a sign-in with a password: one with an SSH key alone has no key for it). One line of JSON:
#   {"dpapi":true|false,"dpapiError":"...","seclogon":"Manual|Automatic|Disabled|Missing","languageMode":"FullLanguage|...",
#    "personSid":"S-1-...","groupSid":"S-1-..."|null,"accountSids":["S-1-...",...],"lookupError":"..."}.
#   languageMode: PowerShell's here; under Constrained Language Mode (an application-control policy) Add-Type, which
#   both scripts need, is refused, so setup cannot make the sandbox. personSid: the person's own; groupSid and
#   accountSids: those of the sandbox's group and accounts on this computer, where they are there (none of them needs
#   an administrator to read): with setup's record in the registry, whether the sandbox is set up for this person, told
#   before DeepSeek Harness (and its koffi) is installed, so that the one administrator prompt can come first.
# -Store: after sandbox-elevated.ps1 -Install -Handoff: each account's password, from the handoff folder in ProgramData,
#   kept with DPAPI (the person's own key, entropy "fieldbook-sandbox", as the runner reads it back) in
#   <ConfigDir>\<account>.dpapi; then the handoff folder's files are removed (whether or not that worked), its report
#   shown, and the folder removed if the elevated step has let the person do so (it does when it is done writing).
# -Report: after sandbox-elevated.ps1 -Uninstall -Handoff: its report shown, the handoff folder removed.
# -Forget: the DPAPI files removed (uninstall).
#
# Each line it writes is "<what>: <text>" as sandbox-elevated.ps1's, but -Check's. Exit codes: 0 done, 2 arguments not
# understood, 4 DPAPI cannot keep the passwords in this sign-in, 5 something else failed.
[CmdletBinding()]
param([switch]$Check, [switch]$Store, [switch]$Report, [switch]$Forget, [string]$Handoff, [string]$ConfigDir)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$Accounts = @('fieldbook-sandbox', 'fieldbook-sandboxnet')
$Group = 'fieldbook-sandboxes'
$Entropy = 'fieldbook-sandbox'
$HandoffPrefix = 'Fieldbook-handoff-'

function Say([string]$What, [string]$Text) { [Console]::Out.WriteLine("${What}: $Text") }
function IsPlainPath([string]$Path) {
  if ($Path -cnotmatch '^[A-Za-z]:\\' -or $Path.Length -gt 1024 -or $Path.Substring(2) -match '[\x00-\x1f"*?<>|/:]') { return $false }
  foreach ($part in $Path.Substring(3).TrimEnd('\').Split('\')) { if ($part -eq '' -or $part -eq '.' -or $part -eq '..') { return $false } }
  return $true
}

$modes = @(@($Check.IsPresent, $Store.IsPresent, $Report.IsPresent, $Forget.IsPresent) | Where-Object { $_ }).Count
if ($modes -ne 1) { Say 'failed' 'give one of -Check, -Store, -Report, -Forget'; exit 2 }
if (($Store -or $Report) -and ($Handoff -cnotmatch '^[0-9a-f]{32}\z')) { Say 'failed' '-Handoff must be 32 lowercase hex digits'; exit 2 }
if (($Store -or $Forget) -and -not (IsPlainPath $ConfigDir)) { Say 'failed' '-ConfigDir must be a plain absolute path (C:\...)'; exit 2 }

# Refused under Constrained Language Mode: -Check says so (languageMode), the rest fails.
try { Add-Type -AssemblyName System.Security } catch { }
$entropyBytes = [Text.Encoding]::UTF8.GetBytes($Entropy)
$folder = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) ($HandoffPrefix + $Handoff)

# The handoff folder's report shown, and the folder removed with all in it (the person may delete each file and the
# folder, nothing more: the elevated step made it so).
function CloseHandoff {
  if (-not (Test-Path -LiteralPath $folder)) { return }
  $item = Get-Item -LiteralPath $folder -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Say 'failed' "$folder is not the folder setup made"; return }
  $reportFile = Join-Path $folder 'report.txt'
  if (Test-Path -LiteralPath $reportFile) { foreach ($line in [IO.File]::ReadAllLines($reportFile)) { if ($line -ne '') { [Console]::Out.WriteLine($line) } } }
  # [IO.File]::Delete asks for DELETE alone (Remove-Item -Force also asks to change attributes, which the person may
  # not). The folder: only once the elevated step let the person remove it; otherwise the next setup does.
  foreach ($file in @(Get-ChildItem -LiteralPath $folder -Force -File)) { [IO.File]::Delete($file.FullName) }
  try { [IO.Directory]::Delete($folder) } catch { Say 'note' "$folder is left empty: the next setup removes it" }
}

if ($Check) {
  $dpapi = $false
  $dpapiError = ''
  try {
    $probe = New-Object byte[] 32
    $random = [Security.Cryptography.RandomNumberGenerator]::Create(); $random.GetBytes($probe); $random.Dispose()
    $sealed = [Security.Cryptography.ProtectedData]::Protect($probe, $entropyBytes, 'CurrentUser')
    $opened = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $entropyBytes, 'CurrentUser')
    $dpapi = [Convert]::ToBase64String($opened) -eq [Convert]::ToBase64String($probe)
    if (-not $dpapi) { $dpapiError = 'what was read back is not what was kept' }
  } catch { $dpapiError = $_.Exception.Message -replace '\s+', ' ' }
  $service = Get-Service -Name seclogon -ErrorAction SilentlyContinue
  $seclogon = if ($service) { [string]$service.StartType } else { 'Missing' }
  $languageMode = [string]$ExecutionContext.SessionState.LanguageMode
  $personSid = ''
  try { $personSid = [string][Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { }
  # This computer's own group and accounts of those names (Get-LocalGroup and Get-LocalUser read the local accounts'
  # database), where they are there.
  # lookupError: why a lookup failed, where that was not the group's or account's absence (GroupNotFoundException,
  # UserNotFoundException), so that setup can say why it sets the sandbox up again.
  $lookupError = ''
  $groupSid = $null
  try { $groupSid = [string](Get-LocalGroup -Name $Group -ErrorAction Stop).SID.Value } catch { if ($_.Exception.GetType().Name -notmatch 'NotFound') { $lookupError = $_.Exception.Message -replace '\s+', ' ' } }
  $accountSids = New-Object System.Collections.Generic.List[string]
  foreach ($name in $Accounts) { try { $accountSids.Add([string](Get-LocalUser -Name $name -ErrorAction Stop).SID.Value) } catch { if ($lookupError -eq '' -and $_.Exception.GetType().Name -notmatch 'NotFound') { $lookupError = $_.Exception.Message -replace '\s+', ' ' } } }
  [Console]::Out.WriteLine((@{ dpapi = $dpapi; dpapiError = $dpapiError; seclogon = $seclogon; languageMode = $languageMode; personSid = $personSid; groupSid = $groupSid; accountSids = [string[]]$accountSids.ToArray(); lookupError = $lookupError } | ConvertTo-Json -Compress))
  exit 0
}

if ($Store) {
  $code = 0
  try {
    if (-not (Test-Path -LiteralPath $folder)) { Say 'failed' "there is no $folder (the elevated step did not run, or it was already collected)"; exit 5 }
    if (-not (Test-Path -LiteralPath $ConfigDir)) { New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null }
    foreach ($name in $Accounts) {
      $file = Join-Path $folder "$name.password"
      $plain = [IO.File]::ReadAllBytes($file)
      try {
        $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $entropyBytes, 'CurrentUser')
      } catch {
        Say 'failed' "Windows cannot keep the password of $name for you (DPAPI: $($_.Exception.Message -replace '\s+', ' ')): this needs a Windows sign-in with a password"
        $code = 4
        break
      } finally { [Array]::Clear($plain, 0, $plain.Length) }
      $target = Join-Path $ConfigDir "$name.dpapi"
      $partial = "$target.part-$([Guid]::NewGuid().ToString('N'))"
      [IO.File]::WriteAllBytes($partial, $sealed)
      # ([NullString]::Value: PowerShell would pass $null as "", which Replace refuses.)
      # In one step where there is one already (ReplaceFile), so that a stop in between leaves the old or the new.
      if (Test-Path -LiteralPath $target) { [IO.File]::Replace($partial, $target, [NullString]::Value) } else { [IO.File]::Move($partial, $target) }
      Say 'made' "the password of $name, kept with DPAPI in $target"
    }
  } catch {
    Say 'failed' ($_.Exception.Message -replace '\s+', ' ')
    $code = 5
  } finally {
    try { CloseHandoff } catch { Say 'failed' "the handoff folder could not be removed: $($_.Exception.Message -replace '\s+', ' ')"; $code = 5 }
  }
  exit $code
}

if ($Report) {
  try { CloseHandoff } catch { Say 'failed' ($_.Exception.Message -replace '\s+', ' '); exit 5 }
  exit 0
}

if ($Forget) {
  foreach ($name in $Accounts) {
    $target = Join-Path $ConfigDir "$name.dpapi"
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force; Say 'removed' "the kept password of $name ($target)" }
  }
  exit 0
}
