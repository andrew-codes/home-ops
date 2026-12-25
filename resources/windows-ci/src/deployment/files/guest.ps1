# What deploy.yml and verify.yml do inside the Windows CI VM. Both prepend this file, and
# windows-dev's files/winget.ps1, to each task's script; it only defines functions.
#
# The reset service (../../reset) sends this file into the VM too, to start each job's runner.
#
# Jobs run as a limited local user, in Users and no other group. The clean snapshot is
# taken before any job runs and the node rolls the VM back to it after each one, so a job
# may write its own runner folder, and nothing here has to repair a folder a job touched.

$UsersSid = 'S-1-5-32-545'
$AdministratorsSid = 'S-1-5-32-544'
# Windows itself among the licensed products, as opposed to Office and the like.
$WindowsApplicationId = '55c92734-d682-4d71-983e-d6ec3f16059f'
$AutoUpdateKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
$WinlogonKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
# winget: no newer version of an installed package.
$WingetNoUpgrade = -1978335189

function Get-GitBash { Join-Path $env:ProgramFiles 'Git\bin\bash.exe' }

function Get-GoVersion {
  $go = Join-Path $env:ProgramFiles 'Go\bin\go.exe'
  if (-not (Test-Path $go)) { return $null }
  $found = [regex]::Match((& $go version), 'go(\d+\.\d+)').Groups[1].Value
  if ($found) { [version]$found }
}

function Update-WingetPackage {
  # Upgrades through winget. Returns $false when winget is not there or cannot open its
  # sources, so the caller installs the newest release from the publisher instead.
  param([string]$Id)
  try { $winget = Find-Winget } catch {
    if ($_.Exception.Message -notlike 'winget.exe was not found*') { throw }
    Write-Host $_.Exception.Message
    return $false
  }
  if (-not (Initialize-WingetSources -Winget $winget)) { return $false }
  $r = Invoke-Winget $winget @('upgrade', '--id', $Id, '--exact', '--silent', '--source', 'winget',
    '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity')
  if ($r.ExitCode -eq $script:WingetSourcesFailed) { return $false }
  if ($r.ExitCode -notin 0, $WingetNoUpgrade) { throw "winget upgrade $Id failed (exit code $($r.ExitCode)): $($r.Output)" }
  $true
}

function Install-GoFromGoDev {
  # The official installer, for a guest where winget cannot open its sources, which
  # windows-dev's tasks/git.yml records as common on a fresh Windows.
  $releases = Invoke-RestMethod -Uri 'https://go.dev/dl/?mode=json' -UseBasicParsing
  $release = $releases | Where-Object { $_.stable } | Select-Object -First 1
  $file = $release.files | Where-Object { $_.os -eq 'windows' -and $_.arch -eq 'amd64' -and $_.kind -eq 'installer' } | Select-Object -First 1
  if ($file.filename -notmatch '^go[0-9.]+\.windows-amd64\.msi$') { throw "go.dev lists no Windows installer for $($release.version)." }
  $msi = Join-Path $env:TEMP $file.filename
  try {
    Invoke-WebRequest -Uri "https://go.dev/dl/$($file.filename)" -OutFile $msi -UseBasicParsing
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $msi).Hash -ne $file.sha256) { throw "$($file.filename) is not the published file." }
    $p = Start-Process -FilePath msiexec.exe -ArgumentList '/i', "`"$msi`"", '/qn', '/norestart' -Wait -PassThru
    # 3010: installed, and Windows wants a restart, which the shut down after deploy gives it.
    if ($p.ExitCode -notin 0, 3010) { throw "The Go installer failed (exit code $($p.ExitCode))." }
  } finally {
    Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue
  }
}

function Install-Go {
  # Go of at least $Minimum, which the job builds with. Returns whether it changed anything.
  param([string]$Minimum, [string]$WingetId, [switch]$Update)
  $have = Get-GoVersion
  if ($have -and $have -ge [version]$Minimum) {
    if (-not $Update) { return $false }
    if (-not (Update-WingetPackage -Id $WingetId)) { Install-GoFromGoDev }
    return (Get-GoVersion) -ne $have
  }
  $viaWinget = $false
  try {
    $viaWinget = Install-WingetPackage -Winget (Find-Winget) -Id $WingetId
  } catch {
    if ($_.Exception.Message -notlike 'winget.exe was not found*') { throw }
    Write-Host $_.Exception.Message
  }
  if (-not $viaWinget) {
    Write-Host 'winget cannot install Go here: using the installer from go.dev.'
    Install-GoFromGoDev
  }
  $have = Get-GoVersion
  if (-not $have -or $have -lt [version]$Minimum) {
    throw "Go was installed but Go $Minimum or newer is not there (found: $have)."
  }
  $true
}

function New-RunnerPassword {
  # Nobody signs in with it and nothing keeps it: whatever starts a job as this user sets
  # its own. 64 random characters with one of each class, to satisfy any password policy.
  $bytes = New-Object byte[] 48
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  [Convert]::ToBase64String($bytes) + 'aA1!'
}

function Get-RunnerUserSid {
  param([string]$User)
  $account = Get-LocalUser -Name $User -ErrorAction SilentlyContinue
  if (-not $account) { throw "The local user $User does not exist." }
  $account.SID.Value
}

function ConvertTo-SidValue {
  # Get-Acl hands back account names that have to be resolved; Translate gives a SID back as it is.
  param($Identity)
  $Identity.Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-RunnerGroups {
  # The local groups the user is in. A group whose members cannot be read stops the run: a
  # membership nobody can see is not a standard user.
  param([string]$User)
  $userSid = Get-RunnerUserSid $User
  foreach ($group in Get-LocalGroup) {
    try { $members = @(Get-LocalGroupMember -Group $group.Name -ErrorAction Stop | ForEach-Object { $_.SID.Value }) }
    catch { throw "The members of the group $($group.Name) cannot be read, so $User's groups cannot be checked: $($_.Exception.Message)" }
    if ($members -contains $userSid) { [pscustomobject]@{ Name = $group.Name; SID = $group.SID } }
  }
}

function Set-RunnerUser {
  # The standard user: in Users and in no other group. Returns what changed.
  param([string]$User)
  $changed = @()
  if (-not (Get-LocalUser -Name $User -ErrorAction SilentlyContinue)) {
    $secure = ConvertTo-SecureString (New-RunnerPassword) -AsPlainText -Force
    # Windows refuses a description over 48 characters.
    $null = New-LocalUser -Name $User -Password $secure -PasswordNeverExpires -UserMayNotChangePassword `
      -AccountNeverExpires -Description 'GitHub Actions runner for control4-drivers'
    $changed += 'user'
  }
  $groups = @(Get-RunnerGroups $User)
  foreach ($group in @($groups | Where-Object { $_.SID.Value -ne $UsersSid })) {
    Remove-LocalGroupMember -Group $group.Name -Member $User
    $changed += 'groups'
  }
  if (-not ($groups | Where-Object { $_.SID.Value -eq $UsersSid })) {
    Add-LocalGroupMember -Group (Get-LocalGroup -SID $UsersSid).Name -Member $User
    $changed += 'groups'
  }
  $changed
}

function Assert-TrustedFolder {
  # Throws unless the administrators own the path, it is no link, and nobody but SYSTEM,
  # the administrators and the runner user has any access. The user may read and run; with
  # -UserMayWrite it may also change what is inside, never its owner or permissions. With
  # -Parent its entry applies to that folder only.
  param([string]$Path, [string]$User, [switch]$UserMayWrite, [switch]$Parent)
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$Path is a link, not a folder or file of its own." }
  $acl = Get-Acl -Path $Path
  $trusted = @('S-1-5-18', $AdministratorsSid)
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -notin $trusted) { throw "$Path is owned by $owner, not the administrators." }
  if ($item.PSIsContainer -and -not $acl.AreAccessRulesProtected) { throw "$Path inherits permissions from its parent folder." }
  $userSid = if ($User) { Get-RunnerUserSid $User }
  $rights = [Security.AccessControl.FileSystemRights]
  $allowed = if ($UserMayWrite) { $rights::Modify } else { $rights::ReadAndExecute }
  $allowed = [int]($allowed -bor $rights::Synchronize)
  foreach ($rule in $acl.Access) {
    $sid = ConvertTo-SidValue $rule.IdentityReference
    if ($sid -in $trusted) { continue }
    if ($User -and $rule.AccessControlType -eq 'Allow' -and $sid -eq $userSid -and
      -not ([int]$rule.FileSystemRights -band (-bnot $allowed)) -and (-not $Parent -or [int]$rule.InheritanceFlags -eq 0)) { continue }
    throw "$Path grants $($rule.IdentityReference) $($rule.FileSystemRights)."
  }
}

function New-ProtectedFolder {
  # Creates the folder with its owner and permissions already set, in the one call that
  # makes it. A folder that already exists is returned unchanged, so the caller checks it.
  param([string]$Path)
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $security.SetOwner([Security.Principal.SecurityIdentifier]'S-1-5-32-544')
  $security.SetAccessRuleProtection($true, $false)
  foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {
    $security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
      ([Security.Principal.SecurityIdentifier]$sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  $null = [System.IO.Directory]::CreateDirectory($Path, $security)
}

function Initialize-RunnerParent {
  # The folder above the runner's. Any user can create a folder under C:\, so it is made
  # with its permissions in place, and whatever is there must pass the same check.
  param([string]$Parent, [string]$User)
  if (-not (Test-Path $Parent)) { New-ProtectedFolder $Parent }
  Assert-TrustedFolder $Parent $User -Parent
}

function Grant-RunnerParentAccess {
  # The runner refuses to start unless its account can list its folder and every folder
  # above it. Read and list on the parent itself, with no inheritance. Returns whether it changed.
  param([string]$Parent, [string]$User)
  Initialize-RunnerParent $Parent $User
  $sid = Get-RunnerUserSid $User
  $rights = [Security.AccessControl.FileSystemRights]
  $has = @((Get-Acl -Path $Parent).Access | Where-Object {
    $_.AccessControlType -eq 'Allow' -and (ConvertTo-SidValue $_.IdentityReference) -eq $sid -and
    [int]$_.InheritanceFlags -eq 0 -and ([int]$_.FileSystemRights -band [int]$rights::ReadAndExecute) -eq [int]$rights::ReadAndExecute })
  if ($has) { return $false }
  $null = & icacls.exe $Parent /grant:r "*${sid}:(RX)" /C /Q
  if ($LASTEXITCODE -ne 0) { throw "icacls could not give $User read access to $Parent (exit code $LASTEXITCODE)." }
  Assert-TrustedFolder $Parent $User -Parent
  $true
}

function Get-RunnerZip {
  # The newest runner release for Windows x64 and the SHA-256 its release notes publish for it.
  $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/actions/runner/releases/latest' -UseBasicParsing `
    -Headers @{ 'User-Agent' = 'windows-ci-deploy' }
  $asset = $release.assets | Where-Object { $_.name -match '^actions-runner-win-x64-[0-9.]+\.zip$' } | Select-Object -First 1
  if (-not $asset) { throw "No Windows x64 runner in release $($release.tag_name)." }
  if ($asset.browser_download_url -notmatch '^https://github\.com/actions/runner/releases/download/') {
    throw "Unexpected runner download URL: $($asset.browser_download_url)"
  }
  $hash = [regex]::Match($release.body, '<!-- BEGIN SHA win-x64 -->([0-9a-fA-F]{64})<!-- END SHA win-x64 -->').Groups[1].Value
  if (-not $hash) { throw "Release $($release.tag_name) publishes no SHA-256 for the Windows x64 runner." }
  [pscustomobject]@{ Name = $asset.name; Url = $asset.browser_download_url; Sha256 = $hash.ToLowerInvariant() }
}

function Set-RunnerFolderAccess {
  # The administrators own it; SYSTEM and they have full control, the runner user may change
  # what is inside (a runner started with a one-job configuration writes beside itself). No
  # /T: inheritance flows to the children by itself, and /T would cut it.
  param([string]$Root, [string]$User)
  $null = & icacls.exe $Root /setowner '*S-1-5-32-544' /C /Q
  if ($LASTEXITCODE -ne 0) { throw "icacls could not take ownership of $Root (exit code $LASTEXITCODE)." }
  $null = & icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "${User}:(OI)(CI)M" /C /Q
  if ($LASTEXITCODE -ne 0) { throw "icacls could not restrict $Root to $User (exit code $LASTEXITCODE)." }
}

function Install-RunnerFiles {
  # Replaces the runner folder with a fresh copy of the newest runner, its hash checked
  # first. It is replaced every time because GitHub stops giving jobs to an old runner; the
  # folder on the VM has run no job, since every run starts from a new or clean disk.
  param([string]$Root, [string]$User)
  Initialize-RunnerParent (Split-Path $Root -Parent) $User
  $zip = Get-RunnerZip
  $file = Join-Path $env:TEMP $zip.Name
  Invoke-WebRequest -Uri $zip.Url -OutFile $file -UseBasicParsing
  try {
    $actual = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLowerInvariant()
    if ($actual -ne $zip.Sha256) { throw "The downloaded runner $($zip.Name) has SHA-256 $actual, not the published $($zip.Sha256)." }
    if (Test-Path $Root) {
      Assert-TrustedFolder $Root $User -UserMayWrite
      Remove-Item -LiteralPath $Root -Recurse -Force
    }
    $null = New-Item -ItemType Directory -Path $Root
    Set-RunnerFolderAccess $Root $User
    Assert-TrustedFolder $Root $User -UserMayWrite
    Expand-Archive -Path $file -DestinationPath $Root -Force
    # The archive's files belong to whoever extracted them.
    $null = & icacls.exe $Root /setowner '*S-1-5-32-544' /T /C /Q
    if ($LASTEXITCODE -ne 0) { throw "icacls could not take ownership of the files in $Root (exit code $LASTEXITCODE)." }
    Assert-TrustedFolder (Join-Path $Root 'run.cmd') $User -UserMayWrite
  } finally {
    Remove-Item -Force $file -ErrorAction SilentlyContinue
  }
}

function Disable-AutomaticUpdates {
  # An update that installs or restarts during a job fails it. refresh updates instead.
  if ((Get-ItemProperty -Path $AutoUpdateKey -Name NoAutoUpdate -ErrorAction SilentlyContinue).NoAutoUpdate -eq 1) { return $false }
  if (-not (Test-Path $AutoUpdateKey)) { $null = New-Item -Path $AutoUpdateKey -Force }
  $null = New-ItemProperty -Path $AutoUpdateKey -Name NoAutoUpdate -Value 1 -PropertyType DWord -Force
  $true
}

function Clear-InstallLeftovers {
  # The unattended install leaves the administrator's password in its answer copies and in
  # the automatic logon it used once. A job's user can read some of these.
  foreach ($path in "$env:SystemRoot\Panther\unattend.xml", "$env:SystemRoot\Panther\Unattend\unattend.xml",
    "$env:SystemRoot\Panther\Unattend\autounattend.xml", "$env:SystemRoot\System32\Sysprep\unattend.xml") {
    if (Test-Path $path) { Remove-Item -LiteralPath $path -Force }
  }
  $null = New-ItemProperty -Path $WinlogonKey -Name AutoAdminLogon -Value '0' -PropertyType String -Force
  Remove-ItemProperty -Path $WinlogonKey -Name DefaultPassword -ErrorAction SilentlyContinue
}

function Test-Activated {
  $product = Get-CimInstance -ClassName SoftwareLicensingProduct `
    -Filter "ApplicationID='$WindowsApplicationId' AND PartialProductKey IS NOT NULL" -ErrorAction Stop
  [bool](@($product) | Where-Object { $_.LicenseStatus -eq 1 })
}

function Assert-Activated {
  # Throws unless Windows is activated, after asking it once to activate.
  if (Test-Activated) { return }
  $null = & cscript.exe //nologo "$env:SystemRoot\System32\slmgr.vbs" /ato
  if (Test-Activated) { return }
  throw 'Windows is not activated, so no clean snapshot is saved. Check the product key in 1Password (item windows-ci) and activation in Settings, then run it again.'
}

function Get-MachineProblems {
  # What is wrong with the machine as a place to run jobs, in words, or an empty list. Reads only.
  param([string]$Root, [string]$User, [string]$GoMinimum)
  $problems = @()
  if (-not (Test-Activated)) { $problems += 'Windows is not activated' }
  if (Get-Service -Name Tailscale -ErrorAction SilentlyContinue) { $problems += 'Tailscale is installed' }
  $rdp = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name fDenyTSConnections -ErrorAction SilentlyContinue
  if ($rdp.fDenyTSConnections -ne 1) { $problems += 'remote desktop is on' }
  if ((Get-ItemProperty -Path $AutoUpdateKey -Name NoAutoUpdate -ErrorAction SilentlyContinue).NoAutoUpdate -ne 1) { $problems += 'automatic updates are on' }
  if (-not (Test-Path (Get-GitBash))) { $problems += 'Git for Windows is not installed' }
  $go = Get-GoVersion
  if (-not $go -or $go -lt [version]$GoMinimum) { $problems += "Go $GoMinimum or newer is not installed (found: $go)" }
  try {
    $other = @(Get-RunnerGroups $User | Where-Object { $_.SID.Value -ne $UsersSid } | ForEach-Object Name)
    if ($other) { $problems += "$User is in groups it must not be in: $($other -join ', ')" }
    Assert-TrustedFolder (Split-Path $Root -Parent) $User -Parent
    Assert-TrustedFolder $Root $User -UserMayWrite
    if (-not (Test-Path (Join-Path $Root 'run.cmd'))) { $problems += "the runner is not in $Root" }
  } catch { $problems += $_.Exception.Message }
  $problems
}

function Start-AsRunnerUser {
  # Runs PowerShell text as the runner user through a scheduled task, which is how SYSTEM,
  # the guest agent's account, can start a process as another local user. It sets a new
  # password first: nobody else knows the old one, and nobody keeps this one.
  param([string]$TaskName, [string]$Script, [string]$Root, [string]$User)
  $password = New-RunnerPassword
  Set-LocalUser -Name $User -Password (ConvertTo-SecureString $password -AsPlainText -Force)
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Script))
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $Root `
    -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
  # Priority 4 is a normal process; a task's default of 7 is below normal. No time limit:
  # the node ends a job that runs too long by rolling the VM back.
  $settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero)
  $null = Register-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings `
    -User "$env:COMPUTERNAME\$User" -Password $password -RunLevel Limited -Force
  Start-ScheduledTask -TaskName $TaskName
}

function Start-Runner {
  # Starts the runner for one job. The configuration goes to it in a file in its own folder,
  # which the task reads into the environment and deletes, never on a command line.
  param([string]$JitConfig, [string]$Root, [string]$User)
  if (-not $JitConfig) { throw 'No runner configuration was given.' }
  # A runner writes .runner when it takes a configuration, so this disk has run one already
  # and is not the clean snapshot.
  if (Test-Path (Join-Path $Root '.runner')) { throw 'This disk has run a runner already.' }
  $file = Join-Path $Root '.jitconfig'
  Set-Content -LiteralPath $file -Value $JitConfig -NoNewline
  $quoted = $file -replace "'", "''"
  $run = (Join-Path $Root 'run.cmd') -replace "'", "''"
  Start-AsRunnerUser -TaskName 'windows-ci-job' -Root $Root -User $User -Script (
    "`$env:ACTIONS_RUNNER_INPUT_JITCONFIG = Get-Content -Raw -LiteralPath '$quoted'; " +
    "Remove-Item -Force -LiteralPath '$quoted'; & '$run'")
}

function Invoke-Handover {
  # What the node runs in the VM. Its one line of output is all the node's log gets, so it
  # names the stage and the kind of failure and never an exception's message.
  param([string]$JitConfig, [string]$Root, [string]$User)
  $ErrorActionPreference = 'Stop'
  try {
    Start-Runner -JitConfig $JitConfig -Root $Root -User $User
    'started'
  } catch {
    "stage=start-runner; error=$($_.Exception.GetType().FullName); line=$($_.InvocationInfo.ScriptLineNumber)"
    exit 1
  }
}
