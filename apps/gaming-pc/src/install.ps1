# Install script to create/update the Update-Gaming-PC and Start-DXL scheduled tasks,
# and the Start-DXL-After-Deploy-* one of this deploy when the deploy runs it
# Automatically elevates to administrator if needed
#
# It registers the scripts in -Tools, by default the ones beside it, and never
# downloads a release: the deploy runs it from its own copy of src/ to put the
# checkout's scripts in use. Installing the latest release is the nightly task's job.
# It gives the name of each task it registers and each script of an earlier version it deletes.
param([string]$Tools = $PSScriptRoot)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition

# Load shared modules
. (Join-Path $ScriptDir "logging.ps1")
. (Join-Path $ScriptDir "update-lock.ps1")
. (Join-Path $ScriptDir "dxl.ps1")

# Check if running as administrator, elevate if not
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Log "Elevating to administrator..."
    $scriptFullPath = $MyInvocation.MyCommand.Definition
    Start-Process pwsh.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$scriptFullPath`" -Tools `"$Tools`""
    exit 0
}

# Everything this script sets in a task, as text. Two things differ between a new task and the same one read back:
# Windows leaves out this computer's name of a local user, and a trigger starts on the day it was made, which counts
# only while that day is still to come. The trigger's time is in UTC, so midnight is another time after the clocks
# change, and the task is then registered again.
function Get-TaskContract($Task) {
    $user = { "$($_.UserId)" -replace "^$([regex]::Escape($env:COMPUTERNAME))\\" }
    @(
        $Task.Actions | ForEach-Object { $_.Execute, $_.Arguments, $_.WorkingDirectory }
        $Task.Triggers | Where-Object { $_ } | ForEach-Object {
            $_.Enabled, $_.DaysInterval, $_.EndBoundary, (& $user)
            if ($_.StartBoundary) { ([datetime]$_.StartBoundary -le (Get-Date)), ("$($_.StartBoundary)" -replace '^.*T') }
        }
        $Task.Settings | ForEach-Object { $_.Enabled, $_.WakeToRun, $_.DisallowStartIfOnBatteries, $_.StopIfGoingOnBatteries, $_.StartWhenAvailable, $_.RunOnlyIfNetworkAvailable, $_.MultipleInstances }
        $Task.Principal | ForEach-Object { (& $user), $_.LogonType, $_.RunLevel }
    ) -join "`n"
}

function Set-Task([string]$Name, $Task) {
    $current = Get-TaskIfRegistered $Name
    if ($current -and (Get-TaskContract $current) -eq (Get-TaskContract $Task)) {
        Write-Log "Scheduled task '$Name' is already right"
        return
    }
    # -Force replaces an existing task without removing it first, so a registration
    # that fails leaves the earlier task in place.
    Register-ScheduledTask -TaskName $Name -InputObject $Task -Force -ErrorAction Stop | Out-Null
    Write-Log "Registered scheduled task '$Name': $($Task.Actions.Arguments)"
    $Name
}

function New-ScriptAction([string]$Arguments) {
    New-ScheduledTaskAction -Execute "pwsh.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File $Arguments" -WorkingDirectory $Tools
}

# Create the trigger - daily at midnight, wake to run
$Trigger = New-ScheduledTaskTrigger -Daily -At "00:00"

# Create settings - wake to run, run whether user is logged on or not
$Settings = New-ScheduledTaskSettingsSet `
    -WakeToRun `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RunOnlyIfNetworkAvailable

# Create the principal - run with highest privileges
$Principal = New-ScheduledTaskPrincipal `
    -UserId "SYSTEM" `
    -LogonType ServiceAccount `
    -RunLevel Highest

$Action = New-ScriptAction "`"$(Join-Path $Tools 'nightly-update.ps1')`""
Set-Task "Update-Gaming-PC" (New-ScheduledTask -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal)

# A nightly update of an earlier version that still runs does not hold the lock, for which the start of DXL below
# waits. So this stops here before Start-DXL is changed, and again when an earlier start of DXL runs.
Remove-EarlierUpdate $Tools -Changed 'Update-Gaming-PC'

# DXL is a visible GUI app, unlike Update-Gaming-PC's headless maintenance -
# it needs to run in the logged-in user's own desktop session, not as SYSTEM,
# which cannot interact with the desktop at all. Its README documents no
# elevation requirement (confirmed by installing and running a real release),
# so this task runs at the interactive user's normal (non-elevated) privilege
# level rather than Update-Gaming-PC's Highest. Start-Process -Verb RunAs
# above elevates this same account rather than switching accounts, so
# USERDOMAIN/USERNAME here still identify the logged-in user even after
# self-elevation.
$InteractiveUser = "$env:USERDOMAIN\$env:USERNAME"

$DxlTrigger = New-ScheduledTaskTrigger -AtLogOn -User $InteractiveUser

# By default Windows drops a start while an earlier one still runs, and that one can be waiting for the update lock.
$DxlSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances Parallel

$DxlPrincipal = New-ScheduledTaskPrincipal `
    -UserId $InteractiveUser `
    -LogonType Interactive `
    -RunLevel Limited

$DxlAction = New-ScriptAction "`"$(Join-Path $Tools 'launch-dxl.ps1')`""
Set-Task "Start-DXL" (New-ScheduledTask -Action $DxlAction -Trigger $DxlTrigger -Settings $DxlSettings -Principal $DxlPrincipal)
Remove-EarlierUpdate $Tools -Changed 'Start-DXL'

# The deploy restarts DXL with this one: see Start-DxlAfterUpdate in dxl.ps1. Nothing else starts it, so it has no trigger.
# Windows can begin that start long after the deploy has ended. So it runs a copy that no deploy changes or deletes.
if ($ScriptDir -ne $Tools) {
    $taskName = Get-DxlDeployStartTaskName
    $launchDir = Join-Path "$Tools-dxl-launch" $taskName
    New-Item -ItemType Directory -Path $launchDir -Force -ErrorAction Stop | Out-Null
    foreach ($name in $script:DxlStartScripts) {
        $copy = Join-Path $launchDir $name
        if (-not (Test-Path -LiteralPath $copy)) { Install-Script (Join-Path $ScriptDir $name) $copy }
    }
    $DxlDeployAction = New-ScriptAction "`"$(Join-Path $launchDir 'launch-dxl.ps1')`" -Tools `"$Tools`""
    Set-Task $taskName (New-ScheduledTask -Action $DxlDeployAction -Settings $DxlSettings -Principal $DxlPrincipal)
}
