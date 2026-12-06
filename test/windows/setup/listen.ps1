# Setup's elevated step on the Windows VM: listeners for network.ps1 to reach, run in the background by whoever runs
# the tests; each accepts and closes connections, and all end by themselves after -Seconds.
#
#   listen.ps1 [-Endpoints <address/port,...>] [-UdpEndpoints <address/port,...> -Log <file>] -Seconds 120
#              [-Connect <port> -After <seconds>]
# -UdpEndpoints: UDP sockets; each datagram that comes is a line in -Log.
# A listener on an address other than loopback (0.0.0.0) makes Windows add two "Query User" block rules for
# powershell.exe to its firewall (TCP and UDP, Public): remove them after (Get-NetFirewallRule -Name '*Query User*').
# -Connect: also, from -After seconds on, try 127.0.0.1:<port> every half second for 8 s, until a connection is made
#   (network.ps1 -Listen's other side).
param([string]$Endpoints = '', [string]$UdpEndpoints = '', [string]$Log = '', [int]$Seconds = 120, [int]$Connect = 0, [int]$After = 4)
$listeners = @()
$udp = @()
foreach ($endpoint in ($UdpEndpoints -split ',' | Where-Object { $_ -ne '' })) {
  $address, $port = $endpoint -split '/'
  $udp += , @($endpoint, (New-Object Net.Sockets.UdpClient((New-Object Net.IPEndPoint([Net.IPAddress]::Parse($address), [int]$port)))))
}
foreach ($endpoint in ($Endpoints -split ',' | Where-Object { $_ -ne '' })) {
  $address, $port = $endpoint -split '/'
  $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Parse($address), [int]$port)
  $listener.Start()
  $listeners += $listener
}
$end = (Get-Date).AddSeconds($Seconds)
$connectAt = (Get-Date).AddSeconds($After)
$connected = $false
while ((Get-Date) -lt $end) {
  foreach ($listener in $listeners) { while ($listener.Pending()) { $listener.AcceptTcpClient().Dispose() } }
  foreach ($pair in $udp) {
    while ($pair[1].Available -gt 0) {
      $from = New-Object Net.IPEndPoint([Net.IPAddress]::Any, 0)
      $text = [Text.Encoding]::ASCII.GetString($pair[1].Receive([ref]$from))
      Add-Content -Path $Log -Value "udp $($pair[0]) <- '$text'"
    }
  }
  if ($Connect -ne 0 -and -not $connected -and (Get-Date) -gt $connectAt -and (Get-Date) -lt $connectAt.AddSeconds(8)) {
    $client = New-Object Net.Sockets.TcpClient
    try { $connected = $client.ConnectAsync('127.0.0.1', $Connect).Wait(400) } catch { } finally { $client.Dispose() }
  }
  Start-Sleep -Milliseconds 100
}
foreach ($listener in $listeners) { $listener.Stop() }
foreach ($pair in $udp) { $pair[1].Dispose() }
