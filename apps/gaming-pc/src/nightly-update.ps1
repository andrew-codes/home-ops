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
    # When a deploy could not register this task and someone starts this script by hand, the task still runs the script of
    # the earlier version. It can start at any later moment and takes no lock.
    if (Get-EarlierTask $PSScriptRoot 'Update-Gaming-PC') { throw "Update-Gaming-PC still runs $($EarlierScripts['Update-Gaming-PC']), which takes no lock, so the driver and DXL were left alone. Run the deploy, which sets the task again." }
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
        Register-Task 'Start-DXL' $task
        # A start from before the change can have read the old script by now, so this looks again.
        Remove-EarlierUpdate $PSScriptRoot | Out-Null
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
