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

function Write-Log { param($Message) }
function Install-Rubylight { 'Present' }
function Remove-Apollo { 'Absent' }
function Install-LogiOptionsPlus { 'Present' }
function Remove-VSCodeLeftovers { param($Scope) 'Absent' }
function Uninstall-WingetPackage { param($Id, $Name) 'Absent' }
function Test-WingetPackageInstalled { param($Id) return $script:Present }
function Invoke-Winget {
    param([string[]]$Arguments)
    $script:Calls.Add(($Arguments -join ' '))
    return @{ ExitCode = $script:ExitCode; Output = 'winget result' }
}
function Assert-Equal {
    param($Expected, $Actual, $Label)
    if ($Expected -ne $Actual) { throw "$Label : expected [$Expected], got [$Actual]" }
}
function Reset-Test {
    $script:Calls = [Collections.Generic.List[string]]::new()
    $script:Changed = 0
    $script:Failures = [Collections.Generic.List[string]]::new()
    $script:Warnings = [Collections.Generic.List[string]]::new()
    $script:ExitCode = 0
    $UnwantedPackages = @()
}
$UnwantedPackages = @()

# The actual manifest bounds this check, with each package both present and absent.
$allMachinePackages = $MachinePackages
foreach ($package in $allMachinePackages) {
    foreach ($present in @($true, $false)) {
        Reset-Test
        $MachinePackages = @($package)
        $script:Present = $present
        if ($present) { $script:ExitCode = $script:WingetNoApplicableUpdate }
        Invoke-MachinePhase
        Assert-Equal 0 $script:Failures.Count "$($package.Id) failures for present=$present"
        $expected = if (-not $present -or $package.Id -eq 'Tailscale.Tailscale') { 1 } else { 0 }
        Assert-Equal $expected $script:Calls.Count "$($package.Id) winget calls for present=$present"
        if ($present -and $package.Id -eq 'Tailscale.Tailscale') {
            Assert-Equal 'upgrade --id Tailscale.Tailscale --exact --source winget --scope machine --silent --accept-package-agreements --accept-source-agreements --disable-interactivity' $script:Calls[0] 'targeted upgrade arguments'
        }
        if (-not $present) {
            Assert-Equal 1 @($script:Calls | Where-Object { $_ -like "install --id $($package.Id) --exact *" }).Count "$($package.Id) installs when missing"
        }
    }
}
$MachinePackages = $allMachinePackages
foreach ($present in @($true, $false)) {
    Reset-Test
    $script:Present = $present
    if ($present) { $script:ExitCode = $script:WingetNoApplicableUpdate }
    Invoke-MachinePhase
    Assert-Equal 0 $script:Failures.Count "machine phase failures for present=$present"
    if ($present) {
        Assert-Equal 1 $script:Calls.Count 'only Tailscale invokes winget for installed packages'
        Assert-Equal 'upgrade --id Tailscale.Tailscale --exact --source winget --scope machine --silent --accept-package-agreements --accept-source-agreements --disable-interactivity' $script:Calls[0] 'targeted upgrade arguments'
        Assert-Equal 0 $script:Changed 'current Tailscale does not report a change'
    }
    else {
        Assert-Equal $MachinePackages.Count $script:Calls.Count 'each missing package installs'
        Assert-Equal $MachinePackages.Count $script:Changed 'missing packages report changes'
        Assert-Equal 0 @($script:Calls | Where-Object { $_ -notlike 'install *' }).Count 'missing packages do not upgrade'
    }
}
Reset-Test
$script:Present = $true
Invoke-MachinePhase
Assert-Equal 1 $script:Changed 'successful Tailscale upgrade reports a change'
Assert-Equal 0 $script:Failures.Count 'successful upgrade has no failures'

Reset-Test
$script:Present = $true
$script:ExitCode = 123
Invoke-MachinePhase
Assert-Equal 1 $script:Failures.Count 'upgrade errors fail the required step'
Assert-Equal 0 $script:Changed 'failed upgrade does not report a change'
Write-Host 'Tailscale machine package cases passed.'
