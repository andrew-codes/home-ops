# Replaces the scripts in developer/tools with the ones beside this script and registers their scheduled tasks.
# The deploy copies src/ to a folder of its own, runs its steps from there and runs this once:
#   pwsh -NoProfile -File <the deploy's copy>\switch-scripts.ps1 -Tools <developer\tools>
#
# developer/tools holds what runs outside a deploy: the nightly self-update, which installs the latest release
# there, Start-DXL and the scripts to run by hand.
param([Parameter(Mandatory = $true)][string]$Tools)
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'update-lock.ps1')

$Backup = "$Tools-before-deploy"
# Not scripts: src/dxl.ps1 owns dxl, whose exe is locked while DXL runs, the deploy downloads gsync.exe, and
# this script holds update.lock open.
$Kept = 'dxl', 'gsync.exe', 'update.lock'

# Copies before it deletes, so that a script is missing from $To at no time.
function Copy-Scripts([string]$From, [string]$To) {
    foreach ($item in Get-ChildItem -LiteralPath $From -Force | Where-Object Name -NotIn $Kept) {
        Copy-Item -LiteralPath $item.FullName -Destination $To -Recurse -Force
    }
    $wanted = @(Get-ChildItem -LiteralPath $From -Recurse -Force | ForEach-Object { [IO.Path]::GetRelativePath($From, $_.FullName) })
    $extra = Get-ChildItem -LiteralPath $To -Force | Where-Object Name -NotIn $Kept |
        ForEach-Object { $_; if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -Force } } |
        Where-Object { [IO.Path]::GetRelativePath($To, $_.FullName) -notin $wanted } |
        # A folder sorts before what is in it, and is deleted after it.
        Sort-Object FullName -Descending
    foreach ($item in $extra) { Remove-Item -LiteralPath $item.FullName -Force }
}

$copying = $false
$lock = $null
$step = 'wait for the nightly self-update'
try {
    $lock = Enter-UpdateLock $Tools

    $step = 'save the earlier scripts'
    # run.ps1 leaves the driver it downloaded there: gigabytes that need no second copy.
    foreach ($old in $Backup, (Join-Path $Tools 'Temp')) {
        if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    }
    New-Item -ItemType Directory -Path $Backup | Out-Null
    Copy-Scripts $Tools $Backup

    $step = 'copy the scripts'
    $copying = $true
    Copy-Scripts $PSScriptRoot $Tools

    $step = 'register the tasks'
    $global:LASTEXITCODE = 0
    & (Join-Path $Tools 'install.ps1')
    if ($LASTEXITCODE -ne 0) { throw "install.ps1 exited with code $LASTEXITCODE." }

    try { Remove-Item -LiteralPath $Backup -Recurse -Force } catch { Write-Host "Could not delete ${Backup}: $_ The next deploy deletes it." }
}
catch {
    Write-Host "FAILED step=$step $_"
    if ($copying) {
        try { Copy-Scripts $Backup $Tools; Write-Host 'The earlier scripts are back.' }
        catch { Write-Host "FAILED to put the earlier scripts back: $_ The next deploy that succeeds replaces them." }
    }
    else { Write-Host 'No script was changed.' }
    exit 1
}
finally { Exit-UpdateLock $lock }

Write-Host 'developer/tools now holds the scripts of this deploy.'
