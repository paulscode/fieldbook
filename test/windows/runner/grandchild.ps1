# Child of breakaway.ps1: a second PowerShell descendant makes the grandchildren case for the kill-on-close job.
param([Parameter(Mandatory = $true)] [string]$Project)
$ErrorActionPreference = 'Stop'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$process = Start-Process -FilePath $powerShell -ArgumentList @('-NoLogo', '-NoProfile', '-Command', 'Start-Sleep -Seconds 300') -WindowStyle Hidden -PassThru
Set-Content -LiteralPath (Join-Path $Project 'breakaway-pids.txt') -Value $process.Id
Start-Sleep -Seconds 300
