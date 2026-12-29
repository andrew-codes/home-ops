# What a deploy (deploy-update.ps1), the nightly self-update (nightly-update.ps1) and a start of DXL (launch-dxl.ps1)
# share. The first two change the scripts in developer/tools, their scheduled tasks, the NVIDIA driver and DXL.

# One lock for all of these:
#   $lock = Enter-UpdateLock $Tools -WaitMinutes 30
#   try { ... } finally { $lock.Dispose() }
#
# The lock is an open file, so Windows releases it when the process ends in any way. A named mutex would need
# its own access rule: the nightly task runs as SYSTEM and the deploy does not.
function Enter-UpdateLock([string]$Tools, [int]$WaitMinutes) {
    $path = Join-Path $Tools 'update.lock'
    for ($waited = 0; ; $waited += 5) {
        try { return [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.DirectoryNotFoundException] { throw }
        catch [IO.IOException] {
            if ($waited -ge $WaitMinutes * 60) {
                throw "Another update still runs after $WaitMinutes minutes. It can be installing a driver, so it was left alone and nothing was changed. $($_.Exception.Message)"
            }
            if ($waited -eq 0) { Write-Host "Waiting up to $WaitMinutes minutes for another update to end" }
            Start-Sleep -Seconds 5
        }
    }
}

# Gives nothing only when there is no such task. By its exact name, a task that is not there is an error, just as when
# Task Scheduler cannot be read. A name is looked for in every folder of Task Scheduler, and these tasks are at its root.
function Get-TaskIfRegistered([string]$Name) {
    Get-ScheduledTask -TaskName "$Name*" -ErrorAction Stop | Where-Object { $_.TaskName -eq $Name -and $_.TaskPath -eq '\' }
}

# Everything install.ps1 sets in a task, as text. Three things differ between a new task and the same one read back:
# Windows leaves out this computer's name of a local user, a trigger starts on the day it was made, which counts only
# while that day is still to come, and Windows gives that start in the PC's own time, "00:00:00-08:00" for the
# "08:00:00Z" of a new trigger. The time is compared in UTC, in which the task repeats, so midnight is another time after
# the clocks change, and the task is then registered again.
function Get-TaskContract($Task) {
    $user = { "$($_.UserId)" -replace "^$([regex]::Escape($env:COMPUTERNAME))\\" }
    @(
        $Task.Actions | ForEach-Object { $_.Execute, $_.Arguments, $_.WorkingDirectory }
        $Task.Triggers | Where-Object { $_ } | ForEach-Object {
            $_.Enabled, $_.DaysInterval, $_.EndBoundary, (& $user)
            if ($_.StartBoundary) { $start = [datetimeoffset]$_.StartBoundary; ($start -le (Get-Date)), $start.UtcDateTime.TimeOfDay }
        }
        $Task.Settings | ForEach-Object { $_.Enabled, $_.WakeToRun, $_.DisallowStartIfOnBatteries, $_.StopIfGoingOnBatteries, $_.StartWhenAvailable, $_.RunOnlyIfNetworkAvailable, $_.MultipleInstances }
        $Task.Principal | ForEach-Object { (& $user), $_.LogonType, $_.RunLevel }
    ) -join "`n"
}

# Registers the task, and throws unless Windows then has it with the same contract. The caller goes on to delete the script
# that the task had before, and to the driver and DXL. When Windows gives no error but has no such task, or still the one
# from before, the PC would be left without its midnight update or its start of DXL, or with one that takes no lock.
function Register-Task([string]$Name, $Task) {
    # -Force replaces an existing task without removing it first, so a registration that fails leaves the earlier task.
    Register-ScheduledTask -TaskName $Name -InputObject $Task -Force -ErrorAction Stop | Out-Null
    $registered = Get-TaskIfRegistered $Name
    if (-not $registered -or (Get-TaskContract $registered) -ne (Get-TaskContract $Task)) {
        throw "Windows gave no error, but $(if ($registered) { "$Name is not set as it should be" } else { "there is no task $Name" }), so the driver and DXL were left alone. Run the deploy again."
    }
}

# What these two tasks run in an earlier version. Those scripts take no lock, and nothing of this version runs them.
$EarlierScripts = [ordered]@{ 'Update-Gaming-PC' = 'update-self.ps1'; 'Start-DXL' = 'start-dxl.ps1' }
# What they run in this version.
$CurrentScripts = @{ 'Update-Gaming-PC' = 'nightly-update.ps1'; 'Start-DXL' = 'launch-dxl.ps1' }

# The actions that run a script, in the one form in which every version registers it. Any other action can name the script
# for another reason, such as to check that file.
function Get-ScriptAction($Actions, [string]$Script) {
    $Actions | Where-Object { $_.Execute -eq 'pwsh.exe' -and $_.Arguments -eq "-NoProfile -ExecutionPolicy Bypass -File `"$Script`"" }
}

# Gives the task while it still needs its script of an earlier version: while an action names that script and none runs the
# script of this version, because that action can then be the one that does the task's work. Start-DXL also needs it while
# an action runs it beside the new script, until the night has changed that action. Update-Gaming-PC does not: it runs
# the new script by then, and an old action that someone added beside it updates without the lock for as long as it finds
# its script.
function Get-EarlierTask([string]$Tools, [string]$Name) {
    $task = Get-TaskIfRegistered $Name
    $earlier = Join-Path $Tools $EarlierScripts[$Name]
    $names = "$($task.Actions.Arguments)".Contains($earlier, 'OrdinalIgnoreCase')
    $changed = Get-ScriptAction $task.Actions (Join-Path $Tools $CurrentScripts[$Name])
    $beside = $Name -eq 'Start-DXL' -and (Get-ScriptAction $task.Actions $earlier)
    if ($beside -or ($names -and -not $changed)) { $task }
}

# Holding the lock is not enough while one of them runs, so whoever holds it looks for them before a change.
function Assert-NoEarlierUpdate([string]$Tools) {
    $scripts = @($EarlierScripts.Values | ForEach-Object { Join-Path $Tools $_ })
    $running = @(Get-EarlierTask $Tools 'Update-Gaming-PC' | Where-Object { $_.State -in 'Running', 'Queued' })
    # One of those scripts, or the driver setup that the first one started. A command that only names one of them counts
    # too: that stops one update, and a start that this does not see would run beside the change.
    $running += Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        $line = "$($_.CommandLine)"
        ($scripts | Where-Object { $line.Contains($_, 'OrdinalIgnoreCase') }) -or "$($_.ExecutablePath)".StartsWith((Join-Path $Tools 'Temp'), 'OrdinalIgnoreCase')
    }
    if ($running) { throw 'The nightly update or a start of DXL of an earlier version is running and takes no lock, so the scripts in use, the driver and DXL were left alone. Run the deploy again when it has finished.' }
}

# Deletes each of those scripts once Windows says that its task does not need it any more. Without an answer it throws and
# leaves the script, which can be the only one that the task has. Task Scheduler can still begin a start that it took
# before, such as a nightly run that the PC missed, which it holds back for 10 minutes. Without its script it ends at once,
# and one that has read the script is a process by now, which the look finds. A deploy can stop between the two tasks, and
# Start-DXL then keeps the script that it has until the next night. It gives the name of each script that it deletes.
function Remove-EarlierUpdate([string]$Tools) {
    foreach ($earlier in $EarlierScripts.GetEnumerator()) {
        $script = Join-Path $Tools $earlier.Value
        if (-not (Get-EarlierTask $Tools $earlier.Key) -and (Test-Path -LiteralPath $script)) { Remove-Item -LiteralPath $script -Force -ErrorAction Stop; $earlier.Value }
    }
    Assert-NoEarlierUpdate $Tools
}

# Puts a whole file in place at once, or throws and leaves what is there. The nightly task reads its scripts before it
# can wait for the lock, and the update or the PC can stop at any moment, so none of them may ever be half written.
function Install-Script([string]$From, [string]$To, [switch]$KeepExisting) {
    try {
        Copy-Item -LiteralPath $From -Destination "$To.new" -Force -ErrorAction Stop
        # Windows writes a copy to the disk later than its new name, so without this a power cut after the rename
        # leaves a script with nothing in it.
        $copy = [IO.File]::Open("$To.new", 'Open', 'ReadWrite', 'ReadWrite')
        try { $copy.Flush($true) } finally { $copy.Dispose() }
        [IO.File]::Move("$To.new", $To, -not $KeepExisting)
    }
    catch { Remove-Item -LiteralPath "$To.new" -Force -ErrorAction Ignore; throw }
}
