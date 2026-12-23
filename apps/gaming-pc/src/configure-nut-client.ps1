# Configures WinNUT-Client's connection to the TrueNAS NUT server and
# its shutdown thresholds, then makes sure it is actually running.
#
# Run as its own step in scripts/tasks/nut-client.yml, separate from
# software.ps1's winget install of the package - so only this task's Ansible
# invocation carries the NUT monitor credentials (no_log'd there) without
# hiding software.ps1's own install/warning output.
#
# Reads its inputs from environment variables so the credentials never appear
# on a process command line or in Ansible's own module-arg logging - see
# scripts/tasks/nut-client.yml's `environment:` block for this task.
#
# no_log hides this script's whole output, a failure included, so on failure
# it prints one "FAILED step=..." line with the NUT monitor credentials and the
# server address hidden, which the next task in nut-client.yml shows, and
# exits 1. On success its last line is the RESULT line that task reads.

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

# Defined here, not in nut-client.ps1, so that a failure to load
# nut-client.ps1 or logging.ps1 is reported with the same hiding as every
# other step: they exist as soon as this script parses.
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

# tests/nut-client.test.ps1 dot-sources this script for the two functions
# above; the step itself runs only when the script is run.
if ($MyInvocation.InvocationName -eq '.') { return }

$Step = 'load'
$Secrets = @($env:NUT_MONITOR_PASSWORD, $env:NUT_MONITOR_USERNAME, $env:NUT_SERVER_ADDRESS)
# Set once logging.ps1 has loaded. Asking for Write-Log instead could load
# another module's command of that name.
$Logging = $false

# Everything, the two dot-sourced files included, runs inside this try: a
# failure to load them has to print its reason too, not only reach stderr.
try {
    $ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    . (Join-Path $ScriptDir 'logging.ps1')
    $Logging = $true
    . (Join-Path $ScriptDir 'nut-client.ps1')

    $Step = 'inputs'
    $RequiredEnvVars = @(
        'NUT_SERVER_ADDRESS', 'NUT_SERVER_PORT', 'NUT_UPS_NAME',
        'NUT_MONITOR_USERNAME', 'NUT_MONITOR_PASSWORD', 'NUT_BATTERY_CHARGE_FLOOR'
    )
    foreach ($name in $RequiredEnvVars) {
        if (-not (Test-Path "env:$name")) {
            throw "Required environment variable $name is not set."
        }
    }

    Write-Log '=== configure-nut-client.ps1 ==='

    $Step = 'settings'
    $configureOutcome = Set-WinNutClientSettings `
        -ServerAddress $env:NUT_SERVER_ADDRESS `
        -ServerPort ([int]$env:NUT_SERVER_PORT) `
        -UpsName $env:NUT_UPS_NAME `
        -MonitorUsername $env:NUT_MONITOR_USERNAME `
        -MonitorPassword $env:NUT_MONITOR_PASSWORD `
        -BatteryChargeFloor ([int]$env:NUT_BATTERY_CHARGE_FLOOR)

    $Step = 'locate'
    $folders = Get-WinNutClientCandidateDirectory
    $executable = Find-WinNutClientExecutable -Directory $folders
    if (-not $executable) {
        throw ("WinNUT-Client.exe is not in any of: {0}. software.ps1's user phase installs it (winget nutdotnet.WinNUT)." -f ($folders -join '; '))
    }
    Write-Log "  WinNUT-Client: $executable"

    $Step = 'autostart'
    $autostartOutcome = Set-WinNutClientAutoStart -Executable $executable

    $Step = 'start'
    # Pending since the first settings write of this run or of an earlier
    # one that stopped before its restart; see Write-NutClientSetting.
    $start = Start-WinNutClient -SettingsStale (Get-WinNutClientRestartPending)
    Set-WinNutClientRestartPending -Pending $false
}
catch {
    $line = Format-NutClientFailure -Step $Step -ErrorRecord $_ -Secret $Secrets
    # The log is best effort; the line on stdout is what the deploy shows. A
    # Write-Log that fails prints it here instead, and one that fails only
    # writing the log file, after printing, leaves it on stdout twice.
    $printed = $false
    if ($Logging) { try { Write-Log $line; $printed = $true } catch { } }
    if (-not $printed) { Write-Host $line }
    exit 1
}

# Parsed by scripts/tasks/nut-client.yml to decide changed/unchanged.
Write-Log ("RESULT configure={0} autostart={1} start={2} stopped={3}" -f $configureOutcome, $autostartOutcome, $start.Outcome, $start.Stopped)
