# Runs src/switch-scripts.ps1, src/install.ps1 or src/update-self.ps1 whole, off Windows, for
# tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -ReleaseZip <zip> -Tasks <file> [-Tools <folder>] [-Now <time>]
#
# It stands in for what those scripts need and only Windows or GitHub has: the administrator check, Task
# Scheduler, the process list and the releases of this repository, where -ReleaseZip is the only one.
# Functions shadow the real cmdlets, so on Windows too nothing here registers a task or elevates.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    [Parameter(Mandatory = $true)][string]$ReleaseZip,
    # The tasks Task Scheduler holds, by name, as JSON. Without the file, both tasks of an earlier deploy are there.
    [Parameter(Mandatory = $true)][string]$Tasks,
    # Passed to the script, for switch-scripts.ps1.
    [string]$Tools,
    [double]$WaitMinutes = 30,
    # The clock the script reads.
    [datetime]$Now = [datetime]::Now,
    # A nightly self-update that runs meanwhile: from the start and ends at the third look, or never ends, or
    # starts just before its task is removed. It copies the release over -Tools as it ends.
    [ValidateSet('none', 'ends', 'never ends', 'starts late')][string]$SelfUpdate = 'none',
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

$global:ProgressPreference = 'SilentlyContinue'

$global:FakeNow = $Now
function Get-Date { param([string]$Format) if ($Format) { $global:FakeNow.ToString($Format) } else { $global:FakeNow } }

# Global, because $script: in a function the script under test calls is that script's own scope.
$global:FakeTasksFile = $Tasks
if (-not (Test-Path -LiteralPath $Tasks)) { '{ "Update-Gaming-PC": "an earlier deploy", "Start-DXL": "an earlier deploy" }' | Set-Content -LiteralPath $Tasks }
$global:FakeTasks = Get-Content -LiteralPath $Tasks -Raw | ConvertFrom-Json -AsHashtable
function Save-FakeTask { $global:FakeTasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $global:FakeTasksFile }

$global:FakeChanges = 0
$global:FakeFailAt = $FailAt
function Step-FakeChange([string]$What) { if (++$global:FakeChanges -eq $global:FakeFailAt) { throw "$What failed on purpose." } }
function Copy-Item { Step-FakeChange 'Copy-Item'; Microsoft.PowerShell.Management\Copy-Item @args }
function Remove-Item { Step-FakeChange 'Remove-Item'; Microsoft.PowerShell.Management\Remove-Item @args }
function New-Item { Step-FakeChange 'New-Item'; Microsoft.PowerShell.Management\New-Item @args }

function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) $PSBoundParameters }
function New-ScheduledTaskTrigger { param([switch]$Daily, $At, [switch]$AtLogOn, $User) $PSBoundParameters }
function New-ScheduledTaskSettingsSet {
    param([switch]$WakeToRun, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, [switch]$RunOnlyIfNetworkAvailable)
    $PSBoundParameters
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) $PSBoundParameters }
function New-ScheduledTask { param($Action, $Trigger, $Settings, $Principal) $PSBoundParameters }
function Get-ScheduledTask { [CmdletBinding()] param($TaskName) if ($global:FakeTasks.ContainsKey($TaskName)) { [pscustomobject]@{ TaskName = $TaskName; State = 'Ready' } } }
function Export-ScheduledTask { param($TaskName) Step-FakeChange 'Export-ScheduledTask'; ConvertTo-Json $global:FakeTasks[$TaskName] -Depth 6 }
function Unregister-ScheduledTask {
    [CmdletBinding()] param($TaskName, $Confirm)
    Step-FakeChange 'Unregister-ScheduledTask'
    $global:FakeTasks.Remove($TaskName)
    Save-FakeTask
    if ($global:FakeSelfUpdate -eq 'starts late' -and $TaskName -eq 'Update-Gaming-PC') { $global:FakeSelfUpdate = 'ends' }
}
function Register-ScheduledTask {
    param($TaskName, $InputObject, $Xml)
    Step-FakeChange 'Register-ScheduledTask'
    if ($global:FakeTasks.ContainsKey($TaskName)) { throw "Register-ScheduledTask: $TaskName already exists." }
    $global:FakeTasks[$TaskName] = if ($Xml) { $Xml | ConvertFrom-Json } else { $InputObject }
    Save-FakeTask
}

$global:FakeSelfUpdate = $SelfUpdate
$global:FakeLooks = 0
function Complete-FakeSelfUpdate {
    if ($global:FakeSelfUpdate -eq 'none') { return }
    [IO.Compression.ZipFile]::ExtractToDirectory($ReleaseZip, $Tools, $true)
    $global:FakeSelfUpdate = 'none'
}
function Get-CimInstance {
    param($ClassName, $Filter)
    if ($ClassName -ne 'Win32_Process') { throw "Unexpected Get-CimInstance: $ClassName" }
    if ($global:FakeSelfUpdate -eq 'ends' -and ++$global:FakeLooks -ge 3) { Complete-FakeSelfUpdate }
    if ($global:FakeSelfUpdate -in 'ends', 'never ends') { [pscustomobject]@{ CommandLine = 'pwsh.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Users\someone\developer\tools\update-self.ps1"' } }
}
function Start-Sleep { }

$global:FakeDownload = 'https://example.invalid/update-gaming-pc.zip'
function Invoke-RestMethod {
    param($Uri, $Headers)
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
if ($Tools -and (Split-Path -Leaf $Script) -eq 'switch-scripts.ps1') { & $Script -Tools $Tools -WaitMinutes $WaitMinutes } else { & $Script }
$exitCode = $LASTEXITCODE
# A self-update nobody waited for still ends, after the script.
if ($Tools) { Complete-FakeSelfUpdate }
Write-Host "fake changes: $global:FakeChanges"
exit $exitCode
