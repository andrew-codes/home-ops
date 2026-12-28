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

# What the scheduled tasks read before the nightly self-update has installed a release.
$TaskScripts = 'nightly-update.ps1', 'update-lock.ps1', 'logging.ps1', 'github-release.ps1', 'start-dxl.ps1'
$EarlierUpdate = Join-Path $Tools $EarlierUpdateName

# Gives the name of each file it writes. A file that is right already is left alone.
function Copy-Scripts([string]$From, [string]$To) {
    foreach ($file in Get-ChildItem -LiteralPath $From -Recurse -File -Force) {
        $name = [IO.Path]::GetRelativePath($From, $file.FullName)
        if (($name -split '[\\/]')[0] -in $NotScripts) { continue }
        $target = Join-Path $To $name
        if ((Test-Path -LiteralPath $target) -and (Get-FileHash -LiteralPath $target).Hash -eq (Get-FileHash -LiteralPath $file.FullName).Hash) { continue }
        $folder = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder | Out-Null }
        Install-Script $file.FullName $target
        $name
    }
}

function Remove-ScriptsNotIn([string]$From, [string]$To) {
    $wanted = @(Get-ChildItem -LiteralPath $From -Recurse -Force | ForEach-Object { [IO.Path]::GetRelativePath($From, $_.FullName) })
    $extra = Get-ChildItem -LiteralPath $To -Force | Where-Object Name -NotIn $NotScripts |
        ForEach-Object { $_; if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -Force } } |
        Where-Object { [IO.Path]::GetRelativePath($To, $_.FullName) -notin $wanted } |
        # A folder sorts before what is in it, and is deleted after it.
        Sort-Object FullName -Descending
    foreach ($item in $extra) { Remove-Item -LiteralPath $item.FullName -Force; $item.Name }
}

$lock = $null
$copying = $false
$step = 'wait for the nightly self-update'
try {
    $lock = Enter-UpdateLock $Tools -WaitMinutes 30
    Assert-NoEarlierUpdate $Tools

    $step = 'register the tasks'
    $changed = @()
    foreach ($name in $TaskScripts) {
        $target = Join-Path $Tools $name
        if (Test-Path -LiteralPath $target) { continue }
        try { Install-Script (Join-Path $PSScriptRoot $name) $target -KeepExisting; $changed += $name }
        # An update of an earlier version that started after the look can write the same file. Then its file stays.
        catch { if (-not (Test-Path -LiteralPath $target)) { throw } }
    }
    $changed += @(& (Join-Path $PSScriptRoot 'install.ps1') -Tools $Tools)

    # Task Scheduler can still hold back a start of the earlier task. Without its script that start ends at once, and
    # one that has read the script already is a process, which the second look finds.
    if (Test-Path -LiteralPath $EarlierUpdate) { Remove-Item -LiteralPath $EarlierUpdate -Force; $changed += $EarlierUpdateName }
    Assert-NoEarlierUpdate $Tools

    $step = 'save the earlier scripts'
    # run.ps1 leaves the driver it downloaded in Temp: gigabytes that need no second copy.
    foreach ($old in $Backup, (Join-Path $Tools 'Temp')) {
        if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    }
    New-Item -ItemType Directory -Path $Backup | Out-Null
    Copy-Scripts $Tools $Backup | Out-Null

    $step = 'replace the scripts'
    $copying = $true
    $changed += @(Copy-Scripts $PSScriptRoot $Tools)
    $changed += @(Remove-ScriptsNotIn $PSScriptRoot $Tools)

    try { Remove-Item -LiteralPath $Backup -Recurse -Force } catch { Write-Host "Could not delete ${Backup}: $_ The next deploy deletes it." }
    # deploy.yml reads changed=.
    Write-Host "developer/tools holds the scripts of this deploy, changed=$($changed.Count) $($changed -join ', ')"

    $step = 'update the NVIDIA driver and DXL'
    $copying = $false
    # The nightly self-update runs it with this setting too.
    $ErrorActionPreference = 'Continue'
    & (Join-Path $PSScriptRoot 'run.ps1') -Tools $Tools
    if ($LASTEXITCODE -ne 0) { throw "run.ps1 exited with code $LASTEXITCODE. The scripts and their tasks are in place." }
}
catch {
    Write-Host "FAILED step=$step $_"
    if ($copying) {
        # The scripts that only the checkout has can stay: nothing in use runs them.
        try { Copy-Scripts $Backup $Tools | Out-Null; Write-Host 'Every earlier script is back.' }
        catch { Write-Host "FAILED to put the earlier scripts back: $_ The next deploy that succeeds replaces them." }
    }
    exit 1
}
finally { if ($lock) { $lock.Dispose() } }
