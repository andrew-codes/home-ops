# Declarative software state for the gaming PC (HO-239).
#
# Everything the captain's machine must have installed - and the things it
# must not - live in the manifests below. Entries test for presence first;
# Tailscale also receives upgrades when a newer version is available.
#
# Run in two phases because elevation is a property of the process, not of a
# command:
#
#   -Phase Machine  elevated. Machine-scope winget installs and removals.
#   -Phase User     unelevated, in the gaming user's own session. Microsoft
#                   Store (MSIX) packages and per-user installers, which either
#                   refuse to run elevated or would land in the wrong hive.
#
# Both phases are driven from scripts/deploy.yml. See apps/gaming-pc/README.md
# for the full list and for what is deliberately not installed by winget.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Machine', 'User')]
    [string]$Phase
)

$ErrorActionPreference = 'Stop'

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
. (Join-Path $ScriptDir 'logging.ps1')
. (Join-Path $ScriptDir 'winget.ps1')

$script:Changed = 0
$script:Failures = New-Object System.Collections.Generic.List[string]
$script:Warnings = New-Object System.Collections.Generic.List[string]

# ---------------------------------------------------------------------------
# Manifests
# ---------------------------------------------------------------------------

# Machine-wide, installed from the community winget source. Ids verified
# against microsoft/winget-pkgs. Logi Options+ is not here - see
# Install-LogiOptionsPlus below for why - but its VCRedist dependency is,
# since that installs fine through winget in this same session.
$MachinePackages = @(
    @{ Name = 'Steam'; Id = 'Valve.Steam' }
    @{ Name = 'Microsoft Visual C++ Redistributable'; Id = 'Microsoft.VCRedist.2015+.x64' }
    @{ Name = 'Tailscale'; Id = 'Tailscale.Tailscale' }
    @{ Name = 'Zed'; Id = 'ZedIndustries.Zed' }
    # smartctl, which drive-health.ps1 (installed by monitoring.ps1) reads the
    # NVMe drives' SMART health with.
    @{ Name = 'smartmontools'; Id = 'smartmontools.smartmontools' }
    # Fan control. Its manifest publishes an Inno installer (elevated, per
    # machine) and a portable zip, so the Inno one is asked for by type: the
    # zip would land in a per-user folder. Unlike Tailscale, it is installed
    # once and not upgraded by the deploy. fancontrol.ps1 configures it and the
    # PawnIO driver it ships is what monitoring.ps1's OhmGraphite reads CPU
    # temperature through.
    @{ Name = 'FanControl'; Id = 'Rem0o.FanControl'; InstallerType = 'inno' }
)

# Must not be present. Discord additionally needs the leftover-hunting below:
# its Squirrel installer is per-user and leaves a working copy behind that
# winget cannot see. VS Code is kept absent in favor of Zed, above, and has the
# same Chocolatey, uninstall-entry and directory backstops (Remove-VSCodeLeftovers).
$UnwantedPackages = @(
    @{ Name = 'Playnite'; Id = 'Playnite.Playnite' }
    @{ Name = 'Discord'; Id = 'Discord.Discord' }
    @{ Name = 'Visual Studio Code'; Id = 'Microsoft.VisualStudioCode' }
    @{ Name = 'Visual Studio Code Insiders'; Id = 'Microsoft.VisualStudioCode.Insiders' }
)

# Microsoft Store apps. An MSIX install can require an interactive, signed-in
# Microsoft Store session that a remote deploy does not have (the original
# three were made optional for exactly this reason, per the ticket's "if
# possible" wording). A failure here is reported loudly and listed in the
# summary rather than failing the deploy.
$StorePackages = @(
    @{ Name = 'Raycast'; Id = '9PFXXSHC64H3' }
    @{ Name = 'Windows HDR Calibration'; Id = '9N7F2SM5D1LR' }
    @{ Name = 'Dolby Access'; Id = '9N0866FS04W8' }
    @{ Name = 'Xbox Accessories'; Id = '9NBLGGH30XJ3' }
)

# Community winget source, but installed at user scope rather than with
# $MachinePackages. WinNUT-Client publishes only per-user installers (a
# portable zip and a Scope: user MSI, no machine-scope build); see
# README.md#nut-ups-monitoring for what configures and starts it. 1Password's winget manifest fails a
# machine-scope install with "The current system configuration does not
# support the installation of this package" - a documented winget limitation
# provisioning certain packages machine-wide - so it installs per-user here
# instead.
$UserWingetPackages = @(
    @{ Name = 'WinNUT-Client'; Id = 'nutdotnet.WinNUT' }
    @{ Name = '1Password'; Id = 'AgileBits.1Password' }
)

# ---------------------------------------------------------------------------
# Step harness
# ---------------------------------------------------------------------------

function Invoke-Step {
    <#
    .SYNOPSIS
        Runs one unit of work, recording whether it changed anything or failed.
    .DESCRIPTION
        The action returns 'Installed'/'Removed' when it changed the machine and
        'Present'/'Absent' when it did not, which is what keeps a second deploy
        honest about being a no-op.

        A required step's failure is collected rather than thrown so the rest of
        the manifest still runs; the script exits non-zero at the end. An
        optional step's failure becomes a warning.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [string]$Name,

        [Parameter(Mandatory = $true)]
        [scriptblock]$Action,

        [switch]$Optional
    )

    try {
        $outcome = & $Action
        if ($outcome -in @('Installed', 'Removed')) {
            $script:Changed++
        }
    }
    catch {
        $message = "$Name : $($_.Exception.Message)"
        if ($Optional) {
            Write-Log "  WARNING $message"
            $script:Warnings.Add($message)
        }
        else {
            Write-Log "  FAILED $message"
            $script:Failures.Add($message)
        }
    }
}

# ---------------------------------------------------------------------------
# Discord leftovers
# ---------------------------------------------------------------------------

function Remove-DiscordLeftovers {
    <#
    .SYNOPSIS
        Removes a per-user Discord that winget does not track.
    .DESCRIPTION
        Discord ships a Squirrel installer into %LOCALAPPDATA%, so an install
        done by the user rather than by a package manager is invisible to both
        winget and Chocolatey while still being a fully working Discord. The
        ticket asks for Discord to be absent, not merely unmanaged.
    .OUTPUTS
        'Removed' if anything was actually deleted, otherwise 'Absent'.
    #>
    $removedSomething = $false

    # A running Discord keeps its own files locked, which is the one failure
    # mode that would otherwise make this step fail on a machine where the
    # captain simply had it open - including the uninstaller below, which
    # cannot replace its own locked files.
    Get-Process -Name 'Discord*' -ErrorAction SilentlyContinue | Stop-Process -Force

    $updateExe = Join-Path $env:LOCALAPPDATA 'Discord\Update.exe'
    if (Test-Path $updateExe) {
        Write-Log '  Discord: running the Squirrel uninstaller...'
        $process = Start-Process -FilePath $updateExe -ArgumentList '--uninstall' `
            -Wait -PassThru
        if ($process.ExitCode -ne 0) {
            throw "the Squirrel uninstaller exited with code $($process.ExitCode)"
        }
        $removedSomething = $true
    }

    foreach ($directory in @(
            (Join-Path $env:LOCALAPPDATA 'Discord'),
            (Join-Path $env:APPDATA 'discord')
        )) {
        if (Test-Path $directory) {
            Write-Log "  Discord: removing $directory"
            Remove-Item $directory -Recurse -Force
            $removedSomething = $true
        }
    }

    if ($removedSomething) {
        Write-Log '  Discord: leftovers removed'
        return 'Removed'
    }

    Write-Log '  Discord: no per-user leftovers'
    return 'Absent'
}

# ---------------------------------------------------------------------------
# Visual Studio Code, however it was installed
# ---------------------------------------------------------------------------

# VS Code (and its Insiders edition) can be on the machine through winget, a
# per-user or system Inno Setup installer, Chocolatey, or by hand. Absence is
# enforced in that order, each method only acting if the one before left
# something behind: winget (the $UnwantedPackages entries above), Chocolatey,
# the uninstall entries in the Windows registry (which covers any install
# method by running its own uninstaller), and last the application
# directories. The owner's settings and extensions (%APPDATA%\Code, ~\.vscode,
# and the Insiders equivalents) are never touched.

$VSCodeChocolateyPackages = @('vscode', 'vscode-insiders')

function Get-VSCodeUninstallEntry {
    <#
    .SYNOPSIS
        Finds the Windows uninstall entries of VS Code and VS Code Insiders.
    .DESCRIPTION
        -Scope Machine reads HKLM (64 and 32 bit views) and every user hive
        that is loaded under HKEY_USERS; -Scope User reads the current user's
        HKCU. A DisplayName of "Microsoft Visual Studio Code" or
        "Microsoft Visual Studio Code (User)" or "... Insiders" matches.
    .OUTPUTS
        Objects with Name and Command (QuietUninstallString, else
        UninstallString).
    #>
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet('Machine', 'User')]
        [string]$Scope
    )

    $uninstall = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    $paths = if ($Scope -eq 'Machine') {
        $loadedHives = Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue |
            Where-Object { $_.PSChildName -notlike '*_Classes' } |
            ForEach-Object { "Registry::HKEY_USERS\$($_.PSChildName)\$uninstall" }
        @("HKLM:\$uninstall", "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*") + $loadedHives
    }
    else {
        @("HKCU:\$uninstall")
    }

    foreach ($path in $paths) {
        Get-ItemProperty -Path $path -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like 'Microsoft Visual Studio Code*' } |
            ForEach-Object {
                $command = if ($_.QuietUninstallString) { $_.QuietUninstallString } else { $_.UninstallString }
                if ($command) { [pscustomobject]@{ Name = $_.DisplayName; Command = $command } }
            }
    }
}

function ConvertTo-SilentUninstallCommand {
    <#
    .SYNOPSIS
        Splits an uninstall string into the executable and silent arguments.
    .DESCRIPTION
        Inno Setup uninstallers (unins000.exe, what both VS Code installers
        use) get /VERYSILENT; Windows Installer commands (msiexec) get /qn.
        Arguments the string already carries are kept.
    #>
    param([Parameter(Mandatory = $true)][string]$Command)

    if ($Command -match '^\s*"([^"]+)"\s*(.*)$' -or $Command -match '^\s*(\S+?\.exe)\s*(.*)$') {
        $file = $Matches[1]
        $arguments = $Matches[2]
    }
    else {
        throw "cannot parse the uninstall command: $Command"
    }

    $silent = if ($file -like '*msiexec*') {
        if ($arguments -match '/q') { @() } else { @('/qn', '/norestart') }
    }
    else {
        if ($arguments -match '/(VERY)?SILENT') { @('/NORESTART', '/SUPPRESSMSGBOXES') } else { @('/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES') }
    }

    $argumentList = @($arguments, $silent) | ForEach-Object { $_ } | Where-Object { $_ }
    return [pscustomobject]@{ File = $file; Arguments = ($argumentList -join ' ') }
}

function Remove-VSCodeChocolatey {
    <#
    .SYNOPSIS
        Uninstalls the Chocolatey packages for VS Code, if choco has any.
    .OUTPUTS
        The names of the packages that were uninstalled.
    #>
    if (-not (Get-Command choco -ErrorAction SilentlyContinue)) { return }

    foreach ($package in $VSCodeChocolateyPackages) {
        $listed = & choco list --local-only --exact --limit-output $package
        if (-not ($listed | Where-Object { $_ -like "$package|*" })) { continue }

        Write-Log "  Visual Studio Code: choco uninstall $package"
        & choco uninstall $package --yes --no-progress | Out-Null
        if ($LASTEXITCODE -notin 0, 1605, 1614, 1641, 3010) {
            throw "choco uninstall $package exited with code $LASTEXITCODE"
        }
        $package
    }
}

function Remove-VSCodeLeftovers {
    <#
    .SYNOPSIS
        Removes any VS Code that winget (the step before this) did not.
    .DESCRIPTION
        Each phase handles what it has the rights for: -Scope Machine
        (elevated) Chocolatey, HKLM and loaded user hives, Program Files and
        the HKLM shell entries; -Scope User (the gaming user's own session)
        HKCU, %LOCALAPPDATA%\Programs and the HKCU shell entries. See the
        comment above for the order. What removed it is logged.
    .PARAMETER ContextMenuKeys
        Registry paths of the "Open with Code" shell entries to delete. Only
        the default (per Scope) exists so a test can point it at a temp
        directory, which Test-Path and Remove-Item treat the same way.
    .OUTPUTS
        'Removed' if anything was actually deleted, otherwise 'Absent'.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet('Machine', 'User')]
        [string]$Scope,

        [string[]]$ContextMenuKeys
    )

    if ($Scope -eq 'Machine') {
        $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ } | Select-Object -Unique
        $hive = 'HKLM:\SOFTWARE\Classes'
    }
    else {
        $roots = @((Join-Path $env:LOCALAPPDATA 'Programs'))
        $hive = 'HKCU:\Software\Classes'
    }
    $installDirectories = foreach ($root in $roots) {
        foreach ($edition in 'Microsoft VS Code', 'Microsoft VS Code Insiders') {
            Join-Path $root $edition
        }
    }
    if (-not $PSBoundParameters.ContainsKey('ContextMenuKeys')) {
        $ContextMenuKeys = foreach ($target in '*', 'Directory', 'Directory\Background', 'Drive') {
            foreach ($verb in 'VSCode', 'VSCodeInsiders') {
                "$hive\$target\shell\$verb"
            }
        }
    }

    $methods = [Collections.Generic.List[string]]::new()
    $chocoInstalled = (Get-Command choco -ErrorAction SilentlyContinue) -and $Scope -eq 'Machine'
    $entries = @(Get-VSCodeUninstallEntry -Scope $Scope)
    $directories = @($installDirectories | Where-Object { Test-Path -LiteralPath $_ })

    # A running editor keeps its own files locked, including the ones an
    # uninstaller needs to replace, so close it - but only when there is
    # something to remove, so an already-clean machine is left quiet.
    if ($chocoInstalled -or $entries.Count -gt 0 -or $directories.Count -gt 0) {
        Get-Process -Name 'Code', 'Code - Insiders' -ErrorAction SilentlyContinue | Stop-Process -Force
    }

    # 2. Chocolatey.
    if ($Scope -eq 'Machine') {
        foreach ($package in @(Remove-VSCodeChocolatey)) {
            $methods.Add("chocolatey ($package)")
        }
    }

    # 3. The uninstall entries, found again because Chocolatey's removal (and
    # the uninstaller it runs) takes its own entry away.
    foreach ($entry in @(Get-VSCodeUninstallEntry -Scope $Scope)) {
        $command = ConvertTo-SilentUninstallCommand -Command $entry.Command
        Write-Log "  Visual Studio Code: uninstalling '$($entry.Name)' with its own uninstaller..."
        $process = Start-Process -FilePath $command.File -ArgumentList $command.Arguments -Wait -PassThru
        if ($process.ExitCode -notin 0, 3010) {
            throw "the uninstaller of '$($entry.Name)' exited with code $($process.ExitCode)"
        }
        $methods.Add("uninstall entry ($($entry.Name))")
    }

    # 4. Whatever is left. The Inno Setup uninstaller hands off to a temporary
    # copy of itself and can still be deleting when it returns, so a locked
    # file is retried before it is treated as a failure.
    $deletedDirectory = $false
    foreach ($directory in $directories | Where-Object { Test-Path -LiteralPath $_ }) {
        for ($attempt = 1; Test-Path -LiteralPath $directory; $attempt++) {
            try {
                Write-Log "  Visual Studio Code: removing leftover $directory"
                Remove-Item -LiteralPath $directory -Recurse -Force
            }
            catch {
                if ($attempt -ge 5) { throw }
                Start-Sleep -Seconds 2
            }
        }
        $deletedDirectory = $true
    }
    if ($deletedDirectory) { $methods.Add('directory removal') }

    foreach ($key in $ContextMenuKeys | Where-Object { Test-Path -LiteralPath $_ }) {
        Write-Log "  Visual Studio Code: removing $key"
        Remove-Item -LiteralPath $key -Recurse -Force
        $methods.Add('context menu entry removal')
    }

    if ($methods.Count -gt 0) {
        Write-Log "  Visual Studio Code: $Scope removed by $(($methods | Select-Object -Unique) -join ', ')"
        return 'Removed'
    }

    Write-Log "  Visual Studio Code: no $Scope leftovers"
    return 'Absent'
}

# ---------------------------------------------------------------------------
# MoonDeck Buddy
# ---------------------------------------------------------------------------

# Setup registers itself for the user who ran it, also when that user is an
# administrator. An install for all users is one its setup looks for as well, but
# this deploy never made one.
$script:MoonDeckBuddyUserKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\MoonDeckBuddy_is1'
$script:MoonDeckBuddyMachineKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\MoonDeckBuddy_is1'

function Remove-MoonDeckBuddy {
    <#
    .SYNOPSIS
        Removes MoonDeck Buddy, whether all of it is on the PC or only a part.
    .DESCRIPTION
        Deletes everything its setup puts on a PC and starts no program. Its own
        uninstaller is not used: the command for it comes from a registry entry
        that any program of this user can change, it removes nothing when its
        data file is missing, and a wait for it could hold the deploy.
    .OUTPUTS
        'Removed' if there was anything to stop or delete, otherwise 'Absent'.
        Throws when some of it is still there.
    #>
    $program = Join-Path $env:LOCALAPPDATA 'Programs\MoonDeckBuddy'
    $startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
    $downloads = Join-Path $env:TEMP 'gaming-pc-software'
    $setup = 'MoonDeckBuddy-[^\\/]*-win64'
    $findPaths = {
        $program, (Join-Path $startMenu 'MoonDeckBuddy'), (Join-Path $startMenu 'Startup\MoonDeckBuddy.lnk') |
            Where-Object { Test-Path -LiteralPath $_ }
        if (Test-Path -LiteralPath $downloads) {
            Get-ChildItem -LiteralPath $downloads -File | Where-Object Name -Match "^$setup\.exe$" | ForEach-Object FullName
        }
    }
    # The whole path decides, because another program can have the same name. Setup
    # runs a copy of itself, TEMP\is-<random>.tmp\<setup>.tmp, and both can outlive a
    # stopped deploy.
    $own = @(
        "^$([regex]::Escape((Join-Path $program '')))"
        "^$([regex]::Escape((Join-Path $downloads '')))$setup\.exe$"
        "^$([regex]::Escape((Join-Path $env:TEMP 'is-')))[0-9a-z]+\.tmp[\\/]$setup\.tmp$"
    )
    $findPrograms = {
        Get-Process -Name 'MoonDeckBuddy*', 'MoonDeckStream*' -ErrorAction SilentlyContinue | Where-Object {
            $file = [string]$_.Path
            $own | Where-Object { $file -match $_ }
        }
    }
    $findRest = {
        & $findPrograms | ForEach-Object { "running $($_.Path)" }
        & $findPaths
    }

    $rest = @(& $findRest)
    if ($rest.Count -eq 0 -and -not (Test-Path -LiteralPath $script:MoonDeckBuddyUserKey) -and -not (Test-Path -LiteralPath $script:MoonDeckBuddyMachineKey)) {
        Write-Log '  MoonDeck Buddy: already absent'
        return 'Absent'
    }

    # A stopped program can hold its files a little longer, so this is retried.
    # Every pass counts, also one that fails without an error.
    for ($attempt = 1; $rest.Count -gt 0; $attempt++) {
        if ($attempt -gt 5) { throw "still there after 5 attempts: $($rest -join ', '). $reason" }
        if ($attempt -gt 1) { Start-Sleep -Seconds 2 }
        $reason = ''
        try {
            & $findPrograms | Stop-Process -Force
            & $findPaths | ForEach-Object { Remove-Item -LiteralPath $_ -Recurse -Force }
        }
        catch { $reason = $_.Exception.Message }
        $rest = @(& $findRest)
    }

    # An install someone made by hand can be in a folder that also holds other
    # files, so it is reported and not deleted, and its entry stays. That folder is
    # not opened: it can be on a network share, and a wait for one has no limit here.
    $elsewhere = @()
    if (Test-Path -LiteralPath $script:MoonDeckBuddyUserKey) {
        $folder = ([string](Get-ItemProperty -LiteralPath $script:MoonDeckBuddyUserKey).InstallLocation).TrimEnd('\', '/')
        # A setup that is stopped while it registers itself leaves no folder here.
        if ($folder -and $folder -ne $program) {
            $elsewhere += "in $folder"
        }
        else {
            Remove-Item -LiteralPath $script:MoonDeckBuddyUserKey -Recurse -Force
        }
    }
    if (Test-Path -LiteralPath $script:MoonDeckBuddyMachineKey) { $elsewhere += 'for all users' }
    if ($elsewhere) {
        throw "it is also installed $($elsewhere -join ' and '); uninstall it in Windows Settings, then deploy again"
    }

    Write-Log '  MoonDeck Buddy: removed'
    return 'Removed'
}

# ---------------------------------------------------------------------------
# Rubylight (game-streaming host, replaces Apollo)
# ---------------------------------------------------------------------------

# Not on winget or Chocolatey, so the release installer is run directly. The
# version is pinned, and the installer is checked against the SHA256SUMS the
# same release publishes. Bump it deliberately.
# Rubylight also updates itself from its console, so an installed version at or
# above the pin keeps its version (its installer refuses downgrades anyway).
$script:RubylightVersion = '7.8.5'
$script:RubylightReleasesUrl = 'https://github.com/RamazanKara/Rubylight/releases/download'

# The installer registers itself under this HKLM uninstall key. The product was
# called Butterpollo until October 2026 and the key, butterpollo.exe and the
# profile folder keep that name.
$script:RubylightUninstallKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Butterpollo'

function ConvertTo-ComparableVersion {
    <#
    .SYNOPSIS
        Pads a version to four parts so 1.9.2 and 1.9.2.0 compare equal.
    #>
    param([string]$Version)

    if ([string]::IsNullOrWhiteSpace($Version)) { return $null }
    $trimmed = $Version.Trim() -replace '^[vV]', ''
    $parts = @($trimmed -split '[.]' | Where-Object { $_ -match '^\d+$' })
    if ($parts.Count -eq 0) { return $null }
    while ($parts.Count -lt 4) { $parts += '0' }
    try { return [version]($parts[0..3] -join '.') } catch { return $null }
}

function Get-RubylightInstalledVersion {
    $entry = Get-ItemProperty -Path $script:RubylightUninstallKey -ErrorAction SilentlyContinue
    if ($entry -and $entry.DisplayVersion) {
        return $entry.DisplayVersion
    }
    return $null
}

function Get-RubylightInstallFolder {
    $entry = Get-ItemProperty -Path $script:RubylightUninstallKey -ErrorAction SilentlyContinue
    return "$($entry.InstallLocation)".TrimEnd('\')
}

function Get-RubylightMissingPart {
    <#
    .SYNOPSIS
        Names each part of a full Rubylight install that Windows does not have:
        the running service and the three drivers.
    .DESCRIPTION
        Setup still exits 0 when a driver fails to install (it only notes it in
        its log), so its exit code cannot answer this.
    #>
    $program = "$(Get-RubylightInstallFolder)\butterpollo-service.exe"
    $service = Get-CimInstance -ClassName Win32_Service | Where-Object { "$($_.PathName)".Trim('"') -eq $program }
    if ($service.State -ne 'Running') { 'running Windows service' }

    # A driver someone switched off in Device Manager is installed, and setup
    # leaves it switched off.
    $devices = @(Get-PnpDevice -PresentOnly | Where-Object { $_.Status -eq 'OK' -or $_.Problem -eq 'CM_PROB_DISABLED' })
    if ($devices.HardwareID -notcontains 'Root\RubylightVDisplay') { 'virtual display driver' }
    if ($devices.HardwareID -notcontains 'Root\RubylightVirtualGamepad') { 'virtual gamepad driver' }
    if ($devices.HardwareID -notcontains 'ROOT\USBIP_WIN2\UDE') { 'USB/IP audio and haptics driver' }
}

function Test-AdministratorsOnly {
    <#
    .SYNOPSIS
        Whether nobody but Administrators, SYSTEM and TrustedInstaller owns or
        can change a file or folder.
    .PARAMETER OthersMay
        The rights anyone else may have, as SDDL writes them. Reading by default.
    #>
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [string]$OthersMay = 'FR|FX|GR|GX|0x1200a9'
    )

    # An entry this does not recognize counts as one that lets others change it.
    $trusted = 'BA|SY|S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    return (Get-Acl -LiteralPath $Path).Sddl -match "^O:($trusted)(G:[^:]+)?D:[A-Z]*(\(D;[^()]*\)|\(A;[^()]*;($trusted|CO|OW)\)|\(A;[^;()]*;($OthersMay)+;;;[^()]*\))*$"
}

function Assert-RubylightProfileKept {
    <#
    .SYNOPSIS
        Throws when setup would not keep the settings and paired devices in
        Rubylight's profile folder, or when that folder leads somewhere else.
    .DESCRIPTION
        With no Rubylight service registered, setup keeps the folder only when
        nobody but Administrators, SYSTEM and TrustedInstaller owns or can change
        anything in it. Otherwise it renames the folder and starts with new
        settings, and only its log says so. With the service registered, setup
        repairs the permissions and keeps the folder. It refuses links either
        way. It never looks inside nucleus-user, which holds users' own files.
    #>
    $root = Join-Path $env:ProgramData 'Butterpollo'
    if (-not (Test-Path -LiteralPath $root)) { return }

    $service = Get-CimInstance -ClassName Win32_Service | Where-Object {
        $_.Name -in 'ApolloService', 'RubylightService' -and "$($_.PathName)".Trim('"') -like '*\butterpollo-service.exe'
    }

    # Each folder is checked before it is listed, so a link is never followed.
    $pending = [Collections.Generic.Queue[IO.FileSystemInfo]]::new()
    $pending.Enqueue((Get-Item -LiteralPath $root -Force))
    while ($pending.Count -gt 0) {
        $item = $pending.Dequeue()
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "$($item.FullName) is a link, which setup refuses; put the real folder or file there and deploy again"
        }
        if (-not $service -and -not (Test-AdministratorsOnly -Path $item.FullName)) {
            throw "setup would move Rubylight's settings and paired devices aside, because someone other than Administrators and SYSTEM owns or can change $($item.FullName); let only those two change $root and deploy again"
        }
        if ($item.PSIsContainer -and $item.FullName -ne (Join-Path $root 'nucleus-user')) {
            Get-ChildItem -LiteralPath $item.FullName -Force | ForEach-Object { $pending.Enqueue($_) }
        }
    }
}

function Remove-RubylightDriverRecord {
    <#
    .SYNOPSIS
        Deletes setup's record of the drivers an earlier install left out, so
        that setup selects them again.
    .DESCRIPTION
        This runs elevated, so it deletes only where nobody else can lead the path
        somewhere else: no folder on the way is a link, and only Administrators,
        SYSTEM and TrustedInstaller own or can change it. Windows lets everyone
        add to ProgramData, which does not let them replace a folder in it. The
        root of the drive is not checked, because whoever owns it can already
        replace the programs in Program Files.
    .OUTPUTS
        The folder that is a link or that others can change, when the record had
        to stay.
    #>
    $config = Join-Path $env:ProgramData 'Butterpollo' 'config'
    $record = Join-Path $config 'driver-repair.json'
    if (-not (Test-Path -LiteralPath $record)) { return }

    foreach ($folder in $env:ProgramData, (Split-Path $config), $config) {
        $others = if ($folder -eq $env:ProgramData) { @{ OthersMay = 'FR|FX|GR|GX|0x1200a9|DC|LC|RP|CR' } } else { @{} }
        $link = (Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint
        if ($link -or -not (Test-AdministratorsOnly -Path $folder @others)) { return $folder }
    }
    Remove-Item -LiteralPath $record -Force
}

function Install-Rubylight {
    <#
    .SYNOPSIS
        Installs Rubylight in full from its release installer: the Windows
        service and all three drivers, never the portable zip.
    .DESCRIPTION
        `--quiet` installs without the setup window. When Apollo is on the PC, a
        quiet install replaces it by default: it imports Apollo's settings and
        paired devices (so clients stay paired) and uninstalls it. That is why
        this runs before Remove-Apollo. It always sets up the Windows service and
        the Windows Firewall rule for butterpollo.exe, and serves the same
        default ports Apollo did (base port 47989, console 47990), so nothing
        else is opened here. It refuses to end a running stream, which fails the
        step rather than the stream. Exit code 3010 only means a restart is
        wanted.

        `--usbip-driver` selects the one driver setup leaves out by default. The
        virtual display and gamepad drivers have no option that selects them:
        they are on unless an earlier install left them out, which setup keeps in
        driver-repair.json. Remove-RubylightDriverRecord removes that record. It
        holds no settings or paired devices.
    .OUTPUTS
        'Present' when the pinned version or later is installed with every part,
        'Installed' otherwise. Throws when a part is still missing after setup.
    #>
    $folder = Get-RubylightInstallFolder
    $portable = Get-CimInstance -ClassName Win32_Process -Filter "Name='butterpollo.exe'" |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ne "$folder\butterpollo.exe" } | Select-Object -First 1
    if ($portable) {
        # Setup would end it, along with any stream it is serving.
        throw "a portable copy is running from $($portable.ExecutablePath); close it and deploy again (its settings and paired devices are left alone)"
    }

    $version = $script:RubylightVersion
    $installedRaw = Get-RubylightInstalledVersion
    $installed = ConvertTo-ComparableVersion $installedRaw
    $wanted = ConvertTo-ComparableVersion $script:RubylightVersion

    if ($installed -and $installed -ge $wanted) {
        $missing = @(Get-RubylightMissingPart)
        if ($missing.Count -eq 0) {
            Write-Log "  Rubylight: already on $installedRaw with every part (pinned $($script:RubylightVersion))"
            return 'Present'
        }
        # Setup refuses downgrades, so a newer version needs its own installer.
        $version = $installedRaw
        Write-Log "  Rubylight: $installedRaw has no $($missing -join ', '); running its setup again..."
    }
    elseif ($installedRaw) {
        Write-Log "  Rubylight: $installedRaw installed, $($script:RubylightVersion) wanted; updating..."
    }
    else {
        Write-Log "  Rubylight: not installed; installing $($script:RubylightVersion)..."
    }

    $name = "rubylight-setup-$version.exe"
    $downloadDir = Join-Path $env:TEMP 'gaming-pc-software'
    New-Item -ItemType Directory -Path $downloadDir -Force | Out-Null
    $installer = Join-Path $downloadDir $name

    try {
        $headers = @{ 'User-Agent' = 'home-ops-gaming-pc' }
        Invoke-WebRequest -Uri "$($script:RubylightReleasesUrl)/v$version/$name" -OutFile $installer -Headers $headers

        # GitHub serves release assets as application/octet-stream, and for that
        # content type Invoke-WebRequest's .Content is a byte array, not text.
        # RawContentStream holds the body's bytes whatever the content type, so
        # decoding them gives the file's text either way.
        $response = Invoke-WebRequest -Uri "$($script:RubylightReleasesUrl)/v$version/SHA256SUMS" -Headers $headers
        $sums = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray())
        $line = @($sums -split "`r?`n" | Where-Object { $_ -match "\s\*?$([regex]::Escape($name))\s*$" }) | Select-Object -First 1
        if (-not $line) {
            throw "SHA256SUMS lists no checksum for $name"
        }
        $expected = ($line -split '\s+')[0]
        $actual = (Get-FileHash -Path $installer -Algorithm SHA256).Hash
        if ($actual -ne $expected) {
            throw "$name has SHA256 $actual, expected $expected"
        }

        # Not before the download, which leaves time for the folder to change.
        Assert-RubylightProfileKept
        $open = Remove-RubylightDriverRecord
        $process = Start-Process -FilePath $installer -ArgumentList '--quiet', '--usbip-driver' -Wait -PassThru
        if ($process.ExitCode -notin @(0, 3010)) {
            $ended = "the installer exited with code $($process.ExitCode)"
            $missing = try { @(Get-RubylightMissingPart) } catch { @() }
            if ($missing.Count -gt 0) { $ended += "; Rubylight has no $($missing -join ', ')" }
            throw $ended
        }
        if ($process.ExitCode -eq 3010) {
            Write-Log '  Rubylight: the installer asks for a restart to finish'
        }
    }
    finally {
        Remove-Item $installer -Force -ErrorAction SilentlyContinue
    }

    $missing = @(Get-RubylightMissingPart)
    if ($missing.Count -gt 0) {
        $next = if ($open) { "the deploy did not touch the record of drivers left out earlier, because $open was a link or open to others before setup ran; deploy again, and if this repeats, correct that folder" } elseif ($process.ExitCode -eq 3010) { 'restart the PC and deploy again' } else { "see the newest butterpollo-setup-*.log in $env:TEMP" }
        throw "setup finished with no $($missing -join ', '); $next"
    }

    Write-Log "  Rubylight: installed $version with its service and every driver"
    return 'Installed'
}

function Get-ApolloService {
    <#
    .SYNOPSIS
        The Windows service called ApolloService, if there is one. Throws when
        Windows does not say which program it runs, because that alone tells
        Apollo's service from Rubylight's.
    #>
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='ApolloService'" -ErrorAction Stop
    if ($service -and -not $service.PathName) {
        throw 'Windows does not say which program ApolloService runs, so that service is left in place'
    }
    return $service
}

function Remove-Apollo {
    <#
    .SYNOPSIS
        Makes sure Apollo is gone, including its service.
    .DESCRIPTION
        Rubylight's installer already replaces Apollo, so on the first deploy
        this is a backstop for what it left. It refuses to run until Rubylight is
        installed with every part, so a failed install never leaves the PC with
        no streaming host (Apollo's settings and paired devices stay put until
        Rubylight has imported them). Rubylight's own Windows service is also
        called ApolloService and runs butterpollo-service.exe. Apollo's
        uninstaller stops and deletes the service of that name whatever it runs,
        so it is not started while that service is Rubylight's.
    .OUTPUTS
        'Absent' when nothing was done, 'Removed' otherwise.
    #>
    if (-not (Get-RubylightInstalledVersion)) {
        throw 'Rubylight is not installed, so Apollo is left in place'
    }
    $missing = @(Get-RubylightMissingPart)
    if ($missing.Count -gt 0) {
        throw "Rubylight has no $($missing -join ', '), so Apollo is left in place"
    }

    $rubylights = 'butterpollo(-service)?\.exe'
    $service = Get-ApolloService
    if ($service.PathName -match $rubylights) {
        if (Test-WingetPackageInstalled -Id 'ClassicOldSong.Apollo') {
            throw "Apollo is still installed, and its uninstaller would delete Rubylight's service; uninstall Apollo in Windows Settings, then deploy again to put the service back"
        }
        Write-Log '  Apollo: already absent'
        return 'Absent'
    }

    $removed = $false

    if ((Uninstall-WingetPackage -Id 'ClassicOldSong.Apollo' -Name 'Apollo') -eq 'Removed') {
        $removed = $true
    }

    $service = Get-ApolloService
    if ($service -and $service.PathName -notmatch $rubylights) {
        Write-Log "  Apollo: removing its leftover ApolloService ($($service.PathName))"
        if ($service.State -ne 'Stopped') {
            Stop-Service -Name 'ApolloService' -Force -ErrorAction SilentlyContinue
        }
        & sc.exe delete ApolloService | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "sc.exe delete ApolloService failed with exit code $LASTEXITCODE"
        }
        $removed = $true
    }

    if ($removed) { return 'Removed' }
    Write-Log '  Apollo: already absent'
    return 'Absent'
}

# ---------------------------------------------------------------------------
# Logi Options+
# ---------------------------------------------------------------------------

# winget's own manifest for this package (InstallerType: exe,
# ElevationRequirement: elevatesSelf) makes winget launch it through
# ShellExecuteEx, which needs a real interactive desktop/token to elevate -
# unavailable in this non-interactive `become`/`runas`-over-SSH session, so it
# fails with APPINSTALLER_CLI_ERROR_SHELLEXEC_INSTALL_FAILED (Win32 1008,
# ERROR_NO_TOKEN, surfaced by winget as exit code -1978335226). Steam,
# Tailscale and Zed above do not hit this: winget installs those installer
# types through a CreateProcess-based path that never needs ShellExecute.
# Bypassing winget and invoking the installer directly (no `-Verb RunAs`, so
# this also goes through CreateProcess) sidesteps it the same way Chocolatey
# already does in this same session - this process is already elevated, so no
# further elevation dance is needed.
$script:LogiOptionsPlusProductCode = '{850cdc16-85df-4052-b06e-4e3e9e83c5c6}'
$script:LogiOptionsPlusInstallerUrl = 'https://download01.logi.com/web/ftp/pub/techsupport/optionsplus/logioptionsplus_installer.exe'

function Test-LogiOptionsPlusInstalled {
    $key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\$script:LogiOptionsPlusProductCode"
    return $null -ne (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)
}

function Install-LogiOptionsPlus {
    <#
    .SYNOPSIS
        Installs Logi Options+ by running its installer directly.
    .DESCRIPTION
        See the comment above for why this bypasses winget. Silent switches
        (/quiet /analytics no) match what winget's own manifest for this
        package declares (InstallerSwitches.Silent + .Custom), so behavior is
        the same as a working winget install would have produced.
    .OUTPUTS
        'Present' when already installed, 'Installed' otherwise.
    #>
    if (Test-LogiOptionsPlusInstalled) {
        Write-Log '  Logi Options+: already installed'
        return 'Present'
    }

    Write-Log '  Logi Options+: not installed; installing...'

    $downloadDir = Join-Path $env:TEMP 'gaming-pc-software'
    New-Item -ItemType Directory -Path $downloadDir -Force | Out-Null
    $installer = Join-Path $downloadDir 'logioptionsplus_installer.exe'

    try {
        Invoke-WebRequest -Uri $script:LogiOptionsPlusInstallerUrl -OutFile $installer

        $process = Start-Process -FilePath $installer `
            -ArgumentList '/quiet', '/analytics', 'no' `
            -Wait -PassThru
        if ($process.ExitCode -ne 0) {
            throw "the installer exited with code $($process.ExitCode)"
        }
    }
    finally {
        Remove-Item $installer -Force -ErrorAction SilentlyContinue
    }

    Write-Log '  Logi Options+: installed'
    return 'Installed'
}

# ---------------------------------------------------------------------------
# Phases
# ---------------------------------------------------------------------------

function Invoke-MachinePhase {
    Write-Log 'Installing machine-scope packages via winget...'
    foreach ($package in $MachinePackages) {
        Invoke-Step -Name $package.Name -Action {
            Install-WingetPackage -Id $package.Id -Name $package.Name -Scope machine -InstallerType $package.InstallerType -UpgradeTailscale:($package.Id -eq 'Tailscale.Tailscale')
        }.GetNewClosure()
    }

    Write-Log 'Installing Rubylight (replaces Apollo - see comment above Install-Rubylight)...'
    Invoke-Step -Name 'Rubylight' -Action { Install-Rubylight }

    Write-Log 'Ensuring Apollo is absent...'
    Invoke-Step -Name 'Apollo' -Action { Remove-Apollo }

    Write-Log 'Installing Logi Options+ (bypasses winget - see comment above Install-LogiOptionsPlus)...'
    Invoke-Step -Name 'Logi Options+' -Action { Install-LogiOptionsPlus }

    Write-Log 'Ensuring unwanted packages are absent...'
    foreach ($package in $UnwantedPackages) {
        Invoke-Step -Name $package.Name -Action {
            Uninstall-WingetPackage -Id $package.Id -Name $package.Name
        }.GetNewClosure()
    }

    Write-Log 'Removing machine-wide Visual Studio Code leftovers...'
    Invoke-Step -Name 'Visual Studio Code leftovers' -Action {
        Remove-VSCodeLeftovers -Scope Machine
    }
}

function Invoke-UserPhase {
    Write-Log 'Installing Microsoft Store apps (best effort - see README)...'
    foreach ($package in $StorePackages) {
        Invoke-Step -Name $package.Name -Optional -Action {
            Install-WingetPackage -Id $package.Id -Name $package.Name -Source msstore
        }.GetNewClosure()
    }

    Write-Log 'Installing user-scope winget packages...'
    foreach ($package in $UserWingetPackages) {
        Invoke-Step -Name $package.Name -Action {
            Install-WingetPackage -Id $package.Id -Name $package.Name
        }.GetNewClosure()
    }

    Write-Log 'Removing MoonDeck Buddy...'
    Invoke-Step -Name 'MoonDeck Buddy' -Action { Remove-MoonDeckBuddy }

    Write-Log 'Removing per-user Discord leftovers...'
    Invoke-Step -Name 'Discord leftovers' -Action { Remove-DiscordLeftovers }

    Write-Log 'Removing per-user Visual Studio Code leftovers...'
    Invoke-Step -Name 'Visual Studio Code leftovers' -Action {
        Remove-VSCodeLeftovers -Scope User
    }
}

# ---------------------------------------------------------------------------

Write-Log "=== software.ps1 phase=$Phase ==="

switch ($Phase) {
    'Machine' { Invoke-MachinePhase }
    'User' { Invoke-UserPhase }
}

foreach ($warning in $script:Warnings) {
    Write-Log "SUMMARY warning: $warning"
}
foreach ($failure in $script:Failures) {
    Write-Log "SUMMARY failure: $failure"
}

# Parsed by scripts/deploy.yml to decide changed/failed, so keep the shape.
Write-Log ("RESULT phase={0} changed={1} warnings={2} failures={3}" -f `
        $Phase, $script:Changed, $script:Warnings.Count, $script:Failures.Count)

if ($script:Failures.Count -gt 0) {
    exit 1
}
exit 0
