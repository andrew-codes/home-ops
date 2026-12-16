# Tailscale on windows-dev: install it from Tailscale's own package server and join the
# tailnet so the node stays connected with nobody signed in. tasks/tailscale.yml prepends
# this file to the script it runs; it only defines functions.

# The daemon may still be starting right after the install or a boot.
$TailscaleSettleSeconds = 60

function Get-TailscalePath { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }

function Invoke-Tailscale {
  # Runs tailscale.exe and returns its exit code and output. Native stderr is merged
  # without tripping $ErrorActionPreference = 'Stop', or dropped with -StdoutOnly: a
  # warning there would break the JSON of `status --json`.
  param([string[]]$Arguments, [switch]$StdoutOnly)
  $exe = Get-TailscalePath
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $exe @Arguments 2>&1 |
      Where-Object { -not ($StdoutOnly -and $_ -is [System.Management.Automation.ErrorRecord]) } |
      ForEach-Object { [string]$_ } | Out-String
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  [pscustomobject]@{ ExitCode = $code; Output = $output.Trim() }
}

function Install-Tailscale {
  # Returns $true when it installed Tailscale, $false when it was already there.
  # Tailscale updates itself after that, as the tailnet is set to.
  if (Test-Path (Get-TailscalePath)) { return $false }
  $temp = [IO.Path]::GetTempPath()
  $file = Join-Path $temp 'tailscale-setup.msi'
  $log = Join-Path $temp 'tailscale-install.log'
  try {
    Invoke-WebRequest -Uri 'https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi' -OutFile $file -UseBasicParsing
    $sig = Get-AuthenticodeSignature -FilePath $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Tailscale Inc\.') {
      throw "The downloaded Tailscale installer is not validly signed by Tailscale (status $($sig.Status))."
    }
    # TS_NOLAUNCH keeps the installer from opening the app on the autologon desktop.
    $p = Start-Process -FilePath msiexec.exe -ArgumentList '/i', "`"$file`"", '/qn', '/norestart', 'TS_NOLAUNCH=1', '/L*v', "`"$log`"" -Wait -PassThru
  } finally {
    Remove-Item $file -Force -ErrorAction SilentlyContinue
  }
  if ($p.ExitCode -notin 0, 1641, 3010) {
    $tail = if (Test-Path $log) { (Get-Content $log -Tail 20) -join "`n" } else { 'no installer log' }
    throw "Installing Tailscale failed (msiexec exit code $($p.ExitCode)). Log $log, last lines:`n$tail"
  }
  return $true
}

function Get-TailscaleStatus {
  $deadline = (Get-Date).AddSeconds($TailscaleSettleSeconds)
  while ($true) {
    $r = Invoke-Tailscale 'status', '--json' -StdoutOnly
    $status = if ($r.ExitCode -eq 0) { $r.Output | ConvertFrom-Json }
    if ($status -and $status.BackendState -notin 'NoState', 'Starting') { return $status }
    if ((Get-Date) -ge $deadline) {
      if ($status) { return $status }
      throw "tailscale status failed (exit code $($r.ExitCode)): $($r.Output)"
    }
    Start-Sleep -Seconds 2
  }
}

function Connect-Tailnet {
  # Joins only when the node is not signed in, so a second deploy needs no key.
  param([string]$AuthKey, [string]$Hostname)

  $installed = Install-Tailscale

  # Unattended: stays connected with nobody signed in. Routes: Windows accepts subnet
  # routes by default, and the tailnet's subnet router advertises the home network
  # itself, which would send windows-dev's own LAN traffic through the tunnel.
  $settings = '--unattended', '--accept-routes=false', "--hostname=$Hostname"

  $state = (Get-TailscaleStatus).BackendState
  # NeedsMachineAuth is signed in and waiting for approval: its one-time key is spent.
  if ($state -in 'Running', 'Stopped', 'NeedsMachineAuth') {
    # Signed in already: enforce the settings, and bring a stopped node up.
    $r = Invoke-Tailscale (@('set') + $settings)
    if ($r.ExitCode -ne 0) { throw "tailscale set failed (exit code $($r.ExitCode)): $($r.Output)" }
    if ($state -eq 'Stopped') {
      $r = Invoke-Tailscale (@('up') + $settings)
      if ($r.ExitCode -ne 0) { throw "tailscale up failed (exit code $($r.ExitCode)): $($r.Output)" }
    }
    $joined = $false
  } else {
    $AuthKey = "$AuthKey".Trim()
    if (-not $AuthKey -or $AuthKey -match '\s') {
      throw "windows-dev is not on a tailnet and windows-dev/tailscale-auth-key is empty, not set or not one word. Save a new auth key there, see 'Tailscale' in resources/windows-dev/README.md."
    }
    # The key goes through a file in the deploy user's own temp folder, never a command line.
    $keyFile = Join-Path ([IO.Path]::GetTempPath()) "tailscale-$([guid]::NewGuid().ToString('N'))"
    try {
      [IO.File]::WriteAllText($keyFile, $AuthKey)
      $r = Invoke-Tailscale (@('up', "--auth-key=file:$keyFile") + $settings)
    } finally {
      Remove-Item $keyFile -Force -ErrorAction SilentlyContinue
    }
    if ($r.ExitCode -ne 0) { throw "tailscale up failed (exit code $($r.ExitCode)): $($r.Output.Replace($AuthKey, '***'))" }
    $joined = $true
  }

  $status = Get-TailscaleStatus
  $name = "$($status.Self.DNSName)".Split('.')[0]
  if ($status.BackendState -ne 'Running' -or $name -ne $Hostname) {
    throw "windows-dev is not connected to the tailnet as '$Hostname' (state $($status.BackendState), name '$name'). A name ending in -1 means an old '$Hostname' is still listed in the Tailscale admin console; NeedsMachineAuth means the device waits for your approval there."
  }
  $expiry = if ($status.Self.KeyExpiry) {
    "Its node key expires $(([datetime]$status.Self.KeyExpiry).ToString('yyyy-MM-dd')): turn key expiry off in the Tailscale admin console or it drops off then."
  } else {
    'Its node key does not expire.'
  }
  [pscustomobject]@{
    Changed = [bool]($installed -or $joined -or $state -eq 'Stopped')
    Message = "Connected to the tailnet as $name, unattended. $expiry"
  }
}
