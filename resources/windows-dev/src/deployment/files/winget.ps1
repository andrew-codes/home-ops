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
  # $false when the sources could not be opened (so the caller can use a fallback).
  # Any other failure throws with winget's own output.
  param([string]$Winget, [string]$Id, [int]$Attempts = 3, [int]$DelaySeconds = 10, [switch]$SkipSourceRepair)
  $sourcesOpen = $SkipSourceRepair -or (Initialize-WingetSources -Winget $Winget -Attempts $Attempts -DelaySeconds $DelaySeconds)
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
  return $false
}

function Install-GitFromGitHub {
  # The official installer, for a guest where winget cannot open its sources.
  $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -UseBasicParsing -Headers @{ 'User-Agent' = 'windows-dev-deploy' }
  $asset = $release.assets | Where-Object { $_.name -match '^Git-[0-9.]+(\.windows\.[0-9]+)?-64-bit\.exe$' } | Select-Object -First 1
  if (-not $asset) { throw "No 64-bit Git for Windows installer in release $($release.tag_name)." }
  if ($asset.browser_download_url -notmatch '^https://github\.com/git-for-windows/git/releases/download/') {
    throw "Unexpected Git for Windows download URL: $($asset.browser_download_url)"
  }
  $file = Join-Path $env:TEMP $asset.name
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing
  $sig = Get-AuthenticodeSignature -FilePath $file
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'CN=(Johannes Schindelin|Git for Windows)') {
    Remove-Item $file -Force
    throw "The downloaded Git for Windows installer is not validly signed by the Git for Windows signer (status $($sig.Status), subject $($sig.SignerCertificate.Subject))."
  }
  $p = Start-Process -FilePath $file -ArgumentList '/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES' -Wait -PassThru
  Remove-Item $file -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -ne 0) { throw "The Git for Windows installer failed (exit code $($p.ExitCode))." }
}
