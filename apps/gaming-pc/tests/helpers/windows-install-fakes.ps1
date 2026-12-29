# Runs src/deploy-update.ps1 or the script of a scheduled task whole, off Windows, for tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -Releases <folder> -Tasks <file> [-Tools <folder>]
#
# It stands in for what those scripts need and only Windows, NVIDIA or GitHub has: the administrator check, Task
# Scheduler, the running processes, an RTX 5080 whose driver is the latest one, and the latest releases of this
# repository and of DXL. The update lock is the real one, and each start of a DXL task is a process of its own that
# takes it. Functions shadow the real cmdlets, so on Windows too nothing here registers a task, elevates, installs a
# driver or stops the DXL that runs there.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    # Holds update-gaming-pc.zip, the only release of this repository, and the zip of DXL's latest release.
    [Parameter(Mandatory = $true)][string]$Releases,
    # The tasks Task Scheduler holds, by name, as JSON. Beside it is kept what else outlives a run: the starts that it
    # holds back, what each start said, and whether the DXL in developer/tools does not run.
    [Parameter(Mandatory = $true)][string]$Tasks,
    # Passed to the script. Without it the script works in its own folder, as the nightly self-update does.
    [string]$Tools,
    # The change that fails, by its number, counted from 1, or by its name.
    [string]$FailAt,
    # When Task Scheduler takes a start of a task of the version before the lock, which runs -EarlierScript, and when that
    # start begins: 0 before the script, 1 after its first look at the running processes, 2 after it changed that task,
    # 3 after its second look, 4 at the driver update, 5 when DXL has been stopped to be replaced, and -1 when it began
    # before an earlier run of the script. Without them there is none.
    [ValidateSet('update-self.ps1', 'start-dxl.ps1')][string]$EarlierScript = 'update-self.ps1',
    [int]$EarlierQueued = 9,
    [int]$EarlierBegins = 9,
    # What else is so on the PC: only the driver setup of such an earlier update still runs, or a start of DXL of that
    # version; the start of DXL that the script asks for comes at the driver update of the next run; Windows does not say
    # what runs, does not stop DXL, or registers no task and gives no error; or, at -FailAt, the script is ended or
    # the power fails.
    [ValidateSet('', 'earlier setup', 'earlier DXL start', 'DXL start just before its task was changed', 'DXL start is held back',
        'processes unreadable', 'tasks unreadable', 'DXL path unreadable', 'DXL cannot be stopped', 'tasks stay as they are', 'is ended', 'power cut')][string]$Also = ''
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
class FakeStream : System.IO.FileStream {
    FakeStream([string]$Path, [System.IO.FileMode]$Mode, [System.IO.FileAccess]$Access, [System.IO.FileShare]$Share) : base($Path, $Mode, $Access, $Share) { }
    [void] Flush([bool]$ToDisk) {
        ([System.IO.FileStream]$this).Flush($ToDisk)
        if ($ToDisk) { $global:FakeOnDisk += $this.Name }
    }
}
class FakeFile {
    static [void] Move([string]$From, [string]$To, [bool]$Overwrite) {
        try { Step-FakeChange "Move $(Split-Path -Leaf $To)" }
        # The real one fails with a .NET exception, after which a script that does not catch it goes on.
        catch { [System.IO.File]::Move("$To failed on purpose", $To) }
        # The latest release can have this script already, and the earlier update writes it in this moment.
        if ($global:FakeEarlier -eq 'begun' -and (Split-Path -Parent $To) -eq $global:FakeFolder -and -not (Test-Path -LiteralPath $To)) {
            Write-Host "the earlier update writes $(Split-Path -Leaf $To)"
            Set-Content -LiteralPath $To -Value '# written by the earlier update', (Get-Content -LiteralPath $From -Raw)
        }
        [System.IO.File]::Move($From, $To, $Overwrite)
        # The disk can have the new name before it has what was written to the file.
        if ($global:FakeAlso -eq 'power cut' -and $global:FakeFailAt -eq "Move $(Split-Path -Leaf $To)") {
            if ($From -notin $global:FakeOnDisk) { [System.IO.File]::WriteAllText($To, '') }
            [System.Environment]::Exit(9)
        }
    }
    static [System.IO.FileStream] Open([string]$Path, [System.IO.FileMode]$Mode, [System.IO.FileAccess]$Access, [System.IO.FileShare]$Share) { return [FakeStream]::new($Path, $Mode, $Access, $Share) }
}
class FakeWindow { static [bool] ShowWindowAsync([IntPtr]$Window, [int]$Command) { return $true } }
# A type accelerator wins over the .NET type of the same name.
$accelerators = [psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')
$accelerators::Add('Security.Principal.WindowsIdentity', [FakeIdentity])
$accelerators::Add('Security.Principal.WindowsPrincipal', [FakePrincipal])
$accelerators::Add('Environment', [FakeEnvironment])
$accelerators::Add('IO.File', [FakeFile])
$accelerators::Add('DxlWindow', [FakeWindow])
# launch-dxl.ps1 compiles DxlWindow.
function Add-Type { }

# The DXL of the PC under test and one of another folder, and never one that runs where the test runs.
function Get-Process {
    [CmdletBinding()] param($Name)
    if ($Name -ne 'DXL') { throw "Unexpected Get-Process: $Name" }
    @(if (-not (Test-Path -LiteralPath $global:FakeDxlStopped)) { $global:FakeDxl }) + 'D:\Trial\DXL\DXL.exe' |
        ForEach-Object { [pscustomobject]@{ Id = 1; Path = $(if ($global:FakeAlso -ne 'DXL path unreadable') { $_ }) } }
}
# As with the real one, a process can still run when this returns. A release from before the lock does not wait for that.
function Stop-Process {
    [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force, [switch]$PassThru)
    process { if ($global:FakeAlso -eq 'DXL cannot be stopped') { Write-Error 'Access is denied.' } elseif ($PassThru) { $InputObject } else { $InputObject | Wait-Process } }
}
function Wait-Process {
    [CmdletBinding()] param([Parameter(ValueFromPipeline = $true)]$InputObject, $Timeout)
    process { Write-Host "stops $($InputObject.Path)"; if ($InputObject.Path -eq $global:FakeDxl) { Set-Content -LiteralPath $global:FakeDxlStopped -Value $null; Step-FakeEarlier 5 } }
}
function Start-Process {
    param($FilePath, $WorkingDirectory, [switch]$PassThru)
    if ((Split-Path -Leaf $FilePath) -ne 'DXL.exe') { throw "Unexpected Start-Process: $FilePath" }
    Write-Host "starts $FilePath $(Get-Content -LiteralPath $FilePath)"
    if (-not (Test-FakeLockHeld)) { Write-Host 'without the lock: a start of DXL' }
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $global:FakeDxlStopped -ErrorAction Ignore
    [pscustomobject]@{ Id = 2; MainWindowHandle = [IntPtr]1 } | Add-Member -PassThru ScriptMethod Refresh { }
}
function Start-BitsTransfer { throw "Unexpected Start-BitsTransfer: $args" }

$global:ProgressPreference = 'SilentlyContinue'
# dxl.ps1 downloads to it.
$env:TEMP = Split-Path -Parent $Tasks
# run.ps1 runs the nvidia-smi.exe it finds in here.
$env:SystemRoot = Join-Path $env:TEMP 'no-windows'
$env:COMPUTERNAME = $env:USERDOMAIN = 'GAMING-PC'
$env:USERNAME = 'player'

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable

# Each change to a file or a task, and the start of the driver update, is one numbered change. One that is made
# while another process could take the update lock too is reported. The probe opens the file shared, because a lock
# that is shared by mistake would still refuse an exclusive probe.
$global:FakeFolder = if ($Tools) { $Tools } else { Split-Path -Parent $Script }
$global:FakeDxl = Join-Path $global:FakeFolder 'dxl' 'DXL.exe'
$global:FakeDxlStopped = "$Tasks.no-dxl-runs"
$global:FakeLockFile = Join-Path $global:FakeFolder 'update.lock'
function Test-FakeLockHeld {
    try { [System.IO.File]::Open($global:FakeLockFile, 'Open', 'Read', 'ReadWrite').Dispose(); return $false }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.IOException] { return $true }
}
$global:FakeAlso = $Also
$global:FakeChanges = 0
$global:FakeFailAt = $FailAt
$global:FakeOnDisk = @()
function Step-FakeChange([string]$What, [string]$Writes) {
    $global:FakeChanges++
    Write-Host "change $($global:FakeChanges): $What"
    if (-not (Test-FakeLockHeld)) { Write-Host "without the lock: $What" }
    if ($What -eq 'Starting NVIDIA driver update' -and (Test-Path -LiteralPath $global:FakeHeldStart)) { Start-FakeTask (Get-Content -LiteralPath $global:FakeHeldStart -TotalCount 1) }
    if ($global:FakeFailAt -notin "$($global:FakeChanges)", $What -or $global:FakeAlso -eq 'power cut') { return }
    if ($Writes) { Set-Content -LiteralPath $Writes -Value $null }
    if ($global:FakeAlso -eq 'is ended') { [System.Environment]::Exit(9) }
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
    if ($Value -match '(?<=^[\d:]+: )Starting NVIDIA driver update') { Step-FakeEarlier 4; Step-FakeChange $Matches[0] }
    Microsoft.PowerShell.Management\Add-Content -Path $Path -Value $Value
}

# In the shape Windows gives them.
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory } }
function New-ScheduledTaskTrigger {
    param([switch]$Daily, [datetime]$At, [switch]$AtLogOn, $User)
    if ($Daily) { [pscustomobject]@{ Enabled = $true; StartBoundary = $At.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'"); EndBoundary = $null; DaysInterval = 1 } }
    else { [pscustomobject]@{ Enabled = $true; UserId = $User } }
}
function New-ScheduledTaskSettingsSet {
    param([switch]$WakeToRun, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, [switch]$RunOnlyIfNetworkAvailable, $MultipleInstances = 'IgnoreNew')
    [pscustomobject]@{
        Enabled = $true; WakeToRun = [bool]$WakeToRun; DisallowStartIfOnBatteries = -not $AllowStartIfOnBatteries; StopIfGoingOnBatteries = -not $DontStopIfGoingOnBatteries
        StartWhenAvailable = [bool]$StartWhenAvailable; RunOnlyIfNetworkAvailable = [bool]$RunOnlyIfNetworkAvailable; MultipleInstances = $MultipleInstances
    }
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) [pscustomobject]@{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel } }
function New-ScheduledTask { param($Action, $Trigger, $Settings, $Principal) [pscustomobject]@{ Actions = @($Action); Triggers = @($Trigger | Where-Object { $_ }); Settings = $Settings; Principal = $Principal } }

# A start of the earlier task: waits, then has begun, or found no script. Changing the task keeps it, but from then on
# nothing that Task Scheduler says about the task tells of it. A sign-in after the change starts the new script.
$global:FakeEarlier = if ($EarlierBegins -lt 0) { 'begun' } else { '' }
$global:FakeEarlierTask = if ($EarlierScript -eq 'start-dxl.ps1') { 'Start-DXL' } else { 'Update-Gaming-PC' }
$global:FakeEarlierScript = Join-Path $global:FakeFolder $EarlierScript
function Step-FakeEarlier([int]$Moment) {
    if (-not $global:FakeEarlier -and $Moment -ge $EarlierQueued) {
        $global:FakeEarlier = 'waits'
        if ($global:FakeEarlierTask -eq 'Start-DXL' -and -not "$($global:FakeTasks['Start-DXL'].Actions.Arguments)".Contains($global:FakeEarlierScript)) {
            $global:FakeEarlier = 'is one of the new task'
            Start-FakeTask 'Start-DXL'
        }
    }
    if ($global:FakeEarlier -ne 'waits' -or $Moment -lt $EarlierBegins) { return }
    $global:FakeEarlier = if (Test-Path -LiteralPath $global:FakeEarlierScript) { 'begun' } else { 'found no script' }
    Write-Host "the earlier start: $($global:FakeEarlier)"
}
$global:FakeHeldStart = "$Tasks.held-start"
$global:FakeStarts = @()
function Get-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    if ($global:FakeAlso -eq 'tasks unreadable') { Write-Error 'Task Scheduler does not answer.'; return }
    $names = @($global:FakeTasks.Keys | Where-Object { $_.Split('\')[-1] -like $TaskName })
    # The real one reports a name that is not there, but not a pattern that fits none.
    if (-not $names -and -not [WildcardPattern]::ContainsWildcardCharacters($TaskName)) { Write-Error "No task '$TaskName' was found." }
    $names | ForEach-Object { Get-FakeTask $_ }
}
function Get-FakeTask([string]$TaskName) {
    $task = $global:FakeTasks[$TaskName]
    $state = if ($TaskName -ne 'Update-Gaming-PC') { 'Ready' }
    # A nightly task of this version that runs too waits for the lock.
    elseif ("$($task.Actions.Arguments)" -match 'nightly-update') { 'Running' }
    else { switch ($global:FakeEarlier) { 'waits' { 'Queued' } 'begun' { 'Running' } default { 'Ready' } } }
    # A task outside the root has its folder in the key. Like Windows, this gives a copy, so a change to an action is only
    # one to the task when the task is registered with it.
    $leaf = $TaskName.Split('\')[-1]
    # As read on Windows Server 2025, also of a task that was registered a moment ago: a trigger's start is in the PC's own
    # time, with the UTC offset of today and not the one of the start's own day.
    $triggers = @($task.Triggers | Where-Object { $_ } | ForEach-Object {
            $trigger = $_.PSObject.Copy()
            if ($trigger.StartBoundary) { $trigger.StartBoundary = ([datetimeoffset]$trigger.StartBoundary).ToOffset([datetimeoffset]::Now.Offset).ToString("yyyy-MM-dd'T'HH:mm:sszzz") }
            $trigger
        })
    [pscustomobject]@{ TaskName = $leaf; TaskPath = "\$($TaskName.Substring(0, $TaskName.Length - $leaf.Length))"; State = $state; Actions = @($task.Actions | ForEach-Object { $_.PSObject.Copy() }); Triggers = $triggers; Settings = $task.Settings; Principal = $task.Principal }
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
    if ($global:FakeAlso -eq 'tasks stay as they are') { return }
    # Windows keeps the user that a task runs as without the computer's name, and leaves the caller's object as it is.
    $principal = $InputObject.Principal.PSObject.Copy()
    $principal.UserId = $principal.UserId -replace '^GAMING-PC\\'
    $global:FakeTasks[$TaskName] = [pscustomobject]@{ Actions = $InputObject.Actions; Triggers = $InputObject.Triggers; Settings = $InputObject.Settings; Principal = $principal }
    $global:FakeTasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $global:FakeTasksFile
    if ($TaskName -eq $global:FakeEarlierTask) { Step-FakeEarlier 2 }
    # Windows does not say whether it keeps a start that it holds back when its task is registered again. This one does not.
    if ((Test-Path -LiteralPath $global:FakeHeldStart) -and (Get-Content -LiteralPath $global:FakeHeldStart -TotalCount 1) -eq $TaskName) { [System.IO.File]::Delete($global:FakeHeldStart) }
}
function Start-ScheduledTask {
    [CmdletBinding()] param($TaskName)
    if (-not $global:FakeTasks.ContainsKey($TaskName)) { Write-Error "$TaskName was not found."; return }
    # As Windows does, unless the task says that its runs go side by side.
    if ($global:FakeTasks[$TaskName].Settings.MultipleInstances -ne 'Parallel' -and ($global:FakeStarts | Where-Object { $_.Name -eq $TaskName -and -not $_.Process.HasExited })) { return }
    if ($global:FakeAlso -eq 'DXL start is held back') { Set-Content -LiteralPath $global:FakeHeldStart -Value $TaskName }
    else { Start-FakeTask $TaskName }
}
# Returns when the process it starts waits for the lock, so the script under test always goes on while that waits.
function Start-FakeTask([string]$Name) {
    $script, $folder = [regex]::Match("$($global:FakeTasks[$Name].Actions.Arguments)", '-File "([^"]+)"(?: -Tools "([^"]+)")?$').Groups[1, 2].Value
    Write-Host "$name runs $((Get-FileHash -LiteralPath $script).Hash)"
    $output = "$($global:FakeTasksFile).start-$($global:FakeStarts.Count)"
    # Start-Process joins these with spaces and quotes none of them.
    $arguments = '-NoProfile', '-File', "`"$PSCommandPath`"", '-Script', "`"$script`"", '-Releases', "`"$Releases`"", '-Tasks', "`"$global:FakeTasksFile`""
    if ($folder) { $arguments += '-Tools', "`"$folder`"" }
    $process = Microsoft.PowerShell.Management\Start-Process ([System.Environment]::ProcessPath) -PassThru -RedirectStandardOutput $output -ArgumentList $arguments
    $global:FakeStarts += [pscustomobject]@{ Name = $name; Process = $process; Output = $output }
    while (-not (Select-String -LiteralPath $output -SimpleMatch 'Waiting up to' -Quiet)) {
        if ($process.HasExited) { Write-Host "$name did not wait"; return }
        Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds 20
    }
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
            if ($global:FakeAlso -eq 'processes unreadable') { Write-Error 'WMI does not answer.'; return }
            [pscustomobject]@{ CommandLine = 'C:\WINDOWS\Explorer.EXE'; ExecutablePath = 'C:\WINDOWS\Explorer.EXE' }
            # Without rights to it, Windows gives no command line.
            [pscustomobject]@{ CommandLine = $null; ExecutablePath = $null }
            $scripts = @('nightly-update.ps1'; if ($global:FakeEarlier -eq 'begun') { Split-Path -Leaf $global:FakeEarlierScript }; if ($global:FakeAlso -eq 'earlier DXL start' -or ($global:FakeAlso -eq 'DXL start just before its task was changed' -and "$($global:FakeTasks['Start-DXL'].Actions.Arguments)".Contains('launch-dxl.ps1'))) { 'start-dxl.ps1' })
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
            $tag = [regex]::Match((Get-ChildItem -LiteralPath $Releases -Filter 'DXL-*').Name, 'v[\d.]+(?=-win64)').Value
            return [pscustomobject]@{
                tag_name = $tag
                assets   = @("DXL-$tag-source.zip", "DXL-$tag-win64.zip" | ForEach-Object { [pscustomobject]@{ name = $_; browser_download_url = "https://example.invalid/$_" } })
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
foreach ($start in $global:FakeStarts) { $start.Process.WaitForExit(); Get-Content -LiteralPath $start.Output }
exit $exitCode
