# Helper for the "Install the NVIDIA app" task, embedded into its script by deploy.yml.

# Waits for the NVIDIA app installer process to exit, up to $Deadline, then checks the
# install is complete: the installer exited, the Add/Remove Programs entry exists
# ($GetInstalled returns it) and the app executable is in place. Returns the entry.
# The installer is never stopped: if it is still running at the deadline this throws.
# The app UI the installer launches (a process running $AppExe) is stopped as it appears
# so it cannot keep the installer alive or block later tasks.
function Wait-NvidiaAppInstall {
    param(
        [Parameter(Mandatory)] $Installer,
        [Parameter(Mandatory)] [string] $AppExe,
        [Parameter(Mandatory)] [scriptblock] $GetInstalled,
        [Parameter(Mandatory)] [datetime] $Deadline,
        [int] $PollSeconds = 10
    )
    while ($true) {
        Get-Process -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -eq $AppExe } |
            Stop-Process -Force -ErrorAction SilentlyContinue
        if ($Installer.HasExited) { break }
        if ((Get-Date) -ge $Deadline) {
            throw "The NVIDIA app installer (pid $($Installer.Id)) was still running at the time limit."
        }
        Start-Sleep -Seconds $PollSeconds
    }
    $installed = & $GetInstalled
    if (-not $installed) {
        throw "The NVIDIA app is not registered in Add/Remove Programs after the installer exited (exit code $($Installer.ExitCode))."
    }
    if (-not (Test-Path -LiteralPath $AppExe)) {
        throw "The NVIDIA app installer exited (exit code $($Installer.ExitCode)) but $AppExe is missing."
    }
    return $installed
}
