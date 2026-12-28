# One lock for what a deploy and the nightly self-update both change: the scripts in developer/tools, their
# scheduled tasks, the NVIDIA driver and DXL. deploy-update.ps1 and nightly-update.ps1 dot-source it, then:
#   $lock = Enter-UpdateLock $Tools
#   try { ... } finally { $lock.Dispose() }
#
# The lock is an open file, so Windows releases it when the process ends in any way. A named mutex would need
# its own access rule: the nightly task runs as SYSTEM and the deploy does not.

$UpdateLockWaitMinutes = 30

function Enter-UpdateLock([string]$Tools) {
    $path = Join-Path $Tools 'update.lock'
    for ($waited = 0; ; $waited += 5) {
        try { return [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.DirectoryNotFoundException] { throw }
        catch [IO.IOException] {
            if ($waited -ge $UpdateLockWaitMinutes * 60) {
                throw "Another update still runs after $UpdateLockWaitMinutes minutes. It can be installing a driver, so it was left alone and nothing was changed. $($_.Exception.Message)"
            }
            if ($waited -eq 0) { Write-Host "Waiting up to $UpdateLockWaitMinutes minutes for another update to end" }
            Start-Sleep -Seconds 5
        }
    }
}
