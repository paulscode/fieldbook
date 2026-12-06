# Windows project permissions on the VM (W3): files a command makes in a project, which then belong to the sandbox
# account (for the checks of setup's re-apply and of uninstall, which gives them to the person). Run through the runner.
#
#   make.ps1 <project>
param([string]$Project)
"whoami: $(whoami)"
New-Item -ItemType Directory -Force "$Project\made" | Out-Null
Set-Content "$Project\made\x.txt" 'made by a command'
Set-Content "$Project\w3.code-workspace" '{}'
"made: $((Get-ChildItem -Recurse "$Project\made" | Measure-Object).Count) in made, and w3.code-workspace: $(Test-Path "$Project\w3.code-workspace")"
exit 0
