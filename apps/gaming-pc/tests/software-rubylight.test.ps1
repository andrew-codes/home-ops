# Tests for the Rubylight install and the Apollo removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-rubylight.test.ps1
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser and run against fakes. Nothing is
# downloaded, installed or removed.

$ErrorActionPreference = 'Stop'

$script:Failures = 0
function Assert-Equal {
    param($Expected, $Actual, [string]$What)
    if ($Expected -ne $Actual) {
        Write-Host "FAIL $What`n  expected: $Expected`n  actual:   $Actual"
        $script:Failures++
    }
    else {
        Write-Host "ok   $What"
    }
}

$source = Join-Path $PSScriptRoot '..' 'src' 'software.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
foreach ($name in 'ConvertTo-ComparableVersion', 'Install-Rubylight', 'Remove-Apollo') {
    $function = $ast.Find({
            param($node)
            $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
        }, $true)
    if (-not $function) { throw "$name not found in software.ps1" }
    . ([scriptblock]::Create($function.Extent.Text))
}
$script:RubylightVersion = '7.8.5'
$script:RubylightReleaseUrl = 'https://example.invalid/v7.8.5'

# --- fakes -----------------------------------------------------------------
$script:Calls = [Collections.Generic.List[string]]::new()
$script:InstalledVersion = $null
$script:ApolloWinget = 'Absent'
$script:Service = $null
$script:InstallerExit = 0
$script:Sums = $null
$script:ScExit = 0

function Write-Log { param([string]$Message) }
function Get-RubylightInstalledVersion { $script:InstalledVersion }
function Uninstall-WingetPackage { param($Id, $Name) $script:Calls.Add("winget-uninstall $Id"); $script:ApolloWinget }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) $script:Service }
function Stop-Service { param($Name, [switch]$Force, $ErrorAction) $script:Calls.Add("stop-service $Name") }
function sc.exe { $script:Calls.Add("sc $($args -join ' ')"); $global:LASTEXITCODE = $script:ScExit }
function New-Item { param($ItemType, $Path, [switch]$Force) }
function Remove-Item { param($Path, [switch]$Force, $ErrorAction) }
function Invoke-WebRequest {
    param($Uri, $OutFile, $Headers)
    $script:Calls.Add("download $Uri")
    if (-not $OutFile) { [pscustomobject]@{ Content = $script:Sums } }
}
function Get-FileHash { param($Path, $Algorithm) [pscustomobject]@{ Hash = 'AAAA' } }
function Start-Process {
    param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
    $script:Calls.Add("start $ArgumentList")
    [pscustomobject]@{ ExitCode = $script:InstallerExit }
}
$env:TEMP = [IO.Path]::GetTempPath()

function Reset-Fakes {
    $script:Calls.Clear()
    $script:InstalledVersion = $null; $script:ApolloWinget = 'Absent'; $script:Service = $null
    $script:InstallerExit = 0; $script:ScExit = 0
    $script:Sums = "AAAA  rubylight-setup-7.8.5.exe`nBBBB  rubylight-7.8.5-windows-x64.zip`n"
}
function Test-Throws { param([scriptblock]$Block) try { & $Block | Out-Null; $false } catch { $true } }
function Count-Calls { param([string]$Pattern) @($script:Calls | Where-Object { $_ -like $Pattern }).Count }

# --- Install-Rubylight -----------------------------------------------------
Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Present' (Install-Rubylight) 'the pinned version already installed is Present'
Assert-Equal 0 $script:Calls.Count 'and nothing is downloaded'

Reset-Fakes; $script:InstalledVersion = '7.9.0'
Assert-Equal 'Present' (Install-Rubylight) 'a newer, self-updated version is left alone'

Reset-Fakes
Assert-Equal 'Installed' (Install-Rubylight) 'a missing install is Installed'
Assert-Equal 1 (Count-Calls 'start --quiet') 'the installer runs with --quiet'

Reset-Fakes; $script:InstalledVersion = '7.0.2'
Assert-Equal 'Installed' (Install-Rubylight) 'the previous pin (7.0.2) is updated in place'
Assert-Equal 1 (Count-Calls 'download *rubylight-setup-7.8.5.exe') 'by downloading the pinned installer'
Assert-Equal 1 (Count-Calls 'start --quiet') 'and running it with --quiet'

Reset-Fakes; $script:InstalledVersion = '7.8.4'
Assert-Equal 'Installed' (Install-Rubylight) 'a version just below the pin is updated'

Reset-Fakes; $script:InstallerExit = 3010
Assert-Equal 'Installed' (Install-Rubylight) 'exit code 3010 (restart wanted) is success'

Reset-Fakes; $script:InstallerExit = 1
Assert-Equal $true (Test-Throws { Install-Rubylight }) 'a failing installer throws'

Reset-Fakes; $script:Sums = "BBBB  rubylight-setup-7.8.5.exe`n"
Assert-Equal $true (Test-Throws { Install-Rubylight }) 'a checksum mismatch throws'
Assert-Equal 0 (Count-Calls 'start*') 'and the installer is never run'

Reset-Fakes; $script:Sums = "AAAA  something-else.exe`n"
Assert-Equal $true (Test-Throws { Install-Rubylight }) 'a missing checksum line throws'

# --- Remove-Apollo ---------------------------------------------------------
Reset-Fakes
Assert-Equal $true (Test-Throws { Remove-Apollo }) 'Apollo is not removed while Rubylight is missing'
Assert-Equal 0 $script:Calls.Count 'and nothing is touched'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Absent' (Remove-Apollo) 'already absent is Absent'
Assert-Equal 0 (Count-Calls 'sc*') 'and no service is deleted'

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:ApolloWinget = 'Removed'
Assert-Equal 'Removed' (Remove-Apollo) 'a winget uninstall is Removed'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
$script:Service = [pscustomobject]@{ PathName = '"C:\Program Files\Rubylight\butterpollo.exe" --service'; State = 'Running' }
Assert-Equal 'Absent' (Remove-Apollo) "Rubylight's own ApolloService is not removed"
Assert-Equal 0 (Count-Calls 'stop*') 'and not even stopped'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
$script:Service = [pscustomobject]@{ PathName = '"C:\Program Files\Apollo\sunshinesvc.exe"'; State = 'Running' }
Assert-Equal 'Removed' (Remove-Apollo) "Apollo's leftover service is Removed"
Assert-Equal 'stop-service ApolloService|sc delete ApolloService' (@($script:Calls | Where-Object { $_ -notlike 'winget*' }) -join '|') 'it is stopped, then deleted'

if ($script:Failures -gt 0) {
    Write-Host "$script:Failures failure(s)"
    exit 1
}
Write-Host 'all passed'
