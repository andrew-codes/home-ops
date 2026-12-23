# Frame statistics for the PresentMon stream, written as Prometheus text for the
# windows_exporter textfile collector. Dot-sourced by fps-exporter.ps1 and by
# tests/fps-summary.test.ps1; it does nothing on its own.
#
# PresentMon prints one CSV row per presented frame for every process that
# presents, so the per-line work is the only cost that scales with frame rate.
# Invoke-FpsSummariser therefore keeps that work to a split, a name check and a
# list append, and does every sort and format once per window.

# Reads libraryfolders.vdf; copied beside this file by monitoring.ps1.
. (Join-Path $PSScriptRoot 'vdf.ps1')

# Processes that present frames all day but are never "the game". PresentMon is
# told to skip them (see fps-exporter.ps1) and the summariser skips them again,
# so a PresentMon that ignores --exclude still cannot name a browser as the game.
# DSX.exe and wallpaper64.exe are installed by Steam, so they live inside a game
# library and only this list keeps them out. Background apps outside every game
# library (msedgewebview2.exe, logioptionsplus_agent.exe, ...) are kept out by
# the game-folder check, not by name.
$script:FpsIgnoredApplications = @(
    'dwm.exe'
    'explorer.exe'
    'ApplicationFrameHost.exe'
    'SearchHost.exe'
    'ShellExperienceHost.exe'
    'StartMenuExperienceHost.exe'
    'TextInputHost.exe'
    'LockApp.exe'
    'chrome.exe'
    'msedge.exe'
    'firefox.exe'
    'steamwebhelper.exe'
    '1Password.exe'
    'DSX.exe'
    'wallpaper64.exe'
)

# The games drive that storage.ps1 creates; everything on it counts as a game.
$script:FpsGamesDriveLetter = 'G'

# Steam library roots from the last libraryfolders.vdf that parsed.
$script:FpsLastSteamLibraryRoots = @()

function Get-FpsSteamLibraryRoots {
    <#
    .SYNOPSIS
        The steamapps\common folder of every library in a libraryfolders.vdf.
    .DESCRIPTION
        A game's executable lives under steamapps\common; the library root also
        holds Steam's own tools, which are not games. Throws when the text is not
        a well-formed libraryfolders file; empty text has no libraries.
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$VdfText)

    if ([string]::IsNullOrWhiteSpace($VdfText)) {
        return @()
    }
    $roots = [Collections.Generic.List[string]]::new()
    foreach ($library in (Get-VdfLibraryFolders -Text $VdfText).Libraries) {
        if ($library.Path) {
            $roots.Add(($library.Path.TrimEnd('\', '/') + '\steamapps\common\'))
        }
    }
    return $roots.ToArray()
}

function Get-FpsGameRoots {
    <#
    .SYNOPSIS
        Every folder whose programs count as games, each ending in a backslash.
    .PARAMETER SteamVdfText
        Contents of Steam's config\libraryfolders.vdf, or an empty string.
    .PARAMETER FixedDriveLetters
        Letters of the fixed drives. Xbox app, Epic and GOG installs are looked
        for on each, because their installers let the owner pick the drive.
    #>
    param(
        [AllowEmptyString()][string]$SteamVdfText = '',
        [string[]]$FixedDriveLetters = @('C')
    )

    $roots = [Collections.Generic.List[string]]::new()
    # Wrapped in @() because an empty result unrolls to $null, which AddRange rejects.
    foreach ($steamRoot in @(Get-FpsSteamLibraryRoots -VdfText $SteamVdfText)) { $roots.Add($steamRoot) }
    $roots.Add("$($script:FpsGamesDriveLetter):\")
    $roots.Add('C:\Program Files (x86)\Ubisoft\Ubisoft Game Launcher\games\')
    $roots.Add('C:\Program Files\Epic Games\')
    $roots.Add('C:\Program Files (x86)\GOG Galaxy\Games\')
    foreach ($letter in $FixedDriveLetters) {
        $roots.Add("${letter}:\XboxGames\")
        $roots.Add("${letter}:\Epic Games\")
        $roots.Add("${letter}:\GOG Games\")
    }
    return @($roots | Select-Object -Unique)
}

function Test-FpsPathInRoots {
    <#
    .SYNOPSIS
        Whether a path is inside one of the roots; a missing path is not.
    #>
    param([AllowNull()][AllowEmptyString()][string]$Path, [Parameter(Mandatory = $true)][string[]]$Roots)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        return $false
    }
    $normal = $Path.Replace('/', '\')
    foreach ($root in $Roots) {
        if ($normal.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Get-FpsProcessPath {
    <#
    .SYNOPSIS
        Executable path of a process, or $null when Windows will not say.
    .DESCRIPTION
        Win32_Process.ExecutablePath is used because, unlike Get-Process, it
        answers for protected processes when run as SYSTEM.
    #>
    param([Parameter(Mandatory = $true)]$ProcessId)

    $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$([int]$ProcessId)" `
        -Property ExecutablePath -ErrorAction SilentlyContinue
    return $process.ExecutablePath
}

function Get-FpsCurrentGameRoots {
    <#
    .SYNOPSIS
        The game roots of this machine; never throws.
    .DESCRIPTION
        An unreadable or missing libraryfolders.vdf leaves the fixed roots and
        Steam's own library, so one bad file cannot stop every game being named.
    .PARAMETER SteamPath
        Steam's install folder. Empty means ask the registry, then the default.
    #>
    param([string]$SteamPath = '')

    if (-not $SteamPath) {
        $SteamPath = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam' -ErrorAction SilentlyContinue).InstallPath
    }
    if (-not $SteamPath) { $SteamPath = 'C:\Program Files (x86)\Steam' }
    # Steam rewrites this file when it exits and a read can land mid-write; the
    # libraries found last time then stay, so a game on a second library is not
    # dropped for a window.
    $vdf = ''
    try {
        $vdf = [IO.File]::ReadAllText((Join-Path $SteamPath 'config\libraryfolders.vdf'))
        # A blank or library-less file is a bad read, not a library list that emptied.
        $parsed = @(Get-FpsSteamLibraryRoots -VdfText $vdf)
        if ($parsed.Count -gt 0) { $script:FpsLastSteamLibraryRoots = $parsed }
    }
    catch { $vdf = '' }
    $drives = @()
    try {
        $drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' } |
            ForEach-Object { $_.Name.Substring(0, 1) })
    }
    catch { $drives = @() }
    # Steam's own folder is library 0 even when the file is missing or has not been written yet.
    return @(Get-FpsGameRoots -SteamVdfText $vdf -FixedDriveLetters $drives) + @($script:FpsLastSteamLibraryRoots) + ($SteamPath.TrimEnd('\') + '\steamapps\common\')
}

function New-FpsGameResolver {
    <#
    .SYNOPSIS
        Builds the process check for Invoke-FpsSummariser's IsGame parameter.
    .DESCRIPTION
        A process is a game when its executable is inside a game root. A lookup
        that throws or returns nothing (a process that already exited, one the
        caller may not query) is not a game. Roots are re-read at most once a
        minute, on a lookup, so a library added while the PC runs is picked up.
    .PARAMETER GetProcessPath
        Called with a process id; returns the executable path or $null.
    .PARAMETER GetRoots
        Returns the game roots, see Get-FpsGameRoots.
    #>
    param(
        [Parameter(Mandatory = $true)][scriptblock]$GetProcessPath,
        [Parameter(Mandatory = $true)][scriptblock]$GetRoots,
        [scriptblock]$Now = { [Environment]::TickCount64 }
    )

    $state = @{ Roots = $null; LoadedAt = 0L }
    return {
        param($ProcessId, $App)

        $tick = & $Now
        if ($null -eq $state.Roots -or ($tick - $state.LoadedAt) -ge 60000) {
            $state.Roots = [string[]](& $GetRoots)
            $state.LoadedAt = $tick
        }
        $path = $null
        try { $path = & $GetProcessPath $ProcessId } catch { $path = $null }
        return (Test-FpsPathInRoots -Path $path -Roots $state.Roots)
    }.GetNewClosure()
}

function ConvertTo-PromLabelValue {
    <#
    .SYNOPSIS
        Escapes a string for use inside a Prometheus label value.
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value)

    return $Value.Replace('\', '\\').Replace('"', '\"').Replace("`r", '').Replace("`n", '\n')
}

function Get-FpsPercentile {
    <#
    .SYNOPSIS
        Value at a percentile of an ascending-sorted array (nearest rank, floored).
    #>
    param(
        [Parameter(Mandatory = $true)][double[]]$Sorted,
        [Parameter(Mandatory = $true)][double]$Percent
    )

    $index = [Math]::Min($Sorted.Length - 1, [int][Math]::Floor($Percent / 100.0 * $Sorted.Length))
    return $Sorted[$index]
}

function Format-FpsWindow {
    <#
    .SYNOPSIS
        Turns one window of frame times into Prometheus text.
    .DESCRIPTION
        Picks the application that presented the most frames, provided it ran at
        or above MinFps for the window; that is "the current application".
        Returns an empty string when nothing qualifies, which is what makes the
        series disappear when no game is running instead of freezing at the
        last game's numbers.
    .PARAMETER Frames
        Dictionary of application name to the frame times (ms) it presented.
    .PARAMETER Totals
        Dictionary of application name to frames presented since the summariser
        started. Updated here, because it backs the frames_total counter.
    #>
    param(
        [Parameter(Mandatory = $true)]$Frames,
        [Parameter(Mandatory = $true)]$Totals,
        [Parameter(Mandatory = $true)][double]$ElapsedSeconds,
        [Parameter(Mandatory = $true)][double]$MinFps
    )

    if ($ElapsedSeconds -le 0) {
        return ''
    }

    $app = $null
    $best = 0
    foreach ($entry in $Frames.GetEnumerator()) {
        $count = $entry.Value.Count
        if ($count -gt $best -and ($count / $ElapsedSeconds) -ge $MinFps) {
            $app = $entry.Key
            $best = $count
        }
    }
    if ($null -eq $app) {
        return ''
    }

    $times = $Frames[$app].ToArray()
    [Array]::Sort($times)
    $sum = 0.0
    foreach ($time in $times) { $sum += $time }

    $p99 = Get-FpsPercentile -Sorted $times -Percent 99
    $max = $times[$times.Length - 1]
    $average = $times.Length / $ElapsedSeconds
    $low = if ($p99 -gt 0) { 1000.0 / $p99 } else { 0.0 }

    if ($Totals.ContainsKey($app)) { $Totals[$app] += $times.Length } else { $Totals[$app] = [long]$times.Length }

    $label = 'app="{0}"' -f (ConvertTo-PromLabelValue $app)
    $inv = [Globalization.CultureInfo]::InvariantCulture
    $lines = @(
        '# HELP gaming_pc_fps_average Frames presented per second by the current application, averaged over the last window.'
        '# TYPE gaming_pc_fps_average gauge'
        'gaming_pc_fps_average{0} {1}' -f "{$label}", $average.ToString('0.00', $inv)
        '# HELP gaming_pc_fps_1pct_low Frames per second at the 99th percentile frame time (the 1% low) over the last window.'
        '# TYPE gaming_pc_fps_1pct_low gauge'
        'gaming_pc_fps_1pct_low{0} {1}' -f "{$label}", $low.ToString('0.00', $inv)
        '# HELP gaming_pc_frametime_p99_milliseconds 99th percentile time between presents over the last window.'
        '# TYPE gaming_pc_frametime_p99_milliseconds gauge'
        'gaming_pc_frametime_p99_milliseconds{0} {1}' -f "{$label}", $p99.ToString('0.000', $inv)
        '# HELP gaming_pc_frametime_max_milliseconds Longest time between presents over the last window.'
        '# TYPE gaming_pc_frametime_max_milliseconds gauge'
        'gaming_pc_frametime_max_milliseconds{0} {1}' -f "{$label}", $max.ToString('0.000', $inv)
        '# HELP gaming_pc_frames_total Frames presented by the application since the summariser started.'
        '# TYPE gaming_pc_frames_total counter'
        'gaming_pc_frames_total{0} {1}' -f "{$label}", $Totals[$app]
        '# HELP gaming_pc_active_app_info The application currently presenting frames. The value is always 1.'
        '# TYPE gaming_pc_active_app_info gauge'
        'gaming_pc_active_app_info{0} 1' -f "{$label}"
    )
    return ($lines -join "`n") + "`n"
}

function Write-FpsTextfile {
    <#
    .SYNOPSIS
        Replaces the textfile collector's input atomically.
    .DESCRIPTION
        Writes a sibling temporary file and renames it over the target, so the
        collector never reads a half-written file. The temporary name does not
        end in .prom, so the collector never reads it either. A rename can fail
        while the collector has the target open; it is retried briefly, and a
        failure is returned rather than thrown because the next window writes
        the file again.
    .OUTPUTS
        $true when the file was replaced, otherwise $false.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Content
    )

    $temporary = "$Path.tmp"
    [IO.File]::WriteAllText($temporary, $Content, [Text.UTF8Encoding]::new($false))
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            [IO.File]::Move($temporary, $Path, $true)
            return $true
        }
        catch [IO.IOException] {
            Start-Sleep -Milliseconds 100
        }
    }
    Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    return $false
}

function Invoke-FpsSummariser {
    <#
    .SYNOPSIS
        Reads PresentMon CSV from a reader and writes one summary per window.
    .DESCRIPTION
        Returns when the reader reaches the end of the stream. Lines that are not
        CSV rows of the expected width (PresentMon's own messages, a header that
        repeats) are skipped. A reader that produces nothing for a while still
        gets its window flushed, because an idle desktop presents no frames and
        the file has to be emptied then too.
    .PARAMETER Reader
        PresentMon's standard output, or a StringReader in the tests.
    .PARAMETER ErrorReader
        Optional. PresentMon's standard error; lines go to OnError.
    .PARAMETER Now
        Milliseconds clock. Replaced in the tests so windows are deterministic.
    .PARAMETER OnWindow
        Called with the text of each window after it is written.
    .PARAMETER IsGame
        Called with a process id and application name the first time that pair
        presents; true counts its frames. Answers are cached for one window, so the
        per-line cost stays a dictionary lookup. The default counts every process.
    #>
    param(
        [Parameter(Mandatory = $true)][IO.TextReader]$Reader,
        [Parameter(Mandatory = $true)][string]$OutputPath,
        [int]$WindowSeconds = 30,
        [double]$MinFps = 15,
        [IO.TextReader]$ErrorReader,
        [scriptblock]$OnError = { param($Message) },
        [scriptblock]$OnWindow = { param($Text) },
        [scriptblock]$IsGame = { param($ProcessId, $App) $true },
        [scriptblock]$Now = { [Environment]::TickCount64 }
    )

    $inv = [Globalization.CultureInfo]::InvariantCulture
    $ignored = [Collections.Generic.HashSet[string]]::new(
        [string[]]$script:FpsIgnoredApplications, [StringComparer]::OrdinalIgnoreCase)
    $frames = [Collections.Generic.Dictionary[string, Collections.Generic.List[double]]]::new()
    $totals = [Collections.Generic.Dictionary[string, long]]::new()
    $isGameCache = [Collections.Generic.Dictionary[string, bool]]::new()
    $windowMs = $WindowSeconds * 1000

    $appIndex = -1
    $pidIndex = -1
    $timeIndex = -1
    $width = 0
    $windowStart = & $Now
    $lineTask = $Reader.ReadLineAsync()
    $errorTask = if ($ErrorReader) { $ErrorReader.ReadLineAsync() } else { $null }

    while ($true) {
        # A short wait, so an idle stream still reaches the flush below.
        if ($lineTask.Wait(1000)) {
            $line = $lineTask.Result
            if ($null -eq $line) {
                break
            }
            $lineTask = $Reader.ReadLineAsync()

            if ($appIndex -lt 0) {
                if ($line.StartsWith('Application,', [StringComparison]::OrdinalIgnoreCase)) {
                    $columns = $line.Split(',')
                    $width = $columns.Length
                    for ($i = 0; $i -lt $columns.Length; $i++) {
                        if ($columns[$i] -ieq 'Application') { $appIndex = $i }
                        elseif ($columns[$i] -ieq 'ProcessID') { $pidIndex = $i }
                        elseif ($columns[$i] -ieq 'MsBetweenPresents') { $timeIndex = $i }
                    }
                    if ($timeIndex -lt 0) {
                        throw 'PresentMon wrote no MsBetweenPresents column.'
                    }
                    if ($pidIndex -lt 0) {
                        throw 'PresentMon wrote no ProcessID column.'
                    }
                }
            }
            else {
                $fields = $line.Split(',')
                if ($fields.Length -eq $width) {
                    $app = $fields[$appIndex]
                    $ms = 0.0
                    $game = $false
                    if (-not $ignored.Contains($app) -and
                        [double]::TryParse($fields[$timeIndex], [Globalization.NumberStyles]::Float, $inv, [ref]$ms)) {
                        # The app name is part of the key because Windows reuses process ids.
                        $key = $fields[$pidIndex] + '|' + $app
                        if (-not $isGameCache.TryGetValue($key, [ref]$game)) {
                            $game = [bool](& $IsGame $fields[$pidIndex] $app)
                            if ($isGameCache.Count -ge 10000) { $isGameCache.Clear() }
                            $isGameCache[$key] = $game
                        }
                    }
                    if ($game) {
                        $list = $null
                        if (-not $frames.TryGetValue($app, [ref]$list)) {
                            $list = [Collections.Generic.List[double]]::new()
                            $frames[$app] = $list
                        }
                        $list.Add($ms)
                    }
                }
            }
        }

        if ($errorTask -and $errorTask.IsCompleted) {
            $message = $errorTask.Result
            if ($null -ne $message) {
                & $OnError $message
                $errorTask = $ErrorReader.ReadLineAsync()
            }
            else {
                $errorTask = $null
            }
        }

        # PowerShell variable names are case-insensitive, so this cannot be $now.
        $tick = & $Now
        if ($tick - $windowStart -ge $windowMs) {
            $text = Format-FpsWindow -Frames $frames -Totals $totals `
                -ElapsedSeconds (($tick - $windowStart) / 1000.0) -MinFps $MinFps
            [void](Write-FpsTextfile -Path $OutputPath -Content $text)
            & $OnWindow $text
            $frames.Clear()
            # A lookup that failed or a library added since may answer differently now.
            $isGameCache.Clear()
            $windowStart = $tick
        }
    }
}
