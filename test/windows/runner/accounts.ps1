# Windows sandbox runner tests on a disposable Windows VM: the temporary accounts. Run elevated (an administrator's
# SSH session). Not product code: setup's elevated helper (W2) makes the real accounts; this makes stand-ins with the
# same properties, so that the runner can be tried before that helper exists.
#
#   accounts.ps1 -Make -Sandbox fbsbx-w1r -Person fbperson-w1r -PersonPasswordFile <file, removed after>
#   accounts.ps1 -Remove -Sandbox fbsbx-w1r -Person fbperson-w1r
#
# -Make: the sandbox account (a random password, hidden from the sign-in screen, network, remote desktop, batch and
# service logons denied, in a group of its own that projects are granted to: WINDOWS_SANDBOX_GROUP's stand-in), and a standard account for the person, with the password the file holds. The
# sandbox account's password goes to <Person's profile or C:\Users\fbtest>\fb-w1r-handoff.txt later (layout.ps1), so it
# is kept here, readable by administrators only, until then.
# -Remove: both accounts, their profiles, the rights, the group, the sign-in-screen value (and the key, if only ours was in it).
param([switch]$Make, [switch]$Remove, [string]$Sandbox = 'fbsbx-w1r', [string]$Group = 'fbw1r-sandboxes', [string]$Person = 'fbperson-w1r', [string]$PersonPasswordFile)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FbW1rLsa {
  [StructLayout(LayoutKind.Sequential)] struct LSA_UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LSA_OBJECT_ATTRIBUTES { public int Length; public IntPtr a, b; public int c; public IntPtr d, e; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr sys, ref LSA_OBJECT_ATTRIBUTES oa, int access, out IntPtr h);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr h, byte[] sid, LSA_UNICODE_STRING[] rights, int n);
  [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr h, byte[] sid, bool all, IntPtr rights, int n);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr h);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint s);
  static LSA_UNICODE_STRING Str(string s) {
    var u = new LSA_UNICODE_STRING(); u.Buffer = Marshal.StringToHGlobalUni(s);
    u.Length = (ushort)(s.Length * 2); u.MaximumLength = (ushort)(u.Length + 2); return u;
  }
  public static int Add(byte[] sid, string right) {
    var oa = new LSA_OBJECT_ATTRIBUTES(); IntPtr h;
    uint s = LsaOpenPolicy(IntPtr.Zero, ref oa, 0x800 | 0x10, out h);
    if (s != 0) return LsaNtStatusToWinError(s);
    s = LsaAddAccountRights(h, sid, new[] { Str(right) }, 1); LsaClose(h);
    return s == 0 ? 0 : LsaNtStatusToWinError(s);
  }
  public static int RemoveAll(byte[] sid) {
    var oa = new LSA_OBJECT_ATTRIBUTES(); IntPtr h;
    uint s = LsaOpenPolicy(IntPtr.Zero, ref oa, 0x800 | 0x10 | 0x10000, out h);
    if (s != 0) return LsaNtStatusToWinError(s);
    s = LsaRemoveAccountRights(h, sid, true, IntPtr.Zero, 0); LsaClose(h);
    return s == 0 ? 0 : LsaNtStatusToWinError(s);
  }
}
'@

function SidBytes($user) {
  $sid = (Get-LocalUser $user).SID
  $bytes = New-Object byte[] ($sid.BinaryLength); $sid.GetBinaryForm($bytes, 0); $bytes
}
$userList = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$keep = 'C:\Users\fbtest\fb-w1r\sandbox-password.txt'

if ($Make) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $plain = [Convert]::ToBase64String($bytes) + 'aA1!'
  $u = New-LocalUser -Name $Sandbox -Password (ConvertTo-SecureString $plain -AsPlainText -Force) -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description 'Fieldbook W1 runner test (temporary)'
  "sandbox account: $($u.Name) $($u.SID)"
  $g = New-LocalGroup -Name $Group -Description 'Fieldbook W1 runner test (temporary)'
  Add-LocalGroupMember -Group $Group -Member $Sandbox
  "group: $($g.Name) $($g.SID), members: $((Get-LocalGroupMember $Group | % Name) -join ',')"
  New-Item -Path $userList -Force | Out-Null
  New-ItemProperty -Path $userList -Name $Sandbox -PropertyType DWord -Value 0 -Force | Out-Null
  foreach ($right in 'SeDenyNetworkLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyBatchLogonRight', 'SeDenyServiceLogonRight') {
    "$right -> " + [FbW1rLsa]::Add((SidBytes $Sandbox), $right)
  }
  Set-Content -Path $keep -Value $plain -NoNewline -Encoding UTF8
  $acl = New-Object Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('BUILTIN\Administrators', 'FullControl', 'Allow')))
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('NT AUTHORITY\SYSTEM', 'FullControl', 'Allow')))
  Set-Acl -Path $keep -AclObject $acl
  if ($PersonPasswordFile) {
    $password = [IO.File]::ReadAllText($PersonPasswordFile).Trim()
    Remove-Item $PersonPasswordFile
    $p = New-LocalUser -Name $Person -Password (ConvertTo-SecureString $password -AsPlainText -Force) -PasswordNeverExpires -AccountNeverExpires -Description 'Fieldbook W1 runner test person (temporary)'
    Add-LocalGroupMember -Group Users -Member $Person
    "person account: $($p.Name) $($p.SID) (Users)"
  }
}

if ($Remove) {
  foreach ($name in $Person, $Sandbox) {
    $user = Get-LocalUser $name -ErrorAction SilentlyContinue
    if (-not $user) { "no account $name"; continue }
    Get-Process -IncludeUserName | Where-Object { $_.UserName -like "*\$name" } | Stop-Process -Force -ErrorAction SilentlyContinue
    if ($name -eq $Sandbox) { "LSA rights of ${name} removed: " + [FbW1rLsa]::RemoveAll((SidBytes $name)) }
    $profile = Get-CimInstance Win32_UserProfile | Where-Object SID -eq $user.SID.Value
    if ($profile) {
      $path = $profile.LocalPath
      try { $profile | Remove-CimInstance; "profile of $name removed: $path (gone: $(-not (Test-Path $path)))" } catch { "profile of $name NOT removed ($path): $($_.Exception.Message)" }
    }
    Remove-LocalUser $name; "account $name removed"
  }
  if (Get-LocalGroup $Group -ErrorAction SilentlyContinue) { Remove-LocalGroup $Group; "group $Group removed" }
  if (Test-Path $userList) {
    Remove-ItemProperty -Path $userList -Name $Sandbox -ErrorAction SilentlyContinue
    $special = Split-Path $userList
    if (((Get-ChildItem $special).PSChildName -join ',') -eq 'UserList' -and @((Get-Item $userList).Property).Count -eq 0) { Remove-Item $special -Recurse; 'SpecialAccounts removed (only ours was in it)' }
  }
  if (Test-Path $keep) { Remove-Item $keep; 'kept password removed' }
}
