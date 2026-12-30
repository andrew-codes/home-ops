# Gaming PC

Ansible deployment for the Windows gaming PC, plus the PowerShell scripts that
run on the machine itself.

The deploy runs **remotely from the Mac**. Ansible reaches the gaming PC over
the OpenSSH server that ships with Windows.

**Rebuilding the machine from scratch** (new Windows install, BIOS RAID to NVMe
mode, the games drive): follow the [rebuild runbook](docs/rebuild-runbook.md).

## Prerequisites

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the
`home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

Start here, from the repo root:

```bash
yarn nx pre-deploy gaming-pc
```

The two halves of the setup are not equally automatable, and the target does not
pretend otherwise:

| Half        | What `pre-deploy` does                                                                                                                                                                                                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mac**     | Fully automated. Installs Ansible and the two collections, skips whatever is already present, and never upgrades a working install.                                                                                                                                                       |
| **Windows** | Cannot be run from here: the block below is what _enables_ SSH, so there is no SSH to run it over. The target prints that block with this Mac's public keys (`dev/ssh-key/public`, one per line) already substituted, and checks over SSH what the machine still needs before you deploy. |

It is safe to re-run, and re-running is how you confirm the manual half landed.
It exits non-zero until the machine answers SSH, accepts this Mac's key, and
reports PowerShell as its `DefaultShell`.

The rest of this section is what `pre-deploy` automates or prints. It stays here
as the reference, and as the fallback for anyone debugging or working without
the target.

### First-time setup: create the local admin account

A fresh Windows install signs you in with a Microsoft account. Nothing in this
repo creates the account Ansible connects and elevates as - it is a
precondition, not something the deploy provisions (the only account the
playbook creates is a separate `andrew` admin account, via `win_user` in
`scripts/deploy.yml`). Before anything below, once per machine:

1. Settings > Accounts > Your info > **Sign in with a local account instead**,
   and convert the current account to a local account.
2. Name it exactly the value of `gaming-pc/username` in 1Password, and make it
   an **Administrator**.
3. Sign in as that account at least once, so `C:\Users\<name>` is actually
   created. The resulting profile folder name must match `gaming-pc/user` in
   1Password exactly - the playbook fails fast on a mismatch rather than
   writing authorized keys into a profile the connecting account does not own.

### On the Windows machine (once, from an Administrator PowerShell)

Everything below is built into Windows - nothing is downloaded, no reboot is
needed, and no BIOS change is required. The block is safe to re-run.

```powershell
# Install the OpenSSH server that ships with Windows.
Get-WindowsCapability -Online -Name OpenSSH.Server* | Add-WindowsCapability -Online

# Start it now and on every boot.
Set-Service -Name sshd -StartupType Automatic -Status Running

# The firewall rule OpenSSH installs only allows inbound port 22 on the
# Private/Domain profiles, not Public. Without this, sshd runs but nothing
# can reach it and SSH just times out.
Get-NetConnectionProfile | Set-NetConnectionProfile -NetworkCategory Private

# Ansible drives Windows through PowerShell, not cmd.
New-ItemProperty -Path HKLM:\SOFTWARE\OpenSSH -Name DefaultShell `
  -Value C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe `
  -PropertyType String -Force

# Authorize the Mac's public keys (1Password: dev/ssh-key/public, one per line).
# Until the playbook installs its own sshd_config, administrators share one key
# file. `pre-deploy` fills in the keys as base64 so a comment (an apostrophe, a
# colon, non-ASCII text) cannot break the string; if you build the block by hand, make
# the base64 on the Mac with `op read <reference> | base64`.
$keys = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('<base64 of dev/ssh-key/public>')) -split "`n"
$adminKeys = "$env:ProgramData\ssh\administrators_authorized_keys"
$utf8 = New-Object System.Text.UTF8Encoding $false
# UTF-8 without a byte order mark: Add-Content and Select-String use the ANSI
# code page in Windows PowerShell and would garble a non-ASCII comment. Keys are
# appended, never rewritten, so a failed write cannot remove a key that works.
$existing = ''
if (Test-Path -LiteralPath $adminKeys) { $existing = [System.IO.File]::ReadAllText($adminKeys, $utf8) }
# A key counts as present only as an active entry (not a comment line, and not text
# inside another key's comment) with the same type and key data; case matters in base64.
$present = @($existing -split "`r?`n" | ForEach-Object { $_.Trim() } |
  Where-Object { $_ -and -not $_.StartsWith('#') } | ForEach-Object { ($_ -split '\s+')[0..1] -join ' ' })
foreach ($key in $keys) {
  $entry = $key.Trim()
  if (-not $entry) { continue }
  $identity = ($entry -split '\s+')[0..1] -join ' '
  if ($present -cnotcontains $identity) {
    $prefix = ''
    if ($existing -and -not $existing.EndsWith("`n")) { $prefix = "`r`n" }
    [System.IO.File]::AppendAllText($adminKeys, $prefix + $entry + "`r`n", $utf8)
    $existing += $prefix + $entry + "`r`n"
    $present += $identity
  }
}
icacls $adminKeys /inheritance:r /grant 'Administrators:F' /grant 'SYSTEM:F'
```

Then set a static IP, or note the machine's current one - it goes into the
Ansible inventory via the `gaming-pc/ip` entry in 1Password.

`gaming-pc/username` and `gaming-pc/user` must both refer to the local admin
account created in [First-time setup](#first-time-setup-create-the-local-admin-account)
above - see there for why a mismatch stops the run before anything is changed.

> **Migrating a machine provisioned before this change:** it may still have the
> Chocolatey `openssh` package, which registers a competing `sshd` service from
> a different OpenSSH build. Run `choco uninstall openssh -y` before the block
> above. The playbook no longer installs that package.

### Turn off Windows Defender Tamper Protection (once, in Windows Security)

`deploy`'s Chocolatey install fails while this is on. Windows Defender flags
Chocolatey's own bootstrap script (`WebClient.DownloadString` piped into
`iex`) as `Trojan:Win32/GoptaJu.D` - a known false positive on this
fileless-download pattern (see
[chocolatey/choco#2132](https://github.com/chocolatey/choco/issues/2132)) -
and kills the running PowerShell process mid-task. The playbook works around
this by disabling Windows Defender real-time monitoring only for the
duration of the Chocolatey install task, in a `block`/`always`, so it is
re-enabled immediately after regardless of whether that task succeeds -
rather than adding a permanent exclusion. That toggle only works with Tamper
Protection off: while it is on, Tamper Protection silently no-ops scripted
changes to Defender's own settings, including `Set-MpPreference`, so the
toggle reports success while changing nothing and the install still fails.

Tamper Protection can only be turned off interactively - that restriction is
the entire point of it - so, like enabling SSH above, this cannot be
automated from here. On the gaming PC: **Windows Security > Virus & threat
protection > Manage settings > Tamper Protection > Off**. `pre-deploy` checks
this over SSH once the block above is done, and fails with this same
explanation if it is still on.

### On the Mac

`yarn nx pre-deploy gaming-pc` does all of this. By hand it is:

```bash
brew install ansible
ansible-galaxy collection install ansible.windows
ansible-galaxy collection install community.windows
```

Homebrew rather than `pip`: a global `pip install` mutates whichever Python
happens to be first on `PATH`, and on a Homebrew Python it is refused outright
(PEP 668). Homebrew keeps Ansible and its interpreter self-contained, which is
also where Ansible already lives on the Mac this repo is driven from.

The Mac authenticates with the private key whose public half is a line of
`dev/ssh-key/public`, so that key must be loaded in the SSH agent or be the
default identity.

## Running

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the
`home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

From the repo root:

```bash
yarn nx deploy gaming-pc
```

The playbook is idempotent and safe to re-run; that is the intended update
workflow (`git pull`, re-run).

## Software the deploy installs

The list itself lives in [`src/software.ps1`](src/software.ps1), which is the
file to edit when something is added or dropped. It is driven twice from the
playbook, once elevated and once not, because elevation is a property of the
process: machine-scope installers need it, and MSIX packages from the Store and
the per-user winget installers must not have it or they land in the wrong hive.

winget is preferred over Chocolatey throughout. Other winget packages install only
when missing. Tailscale also checks for an available upgrade on each machine-phase
run. A current or newer installation is left in place. An upgrade can briefly
interrupt the Tailscale connection.

| Software                                                         | Source                            | Package                        |
| ---------------------------------------------------------------- | --------------------------------- | ------------------------------ |
| Steam                                                            | winget                            | `Valve.Steam`                  |
| Rubylight (streaming server, see below)                          | GitHub release                    | `RamazanKara/Rubylight`        |
| Logi Options+                                                    | direct download                   | see below                      |
| Microsoft Visual C++ Redistributable (Logi Options+ dependency)  | winget                            | `Microsoft.VCRedist.2015+.x64` |
| 1Password                                                        | winget (user scope)               | `AgileBits.1Password`          |
| Tailscale                                                        | winget                            | `Tailscale.Tailscale`          |
| Zed                                                              | winget                            | `ZedIndustries.Zed`            |
| Raycast                                                          | Microsoft Store                   | `9PFXXSHC64H3`                 |
| Windows HDR Calibration                                          | Microsoft Store                   | `9N7F2SM5D1LR`                 |
| Dolby Access                                                     | Microsoft Store                   | `9N0866FS04W8`                 |
| Xbox Accessories                                                 | Microsoft Store                   | `9NBLGGH30XJ3`                 |
| NVIDIA App                                                       | Chocolatey                        | `nvidia-app`                   |
| NVIDIA game-ready driver                                         | NVIDIA, via `src/run.ps1`         | -                              |
| DXL (DLSS eXtended Loader)                                       | GitHub release, via `src/dxl.ps1` | `LCPD15/DXL`                   |
| FanControl (see [below](#fancontrol-profiles))                   | winget (Inno installer)           | `Rem0o.FanControl`             |
| WinNUT-Client (UPS monitoring, see [below](#nut-ups-monitoring)) | winget (user scope)               | `nutdotnet.WinNUT`             |

**1Password installs at user scope**, not machine scope like the other winget
rows above it. A machine-scope install fails with "The current system
configuration does not support the installation of this package" - a
documented winget limitation provisioning certain packages machine-wide, not
specific to this manifest or this machine.

Kept absent: **Playnite**, **Discord**, **Visual Studio Code** (Zed is the
installed editor, above), **MoonDeck Buddy**, and **Epic Games Launcher**.
Discord needs more than a package removal - its Squirrel installer drops a working copy in
`%LOCALAPPDATA%` that no package manager can see - so `software.ps1` also runs
that uninstaller and clears the leftover directories. Epic Games Launcher is
removed via Chocolatey, in `scripts/deploy.yml`, rather than through
`software.ps1`'s winget-based `$UnwantedPackages` - it was installed through
Chocolatey originally, so removal uses the same package manager.

**Apollo was removed in favour of Rubylight.** `software.ps1` installs Rubylight
first, and only then removes Apollo (`winget uninstall` of
`ClassicOldSong.Apollo`, plus its `ApolloService` service if it is still
registered). It refuses while Rubylight or any part of it is missing, so a failed
install or repair never leaves the PC with no streaming host. Rubylight's own
service is usually named `ApolloService` too, and Apollo's uninstaller deletes the
service of that name. While that service runs `butterpollo-service.exe`, the step
deletes nothing. If Apollo is still installed then, the step fails: uninstall
Apollo in Windows Settings, then re-run the deploy to put Rubylight's service
back. The step reads the service again after Apollo's uninstaller, before it
deletes a leftover one. When Windows does not say which program the service runs,
the step fails and leaves the service in place. Both steps are no-ops on a PC that
is already switched over.

VS Code (and its Insiders edition) is kept absent whichever way it got there,
trying each method in turn and only moving on if the one before left something
behind:

1. `winget uninstall` of `Microsoft.VisualStudioCode` and
   `Microsoft.VisualStudioCode.Insiders`, from `$UnwantedPackages`.
2. Chocolatey: if `choco` is present, the `vscode` and `vscode-insiders`
   packages are uninstalled when `choco list` shows them.
3. The Windows uninstall entries: any entry whose `DisplayName` starts with
   "Microsoft Visual Studio Code" - in HKLM (64 and 32 bit views), the loaded
   user hives, and the gaming user's HKCU - has its own uninstaller run
   silently. That catches the per-user installer, the system installer and a
   manual install.
4. Last resort: any `Microsoft VS Code` or `Microsoft VS Code Insiders`
   directory still in Program Files or `%LOCALAPPDATA%\Programs`, plus the "Open
   with Code" context-menu keys, is deleted.

The machine phase handles the machine-wide installs and the user phase the
per-user ones, and the log line for the step names which method removed it.
It does nothing, and closes nothing, when VS Code is already absent. A running
VS Code is closed first when there is something to remove. The owner's
settings and extensions (`%APPDATA%\Code`, `~\.vscode`, and the Insiders
equivalents) are deliberately left behind. The removal logic is tested against
fakes by `tests/software-vscode.test.ps1`.

MoonDeck Buddy was installed by this deploy until December 2026.
`Remove-MoonDeckBuddy` in `software.ps1` removes it in the user phase, whether all
of it is on the PC or only a part:

1. It stops the app, and its setup if that still runs. It leaves a program with the
   same name alone when that runs from another folder.
2. It deletes what setup puts on the PC: the program folder, the Start menu folder,
   the Startup shortcut, the downloaded setup and the Windows uninstall entry.

It does not run MoonDeck Buddy's own uninstaller, and it tries at most five times,
so it cannot hold the deploy. If something is still there after that, the step
fails and names it. MoonDeck Buddy's settings and pairings are in the program
folder, so they go too. The step changes nothing when MoonDeck Buddy is already
absent.

The deploy never installed MoonDeck Buddy in another folder or for all users. If
Windows has an uninstall entry for such an install, the step fails and says where
it is. Uninstall MoonDeck Buddy in Windows Settings, under **Apps > Installed
apps**, then re-run the deploy. Do not delete the whole folder, because it can hold
other files. The step does not look for a copy in another folder that has no
uninstall entry. The removal is tested by `tests/software-moondeck.test.ps1`.

Five of those rows are not plain winget, and each for its own reason:

- **Rubylight** ([`RamazanKara/Rubylight`](https://github.com/RamazanKara/Rubylight))
  has no manifest in the community winget source, so `Install-Rubylight` in
  `src/software.ps1` downloads the release installer
  (`rubylight-setup-<version>.exe`), checks it against the release's
  `SHA256SUMS`, and runs it with `--quiet --usbip-driver`. It never uses the
  portable zip. The version is pinned in `$script:RubylightVersion` and is bumped
  by editing it; an installed version at or above the pin keeps its version,
  because Rubylight updates itself from its console and its installer refuses
  downgrades. The version comes from the `DisplayVersion` of the `Butterpollo`
  uninstall key (Rubylight's former name, which the key, `butterpollo.exe` and the
  `%ProgramData%\Butterpollo` profile keep). A quiet install replaces Apollo on
  its own: it imports Apollo's settings and paired devices, so clients stay
  paired, and uninstalls it. It serves the same default ports as Apollo (base port
  47989, console `https://localhost:47990`) and adds its own Windows Firewall
  rule, so the deploy opens nothing itself. The console's first administrator
  account is created in a browser on the PC once; an imported Apollo sign-in
  carries over. If a stream is running the installer refuses rather than ending
  it, which fails the step: re-run the deploy afterwards.

  A full install has four parts, and the deploy checks for each one:

  | Part                            | How setup selects it                      | How the deploy finds it                                      |
  | ------------------------------- | ----------------------------------------- | ------------------------------------------------------------ |
  | Windows service                 | always                                    | a running service whose program is `butterpollo-service.exe` |
  | Virtual display driver          | on, unless an earlier install left it out | a device with the hardware ID `Root\RubylightVDisplay`       |
  | Virtual gamepad driver          | on, unless an earlier install left it out | a device with the hardware ID `Root\RubylightVirtualGamepad` |
  | USB/IP audio and haptics driver | off, unless `--usbip-driver` is passed    | a device with the hardware ID `ROOT\USBIP_WIN2\UDE`          |

  Setup keeps the "left out" choice in
  `%ProgramData%\Butterpollo\config\driver-repair.json` and has no option that
  reverses it without opening a window, so the deploy removes that file before it
  runs setup. The file holds no settings or paired devices. The deploy removes it
  only when no folder on the way is a link and only Administrators and SYSTEM can
  replace one. Otherwise the file stays, setup leaves the same drivers out, and the
  step fails with the names of the driver and the folder. Setup repairs its own
  folder while Rubylight's service is registered, so re-running the deploy is
  usually enough.

  When a part is missing, the deploy runs the setup program of the installed
  version again. Setup exits 0 even when a driver fails to install, so the deploy
  checks the parts again afterwards and fails with the name of each one that is
  still missing. When setup ends with an error, the deploy reports its exit code
  and the missing parts together.

  Setup treats the `%ProgramData%\Butterpollo` profile as its own only while
  Rubylight's service is registered. Without the service, it keeps the settings and
  paired devices only if nobody but Administrators and SYSTEM owns or can change
  that folder. Otherwise it renames the folder to `Butterpollo.untrusted-<number>`
  and starts with new settings. The deploy checks this after the download, right
  before it runs setup, and fails with the path that is in the way. Fix the owner
  and the permissions of that path, then re-run the deploy. It also fails when part
  of the profile is a link, which setup refuses. `nucleus-user` in that folder holds
  users' own files and is not checked.

  If a portable copy is running, the step fails and names its path, because setup
  ends every `butterpollo.exe`. Any `butterpollo.exe` other than the one directly in
  the installed folder counts as a portable copy. Close the copy, then re-run the
  deploy. The deploy never touches a portable copy's files. Without its service,
  Rubylight also runs on the portable profile
  (`%LOCALAPPDATA%\ButterpolloRust\config`). The service does not read that
  profile, so a client paired there must pair again.

- **NVIDIA App** has no manifest in the community winget source (the `Nvidia`
  publisher there carries CUDA, FrameView, PhysX and so on, but not the app), so
  Chocolatey stays for it alone.
- **Logi Options+** installs by downloading
  `logioptionsplus_installer.exe` directly and running it
  (`Install-LogiOptionsPlus` in `src/software.ps1`), bypassing winget
  entirely. Its winget manifest (`InstallerType: exe`,
  `ElevationRequirement: elevatesSelf`) makes winget launch it through
  `ShellExecuteEx`, which needs a real interactive desktop/token to elevate -
  unavailable in this deploy's non-interactive `become`/`runas`-over-SSH
  session, so it fails with
  `APPINSTALLER_CLI_ERROR_SHELLEXEC_INSTALL_FAILED` (Win32 error 1008,
  `ERROR_NO_TOKEN`). Steam, Tailscale and Zed do not hit this because
  winget installs those installer types through a `CreateProcess`-based path
  that never needs `ShellExecute`. Running the installer directly - without
  `-Verb RunAs`, so it also goes through `CreateProcess` - sidesteps it the
  same way Chocolatey already does in this same session: this process is
  already elevated, so no further elevation dance is needed.
  Idempotency comes from checking the installer's `ProductCode` in the
  registry rather than winget's own presence check.
- **The NVIDIA game-ready driver** is not a package at all.
  [`src/run.ps1`](src/run.ps1) asks NVIDIA for the latest version for this GPU,
  compares it against what `nvidia-smi` reports, and returns without downloading
  anything when they match - which is what "only install if not already on
  latest" asks for. It is also the payload of the nightly `Update-Gaming-PC`
  task, so the deploy-time run exists only so a freshly rebuilt machine gets its
  driver during setup rather than at the next midnight.
- **DXL** ([`LCPD15/DXL`](https://github.com/LCPD15/DXL)) is updated by
  [`src/dxl.ps1`](src/dxl.ps1), driven from the same `Update-Gaming-PC` task as
  the NVIDIA driver above, to `~/developer/tools/dxl`. Its release zip
  (`DXL-v<version>-win64.zip`) has a single version-named top-level folder,
  which extraction flattens away so `dxl/` holds the application files
  directly; idempotency compares the installed `PACKAGE_MANIFEST.json`
  version against the latest release tag, the same shape as the NVIDIA driver
  above. DXL's own README documents no elevation
  requirement, confirmed by running a real downloaded release, so unlike
  `Update-Gaming-PC` (SYSTEM, headless), the `Start-DXL` task that launches it
  runs at normal privilege in the logged-in user's own session (`install.ps1`)
  - a GUI app that injects into games needs the interactive desktop, which a
    SYSTEM-run task cannot reach. [`src/launch-dxl.ps1`](src/launch-dxl.ps1) is
    also installed for starting DXL by hand; it no-ops if DXL is already running
    and minimizes the window after launch. While a deploy or the nightly self-update
    runs, it [waits for that to end](#how-dxl-starts-after-an-update).
  - The deploy replaces the scripts in `developer\tools`, but leaves `dxl/` as it
    is: DXL runs from there, so its exe is locked and deleting it fails the
    deploy. `dxl.ps1` owns that folder, so DXL keeps running untouched while the
    scripts are replaced and still updates through `Update-DXL` when a release is
    newer.

Chocolatey's own bootstrap script trips a Windows Defender false positive -
see [Turn off Windows Defender Tamper Protection](#turn-off-windows-defender-tamper-protection-once-in-windows-security)
under Prerequisites for what it is and the one-time manual step it requires.

### FanControl profiles

`software.ps1` installs [FanControl](https://github.com/Rem0o/FanControl.Releases)
(`Rem0o.FanControl`) with `--installer-type inno`: the manifest also publishes a
portable zip, which winget could pick instead and which would land in a per-user
folder. Unlike Tailscale, it is installed once and never upgraded by the
deploy. [`src/fancontrol.ps1`](src/fancontrol.ps1) then manages the two profiles,
so a rebuilt machine gets them back on the first deploy. It runs after the
software install and before the metrics step, which needs the PawnIO driver
FanControl ships.

| Profile     | File                                                                      | What it does                                                                                                    |
| ----------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `balance`   | [`gpc-thermal-balance.json`](src/fancontrol/gpc-thermal-balance.json)     | The default. FanControl drives the chassis and radiator fans and leaves the two GPU fans to NVIDIA's own curve. |
| `gpu-boost` | [`gpc-thermal-gpu-boost.json`](src/fancontrol/gpc-thermal-gpu-boost.json) | The same, plus FanControl drives the two GPU fans with its "GPU fans" curve (forced).                           |

Both are FanControl version 286 files for this exact hardware (Nuvoton
nct6799d headers, RTX 5090, AMD CPU). They differ only in the two GPU fan
controls. **The pump header (Fan #7) is disabled in both and must stay that
way**; `tests/fancontrol.test.ps1` fails if either file enables it.

What the deploy does, and what it never does:

- **Copies the profiles** into FanControl's `Configurations` folder, which sits
  next to `FanControl.exe`. A file that already matches by SHA-256 is left alone
  (the task reports `changed=0`). A different one is backed up first, once, as
  `<name>.gaming-pc.bak`; a later difference keeps that first backup.
- **Sets `balance` as the default only when nothing has been chosen.** FanControl
  records the profile it loads in `Configurations\CACHE` (`CurrentConfigFileName`),
  and its Windows-start task launches it without `-c`, so that file is what decides.
  The deploy writes `balance` there only on a first install: no `CACHE`, no
  recorded profile, or FanControl's own stock `userConfig.json`. Once you have
  picked anything else it never touches it, and it never switches profiles on a
  re-run. It also will not edit `CACHE` while FanControl is running (the app
  rewrites it on exit); it warns instead.
- **Installs two all-users Start menu shortcuts**, `FanControl - Balance` and
  `FanControl - GPU boost`, which run `FanControl.exe -c <profile>.json` from the
  FanControl folder.
- Starts nothing and switches nothing on a schedule. OhmGraphite stays CPU-class
  only.

**Switching.** Switching by hand in FanControl (window or tray) stays the main
way and works as it always did. The shortcuts and
[`fancontrol-profile.ps1`](src/fancontrol-profile.ps1) are optional shortcuts to
the same thing:

```powershell
fancontrol-profile.ps1 balance      # or gpu-boost
```

Both run `FanControl.exe -c <profile>.json`, which FanControl documents as
starting with that config or, when it is already running, changing its config
in place. No restart is needed. Run them in your own session: FanControl is a
desktop app and asks for elevation itself.

**Changing a profile.** Edit it in FanControl, then copy the saved file from
`Configurations` (next to `FanControl.exe`, normally
`C:\Program Files (x86)\FanControl\Configurations`) back over the file in
`src/fancontrol/`, and commit it. Until you do, the next deploy backs your edit up
(`.gaming-pc.bak`) and puts the repo version back.

**Unverified, because nothing here can run against the machine.** The `CACHE`
file, its `CurrentConfigFileName` key and the `Configurations` folder come from
FanControl's issue tracker (issues 3865 and 1880), not from its docs, and the
winget package's install path comes from the uninstall registry entry with
Program Files (x86) as the fallback. `CACHE` is assumed to be JSON; if it is not,
the deploy leaves it alone and warns, and you pick `balance` once in the app.
Check these on the first deploy: the output of the "Install the FanControl
profiles and shortcuts" task, then that FanControl starts on `balance` after a
reboot.

### NUT UPS monitoring

> [!WARNING]
> **A misconfigured client here can shut this machine down unexpectedly.** Verify
> the NUT server address, UPS name and thresholds below against the real TrueNAS
> NUT server before relying on this, or before merging a change to it.

WinNUT-Client (`nutdotnet.WinNUT`) monitors the TrueNAS box's NUT server (its UPS service,
provisioned by [`apps/truenas`](../truenas/README.md)) as a NUT server
at the TrueNAS address (`truenas/ip` in 1Password), port 3493, and shuts this machine down gracefully on `FSD` (forced
shutdown, signalled by the NUT server) or on its own low-battery detection. This is
monitoring plus auto-shutdown, not just alerting.

- **Installed in the user phase, not the machine phase.** winget publishes only
  per-user installers for it, a portable zip and an MSI with `Scope: user` in its
  manifest - there is no machine-scope build to request, so it is grouped with the
  Store apps in `Invoke-UserPhase` rather than `$MachinePackages`.
- **Configured by [`src/configure-nut-client.ps1`](src/configure-nut-client.ps1)**,
  a separate deploy step from the winget install above, in
  [`scripts/tasks/nut-client.yml`](scripts/tasks/nut-client.yml). WinNUT-Client has
  no CLI or plain config file - [`src/nut-client.ps1`](src/nut-client.ps1) writes
  directly to its plain flat registry tree under
  `HKCU:\Software\WinNUT\{Appareance,Connexion,Power}`,
  found by diffing the real registry before and after changing a setting in
  WinNUT-Client's own Preferences dialog on a real host running the exact version
  winget publishes (`v2.2.8719`). An earlier version of this file instead used
  reflection against WinNUT-Client's compiled `My.Settings` class, matching the
  schema on GitHub's `main` branch; that schema turned out not to exist in any
  actual release - `main` is ahead of every shipped version, including the latest
  tag - so `MySettings` had zero real properties and every write failed. `NutLogin`/
  `NutPassword` are DPAPI-protected (`DataProtectionScope.CurrentUser`, Unicode
  bytes) directly here, reproducing the same blob format
  `WinNUT-Client_Common`'s `SerializedProtectedString` produces.
- **Runs with `become`.** The deploy signs in over SSH with a key, and that logon
  has no password, so Windows cannot unlock the account's DPAPI keys and encrypting
  `NutLogin`/`NutPassword` fails. `become` (runas with `windows_password`, as the
  other per-user steps use it) signs in again as the same account with its
  password, so DPAPI and `HKCU` are that account's.
- **Idempotent**: each registry value is compared against its current value and
  only written when it actually needs to change. The sign-in task is compared the
  same way, read from the task itself, so a task someone disabled or edited is
  registered again.
- **Found where the installer put it.** Neither installer registers the name
  `WinNUT-Client` or, for the MSI, an install folder: both register `WinNUT`. The
  step looks for `WinNUT-Client.exe` in the folder a `WinNUT` uninstall entry
  records (the portable zip), then in `%LOCALAPPDATA%\Programs\WinNUT-client`,
  `Program Files (x86)\WinNUT-client` and `Program Files\WinNUT-client` (the MSI).
- **Started in the signed-in session, at once and at every sign-in.** WinNUT-Client
  reads its settings only when it starts, and its `StartWithWindows` setting only
  adds a Run value when its own Preferences dialog is saved. The step registers the
  scheduled task `Gaming-PC-WinNUT-Client`, which starts it at the user's sign-in
  (interactive, not elevated, no time limit, kept running on battery), and starts
  that task now, because a program the deploy started itself would run in the SSH
  session, with no desktop, and may end with it. A running client is restarted when the
  settings changed, also when an earlier run changed them and then failed:
  `RestartPending` under `HKCU:\Software\gaming-pc\nut-client` is set before the
  first setting is written and cleared only after the restart. A client outside the
  user's sessions, such as one an SSH session started, is stopped. The step finds the
  user's sessions from their `sihost.exe`, `taskhostw.exe` and `explorer.exe`
  processes, so a run while Explorer restarts still sees them. A client it stops
  that does not exit fails the step. With nobody signed in, it starts at the next
  sign-in. Its last line reads
  `RESULT configure=<Configured|Present> autostart=<Configured|Present> start=<Present|Started|Restarted|AtSignIn> stopped=<n>`,
  and the task reports a change when any of those changed something.
- **Last in the playbook, and a failure stops the deploy.** A misconfigured client
  here can shut this host down unexpectedly, so silently tolerating a bad config
  would be worse than blocking the deploy; being last lets every other task
  complete first. This holds while the step is on; see
  [skipped until the UPS is installed](#nut-ups-monitoring) below.
- **Runs as its own Ansible task, `no_log`'d**, separate from the software.ps1
  install task above, so the NUT monitor credentials never appear in Ansible's
  output while the existing Microsoft Store warning visibility
  ([below](#the-microsoft-store-apps-are-best-effort)) is unaffected. The
  credentials are passed as process environment variables, not command-line
  arguments, for the same reason. `no_log` hides a failure too, so on failure the
  script prints one line, which the next task, "Report the WinNUT-Client step",
  shows: `FAILED step=<load|inputs|settings|locate|autostart|start> <exception>: <message> (<file>:<line>)`.
  In that line the script replaces the monitor username, the monitor password and
  the server address with `***`. It does so in any letter case, and also where the
  message has them with other whitespace. `step=load` means that `logging.ps1` or
  `nut-client.ps1` did not load or failed while it loaded. The script builds that
  line with the same hiding, so a load error that quotes a NUT value shows `***`.
  The line always reaches the screen, even when `logging.ps1` cannot print it.
  Writing it to `log.txt` too is best effort: that needs `logging.ps1` to have
  loaded and the file write to work. Some failures leave no `FAILED` line, for
  example when `become` fails to sign in, `pwsh` cannot find the script, or
  Ansible cannot read the step's result, which fails the step even when its exit
  code is 0. The task then
  shows `it printed no reason (exit code <n>): <message> | stderr: <first 400 characters> | stdout: <last 400 characters>`,
  each on one line, with its whitespace collapsed and its colour codes removed.
  Either way the task withholds the reason when one of those values or the
  Windows password is in it, or in Ansible's whole message, stderr or stdout, in
  any letter case. It looks in each of those four on its own. A value that an
  excerpt cuts in two is still found that way.
- **The UPS name (`ups`) is the identifier `apps/truenas` gives the TrueNAS UPS
  service** ([`tasks/ups.yml`](../truenas/src/deploy/tasks/ups.yml)). The TrueNAS
  UPS service has `rmonitor` on, so other hosts can connect with the monitor
  account.
- **Checked without the gaming PC.** [`tests/nut-client.test.ps1`](tests/nut-client.test.ps1)
  (in the test target) checks the lookup, the hiding of the NUT settings, which
  clients the step stops and starts, the sign-in task comparison, that the restart
  marker comes before any setting, the load errors, and the Ansible tasks around
  the script with a stand-in `win_shell`, including the skip while
  `nut_client_enabled` is false. It also runs the real "Report the
  WinNUT-Client step" task for every monitor password up to 3 characters made of
  `q` and a space against every text up to 3 characters made of `q`, `Q` and a
  line break, in Ansible's message, stderr, stdout and a `FAILED` line. It checks
  that no reason it shows holds the password. It
  refuses to run on Windows, where it would change the signed-in account's
  WinNUT-Client settings.
  [`tests/nut-client.check.yml`](tests/nut-client.check.yml) runs the real tasks on
  a disposable Windows host such as windows-dev, with test values for 127.0.0.1.
  It includes two load errors and a scripts folder that is not there, and it
  removes everything it installed; its header says how to run it.
- The monitor account is shared with
  [`pve`](../pve/README.md#nut-monitor-account-and-ups-name) and
  [`pbs`](../../resources/pbs/README.md#nut-ups-monitoring), all reading the same
  `nut/monitor-username` / `nut/monitor-password` 1Password fields via
  `configurationApi` in [`scripts/deploy.ts`](scripts/deploy.ts) - one monitor
  account for every client, matching how the NAS itself models it.
- **Skipped until the UPS is installed.** While `nut/monitor-username` and
  `nut/monitor-password` are both blank in 1Password, `deploy.ts` turns the step
  off (`nut_client_enabled: false`). The deploy then prints
  `WinNUT-Client step skipped: nut/monitor-username and nut/monitor-password are blank in 1Password`
  and finishes, without reading `truenas/ip`. winget still installs WinNUT-Client,
  but nothing configures or starts it. To turn the step on, fill in both fields,
  then run the deploy again.
- **A single blank NUT value stops the deploy before the play starts.** When only
  one of the two monitor fields is blank, or both are filled in and `truenas/ip` is
  blank, `deploy.ts` stops and names that field. The step hands those values to its
  script as environment variables, and Windows PowerShell drops a variable set to an
  empty string. Without this check the play ran to its last step and failed with
  `Required environment variable NUT_MONITOR_USERNAME is not set`.

### The Microsoft Store apps are best-effort

Raycast, Windows HDR Calibration, Dolby Access and Xbox Accessories are the
only entries allowed to fail without failing the deploy - the first three
matching the ticket's own "if possible", Xbox Accessories added later for the
same technical reason. An MSIX install can require an interactive, signed-in
Microsoft Store session, which a deploy driven over SSH does not necessarily
have.

They are not silent about it: a failure is logged as `WARNING`, repeated in the
run's `SUMMARY` lines, and counted in the `RESULT ... warnings=` line the
playbook prints. If they warn, install that app from the Store by hand once;
`AutoDownload` keeps it updated afterwards.

## Games drive and Steam library

The machine has three 2 TB NVMe drives. One holds Windows. The other two are
combined by Windows itself into one `G:` drive of about 4 TB, and Steam is given a
games folder on it. After a Windows reinstall the owner only has to run the deploy;
the full procedure (BIOS, install, checks) is the [rebuild runbook](docs/rebuild-runbook.md).

### What gets built

| Piece         | Value (default, a variable in `scripts/deploy.yml`)                                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pool          | `GamesPool` (`gaming_pc_storage_pool_name`)                                                                                                             |
| Virtual disk  | `Games`, layout **Simple** (striped, no redundancy), 2 columns, fixed provisioning (`gaming_pc_storage_virtual_disk_name`, `gaming_pc_storage_columns`) |
| Interleave    | 262144 bytes (256 KB, Windows' own default; `gaming_pc_storage_interleave`)                                                                             |
| Volume        | `G:`, NTFS, labelled `Games` (`gaming_pc_storage_drive_letter`, `gaming_pc_storage_file_system`)                                                        |
| Steam library | `G:\SteamLibrary`                                                                                                                                       |

This is the equivalent of RAID 0: the two drives are written in stripes, there is no
copy of anything, and **if either drive fails everything on `G:` is lost**. That is
the intent: it holds re-downloadable games, and the owner values the CPU and GPU
performance over disk redundancy.

**Why Storage Spaces and not a dynamic-disk striped volume.** Both give a Windows-level
stripe. Dynamic disks are the legacy mechanism, and Microsoft's Disk Management
documentation sends readers who want to pool drives like a RAID to Storage Spaces.
Storage Spaces is also scriptable end to end with the `Storage` PowerShell module, and
a pool records its configuration on the member drives, which is what lets Windows
re-detect the array after a reinstall (the deploy relies on that). Nothing here needs
what dynamic disks do differently, so the choice is Storage Spaces.

### What the deploy does ([`src/storage.ps1`](src/storage.ps1))

It runs as a task before the software install and is built around not wiping
anything it should not:

1. **It only considers physical disks that are NVMe**, not the boot or system disk,
   not USB or removable, and not already in a pool.
2. **If the pool already exists** (including after a Windows reinstall, when Windows
   re-detects it from the drives), it changes nothing if `G:` is already there, and
   otherwise makes the pool writable, attaches and onlines the existing virtual disk
   and assigns the drive letter. It never removes or recreates a pool.
3. **It creates the array only when there are exactly two eligible, empty NVMe
   drives.** With any other count (the current BIOS RAID machine, where Windows sees one
   RAID drive; a third spare drive) it prints a warning with the reason and the remedy
   and changes nothing. The deploy still succeeds.
4. **Drives with old partitions are refused** with a warning that names each disk.
   Set `GAMING_PC_STORAGE_WIPE=true` for that one run
   (`GAMING_PC_STORAGE_WIPE=true yarn nx deploy gaming-pc`) to allow it. `scripts/deploy.ts`
   passes it to the playbook as `gaming_pc_storage_wipe`. It is never stored.
5. **`GAMING_PC_STORAGE_REQUIRED=true`** makes "no array" fail the deploy instead of warning.
6. **Dry run.** On the PC, `pwsh -NoProfile -File storage.ps1 -WhatIf` lists the disks it
   would use (and wipe) and changes nothing.

The last line of its output is `RESULT changed=<n> warnings=<n> failures=<n> array=<Ready|Missing>`,
which the playbook reads like the other scripts. `array=Ready` means the drive letter
exists and the run recorded no warnings (for example, a different volume already
holding `G:` gives `Missing`). The Steam step only runs when it is `Ready`.

### Steam ([`src/steam-library.ps1`](src/steam-library.ps1))

Steam is installed by winget (`Valve.Steam`, machine scope) in `src/software.ps1`; the
Steam step runs right after that task, as the deploy's own account, elevated.

**What the playbook does:**

- Creates `G:\SteamLibrary` (and `steamapps` inside it).
- Adds that folder to `config\libraryfolders.vdf` in Steam's install folder (found
  from the registry, normally `C:\Program Files (x86)\Steam`). Existing libraries,
  their app lists and every other byte of the file are kept; the new entry is
  inserted, never re-serialised. A timestamped backup,
  `libraryfolders.vdf.gaming-pc-<time>.bak`, is made first and the new file is written through a
  temp file and a rename. If Steam has never run, the file is created with Steam's own folder
  as library 0 and the games folder as library 1.
- Does nothing when the folder is already listed.
- Does nothing, with a warning, when Steam is running (it rewrites the file from
  memory when it exits, which would drop the entry), when `G:` is missing, when Steam
  is not installed, or when the file does not parse. None of those fail the deploy.

**What it cannot do:** make `G:\SteamLibrary` Steam's **default** install location.
Steam keeps no setting a playbook can safely write for that: it asks, per game, which
library to install to. **What the owner does once**, in Steam: Settings > Storage, open the
drive dropdown, select `G:\SteamLibrary`, then the "..." menu > **Make Default**.
Or pick `G:` in the install dialog each time.

### The drive health collector sees the member drives

The two pool members stay NVMe physical disks (Storage Spaces changes the logical
disk, not the bus), so [`drive-health.ps1`](src/drive-health.ps1) / smartctl reads
all three NVMe drives individually after the pool exists, and the Hardware health
dashboard shows each one. This is exactly what the BIOS RAID hid. The collector is not
changed by this work.

## Metrics and sensors

The machine's sensors and frame rate go to the cluster's VictoriaMetrics, so the
Gaming PC dashboard in Grafana can show temperatures getting hot before they
become a problem, next to the FPS and the game that was running.

| Hardware | What it is                                                  |
| -------- | ----------------------------------------------------------- |
| CPU      | AMD Ryzen 9 9950X3D (Tjmax 95 C)                            |
| Board    | ASUS ROG Crosshair X670E Hero                               |
| GPU      | NVIDIA GeForce RTX 5090 (`src/config.json`, rated for 90 C) |

Recorded here because LibreHardwareMonitor and the temperature thresholds depend
on them.

### What runs on the PC

[`src/monitoring.ps1`](src/monitoring.ps1) installs and converges the three things below, plus the
[drive health task](#drive-health).
The deploy task `Install and configure the metrics exporters` runs it, and its
last line (`RESULT changed=N warnings=N failures=N`) is what the task reads.
Everything is pinned to an exact version and SHA-256 (the digest GitHub publishes
for the release asset), so a deploy installs exactly those bits. To bump one, edit
the version, URL and hash at the top of the script.

| Piece                                                                                                                                          | Gives                                                                                                                                                                                                                                                                                                                                                                                   | Cost and risk                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **windows_exporter** 0.32.1, port 9182, collectors `cpu,gpu,memory,textfile`                                                                   | GPU temperature, fan, power, clocks, utilisation and VRAM, CPU load and clocks, memory, and the FPS file below                                                                                                                                                                                                                                                                          | User-mode Windows service, no kernel driver. The GPU sensors come from the Windows graphics kernel, the same source Task Manager uses.                                                                 |
| **PresentMon** 2.6.0 console, started at boot by the `Gaming-PC-FPS` task as SYSTEM, wrapped by [`src/fps-exporter.ps1`](src/fps-exporter.ps1) | Frame times through event tracing (ETW), summarised by [`src/fps-summary.ps1`](src/fps-summary.ps1) every 30 s into `C:\ProgramData\gaming-pc\monitoring\textfile\gaming-pc-fps.prom`: `gaming_pc_fps_average`, `gaming_pc_fps_1pct_low`, `gaming_pc_frametime_p99_milliseconds`, `gaming_pc_frametime_max_milliseconds`, `gaming_pc_frames_total` and `gaming_pc_active_app_info{app}` | It does not inject into or hook any game. The file is empty when no game is running, so the series disappear instead of freezing. See [Which application is the game](#which-application-is-the-game). |
| **OhmGraphite** 0.38.0, port 4445, Prometheus pull mode                                                                                        | CPU temperature only (`ohm_cpu_celsius`, plus package power and clocks)                                                                                                                                                                                                                                                                                                                 | A second reader of the same LibreHardwareMonitor stack FanControl already runs, through the PawnIO driver FanControl installs. It adds no driver.                                                      |

#### Which application is the game

PresentMon reports every process that presents frames, and background apps such as
`msedgewebview2.exe` and `logioptionsplus_agent.exe` present 72 fps all day. The summariser
therefore names an application as the current one only when its process runs from a game
library. When a game is missing from the dashboard's **Game** filter, work through these four
questions in order; each has a different cause and a different fix.

1. **Historical labels.** The **Game** filter is `label_values` of `gaming_pc_fps_average` over
   the dashboard's selected time range, so it lists every `app` written in that range. Windows
   recorded before this change name background apps and show in the list while they fall inside
   the range; only new windows follow the rules below.
2. **Path resolution.** PresentMon's `ProcessID` column is resolved to an executable path with
   `Win32_Process.ExecutablePath`, which is meant to answer for protected processes when run as
   SYSTEM. The ordinary-user Windows check does not prove the SYSTEM lookup, and one deployed game
   session proves it only for that game, not for protected processes in general (a protected
   process whose lookup fails is simply not a game).
   PresentMon must write the `ProcessID` column; the summariser stops with an error in
   `fps-exporter.log` and PresentMon restarts when it does not.
   The answer is cached per process id and application name for one 30 s window, so a lookup
   that failed is tried again in the next window. A failed lookup counts as not a game.
3. **Frame eligibility.** A process counts when its executable is inside a game library: every
   Steam library in `libraryfolders.vdf` (its `steamapps\common` folder, read with the parser
   in [`src/vdf.ps1`](src/vdf.ps1) that `steam-library.ps1` also uses), the games drive
   `G:\`, and the Ubisoft Connect, Xbox app (`XboxGames`), Epic and GOG folders. Roots are
   re-read at most once a minute. A file that is missing or half-written leaves Steam's own
   library, the fixed roots and the libraries found last time. `$FpsIgnoredApplications` still
   applies first and holds `DSX.exe` and `wallpaper64.exe`, which Steam installs into a library.
   Among eligible processes the one with the most frames in the window is named, if it ran at
   15 fps or more. A game installed elsewhere is never named; add its folder to
   `Get-FpsGameRoots` in [`src/fps-summary.ps1`](src/fps-summary.ps1).
4. **Capture failures.** A game in a library that still never appears is not settled by its
   folder alone. Check that its path resolves (step 2), that it ran at 15 fps or more and
   presented the most frames in a window, and `fps-exporter.log`. Only then suspect PresentMon
   not seeing its frames (PresentMon issue 573 above).

[`tests/windows-game-lookup.check.ps1`](tests/windows-game-lookup.check.ps1) checks steps 2
and 3 on a disposable Windows machine, as an ordinary user, through the real summariser. It
is not part of `yarn nx test gaming-pc`.

Where things live: `C:\Program Files\windows_exporter`, `C:\Program Files\OhmGraphite`,
`C:\Program Files\smartmontools` and `C:\ProgramData\gaming-pc\monitoring` (PresentMon,
the FPS and drive health scripts, the textfile directory and `fps-exporter.log`). The monitoring directory is locked to
administrators, because a SYSTEM task runs the scripts in it and windows_exporter
reads its textfile directory. The scripts are copied there out of the deploy's own copy
of `src/`, which the next deploy clears.

### Drive health

The Hardware health dashboard (`deployments/base/grafana/dashboards/hardware-health.json`)
shows this machine next to the Proxmox host and the NAS, under the same `Machine` filter
(`gaming-pc`) and with the same OK and WATCH status logic. windows_exporter has no SMART or
disk health data, so this is its own piece. What it can show depends on how the drives
are exposed to Windows:

- **Drives exposed directly:** each NVMe drive's wear, spare capacity, media errors,
  temperature, power-on age and data written, read with smartctl.
- **Drives combined into an array in the BIOS (AMD RAID), which is this machine:** Windows
  reports one disk, `AMD-RAID Array 1` (`Get-PhysicalDisk`: BusType RAID, MediaType SSD), and
  `smartctl --scan` lists only `scsi` devices (the array and a USB stick), no NVMe one.
  smartctl cannot read per-drive SMART through the AMD RAID driver, so the dashboard shows
  the array's health (Healthy, Warning, Unhealthy, Unknown), its size and the free space of
  the fixed volumes. A drive wearing out is not visible until the array degrades. Finding no
  NVMe device is normal and not an error.

The pieces:

- **smartctl** (`smartmontools.smartmontools`, installed by [`src/software.ps1`](src/software.ps1)
  from winget like the other machine-wide packages).
- **`Gaming-PC-DriveHealth`**, a scheduled task registered by `monitoring.ps1`. It runs as
  SYSTEM at boot and every 5 minutes, at BelowNormal priority, with a 2 minute limit. Each run
  is [`src/drive-health.ps1`](src/drive-health.ps1): `smartctl --scan`, then one
  `smartctl --all` per NVMe drive (none behind AMD RAID), then `Get-PhysicalDisk` and
  `Get-Volume` for the array and the volumes. [`src/drive-health-metrics.ps1`](src/drive-health-metrics.ps1)
  turns the output into Prometheus text, which is written atomically to
  `C:\ProgramData\gaming-pc\monitoring\textfile\gaming-pc-drive-health.prom`. windows_exporter
  already serves that directory, so there is no new port, firewall rule or scrape config.
- **The series are the pve host's, not new ones.** `nvme_smart_*`, `nvme_capacity_bytes` and
  `nvme_health_collect_ok` with the labels `host` (`gaming-pc`), `device` (`nvme0`), `model` and
  `serial`, exactly as [`apps/pve`](../pve/README.md) pushes them, so no dashboard panel has a
  query of its own for this machine. vmagent adds `job="gaming-pc"`, which is how the alert rules
  tell the two apart: the `pve` rules exclude that job and the
  [`gaming-pc-drives`](../../deployments/base/alerting/README.md#gaming-pc) rules read only it.
  The staleness signal is `gaming_pc_drive_health_timestamp_seconds`, not `nvme_health_push_timestamp_seconds`,
  so the Proxmox heartbeat alert is not satisfied by this machine.
- **The array and the volumes, in the same file.** `gaming_pc_array_health_status` (0 Healthy,
  1 Warning, 2 Unhealthy, 3 Unknown, from `HealthStatus`), `gaming_pc_array_operational_status_info`
  (one series per `OperationalStatus`), `gaming_pc_array_size_bytes` and `gaming_pc_array_collect_ok`,
  labelled `host` and `array` (the disk's name; USB sticks and cards are left out, the serial number
  is never read), and `gaming_pc_volume_size_bytes` and `gaming_pc_volume_free_bytes` per fixed
  volume (`volume` such as `C:`, `role` `system` or `data`). The dashboard shows the array as a row
  of the drive table (Status, plus an `Array health` column that says Healthy, Warning, Unhealthy
  or Unknown), and the volumes in `Gaming PC volumes used`. The alerts are
  `GamingPCArrayDegraded`, `GamingPCArrayUnhealthy`, `GamingPCArrayHealthSourceFailing` and
  `GamingPCVolumeFreeSpace*`, see the [alerting README](../../deployments/base/alerting/README.md#gaming-pc).
- **Options to see the drives themselves, not implemented.** AMD RAIDXpert2 (AMD's own RAID tool)
  may report member drive state, but it is a separate tool with no stable machine-readable output
  that this task could scrape. Exposing the drives to Windows directly (switching the BIOS from
  RAID to AHCI/NVMe mode) lets smartctl read each one, which this task already handles, but it
  destroys the array: it is a rebuild and restore, not a setting to flip.
- **Only NVMe drives in the per-drive path.** A SATA SSD or hard disk has no standard wear or spare field in
  smartctl's JSON (each vendor names its own attribute), so it is left out instead of guessed at.
  The Hardware health `Gaps` panel says so.
- **Gameplay cost.** One NVMe SMART log read per drive every 5 minutes, which is a single
  admin command to the controller. That is not the continuous storage polling that
  LibreHardwareMonitor does and that OhmGraphite keeps switched off below. If a hitch ever lines up
  with the 5 minute mark, lengthen the interval in `Install-DriveHealth`.
- **A failed read is data, not a missing file.** A drive smartctl cannot read, or a smartctl that
  cannot run, becomes `nvme_health_collect_ok 0` (device `scan` for the latter) and the file is still
  replaced, so old values are never served as current. `GamingPCNvmeHealthSourceFailing` fires on it.
  Likewise `Get-PhysicalDisk` or `Get-Volume` failing becomes `gaming_pc_array_collect_ok 0`
  (`GamingPCArrayHealthSourceFailing`).
- **The PC is often off.** The series only exist while it is on, and the dashboard reads them
  through a 15 minute window, so its rows empty out 15 minutes after shutdown. No alert fires for that. If the task stops writing while the PC is on, `GamingPCDriveHealthStale` fires after the file is 20 minutes old.

Checks on the first deploy: the deploy prints a warning when `smartctl.exe` is missing or when
windows_exporter does not answer with `gaming_pc_array_health_status` after the task's first run. By hand:

```powershell
Get-PhysicalDisk | Format-Table FriendlyName, HealthStatus, OperationalStatus, BusType, MediaType, Size
& "$env:ProgramFiles\smartmontools\bin\smartctl.exe" --scan --json
& "$env:ProgramFiles\smartmontools\bin\smartctl.exe" --all /dev/nvme0
Get-ScheduledTaskInfo -TaskName Gaming-PC-DriveHealth
pwsh -NoProfile -File C:\ProgramData\gaming-pc\monitoring\drive-health.ps1 -Print
```

After changing the collector, run `yarn nx deploy gaming-pc`, run the collector with `-Print` as above and check
that `gaming_pc_array_health_status` appears, then open the Hardware health dashboard and pick
`gaming-pc` in `Machine`.

### Why these, and what each is not

- **FanControl is not replaced and not read.** It has no export path (no API, log
  or shared memory, and its plugin API only injects sensors into it), so the CPU
  temperature needs a second reader. OhmGraphite is scoped to the CPU class only:
  the GPU, motherboard (Super I/O and embedded controller), storage, RAM, network,
  controller, PSU and battery classes are all switched off in its config, so
  LibreHardwareMonitor never opens them. The Super I/O and embedded controller are
  what FanControl is controlling fans through, and storage SMART reads are the
  classic in-game hitch, so none of them is polled. As a result **fan speeds other
  than the GPU's and motherboard temperatures are not exported.**
- **The GPU is read through the Windows graphics kernel, not NVAPI.** LibreHardwareMonitor
  issue 598 ties NVAPI GPU polling to in-game stutter on an RTX 3090, and FanControl
  already polls the card at 1 Hz, so a second NVAPI reader is the one to avoid.
- **RTSS and Afterburner are not used for FPS.** They hook into the game process,
  and games with an anti-cheat have been reported to block or flag them. PresentMon
  only traces ETW events.
- **No hotspot or 12V-2x6 connector temperature.** NVIDIA does not expose the
  hotspot on Blackwell, and a standard RTX 5090 has no connector sensor. The
  connector can run hotter than the core reads, so the GPU temperature alerts
  protect the core and the fans, not the connector.

### Gameplay cost

None of this has been measured on the machine yet. What is known:

- **The FPS summariser** costs a few microseconds of CPU per frame line: a split, a name
  check, a dictionary lookup of the cached game decision and a list append. Fed 500,000
  lines on a Linux x64 machine it took about 10 microseconds a line; an earlier run before
  the game decision existed gave about 6 on an Apple M-series Mac. Neither was measured on the
  gaming PC, so only the order of magnitude carries over. At 300 lines a second that is
  under 0.5% of one core. Both it and PresentMon run at below-normal priority.
- **windows_exporter** is scraped every 30 s. The `gpu` collector has no switch to
  skip its per-process counters, so each scrape reads all GPU engine and memory
  instances; vmagent drops the per-process series, which saves storage but not
  that work. The same data feeds Task Manager.
- **Always-on ETW tracing** has no independent benchmark. Intel's 2.6.0 notes claim
  78% less CPU than 2.5, with no absolute figure.
- **OhmGraphite** only reads sensors when scraped (30 s), CPU class only.

Measure before trusting it, with PresentMon capturing frame times from a built-in
game benchmark or a fixed route, three runs per arm, alternating the order:

1. Everything stopped: `Stop-ScheduledTask Gaming-PC-FPS`, then `Stop-Service windows_exporter, OhmGraphite`.
2. `windows_exporter` only.
3. Everything running.

```powershell
.\PresentMon-2.6.0-x64.exe --process_name <game>.exe --timed 300 --delay 20 --terminate_after_timed --no_console_stats --output_file C:\temp\run.csv
```

Compare the 99.9th percentile frame time, the maximum and the count of frames
over twice the median, not the average FPS: a periodic sensor hitch hardly moves
the average. If the hitches land at multiples of the scrape interval, the scrape
is the cause. PresentMon is itself an ETW observer in every arm, so the first arm
cannot isolate the always-on tracing cost; use the game's own benchmark summary
for that comparison.

### Anti-cheat

- **windows_exporter** and **PresentMon** load no kernel driver and do not touch the
  game process. PresentMon issue 573 shows an anti-cheat (EA AntiCheat) can refuse
  a _new_ ETW trace session once it is running, which is why the capture starts at
  boot, before any game. If the task is restarted while such a game is open, the
  new session can be refused and FPS is simply missing for that game.
- **OhmGraphite** only listens on 4445 when its config says `type` is `prometheus`;
  without that key it defaults to Graphite push and the service runs with the port
  closed. `tests/ohmgraphite-config.test.ps1` pins the generated config.
- **OhmGraphite** uses PawnIO, which FanControl has already put on the machine.
  FACEIT was reported to block PawnIO and FanControl's README says that was fixed
  in PawnIO 2.1.0. If a game ever complains about FanControl, stop the
  `OhmGraphite` service the same way.

### Checks on the first deploy

`monitoring.ps1` turns these into warnings in the deploy output, and none of them
fails the deploy:

- `windows_exporter` must report `windows_gpu_temperature_celsius` for the RTX 5090
  from a service account. This is unverified on this card: the collector's author
  tested a GTX 1070. If it is missing, fall back to `nvidia_gpu_exporter`.
- `OhmGraphite` must report `ohm_cpu_celsius`. If it does not, check the PawnIO
  driver (`HKLM:\SYSTEM\CurrentControlSet\Services\PawnIO`) and
  `C:\Program Files\OhmGraphite\OhmGraphite.log`.
- PresentMon accepts `--no_track_display --no_track_gpu --no_track_input`
  together (documented, not yet run) and writes `Application`, `ProcessID` and
  `MsBetweenPresents` columns. The summariser needs all three: without `ProcessID` it
  cannot tell which program presented and stops with an error that `fps-exporter.log`
  records, then PresentMon restarts. The log also holds PresentMon's own messages.
- vmagent's scrapes arrive from the cluster node's address. The firewall rules
  allow only `k8s/ip`; if the cluster's network does not source-NAT pod traffic,
  the scrape is blocked and the rules need the pod network instead.

Two checks are not deploy warnings. Run them yourself:

1. Before the deploy, on a disposable Windows machine as an ordinary user, run
   [`tests/windows-game-lookup.check.ps1`](tests/windows-game-lookup.check.ps1). It checks the
   CIM path lookup, library discovery and the file the summariser writes. It does not run as
   SYSTEM and does not touch the gaming PC.
2. After the deploy, play a game from a library and confirm it appears in the dashboard's
   **Game** filter. That confirms the lookup for that game only; it does not show that the
   SYSTEM task can read protected processes in general. See
   [Which application is the game](#which-application-is-the-game).

### Cluster side

- **Scrape job.** [`deployments/production/metrics/gaming-pc-scrape.yaml`](../../deployments/production/metrics/gaming-pc-scrape.yaml)
  adds a `gaming-pc` job (30 s, one target per exporter, labelled `exporter`) to
  vmagent in production. The PC's address comes from the `gaming-pc` sealed secret
  (key `ip`, from 1Password `gaming-pc/ip`) through the `GAMING_PC_IP` environment
  variable, so no address is committed. The secret is optional: until it exists
  vmagent skips these two targets and keeps running every other job.
- **Seal the secret** (once, as the captain, signed in to 1Password). `gaming-pc/ip` is
  in the sealed list of `packages/configuration-1password`.
  If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault,
  run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

  ```bash
  OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
  ```

  This reseals every secret in the list. It writes
  `infrastructure/production/secrets/gaming-pc-sealed.yaml` and adds it to that directory's
  `kustomization.yaml`. Commit the new file and the kustomization change.

  Restart vmagent (recreate the pod) after the secret lands:
  vmagent expands `%{GAMING_PC_IP}` from its environment at startup, and the secret
  reference is optional, so a pod started before the secret existed has no variable
  and skips both gaming-pc targets.

- **Firewall.** `deploy.yml` opens ports 9182 and 4445 on the Private profile to
  `k8s/ip` only, read from 1Password by `scripts/deploy.ts`.
- **Dashboard and alerts.** The `Gaming PC` dashboard is
  [`deployments/base/grafana/dashboards/gaming-pc.json`](../../deployments/base/grafana/dashboards/gaming-pc.json).
  Pick a game in the **Game** filter to see its FPS, frame time, temperatures, GPU power and
  GPU utilisation over time, only for the periods it was the current application, so you can
  compare a session before and after a settings change.
  The thermal and drive health alert rules are in the alerting
  [README](../../deployments/base/alerting/README.md#gaming-pc). The PC is often
  off, so nothing alerts on it being down, and `TargetDown` skips the `gaming-pc` job.

### Tests

`yarn nx test gaming-pc` runs [`tests/fps-summary.test.ps1`](tests/fps-summary.test.ps1)
(the summariser, with a fake clock and no PresentMon; needs `pwsh`),
[`tests/ohmgraphite-config.test.ps1`](tests/ohmgraphite-config.test.ps1) (the generated
OhmGraphite config; needs `pwsh`),
[`tests/drive-health.test.ps1`](tests/drive-health.test.ps1) (the drive health metrics from
`smartctl --json` fixtures in [`tests/fixtures/smartctl`](tests/fixtures/smartctl), the array and
volumes from [`tests/fixtures/storage`](tests/fixtures/storage), and the whole script against a
stand-in smartctl, including the AMD RAID case of two `scsi` scan entries; needs `pwsh`),
[`tests/storage.test.ps1`](tests/storage.test.ps1) (the games drive decisions against fake Storage
cmdlets from [`tests/helpers`](tests/helpers): the safe no-ops, the existing pool, the wipe opt-in and
`-WhatIf`; no real disk is touched; needs `pwsh`),
[`tests/steam-library.test.ps1`](tests/steam-library.test.ps1) (the `libraryfolders.vdf` edit and
backup, in a temp folder; needs `pwsh`),
[`tests/nut-client.test.ps1`](tests/nut-client.test.ps1) (the WinNUT-Client step against
stand-ins, see [NUT UPS monitoring](#nut-ups-monitoring); needs `pwsh` and `ansible-playbook`, and
refuses to run on Windows) and the `vmalert-tool` tests for the alert rules in
[`tests/gaming-pc-rules.test.yaml`](tests/gaming-pc-rules.test.yaml) (needs Docker
and `yq`). All run in the pull request checks.

## Windows settings the deploy applies

| Setting                                    | How                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Auto-hide the taskbar                      | `StuckRects3` byte 8, Explorer restarted only when it changed                                                             |
| Auto-update Windows and Microsoft software | `AllowMUUpdateService`, installs at 03:00 daily                                                                           |
| Updates restart only late at night         | Active hours pinned to 08:00-01:00                                                                                        |
| Microsoft Store apps auto-update           | `WindowsStore\AutoDownload`                                                                                               |
| Hibernation off                            | `powercfg /hibernate off`                                                                                                 |
| Sleep off                                  | `standby-timeout` 0 on AC and DC                                                                                          |
| Automatic sign-in, including after wake    | `AutoAdminLogon`, plus no password required on wake                                                                       |
| Wake-on-LAN                                | Magic packet only, armed with `powercfg /deviceenablewake`; the device power-down checkbox is left at the Windows default |
| OS notifications off                       | `ToastEnabled`, notification centre and toast policies                                                                    |
| Dia cannot be relaunched by a push         | `LetAppsRunInBackground_ForceDenyTheseApps` machine policy, see [Dia stays closed](#dia-stays-closed)                     |
| Dark mode                                  | `AppsUseLightTheme` / `SystemUsesLightTheme`                                                                              |
| All desktop icons hidden                   | `HideIcons`                                                                                                               |
| Taskbar widgets off                        | `Dsh\AllowNewsAndInterests` policy                                                                                        |
| UAC off                                    | `EnableLUA`, `ConsentPromptBehaviorAdmin`, `PromptOnSecureDesktop`                                                        |
| Zed as the default text and code editor    | `DefaultAssociationsConfiguration` policy, 139 file types                                                                 |
| Xbox Game Bar off                          | `GameDVR_Enabled`, `AppCaptureEnabled`, plus the `AllowGameDVR` machine policy                                            |
| Auto HDR on                                | `AutoHDREnable=1` merged into the `DirectXUserGlobalSettings` string, preserving any other keys already in it             |
| WiFi off                                   | `Disable-NetAdapter` on adapters with `MediaType -eq 'Native 802.11'` - this machine is wired-only                        |

**Disabling WiFi assumes the deploy itself connects over the wired adapter**,
confirmed against `gaming-pc/ip` before this was added. Disabling the wrong
adapter would sever the deploy's own SSH connection mid-run. If this machine
is ever moved to WiFi, remove this task before the next deploy rather than
after it fails partway through.

Four of these need something the ticket did not ask for, or do not take effect
the moment the deploy finishes:

- **Auto sign-in additionally clears `DevicePasswordLessBuildVersion`.** Windows
  11 ships with passwordless sign-in for Microsoft accounts on, and while it is
  on, Winlogon ignores the automatic sign-in password and stops at the sign-in
  screen anyway.
  Auto-login does not work without this.
- **Disabling hibernation is what makes Wake-on-LAN work from a full
  shutdown.** Fast Startup is built on hibernation, and it leaves the NIC in a
  state that ignores magic packets. Turning hibernation off disables both.
- **`EnableLUA=0` only takes effect after a reboot.** The other two UAC values
  suppress the consent prompt in the meantime.
- **Zed becomes the default at the next sign-in, not immediately.** Windows
  evaluates `DefaultAssociationsConfiguration` when a user logs on. The file
  itself is [`src/default-associations.xml`](src/default-associations.xml),
  generated from the associations Zed's own installer registers, so the list
  tracks what Zed actually claims to handle rather than a hand-picked guess.

### Dia stays closed

Dia is not part of this deploy. Its package manifest declares a push COM server.
When Dia's backend sends a Windows Push Notification Service (WNS) raw
notification while Dia is closed, Windows starts
`Dia.exe ----WindowsAppRuntimePushServer: -Embedding` through the DCOM launcher.
The full browser then opens over the desktop, on top of the animated background
this couch PC shows when no game is running.

Turning toasts off does not stop this, because a raw notification has no UI. The
deploy denies background activity for Dia's package family name instead, with the
`LetAppsRunInBackground_ForceDenyTheseApps` machine policy. Other apps keep their
pushes, including the Xbox app. The policy is machine scope and keyed by package
family name, so it writes no per-user hive.

**This is unverified, and the confidence is medium-low.** Microsoft documents
background access as the control for
[raw notification background tasks](https://learn.microsoft.com/en-us/windows/apps/develop/notifications/push-notifications/raw-notification-overview)
and
[enterprise background activity](https://learn.microsoft.com/en-us/windows/application-management/enterprise-background-activity-controls).
The Windows App SDK push design says it runs on the same background
infrastructure and follows enterprise policies. Nothing documents the control for
a full-trust app like Dia, though. One
[Microsoft Q&A thread](https://learn.microsoft.com/en-us/answers/questions/5955952/can-a-packaged-with-external-location-winui-2-c-wi)
reports a packaged desktop app whose push COM server still started while
background access was denied.

To test it, close Dia and wait for a push. Event 1010 for Dia in the
`Microsoft-Windows-PushNotification-Platform/Operational` log shows the push
arrived. Event 2033 ("A raw notification has activated a background task") and a
new `Dia.exe ----WindowsAppRuntimePushServer: -Embedding` process after it mean
the block did not work.

**Fallback, not applied:** the `NoCloudApplicationNotification` machine policy
turns off the connection between Windows and WNS, so no app receives a push.
[Microsoft documents it](https://learn.microsoft.com/en-us/windows/client-management/mdm/policy-csp-notifications)
as device scope, covering raw notifications, with no restart needed. It could also
stop the Xbox app's invites, party and message alerts, Armoury Crate, and pushes
sent from another device such as a remote install. Replace the Dia task in
[`scripts/deploy.yml`](scripts/deploy.yml) with this one only if the Dia-only
block fails:

```yaml
- name: Turn off WNS push so a closed app cannot be relaunched by a raw notification
  win_regedit:
    path: HKLM:\SOFTWARE\Policies\Microsoft\Windows\CurrentVersion\PushNotifications
    name: NoCloudApplicationNotification
    data: 1
    type: dword
  become: yes
  become_method: runas
  vars:
    ansible_become_user: "{{ ansible_user }}"
    ansible_become_password: "{{ windows_password }}"
```

### The auto-login password

It comes from 1Password (`gaming-pc/password`), reaches the playbook as the
`windows_password` play variable, and the task that writes it sets `no_log` so
it stays out of Ansible's output. It is never committed.

The deploy stores it on the machine as the LSA secret `DefaultPassword`
([`ansible.windows.win_auto_logon`](https://docs.ansible.com/ansible/latest/collections/ansible/windows/win_auto_logon_module.html)),
not as a registry value, and removes the `DefaultPassword` registry value that
earlier deploys wrote. Anyone with administrative access to the machine can still
read the secret back.

## Targets

| Target       | What it does                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `pre-deploy` | Prepares both ends of a deploy: installs the Mac-side Ansible prerequisites, and prints and verifies the Windows-side ones. See above. |
| `deploy`     | Runs [`scripts/deploy.yml`](scripts/deploy.yml) against the machine over SSH.                                                          |
| `publish`    | Packages `src/` as a GitHub Release for the machine's own self-update task. Unrelated to deploying; see [below](#the-publish-target).  |
| `test`       | Runs the FPS summariser tests and the thermal alert rule tests, no machine needed. See [Tests](#tests).                                |

`deploy` is deliberately excluded from `yarn deploy/all`; the exclusion list
lives on that script in the root `package.json`, and the rule behind it is
written up under [Deploy exclusions](../../README.md#deploy-exclusions). This
machine is on the list because setting it up is a deliberate one-at-a-time
action rather than a fleet deploy, and it fails the whole fan-out whenever the
PC is off, asleep, or unreachable.

`deploy` also pins its own `dependsOn` rather than inheriting the `nx.json`
default, which ends in `publish`. This is the only project with both targets, so
inheriting it would cut a GitHub Release on every deploy. `provision`, the name
this target had before, carried no such dependency, and the behaviour is
unchanged.

## Why SSH rather than WinRM

Deploying over WinRM required downloading and running
`ConfigureRemotingForAnsible.ps1` from the internet on every fresh machine,
which set up a self-signed certificate, an HTTPS listener on port 5986, and a
firewall rule. The OpenSSH server is already part of Windows, so the
prerequisite is now four built-in commands and the machine ends up
with one SSH implementation instead of two.

Running Ansible _on_ the gaming PC was evaluated and rejected: Ansible cannot
run on Windows as a control node, so every local option needs WSL, which costs a
reboot - and WSL2 additionally needs hardware virtualization enabled in UEFI,
which no script can do. Neither delivers one-command setup on a fresh machine.

## Deploying `src/` scripts to the machine

A deploy runs the scripts from the checkout you start it from, so a merged fix in
`src/` takes effect on the next deploy. The deploy never downloads this app's
[release](#the-publish-target). Three folders on the PC make that so:

- **`C:\Users\<user>\developer\tools-deploy-<time>`** is this deploy's own copy of `src/`,
  and every later step runs its script from there (`gaming_pc_scripts_dir` in
  `scripts/deploy.yml`). Nothing else writes to it. Each deploy makes a new one, so two
  deploys that run at the same time each run their own checkout. A deploy deletes the copies
  that are more than a week old. It knows them by the exact form of that name, such as
  `tools-deploy-20261228-181500-123456`, and leaves any other folder alone.
- **`C:\Users\<user>\developer\tools`** holds what runs outside a deploy: the nightly
  self-update, `Start-DXL` and the scripts to run by hand. DXL and `gsync.exe` are there
  too.
- **`C:\Users\<user>\developer\tools-dxl-launch`** holds what
  [starts DXL after a deploy](#how-dxl-starts-after-an-update), in a folder for each version
  of those three scripts.

`Replace the scripts in developer/tools and update the NVIDIA driver and DXL` runs
`src/deploy-update.ps1`, which changes the second folder while it holds the
[update lock](#the-nightly-self-update):

1. It adds the scripts that the scheduled tasks need and that are not there yet, and never
   overwrites one. Then it runs `install.ps1`, which registers three tasks:
   `Update-Gaming-PC`, `Start-DXL`, and `Start-DXL-After-Deploy-<version>`, which only a deploy
   starts.
   A task that already has the right settings is left alone. One that differs is replaced and
   never removed first, so a registration that fails leaves the earlier task in place. Windows
   can also give no error and still not register a task. So the script reads each one back, and
   stops here when the task is missing or one of its settings is not right, such as a midnight
   task that is disabled.
2. It saves the earlier scripts, then makes `developer\tools` hold exactly the scripts of the
   checkout. Each script is renamed into place, so a task that starts meanwhile never reads
   half of one. It keeps `dxl` and `gsync.exe`, which are not from `src/`, and deletes the
   last driver download.
3. It runs `run.ps1`, which updates the NVIDIA driver and DXL. Before `dxl.ps1` replaces DXL,
   it stops the DXL in `developer\tools`, but no DXL in another folder. If it cannot, it leaves
   DXL as it was and the deploy fails. (A nightly self-update does what the `dxl.ps1` of the
   latest release does. An older one stops every DXL, and replaces DXL also when that failed.)
   Afterwards it asks for
   [a start of DXL](#how-dxl-starts-after-an-update) and does not wait for it.

Ansible reports the step as changed only when it wrote or deleted a script, changed a task,
or did not find both the driver and DXL up to date.

If the step fails, the script prints a `FAILED` line with the reason and the deploy stops.
What `developer\tools` holds then depends on where it stopped:

- **Before the second part:** the earlier scripts are as they were, except that
  `update-self.ps1` and `start-dxl.ps1` of
  [an earlier version](#the-first-deploy-over-an-earlier-version) can be gone. Each one goes
  only when its task does not need it any more. Scripts that were missing can have been added,
  and the tasks can be the new ones.
- **In the second part:** every earlier script is put back. Scripts that only the checkout has
  can stay. The tasks run the ones they need, and nothing runs the others.
- **In the third part:** the new scripts and tasks stay.

The steps before this one are done and stay done: the Windows settings, storage, software and
the download of `gsync.exe`.

### How DXL starts after an update

The update runs without a desktop, so it asks Windows to start DXL in the signed-in user's
session: a deploy through `Start-DXL-After-Deploy-<version>`, the nightly self-update through
`Start-DXL`. Windows can begin that start later, also when the next update is already running.
`launch-dxl.ps1`, which these tasks run, therefore takes the
[update lock](#the-nightly-self-update) itself. It waits for up to 12 hours until no update
runs, starts DXL if it does not run yet, and gives the lock back when it has minimized the
window. A sign-in during an update waits in the same way, with an open PowerShell window that
says so.

The deploy can therefore report success before DXL is back. What the start did is in the
`log.txt` beside the `launch-dxl.ps1` that ran. If DXL did not start, for example because
nobody was signed in, it starts at the next sign-in.

By the time Windows begins the start, a deploy of another checkout can have run. So a deploy
keeps `launch-dxl.ps1` and the two scripts that it loads in `developer\tools-dxl-launch`, and
registers a task that runs them there. The folder and the task have the same name, made from
the contents of the three scripts. A deploy adds a folder and a task only when one of the three
has changed, and never changes or deletes the earlier ones, because a start can still need
them. They are a few kilobytes each.

### The nightly self-update

`Update-Gaming-PC` runs `nightly-update.ps1` every day at midnight. If the PC was off then,
Windows runs it after the PC starts. It downloads the latest release, installs every script in
it over the ones in `developer\tools`, and then runs that release's `run.ps1`. After a deploy
from a commit that is newer than the latest release, the next nightly run therefore puts the
release's scripts back until the [publish](#the-publish-target) of that commit finishes.

Each script is copied next to the old one and then renamed over it. If the nightly run is ended
halfway, every script in use is therefore still whole. For the case that the power fails, the
copy is also written through to the disk before the rename, because Windows can otherwise keep
the new name and lose the contents. If a copy or rename fails, the nightly run logs it and stops
before `run.ps1`. The next night installs the whole release again.

A nightly run can start in the middle of a deploy. The other steps do not change, because
their scripts are in the deploy's own copy. `deploy-update.ps1` and `nightly-update.ps1` do
change the same things, so each one holds a lock from start to end (`src/update-lock.ps1`,
the file `developer\tools\update.lock`). A start of DXL takes it too. The one that finds the
lock taken waits. It never stops the other one, which can be installing a driver.

- **A deploy waits for up to 30 minutes**, then stops with a message before it changes a
  script, a task, the driver or DXL. Run it again when the nightly self-update has ended.
- **A nightly run waits for up to 12 hours**, because nothing else starts it that night. When
  the deploy ends, it installs the latest release as on any other night. If the deploy still
  runs after 12 hours, it logs that and the next midnight is the next try.

If Windows does not answer when either one asks which tasks and processes run, it stops with an
error and does not assume that nothing runs.

The latest release can be older than the lock. It then has no `nightly-update.ps1`,
`update-lock.ps1` or `launch-dxl.ps1`, so it leaves these three in place, and the next nightly
run and the next start of DXL still take the lock. Keep the lock, the install and the start of
DXL in those files: an older release replaces every other script.

#### The first deploy over an earlier version

In an earlier version, `Update-Gaming-PC` runs `update-self.ps1` and `Start-DXL` runs
`start-dxl.ps1`, which do not take the lock. The first deploy of this version can meet either:

- **It is running when the deploy starts.** The deploy stops and changes nothing.
- **It starts during the deploy.** The deploy registers the new `Update-Gaming-PC`, deletes
  `update-self.ps1` and looks again. Then it does the same with `Start-DXL` and
  `start-dxl.ps1`. If one of the two scripts has started by then, the deploy stops before it
  replaces a script or updates the driver or DXL.
- **Windows starts it later still.** Windows holds a nightly run that the PC missed back for
  about 10 minutes. By then its script is gone, so it ends without doing anything.

When the deploy stops, it says to run it again when that has finished.

If it stopped because of `update-self.ps1`, or because Windows did not register a task,
`Start-DXL` can still run the earlier `start-dxl.ps1`. DXL then starts at a sign-in as it did
before the deploy, without the lock, until you run the deploy again or until the next nightly run
of this version.

`Update-Gaming-PC` can still run `update-self.ps1` too, and midnight then starts that as before.
If you start `nightly-update.ps1` by hand while that is so, it stops before it changes anything,
because the two could run at the same time. Run the deploy again instead.

A nightly run of this version deletes each of the two scripts once Windows says that its task no
longer needs it: the task runs the new script, or there is no such task. If Windows does not
answer, the script stays. The nightly run also looks for a start of either one, and skips that
night if one runs. If `Start-DXL` still has the earlier script, the nightly run then finishes
that change, before it downloads the release:

1. It makes the action of `Start-DXL` that runs `start-dxl.ps1` run `launch-dxl.ps1`, and leaves
   everything else in that task as it is, also another action that only names `start-dxl.ps1`.
2. It deletes `start-dxl.ps1` and looks for it again. From then on, a start of DXL
   [waits for the lock](#how-dxl-starts-after-an-update) until the nightly run ends.

If Windows does not make the change, or `start-dxl.ps1` has started by then, the nightly run logs
why and stops. It has not changed the driver, DXL or another script then, and the next night
tries again. A sign-in at the very moment of the change can find no script. DXL then starts when
that night has updated it, or at the next sign-in.

If someone changed how that action runs `start-dxl.ps1`, the nightly run cannot tell what to
change. It then leaves the task as it is, logs that, and stops in the same way every night until
you run the deploy, which registers the task again.

The nightly run repairs no other change to these tasks. If someone added `update-self.ps1` to
`Update-Gaming-PC` again, run the deploy, which registers the task with its own action only.
Until then, the added action updates without the lock for as long as `update-self.ps1` is there.

A release from before the lock still has the two scripts. The nightly run installs them as
`update-self.ps1.retired` and `start-dxl.ps1.retired`, so an earlier start never finds them
again.

## Transport-sensitive tasks

The playbook now configures the same SSH service Ansible connects through, so
two tasks deserve care when editing:

- **`Copy sshd_config`** replaces the live SSH configuration mid-run. The
  playbook writes the authorized keys _before_ this task, and the deployed
  `src/sshd_config` moves administrators from the shared
  `administrators_authorized_keys` file to per-user `.ssh/authorized_keys`. A
  bad `sshd_config` will lock the deploy out of the machine.
- **`Restart SSH Service`** restarts the daemon Ansible is connected through.
  This is safe because Win32-OpenSSH does not terminate established sessions
  when the service restarts.

### Why that risk was accepted, and when it expires

The SSH transport and the four tasks that configure it were verified without
touching a real machine (syntax check, `--check --diff` against an unroutable
RFC 5737 address, and `ansible-doc` parameter checks), so the first real
deploy is also the first _runtime_ execution of those tasks. That was
accepted because a failure is recoverable rather than a lockout:

- The machine is physically accessible if a deploy breaks SSH.

Before changing the deploy transport further, exercise the playbook against a
throwaway Windows host first.

## The `publish` target

`yarn nx publish gaming-pc` packages the PowerShell scripts in `src/` as a
GitHub release, which the machine's own `Update-Gaming-PC` scheduled task
downloads each night to update itself. It is the machine's self-update path and is
not part of deploying: nothing in the `deploy` target invokes it or installs its
release, which is why `deploy` pins its own `dependsOn` above.
