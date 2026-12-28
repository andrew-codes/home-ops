# Runs src/deploy-update.ps1 or the script of the nightly task whole, off Windows, for tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -Releases <folder> -Tasks <file> [-Tools <folder>]
#
# It stands in for what those scripts need and only Windows, NVIDIA or GitHub has: the administrator check, Task
# Scheduler, the running processes, an RTX 5080 whose driver is the latest one, and the latest releases of this
# repository and of DXL. The update lock is the real one. Functions shadow the real cmdlets, so on Windows too
# nothing here registers a task, elevates, installs a driver or stops the DXL that runs there.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    # Holds update-gaming-pc.zip, the only release of this repository, and DXL-v1.1-win64.zip.
    [Parameter(Mandatory = $true)][string]$Releases,
    # The tasks Task Scheduler holds, by name, as JSON.
    [Parameter(Mandatory = $true)][string]$Tasks,
    # Passed to the script. Without it the script works in its own folder, as the nightly self-update does.
    [string]$Tools,
    # The one change that fails, counted from 1.
    [int]$FailAt = 0,
    # What else is so on the PC. The nightly update of the version before the lock runs: as its task, as the driver
    # setup it started, or from the deploy's first change on. Or an earlier update's start of DXL is still
    # pending. Or nobody is signed in. Or the power fails at -FailAt, which leaves the file that is written there empty.
    [ValidateSet('', 'earlier task', 'earlier setup', 'earlier task starts late', 'DXL start pending', 'nobody signed in', 'power cut')][string]$Also = ''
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
class FakeFile {
    static [void] Move([string]$From, [string]$To, [bool]$Overwrite) { Step-FakeChange "Move $(Split-Path -Leaf $To)"; [System.IO.File]::Move($From, $To, $Overwrite) }
    static [System.IO.FileStream] Open([string]$Path, [System.IO.FileMode]$Mode, [System.IO.FileAccess]$Access, [System.IO.FileShare]$Share) { return [System.IO.File]::Open($Path, $Mode, $Access, $Share) }
}
# A type accelerator wins over the .NET type of the same name.
$accelerators = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')
$accelerators::Add('Security.Principal.WindowsIdentity', [FakeIdentity])
$accelerators::Add('Security.Principal.WindowsPrincipal', [FakePrincipal])
$accelerators::Add('Environment', [FakeEnvironment])
$accelerators::Add('IO.File', [FakeFile])

function Start-Process { throw "Unexpected Start-Process: $args" }
function Start-BitsTransfer { throw "Unexpected Start-BitsTransfer: $args" }

$global:ProgressPreference = 'SilentlyContinue'
# dxl.ps1 downloads to it.
$env:TEMP = Split-Path -Parent $Tasks
# run.ps1 runs the nvidia-smi.exe it finds in here.
$env:SystemRoot = Join-Path $env:TEMP 'no-windows'

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable

# Each change to a file or a task, and the start of the driver update, is one numbered change. One that is made
# while another process could take the update lock too is reported. The probe opens the file shared, because a lock
# that is shared by mistake would still refuse an exclusive probe.
$global:FakeFolder = if ($Tools) { $Tools } else { Split-Path -Parent $Script }
$global:FakeLockFile = Join-Path $global:FakeFolder 'update.lock'
function Test-FakeLockHeld {
    try { [System.IO.File]::Open($global:FakeLockFile, 'Open', 'Read', 'ReadWrite').Dispose(); return $false }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.IOException] { return $true }
}
$global:FakeAlso = $Also
$global:FakeChanges = 0
$global:FakeFailAt = $FailAt
function Step-FakeChange([string]$What, [string]$Writes) {
    $global:FakeChanges++
    Write-Host "change $($global:FakeChanges): $What"
    if (-not (Test-FakeLockHeld)) { Write-Host "without the lock: $What" }
    if ($global:FakeAlso -eq 'earlier task starts late') { $global:FakeAlso = 'earlier task started' }
    if ($global:FakeChanges -ne $global:FakeFailAt) { return }
    if ($global:FakeAlso -eq 'power cut') { Set-Content -LiteralPath $Writes -Value $null; [System.Environment]::Exit(9) }
    throw "$What failed on purpose."
}
# With the real cmdlet's own parameters, because Expand-Archive of some PowerShell versions passes -Confirm:$false,
# which $args does not pass on.
foreach ($name in 'Copy-Item', 'Move-Item', 'Remove-Item', 'New-Item') {
    $real = [Management.Automation.CommandMetadata]::new((Get-Command "Microsoft.PowerShell.Management\$name"))
    $what = switch ($name) {
        'Remove-Item' { '"Remove-Item $(Split-Path -Leaf @($Path + $LiteralPath)[0])"' }
        'Copy-Item' { '"Copy-Item $(Split-Path -Leaf @($Path + $LiteralPath)[0])" $(if (Test-Path $Destination -PathType Container) { Join-Path $Destination (Split-Path -Leaf @($Path + $LiteralPath)[0]) } else { $Destination })' }
        default { "'$name'" }
    }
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
$global:FakeDxl = @{ Asked = [int]($Also -eq 'DXL start pending'); Polls = 0; Started = $null; State = 'Ready' }
function Get-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    if (-not $global:FakeTasks.ContainsKey($TaskName)) { return }
    $arguments = $global:FakeTasks[$TaskName].Action.Argument
    # A nightly task of this version that runs too waits for the lock.
    $state = if ($TaskName -eq 'Start-DXL') { $global:FakeDxl.State } elseif ($global:FakeAlso -eq 'earlier task' -or $arguments -match 'nightly-update') { 'Running' } else { 'Ready' }
    [pscustomobject]@{ TaskName = $TaskName; State = $state; Actions = [pscustomobject]@{ Arguments = $arguments } }
    if ($TaskName -eq 'Start-DXL' -and $state -eq 'Running') { Start-FakeDxl }
}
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
function Export-ScheduledTask { [CmdletBinding()] param($TaskName) if ($global:FakeTasks.ContainsKey($TaskName)) { "<Date>$(Get-Date -Format o)</Date>$($global:FakeTasks[$TaskName] | ConvertTo-Json -Depth 6 -Compress)" } }
# Only asks, as the real one does. The task starts at the third look at it, in the session of the signed-in user,
# and reads its script a moment later. When nobody looks, that is after the script under test has ended.
function Start-ScheduledTask { [CmdletBinding()] param($TaskName) $global:FakeDxl.Asked++ }
function Get-ScheduledTaskInfo {
    [CmdletBinding()] param($TaskName)
    # Another start of it has only just ended.
    if (-not $global:FakeDxl.Asked) { $global:FakeDxl.Started = Get-Date }
    if ($global:FakeDxl.Asked -and $global:FakeAlso -ne 'nobody signed in' -and ++$global:FakeDxl.Polls -eq 3) { $global:FakeDxl.State = 'Running'; $global:FakeDxl.Started = Get-Date }
    [pscustomobject]@{ LastRunTime = $global:FakeDxl.Started }
}
function Stop-ScheduledTask { [CmdletBinding()] param($TaskName) $global:FakeDxl.Asked = 0 }
function Start-FakeDxl {
    if (-not $global:FakeDxl.Asked) { return }
    $file = [regex]::Match($global:FakeTasks['Start-DXL'].Action.Argument, '-File "([^"]+)"').Groups[1].Value
    Write-Host "Start-DXL runs $((Get-FileHash -LiteralPath $file).Hash)"
    if (-not (Test-FakeLockHeld)) { Write-Host 'without the lock: Start-DXL' }
    $global:FakeDxl.Asked--
    $global:FakeDxl.State = 'Ready'
}

# The DXL of the PC under test, and never one that runs where the test runs.
function Get-Process { [CmdletBinding()] param($Name) if ($Name -ne 'DXL') { throw "Unexpected Get-Process: $Name" } [pscustomobject]@{ Path = Join-Path $global:FakeFolder 'dxl' 'DXL.exe' } }
function Stop-Process { param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force) process { Write-Host "stops $($InputObject.Path)" } }

# Every 5 seconds of a wait pass in 5 milliseconds, so a wait of 30 minutes ends in a few seconds.
$global:FakeSlept = 0
function Start-Sleep {
    param($Seconds)
    $global:FakeSlept += $Seconds
    if ($global:FakeSlept -eq 35 * 60) { Write-Host 'has waited for 35 minutes' }
    Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds $Seconds
}

function Get-CimInstance {
    [CmdletBinding()] param($ClassName)
    switch ($ClassName) {
        'Win32_VideoController' { [pscustomobject]@{ Name = 'NVIDIA GeForce RTX 5080' } }
        'Win32_PnPSignedDriver' { [pscustomobject]@{ DeviceClass = 'DISPLAY'; Manufacturer = 'NVIDIA'; DriverVersion = '32.0.16.2147' } }
        'Win32_Process' {
            [pscustomobject]@{ CommandLine = 'C:\WINDOWS\Explorer.EXE'; ExecutablePath = 'C:\WINDOWS\Explorer.EXE' }
            # Without rights to it, Windows gives no command line.
            [pscustomobject]@{ CommandLine = $null; ExecutablePath = $null }
            [pscustomobject]@{ CommandLine = "pwsh.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $global:FakeFolder 'nightly-update.ps1')`""; ExecutablePath = 'C:\Program Files\PowerShell\7\pwsh.exe' }
            if ($global:FakeAlso -eq 'earlier task started') { [pscustomobject]@{ CommandLine = "pwsh.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $global:FakeFolder 'update-self.ps1')`""; ExecutablePath = 'C:\Program Files\PowerShell\7\pwsh.exe' } }
            if ($global:FakeAlso -eq 'earlier setup') { [pscustomobject]@{ CommandLine = 'setup.exe -passive -clean -noeula -nofinish'; ExecutablePath = Join-Path $global:FakeFolder 'Temp' 'NVIDIA-Driver-Extracted' 'setup.exe' } }
        }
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
Start-FakeDxl
exit $LASTEXITCODE
