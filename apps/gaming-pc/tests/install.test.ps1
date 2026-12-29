# Tests for whose scripts developer/tools holds, the deploy's or the release's, and for the one update at a time
# that changes them, the NVIDIA driver and DXL. Run with (scripts/test.sh says what the variable is for):
#   DOTNET_MultiCoreJitMinNumCpus=7FFFFFFF pwsh -NoProfile -File apps/gaming-pc/tests/install.test.ps1
#
# The ask: a deploy runs the scripts from the checkout it was started from, and the nightly Update-Gaming-PC
# task still installs the latest release on its own schedule. The two can run at the same time, so only one of
# them changes the scripts in use, the driver or DXL at a time. Windows can begin a start of DXL that they ask for
# at any later moment: it waits until neither runs, and runs the script of the checkout that asked for it. A deploy
# that fails leaves the nightly task working, and the next night finishes the change of DXL's start that such a deploy
# did not get to. A night that is cut off is made good by the next one, and a deploy leaves a task alone that is right
# already. Neither goes on when Windows does not say what runs or does not stop DXL, and only the DXL in
# developer/tools is stopped.
$ErrorActionPreference = 'Stop'
# A runner is in UTC, where midnight never moves. This zone has an offset and summer time, as the PC's has, and each
# pwsh that a test starts takes it from here.
$env:TZ = 'America/Los_Angeles'
[TimeZoneInfo]::ClearCachedData()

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

$src = (Resolve-Path (Join-Path $PSScriptRoot '..' 'src')).Path
$fakes = Join-Path $PSScriptRoot 'helpers' 'windows-install-fakes.ps1'
$pwsh = (Get-Process -Id $PID).Path
$work = Join-Path ([IO.Path]::GetTempPath()) "install-test-$([guid]::NewGuid())"
$before = Join-Path $work 'before'
$after = Join-Path $work 'after'

# The files that are in only one of the two folders or differ between them, without what the scripts write beside
# themselves: their log, the update lock and the unpacked release of a night that was cut off.
function Get-ChangedFile([string]$Expected, [string]$Actual, [string]$Filter = '*') {
    $listings = foreach ($folder in $Expected, $Actual) {
        , @(Get-ChildItem -LiteralPath $folder -Recurse -File -Filter $Filter | Where-Object Name -NotIn 'log.txt', 'update.lock' | ForEach-Object {
                [pscustomobject]@{ Path = [IO.Path]::GetRelativePath($folder, $_.FullName); Hash = (Get-FileHash -LiteralPath $_.FullName).Hash }
            } | Where-Object Path -NotMatch '^tmp[\\/]')
    }
    @(Compare-Object $listings[0] $listings[1] -Property Path, Hash | ForEach-Object Path | Sort-Object -Unique)
}
# The PC when the deploy has made its own copy of src/ and downloaded gsync.exe: with what an earlier deploy and the
# nightly runs after it left and the saved copy of a deploy that was cut off, or rebuilt, with nothing else in
# developer/tools and no scheduled task.
function New-Pc([string]$Name, [switch]$Rebuilt) {
    $pc = New-Item -ItemType Directory -Path (Join-Path $work $Name)
    $tools = Join-Path $pc 'tools'
    $tasks = @{}
    if ($Rebuilt) {
        Copy-Item -LiteralPath (Join-Path $before 'gsync.exe') -Destination (New-Item -ItemType Directory -Path $tools).FullName
        Set-Content -LiteralPath (Join-Path $pc 'tasks.json.no-dxl-runs') -Value $null
    }
    else {
        Copy-Item -LiteralPath $before -Destination $tools -Recurse
        Copy-Item -LiteralPath $src -Destination "$tools-before-deploy" -Recurse
        foreach ($task in @('Update-Gaming-PC', 'update-self.ps1'), @('Start-DXL', 'start-dxl.ps1')) {
            $tasks[$task[0]] = @{ Actions = @(@{ Execute = 'pwsh.exe'; Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $tools $task[1])`""; WorkingDirectory = $tools }) }
        }
        $tasks['Start-DXL'] += @{ Triggers = @(@{ Enabled = $true; UserId = 'player' }); Settings = @{ MultipleInstances = 'IgnoreNew' }; Principal = @{ UserId = 'player'; LogonType = 'Interactive'; RunLevel = 'Limited' } }
    }
    $tasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $pc 'tasks.json')
    Copy-Item -LiteralPath $src -Destination (Join-Path $pc 'deploy-copy') -Recurse
    return $pc.FullName
}
# Another PC as this one is now. Its tasks run its own scripts.
function Copy-Pc([string]$From, [string]$Name) {
    $pc = Join-Path $work $Name
    Copy-Item -LiteralPath $From -Destination $pc -Recurse
    $paths = $From, $pc | ForEach-Object { ($_ + [IO.Path]::DirectorySeparatorChar | ConvertTo-Json).Trim('"') }
    foreach ($file in Get-ChildItem -Path (Join-Path $pc 'tasks.json*')) { "$(Get-Content -LiteralPath $file -Raw)".Replace($paths[0], $paths[1]) | Set-Content -LiteralPath $file }
    return $pc
}
function Get-Task([string]$Pc) { Get-Content -LiteralPath (Join-Path $Pc 'tasks.json') -Raw | ConvertFrom-Json }
# A line for each value of the tasks in that text. The file has their names in any order, but the actions in their own.
function Get-TaskLine($Value, [string]$At) {
    if ($Value -is [string] -and -not $At) { $Value = $Value | ConvertFrom-Json }
    if ($Value -is [array]) { foreach ($i in 0..($Value.Count - 1)) { Get-TaskLine $Value[$i] "$At $i" } }
    elseif ($Value -is [pscustomobject]) { $Value.PSObject.Properties | ForEach-Object { Get-TaskLine $_.Value "$At $($_.Name)" } }
    else { "$At = $Value" }
}
function Get-TaskScript($Task) { [regex]::Match($Task.Actions[0].Arguments, '-File "([^"]+)"').Groups[1].Value }
# The arguments that run a whole deploy step or a whole nightly run on that PC.
function Get-Job([string]$Pc, [string]$Job) {
    $script = if ($Job -eq 'deploy') { Join-Path $Pc 'deploy-copy' 'deploy-update.ps1' } else { Get-TaskScript (Get-Task $Pc).$Job }
    '-NoProfile', '-File', $fakes, '-Script', $script, '-Releases', $releases, '-Tasks', (Join-Path $Pc 'tasks.json')
    if ($Job -eq 'deploy') { '-Tools', (Join-Path $Pc 'tools') }
}
function Invoke-Job([string]$Pc, [string]$Job, [string]$FailAt, [string]$Also) {
    $output = & $pwsh @(Get-Job $Pc $Job) -FailAt "$FailAt" -Also "$Also" 2>&1 | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
}
# The driver update is the first change of a deploy that is not one to a script or a task.
function Get-ScriptChangeCount([string]$Output) { [int][regex]::Match($Output, 'change (\d+): Starting NVIDIA driver update').Groups[1].Value - 1 }
function Get-Change([string]$Output, [string]$What) { [regex]::Matches($Output, "change (\d+): $What") | ForEach-Object { [int]$_.Groups[1].Value } }
function Get-WrittenInPlace([string]$Output) { ([regex]::Matches($Output, 'change \d+: Copy-Item (.*\.ps1)') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $Output -notmatch ": Move $([regex]::Escape($_))" }) -join ', ' }
function Get-DxlEvent([string]$Output) { ([regex]::Matches($Output, '(?m)^(Start-DXL\S*|starts|stops) .*') | ForEach-Object { $_.Value.Trim() -replace '^(Start-DXL-After-Deploy)-\S+', '$1' }) -join '; ' }
function Get-Unlocked([string]$Output) { ([regex]::Matches($Output, 'without the lock: .*') | ForEach-Object Value) -join '; ' }

# A release, packed as publish-github-release.ts packs it: every script at the top of the zip, each different from the
# checkout's and from those of another release. One from before the lock updates DXL as the release of 23 December 2026
# does: it stops every DXL by its name, goes on when it cannot, and starts DXL with the one task there was.
function New-Release([string]$Name, [string[]]$Lacks, [string[]]$Retired) {
    $folder = Join-Path $work $Name
    New-Item -ItemType Directory -Path $folder, "$folder-zip" | Out-Null
    Get-ChildItem -LiteralPath $src -Filter *.ps1 | Where-Object Name -NotIn $Lacks | ForEach-Object {
        $text = "# in the $Name", (Get-Content -LiteralPath $_.FullName -Raw) -join "`n"
        if ($_.Name -eq 'run.ps1') { $text = $text -replace '(?m)^param\(.*\)', "`$0`nWrite-Host 'run.ps1 of the $Name runs'" }
        if ($_.Name -eq 'dxl.ps1' -and $Retired) {
            $text = $text -replace '(?ms)^function Stop-DxlProcess.*?^}', 'function Stop-DxlProcess { Get-Process -Name $$script:DxlProcessName -ErrorAction SilentlyContinue | Stop-Process -Force }' -replace '(?m)^    \$taskName = .*', '    $$taskName = $$script:DxlStartTaskName'
        }
        Set-Content -LiteralPath (Join-Path $folder $_.Name) -Value $text
    }
    foreach ($file in $Retired) { Set-Content -LiteralPath (Join-Path $folder $file) -Value "Write-Host '$file of the $Name runs'" }
    [IO.Compression.ZipFile]::CreateFromDirectory($folder, (Join-Path "$folder-zip" 'update-gaming-pc.zip'))
    return $folder
}

try {
    New-Item -ItemType Directory -Path $work | Out-Null

    # The latest release is from before the update lock: it lacks the scripts that came with the lock and has three that
    # the checkout no longer has, of which two were run by a task. The next one is made from this checkout.
    $added = 'deploy-update.ps1', 'launch-dxl.ps1', 'nightly-update.ps1', 'update-lock.ps1'
    $unlocked = 'start-dxl.ps1', 'update-self.ps1'
    $release = New-Release 'latest-release' $added (@('retired.ps1') + $unlocked)
    $nextRelease = New-Release 'next-release'
    $releases = "$release-zip"

    # DXL's own release has one folder at the top of its zip. The next one comes before this repository's next one.
    $laterDxl = Join-Path $work 'later-dxl-zip'
    New-Item -ItemType Directory -Path $laterDxl | Out-Null
    Copy-Item -LiteralPath (Join-Path $releases 'update-gaming-pc.zip') -Destination $laterDxl
    foreach ($dxl in @('1.2', "$nextRelease-zip", $laterDxl), @('1.1', $releases)) {
        $version, $folders = $dxl
        $dxl = Join-Path $work $version 'dxl'
        New-Item -ItemType Directory -Path $dxl | Out-Null
        Set-Content -LiteralPath (Join-Path $dxl 'DXL.exe') -Value "DXL $version"
        Set-Content -LiteralPath (Join-Path $dxl 'PACKAGE_MANIFEST.json') -Value "{ `"Version`": `"$version`" }"
        foreach ($folder in $folders) { [IO.Compression.ZipFile]::CreateFromDirectory($dxl, (Join-Path $folder "DXL-v$version-win64.zip"), 'Optimal', $true) }
    }

    # What an earlier deploy and the nightly runs after it left in developer/tools, with an older DXL.
    Copy-Item -LiteralPath $release -Destination $before -Recurse
    New-Item -ItemType Directory -Path (Join-Path $before 'dxl'), (Join-Path $before 'fancontrol') | Out-Null
    Set-Content -LiteralPath (Join-Path $before 'dxl' 'DXL.exe') -Value 'DXL 1.0'
    Set-Content -LiteralPath (Join-Path $before 'dxl' 'PACKAGE_MANIFEST.json') -Value '{ "Version": "1.0" }'
    Set-Content -LiteralPath (Join-Path $before 'gsync.exe') -Value 'gsync-toggle'
    Set-Content -LiteralPath (Join-Path $before 'fancontrol' 'retired.json') -Value '{}'
    # What is right after a deploy: the checkout's files, and the two things that are not scripts.
    Copy-Item -LiteralPath $src -Destination $after -Recurse
    Copy-Item -LiteralPath $dxl, (Join-Path $before 'gsync.exe') -Destination $after -Recurse

    Write-Host '== a deploy'
    $pc = New-Pc 'deploy'
    $tools = Join-Path $pc 'tools'
    $deploy = Invoke-Job $pc 'deploy'
    if ($deploy.ExitCode -ne 0) { Write-Host $deploy.Output }
    Assert-Equal 0 $deploy.ExitCode 'it succeeds'
    Assert-Equal '' ((Get-ChangedFile $after $tools) -join ', ') 'developer/tools holds exactly the checkout''s files, the latest DXL and gsync.exe'
    Assert-Equal $false (Test-Path -LiteralPath "$tools-before-deploy") 'and no saved copy is left'
    Assert-Equal $true $deploy.Output.Contains('DXL 1.0 installed, 1.1 available') 'the DXL in use is left alone until its own update starts'
    $exe = Join-Path $tools 'dxl' 'DXL.exe'
    $launcher = (Get-FileHash (Join-Path $src 'launch-dxl.ps1')).Hash
    Assert-Equal "stops $exe; Start-DXL-After-Deploy runs $launcher; starts $exe DXL 1.1" (Get-DxlEvent $deploy.Output) 'only the DXL in developer/tools is stopped, and the checkout''s script waits for the deploy to end and starts the new one'
    Assert-Equal '' (Get-Unlocked $deploy.Output) 'and the lock is held at every change and while DXL starts'
    Assert-Equal 'True False' "$(Test-Path (Join-Path $pc 'deploy-copy' 'log.txt')) $(Test-Path (Join-Path $tools 'log.txt'))" 'install.ps1 and run.ps1 run from the deploy''s own copy, where they log'
    Assert-Equal '' (Get-WrittenInPlace $deploy.Output) 'every script is renamed into place, so a nightly task that starts meanwhile can read its own'
    $tasks = Get-Task $pc
    Assert-Equal 'Start-DXL, Start-DXL-After-Deploy-, Update-Gaming-PC' ((($tasks.PSObject.Properties.Name | Sort-Object) -join ', ') -replace '[0-9A-F]{8}(-[0-9A-F]{8}){2}') 'the scheduled tasks are registered'
    $nightly = $tasks.'Update-Gaming-PC'
    $afterDeploy = "Register-ScheduledTask $($tasks.PSObject.Properties.Name -like 'Start-DXL-After-Deploy-*')"
    Assert-Equal '1 00:00' "$($nightly.Triggers[0].DaysInterval) $($nightly.Triggers[0].StartBoundary.ToLocalTime().ToString('HH:mm'))" 'the nightly task runs every day at midnight'
    $scriptChanges = Get-ScriptChangeCount $deploy.Output
    $copies = @(Get-Change $deploy.Output '(Copy-Item|Move) ')

    Write-Host '== the same deploy again'
    $again = Invoke-Job $pc 'deploy'
    Assert-Equal '0 True False' "$($again.ExitCode) $($again.Output.Contains(', changed=0 ')) $($deploy.Output.Contains(', changed=0 '))" 'it reports that nothing changed, which the first one did not'
    Assert-Equal $false $again.Output.Contains('Register-ScheduledTask') 'and it registers no task, so a run of one that waits is left alone'

    # Someone can change a task by hand, and the clocks change twice a year, which moves midnight in UTC.
    Write-Host '== a deploy after one setting of a task has changed'
    $settings = @(foreach ($part in 'Actions', 'Triggers', 'Settings', 'Principal') { @($nightly.$part)[0].PSObject.Properties.Name | ForEach-Object { [pscustomobject]@{ Task = 'Update-Gaming-PC'; Part = $part; Name = $_; Value = $null } } })
    # The same time of day but only in three weeks, and the same short name on another computer.
    $settings += [pscustomobject]@{ Task = 'Update-Gaming-PC'; Part = 'Triggers'; Name = 'StartBoundary'; Value = $nightly.Triggers[0].StartBoundary.AddDays(21) }
    $settings += [pscustomobject]@{ Task = 'Start-DXL'; Part = 'Principal'; Name = 'UserId'; Value = 'OTHER-PC\player' }
    $wrong = $settings | ForEach-Object -ThrottleLimit 4 -Parallel {
        $task = $_.Task
        $changed = $using:tasks | ConvertTo-Json -Depth 6 | ConvertFrom-Json
        $owner = @($changed.$task.($_.Part))[0]
        $value = $owner.($_.Name)
        $owner.($_.Name) = if ($_.Value) { $_.Value } elseif ($value -is [bool]) { -not $value } elseif ($value -is [datetime]) { $value.AddHours(1) } else { "$value 2" }
        $folder = New-Item -ItemType Directory -Path (Join-Path $using:work "setting-$([guid]::NewGuid())")
        $file = Join-Path $folder 'tasks.json'
        $changed | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file
        $output = & $using:pwsh -NoProfile -File $using:fakes -Script (Join-Path $using:pc 'deploy-copy' 'install.ps1') -Tools $using:tools -Releases $using:releases -Tasks $file 2>&1 | Out-String
        $registered = [regex]::Matches($output, 'change \d+: Register-ScheduledTask (\S+)') | ForEach-Object { $_.Groups[1].Value }
        $now = (Get-Content -LiteralPath $file -Raw | ConvertFrom-Json).$task | ConvertTo-Json -Depth 6 -Compress
        if ("$registered" -ne $task -or $now -ne (($using:tasks).$task | ConvertTo-Json -Depth 6 -Compress)) { "$($_.Part).$($_.Name): registered '$registered', $now" }
    }
    Assert-Equal '19 ' "$($settings.Count) $($wrong -join '; ')" 'each of them is put right, and no other task is registered'

    # Each start as it was registered and as Windows Server 2025 then gave it back, read on 29 December 2026 in UTC, in
    # India and twice in Los Angeles, the last one for midnight on 1 July. That one runs at 23:00 in winter.
    Write-Host '== the start of the nightly task as Windows gives it back'
    & {
        . (Join-Path $src 'update-lock.ps1')
        function Get-Nightly([string]$Start) {
            $task = $nightly | ConvertTo-Json -Depth 6 | ConvertFrom-Json | Add-Member -PassThru -NotePropertyMembers @{ TaskName = 'Update-Gaming-PC'; TaskPath = '\' }
            $task.Triggers[0].StartBoundary = $Start
            $task
        }
        function Register-ScheduledTask { }
        function Get-ScheduledTask { Get-Nightly $given }
        function Get-Answer([string]$Registered, [string]$Given) { try { Register-Task 'Update-Gaming-PC' (Get-Nightly $Registered); 'is right' } catch { $_.Exception.Message -replace ', so .*' } }
        $july = '2026-06-30T23:00:00-08:00'
        $answers = foreach ($reading in @('2026-12-29T00:00:00Z', '2026-12-29T00:00:00+00:00'), @('2026-12-28T18:30:00Z', '2026-12-29T00:00:00+05:30'), @('2026-12-29T08:00:00Z', '2026-12-29T00:00:00-08:00'), @('2026-07-01T07:00:00Z', $july)) { Get-Answer @reading }
        Assert-Equal 'is right, is right, is right, is right' ($answers -join ', ') 'a deploy goes on when Windows gives the start back in the PC''s own time'
        Assert-Equal 'Windows gave no error, but Update-Gaming-PC is not set as it should be' (Get-Answer '2026-12-29T08:00:00Z' $july) 'and stops in December when the task still has the start from July'
    }

    Write-Host '== the nightly task after that deploy'
    $night = Invoke-Job $pc 'Update-Gaming-PC'
    Assert-Equal ((@($added) + ($unlocked | ForEach-Object { $_, "$_.retired" }) | Sort-Object) -join ', ') ((Get-ChangedFile $release $tools '*.ps1*') -join ', ') 'it installs every script of the release over the deployed ones'
    Assert-Equal '' (($unlocked | Where-Object { (Get-FileHash (Join-Path $release $_)).Hash -ne (Get-FileHash (Join-Path $tools "$_.retired")).Hash }) -join ', ') 'the two that take no lock under a name that no start of them finds'
    Assert-Equal '' ((Get-ChangedFile $src $tools | Where-Object { $_ -in $added }) -join ', ') 'and leaves the deployed scripts that the release does not have'
    Assert-Equal '0 True' "$($night.ExitCode) $($night.Output.Contains('run.ps1 of the latest-release runs'))" 'and runs the release''s run.ps1'
    Assert-Equal '' ((Get-ChangedFile $src (Join-Path $pc 'deploy-copy')) -join ', ') 'and changes nothing in the deploy''s own copy, which the other steps of a deploy run from'

    # The PC has that release now, which knows nothing of the lock, as on every night before the next publish.
    Write-Host '== only one of a deploy and the nightly task changes the scripts, the driver or DXL at a time'
    $deployed = $pc
    foreach ($job in 'deploy', 'Update-Gaming-PC', 'Start-DXL') {
        $pc = Copy-Pc $deployed "waiting-$job"
        $tools = Join-Path $pc 'tools'
        if ($job -eq 'Start-DXL') { Set-Content -LiteralPath (Join-Path $pc 'tasks.json.no-dxl-runs') -Value $null }

        # Someone waits for the deploy. Nothing starts a task again that night, so it waits on.
        $waits = 'has waited for 35 minutes'
        if ($job -eq 'deploy') {
            $waits = 'Waiting up to 30 minutes'
            $lock = [IO.File]::Open((Join-Path $tools 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
            try { $blocked = Invoke-Job $pc $job }
            finally { $lock.Dispose() }
            Assert-Equal '1 False' "$($blocked.ExitCode) $($blocked.Output.Contains('change 1:'))" 'a deploy changes nothing while another update runs'
            Assert-Equal $true $blocked.Output.Contains('Another update still runs after 30 minutes.') 'and says after 30 minutes why it stops'
            Assert-Equal '' ((Get-ChangedFile (Join-Path $deployed 'tools') $tools) -join ', ') 'and every file is as it was'
        }

        # The other update ends while this one waits.
        $lock = [IO.File]::Open((Join-Path $tools 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        $output = Join-Path $pc 'output.txt'
        $waiting = Start-Process $pwsh -PassThru -RedirectStandardOutput $output -ArgumentList (Get-Job $pc $job)
        try { while (-not $waiting.HasExited -and -not (Select-String -LiteralPath $output -SimpleMatch $waits -Quiet)) { Start-Sleep -Milliseconds 20 } }
        finally { $lock.Dispose() }
        $waiting.WaitForExit()
        $text = Get-Content -LiteralPath $output -Raw
        $last = if ($job -eq 'Start-DXL') { "starts $(Join-Path $tools 'dxl' 'DXL.exe')" } else { ': Starting NVIDIA driver update' }
        Assert-Equal "0 $($job -eq 'deploy') True" "$($waiting.ExitCode) $((Get-ChangedFile $after $tools).Count -eq 0) $($text.Contains($last))" "${job}: it goes on to the end when the other update ends"
        Assert-Equal '' (Get-Unlocked $text) 'and holds the lock at every change it makes'
    }

    # The PC has the older release now and installs the one that has the lock too, and with it the scripts that the
    # nightly task reads before it can install anything.
    Write-Host '== the night after one that did not end'
    $releases = "$nextRelease-zip"
    $earlier = Join-Path $deployed 'tools'
    function Get-Damaged([string]$Tools) { (Get-ChangedFile $earlier $Tools | Where-Object { $_ -in (Get-ChangedFile $nextRelease $Tools) }) -join ', ' }
    foreach ($end in @('is ended', 'Copy-Item nightly-update.ps1', 'nightly-update.ps1.new'), @('power cut', 'Move nightly-update.ps1', '')) {
        $pc = Copy-Pc $deployed $end[0]
        $tools = Join-Path $pc 'tools'
        $night = Invoke-Job $pc 'Update-Gaming-PC' $end[1] $end[0]
        $damaged = Get-Damaged $tools
        Assert-Equal "9 $($end[2])" "$($night.ExitCode) $damaged" "$($end[0]) at `"$($end[1])`": every script in use is whole"
        $night = Invoke-Job $pc 'Update-Gaming-PC'
        Assert-Equal '0 True retired.ps1, start-dxl.ps1.retired, update-self.ps1.retired' "$($night.ExitCode) $($night.Output.Contains('run.ps1 of the next-release runs')) $((Get-ChangedFile $nextRelease $tools '*.ps1*') -join ', ')" 'and the next night installs every script of the release and runs it'
        $exe = Join-Path $tools 'dxl' 'DXL.exe'
        Assert-Equal "stops $exe; Start-DXL runs $((Get-FileHash (Join-Path $nextRelease 'launch-dxl.ps1')).Hash); starts $exe DXL 1.2" (Get-DxlEvent $night.Output) 'and starts DXL with the task that runs the release''s script, not with the deploy''s'
    }
    foreach ($what in 'Copy-Item logging.ps1', 'Move logging.ps1') {
        $pc = Copy-Pc $deployed $what
        $night = Invoke-Job $pc 'Update-Gaming-PC' $what
        Assert-Equal '1 False ' "$($night.ExitCode) $($night.Output -match 'Update complete|run.ps1 of|Starting NVIDIA') $(Get-Damaged (Join-Path $pc 'tools'))" "when `"$what`" fails, the night ends there, reports it and leaves no damaged script"
    }

    Write-Host '== a night in which Windows does not say what runs, or does not stop DXL'
    foreach ($case in @('processes unreadable', 'WMI does not answer.'), @('tasks unreadable', 'Task Scheduler does not answer.'), @('DXL path unreadable', 'Windows does not say which DXL process'), @('DXL cannot be stopped', 'Access is denied.')) {
        $what, $says = $case
        $pc = Copy-Pc $deployed $what
        $night = Invoke-Job $pc 'Update-Gaming-PC' -Also $what
        $dxlOnly = $what -like 'DXL *'
        Assert-Equal "1 True $dxlOnly  DXL 1.1" "$($night.ExitCode) $($night.Output.Contains($says)) $($night.Output.Contains('change 1:')) $(Get-DxlEvent $night.Output) $(Get-Content -LiteralPath (Join-Path $pc 'tools' 'dxl' 'DXL.exe'))" "${what}: it reports that and leaves $(if ($dxlOnly) { 'DXL' } else { 'everything' }) as it is"
    }
    $releases = "$release-zip"

    # That task takes no lock, so only the first deploy with the lock can meet a run of it. Task Scheduler takes a start
    # and begins it later, so these are two events, and each can come at four moments of the deploy: before its first
    # look, before it registers the new task, before its second look and after that. After the registration, a new
    # start is one of the new task.
    Write-Host '== every order of a deploy, the new nightly task and one nightly update of an earlier version'
    $orders = foreach ($queued in 0, 1) { foreach ($begins in $queued..3) { [pscustomobject]@{ Queued = $queued; Begins = $begins; Arguments = @(Get-Job (New-Pc "earlier-$queued-$begins") 'deploy') } } }
    $results = $orders | ForEach-Object -ThrottleLimit 4 -Parallel {
        $arguments = $_.Arguments
        $nightly = $arguments[0..8]
        $nightly[4] = Join-Path $arguments[-1] 'nightly-update.ps1'
        # Then, while that update runs, the new nightly task and the deploy again, and the deploy when it has ended.
        $runs = foreach ($moments in @($_.Queued, $_.Begins), @(9, -1, 'nightly'), @(9, -1), @(9, 9)) {
            if ($moments[2] -and -not (Test-Path -LiteralPath $nightly[4])) { continue }
            $job = if ($moments[2]) { $nightly } else { $arguments }
            $output = & $using:pwsh @job -EarlierQueued $moments[0] -EarlierBegins $moments[1] 2>&1 | Out-String
            $folder = Join-Path (Split-Path -Parent $arguments[-1]) "after-$($moments -join '-')"
            Copy-Item -LiteralPath $arguments[-1] -Destination $folder -Recurse
            $run = [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output; Tools = $folder; SignIn = '' }
            $run
            if ($run.ExitCode -eq 0) { break }
            # Someone signs in while that update still runs.
            $signIn = $arguments[0..8]
            $signIn[4] = [regex]::Match((Get-Content -LiteralPath $arguments[8] -Raw | ConvertFrom-Json).'Start-DXL'.Actions[0].Arguments, '-File "([^"]+)"').Groups[1].Value
            $run.SignIn = & $using:pwsh @signIn 2>&1 | Out-String
        }
        [pscustomobject]@{ Queued = $_.Queued; Begins = $_.Begins; Runs = @($runs) }
    }
    $wrong = foreach ($order in $results) {
        # Only a start that finds its script gone cannot overlap the deploy.
        $expected = if ($order.Queued -eq 0) { '1 1 0' } elseif ($order.Begins -lt 3) { '1 1 1 0' } else { '0' }
        $said = foreach ($run in $order.Runs) {
            if ($run.ExitCode -eq 0) { if (Get-ChangedFile $after $run.Tools) { 'it ends with other files' } elseif ($run.Output.Contains('the earlier start: begun')) { 'both run' }; continue }
            if (-not $run.Output.Contains('Run the deploy again when it has finished.')) { 'it does not say what to do' }
            if (-not $run.SignIn.Contains('start-dxl.ps1 of the latest-release runs')) { 'it changes how DXL starts beside that update' }
            if ($run.Output -match 'Starting NVIDIA|Checking for DXL') { 'it goes on to the driver or DXL' }
            Get-ChangedFile $before $run.Tools | Where-Object { $_ -notin $unlocked -and (Test-Path -LiteralPath (Join-Path $before $_)) } | ForEach-Object { "$_ is changed" }
            $added | Where-Object { $run.Output -match "the earlier update writes $_" -and (Get-Content -LiteralPath (Join-Path $run.Tools $_) -Raw) -notmatch 'written by the earlier update' } | ForEach-Object { "its $_ is replaced" }
        }
        if ($order.Queued -eq 0 -and $order.Runs[0].Output.Contains('change 1:')) { $said = @($said) + 'it changes something before its first look' }
        if ("$($order.Runs.ExitCode)" -ne $expected -or $said) { "queued $($order.Queued), begins $($order.Begins): exit $($order.Runs.ExitCode), expected $expected. $($said -join ', ')" }
    }
    Assert-Equal '7 ' "$($results.Count) $($wrong -join '; ')" 'only one of them changes the scripts, the driver or DXL: the others stop until that update has ended, or that update finds its script gone'
    Assert-Equal 1 @($results.Runs | Where-Object { $_.Output -match 'the earlier update writes nightly-update.ps1' }).Count 'and in one of these orders, that update writes a script just before the deploy adds it'
    foreach ($what in 'earlier setup', 'earlier DXL start', 'DXL start just before its task was changed') {
        $deploy = Invoke-Job (New-Pc $what) 'deploy' -Also $what
        $step = if ($what -like 'earlier*') { 'change 1:' } else { 'Starting NVIDIA driver update' }
        Assert-Equal '1 True False' "$($deploy.ExitCode) $($deploy.Output.Contains('Run the deploy again when it has finished.')) $($deploy.Output.Contains($step))" "the deploy also stops for the $what, which takes no lock either, and does not reach '$step'"
    }

    # Task Scheduler can hold that start back until the night after the deploy, whose release has that update's script.
    Write-Host '== a start of the earlier update that begins only in the next night, and the sign-in after it'
    foreach ($failAt in '', 'Remove-Item update-self.ps1', 'Register-ScheduledTask Start-DXL') {
        $pc = New-Pc "late-$failAt"
        $deploy = Invoke-Job $pc 'deploy' $failAt
        $night = & $pwsh @(Get-Job $pc 'Update-Gaming-PC') -EarlierQueued 0 -EarlierBegins 4 2>&1 | Out-String
        Assert-Equal "$([int][bool]$failAt) 0 found no script" "$($deploy.ExitCode) $LASTEXITCODE $([regex]::Match($night, 'the earlier start: (.*)').Groups[1].Value.Trim())" "it finds no script$(if ($failAt) { ", also when this failed in the deploy: $failAt" })"
        Set-Content -LiteralPath (Join-Path $pc 'tasks.json.no-dxl-runs') -Value $null
        Assert-Equal $true (Invoke-Job $pc 'Start-DXL').Output.Contains("starts $(Join-Path $pc 'tools' 'dxl' 'DXL.exe')") 'and the sign-in task starts DXL'
    }

    # That deploy left the new nightly task beside the Start-DXL of the version before the lock, and the night finishes the
    # change. A sign-in can come at each moment of that night. Before the change it starts the script that takes no lock,
    # which begins then or later, and after it the new one.
    Write-Host '== every order of that night and a sign-in, after a deploy that did not change Start-DXL'
    $stopped = New-Pc 'stopped'
    $deploy = Invoke-Job $stopped 'deploy' 'Register-ScheduledTask Start-DXL'
    $cases = @(
        foreach ($queued in 0, 1) { foreach ($begins in $queued..3) { @{ Queued = $queued; Begins = $begins } } }
        foreach ($queued in 2..5) { @{ Queued = $queued; Begins = $queued } }
        # Without a sign-in, but Windows does not make the change, and does or does not say so, or something holds the script.
        @{ Queued = 9; Begins = 9; FailAt = 'Register-ScheduledTask Start-DXL' }
        @{ Queued = 9; Begins = 9; Also = 'tasks stay as they are' }
        @{ Queued = 9; Begins = 9; FailAt = 'Remove-Item start-dxl.ps1' }
    )
    foreach ($case in $cases) {
        $case.Pc = Copy-Pc $stopped "sign-in-$($case.Queued)-$($case.Begins)$($case.FailAt -replace ' .*')$($case.Also -replace ' .*')"
        $case.Night = @(Get-Job $case.Pc 'Update-Gaming-PC')
    }
    # On the last PC, someone added an action to both tasks that only checks the file of the earlier script, and one to
    # Start-DXL that runs the new script already, lets another account's sign-in start DXL, and has a task of that name in a
    # folder.
    $file = Join-Path $case.Pc 'tasks.json'
    $own = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
    $new = $own['Start-DXL'].Actions[0].Clone()
    $new.Arguments = $new.Arguments.Replace('start-dxl.ps1', 'launch-dxl.ps1')
    $own['Start-DXL'].Actions = @($new) + $own['Start-DXL'].Actions
    foreach ($task in @('Update-Gaming-PC', 'update-self.ps1'), @('Start-DXL', 'start-dxl.ps1')) {
        $own[$task[0]].Actions = @(@{ Execute = 'pwsh.exe'; Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"C:\Audit\check.ps1`" -File `"$(Join-Path $case.Pc 'tools' $task[1])`""; WorkingDirectory = 'C:\Audit' }) + $own[$task[0]].Actions
    }
    $own['Start-DXL'].Triggers[0].UserId = 'guest'
    $own['Games\Start-DXL'] = @{ Actions = @(@{ Execute = 'D:\Trial\DXL\DXL.exe'; Arguments = '-minimized'; WorkingDirectory = 'D:\Trial\DXL' }) }
    $own | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file
    $cases | ForEach-Object -ThrottleLimit 4 -Parallel {
        $case, $night, $tasks = $_, $_.Night, $_.Night[8]
        $case.Before = Get-Content -LiteralPath $tasks -Raw
        $case.Runs = @(foreach ($run in 1, 2) {
                $order = if ($run -eq 1) { '-EarlierScript', 'start-dxl.ps1', '-EarlierQueued', $case.Queued, '-EarlierBegins', $case.Begins, '-FailAt', "$($case.FailAt)", '-Also', "$($case.Also)" }
                @{ Output = & $using:pwsh @night @order 2>&1 | Out-String; ExitCode = $LASTEXITCODE; Tasks = Get-Content -LiteralPath $tasks -Raw }
                if ($LASTEXITCODE -eq 0) { break }
                # Someone signs in between the two nights.
                $signIn = $night.Clone()
                $signIn[4] = [regex]::Match("$((Get-Content -LiteralPath $tasks -Raw | ConvertFrom-Json).'Start-DXL'.Actions.Arguments)", '-File "([^"]+)"$').Groups[1].Value
                $running = "$tasks.no-dxl-runs"
                Set-Content -LiteralPath $running -Value $null
                $case.SignIn = & $using:pwsh @signIn 2>&1 | Out-String
                Remove-Item -LiteralPath $running -ErrorAction Ignore
            })
    }
    $wrong = foreach ($case in $cases) {
        $tools = Join-Path $case.Pc 'tools'
        $exe = Join-Path $tools 'dxl' 'DXL.exe'
        $first, $last = $case.Runs[0, -1]
        # The night leaves everything alone when it sees the old script run, and when it cannot make the change.
        $stops = $case.FailAt -or $case.Also -or ($case.Queued -lt 2 -and $case.Begins -lt 3)
        $said = @(
            if ("$($case.Runs.ExitCode)" -ne $(if ($stops) { '1 0' } else { '0' })) { "exit $($case.Runs.ExitCode)" }
            if ($stops) {
                if ($first.Output -match 'Checking for updates|Starting NVIDIA|Checking for DXL') { 'it goes on' }
                if ($first.Output -notmatch "(?m)^\d\d:\d\d:\d\d: .*$(if ($case.FailAt) { 'failed on purpose' } elseif ($case.Also) { 'Windows gave no error, but Start-DXL is not set as it should be' } else { 'takes no lock' })") { 'it does not log why it stops' }
                if ($case.SignIn -notmatch 'start-dxl.ps1 of the latest-release runs|starts .* DXL 1\.0') { 'a sign-in after it starts nothing' }
            }
            if ($last.Output.Contains('the earlier start: begun')) { 'both run' }
            Get-Unlocked $last.Output | Where-Object { $_ }
            $events = [Collections.Generic.List[string]]("stops $exe", 'stops D:\Trial\DXL\DXL.exe', "starts $exe DXL 1.1")
            $events.Insert($(if ($case.Queued -in 2..4) { 0 } elseif ($case.Queued -eq 5) { 1 } else { 2 }), "Start-DXL runs $launcher")
            if ((Get-DxlEvent $last.Output) -ne ($events -join '; ')) { Get-DxlEvent $last.Output }
            # Only the arguments of the action that starts DXL change, which is the last one of its task. The first night has
            # changed them unless it saw the old script run at its first look or Windows did not make the change.
            $changed = $case.Before | ConvertFrom-Json
            $changed.'Start-DXL'.Actions[-1].Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $tools 'launch-dxl.ps1')`""
            $kept = if ($case.Begins -eq 0 -or $case.Also -or $case.FailAt -like 'Register*') { $case.Before } else { $changed }
            Compare-Object @(Get-TaskLine $kept) @(Get-TaskLine $first.Tasks) | ForEach-Object { "the first night: $($_.SideIndicator)$($_.InputObject)" }
            Compare-Object @(Get-TaskLine $changed) @(Get-TaskLine $last.Tasks) | ForEach-Object { "the last night: $($_.SideIndicator)$($_.InputObject)" }
            if (Test-Path -LiteralPath (Join-Path $tools 'start-dxl.ps1')) { 'start-dxl.ps1 is still there' }
        )
        if ($said) { "queued $($case.Queued), begins $($case.Begins) $($case.FailAt)$($case.Also): $($said -join ', ')" }
    }
    Assert-Equal '1 14 ' "$($deploy.ExitCode) $($cases.Count) $($wrong -join '; ')" 'the night changes only the script that starts DXL in Start-DXL, before it touches DXL. When the old script runs or the change fails, it stops there and the next night does it. A sign-in after the change waits for the night'

    # What a night cannot change by itself: an action that runs the old script in another form.
    $pc = Copy-Pc $stopped 'own-form'
    $path = Join-Path $pc 'tools' 'start-dxl.ps1'
    $file = Join-Path $pc 'tasks.json'
    $own = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
    $own['Start-DXL'].Actions[0].Arguments = "-NoProfile -Command & '$path'"
    $own | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file
    $own = Get-Content -LiteralPath $file -Raw
    $night = Invoke-Job $pc 'Update-Gaming-PC'
    $said = "$([regex]::Match($night.Output, 'Checking for updates|Starting NVIDIA|Checking for DXL'))$(if (-not $night.Output.Contains('Run the deploy, which sets the task again')) { 'it does not say what to do' })"
    Assert-Equal '1 True True ' "$($night.ExitCode) $($own -eq (Get-Content -LiteralPath $file -Raw)) $(Test-Path -LiteralPath $path) $said" 'a night that cannot tell what to change in Start-DXL leaves that task and its script as they are, says what to do and stops before the release, the driver and DXL'

    # The nightly task is the only thing that starts the updater, so the script it had stays until Windows says that it runs
    # the new one. After each of these nights, the last action of that task runs. PowerShell ends with 64 without its script.
    Write-Host '== the updater of an earlier version, before and after Windows says that the nightly task runs the new one'
    $nights = @(
        # A deploy has copied the new updater but not registered the task again, and someone starts that updater by hand.
        @{ Stop = 'Register-ScheduledTask Update-Gaming-PC'; Also = 'tasks unreadable'; Says = 'Task Scheduler does not answer.'; Expected = '1 True changes nothing, as it was, next: 0 True'; Because = 'a night that cannot read the task leaves its updater, which the task still runs' }
        # That task can start at any moment and takes no lock.
        @{ Stop = 'Register-ScheduledTask Update-Gaming-PC'; Says = 'Update-Gaming-PC still runs update-self.ps1'; Expected = '1 True changes nothing, as it was, next: 0 True'; Because = 'a night that reads that the task runs only that one stops too, and leaves the update to it' }
        # Someone has added the old updater to the task after the new one.
        @{ Stop = 'Remove-Item update-self.ps1'; Added = $true; Says = 'Update complete.'; Expected = '0 True updates, gone, next: 64 False'; Because = 'a night that reads that the task runs the new one deletes the old one, also when the task has both, and goes on' }
    )
    foreach ($night in $nights) {
        $pc = New-Pc "updater-$($nights.IndexOf($night))"
        Invoke-Job $pc 'deploy' $night.Stop | Out-Null
        $updater = Join-Path $pc 'tools' 'update-self.ps1'
        $line = "-NoProfile -ExecutionPolicy Bypass -File `"$updater`""
        if ($night.Added) {
            $file = Join-Path $pc 'tasks.json'
            $own = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
            $own['Update-Gaming-PC'].Actions += @{ Execute = 'pwsh.exe'; Arguments = $line; WorkingDirectory = Join-Path $pc 'tools' }
            $own | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file
        }
        $output = & $pwsh @((Get-Job $pc 'Update-Gaming-PC').Replace('update-self.ps1', 'nightly-update.ps1')) -Also "$($night.Also)" 2>&1 | Out-String
        $did = if ($output.Contains('run.ps1 of the latest-release runs')) { 'updates' } elseif ($output.Contains('change 1:')) { 'changes something' } else { 'changes nothing' }
        $ends = "$LASTEXITCODE $($output.Contains($night.Says)) $did"
        $left = if (-not (Test-Path -LiteralPath $updater)) { 'gone' } elseif ((Get-FileHash -LiteralPath $updater).Hash -eq (Get-FileHash -LiteralPath (Join-Path $before 'update-self.ps1')).Hash) { 'as it was' } else { 'changed' }
        # This runs without the stand-ins, so on Windows anything but that one line could update the PC that tests.
        $action = (Get-Task $pc).'Update-Gaming-PC'.Actions[-1]
        $next = 'not run, because it is another action or script'
        if ("$($action.Execute) $($action.Arguments)" -eq "pwsh.exe $line" -and $left -ne 'changed') {
            $said = & $pwsh -NoProfile -ExecutionPolicy Bypass -File $updater 2>&1 | Out-String
            $next = "$LASTEXITCODE $($said.Contains('update-self.ps1 of the latest-release runs'))"
        }
        Assert-Equal $night.Expected "$ends, $left, next: $next" $night.Because
    }

    Write-Host '== a deploy whose task Windows does not register, without an error'
    $deployTask = $afterDeploy.Split(' ')[1]
    foreach ($case in @('Update-Gaming-PC', $false), @('Start-DXL', $false), @('Update-Gaming-PC', $true), @('Start-DXL', $true), @($deployTask, $true)) {
        $name, $rebuilt = $case
        $pc = New-Pc "unregistered-$name-$rebuilt" -Rebuilt:$rebuilt
        # An earlier deploy has registered the tasks that come before this one.
        Invoke-Job $pc 'deploy' "Register-ScheduledTask $name" | Out-Null
        $deploy = Invoke-Job $pc 'deploy' -Also 'tasks stay as they are'
        $says = "FAILED step=register the tasks Windows gave no error, but $(if ($rebuilt) { "there is no task $name," } else { "$name is not set as it should be," })"
        Assert-Equal '1 True False' "$($deploy.ExitCode) $($deploy.Output.Contains($says)) $($deploy.Output.Contains('Starting NVIDIA driver update'))" "it names $($name -replace '(Deploy)-.*', '$1') and stops before the driver and DXL $(if ($rebuilt) { 'on a rebuilt PC, which then has no such task' } else { 'when that task is as it was' })"
    }
    # Only a setting of this one is wrong, so its action does not show it.
    $pc = New-Pc 'unregistered-setting'
    Invoke-Job $pc 'deploy' | Out-Null
    $file = Join-Path $pc 'tasks.json'
    $own = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
    $own['Update-Gaming-PC'].Settings.Enabled = $false
    $own | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $file
    $deploy = Invoke-Job $pc 'deploy' -Also 'tasks stay as they are'
    $says = 'FAILED step=register the tasks Windows gave no error, but Update-Gaming-PC is not set as it should be,'
    Assert-Equal '1 True False' "$($deploy.ExitCode) $($deploy.Output.Contains($says)) $($deploy.Output.Contains('Starting NVIDIA driver update'))" 'it stops in the same way when the midnight task stays disabled'

    # The next deploy has replaced its own copy of src/ by then. The night installs a release from before the lock.
    Write-Host '== a start of DXL that begins only while the next update runs'
    $waiting = New-Pc 'waiting-dxl'
    $deploy = Invoke-Job $waiting 'deploy' -Also 'DXL start is held back'
    Assert-Equal "0 stops $(Join-Path $waiting 'tools' 'dxl' 'DXL.exe')" "$($deploy.ExitCode) $(Get-DxlEvent $deploy.Output)" 'the deploy that asked for it has ended without it'
    $releases = $laterDxl
    # The same checkout asks for the task whose earlier start still waits, and Windows drops such a start by default.
    foreach ($job in 'deploy', 'deploy of another checkout', 'Update-Gaming-PC') {
        $pc = Copy-Pc $waiting "later-$job"
        $own = Join-Path $pc 'deploy-copy' 'launch-dxl.ps1'
        if ($job -eq 'deploy of another checkout') { Add-Content -LiteralPath $own -Value '# of another checkout' }
        $asked = if ($job -eq 'Update-Gaming-PC') { "stops D:\Trial\DXL\DXL.exe; Start-DXL runs $launcher" } else { "Start-DXL-After-Deploy runs $((Get-FileHash $own).Hash)" }
        $later = Invoke-Job $pc ($job -replace ' of .*')
        Assert-Equal "0 Start-DXL-After-Deploy runs $launcher; $asked; starts $(Join-Path $pc 'tools' 'dxl' 'DXL.exe') DXL 1.2 " "$($later.ExitCode) $(Get-DxlEvent $later.Output) $(Get-Unlocked $later.Output)" "${job}: it runs the script of its own checkout and waits, as the start that this update asks for does, and one of the two starts the new DXL"
    }
    $releases = "$release-zip"

    Write-Host '== a deploy in which the driver update fails'
    $pc = New-Pc 'driver'
    $deploy = Invoke-Job $pc 'deploy' 'Starting NVIDIA driver update'
    Assert-Equal '1 FAILED step=update the NVIDIA driver and DXL run.ps1 exited with code 1. The scripts and their tasks are in place.' "$($deploy.ExitCode) $(([regex]::Matches($deploy.Output, '(FAILED|Every earlier) .*') | ForEach-Object { $_.Value.Trim() }) -join '; ')" 'it stops the deploy, and the earlier scripts are not put back'
    Assert-Equal '' ((Get-ChangedFile $after (Join-Path $pc 'tools')) -join ', ') 'and the checkout''s scripts and the latest DXL stay'

    # A full disk, a locked file or Task Scheduler can fail any change. Each script is copied beside its place and
    # renamed into it, twice for most, so every fifth of those stands for the rest: a copy and a rename in turn.
    Write-Host '== a deploy in which one change to the scripts or tasks fails'
    $failAt = @(1..$scriptChanges | Where-Object { $_ -notin $copies }) + @(for ($i = 0; $i -lt $copies.Count; $i += 5) { $copies[$i] })
    $runs = $failAt | ForEach-Object {
        $pc = New-Pc "fail-$_"
        [pscustomobject]@{ FailAt = $_; Pc = $pc; Arguments = @(Get-Job $pc 'deploy') + '-FailAt', $_ }
    }
    $results = $runs | ForEach-Object -ThrottleLimit 4 -Parallel {
        $arguments = $_.Arguments
        $output = & $using:pwsh @arguments 2>&1 | Out-String
        [pscustomobject]@{ FailAt = $_.FailAt; Pc = $_.Pc; ExitCode = $LASTEXITCODE; Output = $output }
    } | Sort-Object FailAt
    $new = Get-ChildItem -LiteralPath $src -Recurse -File | ForEach-Object { [IO.Path]::GetRelativePath($src, $_.FullName) }
    $wrong = foreach ($run in $results) {
        $tools = Join-Path $run.Pc 'tools'
        # After a failure every earlier file is back, except the two that nothing runs any more, and what else is
        # there came from the checkout.
        $changed = if ($run.ExitCode -eq 0) { Get-ChangedFile $after $tools }
        else { Get-ChangedFile $before $tools | Where-Object { $_ -notin $unlocked -and ($_ -notin $new -or (Test-Path -LiteralPath (Join-Path $before $_))) } }
        $now = Get-Task $run.Pc
        $broken = @($now.PSObject.Properties.Name) + 'Start-DXL', 'Update-Gaming-PC' | Where-Object { -not $now.$_ -or -not (Test-Path -LiteralPath (Get-TaskScript $now.$_)) }
        if ($changed -or $broken -or ($run.ExitCode -ne 0) -ne ($run.Output -match 'FAILED step=.* failed on purpose')) {
            "change $($run.FailAt): exit $($run.ExitCode), files that are wrong: $changed, tasks that are gone or lack their script: $broken"
        }
    }
    Assert-Equal '' (@($wrong)[0..2] -join '; ') "each of $($failAt.Count) failures is named, brings every earlier script back, and leaves every task with its script"
    # Only deleting the saved copy comes after everything is in place.
    Assert-Equal "$scriptChanges" (($results | Where-Object ExitCode -EQ 0 | ForEach-Object FailAt) -join ', ') 'only the failure of the last one lets the deploy go on'

    # It has no earlier script to go back to and no earlier task.
    Write-Host '== a deploy to a rebuilt PC in which only the last task fails to register'
    $pc = New-Pc 'rebuilt' -Rebuilt
    $deploy = Invoke-Job $pc 'deploy' $afterDeploy
    Assert-Equal '1 Start-DXL Update-Gaming-PC' "$($deploy.ExitCode) $((Get-Task $pc).PSObject.Properties.Name | Sort-Object)" 'the other two are there'
    $night = Invoke-Job $pc 'Update-Gaming-PC'
    Assert-Equal "0 True  stops D:\Trial\DXL\DXL.exe; Start-DXL runs $launcher; starts $(Join-Path $pc 'tools' 'dxl' 'DXL.exe') DXL 1.1" "$($night.ExitCode) $($night.Output.Contains('run.ps1 of the latest-release runs')) $(Get-Unlocked $night.Output) $(Get-DxlEvent $night.Output)" 'and they work: the night installs the release and DXL, holds the lock and starts DXL'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed"
    exit 1
}
Write-Host 'all passed'
