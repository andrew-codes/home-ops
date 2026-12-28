# Tests for whose scripts developer/tools holds, the deploy's or the release's, and for the one update at a time
# that changes them, the NVIDIA driver and DXL. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/install.test.ps1
#
# The ask: a deploy runs the scripts from the checkout it was started from, and the nightly Update-Gaming-PC
# task still installs the latest release on its own schedule. The two can run at the same time, so only one of
# them changes the scripts in use, the driver or DXL at a time. A deploy that fails leaves that task working.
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
$releases = Join-Path $work 'releases'
$release = Join-Path $work 'release'
$before = Join-Path $work 'before'
$after = Join-Path $work 'after'

# The files that are in only one of the two folders or differ between them, without what the scripts write beside
# themselves: their log and the update lock.
function Get-ChangedFile([string]$Expected, [string]$Actual, [string]$Filter = '*') {
    $listings = foreach ($folder in $Expected, $Actual) {
        , @(Get-ChildItem -LiteralPath $folder -Recurse -File -Filter $Filter | Where-Object Name -NotIn 'log.txt', 'update.lock' | ForEach-Object {
                [pscustomobject]@{ Path = [IO.Path]::GetRelativePath($folder, $_.FullName); Hash = (Get-FileHash -LiteralPath $_.FullName).Hash }
            })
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
    if ($Rebuilt) { Copy-Item -LiteralPath (Join-Path $before 'gsync.exe') -Destination (New-Item -ItemType Directory -Path $tools).FullName }
    else {
        Copy-Item -LiteralPath $before -Destination $tools -Recurse
        Copy-Item -LiteralPath $src -Destination "$tools-before-deploy" -Recurse
        foreach ($task in @('Update-Gaming-PC', 'update-self.ps1'), @('Start-DXL', 'start-dxl.ps1')) {
            $tasks[$task[0]] = @{ Action = @{ Argument = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $tools $task[1])`"" } }
        }
    }
    $tasks | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $pc 'tasks.json')
    Copy-Item -LiteralPath $src -Destination (Join-Path $pc 'deploy-copy') -Recurse
    return $pc.FullName
}
function Get-Task([string]$Pc) { Get-Content -LiteralPath (Join-Path $Pc 'tasks.json') -Raw | ConvertFrom-Json }
function Get-TaskScript($Task) { [regex]::Match($Task.Action.Argument, '-File "([^"]+)"').Groups[1].Value }
# The arguments that run a whole deploy step or a whole nightly run on that PC.
function Get-Job([string]$Pc, [string]$Job) {
    $script = if ($Job -eq 'deploy') { Join-Path $Pc 'deploy-copy' 'deploy-update.ps1' } else { Get-TaskScript (Get-Task $Pc).'Update-Gaming-PC' }
    '-NoProfile', '-File', $fakes, '-Script', $script, '-Releases', $releases, '-Tasks', (Join-Path $Pc 'tasks.json')
    if ($Job -eq 'deploy') { '-Tools', (Join-Path $Pc 'tools') }
}
function Invoke-Job([string]$Pc, [string]$Job, [int]$FailAt = 0, [string]$Also = '') {
    $output = & $pwsh @(Get-Job $Pc $Job) -FailAt $FailAt -Also $Also 2>&1 | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
}
# The driver update is the first change of a deploy that is not one to a script or a task.
function Get-ScriptChangeCount([string]$Output) { [int][regex]::Match($Output, 'change (\d+): Starting NVIDIA driver update').Groups[1].Value - 1 }
function Get-Change([string]$Output, [string]$What) { [regex]::Matches($Output, "change (\d+): $What") | ForEach-Object { [int]$_.Groups[1].Value } }
function Get-WrittenInPlace([string]$Output) { ([regex]::Matches($Output, 'change \d+: Copy-Item (.*\.ps1)') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $Output -notmatch ": Move $([regex]::Escape($_))" }) -join ', ' }
function Get-Unlocked([string]$Output) { ([regex]::Matches($Output, 'without the lock: .*') | ForEach-Object Value) -join '; ' }

try {
    New-Item -ItemType Directory -Path $work, $releases, $release | Out-Null

    # A release from before the update lock, packed as publish-github-release.ts packs it: every script at the
    # top of the zip, each different from the checkout's. It has one the checkout no longer has, and lacks the
    # ones that came with the lock.
    $added = 'deploy-update.ps1', 'nightly-update.ps1', 'update-lock.ps1'
    Get-ChildItem -LiteralPath $src -Filter *.ps1 | Where-Object Name -NotIn $added | ForEach-Object {
        $text = '# as released', (Get-Content -LiteralPath $_.FullName -Raw) -join "`n"
        if ($_.Name -eq 'run.ps1') { $text = $text -replace '(?m)^param\(.*\)', "`$0`nWrite-Host 'the release''s run.ps1 runs'" }
        Set-Content -LiteralPath (Join-Path $release $_.Name) -Value $text
    }
    Set-Content -LiteralPath (Join-Path $release 'retired.ps1') -Value '# as released'
    [IO.Compression.ZipFile]::CreateFromDirectory($release, (Join-Path $releases 'update-gaming-pc.zip'))

    # DXL's own release has one folder at the top of its zip.
    $dxl = Join-Path $work 'dxl'
    New-Item -ItemType Directory -Path $dxl | Out-Null
    Set-Content -LiteralPath (Join-Path $dxl 'DXL.exe') -Value 'DXL 1.1'
    Set-Content -LiteralPath (Join-Path $dxl 'PACKAGE_MANIFEST.json') -Value '{ "Version": "1.1" }'
    [IO.Compression.ZipFile]::CreateFromDirectory($dxl, (Join-Path $releases 'DXL-v1.1-win64.zip'), 'Optimal', $true)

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
    $deploy = Invoke-Job $pc 'deploy' 0 'DXL start pending'
    if ($deploy.ExitCode -ne 0) { Write-Host $deploy.Output }
    Assert-Equal 0 $deploy.ExitCode 'it succeeds'
    Assert-Equal '' ((Get-ChangedFile $after $tools) -join ', ') 'developer/tools holds exactly the checkout''s files, the latest DXL and gsync.exe'
    Assert-Equal $false (Test-Path -LiteralPath "$tools-before-deploy") 'and no saved copy is left'
    Assert-Equal $true $deploy.Output.Contains('DXL 1.0 installed, 1.1 available') 'the DXL in use is left alone until its own update starts'
    Assert-Equal "stops $(Join-Path $tools 'dxl' 'DXL.exe')" (([regex]::Matches($deploy.Output, 'stops .*') | ForEach-Object { $_.Value.Trim() }) -join '; ') 'and only that DXL is stopped'
    Assert-Equal "$((Get-FileHash (Join-Path $src 'start-dxl.ps1')).Hash) " "$([regex]::Match($deploy.Output, 'Start-DXL runs (\w+)').Groups[1].Value) $(Get-Unlocked $deploy.Output)" 'DXL is restarted by the checkout''s script, though Task Scheduler starts it late, and the lock is held until then'
    Assert-Equal 'True False' "$(Test-Path (Join-Path $pc 'deploy-copy' 'log.txt')) $(Test-Path (Join-Path $tools 'log.txt'))" 'install.ps1 and run.ps1 run from the deploy''s own copy, where they log'
    Assert-Equal '' (Get-WrittenInPlace $deploy.Output) 'every script is renamed into place, so a nightly task that starts meanwhile can read its own'
    $tasks = Get-Task $pc
    Assert-Equal 'Start-DXL, Update-Gaming-PC' (($tasks.PSObject.Properties.Name | Sort-Object) -join ', ') 'both scheduled tasks are registered'
    $nightly = $tasks.'Update-Gaming-PC'
    Assert-Equal 'True 00:00' "$($nightly.Trigger.Daily.IsPresent) $($nightly.Trigger.At)" 'the nightly task runs every day at midnight'
    $scriptChanges = Get-ScriptChangeCount $deploy.Output
    $copies = @(Get-Change $deploy.Output '(Copy-Item|Move) ')

    Write-Host '== the same deploy again'
    $again = Invoke-Job $pc 'deploy'
    Assert-Equal '0 True False' "$($again.ExitCode) $($again.Output.Contains(', changed=0 ')) $($deploy.Output.Contains(', changed=0 '))" 'it reports that nothing changed, which the first one did not'

    Write-Host '== the nightly task after that deploy'
    $night = Invoke-Job $pc 'nightly'
    Assert-Equal ($added -join ', ') ((Get-ChangedFile $release $tools '*.ps1') -join ', ') 'it installs every script of the release over the deployed ones'
    Assert-Equal '' ((Get-ChangedFile $src $tools | Where-Object { $_ -in $added }) -join ', ') 'and leaves the deployed scripts that the release does not have'
    Assert-Equal '0 True' "$($night.ExitCode) $($night.Output.Contains("the release's run.ps1 runs"))" 'and runs the release''s run.ps1'
    Assert-Equal '' ((Get-ChangedFile $src (Join-Path $pc 'deploy-copy')) -join ', ') 'and changes nothing in the deploy''s own copy'
    $cut = @(Get-Change $night.Output 'Copy-Item logging\.ps1')[0]

    # The PC has that release now, which knows nothing of the lock, as on every night before the next publish.
    Write-Host '== only one of a deploy and the nightly task changes the scripts, the driver or DXL at a time'
    Rename-Item -LiteralPath $pc -NewName 'deployed'
    $deployed = Join-Path $work 'deployed'
    foreach ($job in 'deploy', 'nightly') {
        $pc = Join-Path $work 'deploy'
        Remove-Item -LiteralPath $pc -Recurse -Force -ErrorAction SilentlyContinue
        Copy-Item -LiteralPath $deployed -Destination $pc -Recurse
        $tools = Join-Path $pc 'tools'

        # Someone waits for the deploy. Nothing starts the nightly task again that night, so it waits on.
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
        Assert-Equal "0 $($job -eq 'deploy') True" "$($waiting.ExitCode) $((Get-ChangedFile $after $tools).Count -eq 0) $($text.Contains(': Starting NVIDIA driver update'))" "${job}: it goes on to the end when the other update ends"
        Assert-Equal '' (Get-Unlocked $text) 'and holds the lock at every change it makes'
    }

    # logging.ps1, because the nightly task needs it before it can install anything.
    Write-Host '== the night after one in which the power failed while the release was being installed'
    $pc = Join-Path $work 'power'
    Copy-Item -LiteralPath $deployed -Destination $pc -Recurse
    $night = Invoke-Job $pc 'nightly' $cut 'power cut'
    Assert-Equal 9 $night.ExitCode 'the first night is cut off'
    $night = Invoke-Job $pc 'nightly'
    Assert-Equal '0 True ' "$($night.ExitCode) $($night.Output.Contains("the release's run.ps1 runs")) $((Get-ChangedFile (Join-Path $deployed 'tools') (Join-Path $pc 'tools')) -join ', ')" 'the next one installs the whole release and leaves nothing of the first'

    # The nightly task of the version before the lock takes none, so only the first deploy with it can meet one.
    Write-Host '== a deploy while the nightly update of an earlier version runs'
    foreach ($also in 'earlier task', 'earlier setup', 'earlier task starts late') {
        $pc = New-Pc $also
        $deploy = Invoke-Job $pc 'deploy' 0 $also
        Assert-Equal '1 True False' "$($deploy.ExitCode) $($deploy.Output.Contains('Run the deploy again when it has finished.')) $($deploy.Output -match 'Starting NVIDIA|Checking for DXL')" "${also}: the deploy stops, says what to do and leaves the driver and DXL alone"
        if ($also -ne 'earlier task starts late') { Assert-Equal $false $deploy.Output.Contains('change 1:') 'and changes nothing' }
    }
    $changed = Get-ChangedFile $before (Join-Path $pc 'tools') | Where-Object { Test-Path -LiteralPath (Join-Path $before $_) }
    Assert-Equal ' nightly-update.ps1' "$changed $(Split-Path -Leaf (Get-TaskScript (Get-Task $pc).'Update-Gaming-PC'))" 'in the last case no script that was there has changed, and the next nightly update takes the lock'

    Write-Host '== a deploy that updates DXL while nobody is signed in'
    $deploy = Invoke-Job (New-Pc 'nobody') 'deploy' 0 'nobody signed in'
    Assert-Equal '0 False' "$($deploy.ExitCode) $($deploy.Output.Contains('Start-DXL runs'))" 'it succeeds, and DXL does not start later with a script that can be the release''s'

    Write-Host '== a deploy in which the driver update fails'
    $pc = New-Pc 'driver'
    $deploy = Invoke-Job $pc 'deploy' ($scriptChanges + 1)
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
        # After a failure every earlier file is back, and what else is there came from the checkout.
        $changed = if ($run.ExitCode -eq 0) { Get-ChangedFile $after $tools }
        else { Get-ChangedFile $before $tools | Where-Object { $_ -notin $new -or (Test-Path -LiteralPath (Join-Path $before $_)) } }
        $working = (Get-Task $run.Pc).PSObject.Properties | Where-Object { Test-Path -LiteralPath (Get-TaskScript $_.Value) } | ForEach-Object Name | Sort-Object
        if ($changed -or "$working" -ne 'Start-DXL Update-Gaming-PC' -or ($run.ExitCode -ne 0) -ne ($run.Output -match 'FAILED step=.* failed on purpose')) {
            "change $($run.FailAt): exit $($run.ExitCode), files that are wrong: $changed, tasks that have their script: $working"
        }
    }
    Assert-Equal '' (@($wrong)[0..2] -join '; ') "each of $($failAt.Count) failures is named, brings every earlier script back, and leaves both tasks with their script"
    # Only deleting the saved copy comes after everything is in place.
    Assert-Equal "$scriptChanges" (($results | Where-Object ExitCode -EQ 0 | ForEach-Object FailAt) -join ', ') 'only the failure of the last one lets the deploy go on'

    # It has no earlier script to go back to and no earlier task.
    Write-Host '== a deploy to a rebuilt PC in which only the second task fails to register'
    $second = @(Get-Change (Invoke-Job (New-Pc 'rebuilt' -Rebuilt) 'deploy').Output 'Register-ScheduledTask')[1]
    $pc = New-Pc 'rebuilt-fails' -Rebuilt
    $deploy = Invoke-Job $pc 'deploy' $second
    Assert-Equal '1 Update-Gaming-PC' "$($deploy.ExitCode) $((Get-Task $pc).PSObject.Properties.Name)" 'the nightly task is there'
    $night = Invoke-Job $pc 'nightly'
    Assert-Equal '0 True ' "$($night.ExitCode) $($night.Output.Contains("the release's run.ps1 runs")) $(Get-Unlocked $night.Output)" 'and it installs the release and holds the lock'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed"
    exit 1
}
Write-Host 'all passed'
