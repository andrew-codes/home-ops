# Sudo for Windows: the "Enable sudo" switch in Settings, System, For developers, which Windows 11
# 24H2 and later have. deploy.yml prepends this file to the scripts that turn sudo on and check it;
# it only defines functions.
#
# sudo.exe reads its mode from the DWORD Enabled under $SudoSettingKey, which `sudo config --enable`
# writes, and caps it at the DWORD Enabled under $SudoPolicyKey: 0 is off, 1 In a new window,
# 2 With input disabled, 3 Inline, and a larger value counts as 3. A missing setting, or one that is
# not a DWORD, is off. A missing policy allows every mode, and a policy that is not a DWORD stops
# sudo altogether (microsoft/sudo, sudo/src/helpers.rs).
$SudoSettingKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Sudo'
$SudoPolicyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Sudo'
# The names Settings gives the modes, by value.
$SudoModeNames = 'off', 'In a new window', 'With input disabled', 'Inline'
$SudoReadme = "See 'sudo' in resources/windows-dev/README.md."

function Read-SudoValue {
  # The mode Enabled under $Key holds, 0 to 3; $null when the key or the value is missing; 'not a
  # DWORD' otherwise, including a value the registry provider reads as $null (a type it does not
  # support). Any other failure to read it, such as access denied, throws. Only a value that is not
  # there counts as missing, because a missing policy allows every mode.
  # PowerShell reads a DWORD as a signed Int32, so one above 0x7FFFFFFF is negative here. sudo
  # reads it unsigned, so it counts as 3.
  param([string]$Key)
  try {
    # Without -Name, so a missing value is no error: only a missing key is.
    $item = Get-ItemProperty -Path $Key -ErrorAction Stop
  } catch [System.Management.Automation.ItemNotFoundException] {
    return $null
  } catch {
    throw "deploy cannot read $Key ($($_.Exception.Message)), so it cannot tell whether sudo is on. $SudoReadme"
  }
  if ($null -eq $item -or $item.PSObject.Properties.Name -notcontains 'Enabled') { return $null }
  $value = $item.Enabled
  if ($value -isnot [int]) { return 'not a DWORD' }
  if ($value -lt 0 -or $value -gt 3) { return 3 }
  $value
}

function Get-SudoState {
  $exe = Join-Path $env:SystemRoot 'System32\sudo.exe'
  $setting = Read-SudoValue $SudoSettingKey
  $policy = Read-SudoValue $SudoPolicyKey
  $on = if ($setting -is [int]) { $setting } else { 0 }
  $cap = if ($null -eq $policy) { 3 } elseif ($policy -is [int]) { $policy } else { 0 }
  $mode = [Math]::Min($on, $cap)
  [pscustomobject]@{
    Exe = $exe
    Installed = Test-Path -LiteralPath $exe
    Setting = $on
    Policy = $policy
    Mode = $mode
    Name = $SudoModeNames[$mode]
  }
}

function Assert-SudoAvailable {
  # Throws when Windows itself keeps sudo from running, which deploy cannot change.
  param($State)
  if (-not $State.Installed) {
    throw "$($State.Exe) is missing: Windows $([Environment]::OSVersion.Version) on windows-dev has no sudo. Sudo for Windows comes with Windows 11 24H2 (build 26100) and later. $SudoReadme"
  }
  if ($State.Policy -eq 'not a DWORD') {
    throw "The sudo policy $SudoPolicyKey\Enabled is not a DWORD, so sudo refuses to run. deploy does not change a policy. $SudoReadme"
  }
  if ($State.Policy -eq 0) {
    throw "A policy turns sudo off on windows-dev ($SudoPolicyKey\Enabled is 0). deploy does not change a policy. $SudoReadme"
  }
}

function Confirm-Sudo {
  # The state, or a throw saying why sudo is not on.
  $state = Get-SudoState
  Assert-SudoAvailable $state
  if ($state.Mode -eq 0) {
    throw "sudo is off on windows-dev: Enable sudo in Settings, System, For developers is off ($SudoSettingKey\Enabled is missing, 0 or not a DWORD). deploy turns it on. $SudoReadme"
  }
  $state
}

function Enable-Sudo {
  # Turns sudo on in the mode Settings starts it in, In a new window, when it is off. A mode that is
  # already on stays as it is, so a mode picked in Settings survives every deploy.
  $state = Get-SudoState
  Assert-SudoAvailable $state
  if ($state.Mode -gt 0) {
    return [pscustomobject]@{ Changed = $false; Message = "sudo is on ($($state.Name)), left as it is." }
  }
  # Windows' documented command for the setting. It needs an administrator, which deploy connects as.
  # Windows PowerShell turns each line a program writes to stderr into an error, which 'Stop' throws.
  $ErrorActionPreference = 'Continue'
  $said = (& $state.Exe config --enable forceNewWindow 2>&1 | ForEach-Object { "$_" }) -join ' '
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    throw "sudo config --enable forceNewWindow failed (exit code $code): $said"
  }
  $ErrorActionPreference = 'Stop'
  $now = Confirm-Sudo
  [pscustomobject]@{ Changed = $true; Message = "Turned sudo on ($($now.Name)). sudo says: $said" }
}
