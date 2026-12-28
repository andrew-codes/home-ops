# Runs src/install.ps1 or src/update-self.ps1 whole, off Windows, for tests/install.test.ps1:
#   pwsh -NoProfile -File windows-install-fakes.ps1 -Script <script> -ReleaseZip <zip> -Calls <file> [-Now <time>]
#
# It stands in for what those scripts need and only Windows or GitHub has: the administrator check, Task
# Scheduler and the releases of this repository, where -ReleaseZip is the only one. Functions shadow the
# real cmdlets, so on Windows too nothing here registers a task or elevates. The Update-Gaming-PC task of an
# earlier deploy is already there. Each registered task goes to -Calls as one line of JSON. -Now is the
# clock the script reads.
param(
    [Parameter(Mandatory = $true)][string]$Script,
    [Parameter(Mandatory = $true)][string]$ReleaseZip,
    [Parameter(Mandatory = $true)][string]$Calls,
    [datetime]$Now = [datetime]::Now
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
$global:FakeTasks = @{ 'Update-Gaming-PC' = 'registered by an earlier deploy' }
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) $PSBoundParameters }
function New-ScheduledTaskTrigger { param([switch]$Daily, $At, [switch]$AtLogOn, $User) $PSBoundParameters }
function New-ScheduledTaskSettingsSet {
    param([switch]$WakeToRun, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable, [switch]$RunOnlyIfNetworkAvailable)
    $PSBoundParameters
}
function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel) $PSBoundParameters }
function New-ScheduledTask { param($Action, $Trigger, $Settings, $Principal) $PSBoundParameters }
function Get-ScheduledTask { [CmdletBinding()] param($TaskName) $global:FakeTasks[$TaskName] }
function Unregister-ScheduledTask { [CmdletBinding()] param($TaskName, $Confirm) $global:FakeTasks.Remove($TaskName) }
function Register-ScheduledTask {
    param($TaskName, $InputObject)
    if ($global:FakeTasks[$TaskName]) { throw "Register-ScheduledTask: $TaskName already exists." }
    $global:FakeTasks[$TaskName] = $InputObject
    @{ Name = $TaskName; Task = $InputObject } | ConvertTo-Json -Depth 5 -Compress | Add-Content -LiteralPath $Calls
}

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
    Copy-Item -LiteralPath $ReleaseZip -Destination $OutFile
}

& $Script
exit $LASTEXITCODE
