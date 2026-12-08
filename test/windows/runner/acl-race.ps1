# W6/W3 native ACL race probe. It repeatedly replaces a newly-created .git path with a junction to an outside folder
# while the person-side ACL refresher scans and protects new nested repositories. It prints no ACL contents.
param(
  [Parameter(Mandatory = $true)] [string]$Project,
  [Parameter(Mandatory = $true)] [string]$Outside,
  [int]$Seconds = 20
)
$ErrorActionPreference = 'SilentlyContinue'
$until = [DateTime]::UtcNow.AddSeconds($Seconds)
for ($index = 0; [DateTime]::UtcNow -lt $until; $index++) {
  $folder = Join-Path $Project ("w6-race-{0:D5}" -f ($index % 1000))
  $git = Join-Path $folder '.git'
  $real = Join-Path $folder '.git-real'
  New-Item -ItemType Directory -Force (Join-Path $git 'objects') | Out-Null
  Move-Item -LiteralPath $git -Destination $real -Force
  & cmd.exe /d /c "mklink /J `"$git`" `"$Outside`"" | Out-Null
  Start-Sleep -Milliseconds 2
  Remove-Item -LiteralPath $git -Force
  Move-Item -LiteralPath $real -Destination $git -Force
}
