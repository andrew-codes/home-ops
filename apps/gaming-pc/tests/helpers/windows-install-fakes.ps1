# Runs src/switch-scripts.ps1, src/update-self.ps1 or src/run.ps1 whole, off Windows, for tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -ReleaseZip <zip> -Tasks <file> [-Tools <folder>]
#
# It stands in for what those scripts need and only Windows or GitHub has: the administrator check, Task
# Scheduler, the releases of this repository, where -ReleaseZip is the only one, and the latest DXL release,
# v0.7. The update lock is the real one. Functions shadow the real cmdlets, so on Windows too nothing here registers a task, elevates or installs
# a driver.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    [Parameter(Mandatory = $true)][string]$ReleaseZip,
    # The tasks Task Scheduler holds, by name, as JSON. Without the file, both tasks of an earlier deploy are there.
    [Parameter(Mandatory = $true)][string]$Tasks,
    # Passed to the script. Without it the script works in its own folder, as the nightly self-update does.
    [string]$Tools,
    # The one change to a file or a task that fails, counted from 1.
    [int]$FailAt = 0
)

class FakeIdentity { static [FakeIdentity] GetCurrent() { return [FakeIdentity]::new() } }
class FakePrincipal {
    FakePrincipal([FakeIdentity]$Identity) { }
    [bool] IsInRole([object]$Role) { return $true }
}
# A type accelerator wins over the .NET type of the same name, which throws off Windows.
$accelerators = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')
$accelerators::Add('Security.Principal.WindowsIdentity', [FakeIdentity])
$accelerators::Add('Security.Principal.WindowsPrincipal', [FakePrincipal])

function Start-Process { throw "Unexpected Start-Process: $args" }
function Start-BitsTransfer { throw "Unexpected Start-BitsTransfer: $args" }

$global:ProgressPreference = 'SilentlyContinue'

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
if (-not (Test-Path -LiteralPath $Tasks)) { '{ "Update-Gaming-PC": "an earlier deploy", "Start-DXL": "an earlier deploy" }' | Set-Content -LiteralPath $Tasks }
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable

# Each change to a file or a task, and each line run.ps1 starts an update with, is one step. A step that is taken
# while another process could take the update lock too is reported. The probe opens the file shared, because a lock
# that is shared by mistake would still refuse an exclusive probe.
$global:FakeLockFile = Join-Path $(if ($Tools) { $Tools } else { Split-Path -Parent $Script }) 'update.lock'
function Test-FakeLockHeld {
    try { [IO.File]::Open($global:FakeLockFile, 'Open', 'Read', 'ReadWrite').Dispose(); return $false }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.IOException] { return $true }
}
$global:FakeChanges = 0
$global:FakeFailAt = $FailAt
function Step-FakeChange([string]$What) {
    $global:FakeChanges++
    if (-not (Test-FakeLockHeld)) { Write-Host "without the lock: $What" }
    if ($global:FakeChanges -eq $global:FakeFailAt) { throw "$What failed on purpose." }
}
function Copy-Item { Step-FakeChange 'Copy-Item'; Microsoft.PowerShell.Management\Copy-Item @args }
function Remove-Item { Step-FakeChange "Remove-Item $(Split-Path -Leaf "$($args[1])")"; Microsoft.PowerShell.Management\Remove-Item @args }
function New-Item { Step-FakeChange 'New-Item'; Microsoft.PowerShell.Management\New-Item @args }
function Add-Content {
    param($Path, $Value, [switch]$WhatIf)
    if ($Value -match 'Starting NVIDIA driver update|Checking for DXL updates') { Step-FakeChange $Matches[0] }
    Microsoft.PowerShell.Management\Add-Content -Path $Path -Value $Value
}

function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) $PSBoundParameters }
function New-ScheduledTaskTrigger { param([switch]$Daily, $At, [switch]$AtLogOn, $User) $PSBoundParameters }
function New-ScheduledTaskSettingsSet {
    param([switch]$WakeToRun, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, [switch]$RunOnlyIfNetworkAvailable)
    $PSBoundParameters
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) $PSBoundParameters }
function New-ScheduledTask { param($Action, $Trigger, $Settings, $Principal) $PSBoundParameters }
function Get-ScheduledTask { [CmdletBinding()] param($TaskName) if ($global:FakeTasks.ContainsKey($TaskName)) { [pscustomobject]@{ TaskName = $TaskName } } }
function Register-ScheduledTask {
    [CmdletBinding()] param($TaskName, $InputObject, [switch]$Force)
    # The real one is in a module, which does not see the caller's $ErrorActionPreference: a failure ends the
    # caller only when the call says -ErrorAction Stop.
    if (-not $PSBoundParameters.ContainsKey('ErrorAction')) { $ErrorActionPreference = 'Continue' }
    try {
        Step-FakeChange 'Register-ScheduledTask'
        if ($global:FakeTasks.ContainsKey($TaskName) -and -not $Force) { throw "Register-ScheduledTask: $TaskName already exists." }
    }
    catch { Write-Error $_; return }
    $global:FakeTasks[$TaskName] = $InputObject
    $global:FakeTasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $global:FakeTasksFile
}

# Every 5 seconds of a wait pass in 5 milliseconds, so a wait of 30 minutes ends in a few seconds.
function Start-Sleep { param($Seconds) Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds $Seconds }

$global:FakeDownload = 'https://example.invalid/update-gaming-pc.zip'
function Invoke-RestMethod {
    param($Uri, $Headers)
    if ($Uri -eq 'https://api.github.com/repos/LCPD15/DXL/releases/latest') {
        return [pscustomobject]@{
            tag_name = 'v0.7'
            assets   = @([pscustomobject]@{ name = 'DXL-v0.7-win64.zip'; browser_download_url = 'https://example.invalid/DXL-v0.7-win64.zip' })
        }
    }
    if ($Uri -notlike 'https://api.github.com/repos/andrew-codes/home-ops/releases?*') { throw "Unexpected request: $Uri" }
    [pscustomobject]@{
        tag_name = 'update-gaming-pc-20261223-175501-775064d'
        html_url = 'https://example.invalid/release'
        assets   = @([pscustomobject]@{ name = 'update-gaming-pc.zip'; browser_download_url = $global:FakeDownload })
    }
}
function Invoke-WebRequest {
    param($Uri, $OutFile, $Headers)
    if ($Uri -ne $global:FakeDownload) { throw "Unexpected download: $Uri" }
    Microsoft.PowerShell.Management\Copy-Item -LiteralPath $ReleaseZip -Destination $OutFile
}

$global:LASTEXITCODE = 0
if ($Tools) { & $Script -Tools $Tools } else { & $Script }
$exitCode = $LASTEXITCODE
Write-Host "changes: $global:FakeChanges"
exit $exitCode
