# windows-dev

A Windows 11 development VM on `pve-next` with the RTX 5080 passed through: 32 cores
(CPU type `host`), 48 GiB of memory, a 400 GiB SSD-emulated system disk. Windows installs
itself from the Windows 11 and virtio-win ISOs that are already on the `nas-iso` storage.

**The VM exists and is running** on `pve-next` (VM 30000). It was built with 48 GiB of memory and 16 cores, and
ran with 32 GiB from 2026-12-14. Its configuration is 48 GiB and 32 cores since 2026-12-22; on `pve-next`,
`qm config 30000 --current` shows what the running VM has, and
[Changing a setting of the VM](#changing-a-setting-of-the-vm) says how a new value reaches it. The parts that were
never checked on the real host are listed in [Not verified](#not-verified).

The `nx` commands on this page read 1Password. If the terminal loads an
`OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
`unset OP_SERVICE_ACCOUNT_TOKEN` first.

## How it is built

It follows `resources/k8s`: Ansible prepares the host, Terraform (Telmate `proxmox`
provider, same pinned version, state in the shared bucket) defines the VM, Ansible sets up the guest.

| Step | Tool      | File                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---- | --------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Ansible   | [`pve-prepare.yml`](src/provision/pve-prepare.yml)       | Checks KVM on the host offers nested virtualization, checks the card is bound to `vfio-pci` in an IOMMU group of its own, creates the two PCI resource mappings, finds the two ISOs on `nas-iso`, builds the autounattend ISO, writes the volume ids for Terraform.                                                                                                                                                                                                                                                                                                                             |
| 2    | Terraform | [`provision.tf`](src/provision/provision.tf)             | Defines the VM: q35, OVMF with an EFI disk and TPM 2.0 state, VirtIO SCSI disk (discard, SSD emulation, I/O thread), virtio NIC, the three ISOs, the two GPU functions. The VM starts and Windows installs unattended.                                                                                                                                                                                                                                                                                                                                                                          |
| 2b   | Ansible   | [`press-boot-key.yml`](src/provision/press-boot-key.yml) | Right after the VM starts, presses a key on its console (`qm sendkey`) to answer the Windows ISO's "Press any key to boot from CD or DVD" prompt, so the install starts with nobody there.                                                                                                                                                                                                                                                                                                                                                                                                      |
| 3    | Ansible   | [`deploy.yml`](src/deployment/deploy.yml)                | Over OpenSSH: guest agent running, time zone, [trim](#trim) off, the NVIDIA driver and app, Remote Desktop on, UAC off and [sudo](#sudo) on, WSL, the [C++ tools](#c-tools) for Unreal Engine, a check that Windows sees the card, WSL answers and the C++ tools are there, [Tailscale](#tailscale) joined as `windows-dev`, Git for Windows, and the [devtools](#devtools) workbench installed and configured, [Hyper-V](#hyper-v-and-nested-virtualization) enabled and checked, and [Infinitary](#infinitary) installed with its daily updater and autologon, and the crew's commit signing. |

[`resources/windows-ci`](../windows-ci/README.md) builds its VM with parts of this project:
[`tasks/`](src/provision/tasks) (the install media), the templates in
[`templates/`](src/provision/templates), `press-boot-key.yml`'s key script,
[`tasks/git.yml`](src/deployment/tasks/git.yml) and `files/winget.ps1`. After a change to one of
them, run that project's `test` too.

The split follows what each tool can do:

- **The autounattend ISO is built by Ansible, before Terraform.** Terraform attaches an ISO by
  volume id, so it has to exist first, and building it needs a tool on the host (`xorriso`).
  Terraform gets the ids from `windows-dev.auto.tfvars.json`, which step 1 writes next to
  `provision.tf` (Terraform loads `*.auto.tfvars.json` itself; the file is gitignored). That
  also means a new virtio-win release needs no edit: the ISOs are found by name pattern, and
  the play stops, listing the candidates, if it cannot pick exactly one of each.
- **The PCI mappings are created by Ansible, referenced by Terraform.** The Telmate provider
  can use a mapping (`pcis.pciN.mapping`) but cannot create one. The play reads the card's
  ids from sysfs at run time (nothing hardcoded, as in `apps/pve`), makes one mapping per PCI
  function (`rtx5080-gpu`, `rtx5080-audio`) and **never changes an existing one**.
- **The Windows password never reaches Terraform.** It goes into the autounattend ISO, and
  `deploy` keeps it on the guest as the autologon secret (see [Infinitary](#infinitary)), both times
  through `runPlaybook`'s `secretVars`, which ansible-playbook gets in its environment rather
  than from a file. The Proxmox API password reaches
  Terraform as a `TF_VAR` variable, as for `resources/k8s`.

## The VM

| Setting           | Value                                                                                                      | Why                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine, firmware | `q35`, OVMF (UEFI) with pre-enrolled keys                                                                  | Windows 11 needs UEFI; the PCIe GPU needs q35.                                                                                                      |
| TPM               | v2.0 state disk on `local-lvm`                                                                             | Windows 11 needs a TPM. Real, not bypassed.                                                                                                         |
| CPU, memory       | `host`, 1 socket x 32 cores, 49152 MiB (balloon floor 24576, not effective, see [below](#resizing-memory)) | Type `host` also passes the CPU's virtualization extensions on, which Hyper-V in the guest needs (see [below](#hyper-v-and-nested-virtualization)). |
| System disk       | 400 GiB on `local-lvm`, `scsi0`, `virtio-scsi-single`, discard, SSD emulation, I/O thread                  |                                                                                                                                                     |
| Network           | virtio on `vmbr0`                                                                                          | The driver loads from the virtio ISO during setup.                                                                                                  |
| ISOs              | Windows 11 on `sata0`, virtio-win on `sata1`, autounattend on `sata2`                                      | q35 is AHCI based, with room for all three. Windows setup reads SATA CD drives with its built-in driver.                                            |
| Boot order        | `scsi0`, then `sata0`                                                                                      | The empty disk is skipped on the first start, so the installer boots (after the key press, see below); afterwards the installed disk wins.          |
| GPU               | `hostpci0` graphics function and `hostpci1` audio function, both `pcie=1`, `x-vga` off                     | The emulated display stays, so the Proxmox console works during the install.                                                                        |
| Guest agent       | off while the install media is attached, on after `finish-install` and a reboot in Proxmox                 | The provider waits for an address from the agent, which cannot exist before Windows is in.                                                          |
| Guard             | `prevent_destroy`                                                                                          | A plan that would destroy 400 GiB of work stops instead.                                                                                            |

The VM id is `30000` ([`scripts/vm.ts`](scripts/vm.ts)), outside the ranges the containers
(`2<ip>`) and k8s-main (`1<ip>`) use.

## Changing a setting of the VM

**Neither `provision` nor `finish-install` restarts the running VM.** `provision.tf` sets `automatic_reboot = false`,
because the provider would otherwise restart the VM to apply a setting, and unsaved work would be lost.

1. Change [`provision.tf`](src/provision/provision.tf), then run `OP_VAULT=home-ops yarn nx run windows-dev:plan`. It
   changes nothing and prints each planned change. It must say `proxmox_vm_qemu.windows_dev update`, never create,
   delete or replace. If it says anything else, stop. `finish-install` applies its plan without printing it first.
2. Run `OP_VAULT=home-ops yarn nx run windows-dev:finish-install`.
   Do not use `provision` on an installed VM. It builds the autounattend ISO again and adds the install media to the VM's
   settings. If you ran it, `finish-install` takes both back.
3. A setting that needs a restart, such as the memory, the cores or an ISO, stays pending. The run succeeds and the VM
   keeps its old value. On `pve-next`, `qm pending 30000` lists what waits.
4. Save open work, then press **Reboot** on the VM in Proxmox, or run `qm reboot 30000` on `pve-next`. A restart from
   inside Windows does not apply a pending setting. If the guest is hung and the reboot times out, run
   `qm stop 30000`, then `qm start 30000`.

To drop a pending setting, run `qm set 30000 --revert <setting>` on `pve-next` and put the old value back in `provision.tf`.

## Resizing memory

Terraform sets `memory = 49152` (48 GiB) and `balloon = 24576` (24 GiB). **Only the 48 GiB maximum is
real.** The 24 GiB minimum cannot take effect on this VM:

- Proxmox treats `balloon` as the floor of automatic memory allocation: with it below `memory`, the host
  asks the guest's balloon driver to hand pages back when host RAM runs low ([Proxmox VE
  docs, Memory](https://pve.proxmox.com/pve-docs/chapter-qm.html#qm_memory); the Telmate provider's
  `balloon` argument sets it).
- Passing the RTX 5080 through (VFIO) pins all of the guest's memory so the card can DMA into it. QEMU then
  disables discarding guest RAM (`ram_block_discard_disable` in its VFIO code), and the balloon device
  skips every request while that is on (`virtio_balloon_inhibited` in `hw/virtio/virtio-balloon.c`).
  At 48 GiB, before the 2026-12-14 resize, the host measured the VM's resident memory at a constant 48.4 GiB
  while the guest used 21 GiB on average, which is what pinning looks like.
- So the guest always holds the full 48 GiB, whatever `balloon` says. It is kept only so the
  configuration matches what was asked for; no machinery was added around it. If it ever gets in the way,
  delete the line.

Why 48 GiB: from 2026-12-14 to 2026-12-22 the VM had 32 GiB, to make room for the firstmate VM, and the guest
used up to 31.8 GiB of it. It once peaked at 48 GiB (install day), so check the guest before shrinking it again.

### Room on `pve-next`

Because the memory is pinned, 48 GiB takes a fixed 16 GiB more of `pve-next` than 32 GiB did. Measured in
Grafana (the Proxmox metric stream) on 2026-12-22, while the VM still had 32 GiB and 16 cores:

- **Memory.** `pve-next` has 123.5 GiB and 8 GiB of swap. It used 98.8 GiB most of the time (80%, the point
  where Proxmox balloons guests down) and 107.6 GiB at its busiest in four days. With 16 GiB more, that is
  about 115 GiB most of the time and the whole 123.5 GiB at busy moments, which then lean on swap. Ballooning
  cannot help: firstmate and k8s-main were already held at their floors, and firstmate's host footprint was
  41 GiB while ballooned to 24 GiB (38 GiB on average over four days). The firstmate VM's provision check
  then refuses to run, see its [Memory budget](../firstmate-vm/README.md#memory-budget).
- **CPU.** `pve-next` has 32 threads, the most vCPUs Proxmox starts one VM with, and firstmate already
  has 32. Its CPU sensors show two core dies, which fits 16 cores with two threads each. All guests together
  have 85 vCPUs, up from 69. The host averaged 26% CPU over the week before, 78% at the 95th percentile, with
  peaks at 100%. When windows-dev and firstmate are both busy they share the threads, and windows-dev gets
  twice firstmate's share (firstmate's CPU `units` are 50, half the default).

The running VM was resized from 48 GiB to 32 GiB on 2026-12-14. For another size or core count, 48 GiB and 32
cores again included:

1. **Pre-flight.** In the guest, check what it really uses now and over the last days, and that nothing
   running needs more than the new size (Task Manager, Performance, Memory; or over SSH
   `Get-CimInstance Win32_OperatingSystem | % { [math]::Round(($_.TotalVisibleMemorySize - $_.FreePhysicalMemory)/1MB,1) }`
   for GiB in use). Save open work, and stop Hyper-V guests and WSL (`wsl --shutdown`). On `pve-next`:
   `qm config 30000 --current | grep -E '^(memory|balloon|cores|hostpci)'` (the running `memory`, `balloon` and
   `cores`, and two `hostpci` lines) and `free -g`. Note the `memory`, `balloon` and `cores` values for step 4.
   If the new size is larger, check that the host has the difference free.
2. **Resize.** Set `memory` and `balloon` (in MiB) and `cores` in `provision.tf`, and follow
   [Changing a setting of the VM](#changing-a-setting-of-the-vm). The OVMF start with the card attached is slow, so
   wait for the guest agent after the **Reboot** (`qm agent 30000 ping`).
3. **Verify.** `qm config 30000 --current | grep -E '^(memory|balloon|cores)'` shows the new values (without
   `--current` it also shows pending ones as if they applied); `free -g` on the host shows the difference; in the
   guest `Get-CimInstance Win32_ComputerSystem | % TotalPhysicalMemory` is about the new size,
   `Get-CimInstance Win32_ComputerSystem | % NumberOfLogicalProcessors` is the new core count,
   `Get-PnpDevice -Class Display` lists the NVIDIA card, and Remote Desktop and `ssh` work.
4. **Roll back.** Before the **Reboot**, while the new values are only pending, run
   `qm set 30000 --revert memory,balloon,cores` on `pve-next` and put the values from step 1 back in `provision.tf`.
   Nothing needs applying then. After the **Reboot**, do step 2 again with the values from step 1.

## The unattended install

[`autounattend.xml.j2`](src/provision/templates/autounattend.xml.j2) is built into an ISO
labelled `AUTOUNATTEND`; Windows setup finds the answer file on any attached drive.

- **Drivers.** `PnpCustomizationsWinPE` loads `vioscsi`, `NetKVM`, `Balloon`, `vioserial`,
  `viorng` and `vioinput` from the virtio ISO (`<dir>\w11\amd64`). The drive letter depends on
  how setup numbers the CD drives, so `D:` to `H:` are all listed; a path that does not exist
  is skipped.
- **Disk.** Disk 0 is wiped and gets a GPT layout: 300 MB EFI (FAT32), 16 MB MSR, and Windows
  (NTFS, `C:`) on the rest.
- **Windows 11 requirements.** Met by the VM (UEFI and a TPM 2.0), not bypassed: there is no
  `LabConfig` key and no `BypassNRO`. A local account in the answer file is what lets setup
  skip the network and Microsoft account screens.
- **First logon.** One automatic logon runs two commands from the same ISO, in this order, so the
  guest tools installer (which may restart the network or the session) cannot keep SSH from
  being set up. [`enable-ssh.ps1`](src/provision/templates/enable-ssh.ps1.j2) installs the OpenSSH
  server (the Windows capability, retried with a delay after starting the Windows Update services),
  makes PowerShell its shell,
  opens TCP 22 and authorizes the operator's keys (`windows-dev/public`, one per line) for administrators. Each
  step is checked first and logged on its own, so a failure does not stop the next step and the
  script can run again: `C:\Windows\Temp\windows-dev-enable-ssh.log`.
  [`firstlogon.ps1`](src/provision/templates/firstlogon.ps1.j2) then installs the virtio guest
  tools (the guest agent and the remaining drivers): `C:\Windows\Temp\windows-dev-firstlogon.log`.
- **Edition.** `Windows 11 Pro` is picked by image name. Setup always gets a key, or it stops on the
  "Product key" page: with none set, Microsoft's generic Windows 11 Pro install key is used
  (it picks the edition and leaves Windows unactivated); a key in `windows-dev/product-key` is used instead.

The answer file holds the account password. It is staged in a root-only directory on
`pve-next`, the ISO is mode `0600`, every task that handles either has `no_log`, and
[`finish-install`](#nx-targets) deletes both once Windows is in. The `secret_file` module
writes the answer file, pipelined: it travels to `pve-next` inside the module, through SSH,
so Ansible keeps no copy of the password or product key in its temporary files on either
computer, which a killed `provision` would leave behind (the `template` module would).

- **The boot prompt.** The Windows ISO's UEFI boot image (`efisys.bin`) shows "Press any key to
  boot from CD or DVD..." and gives up after a few seconds. On the empty disk nothing else is
  bootable, so unanswered it ends at `BdsDxe: No bootable option or device was found`.
  [`press-boot-key.yml`](src/provision/press-boot-key.yml) runs after `terraform apply` and
  sends `F12` (never Enter, Space or Tab, which would activate a focused Setup control) to the console every 2 seconds, but only while the VM is running and up for
  less than 150 seconds, so it never types into a VM that is already installed, and it
  covers the slow OVMF start with the card attached. The alternative, `efisys_noprompt.bin`,
  would need the 7.7 GB Microsoft ISO rebuilt (its UDF layout does not survive `xorriso`
  untouched) and kept on the host; a key press leaves the ISO as Microsoft made it.

## devtools

`deploy` also sets up the developer workbench, [andrew-codes/devtools](https://github.com/andrew-codes/devtools),
the way its README documents for Windows. For the user `windows-dev/username` it:

1. Ensures **Git for Windows** is installed (`winget install Git.Git`, machine scope, the same
   mechanism devtools uses; skipped when `Program Files\Git\cmd\git.exe` exists). The winget
   logic is in `src/deployment/files/winget.ps1`, shared by any task that installs through winget:
   it runs `winget source update` (and `source reset --force` only when that fails), retries, and
   prints winget's own output on failure. If winget cannot open its sources, Git falls back to the
   official installer from the latest git-for-windows GitHub release, run silently after its
   Authenticode signature is checked.
2. Creates `%USERPROFILE%\developer\repos`, where every repo on this machine lives.
3. Clones `https://github.com/andrew-codes/devtools.git` into it. It is public, so no credential is
   involved. A clone that already exists is only fast-forwarded, and only when its working tree
   is clean.
4. Runs `./setup.sh --profile personal` in Git for Windows' bash, which hands over to
   `setup/windows.sh`. That script is idempotent and is also how devtools applies later changes
   (`devtools-rebuild`), so it runs on every deploy. Override the profile with
   `windows_devtools_profile` (`work` drops 1Password). The play writes everything the script
   prints to `%USERPROFILE%\.windows-dev\devtools-setup.log`, takes the exit code from bash
   itself and prints the log's tail on failure. `setup/windows.sh` reports a failed winget install
   as a warning and still exits 0, so the task also fails when a tool it installs (`git`, `rg`,
   `fd`, `eza`, `fzf`, `jq`, `yq`, `lazygit`, `nvim`, `uv`, `shfmt`, `shellcheck`, `gh`, `kubectl`,
   `terraform`, `volta`, `go`, `starship`, `wezterm`) is missing from a freshly built `PATH`. In an SSH
   session winget cannot open its `msstore` source, which makes every unscoped `winget install`
   abort, so the play removes that source first when it breaks the default lookup.

A checkout with local changes, untracked files included, is never pulled. `deploy` then runs the setup from the
commit that is there, and the devtools step ends with **devtools was NOT pulled**: it names that commit and how many
commits it is behind `main`, also when the setup fails. Commit and push those changes or discard them, and the next
`deploy` pulls again.

The setup is not run from a desktop session, so nothing in it can answer a prompt. The play
gives it 90 minutes (`windows_devtools_timeout`); on a fresh VM it takes about 15 minutes (measured at about 13).

An Ansible task that runs asynchronously prints nothing until it ends, so the play says, just before
this step, how to watch it. From another terminal, over SSH (the log appears a few seconds after the
step starts and is rewritten on every run):

```bash
ssh <username>@<ip> 'Get-Content -Wait $env:USERPROFILE\.windows-dev\devtools-setup.log'
```

Streaming the log into the play's own output would mean restructuring the step into a start task and a
polling loop, so it is not done.

The setup leaves some things for you, in the guest:
the empty secret names it stubs in `~/.env`, `twg login`, and `~/.gitconfig.local` (signing key
and author email). These installers need a desktop and may stop or warn when run this way: the
Microsoft Store package (Raycast) and Dia's own installer. See devtools'
[`setup/windows-parity.md`](https://github.com/andrew-codes/devtools/blob/main/setup/windows-parity.md).

## 1Password CLI

Deploy leaves a working `op.exe` in place. Otherwise it installs `AgileBits.1Password.CLI`
with WinGet's machine scope. If WinGet is missing or cannot open its sources, deploy checks
and unpacks the pinned vendor ZIP. The fallback adds its install directory to the machine PATH,
not to a shell profile. Deploy runs `op --version` and reports PASS or FAIL.

For only this install and version check, run `OP_VAULT=home-ops yarn nx run windows-dev:deploy-op`
from Andrew's MacBook Pro with approval. It requires direct SSH and an already verified server key in
`~/.ssh/known_hosts`. It refuses configured proxies. It does not change SSH trust or setup, or restart Windows.
It does not install the app, configure a 1Password account, or allow windows-dev to run live Home Ops commands.

In a [reviewed job](../../scripts/bin/home-ops-jobs.md) on firstmate, this target and the others that log in to the guest
over SSH check the host key the job was given, not `~/.ssh/known_hosts`, and never set up or repair SSH.

## C++ tools

`deploy` installs what Unreal Engine 5.8 and 5.9 compile C++ projects with
([`cpp-tools.ps1`](src/deployment/files/cpp-tools.ps1)):

| Tool                                  | Component                                                 | Why this version                                                                                          |
| ------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Visual Studio 2022 Build Tools, 17.14 | the installer from `aka.ms/vs/17/release`                 | Unreal Engine 5.9 needs at least 17.14, the last minor version of Visual Studio 2022. No IDE.             |
| MSVC 14.44, 14.44.35211 or later      | `Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64` | Unreal Engine 5.9 refuses earlier 14.44 builds and MSVC 14.51. This component never moves to a later one. |
| Windows 11 SDK 10.0.26100             | `Microsoft.VisualStudio.Component.Windows11SDK.26100`     | Unreal Engine 5.9's main SDK version. 5.8 accepts it too.                                                 |
| .NET Framework 4.8 SDK                | `Microsoft.Net.Component.4.8.SDK`                         | Unreal's build tool looks for it and for its `mscoree.h`.                                                 |

- **License.** The installer runs with `--quiet`, which accepts
  [Microsoft's license terms](https://visualstudio.microsoft.com/license-terms/vs2022-ga-diagnosticbuildtools/) for the Build Tools.
- **Install.** The installer runs only when a tool is missing or has the wrong version, and only when its
  Authenticode signature is valid and Microsoft's. When every tool is there, `deploy` downloads and changes nothing.
  A first install took about 10 minutes on a test VM.
- **Update.** If Build Tools are there but a tool is missing or too old, or their install did not finish, the
  installer updates them first and then adds what is still missing. Otherwise `deploy` never updates them.
- **Restart.** The installer never restarts Windows. If it asks for a restart, the play's single reboot covers it.
- **Check.** After that reboot, `deploy` reads the tools again and fails with the name of each one that is missing,
  or when Visual Studio still waits for a restart. In both cases, run `deploy` again.
- **Compiler version.** Read it from `cl.exe`, as Unreal does. The folder it is in keeps the name
  `14.44.35207`, a version Unreal refuses, when the compiler inside is a later one.

## sudo

`deploy` turns on **Enable sudo** in Settings, System, For developers
([`sudo.ps1`](src/deployment/files/sudo.ps1)). While UAC is off, as `deploy` leaves it, sudo itself runs
no command: see the last point.

- **On.** When sudo is off, the play runs `sudo config --enable forceNewWindow`, Windows' documented
  command for the setting, with the mode Settings starts sudo in, In a new window. A mode that is
  already on (In a new window, With input disabled or Inline) is kept, so a mode picked in Settings
  survives every `deploy`. It needs no reboot.
- **Check.** The final check fails unless sudo is on, and lists its mode.
- **Where Windows keeps it.** The DWORD `Enabled` under `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Sudo`:
  0 off, 1 In a new window, 2 With input disabled, 3 Inline. A policy, the DWORD `Enabled` under
  `HKLM\SOFTWARE\Policies\Microsoft\Windows\Sudo`, caps it.
- **When it stops.** Windows 11 24H2 (build 26100) and later have sudo. On an older build
  `C:\Windows\System32\sudo.exe` is missing and the step stops; update Windows and run `deploy` again.
  It also stops when the policy turns sudo off or is not a DWORD, because `deploy` does not change a
  policy: remove it and run `deploy` again. When `deploy` cannot read either key, for instance
  because access is denied, it stops and names the key rather than guess.
- **With UAC off, sudo runs nothing.** sudo elevates only a user whose token UAC splits into a limited
  and a full half. With UAC off (see the warning under [What `deploy` sets up](#what-deploy-sets-up))
  nobody's token is split, so sudo refuses every command with `You are not allowed to run sudo`, in any
  session. The deploy user already runs elevated here, so run the command without `sudo`. The setting and
  its mode take effect only if UAC is turned on again.

## Hyper-V and nested virtualization

The VM is meant to host Hyper-V guests (Windows and Linux), so `deploy` enables Hyper-V:

- **Features.** `Microsoft-Hyper-V-All` with `-All`, which installs `Microsoft-Hyper-V` (the
  platform), `Microsoft-Hyper-V-Hypervisor`, `Microsoft-Hyper-V-Services` (`vmms`) and
  `Microsoft-Hyper-V-Tools-All` (the manager and the PowerShell module, so `Get-VM` and `New-VM`
  work for an administrator). The task first reads the state of each feature and does nothing when
  all are enabled, so it can run again. It enables with `-NoRestart` and the play's single reboot
  starts the hypervisor (a change to the features is one of the reasons for that reboot). No guest is created.
- **Check.** The last task of `deploy` fails unless Windows reports a running hypervisor, the
  `vmms` service is `Running` and `Get-VM` runs, and lists which of these is wrong.

It needs **nested virtualization**, which has two parts, both outside the guest:

1. **The VM.** The CPU type is already `host` in [`provision.tf`](src/provision/provision.tf), which
   passes the host CPU's `vmx` (Intel) or `svm` (AMD) to the guest. Nothing else is set on the VM:
   no `args` and no flag overrides. Proxmox decides the CPU flags when the VM _starts_, so a VM
   started while KVM had nested off needs a full stop and start (not a guest reboot) after the fix.
2. **The host.** KVM on `pve-next` must have nested on. It is the default of current kernels
   (`kvm_intel` and `kvm_amd` have `nested` on since Linux 4.20 and 5.x), and
   [`apps/pve`](../../apps/pve/README.md) changes nothing about it, so it should already be on. `provision`
   now checks it, read only, and stops before any change when it is off
   ([`pve-prepare.yml`](src/provision/pve-prepare.yml)). It never changes it.

**If the check fails, or the features will not enable** (`Hyper-V cannot be installed`, a `vmms`
that is not running, no running hypervisor), look from the host first, read only:

```bash
cat /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested 2>/dev/null   # Y or 1 = on
qm showcmd 30000 | tr ' ' '\n' | grep -A1 -- '^-cpu'                                             # host,... (vmx or svm come with it)
```

and from the guest (`systeminfo` ends with "Hyper-V Requirements"; with Hyper-V running it says
"A hypervisor has been detected"). If the module has it off, the fix is on `pve-next` and is not
made by any playbook here because it takes every guest down: write
`options kvm_intel nested=1` (or `options kvm_amd nested=1`) to `/etc/modprobe.d/kvm-nested.conf`,
reload the module with every VM stopped or reboot the host from the console (see the risks under
[Host readiness plan](#host-readiness-plan)), then stop and start the `windows-dev` VM and run
`deploy` again. A check that fails right after the features were enabled may just be a reboot
that has not happened: run `deploy` again.

The guest GPU check runs after the same reboot, so a Code 43 caused by Hyper-V's hypervisor
(the NVIDIA driver now sees Microsoft's, not only KVM's) shows up there.

## Trim

windows-dev's disk and `k8s-main`'s are both on the one NVMe drive of `pve-next`. A large trim (discard) from
windows-dev stalls that drive, `k8s-main`'s disk flushes and etcd's syncs slow down with it, and `EtcdSlowFsync` can
fire. On Dec 27, 2026, 39 GB trimmed in a minute took etcd's WAL fsync p99 to 1.5 s. So `deploy` stops windows-dev
sending trims ([`trim.ps1`](src/deployment/files/trim.ps1)):

- **Live delete notifications.** `fsutil behavior set DisableDeleteNotify NTFS 1`, and the same for `ReFS` when
  there is a ReFS volume, which a Dev Drive is. Windows needs no restart for it
  ([Microsoft, fsutil behavior](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/fsutil-behavior)).
  A Dev Drive made later is covered by the next `deploy` or `deploy-trim`.
- **The scheduled retrim.** The task `\Microsoft\Windows\Defrag\ScheduledDefrag` (Optimize Drives) is disabled. Its
  retrim sends every free block of a volume at once, which is the burst that stalls the drive. It is turned off and
  not moved, because etcd syncs around the clock, so there is no quiet time to move it to. The play prints the
  task's schedule as it found it.

The cost: space Windows frees stays allocated in `pve-next`'s thin pool, and the drive is not told it is free, until
a planned trim. It cannot fill the pool: `local-lvm` holds 1,836 GB and the three VM disks on it total 1,220 GiB when
full (measured Dec 27, 2026). Neither `pve-next` nor the VM's disk settings change: `discard` stays on the disk.

To apply only this, and to check it, from Andrew's MacBook Pro. The first lines send 1Password a signing request
with the guest's public key, so its approval prompt appears before `ssh` needs the key. Neither command runs unless
a request is signed:

```bash
keys="$(mktemp -d)"
signed=no
op read 'op://home-ops/windows-dev/public' | awk -v dir="$keys" 'NF { print > (dir "/" NR ".pub") }'
for key in "$keys"/*.pub; do
  echo presign | SSH_AUTH_SOCK="$HOME/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock" \
    ssh-keygen -Y sign -n presign -f "$key" >/dev/null && signed=yes && break
done
rm -r "$keys"
[ "$signed" = yes ] &&
  OP_VAULT=home-ops yarn nx run windows-dev:deploy-trim &&
  OP_VAULT=home-ops yarn nx run windows-dev:verify
```

To run `verify` alone later, run the same lines without the `deploy-trim` one.

`deploy-trim` prints what each setting was, and Windows' last boot time before and after the change: the two times
match when nothing restarted it. Keep the output of the first run, which [Undoing it](#undoing-it) needs.

Both need an SSH server that already works and a host key already in `~/.ssh/known_hosts`, and neither restarts
Windows. `verify` changes nothing, and fails naming what can still send trims.

### Running one planned trim by hand

Expect the trim to stall the drive: `EtcdSlowFsync` can fire and readings can go missing while it runs. Pick a time
when that is acceptable, and not Sunday 03:30 to 05:00, when `pve-next` trims its containers
([Weekly TRIM](../../apps/pve/README.md#weekly-trim-taskstrimyml)). In an administrator PowerShell on windows-dev:

```powershell
& {
  $fileSystem = 'NTFS'; $drive = 'C'
  fsutil behavior set DisableDeleteNotify $fileSystem 0
  if ($LASTEXITCODE -ne 0) { throw 'Delete notifications were not turned on, so nothing was trimmed.' }
  try { Optimize-Volume -DriveLetter $drive -ReTrim -Verbose }
  finally {
    fsutil behavior set DisableDeleteNotify $fileSystem 1
    if ($LASTEXITCODE -ne 0) {
      Write-Error "Delete notifications are STILL ON. Run: fsutil behavior set DisableDeleteNotify $fileSystem 1"
    }
  }
}
```

For a ReFS volume, set `$fileSystem` to `'ReFS'` and `$drive` to its drive letter. Then run `verify`.

### Undoing it

Revert the change that added these steps first, or the next `deploy` turns trim off again. Then put back only what
the output of the first run says was different, in an administrator PowerShell on windows-dev:

| The first run printed                                 | Run                                                                                       |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `NTFS DisableDeleteNotify was 0.`                     | `fsutil behavior set DisableDeleteNotify NTFS 0`                                          |
| `ReFS DisableDeleteNotify was 0.`                     | `fsutil behavior set DisableDeleteNotify ReFS 0`                                          |
| `ScheduledDefrag was Ready.` (or `Running`, `Queued`) | `Enable-ScheduledTask -TaskPath '\Microsoft\Windows\Defrag\' -TaskName 'ScheduledDefrag'` |

A setting that was already `1` or `Disabled` stays. So does a ReFS value that was `not set`: `fsutil` has no command
that unsets it.

## Infinitary

windows-dev runs tasks for the first mate on firstmate-vm that need Windows. `deploy` (or
`OP_VAULT=home-ops yarn nx run windows-dev:deploy-infinitary`, which runs only these steps) sets it up
for the user `windows-dev/username`:

- **Install.** [`infinitary.ps1`](src/deployment/files/infinitary.ps1), copied to
  `%LOCALAPPDATA%\home-ops`, takes the newest stable release of
  [infinitary-labs/infinitary-apps](https://github.com/infinitary-labs/infinitary-apps/releases),
  checks the installer against its `.sha256` and installs it with `/S`, for that user only and with
  no elevation. It installs only when the release is newer than what is there, so it never
  downgrades.
- **Daily update.** The scheduled task `home-ops Infinitary update` runs the same script every day at
  11 PM Eastern, daylight saving included (the time zone `deploy` sets). Infinitary takes no update
  from the first mate on a Windows PC, so this is what keeps it current. A night the machine is off is
  skipped.
- **Autologon.** The deploy user is signed in at every boot, since Infinitary's work runs only while
  its user is signed in. The password is the LSA secret `DefaultPassword`, not a registry value
  (`ansible.windows.win_auto_logon`, `no_log`). A change takes effect at the next boot. Anyone who
  can open the VM's console in Proxmox gets that user's desktop.
- **Crew commit signing.** The crew signs its commits with its own key, apart from the user's
  personal one. [`crew-signing.ps1`](src/deployment/files/crew-signing.ps1) restores the private key
  from the `crew-signing-key` field of the `windows-dev` item (see [Secrets](#secrets)) to
  `~\.ssh\infinitary_crew_signing_ed25519`, derives its `.pub` with Git for Windows' `ssh-keygen`,
  and writes `~\.config\infinitary\crew-signing.gitconfig` and `crew-allowed-signers`. The last
  lines of `~\.gitconfig.local` load that config only for repositories under
  `%APPDATA%\infinitary`, so a repository elsewhere keeps the signer devtools set up; the block is
  kept last, so a signer devtools writes later lands above it. A rerun changes nothing. The key must
  be registered once on GitHub as a **signing** key; the registration survives a rebuild because the
  key does. Without the field, the play says so and writes nothing, and a rebuilt guest then has no key, so its crew commits fail to sign, because devtools keeps signing on without one. A key that ssh-keygen cannot read stops the step and leaves the key already on the guest untouched.
- **Remote Desktop.** Disconnect, never sign out: signing out stops the work and the 11 PM updater
  until the next sign-in.

### How an update stops the work

When a newer release is out, the script downloads and checks it first, then:

1. Turns off the work task `com.getinfinitary.infinitary.work`, so it does not start the run again.
2. Waits up to 2 minutes for running turns to finish.
3. Writes `run-stop.json` in `%APPDATA%\infinitary\work`, which the run stops cleanly on. A turn
   still running ends there, and Infinitary carries it on after the restart. A command that turn was
   running is cut with it.
4. Installs, then turns the task on again and starts it. A task that was paused stays paused.

The install can take over 10 minutes on a slow disk or CPU, with the work off for that long. It
also closes an open Infinitary window and does not reopen it. The work runs without the window.

Nothing is killed: if the run does not end within 2 minutes, nothing is installed and the task is
started again. Infinitary's own update also refuses new commands while it waits, which only the first
mate can ask for, and it asks a Windows PC for no update.

What each run did is in `%LOCALAPPDATA%\home-ops\infinitary.log`, and the task's last result is
non-zero when it failed:

```bash
ssh <username>@<ip> 'Get-Content -Tail 20 $env:LOCALAPPDATA\home-ops\infinitary.log'
ssh <username>@<ip> 'Get-ScheduledTaskInfo "home-ops Infinitary update"'
```

### Joining it to the first mate (once, by hand)

1. On the first mate, add a computer that only takes work (Settings, Devices) and make a link.
2. On windows-dev's desktop, open Infinitary and paste the link.
3. On the first mate, open Settings, Devices, windows-dev and turn on **Can control your first
   mate**. Leave Infinitary open on windows-dev until that row stops saying windows-dev has not
   reached the first mate's computer, about a minute. Without the switch the work is never set up:
   the window on windows-dev sets it up, and the first mate refuses that window. The switch stays
   on, so anyone at windows-dev's desktop, the Proxmox console included, can then see and control
   the first mate.
4. From the first mate, not the window on windows-dev, open the **Finish setting up windows-dev**
   card: press **Add a subscription** and sign in, then **Sign in to GitHub on windows-dev**.

## Tailscale

`deploy` (or `OP_VAULT=home-ops yarn nx run windows-dev:deploy-tailscale`, which runs only this step) puts
windows-dev on the tailnet as `windows-dev`
([`tasks/tailscale.yml`](src/deployment/tasks/tailscale.yml), [`tailscale.ps1`](src/deployment/files/tailscale.ps1)):

- **Install and update.** The stable MSI from `pkgs.tailscale.com` is run only when its Authenticode
  signature is valid and Tailscale's. A missing client is installed; an older client is upgraded.
  A client at the MSI version or newer is left alone. Run the target over LAN: an upgrade can briefly
  interrupt tailnet access and disconnect an SSH session that uses the tailnet.
- **Unattended.** It stays connected with nobody signed in.
- **No subnet routes.** Windows accepts them by default, and the tailnet's subnet router advertises the
  home network itself, so `--accept-routes=false` keeps windows-dev's LAN traffic on the LAN. No
  Tailscale SSH, advertised routes or exit node.
- **Only Remote Desktop and SSH.** Two Windows Firewall block rules, `windows-dev-tailnet-tcp` and
  `-udp`, cover every port from tailnet addresses except TCP 22 and TCP and UDP 3389, and are in place
  before the join. They override Tailscale's own rule, which allows every listening port. Ping still
  answers. Tailscale's own peer API port still answers over the tailnet, because Tailscale serves it inside
  its own process, where Windows Firewall does not see it. Home network addresses are not matched, so a
  device that reaches windows-dev through the subnet router is not limited.
- **Rerun.** A guest that is signed in to the tailnet is not joined again and needs no key; the three
  settings above and the hostname are applied again, and a stopped one is brought up. The step fails
  unless the node ends up `Running` with the tailnet name `windows-dev` (`windows-dev-1` means an old
  `windows-dev` is still listed in the admin console).

**The auth key** is the field `auth-key` of the `tailscale` item (`op://home-ops/tailscale/auth-key`).
[`apps/tailscale`](../../apps/tailscale/README.md) reads the same field to join a new exit node, so keep
the field after the join. A key only matters while windows-dev is signed out of the tailnet. If the key is
then missing, expired, already used or revoked, the step stops and says so: save a new key in the field
and run it again.

The key is never on a command line or in a log. The computer that runs the deploy never writes it to a
file, so a deploy that you stop or that is killed leaves no copy of it there. Ansible gets it in the
environment variable `TAILSCALE_AUTH_KEY`. Only your account and an administrator can read it there,
until the run and its ssh connection end. On windows-dev the step writes it to a temporary file for
Tailscale to read, and removes that file when the join ends.

Generate the key in the Tailscale admin console under Settings, Keys. For windows-dev it needs these
settings ([Tailscale's documentation](https://tailscale.com/docs/features/access-control/auth-keys)):

- **Reusable or not: both work.** One-off is the safer choice. Tailscale revokes a one-off key when a
  machine joins with it, so the next machine to join, windows-dev or an exit node, needs a new key.
- **Not ephemeral.** Tailscale removes an ephemeral node when it goes offline.
- **No tags.** windows-dev takes every tag on the key, and the tailnet policy then treats it as that tag.
  A tag meant for the exit node must not reach windows-dev.
- **Pre-approved** if device approval is on.
- **Not expired at the join.** A key lasts 1 to 90 days, 90 if you do not choose. 1 day is enough. A
  machine that has joined stays joined after its key expires or is revoked.

**Node key expiry.** A node joined with an untagged key belongs to you, and its node key expires (180
days unless the tailnet says otherwise), which would drop it off the tailnet. After the first join, open
the admin console, Machines, `windows-dev`, and choose **Disable key expiry**. The deploy prints the
expiry date while there is one.

**Who can reach it.** The tailnet policy is edited by hand in the Tailscale admin console and is not in
this repository. It is what limits which devices reach the two open ports.
The subnet router already advertises the home network, so a device that accepts its routes and that the
policy lets through could reach windows-dev's LAN address before this step.

## Secrets

Read through [`packages/configuration-1password`](../../packages/configuration-1password)
from the vault `home-ops`, like every other app. Create the item **`windows-dev`**:

| Field         | Value                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `username`    | The local administrator the install creates.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `password`    | Its password. Goes into the autounattend ISO, and `deploy` keeps it on the guest as the autologon secret (see [Infinitary](#infinitary)).                                                                                                                                                                                                                                                                                                           |
| `ip`          | The VM's address (a DHCP reservation for its MAC). Used by `deploy`.                                                                                                                                                                                                                                                                                                                                                                                |
| `public`      | The operator's SSH **public** keys, one per line. Never read the private field. Authorized in the guest, and the keys `deploy` offers (`IdentitiesOnly`, one identity per key through a private agent socket that signs via your own agent; your other agent keys and certificates are not offered; a key file your ssh configuration names for the guest may still be tried after the selected key, but never counts when `deploy` picks its key). |
| `product-key` | Optional. Without it Windows installs unactivated.                                                                                                                                                                                                                                                                                                                                                                                                  |

The field `crew-signing-key` is optional too: the **private** key the Infinitary crew signs commits with,
the whole OpenSSH key file (`ssh-keygen -t ed25519 -N ""`, no passphrase). `deploy` restores it, see
[Infinitary](#infinitary). Never print it. Its public half is the signing key to register on GitHub.

Already there and reused: `pve-next/host` and `pve-next/password` (the Proxmox API login is
`root@pam`, the same account `yarn nx run pve:deploy` uses; the old host's `proxmox/*` entries are
not used), and `tailscale/auth-key` (see [Tailscale](#tailscale)).

## Using it

Not from an agent session: see [AGENTS.md](AGENTS.md). Needs `terraform` and `ansible` on
the machine that runs it, and the host prepared as below.

`plan`, `provision` and `finish-install` check the certificate of the Proxmox API before they send the password, and no
setting turns that off. **On the MacBook Pro**, trust the cluster's CA for pve-next first, once, as
[The Proxmox certificate](../k8s/README.md#the-proxmox-certificate) says. The
CI cluster uses the same trust, so a computer that already has it needs no new step.

`provision` prepares the host before Terraform logs in. One that stops at the certificate can leave the PCI mappings and
the autounattend ISO, which holds the Windows password, on `pve-next` (root-only). Before you remove anything, see whether
the VM uses that ISO, with its pending changes and as it is running now. As root on `pve-next`:

```bash
qm config 30000
qm config 30000 --current
```

- A command fails because the configuration file does not exist: there is no VM. Trust the CA and run `provision` again,
  or remove the ISO.
- A command fails any other way: you do not know yet. Delete nothing, fix what it reports and run both again.
- Either one names `windows-dev-autounattend.iso`: the VM still uses it, so keep it. If Windows is still installing, wait until
  step 4 under [Using it](#using-it) is done. Then trust the CA, run `finish-install`, which detaches the ISO before it
  deletes it, and press **Reboot** (steps 5 and 6).
- Both work and neither names it: nothing uses the ISO. Trust the CA and run `finish-install`, or remove it.

To remove the ISO and its files, as root on `pve-next`: `pvesm free local:iso/windows-dev-autounattend.iso` and
`rm -r /var/lib/windows-dev-unattend`.

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault,
run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. **Prepare the host** (`yarn nx run pve:deploy-gpu`, then reboot from the console and
   `yarn nx run pve:verify-gpu`) - see [apps/pve](../../apps/pve/README.md#running-the-gpu-preparation)
   and its [verification steps](../../apps/pve/README.md#verify-after-the-reboot). `provision`
   refuses to go on until the card is bound to `vfio-pci` in a group of its own.
2. **Create the `windows-dev` 1Password item.**
3. `OP_VAULT=home-ops yarn nx run windows-dev:provision` creates the VM and starts the install.
4. Watch the install in the Proxmox console. It restarts a few times and ends on the desktop.
   Wait until the first-logon scripts are done (`C:\Windows\Temp\windows-dev-enable-ssh.log` ends
   with `DONE`, and the guest tools are installed) before you go on: the scripts run from the
   ISOs, and the reboot in step 6 kills a script that is still running.
5. `OP_VAULT=home-ops yarn nx run windows-dev:finish-install` takes the ISOs out of the VM's settings,
   turns the guest agent on there and deletes the autounattend ISO.
6. Press **Reboot** on the VM in Proxmox. `finish-install` does not restart the VM. Until this reboot the
   ISOs stay attached, Windows can still read the deleted autounattend ISO with the account password,
   and the guest agent does not answer.
7. Reserve an address for the VM, put it in `windows-dev/ip`, and run
   `OP_VAULT=home-ops yarn nx run windows-dev:deploy`.

`deploy` makes sure SSH is up itself. It first probes a login with the `windows-dev/public` key
(read-only: it runs `exit`, trusts no host key). When that works, nothing else happens and the guest
is not touched. When it does not (no SSH server, a first logon that did not finish, a missing key),
`deploy` runs the same idempotent step as `yarn nx run windows-dev:enable-ssh` on `pve-next` through the
guest agent. It waits up to 5 minutes for the agent, up to 15 minutes for the setup script to end and
then up to 2 minutes for port 22, and fails with an error naming the guest log if a wait runs out. Only
then does it run the play. SSH never uses the password.

### What `deploy` sets up

Over SSH, idempotently, with at most one reboot:

- **NVIDIA driver.** Resolves the latest GeForce Game Ready driver for the RTX 5080 at run time
  from NVIDIA's driver lookup, skips when the installed one is as new, verifies the download's
  Authenticode signature is NVIDIA's, and installs it silently without rebooting.
- **NVIDIA app.** It has no winget package, so the installer is taken from the link on
  [NVIDIA's download page](https://www.nvidia.com/en-us/software/nvidia-app/), signature checked
  and installed silently (`-s -noreboot`). The installer's own process can linger after the app is
  in place, so the task waits for it to exit (up to 20 minutes) and only counts the install as done
  when the app's Add/Remove Programs entry (the `_Display.NvApp` key, `NVIDIA App <version>`) and
  `NVIDIA App\CEF\NVIDIA App.exe` are also there. It stops the app's UI
  as it appears, never the installer, and fails if the installer is still running at the time limit.
  Skipped by the same test when installed. The app is left at its defaults and needs a manual first sign-in over RDP.
- **Tailscale.** Installed and joined first of these, see [Tailscale](#tailscale).
- **Remote Desktop and UAC.** See the warning below.
- **Trim.** Live delete notifications and the scheduled retrim are turned off and checked, see [Trim](#trim).
- **sudo.** Turned on, see [sudo](#sudo).
- **Hyper-V.** Enables the Windows features of Hyper-V (see [Hyper-V and nested virtualization](#hyper-v-and-nested-virtualization)).
- **WSL.** Docker Desktop (installed by [devtools](#devtools)) runs its engine in WSL2 and stops with
  "WSL not installed" when WSL's userland is missing. Before the reboot, the play turns on the
  `Microsoft-Windows-Subsystem-Linux` and `VirtualMachinePlatform` features (no restart) and installs the
  WSL package from the signed x64 MSI of the latest [microsoft/WSL](https://github.com/microsoft/WSL/releases)
  release, with `msiexec /qn /norestart`. It does not run `wsl --install`: on this Windows build `wsl.exe`
  is only a stub until the package is installed, and the stub cannot install it over SSH (no Store, no
  interactive session: it answers "The Windows Subsystem for Linux is not installed" and exits 1). It is
  skipped when `wsl --status` already works, and installs no distribution (devtools or you add one). The
  reboot below covers the restart the features and the package need. See [WSL and Docker Desktop](#wsl-and-docker-desktop).
- **C++ tools.** What Unreal Engine compiles C++ projects with, see [C++ tools](#c-tools).
- **Reboot.** `win_reboot` runs once, only when UAC, the Hyper-V features or the WSL install changed something, the C++ tools wait for a restart, or Windows reports a pending reboot.
- **Check.** Fails unless the adapter's PnP status is `OK`, `nvidia-smi` reports an RTX 5080,
  TCP 3389 listens, UAC is off, sudo is on, `wsl --status` succeeds and every C++ tool is there. A Code 43 or a missing `nvidia-smi` here points at the
  passthrough (the guest driver refusing a card it can see, for instance because it detects the
  hypervisor), not at the playbook: see "If it goes wrong".
- Git for Windows and devtools, as above.
- **Infinitary.** The newest stable release, its daily updater and autologon, and the crew's commit signing, see [Infinitary](#infinitary).
- **Hyper-V check.** The last task, read only: fails unless the hypervisor runs, `vmms` is up and
  `Get-VM` works, and says where to look if not.

> **Deliberately weakened dev VM.** `deploy` turns Remote Desktop on (reachable from the LAN
> through the built-in firewall rules, and from the tailnet (see [Tailscale](#tailscale)), Network Level Authentication kept on, the deploy user in
> Remote Desktop Users) and turns UAC off (`EnableLUA=0`, no admin consent prompt). Do not copy
> these tasks to any other host.

### Nx targets

On Windows, run Python discovery directly from `resources/windows-dev` with
`python -m unittest discover -s tests`. The shared cleanup does not require Git symlinks.
Windows job membership limits process cleanup to the run and the children it started.
Ansible does not run on native Windows, so set
[`HOME_OPS_TESTS_WITHOUT_ANSIBLE=1`](../../README.md#tests-that-need-ansible) there to skip the tests that need it.
Without it they fail. The run prints only how many tests it skipped. Add `-v` to see each one with its reason.
Some other fixtures also use POSIX tools or paths.

| Target              | What it does                                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test`              | Python unit tests (the card discovery, and the prepare playbook against stand-in `pvesh`, `qm`, `xorriso` and `apt-get` and a fake sysfs), then Jest for the scripts. No host contact. |
| `lint`              | `ansible-playbook --syntax-check` of every playbook and `terraform fmt -check`. No host contact.                                                                                       |
| `provision`         | Steps 1 and 2 above. Creates the VM.                                                                                                                                                   |
| `finish-install`    | `provision` with the install media detached; removes the autounattend ISO. Restarts nothing, see [Changing a setting of the VM](#changing-a-setting-of-the-vm).                        |
| `enable-ssh`        | Repairs an installed VM that has no SSH server, see [No SSH](#if-it-goes-wrong). Runs on `pve-next` through the guest agent. `deploy` runs it by itself when SSH does not work.        |
| `deploy`            | Step 3 above.                                                                                                                                                                          |
| `deploy-infinitary` | Only the [Infinitary](#infinitary) steps of `deploy`, on a guest `deploy` has set up.                                                                                                  |
| `deploy-trim`       | Only the [Trim](#trim) steps of `deploy`, on the SSH server already there. No reboot.                                                                                                  |
| `verify`            | Read only: fails when windows-dev can still send trims, see [Trim](#trim).                                                                                                             |
| `deploy-tailscale`  | Only the [Tailscale](#tailscale) step of `deploy`, over LAN SSH. No reboot; an upgrade can briefly interrupt tailnet access.                                                           |
| `plan`              | Read-only: plans the finished VM against the shared state and prints each change. Create, delete or replace means the state does not hold this VM.                                     |
| `clean/provision`   | Removes the clone's Terraform working files and any leftover local state. Not before the bucket holds the VM's state.                                                                  |

`deploy` is excluded from `yarn deploy/all` (see the `--exclude` flag in the root
[`package.json`](../../package.json) and [Deploy exclusions](../../README.md#deploy-exclusions)):
it configures one VM that may not exist, which would fail the whole fan-out.

### State

The Terraform state is in the shared Backblaze B2 bucket, key `windows-dev/terraform.tfstate`, the same place as for
[`resources/k8s`](../k8s/README.md#terraform-state). It is not in the clone. Losing a clone does not lose it. `provision`
and `finish-install` read it first and stop before they write to the host when the guest 30000 exists and the state does
not hold it. If the bucket's key is empty, Terraform would plan to create the VM, which fails on the guest id.

Do not import the VM to rebuild a lost state: importing it has not been tried here, and a failed import would leave a state
that plans a replacement. Restore the previous version of the key in the Backblaze web page instead.
Run `yarn nx run windows-dev:plan` to check the state against the running VM: it must not say create, delete or replace.

## Host readiness plan

**The host side is done.** When `provision` built the VM on Dec 11, 2026, it found the card bound to `vfio-pci`
in an IOMMU group of its own, and the VM has used the card since. The steps below are for a rebuilt host or
another card. The repo has them in
[`apps/pve/src/deploy/tasks/gpu-passthrough.yml`](../../apps/pve/src/deploy/tasks/gpu-passthrough.yml)
(never run from an agent session, see [apps/pve/AGENTS.md](../../apps/pve/AGENTS.md)). This
project adds no host change of its own beyond the PCI mappings and the autounattend ISO,
which happen only at `provision`.

To check the card and the host, run these read-only commands on the host:

```bash
pveversion; uname -r; cat /proc/cmdline
ls /sys/kernel/iommu_groups | wc -l            # 0 = IOMMU off in the running kernel
lspci -nnk -d 10de:                            # both functions: "Kernel driver in use: vfio-pci"?
for g in /sys/kernel/iommu_groups/*/devices/*; do echo "$(basename "$(dirname "$(dirname "$g")")"): $(lspci -nns "$(basename "$g")")"; done | grep -i nvidia
cat /etc/modprobe.d/vfio-pci-nvidia.conf /etc/modules-load.d/vfio.conf 2>&1   # written by the gpu task?
pvesm status; pvesm list nas-iso --content iso  # local-lvm and nas-iso present, the two ISO names
pvesh get /cluster/mapping/pci                  # existing mappings
```

**If the gpu task has not run, what it changes** (the exact list is in
[apps/pve](../../apps/pve/README.md#7-nvidia-rtx-5080-gpu-passthrough-tasksgpu-passthroughyml)):

1. BIOS: VT-d or AMD-Vi on, Above 4G Decoding on, CSM off (and, only if the VM later fails
   with `1:1 IOMMU mapping`, Kernel DMA Protection and Pre-boot DMA Protection off).
2. Kernel command line: `vfio-pci.disable_idle_d3=1`, plus `intel_iommu=on` or `amd_iommu=on`
   only when the running kernel has no IOMMU groups. Never `iommu=pt`.
3. `/etc/modules-load.d/vfio.conf`, `/etc/modprobe.d/blacklist-nvidia-host.conf` and
   `/etc/modprobe.d/vfio-pci-nvidia.conf` (the card's and its audio function's ids, read
   from `lspci` at run time), then `update-initramfs -u -k all` and the boot entries refreshed.
4. A reboot, from the console.

`yarn nx run pve:deploy-gpu` runs only that GPU part (read-only pre-check first, no reboot), without the
network, storage and backup steps of `yarn nx run pve:deploy`; run it with console access. Afterwards,
reboot from the console and run `yarn nx run pve:verify-gpu`. See
[apps/pve](../../apps/pve/README.md#running-the-gpu-preparation).

**Risks**

- **The reboot takes down every guest on `pve-next`**: k8s-main (so the whole cluster and
  monitoring), Pi-hole 1 (Pi-hole 2 on TrueNAS keeps DNS), Tailscale. Pick a quiet time.
- **Host display.** Binding the card to `vfio-pci` blanks anything the host shows on it. If
  it is the only GPU, the host console is gone after the reboot: keep SSH or IPMI as the way in.
- **IOMMU group sharing.** If the card shares a group with another device, passing it through
  hands that device to the VM too. `provision` refuses in that case. The fix is another PCIe
  slot; the ACS override is a last resort and a correctness trade.
- **Blackwell reset bugs.** A VM that will not start after a guest reboot may need a full host
  power-off, not a reboot ([apps/pve](../../apps/pve/README.md#if-a-vm-will-not-start-with-the-card)).
- **Boot.** A bad initramfs or command line is fixed from the console by choosing the previous
  kernel entry.

**Rollback.** Remove the three files above and the `vfio-pci.disable_idle_d3=1` (and any
IOMMU) word from `/etc/default/grub` or `/etc/kernel/cmdline`; run `update-initramfs -u -k all`
and `update-grub` or `proxmox-boot-tool refresh`; reboot. The VM and its mappings are
removed as described under [If it goes wrong](#if-it-goes-wrong).

## If it goes wrong

- **No SSH: `deploy` fails while it enables SSH, or after it.** `deploy` already runs the
  `enable-ssh` step itself when the login probe fails, so a plain `deploy` repairs a guest whose
  first-logon script did not finish. If it still stops, the message says which wait ran out:
  the guest agent did not answer within 5 minutes (check that the VM is running, that somebody pressed
  **Reboot** on it in Proxmox after `finish-install`, because the agent is off until then, and that the virtio
  guest tools are installed: `qm guest cmd 30000 ping` on `pve-next`), the setup script left no result
  within 15 minutes, or port 22 did not open within 2 minutes (for both, read
  `C:\Windows\Temp\windows-dev-enable-ssh.log` and `windows-dev-firstlogon.log` in the guest).
  Fix the cause and run `deploy` again. If the log says sshd listens but the port
  still does not answer, the firewall is blocking it: the rule the OpenSSH capability creates is
  scoped to the Private profile while a fresh guest's network is Public. `enable-ssh` sets the rule
  to every profile and then connects to port 22 from `pve-next`; when that fails it prints the
  rule's profile and the network category. On a VM set up before this fix, run
  `ssh root@10.0.207.204 qm guest exec 30000 -- powershell -NoProfile -Command Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -Profile Any`.
  `OP_VAULT=home-ops yarn nx run windows-dev:enable-ssh` still runs the repair on its own. Either way it runs `enable-ssh.ps1` in the guest
  through the guest agent, authorizing every key of `windows-dev/public`.
- **`qga command '...' failed - got timeout`.** Proxmox opens a new connection to the guest agent for every
  call, and Windows sometimes loses the answer to the first request on it, although the agent did the work.
  A plain `qm guest exec` stops at the first lost answer while its command goes on in the guest, so look at
  the guest before you repeat it.
  `enable-ssh` copes with that: it only starts the script, which writes its exit code to
  `C:\Windows\Temp\windows-dev-enable-ssh.<run>.json` when it ends, and asks for that file until the agent
  answers or 15 minutes are over. It succeeds only when that run's script ended with exit code 0. You can
  stop it and run it again at any time: the new run waits for a script that is still going, then runs its own.
- **A key added to `windows-dev/public` after the install.** The first-logon script only runs once, at install, so
  the autounattend ISO is not a backfill. On a healthy VM run `OP_VAULT=home-ops yarn nx run windows-dev:enable-ssh`: it adds every listed key that `administrators_authorized_keys` lacks and leaves the keys and permissions already there alone (a key removed from the field stays on the guest until you delete its line), then restarts sshd, without reinstalling Windows. The script exits non-zero, and so does the target, when it cannot write the keys or read them back. It needs the guest agent to answer.
- **`provision` stops at the nested virtualization check, or `deploy` fails at the Hyper-V
  features or check.** See [Hyper-V and nested virtualization](#hyper-v-and-nested-virtualization).
- **`provision` stops at the card check.** It lists why: a host driver on the card, another
  device in its IOMMU group, or no IOMMU. See [apps/pve](../../apps/pve/README.md#7-nvidia-rtx-5080-gpu-passthrough-tasksgpu-passthroughyml).
- **The VM will not start with the card.** Blackwell passthrough has open upstream reports;
  see [If a VM will not start with the card](../../apps/pve/README.md#if-a-vm-will-not-start-with-the-card).
- **The console stops at `Press any key to boot from CD or DVD` or `BdsDxe: No bootable option
or device was found`.** The key press missed the prompt (or the VM was created by an older
  `provision`). With the VM still attached to the install media, run `qm reset 30000` on
  `pve-next` and press any key from the console within a few seconds, or stop the VM
  (`qm stop 30000`) and run `OP_VAULT=home-ops yarn nx run windows-dev:provision` again, which
  reattaches the media if needed, starts the VM and presses the key. If the VM was already
  removed or has no media attached, re-provision it as under "Remove it" below.
- **Setup is stuck on the Product key page.** The VM was provisioned before the answer file
  always carried a key, so Setup never applied it. Stop it, remove it as under "Remove it"
  below and run `provision` again.
- **Setup cannot find a disk or the network.** The drive letter of the virtio ISO is none of
  `D:` to `H:`, or the virtio-win release has no `w11` directory. Check the ISO's layout.
- **`deploy` fails at "Make sure Git for Windows is installed" with exit code -1978335157.**
  That is winget's `FAILED_TO_OPEN_ALL_SOURCES`: on a fresh guest its sources are not set up for
  the SSH session. `deploy` now repairs the sources, retries and falls back to the official
  installer. If it still fails, the task output shows winget's own messages; run
  `winget source update` in the guest (from an RDP session) and run `deploy` again.
- **`deploy` fails at "Install the C++ tools for Unreal Engine".** Ansible's first line only says
  `Unknown error`. The step's message is in the `error` output below it. It has the installer's exit code,
  what it means, the tools that are still missing and the installer's own errors. Its full logs are the
  `dd_*.log` files in the folder the message names. Fix the cause and run `deploy` again: it
  continues with what is missing. If the Visual Studio Installer is open in the guest, close it first.
- **<a id="wsl-and-docker-desktop"></a>WSL and Docker Desktop.** Docker Desktop with the WSL2 engine
  cannot start without WSL, and shows "WSL not installed. Install it by running wsl --install in an
  administrative PowerShell, then select Restart". The play installs WSL before the devtools step, with
  one reboot, and its final check fails with a pointer here when `wsl --status` does not succeed. To
  repair a guest by hand, download `wsl.<version>.x64.msi` from the
  [WSL releases](https://github.com/microsoft/WSL/releases), install it in an administrative PowerShell
  with `msiexec /i <file> /qn /norestart`, reboot, and run `deploy` again; the check then passes. **The play never launches Docker Desktop's GUI**. A Docker Desktop window on the console
  desktop comes from Docker's own start at sign-in or from someone opening it, not from `deploy`, and
  closing it does not stop `deploy`.
- **Remove it.** Stop the VM, remove the `prevent_destroy` guard, `terraform destroy`, then
  remove the mappings with `pvesh delete /cluster/mapping/pci/rtx5080-gpu` (and `-audio`).

## Not verified

`provision` and `finish-install` built the VM on Dec 11, 2026, and a full `deploy` ended without a failed step
on Dec 17, 2026. Two more ended without a failed step on Dec 22, 2026. SSH did not answer before the first, so
`deploy` ran `enable-ssh` through the guest agent, and it set up the SSH server. The local tests
(`yarn nx run windows-dev:test`) run the scripts against stand-ins, not against Windows or `pve-next`. These have never
run on windows-dev or its host:

- **[Trim](#trim).** The steps, `deploy-trim`, `verify` and the trim by hand have run only against stand-ins. Also
  not tried: whether `Optimize-Volume -ReTrim` sends anything while delete notifications are off, which is why the
  trim by hand turns them on around it.
- **48 GiB and 32 cores.** Set in `provision.tf` on 2026-12-22. Nobody has recorded applying them with
  `finish-install` and a **Reboot**, or Windows and the card starting with 32 cores.
- **`provision` and `finish-install` as they are now.** Both last ran on Dec 11, 2026. Added since then: the
  check that the host offers nested virtualization, the stop when the shared state does not hold the VM, and an
  apply that leaves the running VM alone.
- **The first sign-in as it is now.** Windows was installed with an earlier answer file. SSH first and then the
  guest tools, as two commands of their own, have not run in a Windows setup.
- **The Tailscale join with the key in `TAILSCALE_AUTH_KEY`.** No recorded `deploy` has joined windows-dev that way.
  It is unknown whether windows-dev removes its temporary key file when the deploy is killed during the join.
- **The automatic sign-in at boot.** `deploy` sets it up, but nobody has recorded a restart of the VM since then.
- **A nightly Infinitary update that installs a release.** The first run, on Dec 16, 2026, found no newer stable
  release.
- **[sudo](#sudo) with UAC on.** Two `deploy` runs on Dec 22, 2026 turned sudo on from off, kept Inline, and
  their checks passed. With UAC off, `sudo whoami` over SSH printed `You are not allowed to run sudo`. No run
  has used sudo with UAC on.
