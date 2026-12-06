# Windows sandbox runner tests on a disposable Windows VM: the temporary test person. Run elevated (an administrator's
# SSH session). The sandbox accounts and their group are the real ones, made by setup's elevated step
# (setup/windows/sandbox-elevated.ps1 -Install; test/windows/setup/ runs it).
#
#   accounts.ps1 -Make -Person fbperson-w2 -PersonPasswordFile <file, removed after>
#   accounts.ps1 -Remove -Person fbperson-w2
#
# -Make: a standard account for the person, with the password the file holds.
# -Remove: the account and its profile (a profile whose registry hive Windows still holds is removable after a restart).
param([switch]$Make, [switch]$Remove, [string]$Person = 'fbperson-w2', [string]$PersonPasswordFile)
$ErrorActionPreference = 'Stop'

if ($Make) {
  $password = [IO.File]::ReadAllText($PersonPasswordFile).Trim()
  Remove-Item $PersonPasswordFile
  $p = New-LocalUser -Name $Person -Password (ConvertTo-SecureString $password -AsPlainText -Force) -PasswordNeverExpires -AccountNeverExpires -Description 'Fieldbook runner test person (temporary)'
  Add-LocalGroupMember -Group Users -Member $Person
  "person account: $($p.Name) $($p.SID) (Users)"
}

if ($Remove) {
  $user = Get-LocalUser $Person -ErrorAction SilentlyContinue
  if (-not $user) { "no account $Person"; return }
  Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$Person" } | Stop-Process -Force -ErrorAction SilentlyContinue
  $profile = Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value
  if ($profile) {
    $path = $profile.LocalPath
    try { $profile | Remove-CimInstance; "profile of $Person removed: $path (gone: $(-not (Test-Path $path)))" } catch { "profile of $Person NOT removed ($path): $($_.Exception.Message)" }
  }
  Remove-LocalUser $Person; "account $Person removed"
}
