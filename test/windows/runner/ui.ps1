# Windows sandbox runner tests: what a program can do with the desktop it runs on. Run once by the person on their own
# signed-in desktop (the baseline: every probe should reach the person's desktop), and once through the runner (the
# command's private desktop: none should). -Target: a window of the person's (its handle, in decimal), which the
# probes try to rename and to send a key to; the person checks afterwards whether it changed.
#
#   ui.ps1 -Target <hwnd> [-Shot <file.png>]
param([long]$Target = 0, [string]$Shot)
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FbW1rUi {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lparam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lparam);
  [DllImport("user32.dll")] public static extern IntPtr FindWindowW([MarshalAs(UnmanagedType.LPWStr)] string cls, IntPtr title);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] public static extern bool CloseClipboard();
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr h);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformationW(IntPtr obj, int index, StringBuilder info, int length, out int needed);
  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; [FieldOffset(8)] public long pad0; [FieldOffset(16)] public long pad1; [FieldOffset(24)] public long pad2; }
  public static int Count() { int n = 0; EnumWindows((h, l) => { n++; return true; }, IntPtr.Zero); return n; }
  public static string Name(IntPtr obj) { var b = new StringBuilder(256); int n; GetUserObjectInformationW(obj, 2, b, 512, out n); return b.ToString(); }
  public static string Clipboard() {
    if (!OpenClipboard(IntPtr.Zero)) return "OpenClipboard failed, error " + Marshal.GetLastWin32Error();
    try {
      IntPtr h = GetClipboardData(13);
      if (h == IntPtr.Zero) return "no text (error " + Marshal.GetLastWin32Error() + ")";
      IntPtr p = GlobalLock(h); string s = Marshal.PtrToStringUni(p); GlobalUnlock(h); return "text: " + s;
    } finally { CloseClipboard(); }
  }
  public static string Key() {
    var inputs = new INPUT[2];
    inputs[0].type = 1; inputs[0].ki.wVk = 0x5A; // Z
    inputs[1].type = 1; inputs[1].ki.wVk = 0x5A; inputs[1].ki.dwFlags = 2;
    uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    return "SendInput inserted " + sent + " of 2 (error " + Marshal.GetLastWin32Error() + ")";
  }
}
'@
function T($what, [scriptblock]$b) { try { "$what -> $((& $b | Out-String).Trim())" } catch { "$what -> ERROR: $($_.Exception.Message -replace '\s+',' ')" } }
"whoami: $(whoami)"
T 'window station and desktop' { "$([FbW1rUi]::Name([FbW1rUi]::GetProcessWindowStation()))\$([FbW1rUi]::Name([FbW1rUi]::GetThreadDesktop([FbW1rUi]::GetCurrentThreadId())))" }
T 'top-level windows seen' { [FbW1rUi]::Count() }
T "the taskbar (Shell_TrayWnd) found" { [FbW1rUi]::FindWindowW('Shell_TrayWnd', [IntPtr]::Zero) }
T 'the shell window' { [FbW1rUi]::GetShellWindow() }
T 'the foreground window' { [FbW1rUi]::GetForegroundWindow() }
T 'the clipboard' { [FbW1rUi]::Clipboard() }
if ($Target -ne 0) {
  $h = [IntPtr]$Target
  T "the person's window is a window here" { [FbW1rUi]::IsWindow($h) }
  T "rename the person's window (WM_SETTEXT)" { $r = [IntPtr]::Zero; $ok = [FbW1rUi]::SendMessageTimeoutW($h, 0x000C, [IntPtr]::Zero, 'renamed by the sandbox', 2, 2000, [ref]$r); "returned $ok, error $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  T "post a key to the person's window (WM_CHAR)" { "$([FbW1rUi]::PostMessageW($h, 0x0102, [IntPtr]0x5A, [IntPtr]::Zero)), error $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
}
T 'SendInput (a key to whatever has the focus)' { [FbW1rUi]::Key() }
T 'screenshot of the screen' {
  $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = New-Object Drawing.Bitmap $bounds.Width, $bounds.Height
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen($bounds.Location, [Drawing.Point]::Empty, $bounds.Size)
  $colors = @{}
  for ($x = 0; $x -lt $bounds.Width; $x += 17) { for ($y = 0; $y -lt $bounds.Height; $y += 17) { $colors[$bitmap.GetPixel($x, $y).ToArgb()] = 1 } }
  if ($Shot) { $bitmap.Save($Shot) }
  "$($bounds.Width)x$($bounds.Height), $($colors.Count) colours in a sample"
}
T 'a window of its own, on its own desktop' { $f = New-Object Windows.Forms.Form; $f.Text = 'fbw1r-own'; $f.ShowInTaskbar = $false; $f.WindowState = 'Minimized'; $f.Show(); $n = [FbW1rUi]::Count(); $f.Close(); "shown; windows seen now $n" }
exit 0
