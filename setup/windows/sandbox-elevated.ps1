# Fieldbook's setup on Windows: the one step that needs an administrator (one UAC prompt), and its undo (uninstall's).
# Windows PowerShell 5.1 (every Windows 10 and 11 has it, in System32), with C# compiled by Add-Type for what has no
# cmdlet: logon rights (LSA), profiles, integrity labels, the filtering platform (WFP).
#
#   sandbox-elevated.ps1 -Install -PersonSid <SID> [-Handoff <32 hex digits>]
#   sandbox-elevated.ps1 -Uninstall [-PersonSid <SID> -Handoff <32 hex digits>]
#
# Setup does not run this file as it is: the person's own process starts Windows PowerShell elevated with a short
# command that reads this file once, checks its SHA-256 against the one built into Fieldbook, keeps PowerShell's
# modules to its own folder (not the person's Documents), and runs what it read (windows-sandbox.ts). So what runs as
# administrator is Windows' own PowerShell and this text, whoever can change the file on disk. Its inputs are a SID and
# a random number, both checked here; every name and path it uses is its own (the accounts, the group) or Windows'
# (ProgramData, the profile Windows makes). That protects the administrator's rights where another administrator answers
# the prompt (a standard user's setup). Where the person answers their own prompt, UAC is not a boundary against what
# already runs as them (their environment, HKCU\Environment, can steer any elevated program they start): no more is
# claimed there.
#
# -Install (again and again: each run puts things as they should be, and says what it changed):
#   1. The local group fieldbook-sandboxes and the two accounts commands run as: fieldbook-sandbox (no network but the
#      proxy's port) and fieldbook-sandboxnet (the network). Each with a new random password, a member of that group
#      and of no other local group (as every account, it is among Authenticated Users, which Windows counts in Users),
#      hidden from the sign-in screen, and refused network, remote desktop, batch and service logons.
#      Not interactive logons: Secondary Logon (CreateProcessWithLogonW, how the runner starts commands) makes one.
#   2. Each account's profile, made now by a logon of its own, then made read-only to commands: commands run at Low
#      integrity, which may write nothing labelled above Low, and Windows labels two places of every profile Low for
#      Low programs (AppData\LocalLow and HKCU\Software\AppDataLow, and whatever else carries a Low label): those are
#      raised to Medium, in the folder and in both registry hives.
#   3. The filtering platform: a provider and a sublayer of Fieldbook's, both persistent, and in them persistent filters
#      that block every connection of fieldbook-sandbox, in and out, but one to 127.0.0.1 on the proxy's port (one fixed
#      port, picked the first time and kept). fieldbook-sandboxnet has no filter.
#   4. The passwords, for the person's own process to keep with DPAPI (which only the person can read back: this runs
#      as the administrator who answered the prompt, often not the person): files in a folder of its own in
#      ProgramData, %ProgramData%\Fieldbook-handoff-<Handoff>, made new (never one that is there already), that only
#      the person (to read, and remove the files), administrators and SYSTEM may use; the person may remove the folder
#      itself only once this step is done writing in it (so it cannot be swapped for a junction under its writes). With
#      -Handoff only; the same folder gets a report of what was done (report.txt) and the proxy's port (proxy-port.txt).
#      Folders of earlier runs left behind are removed (held open while checked and emptied), at -Install and
#      -Uninstall.
#   What it records is in HKLM\SOFTWARE\Fieldbook\Sandbox: the port, the accounts' SIDs, the person they are set up
#   for, whether it made the sign-in screen's key. Set up for one person, they are not set up again for another
#   (exit 8): one person per computer, for now.
#
# -Uninstall: ends the accounts' processes, removes their logon rights, profiles, the accounts, the group, the sign-in
# screen values, the filters, the sublayer and the provider, the record, and any handoff folder left in ProgramData.
# Again and again: what is not there is not an error. The DPAPI files are the person's, in their own profile: their own
# process removes them (sandbox-person.ps1 -Forget), never this one.
#
# Each line it writes is "<what>: <text>", <what> one of made, changed, removed, kept, note, failed. Exit codes:
# 0 done, 2 arguments not understood, 3 not run as an administrator, 4 Secondary Logon is not available here (the
# strong sandbox cannot run), 5 something failed (the lines say what; the rest was not done), 6 uninstall left a
# profile Windows still has in use (restart, then run it again), 7 an account of these names is there that Fieldbook
# did not make, 8 the sandbox is set up for another person's account (-Install, and -Uninstall given -PersonSid).
[CmdletBinding()]
param([switch]$Install, [switch]$Uninstall, [string]$PersonSid, [string]$Handoff)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$Accounts = @('fieldbook-sandbox', 'fieldbook-sandboxnet')
$Offline = 'fieldbook-sandbox'
$Group = 'fieldbook-sandboxes'
# At most 48 characters (New-LocalUser, New-LocalGroup). They tell Fieldbook's accounts and group from others'.
$Description = 'Fieldbook: runs the agent''s sandboxed commands'
$GroupDescription = 'Fieldbook: the accounts sandboxed commands use'
$Record = 'HKLM:\SOFTWARE\Fieldbook\Sandbox'
$UserList = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$HandoffPrefix = 'Fieldbook-handoff-'
$Denied = @('SeDenyNetworkLogonRight', 'SeDenyRemoteInteractiveLogonRight', 'SeDenyBatchLogonRight', 'SeDenyServiceLogonRight')
$PortLow = 20000
$PortHigh = 39999

$script:Lines = New-Object System.Collections.Generic.List[string]
$script:HandoffMade = $false
function Say([string]$What, [string]$Text) {
  $line = "${What}: $Text"
  $script:Lines.Add($line)
  [Console]::Out.WriteLine($line)
}

# --- The arguments, before anything else -----------------------------------------------------------------------------
if (($Install -and $Uninstall) -or -not ($Install -or $Uninstall)) { Say 'failed' 'give -Install or -Uninstall'; exit 2 }
if (($Install -or $Handoff) -and ($PersonSid -cnotmatch '^S-1-(5-21|12-1)(-[0-9]{1,10}){4}\z')) { Say 'failed' '-PersonSid must be the SID of the person''s account'; exit 2 }
if ($PersonSid -and -not $Install -and -not $Handoff) { Say 'failed' '-Uninstall takes -PersonSid only with -Handoff'; exit 2 }
if ($Handoff -and ($Handoff -cnotmatch '^[0-9a-f]{32}\z')) { Say 'failed' '-Handoff must be 32 lowercase hex digits'; exit 2 }
if ([IntPtr]::Size -ne 8) { Say 'failed' 'this needs 64-bit Windows PowerShell'; exit 2 }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Say 'failed' 'this must run as an administrator (elevated)'; exit 3 }

# Add-Type compiles in the temp folder, then loads what it compiled: not one the person (who may be this same
# administrator, unelevated) may write in. A folder of this run's own, for SYSTEM and administrators.
$systemRoot = [Environment]::GetFolderPath('Windows')
$ownTemp = Join-Path $systemRoot ('Temp\fieldbook-setup-' + [Guid]::NewGuid().ToString('N'))
try {
$tempSecurity = New-Object Security.AccessControl.DirectorySecurity
$tempSecurity.SetSecurityDescriptorSddlForm('O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
[void][IO.Directory]::CreateDirectory($ownTemp, $tempSecurity)
$env:TMP = $ownTemp
$env:TEMP = $ownTemp

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32;

public static class FieldbookSandboxSetup {
  // --- Logon rights (LSA) ---------------------------------------------------------------------------------------------
  [StructLayout(LayoutKind.Sequential)] struct LSA_UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LSA_OBJECT_ATTRIBUTES { public int Length; public IntPtr a, b; public int c; public IntPtr d, e; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref LSA_OBJECT_ATTRIBUTES attributes, int access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LSA_UNICODE_STRING[] rights, int count);
  [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr policy, byte[] sid, bool all, IntPtr rights, int count);
  [DllImport("advapi32.dll")] static extern uint LsaEnumerateAccountRights(IntPtr policy, byte[] sid, out IntPtr rights, out int count);
  [DllImport("advapi32.dll")] static extern uint LsaFreeMemory(IntPtr buffer);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;

  static IntPtr Policy() {
    var attributes = new LSA_OBJECT_ATTRIBUTES();
    IntPtr policy;
    // POLICY_LOOKUP_NAMES | POLICY_CREATE_ACCOUNT | POLICY_VIEW_LOCAL_INFORMATION, and DELETE for removing an account's last right.
    uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x800 | 0x10 | 0x1 | 0x10000, out policy);
    if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status), "LsaOpenPolicy");
    return policy;
  }

  public static void AddRight(byte[] sid, string right) {
    IntPtr policy = Policy();
    IntPtr text = Marshal.StringToHGlobalUni(right);
    try {
      var name = new LSA_UNICODE_STRING { Buffer = text, Length = (ushort)(right.Length * 2), MaximumLength = (ushort)(right.Length * 2 + 2) };
      uint status = LsaAddAccountRights(policy, sid, new[] { name }, 1);
      if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status), "LsaAddAccountRights " + right);
    } finally { Marshal.FreeHGlobal(text); LsaClose(policy); }
  }

  public static string[] Rights(byte[] sid) {
    IntPtr policy = Policy();
    try {
      IntPtr rights; int count;
      uint status = LsaEnumerateAccountRights(policy, sid, out rights, out count);
      if (status == STATUS_OBJECT_NAME_NOT_FOUND) return new string[0];
      if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status), "LsaEnumerateAccountRights");
      var found = new string[count];
      int size = Marshal.SizeOf(typeof(LSA_UNICODE_STRING));
      for (int i = 0; i < count; i++) {
        var name = (LSA_UNICODE_STRING)Marshal.PtrToStructure(rights + i * size, typeof(LSA_UNICODE_STRING));
        found[i] = Marshal.PtrToStringUni(name.Buffer, name.Length / 2);
      }
      LsaFreeMemory(rights);
      return found;
    } finally { LsaClose(policy); }
  }

  public static void RemoveAllRights(byte[] sid) {
    IntPtr policy = Policy();
    try {
      uint status = LsaRemoveAccountRights(policy, sid, true, IntPtr.Zero, 0);
      if (status != 0 && status != STATUS_OBJECT_NAME_NOT_FOUND) throw new Win32Exception(LsaNtStatusToWinError(status), "LsaRemoveAccountRights");
    } finally { LsaClose(policy); }
  }

  // --- Security descriptors, folders made new, integrity labels -------------------------------------------------------
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int revision, out IntPtr descriptor, out uint size);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr descriptor, int revision, int information, out IntPtr sddl, out uint length);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int GetNamedSecurityInfoW(string name, int type, int information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int SetNamedSecurityInfoW(string name, int type, int information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateDirectoryW(string path, ref SECURITY_ATTRIBUTES attributes);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  public const int SE_FILE_OBJECT = 1;
  public const int SE_REGISTRY_KEY = 4;
  const int LABEL_SECURITY_INFORMATION = 0x10;

  static IntPtr Descriptor(string sddl) {
    IntPtr descriptor; uint size;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "security descriptor " + sddl);
    return descriptor;
  }

  /// A folder that is not there yet, with the security given; an error when it is there (whoever made it).
  public static void MakeFolder(string path, string sddl) {
    IntPtr descriptor = Descriptor(sddl);
    try {
      var attributes = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = descriptor };
      if (!CreateDirectoryW(path, ref attributes)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateDirectory " + path);
    } finally { LocalFree(descriptor); }
  }

  /// An object's integrity label as SDDL ("S:(ML;OICI;NW;;;LW)"), "" when it has none, null when it cannot be read.
  public static string Label(string name, int type) {
    IntPtr descriptor;
    if (GetNamedSecurityInfoW(name, type, LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor) != 0) return null;
    try {
      IntPtr text; uint length;
      if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, LABEL_SECURITY_INFORMATION, out text, out length)) return null;
      string sddl = Marshal.PtrToStringUni(text);
      LocalFree(text);
      return sddl;
    } finally { LocalFree(descriptor); }
  }

  /// Whether a label lets a Low program write: Low or Untrusted (a label below Medium).
  public static bool IsBelowMedium(string label) {
    if (string.IsNullOrEmpty(label)) return false;
    return label.Contains(";LW)") || label.Contains(";S-1-16-0)") || label.Contains(";S-1-16-4096)");
  }

  /// Sets an object's label to Medium (inherited by what is in it, for a folder or key). Windows carries it down. Never
  /// on a link or junction (it would label what it leads to).
  public static void RaiseToMedium(string name, int type, bool container) {
    if (type == SE_FILE_OBJECT && (File.GetAttributes(name) & FileAttributes.ReparsePoint) != 0) throw new IOException(name + " is a link or junction: its label is not changed");
    IntPtr descriptor = Descriptor(container ? "S:(ML;OICI;NW;;;ME)" : "S:(ML;;NW;;;ME)");
    try {
      bool present, defaulted; IntPtr sacl;
      if (!GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetSecurityDescriptorSacl");
      int error = SetNamedSecurityInfoW(name, type, LABEL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
      if (error != 0) throw new Win32Exception(error, "label of " + name);
    } finally { LocalFree(descriptor); }
  }

  /// Every folder and file under a folder labelled below Medium. Links and junctions are neither followed nor looked
  /// at (their labels would be read from what they lead to). What cannot be listed or whose label cannot be read is
  /// added to problems: the pass fails closed.
  public static List<string> LowFiles(string top, List<string> problems) {
    var found = new List<string>();
    var pending = new Stack<string>();
    string own = Label(top, SE_FILE_OBJECT);
    if (own == null) problems.Add(top + " (its label cannot be read)"); else if (IsBelowMedium(own)) found.Add(top);
    pending.Push(top);
    while (pending.Count > 0) {
      string folder = pending.Pop();
      string[] entries;
      try { entries = Directory.GetFileSystemEntries(folder); } catch (Exception e) { problems.Add(folder + " (cannot be listed: " + e.Message + ")"); continue; }
      foreach (string entry in entries) {
        FileAttributes attributes;
        try { attributes = File.GetAttributes(entry); } catch (Exception e) { problems.Add(entry + " (" + e.Message + ")"); continue; }
        if ((attributes & FileAttributes.ReparsePoint) != 0) continue;
        string label = Label(entry, SE_FILE_OBJECT);
        if (label == null) problems.Add(entry + " (its label cannot be read)"); else if (IsBelowMedium(label)) found.Add(entry);
        if ((attributes & FileAttributes.Directory) != 0) pending.Push(entry);
      }
    }
    found.Sort(StringComparer.OrdinalIgnoreCase);
    return found;
  }

  /// Every key under HKEY_USERS\<top> labelled below Medium, as "USERS\<path>" (GetNamedSecurityInfo's names). What
  /// cannot be opened or whose label cannot be read is added to problems.
  public static List<string> LowKeys(string top, List<string> problems) {
    var found = new List<string>();
    var pending = new Stack<string>();
    pending.Push(top);
    while (pending.Count > 0) {
      string path = pending.Pop();
      // Windows' own guard of the account's root certificates: only SYSTEM may change it (and no administrator may
      // even open it, so its label cannot be read); the account cannot write it at any integrity level.
      if (path.EndsWith("\\SOFTWARE\\Microsoft\\SystemCertificates\\Root\\ProtectedRoots", StringComparison.OrdinalIgnoreCase)) continue;
      string label = Label("USERS\\" + path, SE_REGISTRY_KEY);
      if (label == null) problems.Add("HKU\\" + path + " (its label cannot be read)"); else if (IsBelowMedium(label)) found.Add("USERS\\" + path);
      try {
        using (RegistryKey key = Registry.Users.OpenSubKey(path, false)) {
          if (key == null) { problems.Add("HKU\\" + path + " (cannot be opened)"); continue; }
          foreach (string name in key.GetSubKeyNames()) pending.Push(path + "\\" + name);
        }
      } catch (Exception e) { problems.Add("HKU\\" + path + " (cannot be listed: " + e.Message + ")"); }
    }
    found.Sort(StringComparer.OrdinalIgnoreCase);
    return found;
  }

  // --- Handoff folders: a DACL set by path, and leftovers removed by a handle held on them -----------------------------
  [StructLayout(LayoutKind.Sequential)] struct BY_HANDLE_FILE_INFORMATION { public uint Attributes; public long Created, Accessed, Written; public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr attributes, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr handle, out BY_HANDLE_FILE_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(IntPtr handle, int infoClass, ref byte info, int size);
  [DllImport("advapi32.dll")] static extern int GetSecurityInfo(IntPtr handle, int type, int information, out IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr text);
  static readonly IntPtr INVALID = new IntPtr(-1);
  const uint DELETE = 0x10000, READ_CONTROL = 0x20000, FILE_LIST_DIRECTORY = 0x1, FILE_READ_ATTRIBUTES = 0x80;
  const uint OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const int FileDispositionInfo = 4;

  static string SidText(IntPtr sid) {
    IntPtr text;
    if (!ConvertSidToStringSidW(sid, out text)) return "";
    string value = Marshal.PtrToStringUni(text); LocalFree(text); return value;
  }

  /// Sets a folder's DACL (protected: nothing inherited).
  public static void SetFolderDacl(string path, string sddl) {
    IntPtr descriptor = Descriptor(sddl);
    try {
      bool present, defaulted; IntPtr dacl;
      if (!GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetSecurityDescriptorDacl");
      int error = SetNamedSecurityInfoW(path, SE_FILE_OBJECT, 0x4 | unchecked((int)0x80000000), IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
      if (error != 0) throw new Win32Exception(error, "DACL of " + path);
    } finally { LocalFree(descriptor); }
  }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr dacl, out bool defaulted);

  /// Removes a handoff folder left behind, if it is one an administrator or SYSTEM made: the folder is held open without
  /// sharing delete while it is checked and emptied (so it cannot be renamed or replaced in between), its files are
  /// removed by handles that do not follow links, then it is removed by its own handle. @returns null when removed, or
  /// why it was left.
  public static string RemoveLeftover(string path) {
    IntPtr folder = CreateFileW(path, DELETE | READ_CONTROL | FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, 3 /* read, write: not delete */, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
    if (folder == INVALID) return "it cannot be opened (Windows error " + Marshal.GetLastWin32Error() + ")";
    try {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(folder, out info)) return "it cannot be looked at";
      if ((info.Attributes & (uint)FileAttributes.ReparsePoint) != 0 || (info.Attributes & (uint)FileAttributes.Directory) == 0) return "it is not a folder Fieldbook made";
      IntPtr owner, descriptor;
      if (GetSecurityInfo(folder, SE_FILE_OBJECT, 0x1 /* OWNER */, out owner, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor) != 0) return "its owner cannot be read";
      string ownerSid = SidText(owner);
      LocalFree(descriptor);
      if (ownerSid != "S-1-5-32-544" && ownerSid != "S-1-5-18") return "Fieldbook did not make it (owner " + ownerSid + ")";
      foreach (string entry in Directory.GetFileSystemEntries(path)) {
        IntPtr file = CreateFileW(entry, DELETE | FILE_READ_ATTRIBUTES, 7, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
        if (file == INVALID) return entry + " cannot be removed (Windows error " + Marshal.GetLastWin32Error() + ")";
        try {
          byte yes = 1;
          if (!SetFileInformationByHandle(file, FileDispositionInfo, ref yes, 1)) return entry + " cannot be removed (Windows error " + Marshal.GetLastWin32Error() + ")";
        } finally { CloseHandle(file); }
      }
      byte remove = 1;
      if (!SetFileInformationByHandle(folder, FileDispositionInfo, ref remove, 1)) return "it cannot be removed (Windows error " + Marshal.GetLastWin32Error() + ")";
      return null;
    } finally { CloseHandle(folder); }
  }

  // --- Processes of an account, by its SID ---------------------------------------------------------------------------
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int needed);

  /// The IDs of the processes whose token's user is the SID.
  public static List<int> ProcessesOf(string sid) {
    var found = new List<int>();
    IntPtr buffer = Marshal.AllocHGlobal(512);
    try {
      foreach (var process in System.Diagnostics.Process.GetProcesses()) {
        IntPtr handle = OpenProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, false, process.Id);
        if (handle == IntPtr.Zero) continue;
        try {
          IntPtr token;
          if (!OpenProcessToken(handle, 0x8 /* TOKEN_QUERY */, out token)) continue;
          try {
            int needed;
            if (GetTokenInformation(token, 1 /* TokenUser */, buffer, 512, out needed) && SidText(Marshal.ReadIntPtr(buffer)) == sid) found.Add(process.Id);
          } finally { CloseHandle(token); }
        } finally { CloseHandle(handle); }
      }
    } finally { Marshal.FreeHGlobal(buffer); }
    return found;
  }

  // --- A logon of the account, to make its profile and load its registry hives ----------------------------------------
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROFILEINFO { public int dwSize; public int dwFlags; public string lpUserName; public string lpProfilePath; public string lpDefaultPath; public string lpServerName; public string lpPolicyPath; public IntPtr hProfile; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LogonUserW(string user, string domain, IntPtr password, int type, int provider, out IntPtr token);
  [DllImport("userenv.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LoadUserProfileW(IntPtr token, ref PROFILEINFO info);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool UnloadUserProfile(IntPtr token, IntPtr profile);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  public sealed class LoadedProfile : IDisposable {
    IntPtr token, hive;
    internal LoadedProfile(IntPtr token, IntPtr hive) { this.token = token; this.hive = hive; }
    public void Dispose() {
      if (hive != IntPtr.Zero) UnloadUserProfile(token, hive);
      if (token != IntPtr.Zero) CloseHandle(token);
      hive = IntPtr.Zero; token = IntPtr.Zero;
    }
  }

  /// Signs the account in (an interactive logon, as Secondary Logon's) and loads its profile, making it the first time.
  public static LoadedProfile LoadProfile(string user, string password) {
    IntPtr secret = Marshal.StringToHGlobalUni(password);
    IntPtr token;
    try {
      if (!LogonUserW(user, ".", secret, 2 /* LOGON32_LOGON_INTERACTIVE */, 0, out token)) throw new Win32Exception(Marshal.GetLastWin32Error(), "LogonUser " + user);
    } finally {
      for (int i = 0; i < password.Length * 2; i++) Marshal.WriteByte(secret, i, 0);
      Marshal.FreeHGlobal(secret);
    }
    var info = new PROFILEINFO { dwSize = Marshal.SizeOf(typeof(PROFILEINFO)), dwFlags = 1 /* PI_NOUI */, lpUserName = user };
    if (!LoadUserProfileW(token, ref info)) {
      int error = Marshal.GetLastWin32Error();
      CloseHandle(token);
      throw new Win32Exception(error, "LoadUserProfile " + user);
    }
    return new LoadedProfile(token, info.hProfile);
  }

  // --- The filtering platform (WFP): x64 and arm64 layouts, laid out by hand -----------------------------------------
  [DllImport("fwpuclnt.dll")] static extern uint FwpmEngineOpen0(string server, uint authn, IntPtr identity, IntPtr session, out IntPtr engine);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmEngineClose0(IntPtr engine);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionBegin0(IntPtr engine, uint flags);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionCommit0(IntPtr engine);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmTransactionAbort0(IntPtr engine);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmProviderAdd0(IntPtr engine, IntPtr provider, IntPtr sd);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmProviderDeleteByKey0(IntPtr engine, ref Guid key);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerAdd0(IntPtr engine, IntPtr sublayer, IntPtr sd);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmSubLayerDeleteByKey0(IntPtr engine, ref Guid key);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterAdd0(IntPtr engine, IntPtr filter, IntPtr sd, out ulong id);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterDeleteByKey0(IntPtr engine, ref Guid key);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterCreateEnumHandle0(IntPtr engine, IntPtr template, out IntPtr handle);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterEnum0(IntPtr engine, IntPtr handle, uint requested, out IntPtr entries, out uint returned);
  [DllImport("fwpuclnt.dll")] static extern uint FwpmFilterDestroyEnumHandle0(IntPtr engine, IntPtr handle);
  [DllImport("fwpuclnt.dll")] static extern void FwpmFreeMemory0(ref IntPtr memory);

  public static readonly Guid Provider = new Guid("c9108399-3a3e-4db7-967e-e3420f330527");
  public static readonly Guid SubLayer = new Guid("ff07583b-0d53-41c1-be2d-b89e10244778");
  static readonly Guid LAYER_CONNECT_V4 = new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82");
  static readonly Guid LAYER_CONNECT_V6 = new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4");
  static readonly Guid LAYER_RECV_ACCEPT_V4 = new Guid("e1cd9fe7-f4b5-4273-96c0-592e487b8650");
  static readonly Guid LAYER_RECV_ACCEPT_V6 = new Guid("a3b42c97-9f04-4672-b87e-cee9c483257f");
  static readonly Guid CONDITION_USER_ID = new Guid("af043a0a-b34d-4f86-979c-c90371af6e66");
  static readonly Guid CONDITION_REMOTE_ADDRESS = new Guid("b235ae9a-1d64-49b8-a44c-5ff3d9095045");
  static readonly Guid CONDITION_REMOTE_PORT = new Guid("c35a604d-d22b-4e1a-91b4-68f674ee674b");
  const uint FWP_E_FILTER_NOT_FOUND = 0x80320003, FWP_E_PROVIDER_NOT_FOUND = 0x80320005, FWP_E_SUBLAYER_NOT_FOUND = 0x80320007, FWP_E_ALREADY_EXISTS = 0x80320009;
  const uint FWP_ACTION_BLOCK = 0x1001, FWP_ACTION_PERMIT = 0x1002;
  const int PERSISTENT = 1;

  static void Check(uint result, string what) { if (result != 0) throw new Win32Exception(unchecked((int)result), what + " 0x" + result.ToString("X8")); }

  sealed class Memory : IDisposable {
    readonly List<IntPtr> blocks = new List<IntPtr>();
    public IntPtr Zeroed(int size) { IntPtr p = Marshal.AllocHGlobal(size); for (int i = 0; i < size; i++) Marshal.WriteByte(p, i, 0); blocks.Add(p); return p; }
    public IntPtr Text(string text) { IntPtr p = Marshal.StringToHGlobalUni(text); blocks.Add(p); return p; }
    public IntPtr Key(Guid guid) { IntPtr p = Zeroed(16); Marshal.Copy(guid.ToByteArray(), 0, p, 16); return p; }
    public void Dispose() { foreach (IntPtr p in blocks) Marshal.FreeHGlobal(p); blocks.Clear(); }
  }
  static void PutGuid(IntPtr p, int offset, Guid guid) { Marshal.Copy(guid.ToByteArray(), 0, p + offset, 16); }

  static IntPtr Engine() {
    IntPtr engine;
    // No session: a lasting one, so that what is added persists (a dynamic session's objects end with it).
    Check(FwpmEngineOpen0(null, 10 /* RPC_C_AUTHN_WINNT */, IntPtr.Zero, IntPtr.Zero, out engine), "FwpmEngineOpen0");
    return engine;
  }

  /// The keys of every filter of Fieldbook's provider.
  static List<Guid> OurFilters(IntPtr engine) {
    var keys = new List<Guid>();
    IntPtr handle;
    Check(FwpmFilterCreateEnumHandle0(engine, IntPtr.Zero, out handle), "FwpmFilterCreateEnumHandle0");
    try {
      for (;;) {
        IntPtr entries; uint count;
        Check(FwpmFilterEnum0(engine, handle, 256, out entries, out count), "FwpmFilterEnum0");
        for (int i = 0; i < count; i++) {
          IntPtr filter = Marshal.ReadIntPtr(entries, i * 8);
          IntPtr provider = Marshal.ReadIntPtr(filter, 40);
          if (provider == IntPtr.Zero) continue;
          var bytes = new byte[16]; Marshal.Copy(provider, bytes, 0, 16);
          if (new Guid(bytes) != Provider) continue;
          Marshal.Copy(filter, bytes, 0, 16);
          keys.Add(new Guid(bytes));
        }
        if (entries != IntPtr.Zero) FwpmFreeMemory0(ref entries);
        if (count < 256) break;
      }
    } finally { FwpmFilterDestroyEnumHandle0(engine, handle); }
    return keys;
  }

  // FWPM_FILTER_CONDITION0: fieldKey@0, matchType@16, conditionValue {type@24, value@32}: 40 bytes.
  static void Condition(IntPtr array, int index, Guid field, int type, long value) {
    IntPtr c = array + index * 40;
    PutGuid(c, 0, field); Marshal.WriteInt32(c, 16, 0 /* FWP_MATCH_EQUAL */); Marshal.WriteInt32(c, 24, type); Marshal.WriteInt64(c, 32, value);
  }

  // FWPM_FILTER0 (200 bytes): filterKey@0, displayData {name@16, description@24}, flags@32, providerKey*@40,
  // layerKey@64, subLayerKey@80, weight {type@96, value@104}, numFilterConditions@112, filterCondition*@120,
  // action {type@128}.
  static void AddFilter(IntPtr engine, Memory memory, Guid layer, string name, uint action, byte weight, IntPtr conditions, int count) {
    IntPtr filter = memory.Zeroed(200);
    PutGuid(filter, 0, Guid.NewGuid());
    Marshal.WriteIntPtr(filter, 16, memory.Text(name));
    Marshal.WriteIntPtr(filter, 24, memory.Text("Fieldbook's sandbox (made by Fieldbook's setup; its uninstall removes it)"));
    Marshal.WriteInt32(filter, 32, PERSISTENT);
    Marshal.WriteIntPtr(filter, 40, memory.Key(Provider));
    PutGuid(filter, 64, layer);
    PutGuid(filter, 80, SubLayer);
    Marshal.WriteInt32(filter, 96, 1 /* FWP_UINT8 */); Marshal.WriteInt64(filter, 104, weight);
    Marshal.WriteInt32(filter, 112, count); Marshal.WriteIntPtr(filter, 120, conditions);
    Marshal.WriteInt32(filter, 128, (int)action);
    ulong id;
    Check(FwpmFilterAdd0(engine, filter, IntPtr.Zero, out id), "FwpmFilterAdd0 " + name);
  }

  /// Fieldbook's provider, sublayer and filters for the account without network, in place of any there were: every
  /// connection of the account blocked, out and in, IPv4 and IPv6, but out to 127.0.0.1 on the port. @returns how many.
  public static int InstallFilters(string accountSid, int port) {
    IntPtr engine = Engine();
    bool committed = false;
    Check(FwpmTransactionBegin0(engine, 0), "FwpmTransactionBegin0");
    try {
      using (var memory = new Memory()) {
        foreach (Guid key in OurFilters(engine)) { Guid k = key; Check(FwpmFilterDeleteByKey0(engine, ref k), "FwpmFilterDeleteByKey0"); }
        // FWPM_PROVIDER0 (64 bytes): providerKey@0, displayData@16/@24, flags@32.
        IntPtr provider = memory.Zeroed(64);
        PutGuid(provider, 0, Provider);
        Marshal.WriteIntPtr(provider, 16, memory.Text("Fieldbook"));
        Marshal.WriteIntPtr(provider, 24, memory.Text("Fieldbook's sandbox for the agent's commands (made by Fieldbook's setup)"));
        Marshal.WriteInt32(provider, 32, PERSISTENT);
        uint result = FwpmProviderAdd0(engine, provider, IntPtr.Zero);
        if (result != FWP_E_ALREADY_EXISTS) Check(result, "FwpmProviderAdd0");
        // FWPM_SUBLAYER0 (72 bytes): subLayerKey@0, displayData@16/@24, flags@32, providerKey*@40, weight@64.
        IntPtr sublayer = memory.Zeroed(72);
        PutGuid(sublayer, 0, SubLayer);
        Marshal.WriteIntPtr(sublayer, 16, memory.Text("Fieldbook's sandbox"));
        Marshal.WriteIntPtr(sublayer, 24, memory.Text("Fieldbook's sandbox for the agent's commands (made by Fieldbook's setup)"));
        Marshal.WriteInt32(sublayer, 32, PERSISTENT);
        Marshal.WriteIntPtr(sublayer, 40, memory.Key(Provider));
        Marshal.WriteInt16(sublayer, 64, (short)0x4000);
        result = FwpmSubLayerAdd0(engine, sublayer, IntPtr.Zero);
        if (result != FWP_E_ALREADY_EXISTS) Check(result, "FwpmSubLayerAdd0");

        // The account, as the filters match it: its processes' tokens, at any integrity (measured: Low, write-restricted
        // commands match). No label in it: FwpmFilterAdd0 refuses a descriptor with one (error 50).
        IntPtr descriptor = Descriptor("O:SYG:SYD:(A;;CC;;;" + accountSid + ")");
        try {
          int length = GetSecurityDescriptorLength(descriptor);
          IntPtr copy = memory.Zeroed(length);
          var bytes = new byte[length]; Marshal.Copy(descriptor, bytes, 0, length); Marshal.Copy(bytes, 0, copy, length);
          IntPtr blob = memory.Zeroed(16);
          Marshal.WriteInt32(blob, 0, length); Marshal.WriteIntPtr(blob, 8, copy);
          int added = 0;
          foreach (Guid layer in new[] { LAYER_CONNECT_V4, LAYER_CONNECT_V6, LAYER_RECV_ACCEPT_V4, LAYER_RECV_ACCEPT_V6 }) {
            IntPtr block = memory.Zeroed(40);
            Condition(block, 0, CONDITION_USER_ID, 14 /* FWP_SECURITY_DESCRIPTOR_TYPE */, (long)blob);
            AddFilter(engine, memory, layer, "Fieldbook: no network for fieldbook-sandbox", FWP_ACTION_BLOCK, 1, block, 1);
            added++;
          }
          IntPtr permit = memory.Zeroed(120);
          Condition(permit, 0, CONDITION_USER_ID, 14, (long)blob);
          Condition(permit, 1, CONDITION_REMOTE_ADDRESS, 3 /* FWP_UINT32 */, 0x7F000001);
          Condition(permit, 2, CONDITION_REMOTE_PORT, 2 /* FWP_UINT16 */, port);
          AddFilter(engine, memory, LAYER_CONNECT_V4, "Fieldbook: fieldbook-sandbox may reach Fieldbook's proxy", FWP_ACTION_PERMIT, 10, permit, 3);
          added++;
          Check(FwpmTransactionCommit0(engine), "FwpmTransactionCommit0");
          committed = true;
          return added;
        } finally { LocalFree(descriptor); }
      }
    } finally {
      if (!committed) FwpmTransactionAbort0(engine);
      FwpmEngineClose0(engine);
    }
  }
  [DllImport("advapi32.dll")] static extern int GetSecurityDescriptorLength(IntPtr descriptor);

  /// Removes Fieldbook's filters, sublayer and provider. @returns what was removed: filters, sublayer (0/1), provider (0/1).
  public static int[] RemoveFilters() {
    IntPtr engine = Engine();
    bool committed = false;
    Check(FwpmTransactionBegin0(engine, 0), "FwpmTransactionBegin0");
    try {
      int filters = 0;
      foreach (Guid key in OurFilters(engine)) {
        Guid k = key;
        uint r = FwpmFilterDeleteByKey0(engine, ref k);
        if (r == 0) filters++; else if (r != FWP_E_FILTER_NOT_FOUND) Check(r, "FwpmFilterDeleteByKey0");
      }
      Guid sub = SubLayer, provider = Provider;
      uint s = FwpmSubLayerDeleteByKey0(engine, ref sub);
      if (s != 0 && s != FWP_E_SUBLAYER_NOT_FOUND) Check(s, "FwpmSubLayerDeleteByKey0");
      uint p = FwpmProviderDeleteByKey0(engine, ref provider);
      if (p != 0 && p != FWP_E_PROVIDER_NOT_FOUND) Check(p, "FwpmProviderDeleteByKey0");
      Check(FwpmTransactionCommit0(engine), "FwpmTransactionCommit0");
      committed = true;
      return new[] { filters, s == 0 ? 1 : 0, p == 0 ? 1 : 0 };
    } finally {
      if (!committed) FwpmTransactionAbort0(engine);
      FwpmEngineClose0(engine);
    }
  }
}
'@
} catch {
  Say 'failed' "its Windows parts could not be compiled ($($_.Exception.Message -replace '\s+', ' '))"
  Remove-Item -LiteralPath $ownTemp -Recurse -Force -ErrorAction SilentlyContinue
  exit 5
}

function SidOf([string]$Name) {
  $user = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  if ($user) { return $user.SID }
  return $null
}
function GroupsOf([string]$Name) {
  $user = [ADSI]"WinNT://./$Name,user"
  return @($user.psbase.Invoke('Groups') | ForEach-Object { $_.GetType().InvokeMember('Name', 'GetProperty', $null, $_, $null) })
}
# The SIDs of a local group's members, through ADSI: Get-LocalGroupMember fails on a group holding a SID no account has
# any more.
function MemberSidsOf([string]$Name) {
  $group = [ADSI]"WinNT://./$Name,group"
  return @($group.psbase.Invoke('Members') | ForEach-Object {
      $bytes = [byte[]]$_.GetType().InvokeMember('objectSid', 'GetProperty', $null, $_, $null)
      (New-Object Security.Principal.SecurityIdentifier($bytes, 0)).Value
    })
}
function SidBytes($Sid) {
  $bytes = New-Object byte[] ($Sid.BinaryLength)
  $Sid.GetBinaryForm($bytes, 0)
  return ,$bytes
}
function RecordValue([string]$Name) {
  if (-not (Test-Path $Record)) { return $null }
  $item = Get-ItemProperty -Path $Record -ErrorAction SilentlyContinue
  if ($item -and ($item.PSObject.Properties.Name -contains $Name)) { return $item.$Name }
  return $null
}
function NewPassword {
  $bytes = New-Object byte[] 32
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  $random.GetBytes($bytes)
  $random.Dispose()
  # Letters of each kind and a sign: whatever complexity rule the computer has.
  return [Convert]::ToBase64String($bytes) + 'aA1!'
}
function HandoffFolder {
  return Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) ($HandoffPrefix + $Handoff)
}
# The handoff folder, while this step writes in it: the person may list it and read, not delete or rename it (so it
# cannot be swapped for a junction under this step's writes). When this step is done (FinishHandoff), the person may
# also remove the folder itself. The files: the person may read and delete them.
function HandoffSddl([string]$Person, [bool]$Done) {
  $access = if ($Done) { '0x1300a9' } else { '0x1200a9' }
  return "O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;$access;;;$Person)"
}
function WriteHandoff([string]$Folder, [string]$Name, [string]$Text, [string]$Person) {
  $security = New-Object Security.AccessControl.FileSecurity
  $security.SetSecurityDescriptorSddlForm("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x130089;;;$Person)")
  $stream = New-Object IO.FileStream((Join-Path $Folder $Name), [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $security)
  try {
    $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($Text)
    $stream.Write($bytes, 0, $bytes.Length)
  } finally { $stream.Dispose() }
}
function FinishHandoff([string]$Person) {
  if (-not $Handoff -or -not $script:HandoffMade) { return }
  try {
    WriteHandoff (HandoffFolder) 'report.txt' (($script:Lines -join "`r`n") + "`r`n") $Person
    [FieldbookSandboxSetup]::SetFolderDacl((HandoffFolder), (HandoffSddl $Person $true))
  } catch { [Console]::Out.WriteLine("failed: the report could not be written: $($_.Exception.Message)") }
}
# Handoff folders of earlier runs (a store that did not happen, or a person's side that could not remove the folder).
function RemoveLeftovers {
  $programData = [Environment]::GetFolderPath('CommonApplicationData')
  foreach ($item in @(Get-ChildItem -LiteralPath $programData -Force -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$HandoffPrefix*" })) {
    if ($Handoff -and $item.Name -eq ($HandoffPrefix + $Handoff)) { continue }
    $why = [FieldbookSandboxSetup]::RemoveLeftover($item.FullName)
    if ($null -eq $why) { Say 'removed' "$($item.FullName) (left by an earlier run)" } else { Say 'kept' "$($item.FullName): $why" }
  }
}
function ProfilePath($Sid) {
  $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$($Sid.Value)'" -ErrorAction SilentlyContinue
  if ($profile) { return $profile.LocalPath }
  return $null
}
function StopProcessesOf([string]$Sid) {
  $stopped = 0
  foreach ($id in [FieldbookSandboxSetup]::ProcessesOf($Sid)) {
    try { Stop-Process -Id $id -Force -ErrorAction Stop; $stopped++ } catch { }
  }
  return $stopped
}
function ExcludedRanges {
  $excluded = @()
  foreach ($line in (netsh interface ipv4 show excludedportrange protocol=tcp 2>$null)) {
    if ($line -match '^\s*(\d+)\s+(\d+)') { $excluded += , @([int]$Matches[1], [int]$Matches[2]) }
  }
  return , $excluded
}
function IsExcluded([int]$Port, $Excluded) {
  return @($Excluded | Where-Object { $Port -ge $_[0] -and $Port -le $_[1] }).Count -gt 0
}
# The proxy's port: the one kept, unless Windows has since reserved it; else a free one picked at random.
function PickPort {
  $excluded = ExcludedRanges
  $kept = RecordValue 'ProxyPort'
  if ($kept -is [int] -and $kept -ge $PortLow -and $kept -le $PortHigh) {
    if (-not (IsExcluded $kept $excluded)) { return @($kept, 'kept') }
  } else { $kept = $null }
  $used = @{}
  foreach ($connection in @(Get-NetTCPConnection -ErrorAction SilentlyContinue)) { $used[[int]$connection.LocalPort] = $true }
  $bytes = New-Object byte[] 4
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    for ($try = 0; $try -lt 200; $try++) {
      $random.GetBytes($bytes)
      $port = $PortLow + ([BitConverter]::ToUInt32($bytes, 0) % ($PortHigh - $PortLow + 1))
      if ($used.ContainsKey([int]$port) -or (IsExcluded $port $excluded)) { continue }
      return @([int]$port, $(if ($kept) { 'changed' } else { 'made' }), $kept)
    }
  } finally { $random.Dispose() }
  throw 'no free port for the proxy'
}

# --- Install ---------------------------------------------------------------------------------------------------------
function DoInstall {
  $person = New-Object Security.Principal.SecurityIdentifier($PersonSid)
  try { $personName = $person.Translate([Security.Principal.NTAccount]).Value } catch { Say 'failed' "no account has the SID $PersonSid"; return 2 }
  foreach ($name in $Accounts) {
    if ((SidOf $name) -and $person.Equals((SidOf $name))) { Say 'failed' 'the person cannot be a sandbox account'; return 2 }
  }
  # D7: no Secondary Logon, no strong sandbox. Its start type is the computer's to choose, not this step's.
  $seclogon = Get-Service -Name seclogon -ErrorAction SilentlyContinue
  if (-not $seclogon -or $seclogon.StartType -eq 'Disabled') { Say 'failed' 'Secondary Logon (the seclogon service) is turned off on this computer, and the sandbox needs it to run commands as its own account: set it to Manual (Services), then run setup again'; return 4 }
  foreach ($name in $Accounts) {
    $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
    if ($user -and $user.Description -ne $Description) { Say 'failed' "an account named $name is on this computer, and Fieldbook did not make it: nothing was changed"; return 7 }
  }
  $existingGroup = Get-LocalGroup -Name $Group -ErrorAction SilentlyContinue
  if ($existingGroup -and $existingGroup.Description -ne $GroupDescription) { Say 'failed' "a group named $Group is on this computer, and Fieldbook did not make it: nothing was changed"; return 7 }
  # One person per computer (for 1.0): new passwords for another person's accounts would stop that person's sandbox
  # (their DPAPI copies no longer fit), so the accounts set up for someone else are left as they are.
  $owner = RecordValue 'PersonSid'
  if ($owner -and $owner -ne $PersonSid -and @($Accounts | Where-Object { SidOf $_ }).Count -gt 0) { Say 'failed' "Fieldbook's sandbox on this computer is set up for another account ($owner): nothing was changed"; return 8 }

  RemoveLeftovers
  if ($Handoff) {
    # Made new: one that is there already (whoever made it) is refused, so nothing of anyone else's is written through.
    [FieldbookSandboxSetup]::MakeFolder((HandoffFolder), (HandoffSddl $PersonSid $false))
    $script:HandoffMade = $true
  }
  if (-not (Test-Path $Record)) { New-Item -Path $Record -Force | Out-Null; Say 'made' 'the record HKLM\SOFTWARE\Fieldbook\Sandbox' }
  New-ItemProperty -Path $Record -Name 'PersonSid' -PropertyType String -Value $PersonSid -Force | Out-Null

  if (-not $existingGroup) { New-LocalGroup -Name $Group -Description $GroupDescription | Out-Null; Say 'made' "the group $Group" }
  $passwords = @{}
  $sids = @()
  foreach ($name in $Accounts) {
    $password = NewPassword
    $secure = ConvertTo-SecureString $password -AsPlainText -Force
    if (Get-LocalUser -Name $name -ErrorAction SilentlyContinue) {
      Set-LocalUser -Name $name -Password $secure -PasswordNeverExpires $true -AccountNeverExpires -UserMayChangePassword $false
      Enable-LocalUser -Name $name
      Say 'changed' "the account $name has a new password"
    } else {
      New-LocalUser -Name $name -Password $secure -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires -Description $Description | Out-Null
      Say 'made' "the account $name"
    }
    $passwords[$name] = $password
    $sid = SidOf $name
    $sids += $sid.Value
    # A member of the group, and of no other local group (asked of the account). As every account, it is still among
    # Authenticated Users, which Windows puts in Users.
    $groups = @(GroupsOf $name)
    if ($groups -notcontains $Group) { Add-LocalGroupMember -Group $Group -Member $name; Say 'changed' "$name is in $Group" }
    foreach ($other in @($groups | Where-Object { $_ -ne $Group })) { Remove-LocalGroupMember -Group $other -Member $name; Say 'changed' "$name is no longer in $other" }
    # Hidden from the sign-in screen.
    if (-not (Test-Path $UserList)) {
      $special = Split-Path $UserList
      $made = if (Test-Path $special) { 'MadeUserList' } else { 'MadeSpecialAccounts' }
      New-ItemProperty -Path $Record -Name $made -PropertyType DWord -Value 1 -Force | Out-Null
      New-Item -Path $UserList -Force | Out-Null
    }
    $hidden = Get-ItemProperty -Path $UserList -Name $name -ErrorAction SilentlyContinue
    if (-not $hidden -or $hidden.$name -ne 0) { New-ItemProperty -Path $UserList -Name $name -PropertyType DWord -Value 0 -Force | Out-Null; Say 'changed' "$name is hidden from the sign-in screen" }
    # Logon rights: none but the interactive one Secondary Logon makes.
    $have = [FieldbookSandboxSetup]::Rights((SidBytes $sid))
    foreach ($right in $Denied) {
      if ($have -notcontains $right) { [FieldbookSandboxSetup]::AddRight((SidBytes $sid), $right); Say 'changed' "$name may not use $right" }
    }
  }
  # Other members of the group (projects are granted to it) go, those that are still accounts or groups and those
  # that are not.
  foreach ($member in @(MemberSidsOf $Group)) {
    if ($sids -notcontains $member) {
      $removed = $false
      try { Remove-LocalGroupMember -Group $Group -Member $member -ErrorAction Stop; $removed = $true } catch { }
      if (-not $removed) { ([ADSI]"WinNT://./$Group,group").psbase.Invoke('Remove', "WinNT://$member"); }
      Say 'changed' "$member is no longer in $Group"
    }
  }
  New-ItemProperty -Path $Record -Name 'AccountSids' -PropertyType MultiString -Value $sids -Force | Out-Null

  # The profiles, read-only to commands. Anything that cannot be listed or read fails the step.
  foreach ($name in $Accounts) {
    $sid = SidOf $name
    $loaded = [FieldbookSandboxSetup]::LoadProfile($name, $passwords[$name])
    try {
      $profilePath = ProfilePath $sid
      if (-not $profilePath) { throw "no profile for $name after its logon" }
      $problems = New-Object System.Collections.Generic.List[string]
      $raised = 0
      foreach ($path in [FieldbookSandboxSetup]::LowFiles($profilePath, $problems)) {
        if ([FieldbookSandboxSetup]::IsBelowMedium([FieldbookSandboxSetup]::Label($path, 1))) {
          [FieldbookSandboxSetup]::RaiseToMedium($path, 1, [IO.Directory]::Exists($path)); $raised++
        }
      }
      foreach ($hive in @($sid.Value, ($sid.Value + '_Classes'))) {
        foreach ($key in [FieldbookSandboxSetup]::LowKeys($hive, $problems)) {
          if ([FieldbookSandboxSetup]::IsBelowMedium([FieldbookSandboxSetup]::Label($key, 4))) { [FieldbookSandboxSetup]::RaiseToMedium($key, 4, $true); $raised++ }
        }
      }
      if ($problems.Count -gt 0) { throw "the profile of $name cannot be checked whole: $(($problems | Select-Object -First 5) -join '; ')" }
      $again = New-Object System.Collections.Generic.List[string]
      $left = [FieldbookSandboxSetup]::LowFiles($profilePath, $again).Count + [FieldbookSandboxSetup]::LowKeys($sid.Value, $again).Count + [FieldbookSandboxSetup]::LowKeys($sid.Value + '_Classes', $again).Count
      if ($left -ne 0 -or $again.Count -ne 0) { throw "$left places in the profile of $name are still writable at Low integrity, $($again.Count) cannot be checked" }
      if ($raised -gt 0) { Say 'changed' "the profile of $name ($profilePath): $raised places Low programs could write in are not writable by them now" } else { Say 'kept' "the profile of $name ($profilePath): commands may not write in it" }
    } finally { $loaded.Dispose() }
  }

  # The filtering platform.
  $picked = PickPort
  $port = $picked[0]
  if ($picked[1] -eq 'kept') { Say 'kept' "the proxy's port: $port" } else {
    New-ItemProperty -Path $Record -Name 'ProxyPort' -PropertyType DWord -Value $port -Force | Out-Null
    if ($picked[1] -eq 'made') { Say 'made' "the proxy's port: $port" } else { Say 'changed' "the proxy's port: $port (Windows now reserves $($picked[2]))" }
  }
  $count = [FieldbookSandboxSetup]::InstallFilters((SidOf $Offline).Value, $port)
  Say 'made' "$count network filters for $Offline (persistent): nothing in or out but 127.0.0.1 port $port"
  Say 'note' 'fieldbook-sandboxnet has no network filter'

  if ($Handoff) {
    $folder = HandoffFolder
    foreach ($name in $Accounts) { WriteHandoff $folder "$name.password" $passwords[$name] $PersonSid }
    WriteHandoff $folder 'proxy-port.txt' "$port" $PersonSid
    Say 'made' "the passwords for $personName to keep, in $folder"
  } else {
    Say 'note' 'no -Handoff: the passwords were not kept anywhere (run again with -Handoff to give them to the person)'
  }
  return 0
}

# --- Uninstall -------------------------------------------------------------------------------------------------------
function DoUninstall {
  $code = 0
  # One person per computer: the accounts set up for someone else are theirs to remove (exit 8), as -Install leaves them.
  $owner = RecordValue 'PersonSid'
  if ($PersonSid -and $owner -and $owner -ne $PersonSid) { Say 'failed' "Fieldbook's sandbox on this computer is set up for another account ($owner): nothing was removed"; return 8 }
  $sids = @()
  $recorded = RecordValue 'AccountSids'
  if ($recorded) { $sids += @($recorded | Where-Object { $_ -cmatch '^S-1-5-21(-[0-9]{1,10}){4}\z' }) }
  $kept = @()
  foreach ($name in $Accounts) {
    $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
    if ($user -and $user.Description -ne $Description) { Say 'kept' "the account ${name}: Fieldbook did not make it"; $kept += $name; continue }
    if ($user -and $sids -notcontains $user.SID.Value) { $sids += $user.SID.Value }
  }
  $pending = @()
  foreach ($text in $sids) {
    $sid = New-Object Security.Principal.SecurityIdentifier($text)
    # An account of ours is found by its SID: renamed, it is still ours; one of another description is not.
    $user = Get-LocalUser -SID $sid -ErrorAction SilentlyContinue
    if ($user -and $user.Description -ne $Description) { Say 'kept' "the account $($user.Name) ($text): its description is not Fieldbook's"; continue }
    $stopped = StopProcessesOf $text
    if ($stopped -gt 0) { Say 'removed' "$stopped processes of $text (ended)" }
    $rights = [FieldbookSandboxSetup]::Rights((SidBytes $sid))
    if ($rights.Count -gt 0) { [FieldbookSandboxSetup]::RemoveAllRights((SidBytes $sid)); Say 'removed' "the logon rights of $text ($($rights -join ', '))" }
    $profile = Get-CimInstance Win32_UserProfile -Filter "SID='$text'" -ErrorAction SilentlyContinue
    if ($profile) {
      $path = $profile.LocalPath
      try { $profile | Remove-CimInstance -ErrorAction Stop; Say 'removed' "the profile $path" }
      catch { Say 'failed' "the profile $path is in use by Windows: restart the computer, then run this again ($($_.Exception.Message))"; $pending += $text; $code = 6 }
    }
    if ($user) { Remove-LocalUser -SID $sid; Say 'removed' "the account $($user.Name)" }
  }
  foreach ($name in $Accounts) {
    if ($kept -contains $name) { continue }
    if ((Test-Path $UserList) -and ((Get-Item $UserList).Property -contains $name)) { Remove-ItemProperty -Path $UserList -Name $name; Say 'removed' "the sign-in screen's value for $name" }
  }
  $group = Get-LocalGroup -Name $Group -ErrorAction SilentlyContinue
  if ($group -and $group.Description -eq $GroupDescription) { Remove-LocalGroup -Name $Group; Say 'removed' "the group $Group" }
  elseif ($group) { Say 'kept' "the group ${Group}: Fieldbook did not make it" }
  # The sign-in screen's keys, when setup made them and nothing else is in them now.
  $special = Split-Path $UserList
  $emptyList = (Test-Path $UserList) -and @((Get-Item $UserList).Property).Count -eq 0 -and @(Get-ChildItem $UserList).Count -eq 0
  if ($emptyList -and (RecordValue 'MadeSpecialAccounts') -eq 1 -and @(Get-ChildItem $special).Count -eq 1 -and @((Get-Item $special).Property).Count -eq 0) {
    Remove-Item -Path $special -Recurse; Say 'removed' 'the key SpecialAccounts (setup made it)'
  } elseif ($emptyList -and (RecordValue 'MadeUserList') -eq 1) {
    Remove-Item -Path $UserList; Say 'removed' 'the key SpecialAccounts\UserList (setup made it)'
  }
  $removed = [FieldbookSandboxSetup]::RemoveFilters()
  if ($removed[0] -gt 0) { Say 'removed' "$($removed[0]) network filters" }
  if ($removed[1] -gt 0) { Say 'removed' "the filtering platform's sublayer" }
  if ($removed[2] -gt 0) { Say 'removed' "the filtering platform's provider" }
  RemoveLeftovers
  if ($pending.Count -gt 0) {
    New-ItemProperty -Path $Record -Name 'AccountSids' -PropertyType MultiString -Value $pending -Force | Out-Null
  } elseif (Test-Path $Record) {
    Remove-Item -Path $Record -Recurse; Say 'removed' 'the record HKLM\SOFTWARE\Fieldbook\Sandbox'
    $parent = Split-Path $Record
    if ((Test-Path $parent) -and @(Get-ChildItem $parent).Count -eq 0 -and @((Get-Item $parent).Property).Count -eq 0) { Remove-Item -Path $parent }
  }
  if (@($script:Lines | Where-Object { $_ -match '^(removed|failed): ' }).Count -eq 0) { Say 'note' 'nothing of the sandbox was on this computer' }
  return $code
}

$code = 5
$reportTo = 'S-1-5-18'
try {
  if ($Install) {
    $reportTo = $PersonSid
    $code = DoInstall | Select-Object -Last 1
  } else {
    if ($Handoff) {
      # The person reads the report of the undo from a folder of its own, as after -Install.
      [FieldbookSandboxSetup]::MakeFolder((HandoffFolder), (HandoffSddl $PersonSid $false))
      $script:HandoffMade = $true
      $reportTo = $PersonSid
    }
    $code = DoUninstall | Select-Object -Last 1
  }
} catch {
  Say 'failed' ($_.Exception.Message -replace '\s+', ' ')
  $code = 5
} finally {
  FinishHandoff $reportTo
  Remove-Item -LiteralPath $ownTemp -Recurse -Force -ErrorAction SilentlyContinue
}
exit $code
