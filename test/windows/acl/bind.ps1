# The proxy's port on the VM (W3): whether a program may bind it while Fieldbook's proxy listens there. Run through the
# runner as a command of fieldbook-sandboxnet (no network filter: it could take the port were it free), or as anyone.
#
#   bind.ps1 <port> [<seconds>]
# With seconds: then listens on 0.0.0.0 at the port for that long (Windows lets it: a less specific address), and says
# how many connections came to it; connections to 127.0.0.1 should still reach Fieldbook's proxy, the more specific.
param([int]$Port, [int]$Hold = 0)
"whoami: $(whoami)"
foreach ($address in '127.0.0.1', '0.0.0.0') {
  foreach ($reuse in $false, $true) {
    $socket = New-Object Net.Sockets.Socket([Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
    try {
      if ($reuse) { $socket.SetSocketOption([Net.Sockets.SocketOptionLevel]::Socket, [Net.Sockets.SocketOptionName]::ReuseAddress, $true) }
      $socket.Bind((New-Object Net.IPEndPoint([Net.IPAddress]::Parse($address), $Port)))
      $socket.Listen(1)
      "bind and listen ${address}:$Port, SO_REUSEADDR $reuse -> BOUND"
    } catch {
      $code = if ($_.Exception.InnerException) { $_.Exception.InnerException.SocketErrorCode } else { $_.Exception.SocketErrorCode }
      "bind and listen ${address}:$Port, SO_REUSEADDR $reuse -> REFUSED ($code)"
    } finally { $socket.Dispose() }
  }
}
if ($Hold -gt 0) {
  $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Any, $Port)
  try {
    $listener.Start()
    $came = 0
    $end = (Get-Date).AddSeconds($Hold)
    while ((Get-Date) -lt $end) { while ($listener.Pending()) { $listener.AcceptTcpClient().Dispose(); $came++ }; Start-Sleep -Milliseconds 100 }
    "listened on 0.0.0.0:$Port for $Hold s: $came connections came here"
  } catch { "listen on 0.0.0.0:$Port -> REFUSED ($($_.Exception.Message))" } finally { $listener.Stop() }
}
exit 0
