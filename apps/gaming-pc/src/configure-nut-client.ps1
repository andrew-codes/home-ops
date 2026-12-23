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

$Step = 'load'

# Everything, the two dot-sourced files included, runs inside the try below: a
# failure to load them has to print its reason too, not only reach stderr,
# which the deploy's no_log'd step shows nothing of. Without the helper
# functions the line hides the NUT values with a plain replace.
$Secrets = @($env:NUT_MONITOR_PASSWORD, $env:NUT_MONITOR_USERNAME, $env:NUT_SERVER_ADDRESS)

try {
    $ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
    . (Join-Path $ScriptDir 'logging.ps1')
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
    $failure = $_
    try {
        $line = Format-NutClientFailure -Step $Step -ErrorRecord $failure -Secret $Secrets
    }
    catch {
        # Format-NutClientFailure is missing or broke: build the line by hand.
        $text = 'step={0} {1}: {2}' -f $Step, $failure.Exception.GetType().FullName, $failure.Exception.Message
        foreach ($value in @($Secrets | Where-Object { $_ })) {
            $text = [regex]::Replace($text, [regex]::Escape($value), '***', 'IgnoreCase')
        }
        $line = 'FAILED ' + (($text -replace '\s+', ' ').Trim())
    }
    # Write-Log prints before it writes the log file, so a log write that
    # fails after the print still leaves the reason on stdout; without
    # Write-Log (logging.ps1 did not load) the line is printed directly.
    if (Get-Command Write-Log -ErrorAction SilentlyContinue) { try { Write-Log $line } catch { } }
    else { Write-Host $line }
    exit 1
}

# Parsed by scripts/tasks/nut-client.yml to decide changed/unchanged.
Write-Log ("RESULT configure={0} autostart={1} start={2} stopped={3}" -f $configureOutcome, $autostartOutcome, $start.Outcome, $start.Stopped)
