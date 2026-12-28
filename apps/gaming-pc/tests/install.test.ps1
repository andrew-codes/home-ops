# Tests for whose scripts developer/tools holds: the deploy's or the release's. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/install.test.ps1
#
# The ask: a deploy runs the scripts from the checkout it was started from, also when it runs close to
# midnight or over an earlier registration, and the nightly Update-Gaming-PC task still installs the latest
# release.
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
$work = Join-Path ([IO.Path]::GetTempPath()) "install-test-$([guid]::NewGuid())"
$tools = Join-Path $work 'tools'
$release = Join-Path $work 'release'
$releaseZip = Join-Path $work 'update-gaming-pc.zip'
$calls = Join-Path $work 'calls.jsonl'

# The files that are in only one of the two folders or differ between them. log.txt is what logging.ps1 writes
# beside the scripts.
function Get-ChangedFile([string]$Expected, [string]$Actual, [string]$Filter = '*') {
    $listings = foreach ($folder in $Expected, $Actual) {
        , @(Get-ChildItem -LiteralPath $folder -Recurse -File -Filter $Filter | Where-Object Name -ne 'log.txt' | ForEach-Object {
                [pscustomobject]@{ Path = [IO.Path]::GetRelativePath($folder, $_.FullName); Hash = (Get-FileHash -LiteralPath $_.FullName).Hash }
            })
    }
    (Compare-Object $listings[0] $listings[1] -Property Path, Hash | ForEach-Object Path | Sort-Object -Unique) -join ', '
}
function Invoke-WithFakes([string]$Script, [string]$Now) {
    $output = & (Get-Process -Id $PID).Path -NoProfile -File $fakes -Script $Script -ReleaseZip $releaseZip -Calls $calls -Now $Now 2>&1 | Out-String
    return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
}

try {
    New-Item -ItemType Directory -Path $work, $release | Out-Null
    # What the deploy's copy leaves in developer/tools.
    Copy-Item -LiteralPath $src -Destination $tools -Recurse

    # A release from before the checkout, packed as publish-github-release.ts packs it: every script at the
    # top of the zip, each different from the checkout's, and one the checkout no longer has.
    Get-ChildItem -LiteralPath $src -Filter *.ps1 | ForEach-Object {
        Set-Content -LiteralPath (Join-Path $release $_.Name) -Value ((Get-Content -LiteralPath $_.FullName -Raw) + "`n# as released")
    }
    Set-Content -LiteralPath (Join-Path $release 'retired.ps1') -Value '# as released'
    Set-Content -LiteralPath (Join-Path $release 'run.ps1') -Value "Write-Host 'the release''s run.ps1 ran'"
    [IO.Compression.ZipFile]::CreateFromDirectory($release, $releaseZip)

    Write-Host '== install.ps1, as a deploy 10 minutes before midnight runs it'
    $install = Invoke-WithFakes (Join-Path $tools 'install.ps1') '2026-12-23T23:50:00'
    if ($install.ExitCode -ne 0) { Write-Host $install.Output }
    Assert-Equal 0 $install.ExitCode 'install.ps1 succeeds'
    Assert-Equal '' (Get-ChangedFile $src $tools) 'developer/tools holds exactly the checkout''s files afterwards'

    $registered = @{}
    Get-Content -LiteralPath $calls | ConvertFrom-Json | ForEach-Object { $registered[$_.Name] = $_.Task }
    Assert-Equal 'Start-DXL, Update-Gaming-PC' (($registered.Keys | Sort-Object) -join ', ') 'both scheduled tasks are registered'
    $trigger = $registered['Update-Gaming-PC'].Trigger
    Assert-Equal '2026-12-25 00:00:00' ('{0:yyyy-MM-dd HH:mm:ss}' -f $trigger.At) 'the nightly task first starts a day later, not during the deploy'
    Assert-Equal $true $trigger.Daily.IsPresent 'and every day from then on'

    Write-Host '== the script the nightly Update-Gaming-PC task runs'
    $nightlyScript = [regex]::Match($registered['Update-Gaming-PC'].Action.Argument, '-File "([^"]+)"').Groups[1].Value
    $nightly = Invoke-WithFakes $nightlyScript '2026-12-25T00:00:00'
    Assert-Equal '' (Get-ChangedFile $release $tools '*.ps1') 'it installs the release''s scripts over the deployed ones'
    Assert-Equal $true $nightly.Output.Contains("the release's run.ps1 ran") 'and runs the release''s run.ps1'

    # Every minute of a day, because a deploy can start at any time. The dates: the two on which New York
    # changes its clocks, a leap day and the end of a year.
    Write-Host '== the first start, for a deploy at any minute of the day'
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $src 'install.ps1'), [ref]$null, [ref]$null)
    . ([scriptblock]::Create($ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-FirstSelfUpdateStart' }, $true).Extent.Text))
    $minutes = 0
    $wrong = foreach ($day in '2026-03-08', '2026-11-01', '2028-02-29', '2026-12-31') {
        for ($at = [datetime]$day; $at -lt ([datetime]$day).AddDays(1); $at = $at.AddMinutes(1)) {
            $minutes++
            $first = Get-FirstSelfUpdateStart $at
            $away = ($first - $at).TotalHours
            if ($first.TimeOfDay.Ticks -ne 0 -or $away -le 6 -or $away -gt 30) { "$at -> $first" }
        }
    }
    Assert-Equal 5760 $minutes 'every minute of 4 days is tried'
    Assert-Equal '' (@($wrong)[0..2] -join '; ') 'it is the first midnight more than 6 hours away'
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) {
    Write-Host "$($script:Failures) check(s) failed"
    exit 1
}
Write-Host 'all passed'
