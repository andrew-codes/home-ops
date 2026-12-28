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
    # The change that fails, by its number, counted from 1, or by its name.
    [string]$FailAt,
    # When Task Scheduler takes a start of the nightly task of the version before the lock, and when that start begins:
    # 0 before the script, 1 after its first look at the running processes, 2 after it registered the nightly task,
    # 3 after its second look, and -1 when it began before an earlier run of the script. Without them there is none.
    [int]$EarlierQueued = 9,
    [int]$EarlierBegins = 9,
    # What else is so on the PC: only the driver setup of such an earlier update still runs, a start of DXL that an
    # earlier update asked for still waits, or waits and cannot be stopped, or the power fails at -FailAt.
    [ValidateSet('', 'earlier setup', 'DXL start waits', 'DXL start is stuck', 'power cut')][string]$Also = ''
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
    static [void] Move([string]$From, [string]$To, [bool]$Overwrite) {
        try { Step-FakeChange "Move $(Split-Path -Leaf $To)" }
        # The real one fails with a .NET exception, after which a script that does not catch it goes on.
        catch { [System.IO.File]::Move("$To failed on purpose", $To) }
        # The latest release can have this script already, and the earlier update writes it in this moment.
        if ($global:FakeEarlier -eq 'begun' -and -not (Test-Path -LiteralPath $To)) {
            Write-Host "the earlier update writes $(Split-Path -Leaf $To)"
            Set-Content -LiteralPath $To -Value '# written by the earlier update', (Get-Content -LiteralPath $From -Raw)
        }
        [System.IO.File]::Move($From, $To, $Overwrite)
    }
    static [System.IO.FileStream] Open([string]$Path, [System.IO.FileMode]$Mode, [System.IO.FileAccess]$Access, [System.IO.FileShare]$Share) { return [System.IO.File]::Open($Path, $Mode, $Access, $Share) }
}
class FakeWindow { static [bool] ShowWindowAsync([IntPtr]$Window, [int]$Command) { return $true } }
# A type accelerator wins over the .NET type of the same name.
$accelerators = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')
$accelerators::Add('Security.Principal.WindowsIdentity', [FakeIdentity])
$accelerators::Add('Security.Principal.WindowsPrincipal', [FakePrincipal])
$accelerators::Add('Environment', [FakeEnvironment])
$accelerators::Add('IO.File', [FakeFile])
$accelerators::Add('DxlWindow', [FakeWindow])
# start-dxl.ps1 compiles DxlWindow.
function Add-Type { }

# The DXL of the PC under test, and never one that runs where the test runs.
$global:FakeDxlRuns = $true
function Get-Process {
    [CmdletBinding()] param($Name)
    if ($Name -ne 'DXL') { throw "Unexpected Get-Process: $Name" }
    if ($global:FakeDxlRuns) { [pscustomobject]@{ Id = 1; Path = Join-Path $global:FakeFolder 'dxl' 'DXL.exe' } }
}
function Stop-Process {
    param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force)
    process { Write-Host "stops $($InputObject.Path)"; $global:FakeDxlRuns = $false; if ($global:FakeStarts) { Write-Host 'a start of DXL still waits' } }
}
function Start-Process {
    param($FilePath, $WorkingDirectory, [switch]$PassThru)
    if ((Split-Path -Leaf $FilePath) -ne 'DXL.exe') { throw "Unexpected Start-Process: $FilePath" }
    Write-Host "starts $FilePath"
    [pscustomobject]@{ Id = 2; MainWindowHandle = [IntPtr]1 } | Add-Member -PassThru ScriptMethod Refresh { }
}
function Start-BitsTransfer { throw "Unexpected Start-BitsTransfer: $args" }

$global:ProgressPreference = 'SilentlyContinue'
# dxl.ps1 downloads to it.
$env:TEMP = Split-Path -Parent $Tasks
# run.ps1 runs the nvidia-smi.exe it finds in here.
$env:SystemRoot = Join-Path $env:TEMP 'no-windows'
$env:USERDOMAIN = 'GAMING-PC'
$env:USERNAME = 'player'

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable
# ConvertFrom-Json makes a date of this text.
foreach ($trigger in $global:FakeTasks.Values.Triggers) { if ($trigger.StartBoundary) { $trigger.StartBoundary = $trigger.StartBoundary.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") } }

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
    if ($global:FakeFailAt -notin "$($global:FakeChanges)", $What) { return }
    if ($Writes) { Set-Content -LiteralPath $Writes -Value $null }
    if ($global:FakeAlso -eq 'power cut') { [System.Environment]::Exit(9) }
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
try { Step-FakeChange $what } catch { Write-Error `$_; return }
Microsoft.PowerShell.Management\$name @PSBoundParameters
"@
}
function Add-Content {
    param($Path, $Value, [switch]$WhatIf)
    if ($Value -match '(?<=^[\d:]+: )Starting NVIDIA driver update') { Step-FakeChange $Matches[0] }
    Microsoft.PowerShell.Management\Add-Content -Path $Path -Value $Value
}

# In the shape Windows gives them.
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory } }
function New-ScheduledTaskTrigger {
    param([switch]$Daily, [datetime]$At, [switch]$AtLogOn, $User)
    if ($Daily) { [pscustomobject]@{ Enabled = $true; StartBoundary = $At.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'"); DaysInterval = 1 } }
    else { [pscustomobject]@{ Enabled = $true; UserId = $User } }
}
function New-ScheduledTaskSettingsSet {
    param([switch]$WakeToRun, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, [switch]$RunOnlyIfNetworkAvailable)
    [pscustomobject]@{
        Enabled = $true; WakeToRun = [bool]$WakeToRun; DisallowStartIfOnBatteries = -not $AllowStartIfOnBatteries; StopIfGoingOnBatteries = -not $DontStopIfGoingOnBatteries
        StartWhenAvailable = [bool]$StartWhenAvailable; RunOnlyIfNetworkAvailable = [bool]$RunOnlyIfNetworkAvailable
    }
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) [pscustomobject]@{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel } }
function New-ScheduledTask { param($Action, $Trigger, $Settings, $Principal) [pscustomobject]@{ Actions = @($Action); Triggers = @($Trigger | Where-Object { $_ }); Settings = $Settings; Principal = $Principal } }

# A start of the earlier nightly task: waits, then has begun, or found no script. Registering the task again keeps it,
# but from then on nothing that Task Scheduler says about the task tells of it.
$global:FakeEarlier = if ($EarlierBegins -lt 0) { 'begun' } else { '' }
$global:FakeEarlierScript = Join-Path $global:FakeFolder 'update-self.ps1'
function Step-FakeEarlier([int]$Moment) {
    if (-not $global:FakeEarlier -and $Moment -ge $EarlierQueued) { $global:FakeEarlier = 'waits' }
    if ($global:FakeEarlier -ne 'waits' -or $Moment -lt $EarlierBegins) { return }
    $global:FakeEarlier = if (Test-Path -LiteralPath $global:FakeEarlierScript) { 'begun' } else { 'found no script' }
    Write-Host "the earlier update: $($global:FakeEarlier)"
}
# The starts that were asked for, by task. One begins only after the script under test has ended, which is later than
# any moment at which the deploy still holds the lock.
$global:FakeStarts = @(if ($Also -like 'DXL start *') { 'Start-DXL' })
function Get-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    $task = $global:FakeTasks[$TaskName]
    if (-not $task) { return }
    $state = if ($TaskName -ne 'Update-Gaming-PC') { if ($TaskName -in $global:FakeStarts) { 'Queued' } else { 'Ready' } }
    # A nightly task of this version that runs too waits for the lock.
    elseif ("$($task.Actions.Arguments)" -notmatch 'update-self') { 'Running' }
    else { switch ($global:FakeEarlier) { 'waits' { 'Queued' } 'begun' { 'Running' } default { 'Ready' } } }
    [pscustomobject]@{ TaskName = $TaskName; State = $state; Actions = $task.Actions; Triggers = $task.Triggers; Settings = $task.Settings; Principal = $task.Principal }
}
function Register-ScheduledTask {
    [CmdletBinding()] param($TaskName, $InputObject, [switch]$Force)
    # The real one is in a module, which does not see the caller's $ErrorActionPreference: a failure ends the
    # caller only when the call says -ErrorAction Stop.
    if (-not $PSBoundParameters.ContainsKey('ErrorAction')) { $ErrorActionPreference = 'Continue' }
    try {
        Step-FakeChange "Register-ScheduledTask $TaskName"
        if ($global:FakeTasks.ContainsKey($TaskName) -and -not $Force) { throw "Register-ScheduledTask: $TaskName already exists." }
    }
    catch { Write-Error $_; return }
    # Windows keeps a local user without the computer's name.
    $InputObject.Principal.UserId = $InputObject.Principal.UserId -replace '^.*\\'
    $global:FakeTasks[$TaskName] = $InputObject
    $global:FakeTasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $global:FakeTasksFile
    if ($TaskName -eq 'Update-Gaming-PC') { Step-FakeEarlier 2 }
}
function Start-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    if ($global:FakeTasks.ContainsKey($TaskName)) { $global:FakeStarts += $TaskName } else { Write-Error "$TaskName was not found." }
}
function Stop-ScheduledTask { [CmdletBinding()] param($TaskName) if ($global:FakeAlso -ne 'DXL start is stuck') { $global:FakeStarts = @($global:FakeStarts | Where-Object { $_ -ne $TaskName }) } }
function Start-FakeTask([string]$TaskName) {
    $file, $folder = [regex]::Match($global:FakeTasks[$TaskName].Actions[0].Arguments, '-File "([^"]+)"(?: -Tools "([^"]+)")?$').Groups[1, 2].Value
    Write-Host "$TaskName runs $((Get-FileHash -LiteralPath $file).Hash)"
    if ($folder) { & $file -Tools $folder } else { & $file }
}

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
            $scripts = @('nightly-update.ps1'; if ($global:FakeEarlier -eq 'begun') { 'update-self.ps1' })
            $scripts | ForEach-Object { [pscustomobject]@{ CommandLine = "pwsh.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $global:FakeFolder $_)`""; ExecutablePath = 'C:\Program Files\PowerShell\7\pwsh.exe' } }
            if ($global:FakeAlso -eq 'earlier setup') { [pscustomobject]@{ CommandLine = 'setup.exe -passive -clean -noeula -nofinish'; ExecutablePath = Join-Path $global:FakeFolder 'Temp' 'NVIDIA-Driver-Extracted' 'setup.exe' } }
            $global:FakeLooks++
            Step-FakeEarlier (1, 3)[$global:FakeLooks -ge 2]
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
$global:FakeLooks = 0
Step-FakeEarlier 0
if ($Tools) { & $Script -Tools $Tools } else { & $Script }
$exitCode = $LASTEXITCODE
foreach ($task in $global:FakeStarts) { Start-FakeTask $task }
exit $exitCode
