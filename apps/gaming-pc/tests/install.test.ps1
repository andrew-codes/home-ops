# Tests for whose scripts developer/tools holds: the deploy's or the release's. Run with:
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
$release = Join-Path $work 'release'
$releaseZip = Join-Path $work 'update-gaming-pc.zip'
$before = Join-Path $work 'before'

# The files that are in only one of the two folders or differ between them, without what the scripts write beside
# themselves: their log and the update lock.
function Get-ChangedFile([string]$Expected, [string]$Actual, [string]$Filter = '*') {
    $listings = foreach ($folder in $Expected, $Actual) {
        , @(Get-ChildItem -LiteralPath $folder -Recurse -File -Filter $Filter | Where-Object Name -NotIn 'log.txt', 'update.lock' | ForEach-Object {
                [pscustomobject]@{ Path = [IO.Path]::GetRelativePath($folder, $_.FullName); Hash = (Get-FileHash -LiteralPath $_.FullName).Hash }
            })
    }
    (Compare-Object $listings[0] $listings[1] -Property Path, Hash | ForEach-Object Path | Sort-Object -Unique) -join ', '
}
# The PC as a deploy finds it after it made its own copy of src/, or after the deploy replaced the scripts too.
function New-Pc([string]$Name, [switch]$Deployed) {
    $pc = Join-Path $work $Name
    New-Item -ItemType Directory -Path $pc | Out-Null
    Copy-Item -LiteralPath $(if ($Deployed) { $after } else { $before }) -Destination (Join-Path $pc 'tools') -Recurse
    Copy-Item -LiteralPath $src -Destination (Join-Path $pc 'deploy-copy') -Recurse
    return $pc
}
function Invoke-Fake([string]$Pc, [string]$Script, [string[]]$With = @()) {
    $output = & $pwsh -NoProfile -File $fakes -Script $Script -ReleaseZip $releaseZip -Tasks (Join-Path $Pc 'tasks.json') @With 2>&1 | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
}
function Invoke-Switch([string]$Pc) { Invoke-Fake $Pc (Join-Path $Pc 'deploy-copy' 'switch-scripts.ps1') '-Tools', (Join-Path $Pc 'tools') }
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
    Set-Content -LiteralPath (Join-Path $release 'run.ps1') -Value "Write-Host 'the release''s run.ps1 ran'; Step-FakeChange 'the release''s run.ps1'"
    [IO.Compression.ZipFile]::CreateFromDirectory($release, $releaseZip)

    # What an earlier deploy and the nightly runs after it left in developer/tools.
    Copy-Item -LiteralPath $release -Destination $before -Recurse
    New-Item -ItemType Directory -Path (Join-Path $before 'dxl'), (Join-Path $before 'fancontrol') | Out-Null
    Set-Content -LiteralPath (Join-Path $before 'dxl' 'dxl.exe') -Value 'DXL'
    Set-Content -LiteralPath (Join-Path $before 'dxl' 'PACKAGE_MANIFEST.json') -Value '{ "Version": "0.7" }'
    Set-Content -LiteralPath (Join-Path $before 'gsync.exe') -Value 'gsync-toggle'
    Set-Content -LiteralPath (Join-Path $before 'fancontrol' 'retired.json') -Value '{}'
    # What is right after a deploy: the checkout's files, and the two things that are not scripts.
    $after = Join-Path $work 'after'
    Copy-Item -LiteralPath $src -Destination $after -Recurse
    Copy-Item -LiteralPath (Join-Path $before 'dxl'), (Join-Path $before 'gsync.exe') -Destination $after -Recurse

    Write-Host '== a deploy'
    $pc = New-Pc 'deploy'
    $tools = Join-Path $pc 'tools'
    $switch = Invoke-Switch $pc
    if ($switch.ExitCode -ne 0) { Write-Host $switch.Output }
    Assert-Equal 0 $switch.ExitCode 'the switch succeeds'
    Assert-Equal '' (Get-ChangedFile $after $tools) 'developer/tools holds exactly the checkout''s files, DXL and gsync.exe'
    $tasks = Get-Task $pc
    Assert-Equal 'Start-DXL, Update-Gaming-PC' (($tasks.PSObject.Properties.Name | Sort-Object) -join ', ') 'both scheduled tasks are registered'
    $nightly = $tasks.'Update-Gaming-PC'
    Assert-Equal 'True 00:00' "$($nightly.Trigger.Daily.IsPresent) $($nightly.Trigger.At)" 'the nightly task runs every day at midnight'

    Write-Host '== the script the nightly Update-Gaming-PC task runs'
    $nightlyScript = [regex]::Match($nightly.Action.Argument, '-File "([^"]+)"').Groups[1].Value
    $night = Invoke-Fake $pc $nightlyScript
    Assert-Equal $added (Get-ChangedFile $release $tools '*.ps1') 'it installs every script of the release over the deployed ones'
    Assert-Equal '' (Get-ChangedFile $src $tools $added) 'and leaves the deployed script that the release does not have'
    Assert-Equal $true $night.Output.Contains("the release's run.ps1 ran") 'and runs the release''s run.ps1'
    Assert-Equal '' (Get-ChangedFile $src (Join-Path $pc 'deploy-copy')) 'and changes nothing in the deploy''s own copy'

    # The three jobs that change the scripts in use, the driver or DXL. Each runs in the state a deploy leaves.
    Write-Host '== only one of a deploy and the nightly self-update changes the scripts, the driver or DXL at a time'
    $jobs = @(
        @{ Name = 'replacing the scripts'; Script = 'deploy-copy/switch-scripts.ps1'; Tools = $true; Says = 'FAILED step=wait for the nightly self-update Another update still runs after 30 minutes.' }
        @{ Name = 'the deploy''s driver and DXL step'; Script = 'deploy-copy/run.ps1'; Tools = $true; Says = 'Nothing was updated: Another update still runs after 30 minutes.' }
        @{ Name = 'the nightly self-update'; Script = 'tools/update-self.ps1'; Tools = $false; Says = 'Nothing was updated: Another update still runs after 30 minutes.' }
    )
    foreach ($job in $jobs) {
        $pc = New-Pc "lock-$($job.Name -replace '\W', '-')" -Deployed
        $tools = Join-Path $pc 'tools'
        $script = Join-Path $pc $job.Script
        Copy-Item -LiteralPath $tools -Destination (Join-Path $pc 'tools-at-start') -Recurse

        $lock = [IO.File]::Open((Join-Path $tools 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        try { $blocked = Invoke-Fake $pc $script $(if ($job.Tools) { '-Tools', $tools }) }
        finally { $lock.Dispose() }
        Assert-Equal '1 changes: 0' "$($blocked.ExitCode) $([regex]::Match($blocked.Output, 'changes: \d+').Value)" "$($job.Name) changes nothing while another update runs"
        Assert-Equal $true $blocked.Output.Contains($job.Says) 'and says after 30 minutes why it stops'
        Assert-Equal '' (Get-ChangedFile (Join-Path $pc 'tools-at-start') $tools) 'and every file is as it was'

        # The other update ends while this one waits.
        $lock = [IO.File]::Open((Join-Path $tools 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        $output = Join-Path $pc 'output.txt'
        $waiting = Start-Process $pwsh -PassThru -RedirectStandardOutput $output -ArgumentList (@('-NoProfile', '-File', $fakes, '-Script', $script,
                '-ReleaseZip', $releaseZip, '-Tasks', (Join-Path $pc 'tasks.json')) + $(if ($job.Tools) { '-Tools', $tools }))
        try { while (-not $waiting.HasExited -and -not (Select-String -LiteralPath $output -SimpleMatch 'Waiting up to 30 minutes' -Quiet)) { Start-Sleep -Milliseconds 20 } }
        finally { $lock.Dispose() }
        $waiting.WaitForExit()
        $text = Get-Content -LiteralPath $output -Raw
        Assert-Equal $true ($text -match 'changes: [1-9]') 'it goes on when the other update ends'
        Assert-Equal '' ((Select-String -InputObject $text -Pattern 'without the lock: .*' -AllMatches).Matches.Value -join '; ') 'and holds the lock at every change it makes'
        if ($job.Script -eq 'deploy-copy/run.ps1') {
            Assert-Equal $true $text.Contains('DXL is already on the latest version (0.7)') 'and checks the DXL in developer/tools, not one of the deploy''s own'
        }
    }

    Write-Host '== a deploy after one that was cut off while it replaced the scripts'
    $pc = New-Pc 'cut-off'
    Copy-Item -LiteralPath (Join-Path $before 'run.ps1') -Destination (New-Item -ItemType Directory -Path (Join-Path $pc 'tools-before-deploy')).FullName
    Copy-Item -LiteralPath (Join-Path $src 'run.ps1') -Destination (Join-Path $pc 'tools')
    $switch = Invoke-Switch $pc
    Assert-Equal '0 ' "$($switch.ExitCode) $(Get-ChangedFile $after (Join-Path $pc 'tools'))" 'it leaves the checkout''s scripts'
    Assert-Equal $false (Test-Path -LiteralPath (Join-Path $pc 'tools-before-deploy')) 'and the saved copy is gone'

    # Every change to a file or a task that the switch makes, because a full disk, a locked file or Task
    # Scheduler can fail any of them.
    Write-Host '== a deploy in which one change fails'
    $changes = [int][regex]::Match((Invoke-Switch (New-Pc 'count')).Output, 'changes: (\d+)').Groups[1].Value
    $runs = 1..$changes | ForEach-Object { [pscustomobject]@{ FailAt = $_; Pc = New-Pc "fail-$_" } }
    $results = $runs | ForEach-Object -ThrottleLimit 4 -Parallel {
        $output = & $using:pwsh -NoProfile -File $using:fakes -Script (Join-Path $_.Pc 'deploy-copy' 'switch-scripts.ps1') -ReleaseZip $using:releaseZip `
            -Tasks (Join-Path $_.Pc 'tasks.json') -Tools (Join-Path $_.Pc 'tools') -FailAt $_.FailAt 2>&1 | Out-String
        [pscustomobject]@{ FailAt = $_.FailAt; Pc = $_.Pc; ExitCode = $LASTEXITCODE; Output = $output }
    }
    $wrong = foreach ($run in $results) {
        $whole = if ($run.ExitCode -eq 0) { $after } else { $before }
        $changed = Get-ChangedFile $whole (Join-Path $run.Pc 'tools')
        $registered = ((Get-Task $run.Pc).PSObject.Properties.Name | Sort-Object) -join ', '
        if ($changed -or $registered -ne 'Start-DXL, Update-Gaming-PC' -or ($run.ExitCode -ne 0) -ne ($run.Output -match 'FAILED step=.* failed on purpose')) {
            "change $($run.FailAt): exit $($run.ExitCode), tasks: $registered, files that are wrong: $changed"
        }
    }
    Assert-Equal '' (@($wrong)[0..2] -join '; ') "each of $changes failures leaves one whole set of scripts and both tasks, and is named"
    # Only deleting the saved copy comes after everything is in place.
    Assert-Equal "$changes" (($results | Where-Object ExitCode -EQ 0 | ForEach-Object FailAt) -join ', ') 'only the failure of the last change lets the deploy go on'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed"
    exit 1
}
Write-Host 'all passed'
