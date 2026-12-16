# Tailscale on windows-dev: install it from Tailscale's own package server and join the
# tailnet so the node stays connected with nobody signed in. tasks/tailscale.yml prepends
# this file to the script it runs; it only defines functions.

# The daemon may still be starting right after the install or a boot.
$TailscaleSettleSeconds = 60

function Get-TailscalePath { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }

function Invoke-Tailscale {
  # Runs tailscale.exe and returns its exit code and output. Native stderr is merged into
  # Output without tripping $ErrorActionPreference = 'Stop'. StdOut leaves it out: a
  # warning there would break the JSON of `status --json`.
  param([string[]]$Arguments)
  $exe = Get-TailscalePath
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $lines = @(& $exe @Arguments 2>&1)
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  $text = { param($from) ($from | ForEach-Object { [string]$_ } | Out-String).Trim() }
  $stdout = $lines | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }
  [pscustomobject]@{ ExitCode = $code; Output = & $text $lines; StdOut = & $text $stdout }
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
    $r = Invoke-Tailscale 'status', '--json'
    $status = if ($r.ExitCode -eq 0) { $r.StdOut | ConvertFrom-Json }
    if ($status -and $status.BackendState -notin 'NoState', 'Starting') { return $status }
    if ((Get-Date) -ge $deadline) {
      if ($status) { return $status }
      throw "tailscale status failed (exit code $($r.ExitCode)): $($r.Output)"
    }
    Start-Sleep -Seconds 2
  }
}

function Invoke-TailscaleUp {
  # Throws when `up` fails, with $Secret masked in what tailscale said.
  param([string[]]$Arguments, [string]$Secret)
  # Without --timeout, `up` waits forever for a node that never reaches Running.
  $r = Invoke-Tailscale (@('up', '--timeout=60s') + $Arguments)
  # A node waiting for approval times out too: the caller's last check says what to do.
  if ($r.ExitCode -ne 0 -and (Get-TailscaleStatus).BackendState -ne 'NeedsMachineAuth') {
    $said = if ($Secret) { $r.Output.Replace($Secret, '***') } else { $r.Output }
    throw "tailscale up failed (exit code $($r.ExitCode)): $said"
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

  $status = Get-TailscaleStatus
  $state = $status.BackendState
  # Join only a node Tailscale reports signed out. Every other state is signed in: one
  # waiting for approval has spent its one-time key, and NoState with a node key is a
  # node that has not reached Tailscale's servers yet.
  $signedOut = $state -eq 'NeedsLogin' -or ($state -eq 'NoState' -and -not $status.HaveNodeKey)
  if (-not $signedOut) {
    # Signed in already: enforce the settings, and bring a stopped node up.
    $r = Invoke-Tailscale (@('set') + $settings)
    if ($r.ExitCode -ne 0) { throw "tailscale set failed (exit code $($r.ExitCode)): $($r.Output)" }
    if ($state -eq 'Stopped') {
      Invoke-TailscaleUp $settings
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
      Invoke-TailscaleUp (@("--auth-key=file:$keyFile") + $settings) -Secret $AuthKey
    } finally {
      Remove-Item $keyFile -Force -ErrorAction SilentlyContinue
    }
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
