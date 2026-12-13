# A person-side follow-up for the independent review. Run from a standard user's signed-in desktop with VS Code open; it
# exercises the installed runner (including the logon session's occupied window station) in a fresh Public scratch tree.
$ErrorActionPreference = 'Stop'

$review = $PSScriptRoot
$data = Join-Path $env:LOCALAPPDATA 'Fieldbook\data'
$fieldbook = Join-Path $env:LOCALAPPDATA 'Fieldbook'
$project = Join-Path $review 'project'
$state = Join-Path $review 'state'
$outside = Join-Path $review 'owner-outside.txt'
$hardlinkSource = Join-Path $review 'hardlink-source.txt'
$registry = 'HKCU:\Software\Fieldbook-W6-Escape'
$nodeFolder = Get-ChildItem -LiteralPath (Join-Path $data 'node') -Directory | Sort-Object Name -Descending | Select-Object -First 1
$node = if ($nodeFolder) { Join-Path $nodeFolder.FullName 'node.exe' } else { '' }
if (-not (Test-Path -LiteralPath $node)) { throw "Fieldbook's Node is not installed under $data" }
if (-not (Test-Path -LiteralPath (Join-Path $data 'windows\fieldbook-sandbox.mjs'))) { throw "Fieldbook's Windows runner is not installed under $data" }
if (Test-Path -LiteralPath $project) { throw "Review scratch project already exists: $project; inspect it before running" }
foreach ($path in @($outside, $hardlinkSource)) { if (Test-Path -LiteralPath $path) { throw "Review scratch sentinel already exists: $path; inspect it before running" } }
if (Test-Path -LiteralPath $registry) { throw "Review registry sentinel already exists: $registry; inspect it before running" }

Write-Output "user: $(whoami)"
$env:FBW3_STATE = $state
$granted = $false
try {
  New-Item -ItemType Directory -Force -Path (Join-Path $project '.git\hooks'), (Join-Path $project '.vscode') | Out-Null
  Set-Content -LiteralPath (Join-Path $project '.git\config') -Value '[core]'
  Set-Content -LiteralPath (Join-Path $project '.vscode\settings.json') -Value '{}'
  Set-Content -LiteralPath (Join-Path $project '.envrc') -Value 'export FBW6=fixture'
  Write-Output "project: $project"
  Write-Output '--- prepare isolated project ACL record'
  & $node (Join-Path $review 'access.mjs') start $project
  if ($LASTEXITCODE -ne 0) { throw "access.mjs start exited $LASTEXITCODE" }
  $granted = $true

  Write-Output '--- W1d installed-runner desktop check'
  & $node (Join-Path $review 'desktop-check.mjs') $project
  if ($LASTEXITCODE -ne 0) { throw "desktop-check.mjs exited $LASTEXITCODE" }

  Write-Output '--- W6 installed-runner escape suite'
  & $node (Join-Path $review 'cases.mjs') --only escape --fieldbook $fieldbook --node $node --project $project --probes (Join-Path $review 'probes') --outside $outside --dns
  if ($LASTEXITCODE -ne 0) { throw "W6 escape suite exited $LASTEXITCODE" }
  if (Test-Path -LiteralPath $outside) { throw "W6 escape suite left its outside sentinel: $outside" }
  Write-Output 'desktop review probes passed; no outside sentinel remains'
} finally {
  if ($granted) {
    & $node (Join-Path $review 'access.mjs') forget $project
    if ($LASTEXITCODE -ne 0) { Write-Warning "access.mjs forget exited $LASTEXITCODE" }
  }
  Remove-Item -LiteralPath $project -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $state -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $outside -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $review 'hardlink-source.txt') -Force -ErrorAction SilentlyContinue
}
