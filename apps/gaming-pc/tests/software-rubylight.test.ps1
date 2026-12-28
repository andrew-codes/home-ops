# Tests for the Rubylight install and the Apollo removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-rubylight.test.ps1
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser and run against fakes. Nothing is
# downloaded, installed or removed. The intent is the owner's: the gaming PC has
# Rubylight installed from its setup program, never the portable version, with
# every driver selected and its Windows service, and Apollo is absent. The
# installer only runs when it matches the checksum its own release publishes.
# The names, paths and setup rules below are those of the Rubylight 7.8.5 source
# (rust/setup, rust/drivers). The download fake answers the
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
foreach ($name in 'ConvertTo-ComparableVersion', 'Get-RubylightInstalledVersion', 'Get-RubylightInstallFolder', 'Get-RubylightMissingPart', 'Install-Rubylight', 'Remove-Apollo') {
    $function = $ast.Find({
            param($node)
            $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
        }, $true)
    if (-not $function) { throw "$name not found in software.ps1" }
    . ([scriptblock]::Create($function.Extent.Text))
}
$script:RubylightVersion = '7.8.5'
$script:RubylightReleasesUrl = 'https://example.invalid'
$script:RubylightUninstallKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Butterpollo'

# --- fakes -----------------------------------------------------------------
$script:Calls = [Collections.Generic.List[string]]::new()
$script:InstalledVersion = $null
$script:ApolloWinget = 'Absent'
$script:ApolloService = $null
$script:Portable = $null
$script:Parts = @()
$script:SetupLeaves = @()
$script:InstallerExit = 0
$script:Sums = $null
$script:InstallerHash = $null
$script:ScExit = 0

function Write-Log { param([string]$Message) }
function Get-ItemProperty {
    param($Path, $ErrorAction)
    if ($Path -eq $script:RubylightUninstallKey -and $script:InstalledVersion) {
        [pscustomobject]@{ DisplayVersion = $script:InstalledVersion; InstallLocation = 'C:\Program Files\Rubylight\' }
    }
}
function Uninstall-WingetPackage { param($Id, $Name) $script:Calls.Add("winget-uninstall $Id"); $script:ApolloWinget }
# The parts of a full install, by the name the step reports each one under.
$script:AllParts = 'running Windows service', 'virtual display driver', 'virtual gamepad driver', 'USB/IP audio and haptics driver'
$script:HardwareIds = @{
    'virtual display driver'          = 'Root\RubylightVDisplay'
    'virtual gamepad driver'          = 'Root\RubylightVirtualGamepad'
    'USB/IP audio and haptics driver' = 'ROOT\USBIP_WIN2\UDE'
}
function Get-CimInstance {
    param($ClassName, $Filter, $ErrorAction)
    if ($ClassName -eq 'Win32_Process') {
        if ($script:Portable) { [pscustomobject]@{ Name = 'butterpollo.exe'; ExecutablePath = $script:Portable } }
        if ($script:InstalledVersion -and $script:Parts -contains 'running Windows service') {
            [pscustomobject]@{ Name = 'butterpollo.exe'; ExecutablePath = 'C:\Program Files\Rubylight\butterpollo.exe' }
        }
        return
    }
    if (-not $Filter) { [pscustomobject]@{ Name = 'Spooler'; PathName = 'C:\WINDOWS\System32\spoolsv.exe'; State = 'Running' } }
    if ($script:ApolloService) { $script:ApolloService }
    elseif ($script:InstalledVersion -and $script:Parts -contains 'running Windows service') {
        [pscustomobject]@{ Name = 'ApolloService'; PathName = '"C:\Program Files\Rubylight\butterpollo-service.exe"'; State = $script:ServiceState }
    }
}
function Get-PnpDevice {
    param([switch]$PresentOnly)
    [pscustomobject]@{ Status = 'OK'; Problem = 'CM_PROB_NONE'; HardwareID = @('PCI\VEN_10DE&DEV_2684&SUBSYS_16F110DE&REV_A1', 'PCI\VEN_10DE&DEV_2684') }
    foreach ($part in $script:Parts | Where-Object { $script:HardwareIds[$_] }) {
        [pscustomobject]@{ Status = $script:DeviceStatus; Problem = $script:DeviceProblem; HardwareID = @($script:HardwareIds[$part]) }
    }
}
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
# Setup's own rules: the service always, the USB/IP driver only when asked for,
# and the other two unless an earlier install recorded them as left out.
# $script:SetupLeaves is what a setup that failed to install a part still leaves
# out, which it only notes in its log.
function Start-Process {
    param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
    $script:Calls.Add("start $ArgumentList")
    if ($script:InstallerExit -in 0, 3010) {
        $left = @($script:SetupLeaves)
        if ($ArgumentList -notcontains '--usbip-driver') { $left += 'USB/IP audio and haptics driver' }
        if (Test-Path $script:DriverRecord) {
            $record = Get-Content -Raw $script:DriverRecord | ConvertFrom-Json
            if ($record.declined) { $left += 'virtual display driver' }
            if ($record.gamepad.declined) { $left += 'virtual gamepad driver' }
        }
        $script:Parts = @($script:AllParts | Where-Object { $left -notcontains $_ })
        $script:InstalledVersion = [regex]::Match($FilePath, 'rubylight-setup-(.+)\.exe$').Groups[1].Value
    }
    [pscustomobject]@{ ExitCode = $script:InstallerExit }
}
$env:TEMP = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
$env:ProgramData = Join-Path $env:TEMP 'ProgramData'
$script:ProfileFolder = Join-Path $env:ProgramData 'Butterpollo' 'config'
$script:DriverRecord = Join-Path $script:ProfileFolder 'driver-repair.json'
New-Item -ItemType Directory -Path $script:ProfileFolder -Force | Out-Null

# The SHA256SUMS the v7.8.5 release publishes, byte for byte, and the SHA-256 of
# its installer as Get-FileHash reports it (upper case).
$script:ReleaseSums = "5c469af23f743a55da1d4882acc6e6c6f6a59a012ae6437001acfeb86ef7e21d  rubylight-7.8.5-windows-x64.zip`ndce2da71ea4d7f9e707a34e3ab5b407581daeeeaaf6e91cb0902543bb168bca1  rubylight-setup-7.8.5.exe`n"
$script:ReleaseInstallerHash = 'DCE2DA71EA4D7F9E707A34E3AB5B407581DAEEEAAF6E91CB0902543BB168BCA1'
# The same two facts of the v8.1.6 release, a version Rubylight updates itself to.
$script:NewerSums = "3a99603759f6ac731a95a48f4d2a4ff6593e2f6c10994f73c0d754b6191d9716  rubylight-8.1.6-windows-x64.zip`n905c2d3568b63be8b4e46b92a095f5d8c948743039fc3b938660e388852e4add  rubylight-setup-8.1.6.exe`n"
$script:NewerInstallerHash = '905C2D3568B63BE8B4E46B92A095F5D8C948743039FC3B938660E388852E4ADD'

function Reset-Fakes {
    $script:Calls.Clear()
    $script:InstalledVersion = $null; $script:ApolloWinget = 'Absent'; $script:ApolloService = $null
    $script:Portable = $null; $script:Parts = $script:AllParts; $script:SetupLeaves = @()
    $script:ServiceState = 'Running'; $script:DeviceStatus = 'OK'; $script:DeviceProblem = 'CM_PROB_NONE'
    $script:InstallerExit = 0; $script:ScExit = 0
    $script:Sums = $script:ReleaseSums; $script:InstallerHash = $script:ReleaseInstallerHash
}
function Set-NewerInstalled {
    $script:InstalledVersion = '8.1.6'
    $script:Sums = $script:NewerSums; $script:InstallerHash = $script:NewerInstallerHash
}
function Get-Thrown { param([scriptblock]$Block) try { & $Block | Out-Null; '(nothing thrown)' } catch { $_.Exception.Message } }
function Count-Calls { param([string]$Pattern) @($script:Calls | Where-Object { $_ -like $Pattern }).Count }

# --- Install-Rubylight -----------------------------------------------------
Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Present' (Install-Rubylight) 'the pinned version already installed with every part is Present'
Assert-Equal 0 $script:Calls.Count 'and nothing is downloaded'

Reset-Fakes; $script:InstalledVersion = '7.9.0'
Assert-Equal 'Present' (Install-Rubylight) 'a newer, self-updated version is left alone'

Reset-Fakes
Assert-Equal 'Installed' (Install-Rubylight) 'a missing install is Installed, its checksum read from the release SHA256SUMS served as bytes'
Assert-Equal 1 (Count-Calls 'start --quiet --usbip-driver') 'setup runs without its window and with the driver it leaves out by default'
Assert-Equal 'https://example.invalid/v7.8.5/rubylight-setup-7.8.5.exe' (($script:Calls | Where-Object { $_ -like 'download *.exe' }) -replace '^download ') 'from the setup program, not the portable zip'

Reset-Fakes; $script:InstalledVersion = '7.0.2'
Assert-Equal 'Installed' (Install-Rubylight) 'the previous pin (7.0.2) is updated in place'
Assert-Equal 1 (Count-Calls 'download *rubylight-setup-7.8.5.exe') 'by downloading the pinned installer'
Assert-Equal 1 (Count-Calls 'start --quiet --usbip-driver') 'and running it with every driver'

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

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:Parts = $script:AllParts[0, 3]
'{"declined":true,"gamepad":{"declined":true}}' | Set-Content $script:DriverRecord
'{"root":{"named_devices":[{"name":"Living room"}]}}' | Set-Content (Join-Path $script:ProfileFolder 'sunshine_state.json')
Assert-Equal 'Installed' (Install-Rubylight) 'drivers an earlier install left out are selected again'
Assert-Equal '{"root":{"named_devices":[{"name":"Living room"}]}}' (Get-Content (Join-Path $script:ProfileFolder 'sunshine_state.json')) 'and the paired devices stay'

Reset-Fakes; Set-NewerInstalled; $script:Parts = $script:AllParts[1..3]
Assert-Equal 'Installed' (Install-Rubylight) 'a newer version with no service is completed'
Assert-Equal 1 (Count-Calls 'download https://example.invalid/v8.1.6/rubylight-setup-8.1.6.exe') 'by its own installer, since setup refuses a downgrade'

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:DeviceStatus = 'Error'; $script:DeviceProblem = 'CM_PROB_DISABLED'
Assert-Equal 'Present' (Install-Rubylight) 'drivers switched off in Device Manager are installed'

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:DeviceStatus = 'Error'; $script:DeviceProblem = 'CM_PROB_FAILED_START'
Assert-Equal "setup finished with no virtual display driver, virtual gamepad driver, USB/IP audio and haptics driver; see the newest butterpollo-setup-*.log in $env:TEMP" (Get-Thrown { Install-Rubylight }) 'drivers Windows could not start are named as missing'

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:ServiceState = 'Stopped'
Assert-Equal "setup finished with no running Windows service; see the newest butterpollo-setup-*.log in $env:TEMP" (Get-Thrown { Install-Rubylight }) 'a disabled service, which setup does not start, is named as missing'

Reset-Fakes; $script:InstallerExit = 3010; $script:SetupLeaves = @('USB/IP audio and haptics driver')
Assert-Equal 'setup finished with no USB/IP audio and haptics driver; restart the PC and deploy again' (Get-Thrown { Install-Rubylight }) 'a driver that waits for a restart fails the step and says to restart'

foreach ($version in $null, '7.8.5') {
    Reset-Fakes; $script:InstalledVersion = $version; $script:Portable = 'D:\Rubylight-portable\butterpollo.exe'
    Assert-Equal 'a portable copy is running from D:\Rubylight-portable\butterpollo.exe; close it and deploy again (its settings and paired devices are left alone)' (Get-Thrown { Install-Rubylight }) "a running portable copy fails the step (installed: $(if ($version) { $version } else { 'nothing' }))"
    Assert-Equal 0 (Count-Calls 'start*') 'and setup, which would end it, is not run'
}

# The rule, tried over every case: after the step, either the service and all
# three drivers are there, or the step failed naming exactly the parts that are
# not. Each case is an installed version, the parts it lacks and the parts setup
# fails to install.
$script:Subsets = foreach ($bits in 0..15) { , @(0..3 | Where-Object { $bits -band (1 -shl $_) } | ForEach-Object { $script:AllParts[$_] }) }
$cases = 0; $broken = @()
foreach ($version in $null, '7.0.2', '7.8.5', '8.1.6') {
    foreach ($lacks in $script:Subsets) {
        foreach ($fails in $script:Subsets) {
            Reset-Fakes
            if ($version -eq '8.1.6') { Set-NewerInstalled } else { $script:InstalledVersion = $version }
            $script:Parts = @($script:AllParts | Where-Object { $lacks -notcontains $_ })
            $script:SetupLeaves = $fails
            $complete = $version -in '7.8.5', '8.1.6' -and $lacks.Count -eq 0
            $answer = try { Install-Rubylight } catch { $_.Exception.Message }
            $named = @($script:AllParts | Where-Object { $answer -like "*$_*" }) -join ', '
            $want = if ($complete) { 'Present, 0 setups, naming ' } elseif ($fails.Count) { "failed, 1 setups, naming $($fails -join ', ')" } else { 'Installed, 1 setups, naming ' }
            $got = "$(if ($answer -in 'Present', 'Installed') { $answer } else { 'failed' }), $(Count-Calls 'start*') setups, naming $named"
            if ($got -ne $want) { $broken += "$(if ($version) { $version } else { 'nothing' }) lacking [$($lacks -join ', ')], setup failing [$($fails -join ', ')]: wanted $want; got $got" }
            $cases++
        }
    }
}
Assert-Equal '' "$($broken | Select-Object -First 1)" "every part is there or named as missing, in each of $cases cases"
Assert-Equal 1024 $cases 'and every version and set of parts was tried'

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
Assert-Equal 'Absent' (Remove-Apollo) "Rubylight's own ApolloService is not removed"
Assert-Equal 0 (Count-Calls 'stop*') 'and not even stopped'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
$script:ApolloService = [pscustomobject]@{ Name = 'ApolloService'; PathName = '"C:\Program Files\Apollo\sunshinesvc.exe"'; State = 'Running' }
Assert-Equal 'Removed' (Remove-Apollo) "Apollo's leftover service is Removed"
Assert-Equal 'stop-service ApolloService|sc delete ApolloService' (@($script:Calls | Where-Object { $_ -notlike 'winget*' }) -join '|') 'it is stopped, then deleted'

Remove-Item -Path $env:TEMP -Recurse -Force

if ($script:Failures -gt 0) {
    Write-Host "$script:Failures failure(s)"
    exit 1
}
Write-Host 'all passed'
