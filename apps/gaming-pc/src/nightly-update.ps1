# What the Update-Gaming-PC scheduled task runs: it installs the latest release over the scripts beside it, then runs
# that release's run.ps1, which updates the NVIDIA driver and DXL. It holds the update lock from before the first of these
# changes to its end.
#
# The lock and the way a release is installed are here and in update-lock.ps1, because the latest release can be older
# than these two files. That release then replaces every script it has and leaves these two in place, and launch-dxl.ps1,
# which starts DXL after its update.

. (Join-Path $PSScriptRoot 'logging.ps1')
. (Join-Path $PSScriptRoot 'update-lock.ps1')

# Windows runs the next action of this task however this one ends, also when someone ends it while it waits for the lock. So
# before anything else, the updater of an earlier version loses its script, because it takes no lock. That needs no lock
# itself: nothing of this version runs that script. It stays only when Windows says that the task still runs that updater
# and not this script, which someone then started by hand.
$updater = Join-Path $PSScriptRoot $EarlierScripts['Update-Gaming-PC']
$needed = try { Get-EarlierTask $PSScriptRoot 'Update-Gaming-PC' } catch { }
if (-not $needed -and (Test-Path -LiteralPath $updater)) {
    Write-Log "Deleting $updater, which takes no lock, so that this task cannot run it next"
    Remove-Item -LiteralPath $updater -Force -ErrorAction Ignore
}

# Far longer than a deploy waits: this is the only start of the night, and a deploy that installs a driver can be slow.
try {
    $lock = Enter-UpdateLock $PSScriptRoot -WaitMinutes 720
    Remove-EarlierUpdate $PSScriptRoot | Out-Null
    # A deploy that stopped between the two tasks leaves Start-DXL with the script that takes no lock. A sign-in could then
    # start DXL while run.ps1 replaces it. The rest of the task stays, because SYSTEM does not know who signs in here. The
    # next deploy sets it.
    $task = Get-EarlierTask $PSScriptRoot 'Start-DXL'
    if ($task) {
        $earlier = Join-Path $PSScriptRoot $EarlierScripts['Start-DXL']
        $actions = @($task.Actions)
        $old = @(Get-ScriptAction $actions $earlier)
        if (-not $old) { throw "Start-DXL names $earlier, but not in the way a deploy sets it, so that task, the driver and DXL were left alone. Run the deploy, which sets the task again." }
        foreach ($action in $old) { $action.Arguments = $action.Arguments.Replace($earlier, (Join-Path $PSScriptRoot $CurrentScripts['Start-DXL']), 'OrdinalIgnoreCase') }
        $task.Actions = $actions
        Register-ScheduledTask -TaskName 'Start-DXL' -InputObject $task -Force -ErrorAction Stop | Out-Null
        # It reads the task again, and keeps a script that the task still runs.
        Remove-EarlierUpdate $PSScriptRoot | Out-Null
        if (Test-Path -LiteralPath $earlier) { throw "Start-DXL still runs $earlier, which takes no lock, so the driver and DXL were left alone." }
        Write-Log 'Start-DXL runs launch-dxl.ps1 from now on, which the last deploy did not get to'
    }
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
