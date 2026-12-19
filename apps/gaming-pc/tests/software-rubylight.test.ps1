# Tests for the Rubylight install and the Apollo removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-rubylight.test.ps1
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser and run against fakes. Nothing is
# downloaded, installed or removed. The intent is the owner's: the gaming PC has
# Rubylight installed and Apollo absent, and the installer only runs when it
# matches the checksum its own release publishes. The download fake answers the
# way GitHub's release assets do, as application/octet-stream, because a deploy
# failed on that ("SHA256SUMS lists no checksum for rubylight-setup-7.8.5.exe").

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
$script:InstallerHash = $null
$script:ScExit = 0

function Write-Log { param([string]$Message) }
function Get-RubylightInstalledVersion { $script:InstalledVersion }
function Uninstall-WingetPackage { param($Id, $Name) $script:Calls.Add("winget-uninstall $Id"); $script:ApolloWinget }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) $script:Service }
function Stop-Service { param($Name, [switch]$Force, $ErrorAction) $script:Calls.Add("stop-service $Name") }
function sc.exe { $script:Calls.Add("sc $($args -join ' ')"); $global:LASTEXITCODE = $script:ScExit }
# Without -OutFile, Invoke-WebRequest hands back an application/octet-stream
# answer's Content as a byte array, which is what pwsh 7 does with GitHub's
# release assets, and RawContentStream as the same bytes. The installer's bytes
# stand in for the real 58 MB file, whose hash Get-FileHash reports.
function Invoke-WebRequest {
    param($Uri, $OutFile, $Headers)
    $script:Calls.Add("download $Uri")
    $text = if ($Uri -like '*/SHA256SUMS') { $script:Sums } else { 'installer' }
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    if ($OutFile) { [IO.File]::WriteAllBytes($OutFile, $bytes); return }
    [pscustomobject]@{ Content = $bytes; RawContentStream = [IO.MemoryStream]::new($bytes) }
}
function Get-FileHash { param($Path, $Algorithm) [pscustomobject]@{ Hash = $script:InstallerHash } }
function Start-Process {
    param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
    $script:Calls.Add("start $ArgumentList")
    [pscustomobject]@{ ExitCode = $script:InstallerExit }
}
$env:TEMP = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $env:TEMP | Out-Null

# The SHA256SUMS the v7.8.5 release publishes, byte for byte, and the SHA-256 of
# its installer as Get-FileHash reports it (upper case).
$script:ReleaseSums = "5c469af23f743a55da1d4882acc6e6c6f6a59a012ae6437001acfeb86ef7e21d  rubylight-7.8.5-windows-x64.zip`ndce2da71ea4d7f9e707a34e3ab5b407581daeeeaaf6e91cb0902543bb168bca1  rubylight-setup-7.8.5.exe`n"
$script:ReleaseInstallerHash = 'DCE2DA71EA4D7F9E707A34E3AB5B407581DAEEEAAF6E91CB0902543BB168BCA1'

function Reset-Fakes {
    $script:Calls.Clear()
    $script:InstalledVersion = $null; $script:ApolloWinget = 'Absent'; $script:Service = $null
    $script:InstallerExit = 0; $script:ScExit = 0
    $script:Sums = $script:ReleaseSums; $script:InstallerHash = $script:ReleaseInstallerHash
}
function Get-Thrown { param([scriptblock]$Block) try { & $Block | Out-Null; '(nothing thrown)' } catch { $_.Exception.Message } }
function Count-Calls { param([string]$Pattern) @($script:Calls | Where-Object { $_ -like $Pattern }).Count }

# --- Install-Rubylight -----------------------------------------------------
Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Present' (Install-Rubylight) 'the pinned version already installed is Present'
Assert-Equal 0 $script:Calls.Count 'and nothing is downloaded'

Reset-Fakes; $script:InstalledVersion = '7.9.0'
Assert-Equal 'Present' (Install-Rubylight) 'a newer, self-updated version is left alone'

Reset-Fakes
Assert-Equal 'Installed' (Install-Rubylight) 'a missing install is Installed, its checksum read from the release SHA256SUMS served as bytes'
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
Assert-Equal 'the installer exited with code 1' (Get-Thrown { Install-Rubylight }) 'a failing installer throws'

Reset-Fakes; $script:InstallerHash = '5C469AF23F743A55DA1D4882ACC6E6C6F6A59A012AE6437001ACFEB86EF7E21D'
Assert-Equal 'rubylight-setup-7.8.5.exe has SHA256 5C469AF23F743A55DA1D4882ACC6E6C6F6A59A012AE6437001ACFEB86EF7E21D, expected dce2da71ea4d7f9e707a34e3ab5b407581daeeeaaf6e91cb0902543bb168bca1' (Get-Thrown { Install-Rubylight }) 'an installer that does not match its checksum throws'
Assert-Equal 0 (Count-Calls 'start*') 'and the installer is never run'

Reset-Fakes; $script:Sums = "5c469af23f743a55da1d4882acc6e6c6f6a59a012ae6437001acfeb86ef7e21d  rubylight-7.8.5-windows-x64.zip`n"
Assert-Equal 'SHA256SUMS lists no checksum for rubylight-setup-7.8.5.exe' (Get-Thrown { Install-Rubylight }) 'a SHA256SUMS with no line for the installer throws'
Assert-Equal 0 (Count-Calls 'start*') 'and the installer is never run'

# --- Remove-Apollo ---------------------------------------------------------
Reset-Fakes
Assert-Equal 'Rubylight is not installed, so Apollo is left in place' (Get-Thrown { Remove-Apollo }) 'Apollo is not removed while Rubylight is missing'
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

Remove-Item -Path $env:TEMP -Recurse -Force

if ($script:Failures -gt 0) {
    Write-Host "$script:Failures failure(s)"
    exit 1
}
Write-Host 'all passed'
