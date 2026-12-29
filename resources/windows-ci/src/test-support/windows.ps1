# Stand-ins for the Windows commands files/guest.ps1 calls, on top of real PowerShell and
# real files. What Windows keeps (users, groups, permissions, registry, activation) is in
# a JSON file; every change is logged to `calls`.
$Stub = $env:STUB_ROOT
$StateFile = Join-Path $Stub 'state.json'
$env:ProgramFiles = Join-Path $Stub 'Program Files'
$env:SystemRoot = Join-Path $Stub 'Windows'
$env:TEMP = Join-Path $Stub 'temp'
$Sids = @{ Users = 'S-1-5-32-545'; Administrators = 'S-1-5-32-544' }
$UserSids = @{ 'c4-runner' = 'S-1-5-21-1-2-3-1001'; ciadmin = 'S-1-5-21-1-2-3-1000' }
$Rights = @{ F = 'FullControl'; M = 'Modify'; RX = 'ReadAndExecute' }

function Read-State { Get-Content -Raw $StateFile | ConvertFrom-Json -AsHashtable }
function Write-State($s) { ConvertTo-Json -Depth 8 $s | Set-Content $StateFile }
function Log($line) { Add-Content (Join-Path $Stub 'calls') $line }

function Get-LocalUser { [CmdletBinding()] param($Name) if ((Read-State).users -contains $Name) { [pscustomobject]@{ Name = $Name; SID = [pscustomobject]@{ Value = $UserSids[$Name] } } } }
function New-LocalUser { param($Name, $Password, [switch]$PasswordNeverExpires, [switch]$UserMayNotChangePassword, [switch]$AccountNeverExpires, $Description)
  if ($Description.Length -gt 48) { throw 'The description is too long.' }
  $s = Read-State; $s.users += $Name; Write-State $s; Log "New-LocalUser $Name" }
function Get-LocalGroup { [CmdletBinding()] param($SID)
  foreach ($name in (Read-State).groups.Keys) {
    if ($SID -and $Sids[$name] -ne $SID) { continue }
    [pscustomobject]@{ Name = $name; SID = [pscustomobject]@{ Value = $Sids[$name] } } } }
function Get-LocalGroupMember { [CmdletBinding()] param($Group)
  (Read-State).groups[$Group] | ForEach-Object { [pscustomobject]@{ SID = [pscustomobject]@{ Value = $UserSids[$_] } } } }
function Add-LocalGroupMember { param($Group, $Member) $s = Read-State; $s.groups[$Group] += $Member; Write-State $s; Log "Add-LocalGroupMember $Group $Member" }
function Remove-LocalGroupMember { param($Group, $Member)
  $s = Read-State; $s.groups[$Group] = @($s.groups[$Group] | Where-Object { $_ -ne $Member }); Write-State $s; Log "Remove-LocalGroupMember $Group $Member" }

# NTFS: a path with no entry of its own has its nearest parent's rules.
function Find-Entry($s, $Path) {
  while ($Path) { if ($s.acl.ContainsKey($Path)) { return $Path }; $Path = Split-Path $Path -Parent }
}
function icacls.exe {
  $s = Read-State; $path = $args[0]
  if (-not $s.acl.ContainsKey($path)) { $s.acl[$path] = @{ protected = $false; owner = 'S-1-5-32-544'; rules = @() } }
  $entry = $s.acl[$path]
  if ($args -contains '/setowner') {
    $entry.owner = 'S-1-5-32-544'
    if ($args -contains '/T') { foreach ($k in @($s.acl.Keys)) { if ($k.StartsWith($path + '/')) { $s.acl[$k].owner = 'S-1-5-32-544' } } }
  }
  if ($args -contains '/inheritance:r') { $entry.protected = $true }
  $i = $args.IndexOf('/grant:r') + 1
  while ($i -gt 0 -and $args[$i] -and $args[$i] -notlike '/*') {
    $id, $perm = $args[$i] -split ':', 2
    $id = $id -replace '^\*', ''
    if ($UserSids[$id]) { $id = $UserSids[$id] }
    $inherit = $perm -match '\(OI\)'
    $entry.rules = @($entry.rules | Where-Object { $_.sid -ne $id }) + @(@{ sid = $id; rights = ($perm -replace '\((OI|CI)\)|[()]', ''); inherit = $inherit })
    $i++
  }
  Write-State $s; Log "icacls $($args -join ' ')"; $global:LASTEXITCODE = 0
}
function Get-Acl { param($Path)
  $s = Read-State; $key = Find-Entry $s $Path
  $entry = if ($key) { $s.acl[$key] } else { @{ protected = $false; owner = 'S-1-5-21-1-2-3-1000'; rules = @() } }
  $acl = [pscustomobject]@{ AreAccessRulesProtected = [bool]($entry.protected -and $key -eq $Path)
    Access = @($entry.rules | ForEach-Object {
      $identity = [pscustomobject]@{ Sid = $_.sid }
      $identity | Add-Member ScriptMethod Translate { param($Type) [pscustomobject]@{ Value = $this.Sid } }
      [pscustomobject]@{ AccessControlType = 'Allow'; IdentityReference = $identity
        InheritanceFlags = [Security.AccessControl.InheritanceFlags]$(if ($_.inherit) { 'ContainerInherit, ObjectInherit' } else { 'None' })
        FileSystemRights = [Security.AccessControl.FileSystemRights]$Rights[$_.rights] } }) }
  $owner = $entry.owner
  $acl | Add-Member ScriptMethod GetOwner { param($Type) [pscustomobject]@{ Value = $owner } }.GetNewClosure()
  $acl
}
# The one call deploy makes to create a folder with its permissions in place; the harness
# cuts the real definition, which needs Windows, out of the script it runs.
function New-ProtectedFolder { param($Path)
  $null = [IO.Directory]::CreateDirectory($Path)
  $s = Read-State
  $s.acl[$Path] = @{ protected = $true; owner = 'S-1-5-32-544'; rules = @(@{ sid = 'S-1-5-18'; rights = 'F'; inherit = $true }, @{ sid = 'S-1-5-32-544'; rights = 'F'; inherit = $true }) }
  Write-State $s; Log "New-ProtectedFolder $Path"
}
function New-Item { [CmdletBinding()] param($Path, [switch]$Force, $ItemType)
  if ($Path -like 'HKLM:*') { $s = Read-State; if (-not $s.registry[$Path]) { $s.registry[$Path] = @{} }; Write-State $s; return }
  Microsoft.PowerShell.Management\New-Item @PSBoundParameters }
function Test-Path { [CmdletBinding()] param([Alias('LiteralPath')]$Path)
  if ($Path -like 'HKLM:*') { return (Read-State).registry.ContainsKey($Path) }
  Microsoft.PowerShell.Management\Test-Path -Path $Path }
function Get-ItemProperty { [CmdletBinding()] param($Path, $Name) $v = (Read-State).registry[$Path].$Name
  if ($null -ne $v) { [pscustomobject]@{ $Name = $v } } }
function New-ItemProperty { [CmdletBinding()] param($Path, $Name, $Value, $PropertyType, [switch]$Force)
  $s = Read-State; if (-not $s.registry[$Path]) { $s.registry[$Path] = @{} }; $s.registry[$Path][$Name] = $Value; Write-State $s; Log "registry $Name=$Value" }
function Remove-ItemProperty { [CmdletBinding()] param($Path, $Name)
  $s = Read-State; if ($s.registry[$Path]) { $s.registry[$Path].Remove($Name) }; Write-State $s }

function Start-Sleep { param($Seconds) }
# The installers. msiexec puts the Go release go.dev listed in Program Files.
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  Log "$FilePath $($ArgumentList -join ' ')"
  if ($FilePath -ne 'msiexec.exe') { return [pscustomobject]@{ ExitCode = 0 } }
  $bin = Join-Path $env:ProgramFiles 'Go/bin'
  $null = [IO.Directory]::CreateDirectory($bin)
  Set-Content (Join-Path $bin 'go.exe') "#!/bin/sh`necho go version go1.26.1 windows/amd64"
  chmod +x (Join-Path $bin 'go.exe')
  [pscustomobject]@{ ExitCode = 0 } }

function Get-AuthenticodeSignature { param($FilePath)
  [pscustomobject]@{ Status = 'Valid'; SignerCertificate = [pscustomobject]@{ Subject = 'CN=Johannes Schindelin, O=Johannes Schindelin, C=DE' } } }

# The download lists of Go, Git for Windows and GitHub's runner, and their downloads.
function Invoke-RestMethod { param($Uri, [switch]$UseBasicParsing, $Headers)
  if ($Uri -like 'https://go.dev/*') {
    return [pscustomobject]@{ version = 'go1.26.1'; stable = $true; files = @(
        [pscustomobject]@{ filename = 'go1.26.1.windows-amd64.msi'; os = 'windows'; arch = 'amd64'; kind = 'installer'; sha256 = $env:STUB_GO_SHA }) } }
  if ($Uri -like '*git-for-windows*') {
    return [pscustomobject]@{ tag_name = 'v2.52.0.windows.1'; assets = @([pscustomobject]@{ name = 'Git-2.52.0-64-bit.exe'
          browser_download_url = 'https://github.com/git-for-windows/git/releases/download/v2.52.0.windows.1/Git-2.52.0-64-bit.exe' }) } }
  [pscustomobject]@{ tag_name = 'v2.330.0'
    body = "<!-- BEGIN SHA win-x64 -->$($env:STUB_SHA)<!-- END SHA win-x64 -->"
    assets = @([pscustomobject]@{ name = 'actions-runner-win-x64-2.330.0.zip'
      browser_download_url = 'https://github.com/actions/runner/releases/download/v2.330.0/actions-runner-win-x64-2.330.0.zip' }) } }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) Set-Content -Path $OutFile -Value 'zip' -NoNewline }
function Expand-Archive { param($Path, $DestinationPath, [switch]$Force)
  Set-Content (Join-Path $DestinationPath 'run.cmd') 'fresh'
  # A file belongs to the account that extracted it, not to the folder's owner.
  $s = Read-State
  $folder = $s.acl[(Find-Entry $s $DestinationPath)]
  $s.acl[(Join-Path $DestinationPath 'run.cmd')] = @{ protected = $false; owner = 'S-1-5-21-1-2-3-1000'; rules = $folder.rules }
  Write-State $s; Log 'Expand-Archive' }

# Find-Winget resolves winget to the stand-in program, which installs nothing.
function Get-Command { [CmdletBinding()] param($Name) [pscustomobject]@{ Source = (Join-Path $Stub 'winget') } }

function Get-Service { [CmdletBinding()] param($Name) if ((Read-State).services -contains $Name) { [pscustomobject]@{ Name = $Name } } }
function Get-CimInstance { [CmdletBinding()] param($ClassName, $Filter)
  $status = (Read-State).license
  if ($null -ne $status) { [pscustomobject]@{ LicenseStatus = $status } } }
# Asking Windows to activate moves it to the status the test gives, if any.
function cscript.exe { $s = Read-State; if ($null -ne $s.licenseAfterActivation) { $s.license = $s.licenseAfterActivation; Write-State $s }; Log 'slmgr /ato' }
# Keeps administrators' keys as they are when Windows shuts down: that disk is what the snapshot holds.
function shutdown.exe {
  $keys = Join-Path $env:ProgramData 'ssh/administrators_authorized_keys'
  if (Test-Path -LiteralPath $keys) { [IO.File]::Copy($keys, (Join-Path $Stub 'keys-at-shutdown'), $true) }
  Log "shutdown $($args -join ' ')"; $global:LASTEXITCODE = 0 }

# A scheduled task, which runs at once on this computer. The password is only asked for.
$env:COMPUTERNAME = 'WINDOWS-CI'
function Set-LocalUser { param($Name, $Password) Log "Set-LocalUser $Name" }
function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory) [pscustomobject]@{ Execute = $Execute; Argument = $Argument; WorkingDirectory = $WorkingDirectory } }
function New-ScheduledTaskSettingsSet { param($Priority, $ExecutionTimeLimit) [pscustomobject]@{ Priority = $Priority } }
function Register-ScheduledTask { param($TaskName, $Action, $Settings, $User, $Password, $RunLevel, [switch]$Force)
  if (-not $Password) { throw 'A task for another user needs its password.' }
  $Action | ConvertTo-Json | Set-Content (Join-Path $Stub "task-$TaskName.json")
  Log "Register-ScheduledTask $TaskName $User $RunLevel" }
function Start-ScheduledTask { param($TaskName)
  $action = Get-Content -Raw (Join-Path $Stub "task-$TaskName.json") | ConvertFrom-Json
  $encoded = ($action.Argument -split ' ')[-1]
  Push-Location $action.WorkingDirectory
  try { $null = & pwsh -NoProfile -NonInteractive -EncodedCommand $encoded } finally { Pop-Location }
  Log "Start-ScheduledTask $TaskName" }
