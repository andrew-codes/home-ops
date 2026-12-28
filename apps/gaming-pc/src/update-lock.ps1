# What a deploy (deploy-update.ps1) and the nightly self-update (nightly-update.ps1) share, because both change the
# scripts in developer/tools, their scheduled tasks, the NVIDIA driver and DXL.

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

# The nightly task of an earlier version runs this script and takes no lock. Nothing of this version runs it.
$EarlierUpdateName = 'update-self.ps1'

# Holding the lock is not enough while such an update runs, so whoever holds it looks for one before a change.
function Assert-NoEarlierUpdate([string]$Tools) {
    $script = Join-Path $Tools $EarlierUpdateName
    $running = @(Get-ScheduledTask -TaskName 'Update-Gaming-PC' -ErrorAction SilentlyContinue |
            Where-Object { $_.State -in 'Running', 'Queued' -and "$($_.Actions.Arguments)".Contains($script, 'OrdinalIgnoreCase') })
    # That script, or the driver setup it started.
    $running += Get-CimInstance Win32_Process | Where-Object {
        "$($_.CommandLine)".Contains($script, 'OrdinalIgnoreCase') -or "$($_.ExecutablePath)".StartsWith((Join-Path $Tools 'Temp'), 'OrdinalIgnoreCase')
    }
    if ($running) { throw 'The nightly update of an earlier version is running and takes no lock, so the scripts in use, the driver and DXL were left alone. Run the deploy again when it has finished.' }
}

# Puts a whole file in place at once, or throws and leaves what is there. The nightly task reads its scripts before it
# can wait for the lock, and the power can fail at any moment, so none of them may ever be half written.
function Install-Script([string]$From, [string]$To, [switch]$KeepExisting) {
    try {
        Copy-Item -LiteralPath $From -Destination "$To.new" -Force -ErrorAction Stop
        [IO.File]::Move("$To.new", $To, -not $KeepExisting)
    }
    catch { Remove-Item -LiteralPath "$To.new" -Force -ErrorAction Ignore; throw }
}
