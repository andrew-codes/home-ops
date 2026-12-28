# What the Update-Gaming-PC scheduled task runs: update-self.ps1, which installs the latest release and updates
# the NVIDIA driver and DXL, while it holds the update lock.
#
# The lock is not taken in update-self.ps1, because the latest release can be older than the lock. That release
# replaces update-self.ps1, and the next night would then run without the lock. It has no nightly-update.ps1 and
# no update-lock.ps1, so it leaves these two in place.

. (Join-Path $PSScriptRoot 'logging.ps1')
. (Join-Path $PSScriptRoot 'update-lock.ps1')

try { $lock = Enter-UpdateLock $PSScriptRoot }
catch {
    Write-Log "$_"
    exit 1
}

$global:LASTEXITCODE = 0
try { & (Join-Path $PSScriptRoot 'update-self.ps1') }
finally { $lock.Dispose() }
exit $LASTEXITCODE
