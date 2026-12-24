# Tailscale on windows-dev: install it from Tailscale's own package server and join the
# tailnet so the node stays connected with nobody signed in. tasks/tailscale.yml prepends
# this file to the script it runs; it only defines functions.

# Tailnet devices reach Remote Desktop and SSH and nothing else. Tailscale's own firewall
# rule allows every listening port, and only a block rule overrides an allow rule, so
# these block the ports on either side of those. RDP also runs over UDP 3389. Home
# network addresses are not matched.
$TailnetAddresses = '100.64.0.0/10', 'fd7a:115c:a1e0::/48'
$TailnetBlockedPorts = @{
  TCP = '1-21', '23-3388', '3390-65535'
  UDP = '1-3388', '3390-65535'
}

# Where scripts/deploy.ts reads the auth key, for the messages.
$AuthKeyField = 'tailscale/auth-key'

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

function ConvertTo-TailscaleVersion {
  param([string]$Text)
  if ($Text -notmatch '^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$') {
    throw "Cannot compare Tailscale version '$Text'."
  }
  $revision = if ($Matches[4]) { [int]$Matches[4] } else { 0 }
  return [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3], $revision)
}

function Get-TailscaleMsiVersion {
  param([string]$File)
  $installer = $database = $view = $record = $null
  try {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $database = $installer.OpenDatabase($File, 0)
    $view = $database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductVersion''')
    $null = $view.Execute()
    $record = $view.Fetch()
    if (-not $record) { throw 'The Tailscale installer has no ProductVersion.' }
    return $record.StringData(1)
  } finally {
    try {
      if ($view) { $null = $view.Close() }
    } finally {
      foreach ($item in $record, $view, $database, $installer) {
        if ($item -and [Runtime.InteropServices.Marshal]::IsComObject($item)) {
          $null = [Runtime.InteropServices.Marshal]::ReleaseComObject($item)
        }
      }
    }
  }
}

function Install-Tailscale {
  # UpSettings are the flags Connect-Tailnet applies. A stopped client is brought up with them and no key.
  param([string[]]$UpSettings = @())
  $temp = [IO.Path]::GetTempPath()
  $run = [guid]::NewGuid().ToString('N')
  $file = Join-Path $temp "tailscale-$run.msi"
  $log = Join-Path $temp "tailscale-$run.log"
  $script:PreUpgradeIdentity = $null
  try {
    Invoke-WebRequest -Uri 'https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi' -OutFile $file -UseBasicParsing
    $sig = Get-AuthenticodeSignature -FilePath $file
    $subject = if ($sig.SignerCertificate) {
      ([Security.Cryptography.X509Certificates.X500DistinguishedName]::new($sig.SignerCertificate.Subject)).Decode(
        [Security.Cryptography.X509Certificates.X500DistinguishedNameFlags]::UseNewLines)
    }
    if ($sig.Status -ne 'Valid' -or $subject -notmatch '(?m)^O=Tailscale Inc\.\r?$') {
      throw "The downloaded Tailscale installer is not validly signed by Tailscale (status $($sig.Status))."
    }
    if (Test-Path (Get-TailscalePath)) {
      $installed = Invoke-Tailscale 'version'
      if ($installed.ExitCode -ne 0) { throw "Cannot read the installed Tailscale version: $($installed.Output)" }
      $installedVersion = ConvertTo-TailscaleVersion (($installed.StdOut -split "`r?`n")[0].Trim())
      $msiVersion = ConvertTo-TailscaleVersion (Get-TailscaleMsiVersion $file)
      if ($installedVersion -ge $msiVersion) { return $false }
      $before = Get-TailscaleStatus
      if ($before.BackendState -eq 'Stopped') {
        # A stopped client has no network map, so its identity is read only once it is up.
        Invoke-TailscaleUp $UpSettings
        $before = Get-TailscaleStatus -RequireIdentity
      } elseif (-not $before.Self.ID) {
        $before = Get-TailscaleStatus -RequireIdentity
      }
      $signedOut = $before.BackendState -eq 'NeedsLogin' -or ($before.BackendState -eq 'NoState' -and -not $before.HaveNodeKey)
      if (-not $signedOut) {
        if (-not $before.Self.ID) { throw 'Cannot upgrade a signed-in Tailscale client without its node identity.' }
        $script:PreUpgradeIdentity = $before.Self.ID
      }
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
  if ($p.ExitCode -eq 3010) { throw 'Tailscale installation requires a restart before completion; no reboot was requested.' }
  if ($p.ExitCode -eq 1641) { throw 'The Tailscale installer reported that a restart was initiated; upgrade completion is not confirmed.' }
  return $true
}

function Limit-TailnetInbound {
  # Returns $true when it added a rule. A rule that is there is set again, so that one
  # changed by hand does not stay open.
  $added = $false
  foreach ($protocol in 'TCP', 'UDP') {
    $rule = @{
      Name = "windows-dev-tailnet-$($protocol.ToLower())"
      Direction = 'Inbound'; Action = 'Block'; Enabled = 'True'; Profile = 'Any'
      Protocol = $protocol; LocalPort = $TailnetBlockedPorts[$protocol]; RemoteAddress = $TailnetAddresses
    }
    if (Get-NetFirewallRule -Name $rule.Name -ErrorAction SilentlyContinue) {
      Set-NetFirewallRule @rule
    } else {
      $null = New-NetFirewallRule @rule -DisplayName "Tailnet: only Remote Desktop and SSH ($protocol)"
      $added = $true
    }
  }
  return $added
}

function Get-TailscaleStatus {
  param([switch]$RequireIdentity)
  $deadline = (Get-Date).AddSeconds($TailscaleSettleSeconds)
  while ($true) {
    $r = Invoke-Tailscale 'status', '--json'
    $status = if ($r.ExitCode -eq 0) { $r.StdOut | ConvertFrom-Json }
    $signedOut = $status -and ($status.BackendState -eq 'NeedsLogin' -or ($status.BackendState -eq 'NoState' -and -not $status.HaveNodeKey))
    $needsIdentity = $RequireIdentity -and $status -and -not $signedOut -and -not $status.Self.ID
    if ($status -and $status.BackendState -notin 'NoState', 'Starting' -and -not $needsIdentity) { return $status }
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
    # Goes with every failed join: Tailscale's words for a refused key vary.
    $advice = if ($Secret) { ". If Tailscale refused the auth key (expired, already used, revoked or mistyped), save a new one in the 1Password field $AuthKeyField, see 'Tailscale' in resources/windows-dev/README.md." }
    throw "tailscale up failed (exit code $($r.ExitCode)): $said$advice"
  }
}

function Connect-Tailnet {
  # Joins only when the node is not signed in, so a second deploy needs no key.
  param([string]$AuthKey, [string]$Hostname)

  # Before installation or join, including an installer that requires a restart.
  $limited = Limit-TailnetInbound

  # Unattended: stays connected with nobody signed in. Routes: Windows accepts subnet
  # routes by default, and the tailnet's subnet router advertises the home network
  # itself, which would send windows-dev's own LAN traffic through the tunnel.
  $settings = '--unattended', '--accept-routes=false', "--hostname=$Hostname"
  $installed = Install-Tailscale $settings

  $status = if ($script:PreUpgradeIdentity) { Get-TailscaleStatus -RequireIdentity } else { Get-TailscaleStatus }
  $state = $status.BackendState
  # Join only a node Tailscale reports signed out. Every other state is signed in: one
  # waiting for approval has spent its one-time key, and NoState with a node key is a
  # node that has not reached Tailscale's servers yet.
  $signedOut = $state -eq 'NeedsLogin' -or ($state -eq 'NoState' -and -not $status.HaveNodeKey)
  if ($script:PreUpgradeIdentity -and ($signedOut -or $status.Self.ID -ne $script:PreUpgradeIdentity)) {
    throw 'Tailscale lost or replaced its signed-in node identity during the upgrade; it was not rejoined.'
  }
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
      throw "windows-dev is not on a tailnet and the 1Password field $AuthKeyField is empty, not set or not one word. Save a new auth key there, see 'Tailscale' in resources/windows-dev/README.md."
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

  $status = if ($script:PreUpgradeIdentity) { Get-TailscaleStatus -RequireIdentity } else { Get-TailscaleStatus }
  if ($script:PreUpgradeIdentity -and $status.Self.ID -ne $script:PreUpgradeIdentity) {
    throw 'Tailscale lost or replaced its signed-in node identity during the upgrade; it was not rejoined.'
  }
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
    Changed = [bool]($installed -or $limited -or $joined -or $state -eq 'Stopped')
    Message = "Connected to the tailnet as $name, unattended, accepting only Remote Desktop and SSH from it. $expiry"
  }
}
