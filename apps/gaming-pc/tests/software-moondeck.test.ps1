# Tests for the MoonDeck Buddy removal in src/software.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/software-moondeck.test.ps1
# The intent is the owner's: MoonDeck Buddy is no longer installed on the gaming
# PC, whether the PC holds none, all or a part of it, and the deploy never waits
# for it without a limit, which is how a deploy got stuck.
# software.ps1 acts on the machine when it is dot-sourced, so the functions are
# lifted out of it with the PowerShell parser. The files are real, in a temp
# folder. The registry is a folder behind an HKCU: drive, and the process list and
# most uninstallers are fakes. The paths, the uninstall entry and what the
# uninstaller does are those of the real 1.11.0 setup, which was run for this.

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
foreach ($name in 'ConvertTo-SilentUninstallCommand', 'Remove-MoonDeckBuddy', 'Invoke-Step', 'Invoke-UserPhase', '$script:MoonDeckBuddyUninstallKey') {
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
New-Item -ItemType Directory -Path (Join-Path $tmp 'hkcu') -Force | Out-Null
if (Get-PSDrive -Name HKCU -ErrorAction SilentlyContinue) { Remove-PSDrive -Name HKCU -Force }
New-PSDrive -Name HKCU -PSProvider FileSystem -Root (Join-Path $tmp 'hkcu') | Out-Null

$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$startMenu = Join-Path $env:APPDATA 'Microsoft' 'Windows' 'Start Menu' 'Programs'
$uninstall = Join-Path $tmp 'hkcu' 'Software' 'Microsoft' 'Windows' 'CurrentVersion' 'Uninstall'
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
    (Join-Path $uninstall 'Steam' 'values')
)

# --- fakes -----------------------------------------------------------------
$script:Calls = [Collections.Generic.List[string]]::new()
$script:Running = @()
$script:InstallLocation = $null
$script:Uninstaller = 'works'
$script:FailedDeletes = 0

function Write-Log { param([string]$Message) }
function Start-Sleep { param($Seconds) }
function Get-ItemProperty {
    param($Path, $ErrorAction)
    if (Test-Path -LiteralPath $Path) {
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
        $script:Calls.Add("stop $($InputObject.Name)")
        $script:Running = @($script:Running | Where-Object { $_ -ne $InputObject.Name })
    }
}
function Remove-Item {
    param([Parameter(ValueFromPipeline = $true)]$InputObject, [string]$LiteralPath, [switch]$Recurse, [switch]$Force)
    process {
        $path = if ($LiteralPath) { $LiteralPath } else { $InputObject.FullName }
        $script:Calls.Add("delete $path")
        if ($script:FailedDeletes -gt 0) {
            $script:FailedDeletes--
            throw "The process cannot access the file '$path' because it is being used by another process."
        }
        Microsoft.PowerShell.Management\Remove-Item -LiteralPath $path -Recurse -Force
    }
}
function Start-Process {
    param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
    $script:Calls.Add("start $FilePath $ArgumentList")
    if ($Wait) { $script:Calls.Add('wait without a limit') }
    if ($script:Uninstaller -eq 'cannot start') { throw 'The specified executable is not a valid application for this OS platform.' }
    if ($script:Uninstaller -eq 'real program') {
        $script:Started = Microsoft.PowerShell.Management\Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -PassThru
        return $script:Started
    }
    if ($script:Uninstaller -eq 'works') {
        foreach ($path in $script:InstallLocation, $parts.menu, $parts.startup, $parts.entry) {
            if (Test-Path -LiteralPath $path) { Microsoft.PowerShell.Management\Remove-Item -LiteralPath $path -Recurse -Force }
        }
    }
    $process = [pscustomobject]@{ ExitCode = if ($script:Uninstaller -eq 'works') { 0 } else { 1 }; Ends = $script:Uninstaller -ne 'never ends' }
    $process | Add-Member ScriptMethod WaitForExit {
        param($Milliseconds)
        if (-not ($Milliseconds -gt 0)) { $script:Calls.Add('wait without a limit') }
        $this.Ends
    }
    $process | Add-Member ScriptMethod Kill { param($Tree) $script:Calls.Add("kill tree=$Tree") }
    $process
}
function Invoke-RestMethod { param($Uri, $Headers) $script:Calls.Add("download $Uri"); throw 'no network in this test' }
function Invoke-WebRequest { param($Uri, $OutFile, $Headers) $script:Calls.Add("download $Uri"); throw 'no network in this test' }

function Set-PcState {
    param([string[]]$Present, [string]$Uninstaller = 'works', [string]$InstallLocation = $parts.program)
    foreach ($path in $parts.Values) {
        if (Test-Path -LiteralPath $path) { Microsoft.PowerShell.Management\Remove-Item -LiteralPath $path -Recurse -Force }
    }
    foreach ($part in $Present | Where-Object { $_ -ne 'running' }) {
        foreach ($file in $partFiles[$part]) {
            $path = if ($file) { Join-Path $parts[$part] $file } else { $parts[$part] }
            New-Item -ItemType File -Path $path -Force | Out-Null
        }
    }
    foreach ($path in $othersFiles) { New-Item -ItemType File -Path $path -Force | Out-Null }
    $script:Running = @('Steam'; if ($Present -contains 'running') { 'MoonDeckBuddy-1.11.0-win64', 'MoonDeckBuddy-1.11.0-win64.tmp', 'MoonDeckBuddy', 'MoonDeckStream' })
    $script:InstallLocation = $InstallLocation
    $script:Uninstaller = $Uninstaller
    $script:FailedDeletes = 0
    $script:Calls.Clear()
}
function Get-LeftOver {
    foreach ($part in $parts.Keys) { if (Test-Path -LiteralPath $parts[$part]) { $part } }
    foreach ($process in $script:Running) { if ($process -ne 'Steam') { "running $process" } }
}

try {
    # --- every starting state, with every way the uninstaller can end ------------
    $names = @($parts.Keys) + 'running'
    $wrong = [Collections.Generic.List[string]]::new()
    $cases = 0
    foreach ($uninstaller in 'works', 'removes nothing', 'cannot start', 'never ends') {
        for ($bits = 0; $bits -lt (1 -shl $names.Count); $bits++) {
            $present = @(for ($i = 0; $i -lt $names.Count; $i++) { if ($bits -band (1 -shl $i)) { $names[$i] } })
            Set-PcState -Present $present -Uninstaller $uninstaller
            $cases++
            $outcome = try { Remove-MoonDeckBuddy } catch { "failed: $($_.Exception.Message)" }
            $problems = @(
                if ($outcome -ne $(if ($present.Count -gt 0) { 'Removed' } else { 'Absent' })) { "reported $outcome" }
                if ($present.Count -eq 0 -and $script:Calls.Count -gt 0) { "changed a clean PC: $($script:Calls -join ', ')" }
                foreach ($left in Get-LeftOver) { "left $left" }
                foreach ($path in $othersFiles) { if (-not (Test-Path -LiteralPath $path)) { "deleted $path" } }
                if ($script:Running -notcontains 'Steam') { 'stopped Steam' }
                if ($script:Calls -contains 'wait without a limit') { 'waited without a limit' }
                if ($uninstaller -eq 'never ends' -and $present -contains 'entry' -and $script:Calls -notcontains 'kill tree=True') { 'left the uninstaller running' }
            )
            if ($problems) { $wrong.Add("[$($present -join ' ')] uninstaller $uninstaller`: $($problems -join '; ')") }
        }
    }
    Assert-Equal '' ($wrong -join "`n            ") "nothing is left in any of $cases cases, and only a clean PC reports Absent"

    # --- the uninstaller ----------------------------------------------------------
    Set-PcState -Present ($names)
    $null = Remove-MoonDeckBuddy
    Assert-Equal "start $($parts.program)/unins000.exe /VERYSILENT /NORESTART /SUPPRESSMSGBOXES" (@($script:Calls | Where-Object { $_ -like 'start *' }) -join '|') 'the uninstaller runs once, without a window'

    Set-PcState -Present ($names) -Uninstaller 'real program'
    Set-Content -LiteralPath "$($parts.program)/unins000.exe" "#!/bin/sh`nwhile :; do sleep 1; done"
    chmod +x "$($parts.program)/unins000.exe"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Assert-Equal 'Removed' (Remove-MoonDeckBuddy -UninstallerSeconds 1) 'an uninstaller that never ends does not stop the removal'
    Assert-Equal $true ($clock.Elapsed.TotalSeconds -lt 30) 'and the removal goes on after its limit'
    Assert-Equal $true ($script:Started.WaitForExit(5000)) 'and that uninstaller is stopped'
    Assert-Equal '' (@(Get-LeftOver) -join ', ') 'and nothing is left'

    # --- files a program still holds -------------------------------------------------
    Set-PcState -Present ($names) -Uninstaller 'removes nothing'; $script:FailedDeletes = 2
    Assert-Equal 'Removed' (Remove-MoonDeckBuddy) 'a file that is in use at first is deleted when it is free'
    Assert-Equal '' (@(Get-LeftOver) -join ', ') 'and nothing is left then'
    Set-PcState -Present ($names) -Uninstaller 'removes nothing'; $script:FailedDeletes = [int]::MaxValue
    $message = try { Remove-MoonDeckBuddy } catch { $_.Exception.Message }
    Assert-Equal $true ($message -like '*being used by another process*') 'a file that stays in use fails the step instead of holding it'

    # --- installed by hand in another folder ---------------------------------------------
    $byHand = Join-Path $tmp 'Games' 'MoonDeckBuddy'
    foreach ($file in $partFiles.program) { New-Item -ItemType File -Path (Join-Path $byHand $file) -Force | Out-Null }
    Set-PcState -Present 'entry', 'startup' -Uninstaller 'removes nothing' -InstallLocation $byHand
    $message = try { Remove-MoonDeckBuddy } catch { $_.Exception.Message }
    Assert-Equal $true ($message -like "*$byHand*") 'an install the uninstaller leaves in another folder fails the step, which names the folder'
    Assert-Equal 'entry' (@(Get-LeftOver) -join ', ') 'its entry stays, so that the next deploy finds it, and it no longer starts by itself'
    $script:Uninstaller = 'works'
    Assert-Equal 'Removed' (Remove-MoonDeckBuddy) 'an uninstaller that works removes it from another folder'
    Assert-Equal $false (Test-Path -LiteralPath $byHand) 'and that folder is gone'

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
    if ($script:Started -and -not $script:Started.HasExited) { $script:Started.Kill($true) }
    Remove-PSDrive -Name HKCU -Force
    Microsoft.PowerShell.Management\Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:FailedChecks -gt 0) {
    Write-Host "$script:FailedChecks failure(s)"
    exit 1
}
Write-Host 'all passed'
