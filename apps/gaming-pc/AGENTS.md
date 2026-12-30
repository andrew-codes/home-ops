# Gaming PC

See [README.md](README.md) for prerequisites, the target list, and the
transport-sensitive tasks to be careful with when editing `scripts/deploy.yml`.

`yarn nx deploy gaming-pc` and `yarn nx pre-deploy gaming-pc` both act on the real machine
the captain uses. Never run either, and never run `ansible-playbook` against it
without `--check`.

# Connection Configuration

The deploy reaches the machine over the OpenSSH server built into Windows, not
WinRM. Keep the playbook connection-agnostic: transport settings belong in the
connection variables `scripts/deploy.ts` passes to the play, never in
`scripts/deploy.yml`.

Do not rely on WinRM as a recovery path. This app uses SSH, and the machine is
physically accessible if an SSH change locks the deploy out; see "Why that risk
was accepted" in [README.md](README.md).

Two values must stay in step, or every task fails to connect:

- `ansible_shell_type` in `scripts/deploy.ts`
- the `DefaultShell` registry value the playbook pins to `powershell.exe`

The playbook must not set `ansible_password`. Ansible authenticates with a key,
and setting that variable makes the SSH connection plugin demand `sshpass`. The
Windows account password is a play variable, `windows_password`, used for
`become`/`runas` and the sign-in settings. It, the other passwords and the
authorized keys reach the play through `runPlaybook`'s `secretVars`, in
`ansible-playbook`'s environment: never write them to a file or put them on a
command line.

# Software and Windows settings

The software list is [src/software.ps1](src/software.ps1), not the playbook.
Add and remove packages there. Prefer winget; the three exceptions and why they
are exceptions are in [README.md](README.md).

`software.ps1` runs twice, `-Phase Machine` elevated and `-Phase User` not.
Elevation is per-process, so a package goes in the phase that matches where it
must install - machine-scope installers elevated, MSIX and per-user installers
not. Putting one in the wrong phase installs it into the wrong hive.

Every step must be idempotent, and `win_shell` is the usual way that breaks:
it reports `changed` on every run. Where a setting has no naturally idempotent
module, use `ansible.windows.win_powershell` and set `$Ansible.Changed` from a
real comparison, as `Disable sleep and hibernation` and `Auto-hide taskbar` do.

# Validating without the machine

Nothing here can be run against the real gaming PC (see above), so validate
statically. From the repo root:

```bash
# Playbook parses and every module name resolves.
ansible-playbook apps/gaming-pc/scripts/deploy.yml -i <inventory> --syntax-check

# Every PowerShell file parses. Needs pwsh; there is none on the Mac by
# default, and a standalone build unpacked into a temp directory is enough.
pwsh -NoProfile -Command '
  Get-ChildItem apps/gaming-pc/src -Filter *.ps1 | ForEach-Object {
    $e = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$null, [ref]$e)
    if ($e.Count) { $_.Name; $e | ForEach-Object { $_.Message } }
  }'
```

The PowerShell embedded in `deploy.yml` and `scripts/tasks/*.yml` is not covered
by either: it is only parsed on the target host at run time, so extract the
`script:` blocks and parse them the same way before trusting a change to them.

A step that only a real Windows host can prove can still run on a disposable one:
`tests/nut-client.check.yml` runs `scripts/tasks/nut-client.yml` on windows-dev
over the same SSH transport and `become`.

# Configuring a Windows app with no CLI or plain config file

`src/nut-client.ps1` (WinNUT-Client) is the precedent: don't assume where or how an
app stores its settings from source alone, even its own published source - a
reflection-based approach here was written and reviewed against WinNUT-Client's
GitHub `main` branch, and failed completely against a real host because `main` was
ahead of every actual release, including the one winget currently publishes.
Confirm the real mechanism empirically instead: change one setting in the app's own
UI and diff real state before and after (a registry export diff found this app's
actual flat `HKCU:\Software\WinNUT\...` key tree in minutes, once GitHub archaeology
had already burned much more time chasing a schema that doesn't exist in any
shipped release). Reuse whichever mechanism that reveals - registry keys here,
reflection into a compiled Settings class elsewhere - before inventing a new one for
the next installed-but-unscriptable Windows app.

# Adding a deploy step that runs a script

Run it from `gaming_pc_scripts_dir`, the deploy's own copy of `src/`, never from
`developer\tools`: the nightly self-update can put the latest release there in the
middle of a deploy. A step that changes something the nightly self-update also
changes belongs in `src/deploy-update.ps1`, which holds the lock against it. See
[README.md](README.md#deploying-src-scripts-to-the-machine).

# Adding a scheduled task for a GUI app

`Start-DXL` (in `src/install.ps1`) is the precedent for a task that launches a
visible app rather than running headless maintenance like `Update-Gaming-PC`:
it runs `LogonType Interactive` / `RunLevel Limited` at the logged-in user's
own logon, not `ServiceAccount`/`SYSTEM`, because a SYSTEM-run task cannot
reach the interactive desktop a GUI app needs. Verify a new app's actual
elevation requirement (its README/docs) empirically rather than copying
`Update-Gaming-PC`'s `Highest`/`SYSTEM` settings by default - see
`src/dxl.ps1` and the DXL row in [README.md](README.md#software-the-deploy-installs)
for how that was confirmed for DXL.

The deploy itself cannot start a GUI app: a process it starts runs in its SSH
session, with no desktop, and may end with it. Start the app's Interactive task
instead (`Start-ScheduledTask`), as `src/dxl.ps1` and `src/nut-client.ps1` do.
That call only asks, and Windows can begin the start after the deploy has ended, when the
nightly self-update or the next deploy is running. If the task runs a script that touches what
those change, let the script take the update lock itself, as `src/launch-dxl.ps1` does. Give the
deploy its own task that runs a kept copy of the script, and name both after the script's
contents, like `Start-DXL-After-Deploy-<version>`: the nightly self-update replaces the scripts
in `developer\tools`, a later deploy deletes the deploy's own copy, and Windows can drop a start
that waits when its task is registered again.
Anything that uses DPAPI (`ProtectedData`, CurrentUser) needs `become` too: the
key-authenticated SSH logon has no password to unlock it.

# Metrics and sensors

`src/monitoring.ps1` installs windows_exporter, PresentMon (via `src/fps-exporter.ps1`) and
OhmGraphite, and [README.md](README.md#metrics-and-sensors) says what each costs and risks. The
rules that are not obvious from the code:

- Versions and SHA-256 hashes are pinned at the top of `monitoring.ps1`. Bump them there.
- Binaries and the SYSTEM task's scripts live in `C:\ProgramData\gaming-pc\monitoring`, never in
  `developer\tools` or the deploy's own copy of `src/`, because the deploy deletes what is not
  from `src/` in both. The monitoring directory is locked to administrators: a SYSTEM task runs
  what is in it.
- OhmGraphite stays CPU-class only. FanControl already polls the same hardware and controls fans
  through the Super I/O, so do not enable its motherboard, storage or GPU classes.
- No "PC down" alert: the PC is off most of the day. `TargetDown` skips the `gaming-pc` job.
- `yarn nx test gaming-pc` needs `pwsh`, `ansible-playbook`, Docker and `yq`. Run it after touching
  the FPS scripts, `deploy-update.ps1`, `nightly-update.ps1`, `update-lock.ps1`, `install.ps1`,
  `run.ps1`, `dxl.ps1`, `launch-dxl.ps1`, the WinNUT-Client step or the thermal alert rules.

# Confluence Sync

When making changes to `scripts/deploy.yml`, update the Confluence page
[Gaming PC Setup](https://smithsimms.atlassian.net/wiki/spaces/HA/pages/113573889)
in the Home Ops space to reflect those changes. This includes:

- New or removed software packages
- Changes to Windows Update configuration
- Changes to SSH, firewall, or registry settings
- Changes to prerequisites or how the deploy is run
- Any new tasks or removed tasks

That space is read by people outside the family. Follow the rule under "Documentation" in the
[root AGENTS.md](../../AGENTS.md#documentation), and run `scripts/bin/docs-check.py` on the whole text before
you publish; when it fails, do not publish.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
