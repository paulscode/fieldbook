// The fieldbook command's folder on the person's own PATH on Windows (DESIGN-platforms §6.2): the user's Path value in
// HKCU\Environment, which needs no administrator and which every terminal opened afterwards reads. Changed through
// Windows PowerShell, which reads the value as it is written (%VARIABLES% left unexpanded, so nothing else in it
// changes), adds or takes out the one folder, keeps the value's kind, and then tells running programs that the
// environment changed (WM_SETTINGCHANGE, which .NET's SetEnvironmentVariable sends), so that a new terminal from the
// Start menu sees it. Terminals open already keep the PATH they started with.
import { win32 } from 'node:path'
import { encodePowerShell, quoted, windowsPowerShellPath } from './windows-sandbox.ts'
import type { RunProgram } from './windows-setup.ts'

/** The PowerShell that adds (`add`) or takes out (`remove`) a folder of the user's Path, saying `changed` or `same`. */
export function userPathScript(folder: string, change: 'add' | 'remove' | 'remove-value' | 'has'): string {
  if (!/^[A-Za-z]:\\/.test(folder) || /[;\r\n\0"]/.test(folder)) throw new Error(`The folder ${JSON.stringify(folder)} cannot go on PATH.`)
  return [
    "$ErrorActionPreference = 'Stop'",
    // UTF-8 out (its output is read; Windows PowerShell 5.1 writes the console's code page otherwise).
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    `$folder = ${quoted(folder)}`,
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
    "if ($key -eq $null) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') }",
    'try {',
    "  $has = $key.GetValueNames() -contains 'Path'",
    "  $raw = if ($has) { [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' }",
    "  $kind = if ($has) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }",
    "  $parts = @($raw -split ';' | Where-Object { $_ -ne '' })",
    "  $same = { param($a) $a.TrimEnd('\\') -ieq $folder.TrimEnd('\\') }",
    '  $there = @($parts | Where-Object { & $same $_ }).Count -gt 0',
    change === 'has'
      ? "  if ($there) { 'there' } else { 'not-there' }; exit 0"
      : change === 'add'
        ? // Added at the end, the value otherwise as it was (a ; at its end kept after the folder, so that taking it out again gives the value back).
          "  if ($there) { 'same'; exit 0 }; $made = -not $has; $new = if ($raw -eq '') { $folder } elseif ($raw.EndsWith(';')) { $raw + $folder + ';' } else { $raw + ';' + $folder }; $key.SetValue('Path', $new, $kind)"
        : // Every other part kept as it is, empty ones too; the value removed only where setup made it (remove-value).
          `  if (-not $there) { 'same'; exit 0 }; $left = @($raw -split ';' | Where-Object { $_ -eq '' -or -not (& $same $_) }); $new = $left -join ';'; if ($new -eq '' -and $has -and ${change === 'remove-value' ? '$true' : '$false'}) { $key.DeleteValue('Path') } else { $key.SetValue('Path', $new, $kind) }`,
    '} finally { $key.Close() }',
    // Tells every program that the environment changed (a value of no consequence, set to nothing: .NET broadcasts).
    "[Environment]::SetEnvironmentVariable('FIELDBOOK_PATH_CHANGED', $null, 'User')",
    // `created` where there was no Path value before (add only).
    change === 'add' ? "if ($made) { 'created' } else { 'changed' }" : "'changed'",
  ].join('\n')
}

/** What a change of the user's Path did. */
export type PathChange = 'changed' | 'created' | 'same' | 'there' | 'not-there' | 'failed'

/** Add a folder to, or take it out of, the user's Path (or say whether it is there), with Windows PowerShell. */
export async function changeUserPath(run: RunProgram, systemRoot: string, folder: string, change: 'add' | 'remove' | 'remove-value' | 'has'): Promise<PathChange> {
  const script = userPathScript(win32.normalize(folder), change)
  const result = await run(windowsPowerShellPath(systemRoot), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)])
  const said = result.stdout.trim().split(/\r?\n/).at(-1)?.trim()
  if (result.code !== 0) return 'failed'
  return said === 'changed' || said === 'created' || said === 'same' || said === 'there' || said === 'not-there' ? said : 'failed'
}
