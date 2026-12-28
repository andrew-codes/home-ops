# What the Update-Gaming-PC scheduled task runs: it installs the latest release over the scripts beside it, then runs
# that release's run.ps1, which updates the NVIDIA driver and DXL. It holds the update lock from start to end.
#
# The lock and the way a release is installed are here and in update-lock.ps1, because the latest release can be older
# than these two files. That release then replaces every script it has and leaves these two in place, and launch-dxl.ps1,
# which starts DXL after its update.

. (Join-Path $PSScriptRoot 'logging.ps1')
. (Join-Path $PSScriptRoot 'update-lock.ps1')

# Far longer than a deploy waits: this is the only start of the night, and a deploy that installs a driver can be slow.
try {
    $lock = Enter-UpdateLock $PSScriptRoot -WaitMinutes 720
    Remove-EarlierUpdate $PSScriptRoot | Out-Null
}
catch {
    Write-Log "$_"
    exit 1
}

try {
    . (Join-Path $PSScriptRoot 'github-release.ps1')
    Write-Log 'Checking for updates...'
    $release = Get-ReleaseArtifact -WorkingDirectory $PSScriptRoot
    if (-not $release) {
        Write-Log 'Failed to download the release'
        exit 1
    }

    Write-Log 'Updating files...'
    foreach ($file in Get-ChildItem -LiteralPath $release -File) {
        # A release from before the lock has the scripts that take none. By its own name, a start that Task Scheduler
        # still holds back would find it.
        $name = if ($file.Name -in $EarlierScripts.Values) { "$($file.Name).retired" } else { $file.Name }
        Write-Log "  Installing $name"
        try { Install-Script $file.FullName (Join-Path $PSScriptRoot $name) }
        catch {
            Write-Log "Could not install $name, so run.ps1 does not run tonight. The next night installs the whole release again. $_"
            exit 1
        }
    }
    Remove-Item -LiteralPath $release -Recurse -Force
    Write-Log 'Update complete.'

    Write-Log 'Executing run.ps1...'
    $global:LASTEXITCODE = 0
    & (Join-Path $PSScriptRoot 'run.ps1')
    exit $LASTEXITCODE
}
finally { $lock.Dispose() }
