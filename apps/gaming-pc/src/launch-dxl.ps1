# Starts DXL (DLSS eXtended Loader) if it is not already running, minimizing
# its window once one appears. Safe to run manually, from the Start-DXL
# scheduled task (Windows startup), or from Update-DXL after installing a new
# version - it no-ops rather than double-launching when DXL is already up.
#
# It holds the update lock while it does, because a start that was asked for can
# come at any later moment, also while an update replaces DXL. It then waits.
#
# -Tools is the folder that holds dxl, by default the one of this script. The
# Start-DXL-After-Deploy-* task of a deploy runs a copy from another folder: see install.ps1.
#
# Keep the name: the latest release can be older than the lock, and its
# start-dxl.ps1 must not take this one's place.
param([string]$Tools = $PSScriptRoot)

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
. (Join-Path $ScriptDir "logging.ps1")
. (Join-Path $ScriptDir "update-lock.ps1")

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DxlWindow {
    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
}
"@

$SW_MINIMIZE = 6
$DxlDir = Join-Path $Tools "dxl"
$DxlExe = Join-Path $DxlDir "DXL.exe"

# As long as a nightly run waits, because nothing asks for this start again before the next sign-in.
try { $lock = Enter-UpdateLock $Tools -WaitMinutes 720 }
catch {
    Write-Log "DXL was not started. $_"
    exit 1
}

try {
    # A DXL in another folder is not this one. One that runs as an administrator can be: Windows gives no path for it here.
    $existing = Get-Process -Name "DXL" -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or $_.Path -eq $DxlExe } | Select-Object -First 1
    if ($existing) {
        Write-Log "DXL is already running (PID $($existing.Id)); not starting a second copy."
        exit 0
    }

    if (-not (Test-Path $DxlExe)) {
        Write-Log "DXL.exe not found at $DxlExe; nothing to start."
        exit 1
    }

    Write-Log "Starting DXL..."
    $process = Start-Process -FilePath $DxlExe -WorkingDirectory $DxlDir -PassThru

    # The main window is not necessarily created the instant the process starts,
    # so poll briefly rather than assuming MainWindowHandle is already populated.
    $deadline = (Get-Date).AddSeconds(15)
    $handle = [IntPtr]::Zero
    while ((Get-Date) -lt $deadline) {
        $process.Refresh()
        if ($process.MainWindowHandle -ne [IntPtr]::Zero) {
            $handle = $process.MainWindowHandle
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if ($handle -ne [IntPtr]::Zero) {
        [DxlWindow]::ShowWindowAsync($handle, $SW_MINIMIZE) | Out-Null
        Write-Log "DXL started (PID $($process.Id)) and minimized."
    }
    else {
        Write-Log "DXL started (PID $($process.Id)) but no window appeared within 15s to minimize."
    }
}
finally { $lock.Dispose() }
