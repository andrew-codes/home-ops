# Installs the newest stable Infinitary for the user it runs as, when that one is newer than
# what is installed, and restarts the computer's work around the replacement. The deploy runs
# it once and the daily updater task runs the same file (tasks/infinitary.yml). Dot-source it
# to load the functions without running anything.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$ReleaseApi = 'https://api.github.com/repos/infinitary-labs/infinitary-apps/releases/latest'
$DownloadPrefix = 'https://github.com/infinitary-labs/infinitary-apps/releases/download/'
# Infinitary's own names: the task a join creates and the folder its run watches.
$WorkTask = 'com.getinfinitary.infinitary.work'
$WorkDir = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'infinitary/work'
$StateDir = $PSScriptRoot
# How long running turns get to finish, the limit Infinitary's own update gives them.
$TurnLimitSeconds = 120
$StopLimitSeconds = 120
# Replacing an installed copy has taken over 12 minutes on a small virtual machine, several
# times a first install.
$InstallLimitSeconds = 1800
# A deploy waits this long for a nightly run already under way, or the reverse. The deploy and the
# task allow a run more than the sum of these limits (tasks/infinitary.yml), since a run ended from
# outside skips Resume-Work.
$LockLimitSeconds = 1800

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 's'), $Message
  Add-Content -Path (Join-Path $StateDir 'infinitary.log') -Value $line -Encoding UTF8
}

# The copy installed for this user, from the entry its installer writes; $null when none is.
function Get-InfinitaryInstall {
  Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -match '^Infinitary( \d\S*)?$' } |
    Select-Object -First 1 |
    ForEach-Object { [pscustomobject]@{ Version = [string]$_.DisplayVersion } }
}

# GitHub's "latest" release is the newest one that is not a prerelease.
function Get-LatestStable {
  $release = Invoke-RestMethod -Uri $ReleaseApi -UseBasicParsing -Headers @{ 'User-Agent' = 'windows-dev-deploy' }
  if ($release.tag_name -notmatch '^v(\d+\.\d+\.\d+)$') { throw "Unexpected release tag: $($release.tag_name)" }
  $version = $Matches[1]
  $name = "Infinitary-$version-windows-x64-setup.exe"
  $installer = $release.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1
  $checksum = $release.assets | Where-Object { $_.name -eq "$name.sha256" } | Select-Object -First 1
  if (-not $installer -or -not $checksum) { throw "Release $($release.tag_name) has no $name with its .sha256." }
  foreach ($url in $installer.browser_download_url, $checksum.browser_download_url) {
    if (-not $url.StartsWith($DownloadPrefix)) { throw "Unexpected download URL: $url" }
  }
  [pscustomobject]@{ Version = $version; Name = $name; Url = $installer.browser_download_url; ChecksumUrl = $checksum.browser_download_url }
}

# Whether the stable release $Candidate is newer than $Installed. A prerelease comes before
# the stable release of the same number. A version this cannot read stops the run, since
# installing over it could be a downgrade.
function Test-Newer([string]$Candidate, [string]$Installed) {
  if ($Installed -notmatch '^(\d+\.\d+\.\d+)(-.+)?$') { throw "Cannot read the installed version '$Installed'." }
  $number = [version]$Matches[1]
  $prerelease = [bool]$Matches[2]
  $latest = [version]$Candidate
  return ($latest -gt $number) -or ($latest -eq $number -and $prerelease)
}

# Downloads the installer and keeps it only when its bytes match the published SHA-256.
function Get-CheckedInstaller($Release) {
  $file = Join-Path ([IO.Path]::GetTempPath()) $Release.Name
  $sumFile = "$file.sha256"
  try {
    Invoke-WebRequest -Uri $Release.ChecksumUrl -OutFile $sumFile -UseBasicParsing
    $expected = (((Get-Content -Path $sumFile -Raw).Trim()) -split '\s+')[0]
    if ($expected -notmatch '^[0-9a-fA-F]{64}$') { throw "The published checksum of $($Release.Name) is not a SHA-256." }
    Invoke-WebRequest -Uri $Release.Url -OutFile $file -UseBasicParsing
    $actual = (Get-FileHash -Path $file -Algorithm SHA256).Hash
    if ($actual -ne $expected) {
      Remove-Item -Path $file -Force
      throw "The downloaded $($Release.Name) does not match its published SHA-256 (got $actual)."
    }
  } finally {
    Remove-Item -Path $sumFile -Force -ErrorAction SilentlyContinue
  }
  return $file
}

# The running `Infinitary.exe work run`, the program the work task starts.
function Get-WorkRun {
  Get-CimInstance Win32_Process -Filter "Name='Infinitary.exe'" |
    Where-Object { $_.CommandLine -match '\swork\s+run(\s|$)' }
}

# Whether a crewmate's turn is running here, as the work folder last recorded it.
function Test-TurnRunning {
  foreach ($file in Get-ChildItem -Path (Join-Path $WorkDir 'tasks/*/state.json') -ErrorAction SilentlyContinue) {
    try { $state = Get-Content -Path $file.FullName -Raw | ConvertFrom-Json } catch { continue }
    if ($state.running) { return $true }
  }
  return $false
}

function Wait-While([scriptblock]$Condition, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((& $Condition) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
}

# Stops the work as Infinitary's own pause does: the task off first, so its next minute starts
# nothing, then run-stop.json, which the run reads and stops cleanly on. Nothing is killed: a
# run that does not end fails this update and keeps the installed copy.
function Suspend-Work {
  $task = Get-ScheduledTask -TaskName $WorkTask -ErrorAction SilentlyContinue
  if ($task -and $task.State -ne 'Disabled') {
    # Written before the task goes off, so a run cut short here is put right by the next one.
    Set-Content -Path (Join-Path $StateDir 'work-suspended') -Value (Get-Date -Format 's')
    $null = Disable-ScheduledTask -TaskName $WorkTask
  }
  if (-not (Get-WorkRun)) { return }
  Wait-While { (Get-WorkRun) -and (Test-TurnRunning) } $TurnLimitSeconds
  if (Test-TurnRunning) { Write-Log 'A turn is still running; the stop ends it and Infinitary carries it on afterwards.' }
  # Without a byte order mark, which Infinitary's JSON reader refuses.
  [IO.File]::WriteAllText((Join-Path $WorkDir 'run-stop.json'), (@{ at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress))
  Wait-While { Get-WorkRun } $StopLimitSeconds
  if (Get-WorkRun) { throw "Infinitary's work did not stop within $StopLimitSeconds seconds, so nothing was installed." }
  Write-Log 'Infinitary stopped its work.'
}

# Turns the work task back on only when this script turned it off: one a person paused stays off.
function Resume-Work {
  $marker = Join-Path $StateDir 'work-suspended'
  if (-not (Test-Path -Path $marker)) { return }
  if (Get-ScheduledTask -TaskName $WorkTask -ErrorAction SilentlyContinue) {
    $null = Enable-ScheduledTask -TaskName $WorkTask
    # With nobody signed in there is no session to start in; the task's own triggers start it.
    Start-ScheduledTask -TaskName $WorkTask -ErrorAction SilentlyContinue
    Write-Log 'Started the Infinitary work task again.'
  }
  Remove-Item -Path $marker -Force
}

function Install-Infinitary([string]$Installer) {
  # /S is silent. The installer is for one user and asks for no administrator.
  $process = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
  # Windows PowerShell loses the exit code unless the handle is read while the process runs.
  $null = $process.Handle
  if (-not $process.WaitForExit($InstallLimitSeconds * 1000)) { throw "The installer did not end within $InstallLimitSeconds seconds." }
  if ($process.ExitCode -ne 0) { throw "The installer failed (exit code $($process.ExitCode))." }
}

function Update-Infinitary {
  Resume-Work
  $installed = Get-InfinitaryInstall
  $release = Get-LatestStable
  if ($installed -and -not (Test-Newer $release.Version $installed.Version)) {
    return [pscustomobject]@{ Changed = $false; Message = "Infinitary $($installed.Version) is installed; the newest stable release is $($release.Version)." }
  }
  # Downloaded before anything stops, so the work is down only while the copy is replaced.
  $installer = Get-CheckedInstaller $release
  try {
    Suspend-Work
    Install-Infinitary $installer
    $now = Get-InfinitaryInstall
    if (-not $now -or $now.Version -ne $release.Version) {
      throw "The installer ended but Infinitary $($release.Version) is not installed (found '$($now.Version)')."
    }
  } finally {
    Resume-Work
    Remove-Item -Path $installer -Force -ErrorAction SilentlyContinue
  }
  $from = if ($installed) { " over $($installed.Version)" } else { '' }
  return [pscustomobject]@{ Changed = $true; Message = "Installed Infinitary $($release.Version)$from." }
}

if ($MyInvocation.InvocationName -eq '.') { return }

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
# One run at a time across sessions: a deploy over SSH and the task on the desktop.
$mutex = New-Object System.Threading.Mutex($false, 'Global\home-ops-infinitary')
$held = $false
try {
  try {
    $held = $mutex.WaitOne([TimeSpan]::FromSeconds($LockLimitSeconds))
  } catch [System.Threading.AbandonedMutexException] {
    # The last holder died; this run has the mutex and Resume-Work puts the work task right.
    $held = $true
  }
  if (-not $held) { throw 'Another Infinitary update is still running.' }
  $result = Update-Infinitary
  Write-Log $result.Message
  if ($result.Changed) { Write-Output "CHANGED $($result.Message)" } else { Write-Output $result.Message }
} catch {
  Write-Log "FAILED $($_.Exception.Message)"
  Write-Output "FAILED $($_.Exception.Message)"
  exit 1
} finally {
  if ($held) { $mutex.ReleaseMutex() }
}
