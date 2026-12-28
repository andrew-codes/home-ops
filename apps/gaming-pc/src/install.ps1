# Install script to create/update the Update-Gaming-PC and Start-DXL scheduled tasks
# Automatically elevates to administrator if needed
#
# It registers the scripts in -Tools, by default the ones beside it, and never
# downloads a release: the deploy runs it from its own copy of src/ to put the
# checkout's scripts in use. Installing the latest release is the nightly task's job.
param([string]$Tools = $PSScriptRoot)

$TaskName = "Update-Gaming-PC"
$DxlTaskName = "Start-DXL"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ScriptPath = Join-Path $Tools "nightly-update.ps1"
$DxlStartScriptPath = Join-Path $Tools "start-dxl.ps1"

# Load shared modules
. (Join-Path $ScriptDir "logging.ps1")

# Check if running as administrator, elevate if not
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Log "Elevating to administrator..."
    $scriptFullPath = $MyInvocation.MyCommand.Definition
    Start-Process pwsh.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$scriptFullPath`" -Tools `"$Tools`""
    exit 0
}

# Create the action - run pwsh with the script, working directory set to script location
$Action = New-ScheduledTaskAction `
    -Execute "pwsh.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptPath`"" `
    -WorkingDirectory $Tools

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

# Register the scheduled task. -Force replaces an existing one without removing it
# first, so a registration that fails leaves the earlier task in place. The check
# below then finds that task, so -ErrorAction Stop is what reports the failure.
$Task = New-ScheduledTask -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal

Register-ScheduledTask -TaskName $TaskName -InputObject $Task -Force -ErrorAction Stop | Out-Null

# Verify the task was created
$createdTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($createdTask) {
    Write-Log "Successfully created scheduled task '$TaskName'"
    Write-Log "  Schedule: Daily at midnight"
    Write-Log "  Wake to run: Enabled"
    Write-Log "  Script: $ScriptPath"
    Write-Log "  Working Directory: $Tools"
}
else {
    Write-Log "Failed to create scheduled task"
    exit 1
}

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

$DxlAction = New-ScheduledTaskAction `
    -Execute "pwsh.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$DxlStartScriptPath`"" `
    -WorkingDirectory $Tools

$DxlTrigger = New-ScheduledTaskTrigger -AtLogOn -User $InteractiveUser

$DxlSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

$DxlPrincipal = New-ScheduledTaskPrincipal `
    -UserId $InteractiveUser `
    -LogonType Interactive `
    -RunLevel Limited

$DxlTask = New-ScheduledTask -Action $DxlAction -Trigger $DxlTrigger -Settings $DxlSettings -Principal $DxlPrincipal

Register-ScheduledTask -TaskName $DxlTaskName -InputObject $DxlTask -Force -ErrorAction Stop | Out-Null

$createdDxlTask = Get-ScheduledTask -TaskName $DxlTaskName -ErrorAction SilentlyContinue
if ($createdDxlTask) {
    Write-Log "Successfully created scheduled task '$DxlTaskName'"
    Write-Log "  Trigger: At logon of $InteractiveUser"
    Write-Log "  Run level: Limited (no elevation - DXL does not require it)"
    Write-Log "  Script: $DxlStartScriptPath"
}
else {
    Write-Log "Failed to create scheduled task '$DxlTaskName'"
    exit 1
}
