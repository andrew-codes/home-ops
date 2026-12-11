# Shared winget helpers for the deploy tasks. deploy.yml prepends this file to the
# script of every task that installs through winget, so there is one copy of the logic.
# It only defines functions; nothing runs until a task calls them.

# winget exit code 0x8A15004B: it could not open any package source.
$script:WingetSourcesFailed = -1978335157

function Find-Winget {
  # winget.exe is an MSIX alias that is often not on PATH in a non-interactive SSH
  # session, so it is resolved by hand when Get-Command misses it.
  $winget = (Get-Command winget.exe -ErrorAction SilentlyContinue).Source
  if (-not $winget) {
    $winget = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'WindowsApps') -Filter winget.exe -Recurse -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -like '*Microsoft.DesktopAppInstaller*' } |
      Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
  if (-not $winget) {
    throw 'winget.exe was not found: App Installer is missing. Install or update it, then run deploy again.'
  }
  return $winget
}

function Invoke-Winget {
  # Runs winget, returns its exit code and output. Native stderr is merged without
  # tripping $ErrorActionPreference = 'Stop'.
  param([string]$Winget, [string[]]$Arguments)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $Winget @Arguments 2>&1 | ForEach-Object { [string]$_ } | Out-String
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  return [pscustomobject]@{ ExitCode = $code; Output = $output.Trim() }
}

function Initialize-WingetSources {
  # Makes the winget source usable: update it, reset it only when the update fails,
  # and retry a few times with a delay. Returns $true when the source opened, $false
  # when it still cannot be opened (the caller decides on a fallback). Prints winget's
  # own output for every failed attempt.
  param([string]$Winget, [int]$Attempts = 3, [int]$DelaySeconds = 10)
  $agree = '--accept-source-agreements', '--disable-interactivity'
  for ($i = 1; $i -le $Attempts; $i++) {
    $r = Invoke-Winget $Winget (@('source', 'update', '--name', 'winget') + $agree)
    if ($r.ExitCode -ne 0) {
      Write-Host "winget source update failed (attempt $i of $Attempts, exit code $($r.ExitCode)):`n$($r.Output)"
      $reset = Invoke-Winget $Winget (@('source', 'reset', '--force') + $agree)
      Write-Host "winget source reset --force (exit code $($reset.ExitCode)):`n$($reset.Output)"
      $r = Invoke-Winget $Winget (@('source', 'update', '--name', 'winget') + $agree)
    }
    if ($r.ExitCode -eq 0) { return $true }
    Write-Host "winget sources are still not usable (attempt $i of $Attempts, exit code $($r.ExitCode)):`n$($r.Output)"
    if ($i -lt $Attempts) { Start-Sleep -Seconds $DelaySeconds }
  }
  return $false
}

function Install-WingetPackage {
  # Installs a package from the winget source. Returns $true when winget installed it,
  # $false when the sources could not be opened (so a caller with a fallback can use
  # it). Any other failure, and an unopenable source for a caller without a fallback
  # (-NoFallback), throws with winget's own output.
  param([string]$Winget, [string]$Id, [switch]$NoFallback, [int]$Attempts = 3, [int]$DelaySeconds = 10)
  $sourcesOpen = Initialize-WingetSources -Winget $Winget -Attempts $Attempts -DelaySeconds $DelaySeconds
  $last = $null
  if ($sourcesOpen) {
    $install = 'install', '--id', $Id, '--exact', '--silent', '--scope', 'machine', '--source', 'winget',
      '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'
    for ($i = 1; $i -le $Attempts; $i++) {
      $last = Invoke-Winget $Winget $install
      if ($last.ExitCode -eq 0) { return $true }
      Write-Host "winget install $Id failed (attempt $i of $Attempts, exit code $($last.ExitCode)):`n$($last.Output)"
      if ($last.ExitCode -ne $script:WingetSourcesFailed) { throw "winget install $Id failed (exit code $($last.ExitCode)): $($last.Output)" }
      if ($i -lt $Attempts) { Start-Sleep -Seconds $DelaySeconds }
    }
  }
  if ($NoFallback) {
    throw "winget could not open its package sources (exit code $script:WingetSourcesFailed, APPINSTALLER_CLI_ERROR_FAILED_TO_OPEN_ALL_SOURCES), so $Id was not installed. Run 'winget source update' in the guest, then run deploy again."
  }
  return $false
}
