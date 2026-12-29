# Tests for the MoonDeck Buddy removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-moondeck.test.ps1
# The intent is the owner's: MoonDeck Buddy is no longer installed on the gaming
# PC, whether the PC holds none, all or a part of it, and the deploy never waits
# for it without a limit, which is how a deploy got stuck.
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser. The files are real, in a temp
# folder. The registry is two folders behind HKCU: and HKLM: drives, and the
# process list is a fake. The paths, the uninstall entry and the program names are
# those of the real 1.11.0 setup, which was run for this.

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
$env:LOCALAPPDATA = Join-Path $tmp 'Local'
$env:APPDATA = Join-Path $tmp 'Roaming'
$env:TEMP = Join-Path $tmp 'Local' 'Temp'
foreach ($hive in 'HKCU', 'HKLM') {
    New-Item -ItemType Directory -Path (Join-Path $tmp $hive) -Force | Out-Null
    New-PSDrive -Name $hive -PSProvider FileSystem -Root (Join-Path $tmp $hive) | Out-Null
}

$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$startMenu = Join-Path $env:APPDATA 'Microsoft' 'Windows' 'Start Menu' 'Programs'
$uninstall = Join-Path $tmp 'HKCU' 'Software' 'Microsoft' 'Windows' 'CurrentVersion' 'Uninstall'
$machineEntry = Join-Path $tmp 'HKLM' 'SOFTWARE' 'Microsoft' 'Windows' 'CurrentVersion' 'Uninstall' 'MoonDeckBuddy_is1'
$byHand = Join-Path $tmp 'Games'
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
$othersFiles = @(
    (Join-Path $programs 'WinNUT-Client' 'WinNUT-Client.exe'),
    (Join-Path $startMenu 'Raycast.lnk'),
    (Join-Path $startMenu 'Startup' 'WinNUT-Client.lnk'),
    (Join-Path $env:TEMP 'gaming-pc-software' 'rubylight-setup-7.8.5.exe'),
    (Join-Path $uninstall 'Steam' 'values'),
    (Join-Path $byHand 'savegame.dat')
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
        if ($Name | Where-Object { $process -like $_ }) { [pscustomobject]@{ Name = $process } }
    }
}
function Stop-Process {
    param([Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force)
    process {
        Add-Call "stop $($InputObject.Name)"
        if ($script:Obstacle -eq 'a program does not stop') { return }
        $script:Running = @($script:Running | Where-Object { $_ -ne $InputObject.Name })
    }
}
function Remove-Item {
    param([Parameter(ValueFromPipeline = $true)]$InputObject, [string]$LiteralPath, [switch]$Recurse, [switch]$Force)
    process {
        $path = if ($LiteralPath) { $LiteralPath } else { $InputObject.FullName }
        Add-Call "delete $path"
        if ($InputObject -and $script:Obstacle -eq 'files stay without an error') { return }
        if ($InputObject -and ($script:Obstacle -eq 'files stay in use' -or $script:BusyDeletes-- -gt 0)) {
            throw "The process cannot access the file '$path' because it is being used by another process."
        }
        Microsoft.PowerShell.Management\Remove-Item -LiteralPath $path -Recurse -Force
    }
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
    switch ($Install) {
        'another folder' { foreach ($file in $partFiles.program) { New-TestFile (Join-Path $byHand $file) } }
        'another folder, without its main program' { New-TestFile (Join-Path $byHand 'bin' 'MoonDeckStream.exe') }
        'all users' { New-TestFile (Join-Path $machineEntry 'values') }
    }
    $script:InstallLocation = if ($Install -like 'another folder*') { $byHand } else { $parts.program }
    $script:Running = @('Steam'; if ($Present -contains 'running') { 'MoonDeckBuddy-1.11.0-win64', 'MoonDeckBuddy-1.11.0-win64.tmp', 'MoonDeckBuddy', 'MoonDeckStream' })
    $script:Obstacle = $Obstacle
    $script:BusyDeletes = if ($Obstacle -eq 'files are in use at first') { 2 } else { 0 }
    $script:Calls.Clear()
}
function Get-LeftOver {
    foreach ($part in $parts.Keys) { if ([IO.Path]::Exists($parts[$part])) { $part } }
    foreach ($process in $script:Running) { if ($process -ne 'Steam') { "running $process" } }
}

try {
    # --- every starting state, with everything that can be in the way ---------------
    $names = @($parts.Keys) + 'running'
    $wrong = [Collections.Generic.List[string]]::new()
    $cases = 0
    $settings = @(
        foreach ($obstacle in 'nothing', 'files are in use at first', 'files stay in use', 'files stay without an error', 'a program does not stop') { @{ Obstacle = $obstacle } }
        foreach ($install in 'another folder', 'another folder, without its main program', 'all users') { @{ Install = $install } }
    )
    foreach ($setting in $settings) {
        for ($bits = 0; $bits -lt (1 -shl $names.Count); $bits++) {
            $present = @(for ($i = 0; $i -lt $names.Count; $i++) { if ($bits -band (1 -shl $i)) { $names[$i] } })
            Set-PcState -Present $present @setting
            $cases++
            $files = @($present | Where-Object { $_ -notin 'entry', 'running' })
            $stuck = ($setting.Obstacle -like 'files stay*' -and $files) -or ($setting.Obstacle -eq 'a program does not stop' -and $present -contains 'running')
            $elsewhere = ($setting.Install -like 'another folder*' -and $present -contains 'entry') -or $setting.Install -eq 'all users'
            $expected = if ($stuck -or $elsewhere) { 'failed' } elseif ($present) { 'Removed' } else { 'Absent' }

            $message = ''
            $outcome = try { Remove-MoonDeckBuddy } catch { $message = $_.Exception.Message; 'failed' }
            $left = @(Get-LeftOver)
            $tries = @($script:Calls | Where-Object { $_ -like 'sleep *' }).Count + 1
            $problems = @(
                if ($outcome -ne $expected) { "reported $outcome, not $expected ($message)" }
                if ($expected -eq 'Absent' -and $script:Calls.Count -gt 0) { "changed a clean PC: $($script:Calls -join ', ')" }
                if (-not $stuck) { foreach ($part in $left) { if ($part -ne 'entry' -or -not $elsewhere) { "left $part" } } }
                if ($stuck -and $message -notlike '*still there after 5 attempts*') { "failed without saying what is still there ($message)" }
                if ($stuck -and $present -contains 'entry' -and $left -notcontains 'entry') { 'deleted the entry of a MoonDeck Buddy that is still there' }
                if ($elsewhere -and $message -notlike "*$(if ($setting.Install -eq 'all users') { 'for all users' } else { $byHand })*") { "did not say where it is installed ($message)" }
                if ($elsewhere -and $setting.Install -ne 'all users' -and $left -notcontains 'entry') { 'deleted the entry of an install in another folder' }
                if ($tries -gt 5 -or $script:Calls.Count -gt 60) { "tried $tries times with $($script:Calls.Count) steps" }
                foreach ($path in $othersFiles) { if (-not [IO.File]::Exists($path)) { "deleted $path" } }
                if ($script:Running -notcontains 'Steam') { 'stopped Steam' }
                foreach ($call in $script:Calls) { if ($call -like 'start *') { $call } }
            )
            if ($problems) { $wrong.Add("[$($present -join ' ')] $($setting.Values): $($problems -join '; ')") }
        }
    }
    Assert-Equal '' ($wrong -join "`n            ") "in all $cases cases it is gone, or the step fails and says what is left, within 5 tries and without starting a program"

    # --- after someone removed the install the step reported --------------------------
    Set-PcState -Present 'entry' -Install 'another folder'
    foreach ($file in $partFiles.program) { Microsoft.PowerShell.Management\Remove-Item -LiteralPath (Join-Path $byHand $file) }
    Assert-Equal 'Removed' (Remove-MoonDeckBuddy) 'an entry whose programs are gone is deleted'
    Assert-Equal 'Absent' (Remove-MoonDeckBuddy) 'and the next deploy finds nothing'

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
