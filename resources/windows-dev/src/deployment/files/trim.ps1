# Trim (discard) on windows-dev, whose disk shares a drive on pve-next with k8s-main. deploy
# prepends this file to the scripts that turn trim off and check it; it only defines functions.
#
# Windows sends trims in two ways, and both are turned off: a delete notification for each file it
# frees (fsutil's DisableDeleteNotify, 1 is off), and the retrim of all free space that the
# scheduled drive optimization runs.
$TrimReadme = "See 'Trim' in resources/windows-dev/README.md."
$TrimTaskPath = '\Microsoft\Windows\Defrag\'
$TrimTaskName = 'ScheduledDefrag'

function Get-TrimFileSystem {
  # fsutil keeps one setting for NTFS and one for ReFS, which a Dev Drive is formatted with.
  'NTFS'
  $refs = @(Get-Volume -ErrorAction Stop | Where-Object { "$($_.FileSystemType)" -eq 'ReFS' })
  if ($refs.Count -gt 0) { 'ReFS' }
}

function Invoke-Fsutil {
  # Windows PowerShell turns each line a program writes to stderr into an error, which 'Stop' throws.
  $ErrorActionPreference = 'Continue'
  $said = (& fsutil.exe @args 2>&1 | ForEach-Object { "$_" }) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "fsutil $args failed (exit code $LASTEXITCODE): $said" }
  $said
}

function Read-DeleteNotify {
  # DisableDeleteNotify of one file system: 0, 1 or 'not set'.
  param([string]$FileSystem)
  $said = Invoke-Fsutil behavior query DisableDeleteNotify
  if ($said -match "(?m)^\s*$FileSystem DisableDeleteNotify\s*=\s*(\d+)") { return [int]$Matches[1] }
  if ($said -match "(?m)^\s*$FileSystem DisableDeleteNotify is not currently set") { return 'not set' }
  throw "fsutil behavior query DisableDeleteNotify said nothing deploy can read about ${FileSystem}: $said $TrimReadme"
}

function Get-TrimTask {
  Get-ScheduledTask -TaskPath $TrimTaskPath -TaskName $TrimTaskName -ErrorAction Stop
}

function Get-BootTime {
  # Compared before and after a deploy, it shows whether Windows restarted. A failed read is
  # reported, never thrown, so it cannot keep trim on.
  try {
    "Windows last booted $((Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().ToString('u'))."
  } catch {
    "Windows' last boot time could not be read: $($_.Exception.Message)"
  }
}

function Get-TrimSchedule {
  # When Windows runs the drive optimization, as it stands before deploy turns it off. It has no
  # time of day of its own when Automatic Maintenance runs it, only a period and a deadline.
  param($Task)
  # Only a report: a failed read is said, never thrown, so it cannot keep the retrim on.
  try {
    $info = Get-ScheduledTaskInfo -TaskPath $TrimTaskPath -TaskName $TrimTaskName -ErrorAction Stop
    $maintenance = $Task.Settings.MaintenanceSettings
    "$TrimTaskName last run $($info.LastRunTime), next run $($info.NextRunTime), " +
    "triggers $(@($Task.Triggers | Where-Object { $_ }).Count), maintenance period $($maintenance.Period), deadline $($maintenance.Deadline)."
  } catch {
    "The schedule of $TrimTaskName could not be read: $($_.Exception.Message)"
  }
}

function Disable-Trim {
  # Turns both off. Reports what it found, so the earlier values can be put back.
  $changed = $false
  $lines = [System.Collections.Generic.List[string]]::new()
  $lines.Add((Get-BootTime))
  foreach ($fileSystem in Get-TrimFileSystem) {
    $was = Read-DeleteNotify $fileSystem
    $lines.Add("$fileSystem DisableDeleteNotify was $was.")
    if ($was -ne 1) {
      $null = Invoke-Fsutil behavior set DisableDeleteNotify $fileSystem 1
      $changed = $true
    }
  }
  $task = Get-TrimTask
  $lines.Add("$TrimTaskName was $($task.State).")
  $lines.Add((Get-TrimSchedule $task))
  if ("$($task.State)" -ne 'Disabled') {
    $null = Disable-ScheduledTask -TaskPath $TrimTaskPath -TaskName $TrimTaskName -ErrorAction Stop
    $changed = $true
  }
  [pscustomobject]@{ Changed = $changed; Lines = $lines }
}

function Confirm-TrimOff {
  # What is off, or a throw naming everything that still sends trims. Reads only.
  $lines = [System.Collections.Generic.List[string]]::new()
  $problems = @()
  foreach ($fileSystem in Get-TrimFileSystem) {
    $value = Read-DeleteNotify $fileSystem
    if ($value -eq 1) { $lines.Add("$fileSystem delete notifications are off (DisableDeleteNotify = 1).") }
    else { $problems += "$fileSystem still sends delete notifications (DisableDeleteNotify is $value)." }
  }
  $state = "$((Get-TrimTask).State)"
  if ($state -eq 'Disabled') { $lines.Add("The scheduled drive optimization ($TrimTaskName) is disabled.") }
  else { $problems += "The scheduled drive optimization ($TrimTaskName), which retrims, is $state, not Disabled." }
  if ($problems.Count -gt 0) { throw "windows-dev can still trim the shared drive:`n- $($problems -join "`n- ")`n$TrimReadme" }
  $lines.Add((Get-BootTime))
  $lines
}
