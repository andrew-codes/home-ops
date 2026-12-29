# Tests for the MoonDeck Buddy removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-moondeck.test.ps1
# The intent is the owner's: MoonDeck Buddy is no longer installed on the gaming
# PC, whether the PC holds none, all or a part of it, and the deploy never waits
# for it without a limit, which is how a deploy got stuck.
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser. The files are real, in a temp
# folder. The registry is two folders behind HKCU: and HKLM: drives, and the
# process list is a fake. The paths, the uninstall entry and the program names are
# those of the real 1.11.0 setup, which was run for this. A copy in another folder
# that has no uninstall entry is outside what the removal looks for.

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
foreach ($name in 'Remove-MoonDeckBuddy', 'Invoke-Step', 'Invoke-UserPhase', '$script:MoonDeckBuddyUserKey', '$script:MoonDeckBuddyMachineKey') {
    $definition = $ast.Find({
            param($node)
            ($node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name) -or
            ($node -is [System.Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq $name)
        }, $true)
    if (-not $definition) { throw "$name not found in software.ps1" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "moondeck-test-$([guid]::NewGuid())"
# As a wildcard, "user [1]" means the folder "user 1", which belongs to someone else.
$env:LOCALAPPDATA = Join-Path $tmp 'user [1]' 'Local'
$env:APPDATA = Join-Path $tmp 'user [1]' 'Roaming'
$env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'
foreach ($hive in 'HKCU', 'HKLM') {
    New-Item -ItemType Directory -Path (Join-Path $tmp $hive) -Force | Out-Null
    New-PSDrive -Name $hive -PSProvider FileSystem -Root (Join-Path $tmp $hive) | Out-Null
}

$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$startMenu = Join-Path $env:APPDATA 'Microsoft' 'Windows' 'Start Menu' 'Programs'
$uninstall = Join-Path $tmp 'HKCU' 'Software' 'Microsoft' 'Windows' 'CurrentVersion' 'Uninstall'
$machineEntry = Join-Path $tmp 'HKLM' 'SOFTWARE' 'Microsoft' 'Windows' 'CurrentVersion' 'Uninstall' 'MoonDeckBuddy_is1'
$byHand = Join-Path $tmp 'Games'
$networkFolder = '\\nas\games\MoonDeckBuddy'
$parts = [ordered]@{
    program  = Join-Path $programs 'MoonDeckBuddy'
    menu     = Join-Path $startMenu 'MoonDeckBuddy'
    startup  = Join-Path $startMenu 'Startup' 'MoonDeckBuddy.lnk'
    download = Join-Path $env:TEMP 'gaming-pc-software' 'MoonDeckBuddy-1.11.0-win64.exe'
    entry    = Join-Path $uninstall 'MoonDeckBuddy_is1'
}
$partFiles = @{
    program  = 'unins000.exe', 'unins000.dat', 'bin/MoonDeckBuddy.exe', 'bin/MoonDeckStream.exe', 'bin/settings.json'
    menu     = , 'MoonDeckBuddy.lnk'
    startup  = , ''
    download = , ''
    entry    = , 'values'
}
# A folder that is named like the setup program.
$likeSetup = Join-Path $env:TEMP 'gaming-pc-software' 'MoonDeckBuddy-mods-win64.exe'
$othersFiles = @(
    (Join-Path $programs 'WinNUT-Client' 'WinNUT-Client.exe'),
    (Join-Path $startMenu 'Raycast.lnk'),
    (Join-Path $startMenu 'Startup' 'WinNUT-Client.lnk'),
    (Join-Path $env:TEMP 'gaming-pc-software' 'rubylight-setup-7.8.5.exe'),
    (Join-Path $env:TEMP 'gaming-pc-software' 'MoonDeckBuddy-backup.exe'),
    (Join-Path $likeSetup 'MoonDeckBuddy.exe'),
    (Join-Path $uninstall 'Steam' 'values'),
    (Join-Path $byHand 'savegame.dat'),
    (Join-Path $byHand 'bin' 'MoonDeckBuddy.exe'),
    (Join-Path $tmp 'user 1' 'Local' 'Programs' 'MoonDeckBuddy' 'bin' 'MoonDeckBuddy.exe'),
    (Join-Path $tmp 'user 1' 'Roaming' 'Microsoft' 'Windows' 'Start Menu' 'Programs' 'Startup' 'MoonDeckBuddy.lnk')
)
$ownPrograms = @(
    @{ Name = 'MoonDeckBuddy-1.11.0-win64'; Path = $parts.download }
    @{ Name = 'MoonDeckBuddy-1.11.0-win64.tmp'; Path = Join-Path $env:TEMP 'is-4K2FQ81ZTB.tmp' 'MoonDeckBuddy-1.11.0-win64.tmp' }
    @{ Name = 'MoonDeckBuddy'; Path = Join-Path $parts.program 'bin' 'MoonDeckBuddy.exe' }
    @{ Name = 'MoonDeckStream'; Path = Join-Path $parts.program 'bin' 'MoonDeckStream.exe' }
)
# Windows gives no path for a program of another user.
$othersPrograms = @(
    @{ Name = 'Steam'; Path = Join-Path $tmp 'Steam' 'steam.exe' }
    @{ Name = 'MoonDeckBuddy'; Path = Join-Path $byHand 'bin' 'MoonDeckBuddy.exe' }
    @{ Name = 'MoonDeckBuddy'; Path = Join-Path $likeSetup 'MoonDeckBuddy.exe' }
    @{ Name = 'MoonDeckBuddy-backup'; Path = Join-Path $env:TEMP 'gaming-pc-software' 'MoonDeckBuddy-backup.exe' }
    @{ Name = 'MoonDeckBuddy-1.11.0-win64.tmp'; Path = Join-Path $env:TEMP 'is-tools' 'MoonDeckBuddy-1.11.0-win64.tmp' }
    @{ Name = 'MoonDeckBuddy'; Path = Join-Path $env:TEMP 'is-4K2FQ81ZTB.tmp' 'MoonDeckBuddy.exe' }
    @{ Name = 'MoonDeckStream'; Path = $null }
)

# --- fakes -----------------------------------------------------------------
$script:Calls = [Collections.Generic.List[string]]::new()
$script:Running = @()
$script:InstallLocation = $null
$script:Obstacle = 'nothing'
$script:BusyDeletes = 0

function Add-Call {
    param([string]$Call)
    $script:Calls.Add($Call)
    # A removal without a limit would hold this test for ever, so the obstacle
    # goes away after more steps than 5 tries can take, and the case fails.
    if ($script:Calls.Count -gt 60) { $script:Obstacle = 'nothing' }
}
function Write-Log { param([string]$Message) }
function Start-Sleep { param($Seconds) Add-Call "sleep $Seconds" }
function Get-ItemProperty {
    param($LiteralPath)
    if (Test-Path -LiteralPath $LiteralPath) {
        [pscustomobject]@{
            DisplayName     = 'MoonDeckBuddy'
            InstallLocation = "$($script:InstallLocation)/"
            UninstallString = "`"$($script:InstallLocation)/unins000.exe`""
        }
    }
}
function Get-Process {
    param($Name, $ErrorAction)
    foreach ($process in $script:Running) {
        if ($Name | Where-Object { $process.Name -like $_ }) { [pscustomobject]$process }
    }
}
function Stop-Process {
    param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force)
    process {
        Add-Call "stop $($InputObject.Path)"
        if ($script:Obstacle -eq 'a program does not stop') { return }
        $script:Running = @($script:Running | Where-Object { $_.Path -ne $InputObject.Path })
    }
}
function Remove-Item {
    param([string]$LiteralPath, [switch]$Recurse, [switch]$Force)
    Add-Call "delete $LiteralPath"
    if ($LiteralPath -notlike 'HKCU:*') {
        if ($script:Obstacle -eq 'files stay without an error') { return }
        if ($script:Obstacle -eq 'files stay in use' -or $script:BusyDeletes-- -gt 0) {
            throw "The process cannot access the file '$LiteralPath' because it is being used by another process."
        }
    }
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $LiteralPath -Recurse -Force
}
# A folder on a network share that does not answer can hold whoever opens it.
function Test-Path {
    param($LiteralPath)
    if ($LiteralPath -like "$networkFolder*") { Add-Call "open $LiteralPath" }
    Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath
}
function Get-ChildItem {
    param($LiteralPath, [switch]$File)
    if ($LiteralPath -like "$networkFolder*") { Add-Call "open $LiteralPath"; return }
    Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $LiteralPath -File:$File
}
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru) Add-Call "start $FilePath" }
function Invoke-RestMethod { param($Uri, $Headers) Add-Call "download $Uri"; throw 'no network in this test' }
function Invoke-WebRequest { param($Uri, $OutFile, $Headers) Add-Call "download $Uri"; throw 'no network in this test' }

function New-TestFile {
    param([string]$Path)
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, '')
}
function Set-PcState {
    param([string[]]$Present, [string]$Obstacle = 'nothing', [string]$Install = 'its own folder')
    foreach ($path in @($parts.Values) + @($machineEntry, $byHand)) {
        if ([IO.Directory]::Exists($path)) { [IO.Directory]::Delete($path, $true) } elseif ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
    }
    foreach ($part in $Present | Where-Object { $_ -ne 'running' }) {
        foreach ($file in $partFiles[$part]) { New-TestFile $(if ($file) { Join-Path $parts[$part] $file } else { $parts[$part] }) }
    }
    foreach ($path in $othersFiles) { New-TestFile $path }
    if ($Install -eq 'for all users') { New-TestFile (Join-Path $machineEntry 'values') }
    $script:InstallLocation = switch ($Install) { 'in another folder' { $byHand } 'on the network' { $networkFolder } default { $parts.program } }
    $script:Running = @($othersPrograms; if ($Present -contains 'running') { $ownPrograms })
    $script:Obstacle = $Obstacle
    $script:BusyDeletes = if ($Obstacle -eq 'files are in use at first') { 2 } else { 0 }
    $script:Calls.Clear()
}
function Get-LeftOver {
    foreach ($part in $parts.Keys) { if ([IO.Path]::Exists($parts[$part])) { $part } }
    foreach ($process in $script:Running) { if ($process -in $ownPrograms) { "running $($process.Path)" } }
}

try {
    # --- every starting state, with everything that can be in the way ---------------
    $names = @($parts.Keys) + 'running'
    $wrong = [Collections.Generic.List[string]]::new()
    $cases = 0
    $settings = @(
        foreach ($obstacle in 'nothing', 'files are in use at first', 'files stay in use', 'files stay without an error', 'a program does not stop') { @{ Obstacle = $obstacle } }
        foreach ($install in 'in another folder', 'on the network', 'for all users') { @{ Install = $install } }
    )
    foreach ($setting in $settings) {
        for ($bits = 0; $bits -lt (1 -shl $names.Count); $bits++) {
            $present = @(for ($i = 0; $i -lt $names.Count; $i++) { if ($bits -band (1 -shl $i)) { $names[$i] } })
            # The entry is what says that there is an install in another folder.
            $elsewhere = $setting.ContainsKey('Install')
            if ($elsewhere -and $setting.Install -ne 'for all users' -and $present -notcontains 'entry') { continue }
            Set-PcState -Present $present @setting
            $cases++
            $files = @($present | Where-Object { $_ -notin 'entry', 'running' })
            $stuck = ($setting.Obstacle -like 'files stay*' -and $files) -or ($setting.Obstacle -eq 'a program does not stop' -and $present -contains 'running')
            $expected = if ($stuck -or $elsewhere) { 'failed' } elseif ($present) { 'Removed' } else { 'Absent' }

            $message = ''
            $outcome = try { Remove-MoonDeckBuddy } catch { $message = $_.Exception.Message; 'failed' }
            $left = @(Get-LeftOver)
            $tries = @($script:Calls | Where-Object { $_ -like 'sleep *' }).Count + 1
            $problems = @(
                if ($outcome -ne $expected) { "reported $outcome, not $expected ($message)" }
                if ($expected -eq 'Absent' -and $script:Calls.Count -gt 0) { "changed a clean PC: $($script:Calls -join ', ')" }
                if (-not $stuck) { foreach ($part in $left) { if ($part -ne 'entry' -or -not $elsewhere -or $setting.Install -eq 'for all users') { "left $part" } } }
                if ($stuck -and $message -notlike '*still there after 5 attempts*') { "failed without saying what is still there ($message)" }
                if ($stuck -and $present -contains 'entry' -and $left -notcontains 'entry') { 'deleted the entry of a MoonDeck Buddy that is still there' }
                if ($elsewhere -and $message -notlike "*$(if ($setting.Install -eq 'for all users') { 'for all users' } else { "in $script:InstallLocation" })*") { "did not say where it is installed ($message)" }
                if ($elsewhere -and $setting.Install -ne 'for all users' -and $left -notcontains 'entry') { 'deleted the entry of an install in another folder' }
                if ($tries -gt 5 -or $script:Calls.Count -gt 60) { "tried $tries times with $($script:Calls.Count) steps" }
                foreach ($path in $othersFiles) { if (-not [IO.File]::Exists($path)) { "deleted $path" } }
                foreach ($process in $othersPrograms) { if ($process -notin $script:Running) { "stopped $($process.Name) of $($process.Path)" } }
                foreach ($call in $script:Calls) { if ($call -like 'start *' -or $call -like 'open *') { $call } }
            )
            if ($problems) { $wrong.Add("[$($present -join ' ')] $($setting.Values): $($problems -join '; ')") }
        }
    }
    Assert-Equal '' ($wrong -join "`n            ") "in all $cases cases it is gone, or the step fails and says what is left, within 5 tries, and it touches nothing of others"

    # --- the user phase the deploy runs -----------------------------------------------------
    $StorePackages = @(); $UserWingetPackages = @()
    function Remove-DiscordLeftovers { 'Absent' }
    function Remove-VSCodeLeftovers { param($Scope) 'Absent' }
    $script:Warnings = [Collections.Generic.List[string]]::new()
    $script:Failures = [Collections.Generic.List[string]]::new()
    foreach ($run in @(@{ Name = 'the first deploy'; Changed = 1 }, @{ Name = 'the next deploy'; Changed = 0 })) {
        if ($run.Changed) { Set-PcState -Present ($names) }
        $script:Changed = 0
        Invoke-UserPhase
        Assert-Equal '' ($script:Failures -join '; ') "$($run.Name) has no failure"
        Assert-Equal $run.Changed $script:Changed "$($run.Name) reports $($run.Changed) change(s)"
        Assert-Equal '' (@(Get-LeftOver) -join ', ') "$($run.Name) leaves no MoonDeck Buddy"
        Assert-Equal '' (@($script:Calls | Where-Object { $_ -like 'download *' }) -join ', ') "$($run.Name) downloads nothing"
    }
}
finally {
    Remove-PSDrive -Name HKCU, HKLM -Force
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:FailedChecks -gt 0) {
    Write-Host "$script:FailedChecks failure(s)"
    exit 1
}
Write-Host 'all passed'
