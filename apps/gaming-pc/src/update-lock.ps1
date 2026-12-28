# One lock for what a deploy and the nightly self-update both change: the scripts in developer/tools, the
# NVIDIA driver and DXL. Dot-source it, then:
#   $lock = Enter-UpdateLock $Tools
#   try { ... } finally { Exit-UpdateLock $lock }
#
# The lock is an open file, so Windows releases it when the process ends in any way. A named mutex would need
# its own access rule: the nightly task runs as SYSTEM and the deploy does not.

$UpdateLockWaitMinutes = 30

function Enter-UpdateLock([string]$Tools) {
    # update-self.ps1 holds it while it runs run.ps1, which takes it for itself in a deploy.
    if ($global:UpdateLock) { return }

    $path = Join-Path $Tools 'update.lock'
    for ($waited = 0; -not $global:UpdateLock; $waited += 5) {
        try { $global:UpdateLock = [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.DirectoryNotFoundException] { throw }
        catch [IO.IOException] {
            if ($waited -ge $UpdateLockWaitMinutes * 60) {
                throw "Another update still runs after $UpdateLockWaitMinutes minutes. It can be installing a driver, so it was left alone. $($_.Exception.Message)"
            }
            if ($waited -eq 0) { Write-Host "Waiting up to $UpdateLockWaitMinutes minutes for another update to end" }
            Start-Sleep -Seconds 5
        }
    }
    return $global:UpdateLock
}

function Exit-UpdateLock($Lock) {
    if ($Lock) {
        $global:UpdateLock = $null
        $Lock.Dispose()
    }
}
