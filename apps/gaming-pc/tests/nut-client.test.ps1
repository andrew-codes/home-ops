# Tests for the deploy's WinNUT-Client step: src/nut-client.ps1,
# src/configure-nut-client.ps1 and scripts/tasks/nut-client.yml. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/nut-client.test.ps1
#
# What they hold, from the ask that the gaming PC deploy stopped failing at this
# step and that its no_log values are never printed while its error is shown:
#   - WinNUT-Client.exe is found where winget's real installers put it.
#   - The reason the step prints never holds the NUT monitor password, the
#     monitor username or the server address, as given or with its whitespace
#     collapsed, in any letter case, whichever step failed, loading the
#     script's own files included (bounded checks).
#   - The reason the deploy shows is withheld whenever one of them or the
#     Windows password is anywhere in the step's message, stderr or stdout, so
#     no excerpt shows part of one (bounded check of the Report task).
#   - After a passing step no client that read older settings runs; while the
#     user is signed in one with the current settings runs in their session and
#     none outside it; none starts beside one already there; and a client the
#     step stops that does not exit fails it (bounded check of
#     Start-WinNutClient against stand-ins for the user's processes and the
#     sign-in task).
#   - A sign-in task someone disabled or changed is registered again.
#   - The script and the Ansible tasks around it show that reason and nothing
#     else when the step fails, and report a change only when there was one.
# Registry, DPAPI, CIM and Task Scheduler need Windows;
# tests/nut-client.check.yml runs the step there. The Ansible part needs
# ansible-playbook and stands in for ansible.windows.win_shell, which would
# need a Windows host.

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
function Assert-True {
    param([bool]$Condition, [string]$What)
    Assert-Equal $true $Condition $What
}

# Part of this runs configure-nut-client.ps1 itself, which on Windows would
# write the signed-in account's real WinNUT-Client settings.
if ($IsWindows) {
    Write-Host 'FAIL nut-client.test.ps1 runs on Linux or macOS only: on Windows it would change the signed-in account''s WinNUT-Client settings.'
    exit 1
}

$src = Join-Path $PSScriptRoot '..' 'src'
function Write-Log { param([string]$Message) }
. (Join-Path $src 'nut-client.ps1')
# Hide-NutClientSecret and Format-NutClientFailure. The step itself must not
# run here: it would load logging.ps1 over the Write-Log above and write a
# log.txt into src.
$loaded = . (Join-Path $src 'configure-nut-client.ps1') *>&1 | Out-String

# Values shaped like deploy.ts's: a monitor account, its password and an
# address. 192.0.2.0/24 is the documentation range, never a real host.
$monitorUser = 'upsmon-gaming'
$monitorPassword = 'Tr0ub4dor-NUT-pass'
$serverAddress = '192.0.2.10'
$secrets = @($monitorPassword, $monitorUser, $serverAddress)
function Test-HoldsSecret([string]$Text) {
    foreach ($value in $secrets) {
        if ($Text.IndexOf($value, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
    return $false
}

$work = Join-Path ([IO.Path]::GetTempPath()) ("nut-client-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Write-Host '== loading the scripts'
    Assert-Equal '' $loaded.Trim() 'dot-sourcing configure-nut-client.ps1 defines its functions and runs no step'

    Write-Host '== locating WinNUT-Client.exe'

    function New-Exe([string]$Folder) {
        New-Item -ItemType Directory -Path $Folder -Force | Out-Null
        $exe = Join-Path $Folder 'WinNUT-Client.exe'
        Set-Content -LiteralPath $exe -Value ''
        return $exe
    }
    $env:LOCALAPPDATA = Join-Path $work 'Local'
    ${env:ProgramFiles(x86)} = Join-Path $work 'Program Files (x86)'
    $env:ProgramFiles = Join-Path $work 'Program Files'

    # The uninstall entry WinNUT-Setup.msi 2.2.8719 writes (its Property table:
    # ProductName WinNUT, no ARPINSTALLLOCATION) and its files in
    # [ProgramFilesFolder]\WinNUT-client.
    $msiEntry = [pscustomobject]@{ DisplayName = 'WinNUT'; Publisher = 'NUTDotNet'; DisplayVersion = '2.2.8719'; InstallLocation = $null }
    $msiExe = New-Exe (Join-Path ${env:ProgramFiles(x86)} 'WinNUT-client')
    $found = Find-WinNutClientExecutable -Directory (Get-WinNutClientCandidateDirectory -UninstallEntry @($msiEntry))
    Assert-Equal $msiExe $found 'the MSI install, registered as WinNUT with no folder, is found in Program Files (x86)'
    Remove-Item -Recurse -Force ${env:ProgramFiles(x86)}

    $perUserExe = New-Exe (Join-Path $env:LOCALAPPDATA 'Programs' 'WinNUT-client')
    $found = Find-WinNutClientExecutable -Directory (Get-WinNutClientCandidateDirectory -UninstallEntry @($msiEntry))
    Assert-Equal $perUserExe $found 'a per-user MSI install in LOCALAPPDATA\Programs is found'
    Remove-Item -Recurse -Force (Join-Path $env:LOCALAPPDATA 'Programs')

    # The entry winget writes for the portable zip: the package name and its
    # folder under WinGet\Packages, with WinNUT-Client.exe at its top
    # (RelativeFilePath in the manifest).
    $portableFolder = Join-Path $env:LOCALAPPDATA 'Microsoft' 'WinGet' 'Packages' 'nutdotnet.WinNUT_Microsoft.Winget.Source_8wekyb3d8bbwe'
    $portableExe = New-Exe $portableFolder
    $portableEntry = [pscustomobject]@{ DisplayName = 'WinNUT'; Publisher = 'NUT Dot Net'; DisplayVersion = '2.2.8719'; InstallLocation = "$portableFolder\" }
    $found = Find-WinNutClientExecutable -Directory (Get-WinNutClientCandidateDirectory -UninstallEntry @($msiEntry, $portableEntry))
    Assert-Equal $portableExe $found 'the portable install is found in the folder its entry records'

    $other = [pscustomobject]@{ DisplayName = 'WinMerge'; InstallLocation = $portableFolder }
    $dirs = Get-WinNutClientCandidateDirectory -UninstallEntry @($other)
    Assert-True ($dirs -notcontains $portableFolder) 'another program''s entry adds no folder'
    Remove-Item -Recurse -Force $portableFolder

    $found = Find-WinNutClientExecutable -Directory (Get-WinNutClientCandidateDirectory -UninstallEntry @($msiEntry))
    Assert-Equal $null $found 'no WinNUT-Client.exe anywhere gives nothing'

    Write-Host '== hiding the NUT settings (bounded check)'

    # Every message up to 4 characters over a, A and *, against every three
    # secrets up to 2 characters over a and *. '*' is the replacement's own
    # character, so this reaches a replacement joining its neighbours into a
    # secret; A against a is the letter case.
    function Get-Words([char[]]$Alphabet, [int]$MaxLength) {
        $words = [Collections.Generic.List[string]]@('')
        $level = @('')
        for ($n = 1; $n -le $MaxLength; $n++) {
            $level = @(foreach ($w in $level) { foreach ($c in $Alphabet) { "$w$c" } })
            $words.AddRange([string[]]$level)
        }
        return $words
    }
    $messages = Get-Words @('a', 'A', '*') 4
    $secretWords = Get-Words @('a', '*') 2
    $cases = 0
    $leaks = 0
    $altered = 0
    $firstLeak = $null
    $firstAltered = $null
    foreach ($s1 in $secretWords) {
        foreach ($s2 in $secretWords) {
            foreach ($s3 in $secretWords) {
                $set = @($s1, $s2, $s3) | Where-Object { $_ }
                foreach ($message in $messages) {
                    $cases++
                    $out = Hide-NutClientSecret -Text $message -Secret @($s1, $s2, $s3)
                    $holds = $false
                    foreach ($value in $set) {
                        if ($out.IndexOf($value, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $holds = $true }
                    }
                    if ($holds) {
                        $leaks++
                        if (-not $firstLeak) { $firstLeak = "'$message' with '$s1','$s2','$s3' gave '$out'" }
                    }
                    $inMessage = $false
                    foreach ($value in $set) {
                        if ($message.IndexOf($value, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $inMessage = $true }
                    }
                    if (-not $inMessage -and $out -cne $message) {
                        $altered++
                        if (-not $firstAltered) { $firstAltered = "'$message' with '$s1','$s2','$s3' gave '$out'" }
                    }
                }
            }
        }
    }
    Assert-Equal 0 $leaks "no output of $cases cases holds a secret in any letter case (first: $firstLeak)"
    Assert-Equal 0 $altered "a message that holds no secret comes back unchanged (first: $firstAltered)"

    Write-Host '== the failure line'

    try {
        throw [System.Net.Sockets.SocketException]::new(10061)
    }
    catch {
        $plain = $_
    }
    $line = Format-NutClientFailure -Step 'start' -ErrorRecord $plain -Secret $secrets
    Assert-True ($line -match '^FAILED step=start System\.Net\.Sockets\.SocketException: .+ \(nut-client\.test\.ps1:\d+\)$') "a failure names its step, exception type, message and line: $line"

    try {
        throw "Could not sign in as $($monitorUser.ToUpper()) with password $monitorPassword to ${serverAddress}:3493`nretrying"
    }
    catch {
        $withSecrets = $_
    }
    $line = Format-NutClientFailure -Step 'settings' -ErrorRecord $withSecrets -Secret $secrets
    Assert-True (-not (Test-HoldsSecret $line)) "a message with the secrets keeps none of them: $line"
    Assert-True ($line -match '^FAILED step=settings .*as \*\*\* with password \*\*\* to \*\*\*:3493 retrying') 'their places stay marked and the message stays on one line'

    # Every message up to 4 characters over q, Q, a space and a line break,
    # with every password up to 3 characters over q and a space, through the
    # whole failure line, which puts the message on one line. q is in none of
    # the line's own words.
    $lineCases = 0
    $lineLeaks = 0
    $firstLineLeak = $null
    foreach ($password in (Get-Words @('q', ' ') 3 | Where-Object { $_.Trim() })) {
        $forms = @($password, ($password -replace '\s+', ' '))
        foreach ($message in (Get-Words @('q', 'Q', ' ', "`n") 4)) {
            $lineCases++
            $record = [System.Management.Automation.ErrorRecord]::new([Exception]::new($message), 'check', 'NotSpecified', $null)
            $out = Format-NutClientFailure -Step 'settings' -ErrorRecord $record -Secret @($password)
            if (@($forms | Where-Object { $out.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0) {
                $lineLeaks++
                if (-not $firstLineLeak) { $firstLineLeak = "'$($message -replace "`n", '\n')' with '$password' gave '$out'" }
            }
        }
    }
    Assert-Equal 0 $lineLeaks "no failure line of $lineCases cases holds the password, as given or collapsed (first: $firstLineLeak)"

    Write-Host '== where WinNUT-Client runs after the step (bounded check)'

    # Start-WinNutClient runs against stand-ins for what it reads and drives on
    # Windows: the user's processes and the sign-in task. Each session the user
    # is signed in to has sihost.exe and taskhostw.exe, and explorer.exe unless
    # Explorer is restarting. Like the real task, the stand-in starts one client
    # in the user's first session, ignores a start while its client runs
    # (IgnoreNew), starts nothing with nobody signed in, and stopping it ends the
    # client it started. A stuck client survives both kinds of stop, and for
    # one of them the owner lookup fails once it has been asked to stop, so
    # only its process id still shows it.
    function Invoke-StartCase([bool]$Stale, [object[]]$Clients, [int[]]$UserSessions, [bool]$ExplorerRunning = $true) {
        $world = @{ Clients = @($Clients); NextId = 1000 }
        $shells = @(foreach ($session in $UserSessions) {
                foreach ($name in @('sihost.exe', 'taskhostw.exe') + @(if ($ExplorerRunning) { 'explorer.exe' })) {
                    [pscustomobject]@{ Name = $name; ProcessId = 500 + $session; SessionId = $session }
                }
            })
        function Get-NutClientUserProcess {
            @($shells) + @($world.Clients | Where-Object { -not $_.OwnerHidden } |
                ForEach-Object { [pscustomobject]@{ Name = 'WinNUT-Client.exe'; ProcessId = $_.ProcessId; SessionId = $_.SessionId } })
        }
        function Get-Process { [CmdletBinding()] param([int[]]$Id) $world.Clients | Where-Object { $Id -contains $_.ProcessId } | ForEach-Object { [pscustomobject]@{ Id = $_.ProcessId } } }
        function Stop-Process {
            [CmdletBinding()] param([int]$Id, [switch]$Force)
            $world.Clients | Where-Object { $_.ProcessId -eq $Id -and $_.OwnerFailsAfterStop } | ForEach-Object { $_.OwnerHidden = $true }
            $world.Clients = @($world.Clients | Where-Object { $_.ProcessId -ne $Id -or $_.Stuck })
        }
        function Wait-Process { [CmdletBinding()] param([int[]]$Id, [int]$Timeout) }
        function Start-Sleep { [CmdletBinding()] param([int]$Milliseconds) }
        function Get-ScheduledTask {
            [CmdletBinding()] param([string]$TaskName)
            [pscustomobject]@{ State = if (@($world.Clients | Where-Object FromTask).Count) { 'Running' } else { 'Ready' } }
        }
        function Stop-ScheduledTask { [CmdletBinding()] param([string]$TaskName) $world.Clients = @($world.Clients | Where-Object { -not $_.FromTask -or $_.Stuck }) }
        function Start-ScheduledTask {
            [CmdletBinding()] param([string]$TaskName)
            if (@($world.Clients | Where-Object FromTask).Count -or $UserSessions.Count -eq 0) { return }
            $world.Clients += [pscustomobject]@{ ProcessId = ($world.NextId++); SessionId = $UserSessions[0]; Current = $true; FromTask = $true; Stuck = $false; OwnerFailsAfterStop = $false; OwnerHidden = $false }
        }
        function Get-ScheduledTaskInfo { [CmdletBinding()] param([string]$TaskName) [pscustomobject]@{ LastTaskResult = 0 } }

        $result = $null
        $failure = $null
        try {
            $result = Start-WinNutClient -SettingsStale $Stale -TimeoutSeconds 0
        }
        catch {
            $failure = $_.Exception.Message
        }
        return [pscustomobject]@{ Outcome = $result.Outcome; Stopped = $result.Stopped; Failure = $failure; After = @($world.Clients) }
    }
    function New-Client([int]$Id, [hashtable]$Placement, [bool]$Stale) {
        [pscustomobject]@{ ProcessId = $Id; SessionId = $Placement.SessionId; Current = -not $Stale; FromTask = [bool]$Placement.FromTask; Stuck = $false; OwnerFailsAfterStop = $false; OwnerHidden = $false }
    }

    # Every case of: settings stale or not; up to two running clients, each in
    # session 0 (where an SSH session's processes land) or in session 1 or 2,
    # started there by the task or by hand, at most one by the task, and none
    # or the first of them stuck, with its owner lookup working or failing
    # after the stop; the user signed in to none, one or both of sessions 1
    # and 2; and Explorer running or restarting.
    $placements = @(
        @{ SessionId = 0; FromTask = $false },
        @{ SessionId = 1; FromTask = $false }, @{ SessionId = 1; FromTask = $true },
        @{ SessionId = 2; FromTask = $false }, @{ SessionId = 2; FromTask = $true })
    $clientSets = @(, @()) + @($placements | ForEach-Object { , @($_) }) +
    @(foreach ($a in $placements) { foreach ($b in $placements) { if (-not ($a.FromTask -and $b.FromTask)) { , @($a, $b) } } })
    $userSessionSets = @(, @()) + @(, @(1)) + @(, @(2)) + @(, @(1, 2))
    $startCases = 0
    $startFailures = [Collections.Generic.List[string]]::new()
    foreach ($stale in $true, $false) {
        foreach ($set in $clientSets) {
            foreach ($stuckFirst in @('no') + @(if ($set.Count) { 'yes', 'owner-lookup-fails' })) {
                foreach ($userSessions in $userSessionSets) {
                    foreach ($explorer in @($true) + @(if ($userSessions.Count) { $false })) {
                        $startCases++
                        $id = 100
                        $clients = @(foreach ($p in $set) { New-Client ($id++) $p $stale })
                        if ($stuckFirst -ne 'no') { $clients[0].Stuck = $true; $clients[0].OwnerFailsAfterStop = $stuckFirst -eq 'owner-lookup-fails' }
                        $result = Invoke-StartCase -Stale $stale -Clients $clients -UserSessions $userSessions -ExplorerRunning $explorer
                        $after = $result.After
                        $signedIn = $userSessions.Count -gt 0
                        $mustStop = @($clients | Where-Object { $stale -or ($signedIn -and $userSessions -notcontains $_.SessionId) })
                        $keptInSession = @($clients | Where-Object { $userSessions -contains $_.SessionId -and @($after.ProcessId) -contains $_.ProcessId })
                        $started = @($after | Where-Object { $_.ProcessId -ge 1000 })
                        $what = "stale=$stale clients=[$(($clients | ForEach-Object { '{0}{1}{2}{3}' -f $_.SessionId, $(if ($_.FromTask) { 'task' }), $(if ($_.Stuck) { 'stuck' }), $(if ($_.OwnerFailsAfterStop) { '-owner-lookup-fails' }) }) -join ',')] signed-in=[$($userSessions -join ',')] explorer=$explorer -> left=[$(($after | ForEach-Object SessionId) -join ',')] $($result.Outcome) stopped=$($result.Stopped) $($result.Failure)"

                        if (@($mustStop | Where-Object Stuck).Count -gt 0) {
                            if (-not $result.Failure) { $startFailures.Add("a client that did not exit passed as stopped: $what") }
                            continue
                        }
                        if ($result.Failure) { $startFailures.Add("the step failed: $what"); continue }
                        if (@($after | Where-Object { -not $_.Current }).Count -gt 0) { $startFailures.Add("a client with older settings still runs: $what") }
                        if ($signedIn -and @($after | Where-Object { $_.Current -and $userSessions -contains $_.SessionId }).Count -eq 0) { $startFailures.Add("no current client runs in the user's session: $what") }
                        if ($signedIn -and @($after | Where-Object { $userSessions -notcontains $_.SessionId }).Count -gt 0) { $startFailures.Add("a client still runs outside the user's session: $what") }
                        if ($keptInSession.Count -gt 0 -and $started.Count -gt 0) { $startFailures.Add("a second client starts beside one already there: $what") }
                        if ($result.Stopped -ne $mustStop.Count) { $startFailures.Add("it reports $($result.Stopped) stopped, not $($mustStop.Count): $what") }
                    }
                }
            }
        }
    }
    Assert-Equal 0 $startFailures.Count "all $startCases cases keep the rule$(if ($startFailures.Count) { "; first: $($startFailures[0])" })"

    Write-Host '== what the start step reports'

    $task1 = @{ SessionId = 1; FromTask = $true }
    $hand0 = @{ SessionId = 0; FromTask = $false }
    foreach ($example in @(
            @{ What = 'a first run, signed in, no client'; Stale = $true; Clients = @(); Sessions = @(1); Outcome = 'Started'; Stopped = 0 }
            @{ What = 'changed settings with the task''s client in the session'; Stale = $true; Clients = @($task1); Sessions = @(1); Outcome = 'Restarted'; Stopped = 1 }
            @{ What = 'changed settings while Explorer restarts'; Stale = $true; Clients = @($task1); Sessions = @(1); Explorer = $false; Outcome = 'Restarted'; Stopped = 1 }
            @{ What = 'changed settings with nobody signed in and a client in session 0'; Stale = $true; Clients = @($hand0); Sessions = @(); Outcome = 'AtSignIn'; Stopped = 1 }
            @{ What = 'unchanged settings with the task''s client in the session'; Stale = $false; Clients = @($task1); Sessions = @(1); Outcome = 'Present'; Stopped = 0 }
            @{ What = 'unchanged settings with a second client in session 0'; Stale = $false; Clients = @($task1, $hand0); Sessions = @(1); Outcome = 'Present'; Stopped = 1 }
            @{ What = 'unchanged settings with only a client in session 0'; Stale = $false; Clients = @($hand0); Sessions = @(1); Outcome = 'Started'; Stopped = 1 }
            @{ What = 'unchanged settings with nobody signed in and no client'; Stale = $false; Clients = @(); Sessions = @(); Outcome = 'AtSignIn'; Stopped = 0 }
        )) {
        $id = 100
        $clients = @(foreach ($p in $example.Clients) { New-Client ($id++) $p $example.Stale })
        $result = Invoke-StartCase -Stale $example.Stale -Clients $clients -UserSessions $example.Sessions -ExplorerRunning ($example.Explorer -ne $false)
        Assert-Equal "$($example.Outcome) stopped=$($example.Stopped)" "$($result.Outcome) stopped=$($result.Stopped)$($result.Failure)" $example.What
    }

    Write-Host '== the sign-in task'

    # Shaped like what Get-ScheduledTask returns for the task
    # Set-WinNutClientAutoStart registers for DESKTOP-4F2K9QZ\player.
    $exe = 'C:\Program Files (x86)\WinNUT-client\WinNUT-Client.exe'
    function New-TaskReading {
        [pscustomobject]@{
            State     = 'Ready'
            Actions   = @([pscustomobject]@{ Execute = $exe })
            Triggers  = @([pscustomobject]@{ CimClass = [pscustomobject]@{ CimClassName = 'MSFT_TaskLogonTrigger' }; Enabled = $true; UserId = 'DESKTOP-4F2K9QZ\player'; StartBoundary = $null; EndBoundary = $null })
            Principal = [pscustomobject]@{ UserId = 'player'; LogonType = 'Interactive'; RunLevel = 'Limited' }
            Settings  = [pscustomobject]@{ Enabled = $true; DisallowStartIfOnBatteries = $false; StopIfGoingOnBatteries = $false; ExecutionTimeLimit = 'PT0S'; MultipleInstances = 'IgnoreNew' }
        }
    }
    function Test-Reading($Task) { Test-WinNutClientTaskCurrent -Task $Task -Executable $exe -User 'DESKTOP-4F2K9QZ\player' }
    Assert-True (Test-Reading (New-TaskReading)) 'the task as registered is kept'
    $t = New-TaskReading; $t.Triggers[0].UserId = 'player'
    Assert-True (Test-Reading $t) 'and with the user given without its domain'
    $t = New-TaskReading; $t.Triggers[0].StartBoundary = '2026-12-01T09:00:00-05:00'
    Assert-True (Test-Reading $t) 'and with a start date already past'
    foreach ($drift in @(
            @{ What = 'disabled'; Change = { param($t) $t.State = 'Disabled'; $t.Settings.Enabled = $false } }
            @{ What = 'starting another program'; Change = { param($t) $t.Actions[0].Execute = 'C:\Windows\notepad.exe' } }
            @{ What = 'with its sign-in trigger disabled'; Change = { param($t) $t.Triggers[0].Enabled = $false } }
            @{ What = 'with its sign-in trigger expired'; Change = { param($t) $t.Triggers[0].EndBoundary = '2026-12-01T00:00:00' } }
            @{ What = 'with an end date still to come'; Change = { param($t) $t.Triggers[0].EndBoundary = '2099-01-01T00:00:00' } }
            @{ What = 'with a start date still to come'; Change = { param($t) $t.Triggers[0].StartBoundary = '2099-01-01T00:00:00' } }
            @{ What = 'for another user''s sign-in'; Change = { param($t) $t.Triggers[0].UserId = 'DESKTOP-4F2K9QZ\guest' } }
            @{ What = 'elevated'; Change = { param($t) $t.Principal.RunLevel = 'Highest' } }
            @{ What = 'stopped on battery'; Change = { param($t) $t.Settings.StopIfGoingOnBatteries = $true } }
            @{ What = 'with a time limit'; Change = { param($t) $t.Settings.ExecutionTimeLimit = 'PT72H' } }
        )) {
        $t = New-TaskReading
        & $drift.Change $t
        Assert-True (-not (Test-Reading $t)) "a task $($drift.What) is registered again"
    }
    Assert-True (-not (Test-Reading $null)) 'a missing task is registered'

    Write-Host '== the restart marker comes before the settings'

    # The registry is kept in memory, and Protect and Unprotect stand in for
    # DPAPI, which needs Windows. Each write to WinNUT-Client's own settings
    # notes whether RestartPending already read True, which a run killed
    # right after that write needs, so the next run restarts the client.
    function Invoke-SettingsCase([hashtable]$Registry) {
        $writes = [Collections.Generic.List[string]]::new()
        $early = [Collections.Generic.List[string]]::new()
        function Test-Path { param([string]$Path) $Registry.ContainsKey($Path) }
        function New-Item { [CmdletBinding()] param([string]$Path, [switch]$Force) if (-not $Registry.ContainsKey($Path)) { $Registry[$Path] = @{} } }
        function Get-ItemProperty { [CmdletBinding()] param([string]$Path, [string]$Name) if ($Registry.ContainsKey($Path)) { [pscustomobject]$Registry[$Path] } }
        function New-ItemProperty {
            [CmdletBinding()] param([string]$Path, [string]$Name, $Value, [string]$PropertyType, [switch]$Force)
            if (-not $Registry.ContainsKey($Path)) { throw "New-ItemProperty: no key $Path" }
            if ($Path -like 'HKCU:\Software\WinNUT\*') {
                $writes.Add($Name)
                $marker = $Registry['HKCU:\Software\gaming-pc\nut-client']
                if (-not $marker -or $marker.RestartPending -ne 'True') { $early.Add($Name) }
            }
            $Registry[$Path][$Name] = $Value
        }
        function Protect-NutClientString { param([string]$PlainText) "protected:$PlainText" }
        function Unprotect-NutClientString { param([string]$Protected) if ($Protected -like 'protected:*') { $Protected.Substring(10) } }

        $result = Set-WinNutClientSettings -ServerAddress $serverAddress -ServerPort 3493 -UpsName 'ups' `
            -MonitorUsername $monitorUser -MonitorPassword $monitorPassword -BatteryChargeFloor 30
        return [pscustomobject]@{ Result = $result; Writes = @($writes); Early = @($early) }
    }
    function Copy-Registry([hashtable]$Registry) {
        $copy = @{}
        foreach ($key in $Registry.Keys) { $copy[$key] = $Registry[$key].Clone() }
        return $copy
    }

    $registry = @{}
    $first = Invoke-SettingsCase $registry
    Assert-Equal 'Configured' $first.Result 'a first run writes the settings'
    Assert-True ($first.Writes -contains 'ServerAddress' -and $first.Writes -contains 'NutPassword') 'including the address and the password'
    Assert-Equal '' ($first.Early -join ', ') 'and every write comes after RestartPending reads True'
    $registry['HKCU:\Software\gaming-pc\nut-client'].RestartPending = 'False'

    $unchanged = Invoke-SettingsCase (Copy-Registry $registry)
    Assert-Equal 'Present Writes=' "$($unchanged.Result) Writes=$($unchanged.Writes -join ', ')" 'a rerun with the same settings writes nothing'
    foreach ($change in @(
            @{ Key = 'HKCU:\Software\WinNUT\Connexion'; Name = 'ServerAddress'; Value = '192.0.2.20' }
            @{ Key = 'HKCU:\Software\WinNUT\Connexion'; Name = 'NutPassword'; Value = 'protected:an older password' }
            @{ Key = 'HKCU:\Software\WinNUT\Power'; Name = 'ShutdownLimitBatteryCharge'; Value = 50 }
        )) {
        $before = Copy-Registry $registry
        $before[$change.Key][$change.Name] = $change.Value
        $case = Invoke-SettingsCase $before
        Assert-Equal "Configured Writes=$($change.Name) Early=" "$($case.Result) Writes=$($case.Writes -join ', ') Early=$($case.Early -join ', ')" "a changed $($change.Name) is written after RestartPending reads True"
    }

    Write-Host '== configure-nut-client.ps1 when it fails'

    $tools = Join-Path $work 'tools'
    New-Item -ItemType Directory -Path $tools | Out-Null
    foreach ($file in 'logging.ps1', 'nut-client.ps1', 'configure-nut-client.ps1') {
        Copy-Item (Join-Path $src $file) $tools
    }
    $nutEnv = @{
        NUT_SERVER_ADDRESS       = $serverAddress
        NUT_SERVER_PORT          = '3493'
        NUT_UPS_NAME             = 'ups'
        NUT_MONITOR_USERNAME     = $monitorUser
        NUT_MONITOR_PASSWORD     = $monitorPassword
        NUT_BATTERY_CHARGE_FLOOR = '30'
    }
    # PowerShell hands SetEnvironmentVariable an empty string for $null, which
    # leaves the variable set; a missing one has to be removed.
    function Set-EnvironmentValue([string]$Name, $Value) {
        if ($null -eq $Value) { Remove-Item -LiteralPath "env:$Name" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($Name, $Value) }
    }
    function Invoke-Configure([hashtable]$Environment) {
        $saved = @{}
        foreach ($name in $nutEnv.Keys) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
        try {
            foreach ($name in $nutEnv.Keys) { Set-EnvironmentValue $name $Environment[$name] }
            $errFile = Join-Path $work 'configure-stderr.txt'
            $stdout = & pwsh -NoProfile -File (Join-Path $tools 'configure-nut-client.ps1') 2>$errFile | Out-String
            $code = $LASTEXITCODE
            $stderr = (Get-Content -Raw -LiteralPath $errFile -ErrorAction SilentlyContinue) ?? ''
            return [pscustomobject]@{ ExitCode = $code; Stdout = $stdout; Stderr = $stderr; Output = $stdout + $stderr }
        }
        finally {
            foreach ($name in $saved.Keys) { Set-EnvironmentValue $name $saved[$name] }
        }
    }

    # This host has no HKCU, so the step stops where it first writes a setting.
    $run = Invoke-Configure $nutEnv
    Assert-Equal 1 $run.ExitCode 'a failing step exits 1'
    Assert-True ($run.Output -match '(?m)^\d\d:\d\d:\d\d: FAILED step=settings \S+: .+\(nut-client\.ps1:\d+\)\r?$') "it prints one FAILED line naming the step: $(($run.Output -split "`n" | Select-String 'FAILED') -join ' | ')"
    Assert-True (-not (Test-HoldsSecret $run.Output)) 'its whole output holds no NUT secret'

    # host:port in the port setting: the conversion error quotes the address.
    $run = Invoke-Configure ($nutEnv.Clone() | ForEach-Object { $_['NUT_SERVER_PORT'] = "${serverAddress}:3493"; $_ })
    Assert-True ($run.Output -match 'FAILED step=settings .*"\*\*\*:3493"') "a port error that quotes the address shows it hidden: $(($run.Output -split "`n" | Select-String 'FAILED') -join ' | ')"
    Assert-True (-not (Test-HoldsSecret $run.Output)) 'that output holds no NUT secret either'

    $run = Invoke-Configure ($nutEnv.Clone() | ForEach-Object { $_.Remove('NUT_MONITOR_PASSWORD'); $_ })
    Assert-True ($run.Output -match 'FAILED step=inputs .*NUT_MONITOR_PASSWORD is not set') 'a missing input is named, by its variable'
    Assert-Equal 1 $run.ExitCode 'and exits 1'

    # The deploy hid a failure that printed nothing on stdout. These are the paths
    # that used to end the script before its own try: files that do not load.
    # The FAILED line is read from stdout alone, the stream the deploy reads it from.
    $saveTools = $tools
    function New-LoadTools([string]$Remove, [hashtable]$Replace) {
        $folder = Join-Path $work ('tools-load-' + [guid]::NewGuid())
        New-Item -ItemType Directory -Path $folder | Out-Null
        foreach ($file in 'logging.ps1', 'nut-client.ps1', 'configure-nut-client.ps1') { Copy-Item (Join-Path $src $file) $folder }
        if ($Remove) { Remove-Item -LiteralPath (Join-Path $folder $Remove) }
        foreach ($file in @($Replace.Keys)) { Set-Content -LiteralPath (Join-Path $folder $file) -Value $Replace[$file] }
        return $folder
    }
    $quoted = "for $monitorUser using $monitorPassword at $serverAddress"
    foreach ($case in @(
            @{ Name = 'nut-client.ps1 is missing'; Remove = 'nut-client.ps1'; Replace = @{}; Pattern = 'FAILED step=load .*nut-client\.ps1' }
            @{ Name = 'logging.ps1 is missing'; Remove = 'logging.ps1'; Replace = @{}; Pattern = 'FAILED step=load .*logging\.ps1' }
            @{ Name = 'nut-client.ps1 does not parse'; Remove = $null; Replace = @{ 'nut-client.ps1' = 'function {' }; Pattern = 'FAILED step=load .*ParseException' }
            @{ Name = 'logging.ps1 does not parse'; Remove = $null; Replace = @{ 'logging.ps1' = 'function {' }; Pattern = 'FAILED step=load .*ParseException' }
            # A load failure is hidden like any other step's.
            @{ Name = 'nut-client.ps1 throws quoting the NUT values'; Remove = $null; Replace = @{ 'nut-client.ps1' = "throw 'cannot load $quoted'" }; Pattern = 'FAILED step=load .*cannot load for \*\*\* using \*\*\* at \*\*\*'; Logged = $true }
            @{ Name = 'logging.ps1 throws quoting the NUT values'; Remove = $null; Replace = @{ 'logging.ps1' = "throw 'cannot log $quoted'" }; Pattern = 'FAILED step=load .*cannot log for \*\*\* using \*\*\* at \*\*\*' }
            # It loads, but its Write-Log cannot print the reason.
            @{ Name = "logging.ps1's Write-Log fails"; Remove = $null; Replace = @{ 'logging.ps1' = 'function Write-Log { param([string]$Message) throw "cannot log for $env:NUT_MONITOR_PASSWORD" }' }; Pattern = 'FAILED step=inputs .*cannot log for \*\*\*' }
        )) {
        $tools = New-LoadTools $case.Remove $case.Replace
        $run = Invoke-Configure $nutEnv
        Assert-Equal 1 $run.ExitCode "$($case.Name): the script exits 1"
        Assert-True ($run.Stdout -match $case.Pattern) "$($case.Name): it prints a FAILED line on stdout: $(($run.Stdout -split "`n" | Select-String 'FAILED') -join ' | ')"
        Assert-True (-not (Test-HoldsSecret $run.Output)) "$($case.Name): neither stdout nor stderr holds a NUT secret"
        $logFile = Join-Path $tools 'log.txt'
        $log = if (Test-Path -LiteralPath $logFile) { Get-Content -Raw -LiteralPath $logFile } else { '' }
        Assert-True (-not (Test-HoldsSecret $log)) "$($case.Name): nor does log.txt"
        if ($case.Logged) { Assert-True ($log -match $case.Pattern) "$($case.Name): log.txt has the line, as logging.ps1 loaded" }
    }
    $tools = $saveTools

    Write-Host '== scripts/tasks/nut-client.yml'

    $ansible = Get-Command ansible-playbook -ErrorAction SilentlyContinue
    if (-not $ansible) {
        # The same switch as packages/ansible/testing.
        if ($env:HOME_OPS_TESTS_WITHOUT_ANSIBLE -ne '1') {
            throw 'ansible-playbook is not on PATH, and these tests need it. Install Ansible, or set HOME_OPS_TESTS_WITHOUT_ANSIBLE=1 to skip them on a computer where Ansible is not expected.'
        }
        Write-Host 'skip ansible-playbook is not installed, and HOME_OPS_TESTS_WITHOUT_ANSIBLE=1 allows that'
        if ($script:Failures -gt 0) { Write-Host "$script:Failures failed"; exit 1 }
        exit 0
    }

    # Stands in for ansible.windows.win_shell: runs the task's command here and
    # returns what win_shell returns. The task names a Windows path; this
    # host's shell reads the same folder with forward slashes. Like win_shell,
    # it does not run in check mode.
    $modules = Join-Path $work 'collections' 'ansible_collections' 'ansible' 'windows' 'plugins' 'modules'
    New-Item -ItemType Directory -Path $modules -Force | Out-Null
    $python = (Get-Command python3).Source
    Set-Content -LiteralPath (Join-Path $modules 'win_shell.py') -Value @"
#!$python
import os
import re
import subprocess
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(_raw_params=dict(type="str", required=True)))
command = module.params["_raw_params"].replace("\\", "/")
# A module-failure.txt beside the script makes it fail as win_shell does when
# become cannot sign in: a message, and no stdout or rc.
tools = re.search(r'-File "(.+)/configure-nut-client\.ps1"', command)
if tools and os.path.exists(os.path.join(tools.group(1), "module-failure.txt")):
    with open(os.path.join(tools.group(1), "module-failure.txt")) as reason:
        module.fail_json(msg=reason.read().strip())
# A module-output.txt makes it print that instead of a result and exit 0, as
# a module whose result is cut short does: Ansible cannot read the result but
# keeps the exit code.
if tools and os.path.exists(os.path.join(tools.group(1), "module-output.txt")):
    with open(os.path.join(tools.group(1), "module-output.txt")) as output:
        print(output.read(), end="")
    raise SystemExit(0)
done = subprocess.run(command, shell=True, capture_output=True, text=True, stdin=subprocess.DEVNULL)
result = dict(rc=done.returncode, stdout=done.stdout, stderr=done.stderr,
              stdout_lines=done.stdout.splitlines(), stderr_lines=done.stderr.splitlines(), changed=True)
if done.returncode != 0:
    module.fail_json(msg="non-zero return code", **result)
module.exit_json(**result)
"@
    $taskFile = (Resolve-Path (Join-Path $PSScriptRoot '..' 'scripts' 'tasks' 'nut-client.yml')).Path
    Set-Content -LiteralPath (Join-Path $work 'play.yml') -Value @"
- hosts: localhost
  connection: local
  gather_facts: false
  tasks:
    - ansible.builtin.import_tasks: $taskFile
"@
    $windowsPassword = 'Win-Account-Pa55'
    $fakeTools = Join-Path $work 'fake-tools'
    New-Item -ItemType Directory -Path $fakeTools | Out-Null
    function Invoke-Play([string]$ToolsDir, [string[]]$Arguments = @(), [hashtable]$Override = @{}) {
        # The NUT values go in a file, as deploy.ts keeps them off the command line.
        $vars = @{
            ansible_become             = $false
            ansible_python_interpreter = $python
            ansible_user               = 'andrew'
            windows_password           = $windowsPassword
            nut_client_tools_dir       = $ToolsDir
            nut_server_address         = $serverAddress
            nut_server_port            = 3493
            nut_ups_name               = 'ups'
            nut_monitor_username       = $monitorUser
            nut_monitor_password       = $monitorPassword
            nut_battery_charge_floor   = 30
        }
        foreach ($name in $Override.Keys) { $vars[$name] = $Override[$name] }
        $varsFile = Join-Path $work 'vars.json'
        $vars | ConvertTo-Json | Set-Content -LiteralPath $varsFile
        $saved = @{}
        $settings = @{
            ANSIBLE_COLLECTIONS_PATH = (Join-Path $work 'collections')
            ANSIBLE_LOCAL_TEMP       = (Join-Path $work 'ansible-tmp')
            ANSIBLE_HOME             = (Join-Path $work 'ansible-home')
            ANSIBLE_NOCOLOR          = '1'
        }
        foreach ($name in $settings.Keys) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); Set-EnvironmentValue $name $settings[$name] }
        try {
            # $null gives Ansible an empty input of its own. Ansible refuses a non-blocking one, and a
            # Node process in a neighbouring task can make the input this test inherits non-blocking.
            $output = $null | & $ansible.Source -v --inventory 'localhost,' --extra-vars "@$varsFile" @Arguments (Join-Path $work 'play.yml') 2>&1 | Out-String
            return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
        }
        finally {
            foreach ($name in $saved.Keys) { Set-EnvironmentValue $name $saved[$name] }
        }
    }
    function Set-FakeScript([string]$Body) {
        Set-Content -LiteralPath (Join-Path $fakeTools 'configure-nut-client.ps1') -Value $Body
    }

    $play = Invoke-Play $tools
    Assert-True ($play.ExitCode -ne 0) 'the play fails when the script does'
    Assert-True ($play.Output -match 'WinNUT-Client step failed: \d\d:\d\d:\d\d: FAILED step=settings ') "it shows the script's FAILED line: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"
    Assert-True (-not (Test-HoldsSecret $play.Output)) 'the play output holds no NUT secret'
    Assert-True ($play.Output.IndexOf($windowsPassword, [StringComparison]::OrdinalIgnoreCase) -lt 0) 'nor the Windows password'

    # A line that would leak, as if the script's own hiding had a bug.
    Set-FakeScript "Write-Host 'FAILED step=settings cannot reach $($serverAddress) as $($monitorUser.ToUpper())'; exit 1"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'its reason was withheld because it held a NUT setting or the Windows password') 'a reason that still holds a NUT setting is withheld'
    Assert-True (-not (Test-HoldsSecret $play.Output)) 'and the play output holds none'

    Set-FakeScript "Write-Host 'nothing useful'; exit 3"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'it printed no reason \(exit code 3\): non-zero return code') "a failure without a FAILED line says so with its exit code: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"

    Set-FakeScript "[Console]::Error.WriteLine('pwsh: boom from start-up'); Write-Host 'half a line'; exit 1"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'it printed no reason \(exit code 1\): non-zero return code \| stderr: pwsh: boom from start-up \| stdout: half a line"') "a failure without a FAILED line shows the start of stderr and the end of stdout: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"
    # pwsh writes a script's parse error to stderr alone.
    Set-FakeScript 'function {'
    $play = Invoke-Play $fakeTools
    $reason = ($play.Output -split "`n" | Select-String 'step failed') -join ' | '
    Assert-True ($play.Output -match 'it printed no reason \(exit code 1\): non-zero return code \| stderr: .*Missing name after function keyword.* \| stdout: none"') "a script that does not parse, which prints only on stderr, shows that: $reason"
    Assert-True (-not $reason.Contains([char]27) -and $reason -notmatch '\\u001b') 'and shows it without the colour codes pwsh gives it'
    # A colour code in the middle of a value: a terminal shows the value whole.
    Set-FakeScript "[Console]::Error.WriteLine('cannot sign in as $($monitorUser.Insert(6, "`e[36;1m"))'); exit 1"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'its reason was withheld') 'stderr with a colour code inside a NUT setting is withheld'
    Set-FakeScript "[Console]::Error.WriteLine('cannot reach $($serverAddress) as $($monitorUser)'); exit 1"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'its reason was withheld') 'stderr that holds a NUT setting is withheld'
    Assert-True (-not (Test-HoldsSecret $play.Output)) 'and the play output holds none'

    $moduleFailure = Join-Path $fakeTools 'module-failure.txt'
    Set-Content -LiteralPath $moduleFailure -Value 'runas: The user name or password is incorrect.'
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'WinNUT-Client step failed: it printed no reason \(exit code none\): runas: The user name or password is incorrect\.') "a failure with no stdout or rc still shows Ansible's message"
    Set-Content -LiteralPath $moduleFailure -Value "runas: could not sign in as andrew with $windowsPassword"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'its reason was withheld') 'a message that holds the Windows password is withheld'
    Assert-True ($play.Output.IndexOf($windowsPassword, [StringComparison]::OrdinalIgnoreCase) -lt 0) 'and the play output does not hold it'
    $spacedPassword = 'Win  Account  Pa55'
    Set-Content -LiteralPath $moduleFailure -Value 'runas: could not sign in as andrew with Win Account Pa55'
    $play = Invoke-Play $fakeTools -Override @{ windows_password = $spacedPassword }
    Assert-True ($play.Output -match 'its reason was withheld') 'a message that holds a password with its whitespace collapsed is withheld'
    Assert-True ($play.Output.IndexOf('Win Account Pa55', [StringComparison]::OrdinalIgnoreCase) -lt 0) 'and the play output does not hold that form'
    Remove-Item -LiteralPath $moduleFailure

    # The result cut short after a RESULT line: exit code 0, but no result.
    $moduleOutput = Join-Path $fakeTools 'module-output.txt'
    Set-Content -LiteralPath $moduleOutput -Value '{"changed": true, "rc": 0, "stdout": "RESULT configure=Present autostart=Present start=Present stopped=0'
    $play = Invoke-Play $fakeTools
    $reason = ($play.Output -split "`n" | Select-String 'step failed') -join ' | '
    Assert-True ($play.ExitCode -ne 0) 'a module result Ansible cannot read fails the play, though the exit code is 0'
    Assert-True ($play.Output -match 'WinNUT-Client step failed: it printed no reason \(exit code 0\): Module result deserialization failed') "and says so: $reason"
    Assert-True (-not $play.Output.Contains('RESULT configure')) 'without the output it could not read'
    Remove-Item -LiteralPath $moduleOutput

    # A password that ends in Σ lowers to a final ς on its own, but to σ inside
    # a longer word, so the lowered password is not in the lowered text.
    Set-FakeScript "[Console]::Error.WriteLine('cannot sign in with Tr0ub4dorΣx'); exit 1"
    $play = Invoke-Play $fakeTools -Override @{ nut_monitor_password = 'Tr0ub4dorΣ' }
    Assert-True ($play.Output -match 'its reason was withheld') 'stderr that holds a password ending in Σ, inside a longer word, is withheld'
    Assert-True (-not $play.Output.Contains('Tr0ub4dor')) 'and the play output does not hold it'
    # stderr ends in a q and stdout starts with one. Each field alone holds no
    # "q q", so the reason holds no password and is shown.
    Set-FakeScript "[Console]::Error.Write('cannot start xq'); Write-Host 'qx half a line'; exit 1"
    $play = Invoke-Play $fakeTools -Override @{ nut_monitor_password = 'q q' }
    Assert-True ($play.Output -match 'it printed no reason \(exit code 1\): non-zero return code \| stderr: cannot start xq \| stdout: qx half a line"') "a password that only two fields side by side would make does not withhold the reason: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"

    # deploy.ts turns the step off while both NUT monitor fields are blank, so
    # the gaming PC deploy does not wait on the UPS installation.
    $ran = Join-Path $fakeTools 'ran.txt'
    Set-FakeScript "Set-Content -LiteralPath '$ran' -Value ran; exit 1"
    $play = Invoke-Play $fakeTools -Override @{ nut_client_enabled = $false; nut_monitor_username = ''; nut_monitor_password = '' }
    Assert-Equal 0 $play.ExitCode 'with nut_client_enabled false the play passes'
    Assert-True ($play.Output -match 'WinNUT-Client step skipped: nut/monitor-username and nut/monitor-password are blank in 1Password') 'and says it skipped the step'
    Assert-True (-not (Test-Path -LiteralPath $ran)) 'and runs no script'

    # deploy.ts passes nut_client_enabled true once both fields are filled in.
    $play = Invoke-Play $tools -Override @{ nut_client_enabled = $true }
    Assert-True ($play.ExitCode -ne 0) 'with nut_client_enabled true the real script runs and its failure fails the play'
    Assert-True ($play.Output -match 'WinNUT-Client step failed: \d\d:\d\d:\d\d: FAILED step=settings ') "and the report shows its FAILED line, past its inputs: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"
    Assert-True ($play.Output -notmatch 'WinNUT-Client step skipped') 'and does not say it skipped the step'

    Write-Host '== the reason the Report task shows (bounded check)'

    # The Report task, taken from scripts/tasks/nut-client.yml itself, runs
    # once for each case with the case as the step's result, in one
    # ansible-playbook run on one local host. The cases: every monitor password
    # up to 3 characters over q and a space, against every text up to 3
    # characters over q, Q and a line break, put in Ansible's message, at the
    # end of stderr across its 400-character cut, at the start of stdout across
    # its 400-character cut, or in a FAILED line. The task collapses a line
    # break to a space, so the texts need no space of their own. Neither the
    # padding nor the task's own words nor the other values hold a q. More
    # hosts only make the run slower: Ansible's main process does the work.
    function Split-Line([string]$Text) {
        # Python's splitlines, which gives win_shell's stdout_lines.
        if (-not $Text) { return , @() }
        $lines = @($Text -split "`n")
        if ($Text.EndsWith("`n")) { $lines = @($lines | Select-Object -SkipLast 1) }
        return , $lines
    }
    $pad = 'x' * 398
    $reportCases = [Collections.Generic.List[object]]::new()
    foreach ($password in @(Get-Words @('q', ' ') 3 | Where-Object { $_.Trim() })) {
        foreach ($text in (Get-Words @('q', 'Q', "`n") 3)) {
            $failedLine = "12:00:00: FAILED step=settings System.Exception: $text"
            foreach ($result in @(
                    @{ msg = $text }
                    @{ rc = 1; msg = 'non-zero return code'; stdout = ''; stdout_lines = @(); stderr = $pad + $text }
                    @{ rc = 1; msg = 'non-zero return code'; stdout = $text + $pad; stdout_lines = (Split-Line ($text + $pad)); stderr = '' }
                    @{ rc = 1; msg = 'non-zero return code'; stdout = $failedLine; stdout_lines = (Split-Line $failedLine); stderr = '' }
                )) {
                $reportCases.Add(@{ password = $password; text = $text; result = $result })
            }
        }
    }
    $reportCaseData = @($reportCases | ForEach-Object { @{ password = $_.password; result = $_.result } })
    $reportDir = Join-Path $work 'report-check'
    New-Item -ItemType Directory -Path $reportDir | Out-Null
    @{
        cases                = $reportCaseData
        report_task_file     = $taskFile
        report_dir           = $reportDir
        windows_password     = $windowsPassword
        nut_monitor_username = $monitorUser
        nut_server_address   = $serverAddress
    } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $reportDir 'vars.json')
    # !unsafe keeps the loop's own templates as text until the task file is written.
    Set-Content -LiteralPath (Join-Path $reportDir 'play.yml') -Value @'
- hosts: all
  connection: local
  gather_facts: false
  vars:
    report_loop: !unsafe
      loop: "{{ cases }}"
      loop_control: { label: case }
      register: outcomes
      ignore_errors: true
      no_log: true
      vars:
        nut_client_config: "{{ item.result }}"
        nut_monitor_password: "{{ item.password }}"
  tasks:
    - name: Write the Report task with the cases as its loop
      ansible.builtin.copy:
        content: "{{ [lookup('file', report_task_file) | from_yaml | selectattr('name', 'equalto', 'Report the WinNUT-Client step') | first | combine(report_loop, recursive=true)] | to_nice_yaml }}"
        dest: "{{ report_dir }}/report.yml"
    - ansible.builtin.include_tasks: "{{ report_dir }}/report.yml"
    - name: Keep what the Report task showed for each case
      ansible.builtin.copy:
        content: "{{ outcomes.results | map(attribute='msg') | list | to_json }}"
        dest: "{{ report_dir }}/outcomes.json"
'@
    $saved = @{}
    $settings = @{
        ANSIBLE_LOCAL_TEMP = (Join-Path $work 'ansible-tmp')
        ANSIBLE_HOME       = (Join-Path $work 'ansible-home')
        ANSIBLE_NOCOLOR    = '1'
    }
    foreach ($name in $settings.Keys) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); Set-EnvironmentValue $name $settings[$name] }
    try {
        $reportOutput = $null | & $ansible.Source --inventory 'reporthost,' --extra-vars "@$(Join-Path $reportDir 'vars.json')" --extra-vars "ansible_python_interpreter=$python" (Join-Path $reportDir 'play.yml') 2>&1 | Out-String
        $reportExit = $LASTEXITCODE
    }
    finally {
        foreach ($name in $saved.Keys) { Set-EnvironmentValue $name $saved[$name] }
    }
    # The task fails on purpose for every case, so its ignored failures fill the
    # output; only the end, with the recap, tells why the play itself failed.
    Assert-Equal 0 $reportExit "the bounded check's play runs$(if ($reportExit -ne 0) { ": $((($reportOutput.TrimEnd() -split "`n") | Select-Object -Last 15) -join "`n")" })"
    $outcomesFile = Join-Path $reportDir 'outcomes.json'
    $reportOutcomes = if (Test-Path -LiteralPath $outcomesFile) { @(Get-Content -Raw -LiteralPath $outcomesFile | ConvertFrom-Json) } else { @() }
    $reportLeaks = [Collections.Generic.List[string]]::new()
    $reportShown = [Collections.Generic.List[string]]::new()
    $reportWithheld = [Collections.Generic.List[string]]::new()
    $reportMissing = 0
    for ($i = 0; $i -lt $reportCases.Count; $i++) {
        $case = $reportCases[$i]
        if ($i -ge $reportOutcomes.Count) { $reportMissing++; continue }
        $shown = [string]$reportOutcomes[$i]
        $value = ($case.password -replace '\s+', ' ').ToLowerInvariant()
        $where = if (-not $case.result.ContainsKey('rc')) { 'message' } elseif ($case.result.stderr) { 'stderr' } elseif ($case.result.stdout -like '*FAILED*') { 'FAILED line' } else { 'stdout' }
        $what = "password '$($case.password)', text '$($case.text -replace "`n", '\n')' in the $where gave '$($shown.Substring(0, [Math]::Min(160, $shown.Length)) -replace "`n", '\n')'"
        $withheld = $shown -match 'its reason was withheld'
        if (($shown -replace '\s+', ' ').ToLowerInvariant().Contains($value)) { $reportLeaks.Add($what) }
        $present = @(@($case.result.msg, $case.result.stderr, $case.result.stdout) |
                Where-Object { $_ -and ($_ -replace '\s+', ' ').ToLowerInvariant().Contains($value) }).Count -gt 0
        if ($present -and -not $withheld) { $reportShown.Add($what) }
        if ($case.text -notmatch 'q' -and $withheld) { $reportWithheld.Add($what) }
    }
    Assert-Equal 0 $reportMissing "the Report task ran for every one of $($reportCases.Count) cases"
    Assert-Equal 0 $reportLeaks.Count "no reason shown holds the password in any letter case or whitespace$(if ($reportLeaks.Count) { "; first: $($reportLeaks[0])" })"
    Assert-Equal 0 $reportShown.Count "a reason taken from a message, stderr or stdout that holds the password is withheld$(if ($reportShown.Count) { "; first: $($reportShown[0])" })"
    Assert-Equal 0 $reportWithheld.Count "and a reason with no part of it is shown$(if ($reportWithheld.Count) { "; first: $($reportWithheld[0])" })"

    foreach ($case in @(
            @{ Line = 'RESULT configure=Present autostart=Present start=Present stopped=0'; Changed = $false }
            @{ Line = 'RESULT configure=Present autostart=Present start=AtSignIn stopped=0'; Changed = $false }
            @{ Line = 'RESULT configure=Configured autostart=Present start=Restarted stopped=1'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Configured start=Present stopped=0'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Present start=Started stopped=0'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Present start=Present stopped=1'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Present start=AtSignIn stopped=2'; Changed = $true }
        )) {
        Set-FakeScript "Write-Host '12:00:00: $($case.Line)'"
        $play = Invoke-Play $fakeTools
        $recap = [regex]::Match($play.Output, 'localhost\s*:\s*ok=(\d+)\s+changed=(\d+)\s+unreachable=0\s+failed=(\d+)')
        Assert-Equal "0 $([int]$case.Changed)" "$($recap.Groups[3].Value) $($recap.Groups[2].Value)" "$($case.Line) passes and reports changed=$([int]$case.Changed)"
    }

    $play = Invoke-Play $tools @('--check')
    Assert-Equal 0 $play.ExitCode "a --check run skips the step and passes"
}
finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

if ($script:Failures -gt 0) { Write-Host "$script:Failures failed"; exit 1 }
Write-Host 'all passed'
