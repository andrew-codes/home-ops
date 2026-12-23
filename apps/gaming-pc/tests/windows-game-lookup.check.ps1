# Live check of what the FPS summariser does with real Windows process data, on
# a disposable Windows machine. It is not part of `yarn nx test gaming-pc`, which
# runs on Linux with fake process paths. Run it from a checkout or copy with
# PowerShell 7, as an ordinary user:
#   pwsh -NoProfile -File apps\gaming-pc\tests\windows-game-lookup.check.ps1
#
# It starts two real programs, one inside a temporary Steam library that a
# temporary libraryfolders.vdf lists and one outside it, then runs the real
# Invoke-FpsSummariser over PresentMon-shaped rows carrying their real process
# ids, with the real CIM path lookup and root discovery. It asserts on the
# Prometheus file the summariser writes: the program inside the library is the
# current application and the one outside is not. It also checks that the System
# process, a protected process and an unknown process id are looked up without
# an error and are not games.
#
# Not covered: running as SYSTEM, PresentMon and ETW. It never elevates, registers
# a task or runs anything outside the temporary folder it deletes at the end; it
# touches no Steam install and no registry.
param()

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This check needs Windows: it reads Win32_Process through CIM.' }
. (Join-Path $PSScriptRoot '..' 'src' 'fps-summary.ps1')

$script:Failures = 0
function Assert-Check {
    param([bool]$Condition, [string]$What)
    if ($Condition) { Write-Host "ok   $What" } else { Write-Host "FAIL $What"; $script:Failures++ }
}

Write-Host "running as $([Security.Principal.WindowsIdentity]::GetCurrent().Name)"

$work = Join-Path ([IO.Path]::GetTempPath()) "game-lookup-$([guid]::NewGuid())"
$started = @()
try {
    $steam = Join-Path $work 'Steam'
    $library = Join-Path $work 'SecondLibrary'
    $gameFolder = Join-Path $library 'steamapps\common\FakeGame'
    New-Item -ItemType Directory -Path (Join-Path $steam 'config'), $gameFolder | Out-Null
    $escaped = $library.Replace('\', '\\')
    [IO.File]::WriteAllText((Join-Path $steam 'config\libraryfolders.vdf'),
        "`"libraryfolders`"`n{`n`t`"0`"`n`t{`n`t`t`"path`"`t`t`"$($steam.Replace('\', '\\'))`"`n`t}`n`t`"1`"`n`t{`n`t`t`"path`"`t`t`"$escaped`"`n`t}`n}`n")

    # ping.exe is a long-running program every Windows has; the copies stand in for a game and for a background app.
    $ping = Join-Path $env:SystemRoot 'System32\PING.EXE'
    $gameExe = Join-Path $gameFolder 'FakeGame.exe'
    $elsewhereExe = Join-Path $work 'Background\FakeBackground.exe'
    New-Item -ItemType Directory -Path (Split-Path -Parent $elsewhereExe) | Out-Null
    Copy-Item -LiteralPath $ping -Destination $gameExe
    Copy-Item -LiteralPath $ping -Destination $elsewhereExe
    # ping -n 90 ends by itself after about 90 s, so an interrupted run cannot leave
    # a program running for good.
    # Each process is recorded as soon as it exists, so the finally block kills
    # the first one even when starting the second fails.
    $game = Start-Process -FilePath $gameExe -ArgumentList '-n', '90', '127.0.0.1' -WindowStyle Hidden -PassThru
    $started += $game
    $background = Start-Process -FilePath $elsewhereExe -ArgumentList '-n', '90', '127.0.0.1' -WindowStyle Hidden -PassThru
    $started += $background
    Start-Sleep -Seconds 2

    $path = Get-FpsProcessPath -ProcessId $game.Id
    Assert-Check ($path -eq $gameExe) "CIM returns the started program's path ($path)"
    $backgroundPath = Get-FpsProcessPath -ProcessId $background.Id
    Assert-Check ($backgroundPath -eq $elsewhereExe) "CIM returns the path of the program outside the library ($backgroundPath)"

    $roots = Get-FpsCurrentGameRoots -SteamPath $steam
    Assert-Check ($roots -contains ($library + '\steamapps\common\')) 'the second library in libraryfolders.vdf is a game root'
    Assert-Check ($roots -contains 'G:\') 'the games drive is a game root'

    $resolver = New-FpsGameResolver -GetProcessPath { param($ProcessId) Get-FpsProcessPath -ProcessId $ProcessId } `
        -GetRoots { Get-FpsCurrentGameRoots -SteamPath $steam }
    Assert-Check ([bool](& $resolver $game.Id 'FakeGame.exe')) 'a program inside a library is a game'
    Assert-Check (-not [bool](& $resolver $background.Id 'FakeBackground.exe')) 'the same program outside every library is not a game'

    $threw = $false
    $results = @()
    try {
        $csrss = Get-Process -Name csrss -ErrorAction SilentlyContinue | Select-Object -First 1
        foreach ($id in 0, 4, $csrss.Id, 2000000000) {
            $results += [bool](& $resolver $id 'protected.exe')
        }
    }
    catch { $threw = $true }
    Assert-Check (-not $threw) 'System, a protected process and an unknown process id do not throw'
    Assert-Check (@($results | Where-Object { $_ }).Count -eq 0) 'none of them is a game'

    # PresentMon-shaped rows: the background program presents more frames than the game.
    $header = 'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,FrameType,CPUStartTime,MsBetweenPresents'
    $rows = @($header)
    for ($i = 0; $i -lt 400; $i++) {
        $rows += "FakeBackground.exe,$($background.Id),0x1,DXGI,0,0,0,Hardware: Independent Flip,Application,0,13.889"
        if ($i % 2 -eq 0) { $rows += "FakeGame.exe,$($game.Id),0x2,DXGI,0,0,0,Hardware: Independent Flip,Application,0,16.667" }
    }
    $out = Join-Path $work 'gaming-pc-fps.prom'
    $script:clock = 0
    Invoke-FpsSummariser -Reader ([IO.StringReader]::new(($rows -join "`n") + "`n")) -OutputPath $out `
        -WindowSeconds 1 -IsGame $resolver -Now { $script:clock += 2; $script:clock } -OnWindow { param($Text) }
    $written = [IO.File]::ReadAllText($out)
    Assert-Check ($written -match 'gaming_pc_active_app_info\{app="FakeGame\.exe"\} 1') 'the file the summariser writes names the program inside the library'
    Assert-Check ($written -notmatch 'FakeBackground') 'the file never names the program outside every library'

    $unreadable = Get-FpsCurrentGameRoots -SteamPath (Join-Path $work 'NoSteamHere')
    Assert-Check ($unreadable -contains 'G:\') 'a missing libraryfolders.vdf still leaves the fixed roots'
}
finally {
    foreach ($process in $started) {
        try { if ($process -and -not $process.HasExited) { $process.Kill() } } catch { Write-Host "could not stop process $($process.Id): $($_.Exception.Message)" }
    }
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

# Cleanup is part of the check: nothing this script started may still run or exist.
Start-Sleep -Milliseconds 500
Assert-Check (@($started | Where-Object { $_ -and -not $_.HasExited }).Count -eq 0) 'every started program has exited'
Assert-Check (-not (Test-Path -LiteralPath $work)) 'the temporary folder is gone'

if ($script:Failures -gt 0) { Write-Host "`n$script:Failures failure(s)"; exit 1 }
Write-Host "`nall passed"
