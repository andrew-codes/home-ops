# WinNUT-Client (NUT UPS monitoring client) helpers for
# configure-nut-client.ps1.
#
# WinNUT-Client has no CLI or plain config file of its own to script against.
# An earlier version of this file loaded the app's compiled Settings class by
# reflection (My.Settings), matching the schema on GitHub's main branch and
# documented as "not execution-tested". Running it against a real host (winget
# currently publishes v2.2.8719) showed that schema does not exist in any
# shipped release: MySettings has zero properties, compile-time or dynamic, at
# both v2.2.8719 and the latest real tag (v7.7.1.0) - main is ahead of every
# release. The real, confirmed mechanism (found via a before/after registry
# diff around WinNUT-Client's own Preferences dialog, against v2.2.8719) is a
# plain flat key tree under HKCU:\Software\WinNUT, one subkey per settings
# page:
#
#   Appareance\{MinimizeToTray,MinimizeOnStart,CloseToTray,StartWithWindows}
#   Connexion\{ServerAddress,Port,UPSName,NutLogin,NutPassword,AutoReconnect}
#   Power\{ShutdownLimitBatteryCharge,Follow_FSD,...}
#
# NutLogin/NutPassword are DPAPI-protected (DataProtectionScope.CurrentUser)
# and Unicode-encoded before protecting, matching WinNUT-Client_Common's
# SerializedProtectedString.vb exactly - same CryptProtectData blob format,
# reproduced directly here rather than through that type. CurrentUser DPAPI
# needs the user's password in the logon session: an SSH key sign-in has none
# and Protect throws, so the deploy runs this with become (runas and the
# password), as Ansible's Windows docs say for DPAPI.
#
# Requires logging.ps1 (Write-Log) to be dot-sourced first.

# Where winget's two WinNUT-Client 2.2.8719 installers put WinNUT-Client.exe.
# The MSI (Scope: user) registers itself as "WinNUT" with no InstallLocation
# and installs to [ProgramFilesFolder]\WinNUT-client (its DIRCA_TARGETDIR
# custom action; an x86 package, so Program Files (x86)), or to
# %LOCALAPPDATA%\Programs\WinNUT-client when Windows Installer resolves
# ProgramFilesFolder per user. The portable zip registers "WinNUT" with
# InstallLocation set to its folder under WinGet\Packages. Which one winget
# picks depends on its version, so every place is looked at.
function Get-NutClientUninstallEntry {
    $uninstallRoots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    return @(Get-ItemProperty -Path $uninstallRoots -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like 'WinNUT*' })
}

function Get-WinNutClientCandidateDirectory {
    <#
    .SYNOPSIS
        The folders WinNUT-Client.exe may be in, most specific first.
    .OUTPUTS
        Every InstallLocation a WinNUT uninstall entry records, then the
        MSI's per-user and Program Files folders.
    #>
    param([object[]]$UninstallEntry = (Get-NutClientUninstallEntry))

    $recorded = @($UninstallEntry |
            Where-Object { $_.DisplayName -like 'WinNUT*' -and $_.InstallLocation } |
            ForEach-Object { $_.InstallLocation.TrimEnd('\', '/') })
    $msiFolders = @(
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs' 'WinNUT-client' }
        if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'WinNUT-client' }
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'WinNUT-client' }
    )
    return @($recorded + $msiFolders | Select-Object -Unique)
}

function Find-WinNutClientExecutable {
    <#
    .OUTPUTS
        The full path of the first WinNUT-Client.exe in the given folders, or
        $null when none of them has one.
    #>
    param([string[]]$Directory)

    foreach ($folder in $Directory) {
        $exe = Join-Path $folder 'WinNUT-Client.exe'
        if (Test-Path -LiteralPath $exe -PathType Leaf) {
            return $exe
        }
    }
    return $null
}

function Protect-NutClientString {
    <#
    .SYNOPSIS
        DPAPI-protects a string the same way SerializedProtectedString.vb
        does: Unicode bytes, CurrentUser scope, no extra entropy.
    #>
    param([Parameter(Mandatory = $true)] [string]$PlainText)

    $bytes = [System.Text.Encoding]::Unicode.GetBytes($PlainText)
    $protected = [System.Security.Cryptography.ProtectedData]::Protect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    return [Convert]::ToBase64String($protected)
}

function Unprotect-NutClientString {
    <#
    .SYNOPSIS
        Reverses Protect-NutClientString, for idempotency comparisons.
    .OUTPUTS
        The plaintext, or $null if the stored value is absent or cannot be
        unprotected (e.g. it was written under a different Windows account -
        DPAPI CurrentUser-scoped values are not portable across accounts).
    #>
    param([string]$Protected)

    if ([string]::IsNullOrEmpty($Protected)) {
        return $null
    }
    try {
        $bytes = [Convert]::FromBase64String($Protected)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
            $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        return [System.Text.Encoding]::Unicode.GetString($plain)
    }
    catch {
        return $null
    }
}

function Write-NutClientSetting {
    <#
    .SYNOPSIS
        Writes one WinNUT-Client setting, after recording that the running
        client needs a restart.
    .DESCRIPTION
        The marker goes first so a run that stops after this write, even
        killed, still leaves the next run restarting the client that read
        the older settings.
    #>
    param(
        [Parameter(Mandatory = $true)] [string]$Path,
        [Parameter(Mandatory = $true)] [string]$Name,
        [Parameter(Mandatory = $true)] $Value
    )

    Set-WinNutClientRestartPending -Pending $true
    New-ItemProperty -Path $Path -Name $Name -Value $Value -Force | Out-Null
}

function Set-NutClientRegistryValues {
    <#
    .SYNOPSIS
        Idempotently applies a table of registry values under one key,
        creating the key first if it does not exist yet (a machine that has
        never launched WinNUT-Client once has none of this key tree).
    .OUTPUTS
        $true if anything actually changed, otherwise $false.
    #>
    param(
        [Parameter(Mandatory = $true)] [string]$Path,
        [Parameter(Mandatory = $true)] [hashtable]$Values
    )

    if (-not (Test-Path $Path)) {
        New-Item -Path $Path -Force | Out-Null
    }

    $changed = $false
    $current = Get-ItemProperty -Path $Path -ErrorAction SilentlyContinue

    foreach ($name in $Values.Keys) {
        $desired = $Values[$name]
        $existing = if ($current) { $current.$name } else { $null }
        if ("$existing" -ne "$desired") {
            Write-NutClientSetting -Path $Path -Name $name -Value $desired
            $changed = $true
        }
    }

    return $changed
}

function Set-WinNutClientSettings {
    <#
    .SYNOPSIS
        Points WinNUT-Client at the NUT server and configures its shutdown
        thresholds, by writing its registry settings directly.
    .DESCRIPTION
        Idempotent: only writes a value when it actually needs to change.
        Must run as the Windows account WinNUT-Client runs as, signed in with
        its password - NutLogin/NutPassword are DPAPI-protected with
        DataProtectionScope.CurrentUser, so a value protected under one
        account cannot be read back correctly under another.
    .OUTPUTS
        'Configured' if any setting changed, otherwise 'Present'.
    #>
    param(
        [Parameter(Mandatory = $true)] [string]$ServerAddress,
        [Parameter(Mandatory = $true)] [int]$ServerPort,
        [Parameter(Mandatory = $true)] [string]$UpsName,
        [Parameter(Mandatory = $true)] [string]$MonitorUsername,
        [Parameter(Mandatory = $true)] [string]$MonitorPassword,
        [Parameter(Mandatory = $true)] [int]$BatteryChargeFloor
    )

    $base = 'HKCU:\Software\WinNUT'
    $changed = $false

    $changed = (Set-NutClientRegistryValues -Path "$base\Appareance" -Values @{
            MinimizeToTray   = 'True'
            MinimizeOnStart  = 'True'
            CloseToTray      = 'True'
            StartWithWindows = 'True'
        }) -or $changed

    $connexionPath = "$base\Connexion"
    $changed = (Set-NutClientRegistryValues -Path $connexionPath -Values @{
            ServerAddress = $ServerAddress
            Port          = $ServerPort
            UPSName       = $UpsName
            AutoReconnect = 'True'
        }) -or $changed

    # NutLogin/NutPassword are handled separately from the flat values above:
    # DPAPI protection is not deterministic (a fresh random blob each time),
    # so equality has to be checked against the *decrypted* current value,
    # not the stored ciphertext.
    $currentConnexion = Get-ItemProperty -Path $connexionPath -ErrorAction SilentlyContinue
    if ((Unprotect-NutClientString $currentConnexion.NutLogin) -ne $MonitorUsername) {
        Write-NutClientSetting -Path $connexionPath -Name 'NutLogin' -Value (Protect-NutClientString $MonitorUsername)
        $changed = $true
    }
    if ((Unprotect-NutClientString $currentConnexion.NutPassword) -ne $MonitorPassword) {
        Write-NutClientSetting -Path $connexionPath -Name 'NutPassword' -Value (Protect-NutClientString $MonitorPassword)
        $changed = $true
    }

    $changed = (Set-NutClientRegistryValues -Path "$base\Power" -Values @{
            ShutdownLimitBatteryCharge = $BatteryChargeFloor
            Follow_FSD                 = 'True'
        }) -or $changed

    if ($changed) {
        Write-Log '  WinNUT-Client: settings updated'
        return 'Configured'
    }

    Write-Log '  WinNUT-Client: settings already up to date'
    return 'Present'
}

# The scheduled task that starts WinNUT-Client in the signed-in user's own
# session: at each sign-in, and on demand from the deploy, which runs in an SSH
# session that has no desktop. A process the deploy started itself would land
# in that session, invisible, and may end with it.
$script:WinNutClientTaskName = 'Gaming-PC-WinNUT-Client'
# Per-user state that is not WinNUT-Client's own, kept beside it the way
# monitoring.ps1 keeps HKLM:\SOFTWARE\gaming-pc\monitoring.
$script:NutClientStateKey = 'HKCU:\Software\gaming-pc\nut-client'

function Set-WinNutClientAutoStart {
    <#
    .SYNOPSIS
        Registers the task that starts WinNUT-Client at the user's sign-in.
    .DESCRIPTION
        WinNUT-Client's own StartWithWindows setting only adds its Run value
        when its Preferences dialog is saved, so writing the setting alone
        never makes it start. The task is the project's way of running a
        desktop app in the user's session (install.ps1's Start-DXL is the
        same): Interactive, not elevated, never stopped by a time limit or a
        switch to battery, since the client has to keep watching the UPS.
    .OUTPUTS
        'Configured' when the task was registered or changed, otherwise
        'Present'.
    #>
    param([Parameter(Mandatory = $true)] [string]$Executable)

    $user = "$env:USERDOMAIN\$env:USERNAME"
    $existing = Get-ScheduledTask -TaskName $script:WinNutClientTaskName -ErrorAction SilentlyContinue
    if (Test-WinNutClientTaskCurrent -Task $existing -Executable $Executable -User $user) {
        Write-Log '  WinNUT-Client: sign-in task already up to date'
        return 'Present'
    }

    $action = New-ScheduledTaskAction -Execute $Executable -WorkingDirectory (Split-Path -Parent $Executable)
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
        -Description 'Starts WinNUT-Client at sign-in. Registered by the gaming-pc deploy (configure-nut-client.ps1).'

    Register-ScheduledTask -TaskName $script:WinNutClientTaskName -InputObject $task -Force | Out-Null
    Write-Log '  WinNUT-Client: sign-in task registered'
    return 'Configured'
}

function Test-WinNutClientTaskCurrent {
    <#
    .SYNOPSIS
        Whether a registered task is, in every setting that matters, the
        one Set-WinNutClientAutoStart registers.
    .DESCRIPTION
        Read from the task itself, so a task someone disabled or edited is
        registered again. Task Scheduler gives a local account's user back
        with or without its domain, so both are accepted. The trigger it
        registers has no end date: an end date, or a start date still to
        come, can keep the client from starting at the next sign-in.
    .PARAMETER Task
        What Get-ScheduledTask returns for it, or $null when there is none.
    #>
    param(
        $Task,
        [Parameter(Mandatory = $true)] [string]$Executable,
        [Parameter(Mandatory = $true)] [string]$User
    )

    if (-not $Task) { return $false }
    $users = @($User, ($User -split '\\')[-1])
    $actions = @($Task.Actions)
    $triggers = @($Task.Triggers)
    $start = [datetime]::MinValue
    $startsLater = "$($triggers[0].StartBoundary)" -and
        (-not [datetime]::TryParse("$($triggers[0].StartBoundary)", [ref]$start) -or $start -gt (Get-Date))
    return [bool]("$($Task.State)" -ne 'Disabled' -and $Task.Settings.Enabled -and
        $actions.Count -eq 1 -and $actions[0].Execute -eq $Executable -and
        $triggers.Count -eq 1 -and $triggers[0].CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and
        $triggers[0].Enabled -and $users -contains $triggers[0].UserId -and
        -not "$($triggers[0].EndBoundary)" -and -not $startsLater -and
        $users -contains $Task.Principal.UserId -and
        "$($Task.Principal.LogonType)" -eq 'Interactive' -and "$($Task.Principal.RunLevel)" -eq 'Limited' -and
        -not $Task.Settings.DisallowStartIfOnBatteries -and -not $Task.Settings.StopIfGoingOnBatteries -and
        "$($Task.Settings.ExecutionTimeLimit)" -eq 'PT0S' -and "$($Task.Settings.MultipleInstances)" -eq 'IgnoreNew')
}

function Get-WinNutClientRestartPending {
    $value = (Get-ItemProperty -Path $script:NutClientStateKey -Name 'RestartPending' -ErrorAction SilentlyContinue).RestartPending
    return $value -eq 'True'
}

function Set-WinNutClientRestartPending {
    <#
    .SYNOPSIS
        Records that the running WinNUT-Client still holds older settings.
    .DESCRIPTION
        WinNUT-Client reads its settings only when it starts. A run that
        changes them and then fails before the restart would otherwise leave
        the next run seeing unchanged settings and keeping the stale client.
    #>
    param([Parameter(Mandatory = $true)] [bool]$Pending)

    if ((Get-WinNutClientRestartPending) -eq $Pending) {
        return
    }
    if (-not (Test-Path $script:NutClientStateKey)) {
        New-Item -Path $script:NutClientStateKey -Force | Out-Null
    }
    New-ItemProperty -Path $script:NutClientStateKey -Name 'RestartPending' -Value ([string]$Pending) -PropertyType String -Force | Out-Null
}

function Get-WinNutClientStartPlan {
    <#
    .SYNOPSIS
        Decides which WinNUT-Client processes to stop and whether to start one.
    .DESCRIPTION
        Pure, so every combination can be checked off the gaming PC.
        A client that read older settings is stopped. While the user is
        signed in, one with the current settings must run in their session,
        and none is started beside one already there; a client outside every
        session of theirs (one an earlier SSH session started) is stopped.
        When they are not signed in, nothing can start in their session, so
        the sign-in task starts it later.
    .PARAMETER Client
        The user's running WinNUT-Client processes, each with a SessionId.
    .PARAMETER UserSession
        The ids of the sessions the user is signed in to.
    .OUTPUTS
        Stop: the clients to stop. Start: whether to start one in the user's
        session. Outcome: Present, Started, Restarted or AtSignIn.
    #>
    param(
        [Parameter(Mandatory = $true)] [bool]$SettingsStale,
        [object[]]$Client = @(),
        [int[]]$UserSession = @()
    )

    $signedIn = $UserSession.Count -gt 0
    $inSession = @($Client | Where-Object { $UserSession -contains $_.SessionId })

    if ($SettingsStale) {
        $stop = @($Client)
        $start = $signedIn
        $outcome = if (-not $signedIn) { 'AtSignIn' } elseif ($Client.Count -gt 0) { 'Restarted' } else { 'Started' }
    }
    elseif (-not $signedIn) {
        $stop = @()
        $start = $false
        $outcome = if ($Client.Count -gt 0) { 'Present' } else { 'AtSignIn' }
    }
    elseif ($inSession.Count -gt 0) {
        $stop = @($Client | Where-Object { $UserSession -notcontains $_.SessionId })
        $start = $false
        $outcome = 'Present'
    }
    else {
        $stop = @($Client)
        $start = $true
        $outcome = 'Started'
    }

    return [pscustomobject]@{ Stop = $stop; Start = $start; Outcome = $outcome }
}

function Get-NutClientUserProcess {
    <#
    .OUTPUTS
        This user's WinNUT-Client processes and the shell processes that show
        where they are signed in, each with Name, ProcessId and SessionId.
    #>
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $names = @('WinNUT-Client.exe') + $script:NutClientSessionShell
    $filter = ($names | ForEach-Object { "Name = '$_'" }) -join ' OR '
    return @(Get-CimInstance -ClassName Win32_Process -Filter $filter |
            Where-Object {
                $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction SilentlyContinue
                $owner -and $owner.Sid -eq $sid
            } |
            ForEach-Object { [pscustomobject]@{ Name = $_.Name; ProcessId = [int]$_.ProcessId; SessionId = [int]$_.SessionId } })
}

# Each runs as the user for as long as they are signed in to a session.
# sihost.exe and taskhostw.exe keep running while Explorer restarts, so a
# restart does not make the user look signed out.
$script:NutClientSessionShell = @('explorer.exe', 'sihost.exe', 'taskhostw.exe')

function Get-WinNutClientSessionState {
    <#
    .OUTPUTS
        Client: this user's WinNUT-Client processes (ProcessId, SessionId).
        UserSession: the sessions other than 0 where this user runs a shell
        process, that is, the ones they are signed in to.
    #>
    param([object[]]$Process = (Get-NutClientUserProcess))

    return [pscustomobject]@{
        Client      = @($Process | Where-Object { $_.Name -eq 'WinNUT-Client.exe' } |
                ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; SessionId = $_.SessionId } })
        UserSession = @($Process | Where-Object { $script:NutClientSessionShell -contains $_.Name -and $_.SessionId -ne 0 } |
                ForEach-Object { $_.SessionId } | Sort-Object -Unique)
    }
}

function Start-WinNutClient {
    <#
    .SYNOPSIS
        Leaves WinNUT-Client running with the current settings in the user's
        session, following Get-WinNutClientStartPlan.
    .OUTPUTS
        Outcome: Present, Started, Restarted or AtSignIn. Stopped: how many
        clients it stopped.
    #>
    param(
        [Parameter(Mandatory = $true)] [bool]$SettingsStale,
        [int]$TimeoutSeconds = 30
    )

    $state = Get-WinNutClientSessionState
    $plan = Get-WinNutClientStartPlan -SettingsStale $SettingsStale -Client $state.Client -UserSession $state.UserSession

    # Stopping the task ends the client it started, so only a plan that
    # starts a new one may do it; one that keeps the client in the session
    # stops only the processes it names.
    if ($plan.Start) {
        Stop-ScheduledTask -TaskName $script:WinNutClientTaskName -ErrorAction SilentlyContinue
    }
    if ($plan.Stop.Count -gt 0) {
        $ids = @($plan.Stop | ForEach-Object { $_.ProcessId })
        $stopErrors = @()
        foreach ($id in $ids) {
            Stop-Process -Id $id -Force -ErrorAction SilentlyContinue -ErrorVariable +stopErrors
        }
        Wait-Process -Id $ids -Timeout $TimeoutSeconds -ErrorAction SilentlyContinue
        # Stop-Process and Wait-Process only report a failure, so the
        # processes are read back by id: a client that did not exit fails
        # the step before RestartPending is cleared, rather than passing as
        # stopped. The owner lookup is not repeated, since a lookup that
        # fails would hide a process that still runs.
        $left = @(Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ ProcessId = $_.Id } })
        if ($left.Count -gt 0) {
            throw ("WinNUT-Client process {0} did not exit within {1} s{2}" -f (($left | ForEach-Object ProcessId) -join ', '), $TimeoutSeconds,
                $(if ($stopErrors) { "; Stop-Process: $($stopErrors[0].Exception.Message)" } else { '.' }))
        }
        Write-Log ("  WinNUT-Client: stopped {0} running client(s)" -f $ids.Count)
    }

    if ($plan.Start) {
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        # MultipleInstances IgnoreNew drops a start while the task's last
        # instance still runs, so it is waited out first.
        while ((Get-ScheduledTask -TaskName $script:WinNutClientTaskName -ErrorAction SilentlyContinue).State -eq 'Running' -and
            (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 250
        }
        Start-ScheduledTask -TaskName $script:WinNutClientTaskName
        do {
            Start-Sleep -Milliseconds 500
            $now = Get-WinNutClientSessionState
            $running = @($now.Client | Where-Object { $now.UserSession -contains $_.SessionId })
        } until ($running.Count -gt 0 -or (Get-Date) -gt $deadline)
        if ($running.Count -eq 0) {
            $info = Get-ScheduledTaskInfo -TaskName $script:WinNutClientTaskName -ErrorAction SilentlyContinue
            throw ("WinNUT-Client did not start in the signed-in session within {0} s; the '{1}' task's last result is {2}." -f
                $TimeoutSeconds, $script:WinNutClientTaskName, $(if ($info) { '0x{0:X}' -f $info.LastTaskResult } else { 'unknown' }))
        }
    }

    switch ($plan.Outcome) {
        'Present' { Write-Log '  WinNUT-Client: already running' }
        'Started' { Write-Log '  WinNUT-Client: started in the signed-in session' }
        'Restarted' { Write-Log '  WinNUT-Client: restarted with the new settings' }
        'AtSignIn' { Write-Log '  WinNUT-Client: nobody is signed in; it starts at the next sign-in' }
    }
    return [pscustomobject]@{ Outcome = $plan.Outcome; Stopped = $plan.Stop.Count }
}

function Hide-NutClientSecret {
    <#
    .SYNOPSIS
        Removes the NUT settings that must stay out of the deploy's output.
    .DESCRIPTION
        Each secret is replaced in any letter case, longest first so a short
        one cannot split a longer one. A replacement can still join with its
        neighbours into a secret, so the result is checked again and dropped
        whole when one is left.
    .OUTPUTS
        The text with no secret in it in any letter case, or '' when it could
        not be made so.
    #>
    param(
        [AllowEmptyString()] [string]$Text,
        [AllowNull()] [AllowEmptyCollection()] [AllowEmptyString()] [string[]]$Secret
    )

    $secrets = @($Secret | Where-Object { -not [string]::IsNullOrEmpty($_) } | Sort-Object -Property Length -Descending)
    $options = [System.Text.RegularExpressions.RegexOptions]'IgnoreCase, CultureInvariant'
    $hidden = $Text
    foreach ($value in $secrets) {
        $hidden = [regex]::Replace($hidden, [regex]::Escape($value), '***', $options)
    }
    foreach ($value in $secrets) {
        if ($hidden.IndexOf($value, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return ''
        }
    }
    return $hidden
}

function Format-NutClientFailure {
    <#
    .SYNOPSIS
        The one line configure-nut-client.ps1 prints when it fails, which the
        deploy shows although the step itself is no_log.
    .OUTPUTS
        "FAILED step=<step> <exception type>: <message> (<file>:<line>)" on
        one line, with every secret hidden.
    #>
    param(
        [Parameter(Mandatory = $true)] [string]$Step,
        [Parameter(Mandatory = $true)] [System.Management.Automation.ErrorRecord]$ErrorRecord,
        [AllowNull()] [AllowEmptyCollection()] [AllowEmptyString()] [string[]]$Secret
    )

    $where = ''
    if ($ErrorRecord.InvocationInfo -and $ErrorRecord.InvocationInfo.ScriptName) {
        $where = ' ({0}:{1})' -f (Split-Path -Leaf $ErrorRecord.InvocationInfo.ScriptName), $ErrorRecord.InvocationInfo.ScriptLineNumber
    }
    $reason = 'step={0} {1}: {2}{3}' -f $Step, $ErrorRecord.Exception.GetType().FullName, $ErrorRecord.Exception.Message, $where
    # Hidden as written, then on one line so the deploy can pick it out
    # whole, then hidden again: collapsing whitespace can turn the text
    # around a secret with a space in it into that secret, or into the
    # secret's own collapsed form.
    $hidden = @($Secret) + @($Secret | Where-Object { $_ } | ForEach-Object { $_ -replace '\s+', ' ' })
    $reason = Hide-NutClientSecret -Text $reason -Secret $hidden
    if ($reason) {
        $reason = Hide-NutClientSecret -Text ($reason -replace '\s+', ' ').Trim() -Secret $hidden
    }
    if (-not $reason) {
        return 'FAILED (reason withheld: it held a NUT setting)'
    }
    return "FAILED $reason"
}
