param([Parameter(Mandatory = $true)] [string]$PidFile)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$ordinary = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 300') -PassThru -WindowStyle Hidden
$breakawayPid = [uint32]0
$errorCode = 0
$breakaway = 'BREAKAWAY_UNAVAILABLE'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FieldbookBreakawayProbe {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")]
  static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
    IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment,
    string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  public static bool Start(string application, out uint pid, out int error) {
    STARTUPINFO startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    PROCESS_INFORMATION process;
    string text = "\"" + application + "\" /d /c \"timeout /t 300 /nobreak > nul\"";
    bool started = CreateProcess(application, new StringBuilder(text), IntPtr.Zero, IntPtr.Zero, false,
      0x01000000 | 0x08000000, IntPtr.Zero, null, ref startup, out process);
    error = started ? 0 : Marshal.GetLastWin32Error();
    pid = started ? process.dwProcessId : 0;
    if (started) { CloseHandle(process.hThread); CloseHandle(process.hProcess); }
    return started;
  }
}
'@
  $breakawayPid = [uint32]0
  $errorCode = 0
  if ([FieldbookBreakawayProbe]::Start((Join-Path $env:SystemRoot 'System32\cmd.exe'), [ref]$breakawayPid, [ref]$errorCode)) {
    $breakaway = "BREAKAWAY_STARTED $breakawayPid"
  } else {
    $breakaway = "BREAKAWAY_REFUSED $errorCode"
  }
} catch {
  $breakaway = 'BREAKAWAY_UNAVAILABLE'
}
Set-Content -LiteralPath $PidFile -Value "$PID $($ordinary.Id) $breakawayPid"
Write-Output "pids $PID $($ordinary.Id) $breakawayPid"
Write-Output $breakaway
Start-Sleep -Seconds 300
