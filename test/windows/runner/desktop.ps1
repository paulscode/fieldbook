# Windows sandbox runner tests, in a signed-in desktop session (D6): run by a scheduled task "only when the user is
# logged on", as the signed-in person, after layout.ps1 -Make -Person <them>. Keeps the sandbox account's password with
# DPAPI in this session, puts a marker on the clipboard, opens Notepad, runs the desktop probes as the person (the
# baseline) and through the runner, then the other cases, and checks Notepad afterwards. Writes everything to -Out.
#
#   desktop.ps1 -Out C:\Users\<person>\fb-w1r\desktop-out.txt [-Sandbox fbsbx-w1r]
param([string]$Out, [string]$Sandbox = 'fbsbx-w1r')
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = "$env:LOCALAPPDATA\Fieldbook\data\node\node.exe"
& {
  "session: $((Get-Process -Id $PID).SessionId), user: $(whoami), elevated: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"
  if (Test-Path "$env:LOCALAPPDATA\Fieldbook\config\$Sandbox.handoff") { & "$here\store.ps1" -Sandbox $Sandbox }
  Set-Clipboard -Value 'FBW1R-CLIPBOARD-MARKER'
  "clipboard set to: $(Get-Clipboard)"
  Start-Process notepad.exe | Out-Null
  $window = $null
  for ($i = 0; $i -lt 40 -and -not $window; $i++) { Start-Sleep -Milliseconds 250; $window = Get-Process notepad -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | Select-Object -First 1 }
  $hwnd = if ($window) { [long]$window.MainWindowHandle } else { 0 }
  "notepad: pid $($window.Id), window $hwnd, title '$($window.MainWindowTitle)'"
  '--- baseline: the probes as the person, on their own desktop'
  & "$here\ui.ps1" -Target $hwnd -Shot "$here\shot-person.png"
  if ($window) { $window.Refresh(); "notepad after the baseline: title '$($window.MainWindowTitle)'" }
  # The baseline renamed it; name it back so that a change through the sandbox shows.
  if ($window) { Add-Type -Namespace FbW1r -Name W -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SetWindowTextW(IntPtr h, string s);'; [void][FbW1r.W]::SetWindowTextW([IntPtr]$hwnd, 'Untitled - Notepad'); $window.Refresh(); "notepad renamed back: '$($window.MainWindowTitle)'" }
  Set-Clipboard -Value 'FBW1R-CLIPBOARD-MARKER'
  '--- through the runner: the probes on the command''s private desktop'
  & $node "$here\cases.mjs" --sandbox $Sandbox --only ui --ui $hwnd 2>&1
  if ($window) { $window.Refresh(); "notepad after the sandbox: alive $(-not $window.HasExited), title '$($window.MainWindowTitle)'"; Stop-Process -Id $window.Id -Force }
  "clipboard after: $(Get-Clipboard)"
  '--- the other cases, in this session'
  & $node "$here\cases.mjs" --sandbox $Sandbox --only basic,stdio,inside,readonly,pwshmap,refusals,proxy,kill,timing 2>&1
  'done'
} *>&1 | Out-File -FilePath $Out -Encoding utf8
