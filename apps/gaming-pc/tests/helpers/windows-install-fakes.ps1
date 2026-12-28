# Runs src/deploy-update.ps1 or the script of the nightly task whole, off Windows, for tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -Releases <folder> -Tasks <file> [-Tools <folder>]
#
# It stands in for what those scripts need and only Windows, NVIDIA or GitHub has: the administrator check, Task
# Scheduler, an RTX 5080 whose driver is the latest one, and the latest releases of this repository and of DXL.
# The update lock is the real one. Functions shadow the real cmdlets, so on Windows too nothing here registers a
# task, elevates or installs a driver.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    # Holds update-gaming-pc.zip, the only release of this repository, and DXL-v1.1-win64.zip.
    [Parameter(Mandatory = $true)][string]$Releases,
    # The tasks Task Scheduler holds, by name, as JSON.
    [Parameter(Mandatory = $true)][string]$Tasks,
    # Passed to the script. Without it the script works in its own folder, as the nightly self-update does.
    [string]$Tools,
    # The one change that fails, counted from 1.
    [int]$FailAt = 0
)

class FakeIdentity { static [FakeIdentity] GetCurrent() { return [FakeIdentity]::new() } }
class FakePrincipal {
    FakePrincipal([FakeIdentity]$Identity) { }
    [bool] IsInRole([object]$Role) { return $true }
}
class FakeEnvironment {
    static [object] $OSVersion = [pscustomobject]@{ Version = [version]'10.0.26100.0' }
    static [bool] $Is64BitOperatingSystem = $true
}
# A type accelerator wins over the .NET type of the same name.
$accelerators = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')
$accelerators::Add('Security.Principal.WindowsIdentity', [FakeIdentity])
$accelerators::Add('Security.Principal.WindowsPrincipal', [FakePrincipal])
$accelerators::Add('Environment', [FakeEnvironment])

function Start-Process { throw "Unexpected Start-Process: $args" }
function Start-BitsTransfer { throw "Unexpected Start-BitsTransfer: $args" }

$global:ProgressPreference = 'SilentlyContinue'
# dxl.ps1 downloads to it.
$env:TEMP = Split-Path -Parent $Tasks

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable

# Each change to a file or a task, and the start of the driver update, is one numbered change. One that is made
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
    Write-Host "change $($global:FakeChanges): $What"
    if (-not (Test-FakeLockHeld)) { Write-Host "without the lock: $What" }
    if ($global:FakeChanges -eq $global:FakeFailAt) { throw "$What failed on purpose." }
}
# With the real cmdlet's own parameters, because Expand-Archive of some PowerShell versions passes -Confirm:$false,
# which $args does not pass on.
foreach ($name in 'Copy-Item', 'Move-Item', 'Remove-Item', 'New-Item') {
    $real = [Management.Automation.CommandMetadata]::new((Get-Command "Microsoft.PowerShell.Management\$name"))
    $what = if ($name -eq 'Remove-Item') { '"Remove-Item $(Split-Path -Leaf @($Path + $LiteralPath)[0])"' } else { "'$name'" }
    Set-Item "function:global:$name" @"
$([Management.Automation.ProxyCommand]::GetCmdletBindingAttribute($real)) param($([Management.Automation.ProxyCommand]::GetParamBlock($real)))
Step-FakeChange $what
Microsoft.PowerShell.Management\$name @PSBoundParameters
"@
}
function Add-Content {
    param($Path, $Value, [switch]$WhatIf)
    if ($Value -match 'Starting NVIDIA driver update') { Step-FakeChange $Matches[0] }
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
# Prints the file that the real one would run in the session of the signed-in user, as it is at that moment.
function Start-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    $file = [regex]::Match($global:FakeTasks[$TaskName].Action.Argument, '-File "([^"]+)"').Groups[1].Value
    Write-Host "$TaskName starts $((Get-FileHash -LiteralPath $file).Hash)"
}

# Every 5 seconds of a wait pass in 5 milliseconds, so a wait of 30 minutes ends in a few seconds.
function Start-Sleep { param($Seconds) Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds $Seconds }

function Get-CimInstance {
    [CmdletBinding()] param($ClassName)
    switch ($ClassName) {
        'Win32_VideoController' { [pscustomobject]@{ Name = 'NVIDIA GeForce RTX 5080' } }
        'Win32_PnPSignedDriver' { [pscustomobject]@{ DeviceClass = 'DISPLAY'; Manufacturer = 'NVIDIA'; DriverVersion = '32.0.16.2147' } }
        default { throw "Unexpected Get-CimInstance: $ClassName" }
    }
}
function Invoke-RestMethod {
    param($Uri, $Headers, $Method)
    switch -Wildcard ($Uri) {
        'https://api.github.com/repos/andrew-codes/home-ops/releases?*' {
            return [pscustomobject]@{
                tag_name = 'update-gaming-pc-20261223-175501-775064d'
                html_url = 'https://example.invalid/release'
                assets   = @([pscustomobject]@{ name = 'update-gaming-pc.zip'; browser_download_url = 'https://example.invalid/update-gaming-pc.zip' })
            }
        }
        'https://api.github.com/repos/LCPD15/DXL/releases/latest' {
            return [pscustomobject]@{
                tag_name = 'v1.1'
                assets   = @('DXL-v1.1-source.zip', 'DXL-v1.1-win64.zip' | ForEach-Object { [pscustomobject]@{ name = $_; browser_download_url = "https://example.invalid/$_" } })
            }
        }
        'https://gfwsl.geforce.com/*&downloadID=288950' {
            return [pscustomobject]@{ IDS = @([pscustomobject]@{ downloadInfo = [pscustomobject]@{ DownloadURL = 'https://us.download.nvidia.com/Windows/621.47/621.47-desktop-win10-win11-64bit-international-dch-whql.exe' } }) }
        }
    }
    throw "Unexpected request: $Uri"
}
function Invoke-WebRequest {
    param($Uri, $OutFile, $Headers, [switch]$UseBasicParsing)
    switch -Wildcard ($Uri) {
        'https://example.invalid/*.zip' { return Microsoft.PowerShell.Management\Copy-Item -LiteralPath (Join-Path $Releases (Split-Path -Leaf $Uri)) -Destination $OutFile }
        'https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3' {
            return '<LookupValueSearch><LookupValues><LookupValue ParentID="131"><Name>NVIDIA GeForce RTX 5080</Name><Value>1065</Value></LookupValue></LookupValues></LookupValueSearch>'
        }
        'https://www.nvidia.com/Download/processDriver.aspx?psid=131&pfid=1065&*' { return [pscustomobject]@{ Content = 'https://www.nvidia.com/en-us/drivers/details/288950/' } }
    }
    throw "Unexpected download: $Uri"
}

$global:LASTEXITCODE = 0
if ($Tools) { & $Script -Tools $Tools } else { & $Script }
exit $LASTEXITCODE
