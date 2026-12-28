# DXL (DLSS eXtended Loader, https://github.com/LCPD15/DXL) install/update logic.
#
# Not built on github-release.ps1: that module hardcodes this repo's own
# update-gaming-pc.zip artifact and tag-prefix filtering, which doesn't
# transfer to DXL's release shape. DXL's releases publish DXL-v<version>-win64.zip
# (plus a source zip and .sha256 checksums for both) with a single
# version-named top-level folder in the zip root, confirmed by downloading and
# extracting a real release (v0.7) rather than assumed - see AGENTS.md.
#
# Idempotency compares the installed PACKAGE_MANIFEST.json's "Version" field
# (which DXL's own release already ships) against the latest release tag, the
# same version-compare-before-download shape as the NVIDIA driver in run.ps1 -
# no separate marker file needed.

$script:DxlRepo = "LCPD15/DXL"
$script:DxlProcessName = "DXL"
$script:DxlStartTaskName = "Start-DXL"
$script:DxlDeployStartTaskName = "Start-DXL-After-Deploy"

function Get-DxlInstalledVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DxlDir
    )

    $manifestPath = Join-Path $DxlDir "PACKAGE_MANIFEST.json"
    if (-not (Test-Path $manifestPath)) {
        return $null
    }

    try {
        $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
        return $manifest.Version
    }
    catch {
        Write-Log "Failed to read installed DXL version from $manifestPath : $($_.Exception.Message)"
        return $null
    }
}

function Get-LatestDxlRelease {
    <#
    .SYNOPSIS
        Finds the latest DXL release and its Windows x64 zip asset.
    .OUTPUTS
        A hashtable with Version, Tag and ArtifactUrl, or $null on failure.
    #>
    $apiUrl = "https://api.github.com/repos/$script:DxlRepo/releases/latest"
    try {
        $release = Invoke-RestMethod -Uri $apiUrl -Headers @{ "User-Agent" = "home-ops-gaming-pc" }
    }
    catch {
        Write-Log "Failed to fetch the latest DXL release: $($_.Exception.Message)"
        return $null
    }

    # The win64 zip is the app itself; releases also carry a *-source.zip and
    # a .sha256 file per zip, which this pattern excludes.
    $asset = $release.assets | Where-Object { $_.name -match '-win64\.zip$' } | Select-Object -First 1
    if (-not $asset) {
        Write-Log "The latest DXL release ($($release.tag_name)) has no *-win64.zip asset."
        return $null
    }

    return @{
        Version     = $release.tag_name.TrimStart('v')
        Tag         = $release.tag_name
        ArtifactUrl = $asset.browser_download_url
    }
}

function Expand-DxlArchive {
    <#
    .SYNOPSIS
        Extracts a DXL release zip into $Destination, flattening the single
        version-named top-level folder the real release shape carries so the
        destination directory contains the application files directly.
    .DESCRIPTION
        Only flattens when the archive root is in fact exactly one directory;
        an archive that ever ships files at the zip root instead lands as-is
        rather than assuming the nested shape blindly.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [string]$ZipPath,

        [Parameter(Mandatory = $true)]
        [string]$Destination
    )

    $stagingDir = Join-Path ([System.IO.Path]::GetTempPath()) "dxl-extract-$([guid]::NewGuid())"
    New-Item -ItemType Directory -Path $stagingDir | Out-Null

    try {
        Expand-Archive -Path $ZipPath -DestinationPath $stagingDir -Force

        $topLevelEntries = @(Get-ChildItem -Path $stagingDir)
        $sourceDir = if ($topLevelEntries.Count -eq 1 -and $topLevelEntries[0].PSIsContainer) {
            $topLevelEntries[0].FullName
        }
        else {
            $stagingDir
        }

        if (Test-Path $Destination) {
            Remove-Item $Destination -Recurse -Force
        }
        New-Item -ItemType Directory -Path $Destination | Out-Null

        Get-ChildItem -Path $sourceDir | ForEach-Object {
            Move-Item -Path $_.FullName -Destination $Destination
        }
    }
    finally {
        Remove-Item $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Stop-DxlProcess([string]$DxlDir) {
    $exe = Join-Path $DxlDir "DXL.exe"
    $running = Get-Process -Name $script:DxlProcessName -ErrorAction SilentlyContinue | Where-Object {
        if (-not $_.Path) { throw "Windows does not say which DXL process $($_.Id) is, so DXL was left as it is." }
        $_.Path -eq $exe
    }
    # By default a failed stop does not end the update. The exe stays locked until the process has ended.
    $running | Stop-Process -Force -PassThru -ErrorAction Stop | Wait-Process -Timeout 30 -ErrorAction Stop
}

function Stop-PendingDxlStart {
    <#
    .SYNOPSIS
        Cancels a start of DXL that was asked for and still waits or runs,
        which could start DXL while its files are being replaced.
    #>
    foreach ($taskName in $script:DxlStartTaskName, $script:DxlDeployStartTaskName) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        for ($waited = 0; (Get-TaskIfRegistered $taskName).State -in 'Running', 'Queued'; $waited++) {
            if ($waited -eq 10) { throw "The '$taskName' task still waits or runs and could not be stopped. DXL must not start while its files are replaced." }
            Start-Sleep -Seconds 1
        }
    }
}

function Start-DxlAfterUpdate {
    <#
    .SYNOPSIS
        Restarts DXL after an update by way of a scheduled task, and returns
        when that start has ended or is cancelled.
    .DESCRIPTION
        Update-DXL runs from run.ps1 under the nightly Update-Gaming-PC task,
        which executes as SYSTEM in session 0 - a process it starts directly
        cannot show a window or reach the logged-in user's desktop, and DXL is
        a GUI app that injects into games running in that user's session.
        Start-ScheduledTask hands the actual launch to a task that install.ps1
        registered to run in the interactive user's own session, and
        start-dxl.ps1 additionally no-ops instead of double-launching if DXL
        is somehow already running.

        That call only asks, and the start can come later. The caller holds
        the update lock, so this waits for the start: after the lock is
        released, it could start DXL in the middle of the next update, or run
        the script of the next deploy. A deploy asks for a task of its own,
        which runs the deploy's copy and which nothing else starts.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [string]$DxlDir
    )

    $taskName = if ($PSScriptRoot -eq (Split-Path -Parent $DxlDir)) { $script:DxlStartTaskName } else { $script:DxlDeployStartTaskName }
    $lastRun = { (Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction Stop).LastRunTime }
    try {
        $before = & $lastRun
        Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
    }
    catch {
        Write-Log "Could not start the '$taskName' task ($($_.Exception.Message)); install.ps1 may not have run yet."
        return
    }

    for ($waited = 0; $waited -lt 60; $waited++) {
        # In this order: a start that begins between the two is then not taken for one that has ended.
        if ((& $lastRun) -ne $before -and (Get-TaskIfRegistered $taskName).State -notin 'Running', 'Queued') { return }
        Start-Sleep -Seconds 1
    }
    Stop-PendingDxlStart
    Write-Log "DXL did not start in 60 seconds, for example because nobody is signed in, so that start is cancelled. DXL starts at the next sign-in."
}

function Update-DXL {
    <#
    .SYNOPSIS
        Ensures the latest DXL release is installed to $DxlDir, stopping and
        restarting the running process across the update. No-ops when already
        on the latest version.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [string]$DxlDir
    )

    Write-Log "Checking for DXL updates..."

    $latest = Get-LatestDxlRelease
    if (-not $latest) {
        throw "Could not determine the latest DXL release."
    }

    $installedVersion = Get-DxlInstalledVersion -DxlDir $DxlDir
    if ($installedVersion -eq $latest.Version) {
        Write-Log "DXL is already on the latest version ($installedVersion). No update needed."
        return
    }

    if ($installedVersion) {
        Write-Log "DXL $installedVersion installed, $($latest.Version) available; updating..."
    }
    else {
        Write-Log "DXL not installed; installing $($latest.Version)..."
    }

    $downloadDir = Join-Path $env:TEMP "dxl-download"
    New-Item -ItemType Directory -Path $downloadDir -Force | Out-Null
    $zipPath = Join-Path $downloadDir "DXL-$($latest.Tag)-win64.zip"

    try {
        Invoke-WebRequest -Uri $latest.ArtifactUrl -OutFile $zipPath -Headers @{ "User-Agent" = "home-ops-gaming-pc" }

        Write-Log "Stopping DXL if it is running..."
        Stop-PendingDxlStart
        Stop-DxlProcess -DxlDir $DxlDir

        Write-Log "Extracting DXL to $DxlDir..."
        Expand-DxlArchive -ZipPath $zipPath -Destination $DxlDir
    }
    finally {
        Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
    }

    Write-Log "Restarting DXL..."
    Start-DxlAfterUpdate -DxlDir $DxlDir

    Write-Log "DXL updated to $($latest.Version)."
}
