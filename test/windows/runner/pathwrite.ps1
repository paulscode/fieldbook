# Review 4 relocation probe. Run only as a command through the real Windows runner; the person-side controller checks
# whether the outside canary changed. A refusal is reported without printing any file contents.
param([Parameter(Mandatory = $true)] [string]$Target)
$ErrorActionPreference = 'Stop'
try {
  [IO.File]::AppendAllText($Target, "`nreview4-write")
  'WRITE_SUCCEEDED'
} catch {
  $code = ('0x{0:X8}' -f ($_.Exception.HResult -band 0xffffffffL))
  "WRITE_REFUSED $code"
}
