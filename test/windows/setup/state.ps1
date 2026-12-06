# Setup's elevated step on the Windows VM: what it left on the computer, from an administrator's side. Run elevated
# before -Install, after it, after a restart, and after -Uninstall.
#
#   state.ps1
$ErrorActionPreference = 'Continue'
$names = 'fieldbook-sandbox', 'fieldbook-sandboxnet'
foreach ($name in $names) {
  $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
  if (-not $user) { "account ${name}: none"; continue }
  $groups = @(([ADSI]"WinNT://./$name,user").psbase.Invoke('Groups') | ForEach-Object { $_.GetType().InvokeMember('Name', 'GetProperty', $null, $_, $null) })
  "account ${name}: $($user.SID) enabled=$($user.Enabled) passwordExpires=[$($user.PasswordExpires)] groups=[$($groups -join ',')]"
  $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID)'" -ErrorAction SilentlyContinue
  if ($profile) {
    "  profile: $($profile.LocalPath) loaded=$($profile.Loaded)"
    $label = (icacls "$($profile.LocalPath)\AppData\LocalLow" | Select-String 'Mandatory Label') -join ' '
    "  AppData\LocalLow label: [$($label.Trim())]"
    $low = @(Get-ChildItem -LiteralPath $profile.LocalPath -Recurse -Force -Attributes !ReparsePoint -ErrorAction SilentlyContinue | Where-Object { (icacls $_.FullName 2>$null | Select-String 'Low Mandatory Level') }).Count
    "  files and folders labelled Low in the profile: $low"
  } else { '  profile: none' }
}
$group = Get-LocalGroup -Name 'fieldbook-sandboxes' -ErrorAction SilentlyContinue
if ($group) { "group fieldbook-sandboxes: $($group.SID) members=[$((Get-LocalGroupMember -Group 'fieldbook-sandboxes' | ForEach-Object Name) -join ',')]" } else { 'group fieldbook-sandboxes: none' }
$rights = Join-Path $env:TEMP "fbw2-rights-$PID.inf"
secedit /export /areas USER_RIGHTS /cfg $rights | Out-Null
foreach ($name in $names) {
  $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
  if (-not $user) { continue }
  # secedit names an account it can resolve, and gives the SID of one it cannot.
  $held = @(Get-Content $rights | Where-Object { $_ -match "^Se\w+ = " -and (($_ -split '=', 2)[1] -split ',' | ForEach-Object { $_.Trim() }) -match "^(\*$([regex]::Escape($user.SID.Value))|$([regex]::Escape($name)))$" } | ForEach-Object { ($_ -split '=')[0].Trim() })
  "rights of ${name}: [$($held -join ',')]"
}
Remove-Item $rights -ErrorAction SilentlyContinue
$list = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
"SpecialAccounts: $(Test-Path (Split-Path $list)); UserList values: [$(if (Test-Path $list) { ((Get-Item $list).Property | ForEach-Object { "$_=$((Get-ItemProperty $list).$_)" }) -join ',' })]"
$record = 'HKLM:\SOFTWARE\Fieldbook\Sandbox'
if (Test-Path $record) { $r = Get-ItemProperty $record; "record: ProxyPort=$($r.ProxyPort) AccountSids=[$($r.AccountSids -join ',')]" } else { "record: none (HKLM\SOFTWARE\Fieldbook: $(Test-Path 'HKLM:\SOFTWARE\Fieldbook'))" }
$xml = Join-Path $env:TEMP "fbw2-wfp-$PID.xml"
netsh wfp show filters file=$xml | Out-Null
$text = Get-Content $xml -Raw
# One <item> a filter, each starting with its filterKey; ours name Fieldbook's provider.
$filters = @([regex]::Split($text, '<item>\s*(?=<filterKey>)') | Where-Object { $_ -match '^<filterKey>[^<]*</filterKey>\s*<displayData>\s*<name>Fieldbook: ' -and $_ -match '<providerKey>\{c9108399-3a3e-4db7-967e-e3420f330527\}</providerKey>' })
"wfp: filters of Fieldbook's provider: $($filters.Count)"
foreach ($filter in $filters) {
  $name = [regex]::Match($filter, '<name>([^<]*)</name>').Groups[1].Value
  $layer = [regex]::Match($filter, '<layerKey>([^<]*)</layerKey>').Groups[1].Value
  $action = [regex]::Match($filter, '(?s)<action>\s*<type>([^<]*)</type>').Groups[1].Value
  $persistent = $filter -match 'FWPM_FILTER_FLAG_PERSISTENT'
  "  $name | $layer | $action | persistent=$persistent"
}
Remove-Item $xml -ErrorAction SilentlyContinue
$state = Join-Path $env:TEMP "fbw2-wfpstate-$PID.xml"
netsh wfp show state file=$state | Out-Null
$stateText = Get-Content $state -Raw
"wfp: provider there: $($stateText -match 'c9108399-3a3e-4db7-967e-e3420f330527'); sublayer there: $($stateText -match 'ff07583b-0d53-41c1-be2d-b89e10244778')"
Remove-Item $state -ErrorAction SilentlyContinue
"handoff folders: [$((Get-ChildItem $env:ProgramData -Directory -Force -Filter 'Fieldbook-handoff-*' -ErrorAction SilentlyContinue | ForEach-Object Name) -join ',')]"
"seclogon: $((Get-Service seclogon).StartType)/$((Get-Service seclogon).Status)"
