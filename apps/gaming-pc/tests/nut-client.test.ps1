# Tests for the deploy's WinNUT-Client step: src/nut-client.ps1,
# src/configure-nut-client.ps1 and scripts/tasks/nut-client.yml. Run with:
#   pwsh -NoProfile -File apps/gaming-pc/tests/nut-client.test.ps1
#
# What they hold, from the ask that the gaming PC deploy stopped failing at this
# step and that its no_log values are never printed while its error is shown:
#   - WinNUT-Client.exe is found where winget's real installers put it.
#   - The reason the step prints never holds the NUT monitor password, the
#     monitor username or the server address, in any letter case (bounded check).
#   - After the step no client that read older settings runs, and while the user
#     is signed in one with the current settings runs in their session, never a
#     second beside it (bounded check of Start-WinNutClient against stand-ins
#     for the user's processes and the sign-in task).
#   - The script and the Ansible tasks around it show that reason and nothing
#     else when the step fails.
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

$src = Join-Path $PSScriptRoot '..' 'src'
function Write-Log { param([string]$Message) }
. (Join-Path $src 'nut-client.ps1')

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

    Write-Host '== where WinNUT-Client runs after the step (bounded check)'

    # Start-WinNutClient runs against stand-ins for the Windows parts it
    # drives: the user's processes and sessions, Stop-Process and the sign-in
    # task. Like the real task, the stand-in starts one client in the user's
    # session, ignores a start while its client runs (IgnoreNew), starts
    # nothing with nobody signed in, and stopping it ends the client it started.
    function Invoke-StartCase([bool]$Stale, [object[]]$Clients, [int[]]$UserSessions) {
        $world = @{ Clients = @($Clients); NextId = 1000 }
        function Get-WinNutClientSessionState {
            [pscustomobject]@{
                Client      = @($world.Clients | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; SessionId = $_.SessionId } })
                UserSession = $UserSessions
            }
        }
        function Stop-Process { [CmdletBinding()] param([int]$Id, [switch]$Force) $world.Clients = @($world.Clients | Where-Object { $_.ProcessId -ne $Id }) }
        function Wait-Process { [CmdletBinding()] param([int[]]$Id, [int]$Timeout) }
        function Start-Sleep { [CmdletBinding()] param([int]$Milliseconds) }
        function Get-ScheduledTask {
            [CmdletBinding()] param([string]$TaskName)
            [pscustomobject]@{ State = if (@($world.Clients | Where-Object FromTask).Count) { 'Running' } else { 'Ready' } }
        }
        function Stop-ScheduledTask { [CmdletBinding()] param([string]$TaskName) $world.Clients = @($world.Clients | Where-Object { -not $_.FromTask }) }
        function Start-ScheduledTask {
            [CmdletBinding()] param([string]$TaskName)
            if (@($world.Clients | Where-Object FromTask).Count -or $UserSessions.Count -eq 0) { return }
            $world.Clients += [pscustomobject]@{ ProcessId = ($world.NextId++); SessionId = $UserSessions[0]; Current = $true; FromTask = $true }
        }
        function Get-ScheduledTaskInfo { [CmdletBinding()] param([string]$TaskName) [pscustomobject]@{ LastTaskResult = 0 } }

        $outcome = $null
        $failure = $null
        try {
            $outcome = Start-WinNutClient -SettingsStale $Stale -TimeoutSeconds 0
        }
        catch {
            $failure = $_.Exception.Message
        }
        return [pscustomobject]@{ Outcome = $outcome; Failure = $failure; After = @($world.Clients) }
    }

    # Every case of: settings stale or not; up to two running clients, each in
    # session 0 (where an SSH session's processes land) or in session 1 or 2,
    # started there by the task or by hand, at most one by the task; and the
    # user signed in to none, one or both of sessions 1 and 2.
    $placements = @(
        @{ SessionId = 0; FromTask = $false },
        @{ SessionId = 1; FromTask = $false }, @{ SessionId = 1; FromTask = $true },
        @{ SessionId = 2; FromTask = $false }, @{ SessionId = 2; FromTask = $true })
    $clientSets = @(, @()) + @($placements | ForEach-Object { , @($_) }) +
    @(foreach ($a in $placements) { foreach ($b in $placements) { if (-not ($a.FromTask -and $b.FromTask)) { , @($a, $b) } } })
    $userSessionSets = @(, @()) + @(, @(1)) + @(, @(2)) + @(, @(1, 2))
    $planCases = 0
    $planFailures = [Collections.Generic.List[string]]::new()
    foreach ($stale in $true, $false) {
        foreach ($set in $clientSets) {
            foreach ($userSessions in $userSessionSets) {
                $planCases++
                $id = 100
                $clients = @(foreach ($p in $set) { [pscustomobject]@{ ProcessId = ($id++); SessionId = $p.SessionId; Current = -not $stale; FromTask = $p.FromTask } })
                $result = Invoke-StartCase -Stale $stale -Clients $clients -UserSessions $userSessions
                $after = $result.After
                $signedIn = $userSessions.Count -gt 0
                $inSessionBefore = @($clients | Where-Object { $userSessions -contains $_.SessionId })
                $keptInSession = @($inSessionBefore | Where-Object { @($after.ProcessId) -contains $_.ProcessId })
                $started = @($after | Where-Object { $_.ProcessId -ge 1000 })
                $what = "stale=$stale clients=[$(($set | ForEach-Object { '{0}{1}' -f $_.SessionId, $(if ($_.FromTask) { 'task' }) }) -join ',')] signed-in=[$($userSessions -join ',')] -> left=[$(($after | ForEach-Object SessionId) -join ',')] $($result.Outcome)"

                if ($result.Failure) { $planFailures.Add("the step failed ($($result.Failure)): $what") }
                if (@($after | Where-Object { -not $_.Current }).Count -gt 0) { $planFailures.Add("a client with older settings still runs: $what") }
                if ($signedIn -and @($after | Where-Object { $_.Current -and $userSessions -contains $_.SessionId }).Count -eq 0) { $planFailures.Add("no current client runs in the user's session: $what") }
                if ($keptInSession.Count -gt 0 -and $started.Count -gt 0) { $planFailures.Add("a second client starts beside one already there: $what") }
                $expected = if (-not $signedIn) { if (-not $stale -and $clients.Count -gt 0) { 'Present' } else { 'AtSignIn' } }
                elseif ($stale) { if ($clients.Count -gt 0) { 'Restarted' } else { 'Started' } }
                elseif ($inSessionBefore.Count -gt 0) { 'Present' } else { 'Started' }
                if ($result.Outcome -ne $expected) { $planFailures.Add("outcome should be ${expected}: $what") }
            }
        }
    }
    Assert-Equal 0 $planFailures.Count "all $planCases cases keep the rule$(if ($planFailures.Count) { "; first: $($planFailures[0])" })"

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
            $output = & pwsh -NoProfile -File (Join-Path $tools 'configure-nut-client.ps1') 2>&1 | Out-String
            return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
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

    Write-Host '== scripts/tasks/nut-client.yml'

    $ansible = Get-Command ansible-playbook -ErrorAction SilentlyContinue
    if (-not $ansible) { throw 'ansible-playbook is not installed; these tests need it.' }

    # Stands in for ansible.windows.win_shell: runs the task's command here and
    # returns what win_shell returns. The task names a Windows path; this
    # host's shell reads the same folder with forward slashes. Like win_shell,
    # it does not run in check mode.
    $modules = Join-Path $work 'collections' 'ansible_collections' 'ansible' 'windows' 'plugins' 'modules'
    New-Item -ItemType Directory -Path $modules -Force | Out-Null
    $python = (Get-Command python3).Source
    Set-Content -LiteralPath (Join-Path $modules 'win_shell.py') -Value @"
#!$python
import subprocess
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(_raw_params=dict(type="str", required=True)))
command = module.params["_raw_params"].replace("\\", "/")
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
    function Invoke-Play([string]$ToolsDir, [string[]]$Arguments = @()) {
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
            $output = & $ansible.Source -v --inventory 'localhost,' --extra-vars "@$varsFile" @Arguments (Join-Path $work 'play.yml') 2>&1 | Out-String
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
    Assert-True ($play.Output -match 'its reason was withheld because it held a NUT setting') 'a reason that still holds a NUT setting is withheld'
    Assert-True (-not (Test-HoldsSecret $play.Output)) 'and the play output holds none'

    Set-FakeScript "Write-Host 'nothing useful'; exit 3"
    $play = Invoke-Play $fakeTools
    Assert-True ($play.Output -match 'it printed no reason \(exit code 3\): non-zero return code') "a failure without a FAILED line says so with its exit code: $(($play.Output -split "`n" | Select-String 'step failed') -join ' | ')"

    foreach ($case in @(
            @{ Line = 'RESULT configure=Present autostart=Present start=Present'; Changed = $false }
            @{ Line = 'RESULT configure=Present autostart=Present start=AtSignIn'; Changed = $false }
            @{ Line = 'RESULT configure=Configured autostart=Present start=Restarted'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Configured start=Present'; Changed = $true }
            @{ Line = 'RESULT configure=Present autostart=Present start=Started'; Changed = $true }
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
