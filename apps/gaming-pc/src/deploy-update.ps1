# The part of a deploy that changes what the nightly self-update changes too, in one go while it holds the
# update lock: it replaces the scripts in developer/tools with the ones beside this script, registers their
# scheduled tasks, and updates the NVIDIA driver and DXL. The deploy runs it from its own copy of src/:
#   pwsh -NoProfile -File <the deploy's copy>\deploy-update.ps1 -Tools <developer\tools>
#
# developer/tools holds what runs outside a deploy: the nightly self-update, which installs the latest release
# there, Start-DXL and the scripts to run by hand.
param([Parameter(Mandatory = $true)][string]$Tools)
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'update-lock.ps1')

$Backup = "$Tools-before-deploy"
# Not from src/: dxl.ps1 owns dxl, whose exe is locked while DXL runs, the deploy downloads gsync.exe, the scripts
# write log.txt, and this script holds update.lock open.
$NotScripts = 'dxl', 'gsync.exe', 'log.txt', 'update.lock'

function Copy-Scripts([string]$From, [string]$To) {
    foreach ($item in Get-ChildItem -LiteralPath $From -Force | Where-Object Name -NotIn $NotScripts) {
        Copy-Item -LiteralPath $item.FullName -Destination $To -Recurse -Force
    }
}

function Remove-ScriptsNotIn([string]$From, [string]$To) {
    $wanted = @(Get-ChildItem -LiteralPath $From -Recurse -Force | ForEach-Object { [IO.Path]::GetRelativePath($From, $_.FullName) })
    $extra = Get-ChildItem -LiteralPath $To -Force | Where-Object Name -NotIn $NotScripts |
        ForEach-Object { $_; if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -Force } } |
        Where-Object { [IO.Path]::GetRelativePath($To, $_.FullName) -notin $wanted } |
        # A folder sorts before what is in it, and is deleted after it.
        Sort-Object FullName -Descending
    foreach ($item in $extra) { Remove-Item -LiteralPath $item.FullName -Force }
}

$lock = $null
$copying = $false
$step = 'wait for the nightly self-update'
try {
    $lock = Enter-UpdateLock $Tools

    $step = 'save the earlier scripts'
    # run.ps1 leaves the driver it downloaded in Temp: gigabytes that need no second copy.
    foreach ($old in $Backup, (Join-Path $Tools 'Temp')) {
        if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    }
    New-Item -ItemType Directory -Path $Backup | Out-Null
    Copy-Scripts $Tools $Backup

    $step = 'copy the scripts'
    $copying = $true
    Copy-Scripts $PSScriptRoot $Tools
    Remove-ScriptsNotIn $PSScriptRoot $Tools

    $step = 'register the tasks'
    $global:LASTEXITCODE = 0
    & (Join-Path $Tools 'install.ps1')
    if ($LASTEXITCODE -ne 0) { throw "install.ps1 exited with code $LASTEXITCODE." }

    try { Remove-Item -LiteralPath $Backup -Recurse -Force } catch { Write-Host "Could not delete ${Backup}: $_ The next deploy deletes it." }
    Write-Host 'developer/tools now holds the scripts of this deploy.'

    # From developer/tools, which holds this deploy's scripts for as long as the lock is held: run.ps1 looks for
    # DXL beside itself, and restarts it through the Start-DXL task, which runs start-dxl.ps1 from there.
    $step = 'update the NVIDIA driver and DXL'
    $copying = $false
    # The nightly self-update runs it with this setting too.
    $ErrorActionPreference = 'Continue'
    & (Join-Path $Tools 'run.ps1')
    if ($LASTEXITCODE -ne 0) { throw "run.ps1 exited with code $LASTEXITCODE. The scripts and their tasks are in place." }
}
catch {
    Write-Host "FAILED step=$step $_"
    if ($copying) {
        # Nothing is deleted here: a task that was already registered runs a script that the earlier scripts can lack.
        try { Copy-Scripts $Backup $Tools; Write-Host 'Every earlier script is back.' }
        catch { Write-Host "FAILED to put the earlier scripts back: $_ The next deploy that succeeds replaces them." }
    }
    exit 1
}
finally { if ($lock) { $lock.Dispose() } }
