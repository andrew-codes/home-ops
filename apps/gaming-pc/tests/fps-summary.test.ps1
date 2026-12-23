# Tests for src/fps-summary.ps1. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/fps-summary.test.ps1
# Plain assertions, no Pester, so the only thing it needs is PowerShell 7. It
# feeds the summariser PresentMon-shaped CSV from a StringReader with a fake
# clock, so windows are deterministic and no PresentMon or Windows is involved.

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..' 'src' 'fps-summary.ps1')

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

function Get-Sample {
    # The value of one series from a window's Prometheus text, or $null.
    param([string]$Text, [string]$Metric)
    foreach ($line in $Text -split "`n") {
        if ($line -match "^$Metric\{app=`"((?:[^`"\\]|\\.)*)`"\} (\S+)$") {
            return @{ App = $Matches[1]; Value = $Matches[2] }
        }
    }
    return $null
}

# Runs the summariser over the given lines. Every clock read advances time by
# TickMs, and the loop reads the clock once per line, so one line is TickMs.
function Invoke-Run {
    param([string[]]$Lines, [int]$WindowSeconds = 1, [int]$TickMs = 10, [double]$MinFps = 15, [scriptblock]$IsGame)
    # Without IsGame the summariser counts every process, as the tests before the game folders did.
    $extra = @{}
    if ($IsGame) { $extra.IsGame = $IsGame }

    $script:clock = 0
    $script:windows = [Collections.Generic.List[string]]::new()
    $out = Join-Path ([IO.Path]::GetTempPath()) ("fps-test-{0}.prom" -f [guid]::NewGuid())
    try {
        Invoke-FpsSummariser -Reader ([IO.StringReader]::new(($Lines -join "`n") + "`n")) `
            -OutputPath $out -WindowSeconds $WindowSeconds -MinFps $MinFps @extra `
            -Now { $script:clock += $TickMs; $script:clock } `
            -OnWindow { param($Text) $script:windows.Add($Text) }
        $file = if (Test-Path -LiteralPath $out) { [IO.File]::ReadAllText($out) } else { '<missing>' }
        return @{ Windows = $script:windows; File = $file }
    }
    finally {
        Remove-Item -LiteralPath $out, "$out.tmp" -Force -ErrorAction SilentlyContinue
    }
}

$header = 'Application,ProcessID,SwapChainAddress,PresentRuntime,SyncInterval,PresentFlags,AllowsTearing,PresentMode,FrameType,CPUStartTime,MsBetweenPresents'
function New-Row { param($App, $Ms) "$App,1,0x1,DXGI,0,0,0,Hardware: Independent Flip,Application,0,$Ms" }

# 100 lines per 1 s window (10 ms of fake clock each). A game presents 90 of
# every 100 lines at 10 ms; dwm.exe fills the rest.
$game = 'Game.exe'
$lines = @($header)
for ($i = 0; $i -lt 300; $i++) {
    if ($i % 10 -eq 0) { $lines += New-Row 'dwm.exe' '16.667' } else { $lines += New-Row $game '10.000' }
}
# One 40 ms hitch in the second window.
$lines[150] = New-Row $game '40.000'

$result = Invoke-Run -Lines $lines
Assert-Equal 3 $result.Windows.Count 'three one-second windows over 300 lines'

$first = $result.Windows[0]
$avg = Get-Sample $first 'gaming_pc_fps_average'
Assert-Equal $game $avg.App 'the presenting game is the active app, not dwm.exe'
Assert-Equal 'Game.exe' (Get-Sample $first 'gaming_pc_active_app_info').App 'active_app_info carries the app label'
Assert-Equal '1' (Get-Sample $first 'gaming_pc_active_app_info').Value 'active_app_info is 1'
# The header line is read before the first row and costs one tick of the fake
# clock, so the first window holds 99 rows, nine of them from dwm.exe.
Assert-Equal '89.00' $avg.Value 'average FPS is frames per second of the window (first window)'
Assert-Equal '10.000' (Get-Sample $first 'gaming_pc_frametime_p99_milliseconds').Value 'p99 of identical frames'
Assert-Equal '100.00' (Get-Sample $first 'gaming_pc_fps_1pct_low').Value '1% low of identical 10 ms frames is 100 FPS'

$second = $result.Windows[1]
Assert-Equal '40.000' (Get-Sample $second 'gaming_pc_frametime_max_milliseconds').Value 'the hitch shows in the window max'
$counter = (Get-Sample $first 'gaming_pc_frames_total').Value + ' ' + (Get-Sample $second 'gaming_pc_frames_total').Value
Assert-Equal '89 179' $counter 'frames_total is cumulative across windows'

# No game: only an ignored process and a slow app below the minimum FPS.
$idle = @($header)
for ($i = 0; $i -lt 200; $i++) { $idle += New-Row 'dwm.exe' '16.667' }
for ($i = 0; $i -lt 3; $i++) { $idle += New-Row 'Slow.exe' '500' }
$result = Invoke-Run -Lines $idle
Assert-Equal 2 $result.Windows.Count 'two windows over 200+ idle lines'
Assert-Equal '' $result.Windows[0] 'a window with no game is empty text'
Assert-Equal '' $result.File 'the textfile is empty (and exists) when no game is running'

# Browsers are ignored even when they present the most frames.
$browser = @($header)
for ($i = 0; $i -lt 100; $i++) { $browser += New-Row 'chrome.exe' '16.667' }
$result = Invoke-Run -Lines $browser
Assert-Equal '' $result.Windows[0] 'chrome.exe is never the active app'

# Noise: PresentMon messages, a repeated header, short rows and unparsable times.
$noisy = @('PresentMon 2.6.0', $header)
for ($i = 0; $i -lt 98; $i++) {
    $noisy += New-Row $game '10.000'
    if ($i -eq 10) { $noisy += 'warning: something'; $noisy += $header; $noisy += 'Game.exe,1'; $noisy += (New-Row $game 'NA') }
}
$result = Invoke-Run -Lines $noisy
$sample = Get-Sample $result.Windows[0] 'gaming_pc_fps_average'
Assert-Equal $game $sample.App 'noise lines do not stop the summariser'

# Label escaping.
$escaped = @($header)
for ($i = 0; $i -lt 100; $i++) { $escaped += New-Row 'we"ird\name.exe' '10.000' }
$result = Invoke-Run -Lines $escaped
Assert-Equal 'we\"ird\\name.exe' (Get-Sample $result.Windows[0] 'gaming_pc_active_app_info').App 'quotes and backslashes are escaped in the app label'

# A stream without the frame time column is an error the exporter can restart on.
$threw = $false
try { Invoke-Run -Lines @('Application,ProcessID', 'a,1') | Out-Null } catch { $threw = $true }
Assert-Equal $true $threw 'a header with no MsBetweenPresents throws'

# The exposition format: every sample line is name{labels} value, nothing else
# but comments, and the file ends with a line feed (the textfile collector
# rejects a file that does not).
$result = Invoke-Run -Lines $lines
$text = $result.Windows[0]
$bad = @($text -split "`n" | Where-Object { $_ -ne '' -and $_ -notmatch '^(#.*|[a-z0-9_]+\{app="[^"]*"\} [0-9.]+)$' })
Assert-Equal 0 $bad.Count 'every line is a comment or a well-formed sample'
Assert-Equal $true $text.EndsWith("`n") 'the text ends with a line feed'

# Game folders (HOO-568): PresentMon lists background apps that present 72 fps all
# day. Only a process whose executable is inside a game library may be named.
$vdf = @'
"libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam"
		"label"		""
		"apps"
		{
			"480"		"1"
		}
	}
	"1"
	{
		"path"		"D:\\SteamLibrary"
		"label"		""
	}
}
'@
$roots = Get-FpsGameRoots -SteamVdfText $vdf -FixedDriveLetters @('C', 'D')
Assert-Equal $true ($roots -contains 'C:\Program Files (x86)\Steam\steamapps\common\') 'steam library 0 is a game root with its backslashes unescaped'
Assert-Equal $true ($roots -contains 'D:\SteamLibrary\steamapps\common\') 'every steam library in libraryfolders.vdf is a game root'
foreach ($expected in 'G:\', 'C:\Program Files (x86)\Ubisoft\Ubisoft Game Launcher\games\', 'D:\XboxGames\', 'C:\Program Files\Epic Games\', 'C:\GOG Games\') {
    Assert-Equal $true ($roots -contains $expected) "game root $expected"
}
Assert-Equal $false (Test-FpsPathInRoots -Path 'C:\Program Files (x86)\Steam\steamwebhelper.exe' -Roots $roots) 'the steam client itself is not a game'
Assert-Equal $true (Test-FpsPathInRoots -Path 'd:\steamlibrary\STEAMAPPS\common\Dawn of War\W40k.exe' -Roots $roots) 'the match ignores case'
Assert-Equal $false (Test-FpsPathInRoots -Path 'G:\..\x' -Roots @('D:\')) 'a path outside every root is not a game'
Assert-Equal $false (Test-FpsPathInRoots -Path 'D:\SteamLibrary\steamapps\commonX\a.exe' -Roots $roots) 'a folder whose name only starts like a root is not inside it'
Assert-Equal $false (Test-FpsPathInRoots -Path 'C:\Program Files\Epic GamesEvil\a.exe' -Roots $roots) 'a sibling folder with a longer name is not a game folder'
Assert-Equal $false (Test-FpsPathInRoots -Path 'C:\Users\a\Downloads\G:\x.exe' -Roots $roots) 'a root that appears later in the path is not a prefix'
Assert-Equal $true (Test-FpsPathInRoots -Path 'D:/SteamLibrary/steamapps/common/Game/a.exe' -Roots $roots) 'forward slashes match like backslashes'
Assert-Equal $false (Test-FpsPathInRoots -Path $null -Roots $roots) 'no path is not a game'

# Process id to executable, as Win32_Process would answer; 99 is a process the lookup cannot read.
$paths = @{
    '10' = 'D:\SteamLibrary\steamapps\common\Dawn of War - Soulstorm\W40kSoulstorm.exe'
    '20' = 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application\msedgewebview2.exe'
    '30' = 'C:\Program Files\LogiOptionsPlus\logioptionsplus_agent.exe'
    '40' = 'C:\Program Files (x86)\Steam\steamapps\common\DSX\DSX.exe'
    '60' = 'D:\SteamLibrary\steamapps\common\wallpaper_engine\bin\wallpaper64.exe'
}
$resolver = New-FpsGameResolver -GetRoots { $roots } -GetProcessPath {
    param($ProcessId)
    if ($ProcessId -eq '99') { throw 'access denied' }
    $paths[[string]$ProcessId]
}
function New-PidRow { param($App, $ProcessId, $Ms) "$App,$ProcessId,0x1,DXGI,0,0,0,Hardware: Independent Flip,Application,0,$Ms" }

# One second is 1000 rows (1 ms of fake clock each): the game presents 60 frames
# at 16.667 ms beside webview2 and the Logitech agent at 72 each (13.889 ms), the
# rest being dwm.exe. Both background apps out-present the game; only the
# folder check keeps them from being named. The header costs the first window a row.
$mixed = @($header)
for ($i = 0; $i -lt 3000; $i++) {
    $slot = $i % 1000
    if ($slot -lt 72) { $mixed += New-PidRow 'msedgewebview2.exe' 20 '13.889' }
    elseif ($slot -lt 144) { $mixed += New-PidRow 'logioptionsplus_agent.exe' 30 '13.889' }
    elseif ($slot -lt 204) { $mixed += New-PidRow 'W40kSoulstorm.exe' 10 '16.667' }
    else { $mixed += New-PidRow 'dwm.exe' 50 '16.667' }
}
$result = Invoke-Run -Lines $mixed -TickMs 1 -IsGame $resolver
Assert-Equal 3 $result.Windows.Count 'three windows with a game beside background apps'
$avg = Get-Sample $result.Windows[1] 'gaming_pc_fps_average'
Assert-Equal 'W40kSoulstorm.exe' $avg.App 'the 60 fps game is named although two background apps present 72 fps'
Assert-Equal '60.00' $avg.Value 'the game rate is its own 60 fps, not a background app rate'
Assert-Equal 'W40kSoulstorm.exe' (Get-Sample $result.Windows[1] 'gaming_pc_active_app_info').App 'active_app_info names the game'

# Background apps alone, an unreadable process and an unknown process id: nothing is named.
$background = @($header)
for ($i = 0; $i -lt 300; $i++) {
    switch ($i % 4) {
        0 { $background += New-PidRow 'msedgewebview2.exe' 20 '13.889' }
        1 { $background += New-PidRow 'logioptionsplus_agent.exe' 30 '13.889' }
        2 { $background += New-PidRow 'Unreadable.exe' 99 '13.889' }
        3 { $background += New-PidRow 'DSX.exe' 40 '13.889' }
    }
    # Wallpaper Engine is installed by Steam, so its path is inside a library.
    if ($i % 4 -eq 0) { $background += New-PidRow 'wallpaper64.exe' 60 '13.889' }
}
$result = Invoke-Run -Lines $background -IsGame $resolver
Assert-Equal 3 $result.Windows.Count 'three windows of background apps'
Assert-Equal '' ($result.Windows -join '') 'background apps alone name nothing'
Assert-Equal '' $result.File 'the textfile is empty when only background apps present'

# A process id that Windows reuses for a different program is looked up again.
# The lookup answers in call order: pid 10 is first webview2, then the game, so
# a cache keyed on the process id alone would keep calling it a background app.
$script:pathAnswers = [Collections.Generic.Queue[string]]::new()
$script:pathAnswers.Enqueue($paths['20'])
$script:pathAnswers.Enqueue($paths['10'])
$resolver = New-FpsGameResolver -GetRoots { $roots } -GetProcessPath { param($ProcessId) $script:pathAnswers.Dequeue() }
$reused = @($header)
for ($i = 0; $i -lt 30; $i++) { $reused += New-PidRow 'msedgewebview2.exe' 10 '13.889' }
for ($i = 0; $i -lt 50; $i++) { $reused += New-PidRow 'W40kSoulstorm.exe' 10 '16.667' }
for ($i = 0; $i -lt 120; $i++) { $reused += New-PidRow 'dwm.exe' 50 '16.667' }
$result = Invoke-Run -Lines $reused -IsGame $resolver
Assert-Equal 'W40kSoulstorm.exe' (Get-Sample $result.Windows[0] 'gaming_pc_fps_average').App 'a reused process id is checked again for the new program'

# A lookup that fails once (the process was not queryable yet) is asked again in the next window.
$script:pathAnswers = [Collections.Generic.Queue[string]]::new()
$script:pathAnswers.Enqueue('')
$script:pathAnswers.Enqueue($paths['10'])
$retry = @($header)
for ($i = 0; $i -lt 200; $i++) { $retry += New-PidRow 'W40kSoulstorm.exe' 10 '16.667' }
$result = Invoke-Run -Lines $retry -IsGame $resolver
Assert-Equal '' $result.Windows[0] 'a failed lookup names nothing in its window'
Assert-Equal 'W40kSoulstorm.exe' (Get-Sample $result.Windows[1] 'gaming_pc_fps_average').App 'a failed lookup is retried in the next window'

# A missing, unreadable or half-written libraryfolders.vdf leaves the fixed roots and
# Steam's own library, and keeps the libraries found the last time it parsed.
$steamDir = Join-Path ([IO.Path]::GetTempPath()) "fake-steam-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path (Join-Path $steamDir 'config') | Out-Null
$vdfFile = Join-Path $steamDir 'config' 'libraryfolders.vdf'
try {
    $fallback = Get-FpsCurrentGameRoots -SteamPath $steamDir
    Assert-Equal $true ($fallback -contains 'G:\') 'a missing libraryfolders.vdf keeps the games drive root'
    Assert-Equal $true ($fallback -contains ($steamDir + '\steamapps\common\')) 'a missing libraryfolders.vdf keeps steam library 0'

    [IO.File]::WriteAllText($vdfFile, $vdf)
    $found = Get-FpsCurrentGameRoots -SteamPath $steamDir
    Assert-Equal $true ($found -contains 'D:\SteamLibrary\steamapps\common\') 'a readable libraryfolders.vdf adds its secondary library'

    [IO.File]::WriteAllText($vdfFile, '"libraryfolders" { "0" { "path" "C:\\half')
    $torn = Get-FpsCurrentGameRoots -SteamPath $steamDir
    Assert-Equal $true ($torn -contains 'D:\SteamLibrary\steamapps\common\') 'a half-written libraryfolders.vdf keeps the libraries found before'
    Assert-Equal $true ($torn -contains 'G:\') 'a half-written libraryfolders.vdf keeps the fixed roots'

    [IO.File]::WriteAllText($vdfFile, '')
    $blank = Get-FpsCurrentGameRoots -SteamPath $steamDir
    Assert-Equal $true ($blank -contains 'D:\SteamLibrary\steamapps\common\') 'a blank libraryfolders.vdf keeps the libraries found before'
}
finally { Remove-Item -LiteralPath $steamDir -Recurse -Force -ErrorAction SilentlyContinue }

# Bounded check of the eligibility rule: every pair of programs, each in one of
# five path classes presenting 0, 14, 15 or 31 frames in a 1 s window (MinFps 15),
# is run through the real summariser. The expected winner is worked out here from
# the rule alone: only an inside-library program that is not a skip-listed Steam
# tool and ran at 15 fps or more can be named, and then the one with the most frames.
$classes = @{
    inside    = 'D:\SteamLibrary\steamapps\common\Some Game\game.exe'
    outside   = 'C:\Program Files\Vendor\agent.exe'
    lookalike = 'D:\SteamLibrary\steamapps\commonX\game.exe'
    tool      = 'D:\SteamLibrary\steamapps\common\Tool\tool.exe'
    unknown   = $null
}
$counts = 0, 14, 15, 31
$boundedCases = 0
$boundedBad = [Collections.Generic.List[string]]::new()
foreach ($a in $classes.Keys) { foreach ($b in $classes.Keys) { foreach ($na in $counts) { foreach ($nb in $counts) {
    $boundedCases++
    $script:boundedPaths = @{ '1' = $classes[$a]; '2' = $classes[$b] }
    $names = @{ '1' = $(if ($a -eq 'tool') { 'DSX.exe' } else { 'ProgramA.exe' }); '2' = $(if ($b -eq 'tool') { 'wallpaper64.exe' } else { 'ProgramB.exe' }) }
    $pairResolver = New-FpsGameResolver -GetRoots { $roots } -GetProcessPath {
        param($ProcessId)
        if ($null -eq $script:boundedPaths[[string]$ProcessId]) { throw 'no path' }
        $script:boundedPaths[[string]$ProcessId]
    }
    $rows = @($header)
    for ($i = 0; $i -lt $na; $i++) { $rows += New-PidRow $names['1'] 1 '10.000' }
    for ($i = 0; $i -lt $nb; $i++) { $rows += New-PidRow $names['2'] 2 '10.000' }
    for ($i = 0; $i -lt 120; $i++) { $rows += New-PidRow 'dwm.exe' 9 '16.667' }
    $run = Invoke-Run -Lines $rows -IsGame $pairResolver
    $eligible = @()
    if ($a -eq 'inside' -and $na -ge 15) { $eligible += @{ Name = 'ProgramA.exe'; Count = $na } }
    if ($b -eq 'inside' -and $nb -ge 15) { $eligible += @{ Name = 'ProgramB.exe'; Count = $nb } }
    $best = ($eligible | ForEach-Object { $_.Count } | Measure-Object -Maximum).Maximum
    $allowed = @($eligible | Where-Object { $_.Count -eq $best } | ForEach-Object { $_.Name })
    $named = (Get-Sample $run.Windows[0] 'gaming_pc_active_app_info').App
    $ok = if ($allowed.Count -eq 0) { $run.Windows[0] -eq '' -and $run.File -eq '' } else { $allowed -contains $named }
    if (-not $ok) { $boundedBad.Add("$a/$na $b/$nb named '$named'") }
} } } }
Assert-Equal 0 $boundedBad.Count "eligibility holds for all $boundedCases pairs of path class and frame count ($($boundedBad -join '; '))"

# A header without ProcessID cannot say which process presented, so it is an error.
$threw = $false
try { Invoke-Run -Lines @('Application,MsBetweenPresents', 'a,1') | Out-Null } catch { $threw = $true }
Assert-Equal $true $threw 'a header with no ProcessID throws'

if ($script:Failures -gt 0) {
    Write-Host "`n$script:Failures failure(s)"
    exit 1
}
Write-Host "`nall passed"
