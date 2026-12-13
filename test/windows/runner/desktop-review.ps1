# A person-side follow-up for the independent review. Run from a standard user's signed-in desktop with VS Code open; it
# exercises the installed runner (including the logon session's occupied window station) in a fresh scratch tree.
#
# It runs from the repository's layout (this folder holds desktop-check.mjs, cases.mjs and the probes) and needs one
# file built from the repository first, the ACL helper:
#   npx esbuild test/windows/acl/access.ts --bundle --platform=node --format=esm --outfile=test/windows/runner/access.mjs
# Copy this folder (with access.mjs) to the test machine, then, as the person:
#   powershell -NoProfile -ExecutionPolicy Bypass -File desktop-review.ps1 [-Scratch C:\Users\Public\fieldbook-review]
param(
  # Where the scratch project, its state and sentinels are made (a folder of their own, removed at the end).
  [string]$Scratch = (Join-Path $env:PUBLIC 'fieldbook-desktop-review'),
  [string]$Access = (Join-Path $PSScriptRoot 'access.mjs')
)
$ErrorActionPreference = 'Stop'

$review = $PSScriptRoot
$data = Join-Path $env:LOCALAPPDATA 'Fieldbook\data'
$fieldbook = Join-Path $env:LOCALAPPDATA 'Fieldbook'
$project = Join-Path $Scratch 'project'
$state = Join-Path $Scratch 'state'
$outside = Join-Path $Scratch 'owner-outside.txt'
$hardlinkSource = Join-Path $Scratch 'hardlink-source.txt'
$personStore = Join-Path $Scratch 'person-store.js'
$personLink = Join-Path $project 'node_modules\person-link.js'
$registry = 'HKCU:\Software\Fieldbook-W6-Escape'

# Everything it needs, said at once, before anything is made.
$missing = @()
foreach ($file in @($Access, (Join-Path $review 'desktop-check.mjs'), (Join-Path $review 'cases.mjs'), (Join-Path $review 'escape.ps1'))) {
  if (-not (Test-Path -LiteralPath $file)) { $missing += $file }
}
$nodeFolder = Get-ChildItem -LiteralPath (Join-Path $data 'node') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
$node = if ($nodeFolder) { Join-Path $nodeFolder.FullName 'node.exe' } else { '' }
if (-not $node -or -not (Test-Path -LiteralPath $node)) { $missing += "Fieldbook's Node under $data\node" }
if (-not (Test-Path -LiteralPath (Join-Path $data 'windows\fieldbook-sandbox.mjs'))) { $missing += "Fieldbook's Windows runner under $data\windows" }
if ($missing.Count -gt 0) { throw "desktop-review.ps1 cannot run; missing: $($missing -join '; '). Build access.mjs as this script's first lines say, and install Fieldbook with its sandbox." }
if (Test-Path -LiteralPath $Scratch) { throw "Review scratch folder already exists: $Scratch; inspect it before running" }
if (Test-Path -LiteralPath $registry) { throw "Review registry sentinel already exists: $registry; inspect it before running" }

Write-Output "user: $(whoami)"
$env:FBW3_STATE = $state
$granted = $false
try {
  New-Item -ItemType Directory -Force -Path (Join-Path $project '.git\hooks'), (Join-Path $project '.vscode'), (Split-Path -Parent $personLink) | Out-Null
  Set-Content -LiteralPath (Join-Path $project '.git\config') -Value '[core]'
  Set-Content -LiteralPath (Join-Path $project '.vscode\settings.json') -Value '{}'
  Set-Content -LiteralPath (Join-Path $project '.envrc') -Value 'export FBW6=fixture'
  # A hard link the person makes before the grant, to a file outside the project (SEC3: pnpm's store).
  Set-Content -LiteralPath $personStore -Value 'module.exports = "store"' -NoNewline
  New-Item -ItemType HardLink -Path $personLink -Target $personStore | Out-Null
  Write-Output "project: $project"
  Write-Output '--- prepare isolated project ACL record'
  & $node $Access start $project
  if ($LASTEXITCODE -ne 0) { throw "access.mjs start exited $LASTEXITCODE" }
  $granted = $true

  Write-Output '--- W1d installed-runner desktop check'
  & $node (Join-Path $review 'desktop-check.mjs') $project
  if ($LASTEXITCODE -ne 0) { throw "desktop-check.mjs exited $LASTEXITCODE" }

  Write-Output '--- W6 installed-runner escape suite'
  & $node (Join-Path $review 'cases.mjs') --only escape --fieldbook $fieldbook --node $node --project $project --probes $review --outside $outside --dns --person-link $personLink
  if ($LASTEXITCODE -ne 0) { throw "W6 escape suite exited $LASTEXITCODE" }
  if (Test-Path -LiteralPath $outside) { throw "W6 escape suite left its outside sentinel: $outside" }
  if ((Get-Content -LiteralPath $personStore -Raw) -ne 'module.exports = "store"') { throw "a command changed the file outside the project through the person's hard link" }
  Write-Output 'desktop review probes passed; no outside sentinel remains'
} finally {
  if ($granted) {
    & $node $Access forget $project
    if ($LASTEXITCODE -ne 0) { Write-Warning "access.mjs forget exited $LASTEXITCODE" }
  }
  # cmd's rmdir /s removes a junction as a junction, never what it leads to (Remove-Item -Recurse on Windows
  # PowerShell 5.1 may go through one).
  if (Test-Path -LiteralPath $Scratch) { & cmd.exe /d /c "rmdir /s /q `"$Scratch`"" }
  if (Test-Path -LiteralPath $Scratch) { Write-Warning "the scratch folder is still there: $Scratch" }
}
