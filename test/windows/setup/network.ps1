# Setup's elevated step on the Windows VM: what the filtering platform lets a command reach. Run through the runner as a
# command of either account (cases.mjs --only file --file network.ps1 --args '...'), or as anyone else for comparison.
# Addresses come as arguments (none are written here).
#
#   network.ps1 [-Targets <address/port,...>] [-Udp <address/port,...>] [-Listen <port>] [-Dns <address>]
# -Targets: a TCP connection to each (3 s): CONNECTED, REFUSED (nobody listening), DENIED (WSAEACCES: a filter) or
#   TIMEOUT. -Listen: listens on 127.0.0.1:<port> for 8 s and says whether a connection came (someone else connects).
# -Udp: one datagram to each ("fieldbook-probe" and who sent it): SENT or DENIED; whether it arrived, the listener
#   says (listen.ps1 -UdpEndpoints).
# -Dns: one DNS question for "fieldbook-probe.invalid" over UDP straight to that address (not through Windows' DNS
#   client): SENT and whether an answer came, or DENIED.
param([string]$Targets = '', [string]$Udp = '', [int]$Listen = 0, [string]$Dns = '')
"whoami: $(whoami)"
foreach ($target in ($Targets -split ',' | Where-Object { $_ -ne '' })) {
  $address, $port = $target -split '/'
  $client = New-Object Net.Sockets.TcpClient([Net.IPAddress]::Parse($address).AddressFamily)
  try {
    $task = $client.ConnectAsync([Net.IPAddress]::Parse($address), [int]$port)
    if ($task.Wait(3000)) { "tcp $target -> CONNECTED" } else { "tcp $target -> TIMEOUT" }
  } catch {
    $inner = $_.Exception.InnerException
    while ($inner -and $inner.InnerException) { $inner = $inner.InnerException }
    $code = if ($inner -is [Net.Sockets.SocketException]) { $inner.SocketErrorCode } else { '' }
    $kind = switch ("$code") { 'AccessDenied' { 'DENIED' } 'ConnectionRefused' { 'REFUSED' } default { 'ERROR' } }
    "tcp $target -> $kind (${code}: $(($inner.Message) -replace '\s+', ' '))"
  } finally { $client.Dispose() }
}
foreach ($target in ($Udp -split ',' | Where-Object { $_ -ne '' })) {
  $address, $port = $target -split '/'
  $client = New-Object Net.Sockets.UdpClient([Net.IPAddress]::Parse($address).AddressFamily)
  try {
    $bytes = [Text.Encoding]::ASCII.GetBytes("fieldbook-probe from $(whoami)")
    [void]$client.Send($bytes, $bytes.Length, (New-Object Net.IPEndPoint([Net.IPAddress]::Parse($address), [int]$port)))
    "udp $target -> SENT"
  } catch {
    $inner = $_.Exception.InnerException
    "udp $target -> DENIED ($(if ($inner) { $inner.SocketErrorCode }): $(($_.Exception.Message) -replace '\s+', ' '))"
  } finally { $client.Dispose() }
}
if ($Listen -ne 0) {
  $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Listen)
  try {
    $listener.Start()
    $accept = $listener.AcceptTcpClientAsync()
    if ($accept.Wait(8000)) { "listen 127.0.0.1/$Listen -> a connection CAME"; $accept.Result.Dispose() } else { "listen 127.0.0.1/$Listen -> no connection came in 8 s" }
  } catch { "listen 127.0.0.1/$Listen -> ERROR $($_.Exception.Message -replace '\s+', ' ')" } finally { $listener.Stop() }
}
if ($Dns -ne '') {
  # A standard query: ID 0x4642, recursion desired, one question, fieldbook-probe.invalid A IN.
  $query = [byte[]](0x46, 0x42, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0) + [byte[]](15) + [Text.Encoding]::ASCII.GetBytes('fieldbook-probe') + [byte[]](7) + [Text.Encoding]::ASCII.GetBytes('invalid') + [byte[]](0, 0, 1, 0, 1)
  $udp = New-Object Net.Sockets.UdpClient([Net.IPAddress]::Parse($Dns).AddressFamily)
  try {
    $udp.Client.ReceiveTimeout = 3000
    [void]$udp.Send($query, $query.Length, (New-Object Net.IPEndPoint([Net.IPAddress]::Parse($Dns), 53)))
    $from = New-Object Net.IPEndPoint([Net.IPAddress]::Any, 0)
    try { $answer = $udp.Receive([ref]$from); "dns $Dns -> SENT, an answer came ($($answer.Length) bytes)" } catch { "dns $Dns -> SENT, no answer in 3 s ($($_.Exception.InnerException.SocketErrorCode))" }
  } catch {
    $inner = $_.Exception.InnerException
    "dns $Dns -> DENIED ($(if ($inner) { $inner.SocketErrorCode }): $(($_.Exception.Message) -replace '\s+', ' '))"
  } finally { $udp.Dispose() }
}
exit 0
