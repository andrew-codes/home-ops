$ErrorActionPreference = 'Stop'

# HOO-733: only Tailscale upgrades during the machine phase; other packages remain install-only.
$source = Join-Path $PSScriptRoot '..' 'src' 'software.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
$manifest = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$MachinePackages' }, $true)
. ([scriptblock]::Create($manifest.Extent.Text))
foreach ($name in 'Invoke-Step', 'Invoke-MachinePhase') {
    $definition = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true)
    if (-not $definition) { throw "Missing function: $name" }
    . ([scriptblock]::Create($definition.Extent.Text))
}
. (Join-Path $PSScriptRoot '..' 'src' 'winget.ps1')

function Write-Log { param($Message) $script:Logs.Add($Message) }
function Install-Rubylight { 'Present' }
function Remove-Apollo { 'Absent' }
function Install-LogiOptionsPlus { 'Present' }
function Remove-VSCodeLeftovers { param($Scope) 'Absent' }
function Uninstall-WingetPackage { param($Id, $Name) 'Absent' }
function Test-WingetPackageInstalled { param($Id) $script:PresenceQueries++; return $script:Present }
function Get-TailscaleVersionOutput { return $script:InstalledVersion }
function Invoke-Winget {
    param([string[]]$Arguments)
    $script:Calls.Add(($Arguments -join ' '))
    if ($Arguments[0] -eq 'show') {
        return @{ ExitCode = $script:ShowExit; Output = $script:AvailableVersion }
    }
    return @{ ExitCode = $script:ExitCode; Output = $script:WingetOutput }
}
function Assert-Equal {
    param($Expected, $Actual, $Label)
    if ($Expected -ne $Actual) { throw "$Label : expected [$Expected], got [$Actual]" }
}
function Reset-Test {
    $script:Calls = [Collections.Generic.List[string]]::new()
    $script:Logs = [Collections.Generic.List[string]]::new()
    $script:Changed = 0
    $script:Failures = [Collections.Generic.List[string]]::new()
    $script:Warnings = [Collections.Generic.List[string]]::new()
    $script:ExitCode = 0
    $script:WingetOutput = 'No applicable update found; package may be pinned.'
    $script:ShowExit = 0
    $script:InstalledVersion = "1.106.6`n  tailscale commit: abc123"
    $script:AvailableVersion = "Found Tailscale [Tailscale.Tailscale]`nバージョン`n----------`n1.106.6`n1.104.6"
    $script:PresenceQueries = 0
}
$UnwantedPackages = @()

# The bounded check runs the real machine-phase routing for every configured package in both states.
$allMachinePackages = $MachinePackages
foreach ($package in $allMachinePackages) {
    foreach ($present in @($true, $false)) {
        Reset-Test
        $MachinePackages = @($package)
        $script:Present = $present
        # WinGet documents 0x8A15002B as UPDATE_NOT_APPLICABLE.
        if ($present) { $script:ExitCode = -1978335189 }
        Invoke-MachinePhase
        Assert-Equal 0 $script:Failures.Count "$($package.Id) failures for present=$present"
        Assert-Equal 1 $script:PresenceQueries "$($package.Id) presence query count"
        if (-not $present) {
            $expectedCalls = if ($package.Id -eq 'Tailscale.Tailscale') { 2 } else { 1 }
            Assert-Equal $expectedCalls $script:Calls.Count "$($package.Id) installs and checks its version when required"
            Assert-Equal 1 @($script:Calls | Where-Object { $_ -like "install --id $($package.Id) --exact *" }).Count "$($package.Id) install arguments"
            Assert-Equal 1 $script:Changed "$($package.Id) fresh install reports a change"
        }
        elseif ($package.Id -eq 'Tailscale.Tailscale') {
            Assert-Equal 2 $script:Calls.Count 'Tailscale checks available version after no update'
            Assert-Equal 'upgrade --id Tailscale.Tailscale --exact --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity --scope machine' $script:Calls[0] 'targeted upgrade arguments'
            Assert-Equal 'show --id Tailscale.Tailscale --exact --source winget --versions --accept-source-agreements --disable-interactivity' $script:Calls[1] 'available versions query'
            Assert-Equal 0 $script:Changed 'current Tailscale reports no change'
        }
        else {
            Assert-Equal 0 $script:Calls.Count "$($package.Id) remains install-only"
            Assert-Equal 0 $script:Changed "$($package.Id) reports no change"
        }
    }
}
$MachinePackages = @($allMachinePackages | Where-Object { $_.Id -eq 'Tailscale.Tailscale' })

foreach ($version in @('1.106.6', '1.106.7')) {
    Reset-Test; $script:Present = $true; $script:ExitCode = -1978335189
    $script:InstalledVersion = "$version`n  tailscale commit: abc123"
    Invoke-MachinePhase
    Assert-Equal 0 $script:Failures.Count "$version is current or newer"
    Assert-Equal 0 $script:Changed "$version does not reinstall"
    Assert-Equal 0 $script:Warnings.Count "$version has no installer warning"
}
foreach ($version in @('1.104.6', 'unknown')) {
    Reset-Test; $script:Present = $true; $script:ExitCode = -1978335189
    $script:InstalledVersion = $version
    Invoke-MachinePhase
    Assert-Equal 1 $script:Failures.Count "$version cannot be reported current"
    Assert-Equal $true ($script:Failures[0] -like '*No applicable update found; package may be pinned.*') 'winget diagnostic is retained'
    Assert-Equal 0 $script:Changed 'blocked upgrade does not report a change'
}
Reset-Test; $script:Present = $true; $script:ExitCode = -1978335189; $script:ShowExit = 1
Invoke-MachinePhase
Assert-Equal 1 $script:Failures.Count 'unavailable stable version fails closed'
Reset-Test; $script:Present = $true; $script:ExitCode = -1978335189
$script:AvailableVersion = "バージョン`n1.106.6`n2147483648.1.1"
Invoke-MachinePhase
Assert-Equal 1 $script:Failures.Count 'unparseable version in available list fails closed'

foreach ($exit in @(0, 3010, -1978335135, -1978335189)) {
    Reset-Test; $script:Present = $false; $script:ExitCode = $exit; $script:InstalledVersion = '1.104.6'
    Invoke-MachinePhase
    Assert-Equal 1 $script:Failures.Count "stale version after install result $exit fails closed"
    Assert-Equal $true ($script:Failures[0] -like '*No applicable update found; package may be pinned.*') 'install diagnostic is retained'
    if ($exit -eq 3010) { Assert-Equal $true ($script:Warnings[0] -like '*reboot is required*') 'failed currency check retains reboot notice' }
}
Reset-Test; $script:Present = $true; $script:ExitCode = 0; $script:InstalledVersion = '1.104.6'
Invoke-MachinePhase
Assert-Equal 1 $script:Failures.Count 'successful upgrade that remains stale fails closed'
Assert-Equal 1 $script:Warnings.Count 'successful upgrade retains installer output even when stale'

foreach ($exit in @(0, 3010, 1641)) {
    Reset-Test; $script:Present = $true; $script:ExitCode = $exit; $script:WingetOutput = 'Successfully installed'
    Invoke-MachinePhase
    Assert-Equal 1 $script:Changed "successful upgrade $exit reports a change"
    Assert-Equal 0 $script:Failures.Count "successful upgrade $exit has no failures"
    Assert-Equal 1 $script:Warnings.Count "installer output is visible for $exit"
    if ($exit -ne 0) { Assert-Equal $true ($script:Warnings[0] -like '*reboot is required*') "reboot notice for $exit" }
}
Reset-Test; $script:Present = $true; $script:WingetOutput = 'インストールが完了しました。再起動してください。'
Invoke-MachinePhase
Assert-Equal $true ($script:Warnings[0] -like '*再起動してください*') 'localized installer notice is retained'

Reset-Test; $script:Present = $true; $script:ExitCode = 123
Invoke-MachinePhase
Assert-Equal 1 $script:Failures.Count 'upgrade errors fail the required step'
Assert-Equal 0 $script:Changed 'failed upgrade does not report a change'
Write-Host 'Tailscale machine package cases passed.'
