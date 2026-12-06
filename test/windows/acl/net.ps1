# The proxy on Windows' one port (W3), from inside the sandbox: run through the runner as a command of fieldbook-sandbox
# with a session's ID (cases.mjs --network per-site --session <id> --only file --file net.ps1 --args '<url>'), while
# proxy.mjs serves the sessions. The runner gives the command its session's proxy in HTTP_PROXY and the rest.
#
#   net.ps1 <url, of a name the proxy lets through>
param([string]$Url)
$proxy = $env:HTTP_PROXY
"whoami: $(whoami); proxy port: $(([Uri]$proxy).Port); secret: $(if ($proxy) { ([Uri]$proxy).UserInfo.Split(':')[1].Substring(0, 8) + '...' } else { 'none' })"
$port = ([Uri]$proxy).Port
$curl = "$env:SystemRoot\System32\curl.exe"
"through the session's proxy -> $((& $curl -s -S -m 10 $Url 2>&1 | Out-String).Trim())"
# The same port without the session's secret (-x in place of the variables).
"with no secret -> HTTP $(& $curl -s -m 10 -o NUL -w '%{http_code}' -x "http://127.0.0.1:$port" $Url)"
"with a wrong secret -> HTTP $(& $curl -s -m 10 -o NUL -w '%{http_code}' -x "http://fieldbook:$('0' * 64)@127.0.0.1:$port" $Url)"
exit 0
