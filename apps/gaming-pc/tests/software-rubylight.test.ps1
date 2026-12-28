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

$script:FailedChecks = 0
function Assert-Equal {
    param($Expected, $Actual, [string]$What)
    if ($Expected -ne $Actual) {
        Write-Host "FAIL $What`n  expected: $Expected`n  actual:   $Actual"
        $script:FailedChecks++
    }
    else {
        Write-Host "ok   $What"
    }
}

$source = Join-Path $PSScriptRoot '..' 'src' 'software.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
foreach ($name in 'ConvertTo-ComparableVersion', 'Get-RubylightInstalledVersion', 'Get-RubylightInstallFolder', 'Get-RubylightMissingPart', 'Test-AdministratorsOnly', 'Assert-RubylightProfileKept', 'Remove-RubylightDriverRecord', 'Install-Rubylight', 'Get-ApolloService', 'Remove-Apollo', 'Invoke-Step', 'Invoke-MachinePhase') {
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
$script:ApolloInstalled = $false
$script:ApolloService = $null
$script:RubylightService = 'ApolloService'
$script:ServiceReads = $null
$script:DuringDownload = $null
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
function Test-WingetPackageInstalled { param($Id) $script:ApolloInstalled }
# Apollo's uninstaller stops and deletes the service called ApolloService,
# whichever program it runs.
function Uninstall-WingetPackage {
    param($Id, $Name)
    if (-not $script:ApolloInstalled) { return 'Absent' }
    $script:Calls.Add("winget-uninstall $Id")
    $script:ApolloInstalled = $false; $script:ApolloService = $null
    if ($script:RubylightService -eq 'ApolloService') { $script:Parts = @($script:Parts | Where-Object { $_ -ne 'running Windows service' }) }
    'Removed'
}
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
    if ($Filter -and $script:ServiceReads) {
        $read = $script:ServiceReads.Dequeue()
        if ($read -eq 'fails') { Write-Error 'The WMI service does not answer' -ErrorAction $(if ($ErrorAction) { $ErrorAction } else { $ErrorActionPreference }) }
        elseif ($read -ne 'none') { [pscustomobject]@{ Name = 'ApolloService'; PathName = $script:Programs[$read]; State = 'Running' } }
        return
    }
    $services = @(
        [pscustomobject]@{ Name = 'Spooler'; PathName = 'C:\WINDOWS\System32\spoolsv.exe'; State = 'Running' }
        if ($script:ApolloService) { $script:ApolloService }
        if ($script:InstalledVersion -and $script:Parts -contains 'running Windows service') {
            [pscustomobject]@{ Name = $script:RubylightService; PathName = '"C:\Program Files\Rubylight\butterpollo-service.exe"'; State = $script:ServiceState }
        }
    )
    $services | Where-Object { -not $Filter -or $Filter -eq "Name='$($_.Name)'" }
}
# The program ApolloService runs. Windows leaves it empty for a service it does
# not let the caller read.
$script:Programs = @{
    "Apollo's"    = '"C:\Program Files\Apollo\tools\sunshinesvc.exe"'
    "Rubylight's" = '"C:\Program Files\Rubylight\butterpollo-service.exe"'
    'unnamed'     = $null
}
# What Windows prints for ProgramData, and for a file in a folder setup locked
# down, unless a case gives the path other permissions.
$script:ProgramDataSddl = 'O:SYG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;GA;;;CO)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)'
function Get-Acl {
    param($LiteralPath)
    $own = $script:Permissions.Keys | Where-Object { $LiteralPath -like "*$_" } | Select-Object -First 1
    [pscustomobject]@{ Sddl = if ($own) { $script:Permissions[$own] } elseif ($LiteralPath -eq $env:ProgramData) { $script:ProgramDataSddl } else { 'O:BAG:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)' } }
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
    if ($script:DuringDownload) { & $script:DuringDownload }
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
    $script:InstalledVersion = $null; $script:ApolloInstalled = $false; $script:ApolloService = $null
    $script:RubylightService = 'ApolloService'; $script:Permissions = @{}
    $script:ServiceReads = $null; $script:DuringDownload = $null
    $script:Portable = $null; $script:Parts = $script:AllParts; $script:SetupLeaves = @()
    $script:ServiceState = 'Running'; $script:DeviceStatus = 'OK'; $script:DeviceProblem = 'CM_PROB_NONE'
    $script:InstallerExit = 0; $script:ScExit = 0
    $script:Sums = $script:ReleaseSums; $script:InstallerHash = $script:ReleaseInstallerHash
}
function Set-NewerInstalled {
    $script:InstalledVersion = '8.1.6'
    $script:Sums = $script:NewerSums; $script:InstallerHash = $script:NewerInstallerHash
}
# Rubylight installed beside Apollo, as setup's --side-by-side leaves it.
function Set-ApolloBeside {
    $script:InstalledVersion = '7.8.5'; $script:RubylightService = 'RubylightService'; $script:ApolloInstalled = $true
    $script:ApolloService = [pscustomobject]@{ Name = 'ApolloService'; PathName = $script:Programs["Apollo's"]; State = 'Running' }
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
Assert-Equal 'download https://example.invalid/v7.8.5/rubylight-setup-7.8.5.exe|download https://example.invalid/v7.8.5/SHA256SUMS' (($script:Calls | Where-Object { $_ -like 'download*' }) -join '|') 'and only the setup program and its checksums are downloaded, not the portable zip'

Reset-Fakes; $script:InstalledVersion = '7.0.2'
Assert-Equal 'Installed' (Install-Rubylight) 'the previous pin (7.0.2) is updated in place'
Assert-Equal 1 (Count-Calls 'download *rubylight-setup-7.8.5.exe') 'by downloading the pinned installer'
Assert-Equal 1 (Count-Calls 'start --quiet --usbip-driver') 'and running it with every driver'

Reset-Fakes; $script:InstalledVersion = '7.8.4'
Assert-Equal 'Installed' (Install-Rubylight) 'a version just below the pin is updated'

Reset-Fakes; $script:InstallerExit = 3010
Assert-Equal 'Installed' (Install-Rubylight) 'exit code 3010 (restart wanted) is success'

Reset-Fakes; $script:InstallerExit = 1
Assert-Equal 'the installer exited with code 1; Rubylight has no running Windows service' (Get-Thrown { $script:Parts = $script:AllParts[1..3]; Install-Rubylight }) 'a failing installer throws, naming what is missing'

Reset-Fakes; $script:InstallerExit = 1; $script:InstalledVersion = '7.0.2'
Assert-Equal 'the installer exited with code 1' (Get-Thrown { Install-Rubylight }) 'a failed update that left every part names none'

Reset-Fakes; $script:InstallerExit = 1; $script:InstalledVersion = '7.0.2'
$devices = (Get-Command Get-PnpDevice).ScriptBlock
function Get-PnpDevice { throw 'Windows does not answer' }
Assert-Equal 'the installer exited with code 1' (Get-Thrown { Install-Rubylight }) 'and its exit code is still reported when the parts cannot be read'
Set-Item function:Get-PnpDevice $devices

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
    # Inside the installed folder, where only the program's own path tells them apart.
    Reset-Fakes; $script:InstalledVersion = $version; $script:Portable = 'C:\Program Files\Rubylight\portable\butterpollo.exe'
    Assert-Equal 'a portable copy is running from C:\Program Files\Rubylight\portable\butterpollo.exe; close it and deploy again (its settings and paired devices are left alone)' (Get-Thrown { Install-Rubylight }) "a running portable copy fails the step (installed: $(if ($version) { $version } else { 'nothing' }))"
    Assert-Equal 0 (Count-Calls 'start*') 'and setup, which would end it, is not run'
}

# The rule for the profile, tried over every case: with no Rubylight service,
# setup moves a profile that others own or can change aside and starts with new
# settings (prepare_profile in rust/setup/src/install/profile.rs), so the step
# must fail before it changes anything. In every other case setup keeps the
# profile and must run. Users' own files in nucleus-user do not count.
# The rule for the record of drivers left out: the step deletes it, with its
# administrator rights, only where nobody else owns or can replace a folder on
# the way. Elsewhere it stays, and the step names the driver setup then leaves
# out.
$users = Join-Path $env:ProgramData 'Butterpollo' 'nucleus-user' 'S-1-5-21-1'
New-Item -ItemType Directory -Path $users -Force | Out-Null
$state = Join-Path $script:ProfileFolder 'sunshine_state.json'
$installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$sddls = @(
    @{ Kept = $true; Fixed = $true; Sddl = 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)' }
    @{ Kept = $true; Fixed = $true; Sddl = "O:${installer}G:${installer}D:PAI(D;;FA;;;BG)(A;CIIO;GA;;;$installer)(A;OICIIO;GA;;;CO)(A;OICIIO;GXGR;;;BU)" }
    @{ Kept = $false; Fixed = $true; Sddl = 'O:BAG:SYD:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIIOID;GA;;;CO)(A;OICIID;0x1200a9;;;BU)(A;CIID;DCLCRPCR;;;BU)' }
    @{ Kept = $false; Fixed = $false; Sddl = 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;AU)' }
    @{ Kept = $false; Fixed = $false; Sddl = 'O:S-1-5-21-1004336348-1177238915-682003330-1001G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)' }
    @{ Kept = $false; Fixed = $false; Sddl = 'O:BAG:SYD:NO_ACCESS_CONTROL' }
)
function Get-RecordStays { param([string]$Folder) "setup finished with no virtual display driver; the deploy did not touch the record of drivers left out earlier, because $Folder was a link or open to others before setup ran; deploy again, and if this repeats, correct that folder" }
$cases = 0; $broken = @()
foreach ($service in 'none', 'ApolloService', 'RubylightService', "Apollo's own") {
    foreach ($path in $env:ProgramData, (Split-Path $script:ProfileFolder), $script:ProfileFolder, $state, $users) {
        foreach ($permission in $sddls) {
            Reset-Fakes; if ($service -eq "Apollo's own") { Set-ApolloBeside } else { $script:InstalledVersion = '7.8.5' }
            if ($service -like '*Service') { $script:RubylightService = $service; $script:Parts = $script:AllParts[0, 2, 3] } else { $script:Parts = $script:AllParts[1..3] }
            $script:Permissions = @{ $path = $permission.Sddl }
            '{"declined":true}' | Set-Content $script:DriverRecord
            $moves = $service -notlike '*Service' -and $path -notin $env:ProgramData, $users -and -not $permission.Kept
            # Fixed: others may add to the folder at most, as they may to ProgramData.
            $stays = ($path -eq $env:ProgramData -and -not $permission.Fixed) -or ($path -in (Split-Path $script:ProfileFolder), $script:ProfileFolder -and -not $permission.Kept)
            $want = if ($moves) { "setup would move Rubylight's settings and paired devices aside, because someone other than Administrators and SYSTEM owns or can change $path; let only those two change $(Split-Path $script:ProfileFolder) and deploy again, 0 setups, record True" } elseif ($stays) { "$(Get-RecordStays $path), 1 setups, record True" } else { 'Installed, 1 setups, record False' }
            $answer = try { Install-Rubylight } catch { $_.Exception.Message }
            $got = "$answer, $(Count-Calls 'start*') setups, record $(Test-Path $script:DriverRecord)"
            if ($got -ne $want) { $broken += "service $service, $path as $($permission.Sddl): wanted $want; got $got" }
            $cases++
        }
    }
}
Assert-Equal '' "$($broken | Select-Object -First 1)" "a profile setup would move aside stops the step, and the record goes only where nobody else can lead the way, in each of $cases cases"
Assert-Equal 120 $cases 'and every service, place and set of permissions was tried'

$elsewhere = New-Item -ItemType Directory -Path (Join-Path $env:TEMP 'elsewhere')
Move-Item $script:ProfileFolder (Join-Path $env:TEMP 'kept')
New-Item -ItemType SymbolicLink -Path $script:ProfileFolder -Target $elsewhere | Out-Null
'{"declined":true}' | Set-Content (Join-Path $elsewhere 'driver-repair.json')
Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:Parts = $script:AllParts[0, 2, 3]
Assert-Equal "$script:ProfileFolder is a link, which setup refuses; put the real folder or file there and deploy again" (Get-Thrown { Install-Rubylight }) 'a profile that leads somewhere else fails the step'
Assert-Equal $true (Test-Path (Join-Path $elsewhere 'driver-repair.json')) 'and nothing is deleted there'
Remove-Item $script:ProfileFolder
Move-Item (Join-Path $env:TEMP 'kept') $script:ProfileFolder

$real = $env:ProgramData
$env:ProgramData = Join-Path $env:TEMP 'ProgramDataLink'
New-Item -ItemType SymbolicLink -Path $env:ProgramData -Target $real | Out-Null
'{"declined":true}' | Set-Content $script:DriverRecord
Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:Parts = $script:AllParts[0, 2, 3]
Assert-Equal (Get-RecordStays $env:ProgramData) (Get-Thrown { Install-Rubylight }) 'a ProgramData that leads somewhere else fails the step'
Assert-Equal $true (Test-Path $script:DriverRecord) 'and nothing is deleted there'
Remove-Item $env:ProgramData
$env:ProgramData = $real

Move-Item (Split-Path $script:ProfileFolder) (Join-Path $env:TEMP 'kept')
Reset-Fakes
$script:DuringDownload = {
    New-Item -ItemType Directory -Path $script:ProfileFolder -Force | Out-Null
    '{"declined":true}' | Set-Content $script:DriverRecord
    $script:Permissions = @{ 'Butterpollo' = 'O:S-1-5-21-1004336348-1177238915-682003330-1001G:SYD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)' }
}
Assert-Equal "setup would move Rubylight's settings and paired devices aside, because someone other than Administrators and SYSTEM owns or can change $(Split-Path $script:ProfileFolder); let only those two change $(Split-Path $script:ProfileFolder) and deploy again" (Get-Thrown { Install-Rubylight }) "someone else's profile that appears during the download fails the step"
Assert-Equal $true (Test-Path $script:DriverRecord) 'and nothing is deleted there'
Remove-Item -Recurse (Split-Path $script:ProfileFolder)
Move-Item (Join-Path $env:TEMP 'kept') (Split-Path $script:ProfileFolder)

# The rule, tried over every case: after the step, either the service and all
# three drivers are there, or the step failed naming exactly the parts that are
# not. Each case is an installed version, the parts it lacks and either the parts
# setup fails to install or a setup that ends with an error and changes nothing.
$script:Subsets = foreach ($bits in 0..15) { , @(0..3 | Where-Object { $bits -band (1 -shl $_) } | ForEach-Object { $script:AllParts[$_] }) }
$cases = 0; $broken = @()
foreach ($version in $null, '7.0.2', '7.8.5', '8.1.6') {
    foreach ($lacks in $script:Subsets) {
        foreach ($fails in $script:Subsets + 'aborts') {
            Reset-Fakes
            if ($version -eq '8.1.6') { Set-NewerInstalled } else { $script:InstalledVersion = $version }
            $script:Parts = @($script:AllParts | Where-Object { $lacks -notcontains $_ })
            if ($fails -is [string]) {
                $script:InstallerExit = 1
                $fails = @($script:AllParts | Where-Object { $lacks -contains $_ -or (-not $version -and $_ -eq 'running Windows service') })
                $ends = 'failed'
            }
            else {
                $script:SetupLeaves = $fails
                $ends = if ($fails.Count) { 'failed' } else { 'Installed' }
            }
            $complete = $version -in '7.8.5', '8.1.6' -and $lacks.Count -eq 0
            $answer = try { Install-Rubylight } catch { $_.Exception.Message }
            $named = @($script:AllParts | Where-Object { $answer -like "*$_*" }) -join ', '
            $want = if ($complete) { 'Present, 0 setups, naming ' } else { "$ends, 1 setups, naming $($fails -join ', ')" }
            $got = "$(if ($answer -in 'Present', 'Installed') { $answer } else { 'failed' }), $(Count-Calls 'start*') setups, naming $named"
            if ($got -ne $want) { $broken += "$(if ($version) { $version } else { 'nothing' }) lacking [$($lacks -join ', ')], setup exit $script:InstallerExit leaving out [$($fails -join ', ')]: wanted $want; got $got" }
            $cases++
        }
    }
}
Assert-Equal '' "$($broken | Select-Object -First 1)" "every part is there or named as missing, in each of $cases cases"
Assert-Equal 1088 $cases 'and every version, set of parts and end of setup was tried'

# --- Remove-Apollo ---------------------------------------------------------
Reset-Fakes
Assert-Equal 'Rubylight is not installed, so Apollo is left in place' (Get-Thrown { Remove-Apollo }) 'Apollo is not removed while Rubylight is missing'
Assert-Equal 0 $script:Calls.Count 'and nothing is touched'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Absent' (Remove-Apollo) 'already absent is Absent'
Assert-Equal 0 (Count-Calls 'sc*') 'and no service is deleted'

Reset-Fakes; Set-ApolloBeside
Assert-Equal 'Removed' (Remove-Apollo) 'a winget uninstall is Removed'
Assert-Equal '' (@(Get-RubylightMissingPart) -join ', ') 'and Rubylight, under its own service name, keeps every part'

Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:ApolloInstalled = $true
Assert-Equal "Apollo is still installed, and its uninstaller would delete Rubylight's service; uninstall Apollo in Windows Settings, then deploy again to put the service back" (Get-Thrown { Remove-Apollo }) "Apollo's uninstaller is not started while ApolloService is Rubylight's"
Assert-Equal '' (@(Get-RubylightMissingPart) -join ', ') 'so Rubylight keeps its service'

Reset-Fakes; $script:InstalledVersion = '7.8.5'
Assert-Equal 'Absent' (Remove-Apollo) "Rubylight's own ApolloService is not removed"
Assert-Equal 0 (Count-Calls 'stop*') 'and not even stopped'

Reset-Fakes; Set-ApolloBeside; $script:ApolloInstalled = $false
Assert-Equal 'Removed' (Remove-Apollo) "Apollo's leftover service is Removed"
Assert-Equal 'stop-service ApolloService|sc delete ApolloService' ($script:Calls -join '|') 'it is stopped, then deleted'

# The rule, tried over every case: a service is deleted, by the step or by
# Apollo's uninstaller, only when Windows names its program and that is not
# Rubylight's. Each case is what the reads before and after that uninstaller say,
# with Apollo installed or not.
$cases = 0; $broken = @()
foreach ($installed in $true, $false) {
    foreach ($before in 'none', "Apollo's", "Rubylight's", 'unnamed', 'fails') {
        foreach ($after in 'none', "Apollo's", "Rubylight's", 'unnamed', 'fails') {
            Reset-Fakes; $script:InstalledVersion = '7.8.5'; $script:RubylightService = 'RubylightService'; $script:ApolloInstalled = $installed
            $script:ServiceReads = [Collections.Generic.Queue[string]]::new([string[]]($before, $after))
            $goesOn = $before -in 'none', "Apollo's"
            $want = @(
                if ($goesOn -and $installed) { 'winget-uninstall ClassicOldSong.Apollo' }
                if ($goesOn -and $after -eq "Apollo's") { 'stop-service ApolloService'; 'sc delete ApolloService' }
                if ($before -in 'unnamed', 'fails' -or ($before -eq "Rubylight's" -and $installed) -or ($goesOn -and $after -in 'unnamed', 'fails')) { 'failed' }
            ) -join '|'
            $failed = (Get-Thrown { Remove-Apollo }) -ne '(nothing thrown)'
            $got = @($script:Calls; if ($failed) { 'failed' }) -join '|'
            if ($got -ne $want) { $broken += "Apollo installed $installed, service $before then ${after}: wanted $want; got $got" }
            $cases++
        }
    }
}
Assert-Equal '' "$($broken | Select-Object -First 1)" "no service but one known not to be Rubylight's is deleted, in each of $cases cases"
Assert-Equal 50 $cases 'and every pair of reads was tried'

# --- both steps, as the deploy runs them -----------------------------------
$MachinePackages = @(); $UnwantedPackages = @()
function Install-LogiOptionsPlus { 'Present' }
function Remove-VSCodeLeftovers { param($Scope) 'Absent' }
function Invoke-BothSteps {
    $script:Changed = 0; $script:Warnings = [Collections.Generic.List[string]]::new(); $script:Failures = [Collections.Generic.List[string]]::new()
    Invoke-MachinePhase
    $script:Failures -join ' | '
}

Reset-Fakes; Set-ApolloBeside; $script:Parts = $script:AllParts[0, 2, 3]; $script:InstallerExit = 1
Assert-Equal 'Rubylight : the installer exited with code 1; Rubylight has no virtual display driver | Apollo : Rubylight has no virtual display driver, so Apollo is left in place' (Invoke-BothSteps) 'a repair that failed with a part missing leaves Apollo in place'
Assert-Equal 'True, 0' "$script:ApolloInstalled, $((Count-Calls 'stop*') + (Count-Calls 'sc*'))" 'still installed, its service untouched'

# The owner's choice: every part that streams is there, so Apollo can go.
Reset-Fakes; Set-ApolloBeside; $script:InstalledVersion = '7.0.2'; $script:InstallerExit = 1
Assert-Equal 'Rubylight : the installer exited with code 1' (Invoke-BothSteps) 'an update that failed with every part there goes on to remove Apollo'
Assert-Equal 'False, ' "$script:ApolloInstalled, $(@(Get-RubylightMissingPart) -join ', ')" 'which leaves every part of Rubylight'

Reset-Fakes; Set-ApolloBeside; $script:Parts = $script:AllParts[0, 2, 3]
Assert-Equal '' (Invoke-BothSteps) 'a repair that succeeded goes on to remove Apollo'
Assert-Equal 'False, ' "$script:ApolloInstalled, $(@(Get-RubylightMissingPart) -join ', ')" 'which leaves every part of Rubylight'

Remove-Item -Path $env:TEMP -Recurse -Force

if ($script:FailedChecks -gt 0) {
    Write-Host "$script:FailedChecks failure(s)"
    exit 1
}
Write-Host 'all passed'
