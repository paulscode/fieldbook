# Windows sandbox runner tests: as the test person (unelevated), keep the sandbox account's password with DPAPI as the
# runner reads it back (UTF-8, entropy "fieldbook-sandbox", CurrentUser), and remove the plain file. What setup's
# person-side step will do (W2).
#
#   store.ps1 -Sandbox fbsbx-w1r
param([string]$Sandbox = 'fbsbx-w1r')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$config = "$env:LOCALAPPDATA\Fieldbook\config"
$handoff = "$config\$Sandbox.handoff"
$plain = [IO.File]::ReadAllText($handoff)
$blob = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($plain), [Text.Encoding]::UTF8.GetBytes('fieldbook-sandbox'), 'CurrentUser')
[IO.File]::WriteAllBytes("$config\$Sandbox.dpapi", $blob)
Remove-Item $handoff
"stored $($blob.Length) bytes for $Sandbox; handoff removed: $(-not (Test-Path $handoff))"
