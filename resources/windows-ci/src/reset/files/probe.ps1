# The isolation probe inside Windows, run as the jobs' user by probe.yml. It opens one TCP
# connection to each target of HOO-711's probe (infrastructure/base/arc/probe.py) and
# writes what happened. Addresses come from .probe-request.json in the working folder and
# only states go back, with the request's run and list digest, so the result holds no address.
$ErrorActionPreference = 'Stop'

function Get-ConnectionState {
  param([string]$Address, [int]$Port, [int]$Milliseconds = 3000)
  $client = New-Object Net.Sockets.TcpClient
  try {
    if ($client.ConnectAsync($Address, $Port).Wait($Milliseconds)) { 'open' } else { 'timeout' }
  } catch {
    $failure = $_.Exception.GetBaseException()
    if ($failure -isnot [Net.Sockets.SocketException]) { return 'unproven' }
    switch ([string]$failure.SocketErrorCode) {
      { $_ -in 'ConnectionRefused', 'AccessDenied' } { 'refused' }
      'TimedOut' { 'timeout' }
      { $_ -in 'HostUnreachable', 'NetworkUnreachable', 'HostDown' } { 'unreachable' }
      default { 'unproven' }
    }
  } finally {
    $client.Dispose()
  }
}

$request = Get-Content -Raw -LiteralPath '.probe-request.json' | ConvertFrom-Json
$result = @{
  run       = $request.run
  inventory = $request.inventory
  targets = @($request.targets | ForEach-Object { Get-ConnectionState $_.address $_.port })
  public  = Get-ConnectionState $request.public.address $request.public.port
  github  = Get-ConnectionState $request.github.address $request.github.port
}
# Written aside first, so the waiting side never reads half a result.
ConvertTo-Json $result -Compress | Set-Content -LiteralPath '.probe-result.part'
Move-Item -LiteralPath '.probe-result.part' -Destination '.probe-result.json' -Force
