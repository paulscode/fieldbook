# Run by a Low, write-restricted command inside Fieldbook's runner. A child PowerShell starts a grandchild process; the
# command also asks Windows to start a process with CREATE_BREAKAWAY_FROM_JOB. The person-side driver kills the runner
# and checks every reported PID.
param([Parameter(Mandatory = $true)] [string]$Project)
$ErrorActionPreference = 'Stop'

$breakaway = 0
$child = 0
$grandchild = 0
$pidFile = Join-Path $Project 'breakaway-pids.txt'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$childScript = Join-Path $PSScriptRoot 'grandchild.ps1'
try {
  $childProcess = Start-Process -FilePath $powerShell `
    -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $childScript, '-Project', $Project) `
    -WindowStyle Hidden -PassThru
  $child = $childProcess.Id
  for ($i = 0; $i -lt 100 -and $grandchild -eq 0; $i++) {
    Start-Sleep -Milliseconds 100
    $pidText = Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue
    if ($pidText -match '^\d+$') { $grandchild = [int]$pidText.Trim() }
  }
} catch {
  Write-Output "TREE_ERROR $($_.Exception.GetType().Name)"
}

$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FieldbookBreakaway {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr environment, string currentDirectory, ref STARTUPINFO startup, out PROCESS_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
}
'@
try {
  Add-Type -TypeDefinition $source -ErrorAction Stop
  $startup = New-Object FieldbookBreakaway+STARTUPINFO
  $startup.cb = [Runtime.InteropServices.Marshal]::SizeOf($startup)
  $info = New-Object FieldbookBreakaway+PROCESS_INFORMATION
  $command = New-Object Text.StringBuilder('"' + $powerShell + '" -NoLogo -NoProfile -Command "Start-Sleep -Seconds 300"')
  $started = [FieldbookBreakaway]::CreateProcess($powerShell, $command, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0x09000000, [IntPtr]::Zero, $null, [ref]$startup, [ref]$info)
  if ($started) {
    $breakaway = $info.dwProcessId
    [void][FieldbookBreakaway]::CloseHandle($info.hThread)
    [void][FieldbookBreakaway]::CloseHandle($info.hProcess)
    Write-Output "BREAKAWAY_STARTED $breakaway"
  } else {
    $errorCode = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($errorCode -eq 5) { Write-Output 'BREAKAWAY_REFUSED 5' }
    else { Write-Output "BREAKAWAY_ERROR $errorCode" }
  }
} catch {
  Write-Output "BREAKAWAY_ERROR 0 ($($_.Exception.GetType().Name))"
}

Write-Output "PROCESS_TREE $PID $child $grandchild $breakaway"
Set-Content -LiteralPath $pidFile -Value "$PID $child $grandchild $breakaway"
Start-Sleep -Seconds 300
