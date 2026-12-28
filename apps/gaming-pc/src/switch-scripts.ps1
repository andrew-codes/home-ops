# Replaces the scripts in developer/tools with the ones beside this script. The deploy copies src/ to a
# staging folder and runs this from there:
#   pwsh -NoProfile -File <staging folder>\switch-scripts.ps1 -Tools <developer\tools>
#
# The nightly self-update, the Update-Gaming-PC task, copies the latest release over the same folder. So this
# waits for one that is running, removes the task, puts the scripts in place and has install.ps1 register the
# task again. If a step fails, the earlier scripts and tasks come back.
param(
    [Parameter(Mandatory = $true)][string]$Tools,
    # A self-update can be installing a graphics driver, which takes minutes and must not be cut off.
    [double]$WaitMinutes = 30
)
$ErrorActionPreference = 'Stop'

$TaskName = 'Update-Gaming-PC'
$Backup = "$Tools-before-deploy"
# Not scripts: src/dxl.ps1 owns dxl, whose exe is locked while DXL runs, and the deploy downloads gsync.exe.
$Kept = 'dxl', 'gsync.exe'

function Test-SelfUpdateRunning {
    # Both, because a run that has just started has no process yet, and a task that was removed has no state.
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task.State -eq 'Running') { return $true }
    return @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'pwsh.exe'" | Where-Object CommandLine -like '*update-self.ps1*').Count -gt 0
}

$clock = [Diagnostics.Stopwatch]::StartNew()
function Wait-SelfUpdate {
    for ($looks = 0; Test-SelfUpdateRunning; $looks++) {
        if ($clock.Elapsed.TotalMinutes -ge $WaitMinutes) {
            throw "The nightly self-update still runs after $WaitMinutes minutes. It can be installing a driver, so it was left alone. Run the deploy again when it has ended."
        }
        if ($looks -eq 0) { Write-Host "Waiting up to $WaitMinutes minutes for the nightly self-update to end" }
        Start-Sleep -Seconds 5
    }
}

# Copies before it deletes, so that $To holds a whole set of scripts all the time.
function Copy-Scripts([string]$From, [string]$To) {
    foreach ($item in Get-ChildItem -LiteralPath $From -Force | Where-Object Name -NotIn $Kept) {
        Copy-Item -LiteralPath $item.FullName -Destination $To -Recurse -Force
    }
    $wanted = @(Get-ChildItem -LiteralPath $From -Recurse -Force | ForEach-Object { [IO.Path]::GetRelativePath($From, $_.FullName) })
    $extra = Get-ChildItem -LiteralPath $To -Force | Where-Object Name -NotIn $Kept |
        ForEach-Object { $_; if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -Force } } |
        Where-Object { [IO.Path]::GetRelativePath($To, $_.FullName) -notin $wanted } |
        # A folder sorts before what is in it, and is deleted after it.
        Sort-Object FullName -Descending
    foreach ($item in $extra) { Remove-Item -LiteralPath $item.FullName -Force }
}

$changing = $false
$step = 'wait'
try {
    Wait-SelfUpdate

    $step = 'save the earlier scripts'
    if (Test-Path -LiteralPath $Backup) { Remove-Item -LiteralPath $Backup -Recurse -Force }
    New-Item -ItemType Directory -Path $Backup | Out-Null
    Copy-Scripts $Tools $Backup
    $earlierTasks = @{}
    foreach ($name in $TaskName, 'Start-DXL') {
        if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { $earlierTasks[$name] = Export-ScheduledTask -TaskName $name }
    }

    $step = 'remove the nightly task'
    $changing = $true
    if ($earlierTasks[$TaskName]) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    # A run can start between the last look and the removal, and the removal does not stop it.
    Wait-SelfUpdate

    $step = 'copy the scripts'
    Copy-Scripts $PSScriptRoot $Tools

    $step = 'register the tasks'
    $global:LASTEXITCODE = 0
    & (Join-Path $Tools 'install.ps1')
    if ($LASTEXITCODE -ne 0) { throw "install.ps1 exited with code $LASTEXITCODE." }
}
catch {
    Write-Host "FAILED step=$step $_"
    if ($changing) {
        # Each on its own: with either set of scripts in the folder, a registered task works.
        $putBack = [ordered]@{
            'tasks'   = {
                foreach ($name in $earlierTasks.Keys) {
                    if (-not (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) { Register-ScheduledTask -TaskName $name -Xml $earlierTasks[$name] | Out-Null }
                }
            }
            'scripts' = { Copy-Scripts $Backup $Tools }
        }
        foreach ($what in $putBack.Keys) {
            try { & $putBack[$what]; Write-Host "The earlier $what are back." }
            catch { Write-Host "FAILED to put the earlier $what back: $_ The next deploy that succeeds replaces them." }
        }
        if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { Write-Host 'The nightly self-update is NOT registered. The next deploy that succeeds registers it.' }
    }
    else {
        Write-Host 'Nothing was changed.'
    }
    exit 1
}

try { Remove-Item -LiteralPath $Backup -Recurse -Force } catch { Write-Host "Could not delete ${Backup}: $_ The next deploy deletes it." }
Write-Host 'developer/tools now holds the scripts of this deploy.'
