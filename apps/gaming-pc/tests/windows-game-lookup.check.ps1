# Live check of the two Windows-only steps behind the FPS game picker, on a
# disposable Windows machine. It is not part of `yarn nx test gaming-pc`, which
# runs on Linux with fake process paths. Run it with PowerShell 7:
#   pwsh -NoProfile -File apps\gaming-pc\tests\windows-game-lookup.check.ps1
#   pwsh -NoProfile -File apps\gaming-pc\tests\windows-game-lookup.check.ps1 -AsSystem   # elevated; adds the SYSTEM run
#
# It checks that Win32_Process.ExecutablePath (Get-FpsProcessPath) returns a
# real path for a process this script starts, and nothing without throwing for
# the System process, a protected process and a process id that does not exist;
# and that a libraryfolders.vdf pointing at a second library makes a program in
# that library count as a game while the same program elsewhere does not.
# Everything it creates is under a temporary folder and removed at the end. It
# touches no Steam install, no registry and no scheduled task other than a
# one-shot SYSTEM task it removes again under -AsSystem.
param([switch]$AsSystem)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This check needs Windows: it reads Win32_Process through CIM.' }
. (Join-Path $PSScriptRoot '..' 'src' 'fps-summary.ps1')

$script:Failures = 0
function Assert-Check {
    param([bool]$Condition, [string]$What)
    if ($Condition) { Write-Host "ok   $What" } else { Write-Host "FAIL $What"; $script:Failures++ }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
Write-Host "running as $($identity.Name), system=$($identity.IsSystem)"

if ($AsSystem -and -not $identity.IsSystem) {
    $work = Join-Path ([IO.Path]::GetTempPath()) "game-lookup-system-$([guid]::NewGuid())"
    New-Item -ItemType Directory -Path $work | Out-Null
    $taskName = "GameLookupCheck-$([guid]::NewGuid().ToString('N'))"
    try {
        $log = Join-Path $work 'out.txt'
        $arguments = "-NoProfile -Command `"& '$PSCommandPath' *> '$log'; exit `$LASTEXITCODE`""
        $action = New-ScheduledTaskAction -Execute (Get-Process -Id $PID).Path -Argument $arguments
        Register-ScheduledTask -TaskName $taskName -Action $action `
            -Principal (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest) | Out-Null
        Start-ScheduledTask -TaskName $taskName
        $deadline = (Get-Date).AddSeconds(120)
        while ((Get-ScheduledTask -TaskName $taskName).State -ne 'Ready' -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
        $result = (Get-ScheduledTaskInfo -TaskName $taskName).LastTaskResult
        Get-Content -LiteralPath $log
        Write-Host "SYSTEM run exit code $result"
        if ($result -ne 0) { $script:Failures++ }
    }
    finally {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($script:Failures -gt 0) { Write-Host "`n$script:Failures failure(s)"; exit 1 }
    Write-Host "`nall passed"
    exit 0
}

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
    $game = Start-Process -FilePath $gameExe -ArgumentList '-t', '127.0.0.1' -WindowStyle Hidden -PassThru
    $background = Start-Process -FilePath $elsewhereExe -ArgumentList '-t', '127.0.0.1' -WindowStyle Hidden -PassThru
    $started = @($game, $background)
    Start-Sleep -Seconds 2

    $path = Get-FpsProcessPath -ProcessId $game.Id
    Assert-Check ($path -eq $gameExe) "CIM returns the started program's path ($path)"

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

    $unreadable = Get-FpsCurrentGameRoots -SteamPath (Join-Path $work 'NoSteamHere')
    Assert-Check ($unreadable -contains 'G:\') 'a missing libraryfolders.vdf still leaves the fixed roots'
}
finally {
    foreach ($process in $started) { if ($process -and -not $process.HasExited) { $process.Kill() } }
    Start-Sleep -Milliseconds 500
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) { Write-Host "`n$script:Failures failure(s)"; exit 1 }
Write-Host "`nall passed"
