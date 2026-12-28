# Tests for whose scripts developer/tools holds: the deploy's or the release's. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/install.test.ps1
#
# The ask: a deploy runs the scripts from the checkout it was started from, also when it runs close to
# midnight, over an earlier registration or while the nightly self-update runs. The nightly Update-Gaming-PC
# task still installs the latest release, and a deploy that fails leaves that task working.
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

$src = (Resolve-Path (Join-Path $PSScriptRoot '..' 'src')).Path
$fakes = Join-Path $PSScriptRoot 'helpers' 'windows-install-fakes.ps1'
$pwsh = (Get-Process -Id $PID).Path
$work = Join-Path ([IO.Path]::GetTempPath()) "install-test-$([guid]::NewGuid())"
$release = Join-Path $work 'release'
$releaseZip = Join-Path $work 'update-gaming-pc.zip'
$before = Join-Path $work 'before'

# The files that are in only one of the two folders or differ between them. log.txt is what logging.ps1 writes
# beside the scripts.
function Get-ChangedFile([string]$Expected, [string]$Actual, [string]$Filter = '*') {
    $listings = foreach ($folder in $Expected, $Actual) {
        , @(Get-ChildItem -LiteralPath $folder -Recurse -File -Filter $Filter | Where-Object Name -NE 'log.txt' | ForEach-Object {
                [pscustomobject]@{ Path = [IO.Path]::GetRelativePath($folder, $_.FullName); Hash = (Get-FileHash -LiteralPath $_.FullName).Hash }
            })
    }
    (Compare-Object $listings[0] $listings[1] -Property Path, Hash | ForEach-Object Path | Sort-Object -Unique) -join ', '
}
# The PC as a deploy finds it after it copied src/ to the staging folder.
function New-Pc([string]$Name) {
    $pc = Join-Path $work $Name
    New-Item -ItemType Directory -Path $pc | Out-Null
    Copy-Item -LiteralPath $before -Destination (Join-Path $pc 'tools') -Recurse
    Copy-Item -LiteralPath $src -Destination (Join-Path $pc 'staged') -Recurse
    return $pc
}
function Invoke-Switch([string]$Pc, [string[]]$With = @()) {
    $output = & $pwsh -NoProfile -File $fakes -Script (Join-Path $Pc 'staged' 'switch-scripts.ps1') -ReleaseZip $releaseZip `
        -Tasks (Join-Path $Pc 'tasks.json') -Tools (Join-Path $Pc 'tools') @With 2>&1 | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
}
function Get-Task([string]$Pc) { Get-Content -LiteralPath (Join-Path $Pc 'tasks.json') -Raw | ConvertFrom-Json }

try {
    New-Item -ItemType Directory -Path $work, $release | Out-Null

    # A release from before the checkout, packed as publish-github-release.ts packs it: every script at the
    # top of the zip, each different from the checkout's. It has one the checkout no longer has, and lacks one
    # that was added since.
    $added = 'steam-library.ps1'
    Get-ChildItem -LiteralPath $src -Filter *.ps1 | Where-Object Name -NE $added | ForEach-Object {
        Set-Content -LiteralPath (Join-Path $release $_.Name) -Value ((Get-Content -LiteralPath $_.FullName -Raw) + "`n# as released")
    }
    Set-Content -LiteralPath (Join-Path $release 'retired.ps1') -Value '# as released'
    Set-Content -LiteralPath (Join-Path $release 'run.ps1') -Value "Write-Host 'the release''s run.ps1 ran'"
    [IO.Compression.ZipFile]::CreateFromDirectory($release, $releaseZip)

    # What an earlier deploy and the nightly runs after it left in developer/tools.
    Copy-Item -LiteralPath $release -Destination $before -Recurse
    New-Item -ItemType Directory -Path (Join-Path $before 'dxl'), (Join-Path $before 'fancontrol') | Out-Null
    Set-Content -LiteralPath (Join-Path $before 'dxl' 'dxl.exe') -Value 'DXL'
    Set-Content -LiteralPath (Join-Path $before 'gsync.exe') -Value 'gsync-toggle'
    Set-Content -LiteralPath (Join-Path $before 'fancontrol' 'retired.json') -Value '{}'
    # What is right after a deploy: the checkout's files, and the two things that are not scripts.
    $after = Join-Path $work 'after'
    Copy-Item -LiteralPath $src -Destination $after -Recurse
    Copy-Item -LiteralPath (Join-Path $before 'dxl'), (Join-Path $before 'gsync.exe') -Destination $after -Recurse

    Write-Host '== a deploy 10 minutes before midnight'
    $pc = New-Pc 'deploy'
    $tools = Join-Path $pc 'tools'
    $switch = Invoke-Switch $pc '-Now', '2026-12-23T23:50:00'
    if ($switch.ExitCode -ne 0) { Write-Host $switch.Output }
    Assert-Equal 0 $switch.ExitCode 'the switch succeeds'
    Assert-Equal '' (Get-ChangedFile $after $tools) 'developer/tools holds exactly the checkout''s files, DXL and gsync.exe'
    $tasks = Get-Task $pc
    Assert-Equal 'Start-DXL, Update-Gaming-PC' (($tasks.PSObject.Properties.Name | Sort-Object) -join ', ') 'both scheduled tasks are registered'
    $nightly = $tasks.'Update-Gaming-PC'
    Assert-Equal '2026-12-25 00:00:00' ('{0:yyyy-MM-dd HH:mm:ss}' -f $nightly.Trigger.At) 'the nightly task first starts a day later, not during the deploy'
    Assert-Equal $true $nightly.Trigger.Daily.IsPresent 'and every day from then on'

    Write-Host '== the script the nightly Update-Gaming-PC task runs'
    $nightlyScript = [regex]::Match($nightly.Action.Argument, '-File "([^"]+)"').Groups[1].Value
    $output = & $pwsh -NoProfile -File $fakes -Script $nightlyScript -ReleaseZip $releaseZip -Tasks (Join-Path $pc 'tasks.json') -Now '2026-12-25T00:00:00' 2>&1 | Out-String
    Assert-Equal $added (Get-ChangedFile $release $tools '*.ps1') 'it installs every script of the release over the deployed ones'
    Assert-Equal '' (Get-ChangedFile $src $tools $added) 'and leaves the deployed script that the release does not have'
    Assert-Equal $true $output.Contains("the release's run.ps1 ran") 'and runs the release''s run.ps1'

    Write-Host '== a deploy while the nightly self-update runs'
    foreach ($case in @(
            @{ Name = 'running'; SelfUpdate = 'ends'; What = 'one that already runs' }
            @{ Name = 'late'; SelfUpdate = 'starts late'; What = 'one that starts just before its task is removed' })) {
        $pc = New-Pc $case.Name
        $switch = Invoke-Switch $pc '-SelfUpdate', $case.SelfUpdate
        Assert-Equal '0 ' "$($switch.ExitCode) $(Get-ChangedFile $after (Join-Path $pc 'tools'))" "it waits for $($case.What), and the checkout's scripts stay"
    }
    $pc = New-Pc 'stuck'
    $switch = Invoke-Switch $pc '-SelfUpdate', 'never ends', '-WaitMinutes', '0'
    Assert-Equal 1 $switch.ExitCode 'it stops when the self-update does not end in time'
    Assert-Equal $true $switch.Output.Contains('FAILED step=wait The nightly self-update still runs after 0 minutes.') 'and says so'
    Assert-Equal '' (Get-ChangedFile $before (Join-Path $pc 'tools')) 'with every script as it was'
    Assert-Equal 'an earlier deploy, an earlier deploy' ((Get-Task $pc).PSObject.Properties.Value -join ', ') 'and both tasks as they were'

    Write-Host '== a deploy after one that was cut off between the removal and the registration'
    $pc = New-Pc 'cut-off'
    Copy-Item -LiteralPath (Join-Path $before 'run.ps1') -Destination (New-Item -ItemType Directory -Path (Join-Path $pc 'tools-before-deploy')).FullName
    Copy-Item -LiteralPath (Join-Path $src 'run.ps1') -Destination (Join-Path $pc 'tools')
    '{ "Start-DXL": "an earlier deploy" }' | Set-Content -LiteralPath (Join-Path $pc 'tasks.json')
    $switch = Invoke-Switch $pc
    Assert-Equal '0 ' "$($switch.ExitCode) $(Get-ChangedFile $after (Join-Path $pc 'tools'))" 'it leaves the checkout''s scripts'
    Assert-Equal $true ((Get-Task $pc).'Update-Gaming-PC'.Action.Argument -like '*update-self.ps1*') 'and the nightly task is registered again'
    Assert-Equal $false (Test-Path -LiteralPath (Join-Path $pc 'tools-before-deploy')) 'and the saved copy is gone'

    # Every change to a file or a task that the switch makes, because a full disk, a locked file or Task
    # Scheduler can fail any of them.
    Write-Host '== a switch in which one change fails'
    $changes = [int][regex]::Match((Invoke-Switch (New-Pc 'count')).Output, 'fake changes: (\d+)').Groups[1].Value
    $runs = 1..$changes | ForEach-Object { [pscustomobject]@{ FailAt = $_; Pc = New-Pc "fail-$_" } }
    $results = $runs | ForEach-Object -ThrottleLimit 4 -Parallel {
        $output = & $using:pwsh -NoProfile -File $using:fakes -Script (Join-Path $_.Pc 'staged' 'switch-scripts.ps1') -ReleaseZip $using:releaseZip `
            -Tasks (Join-Path $_.Pc 'tasks.json') -Tools (Join-Path $_.Pc 'tools') -FailAt $_.FailAt 2>&1 | Out-String
        [pscustomobject]@{ FailAt = $_.FailAt; Pc = $_.Pc; ExitCode = $LASTEXITCODE; Output = $output }
    }
    $wrong = foreach ($run in $results) {
        $whole = if ($run.ExitCode -eq 0) { $after } else { $before }
        $changed = Get-ChangedFile $whole (Join-Path $run.Pc 'tools')
        $task = (Get-Task $run.Pc).'Update-Gaming-PC'
        if ($changed -or -not $task -or ($run.ExitCode -ne 0) -ne ($run.Output -match 'FAILED step=.* failed on purpose')) {
            "change $($run.FailAt): exit $($run.ExitCode), nightly task: $([bool]$task), files that are wrong: $changed"
        }
    }
    Assert-Equal '' (@($wrong)[0..2] -join '; ') "each of $changes failures leaves one whole set of scripts and the nightly task, and is named"
    # Only deleting the saved copy comes after everything is in place.
    Assert-Equal "$changes" (($results | Where-Object ExitCode -EQ 0 | ForEach-Object FailAt) -join ', ') 'only the failure of the last change lets the deploy go on'

    # Every minute of a day, because a deploy can start at any time. The dates: the days before and of both
    # New York clock changes, a leap day and the end of a year. The clock and the time that passes differ by an
    # hour across a clock change, so both are measured.
    Write-Host '== the first start, for a deploy at any minute of the day'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $src 'install.ps1'), [ref]$null, [ref]$null)
    . ([scriptblock]::Create($ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-FirstSelfUpdateStart' }, $true).Extent.Text))
    $newYork = [TimeZoneInfo]::FindSystemTimeZoneById('America/New_York')
    function Get-HoursPassed([datetime]$From, [datetime]$To) {
        ([TimeZoneInfo]::ConvertTimeToUtc($To, $newYork) - [TimeZoneInfo]::ConvertTimeToUtc($From, $newYork)).TotalHours
    }
    $minutes = 0
    $wrong = foreach ($day in '2026-03-07', '2026-03-08', '2026-10-31', '2026-11-01', '2028-02-29', '2026-12-31') {
        for ($at = [datetime]$day; $at -lt ([datetime]$day).AddDays(1); $at = $at.AddMinutes(1)) {
            # The hour that New York's clocks jump over on 8 March.
            if ($newYork.IsInvalidTime($at)) { continue }
            $minutes++
            $first = Get-FirstSelfUpdateStart $at
            $onClock = ($first - $at).TotalHours
            if ($first.TimeOfDay.Ticks -ne 0 -or $onClock -le 24 -or $onClock -gt 48 -or (Get-HoursPassed $at $first) -le 23) { "$at -> $first" }
        }
    }
    Assert-Equal 8580 $minutes 'every minute of 6 days is tried'
    Assert-Equal '' (@($wrong)[0..2] -join '; ') 'it is the first midnight more than 24 hours away on the clock'
    Assert-Equal 49 (Get-HoursPassed '2026-10-31T00:00:00' (Get-FirstSelfUpdateStart '2026-10-31T00:00:00')) 'the clocks going back makes the longest wait 49 hours'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed"
    exit 1
}
Write-Host 'all passed'
