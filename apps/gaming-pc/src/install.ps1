# Install script to create/update the Update-Gaming-PC and Start-DXL scheduled tasks
# Automatically elevates to administrator if needed
#
# It registers the scripts beside it and never downloads a release. The deploy
# runs it straight after copying src/ here and runs more of these scripts
# after it, so a release copied over them would replace what is being deployed.
# Installing the latest release is update-self.ps1's job, each night.

$TaskName = "Update-Gaming-PC"
$DxlTaskName = "Start-DXL"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$ScriptPath = Join-Path $ScriptDir "update-self.ps1"
$DxlStartScriptPath = Join-Path $ScriptDir "start-dxl.ps1"

# Load shared modules
. (Join-Path $ScriptDir "logging.ps1")

# Check if running as administrator, elevate if not
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Log "Elevating to administrator..."
    $scriptFullPath = $MyInvocation.MyCommand.Definition
    Start-Process pwsh.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$scriptFullPath`""
    exit 0
}

# The first midnight more than 6 hours after the registration, because the deploy
# runs these scripts for a while after it registers the task, and the self-update
# would replace them. Never a midnight that has passed: Windows can count that
# start as missed, and StartWhenAvailable then runs it minutes later.
function Get-FirstSelfUpdateStart([datetime]$RegisteredAt) {
    return $RegisteredAt.AddHours(6).Date.AddDays(1)
}

# Remove existing task if it exists
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
    Write-Log "Removing existing task '$TaskName'..."
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

# Create the action - run pwsh with the script, working directory set to script location
$Action = New-ScheduledTaskAction `
    -Execute "pwsh.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptPath`"" `
    -WorkingDirectory $ScriptDir

# Create the trigger - daily at midnight, wake to run
$FirstStart = Get-FirstSelfUpdateStart (Get-Date)
$Trigger = New-ScheduledTaskTrigger -Daily -At $FirstStart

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

# Register the scheduled task
$Task = New-ScheduledTask -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal

Register-ScheduledTask -TaskName $TaskName -InputObject $Task | Out-Null

# Verify the task was created
$createdTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($createdTask) {
    Write-Log "Successfully created scheduled task '$TaskName'"
    Write-Log "  Schedule: Daily at midnight, first on $($FirstStart.ToString('yyyy-MM-dd'))"
    Write-Log "  Wake to run: Enabled"
    Write-Log "  Script: $ScriptPath"
    Write-Log "  Working Directory: $ScriptDir"
}
else {
    Write-Log "Failed to create scheduled task"
    exit 1
}

# Remove existing DXL task if it exists
$existingDxlTask = Get-ScheduledTask -TaskName $DxlTaskName -ErrorAction SilentlyContinue
if ($existingDxlTask) {
    Write-Log "Removing existing task '$DxlTaskName'..."
    Unregister-ScheduledTask -TaskName $DxlTaskName -Confirm:$false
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
    -WorkingDirectory $ScriptDir

$DxlTrigger = New-ScheduledTaskTrigger -AtLogOn -User $InteractiveUser

$DxlSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

$DxlPrincipal = New-ScheduledTaskPrincipal `
    -UserId $InteractiveUser `
    -LogonType Interactive `
    -RunLevel Limited

$DxlTask = New-ScheduledTask -Action $DxlAction -Trigger $DxlTrigger -Settings $DxlSettings -Principal $DxlPrincipal

Register-ScheduledTask -TaskName $DxlTaskName -InputObject $DxlTask | Out-Null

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
