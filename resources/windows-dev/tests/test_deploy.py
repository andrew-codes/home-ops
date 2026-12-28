"""Checks of src/deployment/deploy.yml that need no Windows host.

The playbook only runs against the guest, so these read it with `ansible-playbook
--list-tasks`: the devtools tasks exist and run in the order they depend on (Git,
then the repos directory, then the clone, then the setup). Skipped without
`ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/windows-dev.
"""

import ctypes
import itertools
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "deploy.yml"
ANSIBLE = shutil.which("ansible-playbook")
PWSH = shutil.which("pwsh")


def plays_of(path):
    """A playbook's or a task file's YAML, read by ansible's own loader."""
    out = subprocess.run(
        [
            shutil.which("ansible"),
            "localhost",
            "--inventory",
            "localhost,",
            "--connection",
            "local",
            "--module-name",
            "debug",
            "--args",
            'msg={{ lookup("file", playbook) | from_yaml }}',
            "--extra-vars",
            json.dumps({"playbook": str(path)}),
        ],
        check=True,
        capture_output=True,
        text=True,
        env={**os.environ, "ANSIBLE_LOCALHOST_WARNING": "false"}, stdin=subprocess.DEVNULL).stdout
    return json.loads(out[out.index("=>") + 2 :])["msg"]


def with_files(script):
    """A task's script with each file it looks up put in, as Ansible's lookup puts it."""
    return re.sub(
        r"\{\{ lookup\('ansible\.builtin\.file', '(files/[^']+)'\) \}\}",
        lambda m: (PLAYBOOK.parent / m.group(1)).read_text(),
        script)


def final_check_stand_ins(smi, cards=("OK",), wsl_exit=0):
    """Stand-ins for what the final check reads besides the registry: one RTX 5080 for each status
    in `cards`, nvidia-smi as the shell script `smi` (written here), RDP listening and wsl.exe."""
    smi.write_text("#!/bin/sh\n" + "echo 'NVIDIA GeForce RTX 5080, 570.00'\n" * len(cards))
    smi.chmod(0o755)
    devices = ", ".join(
        "[pscustomobject]@{ InstanceId = 'PCI\\VEN_10DE&DEV_2C02'; FriendlyName = 'NVIDIA GeForce RTX 5080'; Status = '%s' }" % status
        for status in cards)
    return (
        f"function Get-PnpDevice {{ [CmdletBinding()] param($Class) @({devices}) }}\n"
        "function Get-PnpDeviceProperty { [CmdletBinding()] param($InstanceId, $KeyName) [pscustomobject]@{ Data = 43 } }\n"
        f"function Get-Command {{ [CmdletBinding()] param($Name) [pscustomobject]@{{ Source = '{smi}' }} }}\n"
        "function Get-NetTCPConnection { [CmdletBinding()] param($LocalPort, $State) [pscustomobject]@{ LocalPort = 3389 } }\n"
        f"function wsl.exe {{ 'WSL stand-in output'; $global:LASTEXITCODE = {wsl_exit} }}\n"
    )


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DevtoolsTasksTests(unittest.TestCase):
    def names(self):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", "--extra-vars", "windows_timezone=UTC", str(PLAYBOOK)],
            check=True,
            capture_output=True,
            text=True, stdin=subprocess.DEVNULL).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line]

    def test_devtools_tasks_run_in_dependency_order(self):
        names = self.names()
        wanted = [
            "Make sure Git for Windows is installed",
            "Create the repos directory",
            "Clone or update the devtools repo",
            "Install and configure devtools",
        ]
        positions = [names.index(name) for name in wanted]
        self.assertEqual(positions, sorted(positions))

    def test_nvidia_runs_before_the_single_reboot_and_the_check(self):
        names = self.names()
        wanted = [
            "Turn User Account Control off",
            "Install the latest NVIDIA Game Ready driver",
            "Install the NVIDIA app",
            "Enable the Hyper-V Windows features",
            "Reboot once when UAC or Hyper-V changed or Windows asks for it",
            "Check the NVIDIA driver, the RTX 5080, RDP, UAC and sudo",
        ]
        positions = [names.index(name) for name in wanted]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(sum("Reboot" in n for n in names), 1)

    def render(self, value, variables):
        out = subprocess.run(
            [
                shutil.which("ansible"),
                "localhost",
                "--inventory",
                "localhost,",
                "--connection",
                "local",
                "--module-name",
                "debug",
                "--args",
                json.dumps({"msg": value}),
                "--extra-vars",
                json.dumps(variables),
            ],
            check=True,
            capture_output=True,
            text=True,
            env={**os.environ, "ANSIBLE_LOCALHOST_WARNING": "false"}, stdin=subprocess.DEVNULL).stdout
        return json.loads(out[out.index("=>") + 2 :])["msg"]

    def reboots(self, uac, hyperv, pending, wsl=False):
        (reboot,) = [t for t in self.tasks() if "ansible.windows.win_reboot" in t]
        variables = {
            "uac_setting": {"changed": uac},
            "hyperv_feature": {"changed": hyperv},
            "wsl_install": {"changed": wsl},
            "cpp_tools": {"result": {"restart": False}},
            "reboot_pending": {"result": pending},
        }
        return self.render("{{ " + reboot["when"] + " }}", variables)

    def test_the_single_reboot_fires_when_the_hyperv_features_changed(self):
        self.assertTrue(self.reboots(uac=False, hyperv=True, pending=False))

    def test_the_single_reboot_fires_when_the_wsl_install_changed_something(self):
        self.assertTrue(self.reboots(uac=False, hyperv=False, pending=False, wsl=True))

    def test_the_single_reboot_fires_for_uac_or_a_pending_reboot_and_not_otherwise(self):
        self.assertTrue(self.reboots(uac=True, hyperv=False, pending=False))
        self.assertTrue(self.reboots(uac=False, hyperv=False, pending=True))
        self.assertFalse(self.reboots(uac=False, hyperv=False, pending=False))

    def test_wsl_is_installed_before_the_single_reboot_and_the_devtools_step(self):
        names = self.names()
        wanted = [
            "Install WSL without a distribution",
            "Check whether Windows needs a reboot",
            "Reboot once when UAC or Hyper-V changed or Windows asks for it",
            "Check the NVIDIA driver, the RTX 5080, RDP, UAC and sudo",
            "Say how to follow the devtools setup",
            "Install and configure devtools",
        ]
        positions = [names.index(name) for name in wanted]
        self.assertEqual(positions, sorted(positions))

    def test_the_devtools_step_message_renders_the_log_command_and_the_estimate(self):
        (task,) = [t for t in self.tasks() if t.get("name") == "Say how to follow the devtools setup"]
        msg = self.render(
            task["ansible.builtin.debug"]["msg"],
            {"windows_devtools_timeout": 5400, "ansible_user": "andrew", "inventory_hostname": "windows-dev"},
        )
        text = "\n".join(msg)
        self.assertIn("about 15 minutes on a fresh VM (measured at about 13)", text)
        self.assertIn("up to 90 minutes", text)
        self.assertIn(
            "ssh andrew@windows-dev 'Get-Content -Wait $env:USERPROFILE\\.windows-dev\\devtools-setup.log'", text
        )

    def run_final_check(self, wsl_exit=0, cards=("OK",)):
        """Runs the real final-check script as win_powershell does, in a runspace of its own whose
        $Ansible.Result starts as an empty object, with stand-ins for the Windows cmdlets and one
        RTX 5080 for each status in `cards`, on a guest with UAC off and sudo on as deploy leaves
        it and no sudo policy, whose key Get-ItemProperty cannot find as on Windows. Prints the
        result as the JSON the module returns."""
        (task,) = [t for t in self.tasks() if t.get("name", "").startswith("Check the NVIDIA driver")]
        script = with_files(task["ansible.windows.win_powershell"]["script"])
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "System32").mkdir()
            (root / "System32" / "sudo.exe").write_text("")
            harness = root / "harness.ps1"
            harness.write_text(
                f"$env:SystemRoot = '{root}'\n"
                "$ps = [PowerShell]::Create()\n"
                "$ps.Runspace.SessionStateProxy.SetVariable('Ansible', [pscustomobject]@{ Changed = $true; Result = @{} })\n"
                "$null = $ps.AddScript(@'\n"
                + final_check_stand_ins(root / "nvidia-smi.exe", cards, wsl_exit)
                + "function Get-ItemProperty { [CmdletBinding()] param($Path, $Name)\n"
                "  switch ($Path) {\n"
                "    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' { [pscustomobject]@{ EnableLUA = 0 } }\n"
                "    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Sudo' { [pscustomobject]@{ Enabled = 1 } }\n"
                "    default { $PSCmdlet.WriteError([System.Management.Automation.ErrorRecord]::new(\n"
                "      [System.Management.Automation.ItemNotFoundException]::new(\"Cannot find path '$Path' because it does not exist.\"),\n"
                "      'PathNotFound', 'ObjectNotFound', $Path)) } } }\n"
                "'@).Invoke()\n"
                "$ps.Commands.Clear()\n"
                f"$null = $ps.AddScript(@'\n{script}\n'@)\n"
                "try { $null = $ps.Invoke() } catch { Write-Output \"THROWN=$($_.Exception.InnerException.Message)\"; exit 1 }\n"
                "ConvertTo-Json -InputObject $ps.Runspace.SessionStateProxy.GetVariable('Ansible').Result\n"
            )
            return subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                capture_output=True,
                text=True, stdin=subprocess.DEVNULL)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_the_final_check_passes_when_wsl_answers(self):
        result = self.run_final_check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('"WSL answers wsl --status"', result.stdout)

    # A deploy stopped at the report because the check handed it an empty object, not a list.
    # The rule: whatever cards Windows lists, the check stops with its reason or the report
    # prints a line for each card. Every list of up to three cards, each working or stopped.
    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_the_report_prints_a_line_for_each_card_or_the_check_says_what_is_wrong(self):
        (report,) = [t for t in self.tasks() if t.get("name") == "Report what Windows sees"]
        cpp_tools = "Visual Studio 2022 Build Tools 17.14.38010.16 with MSVC 14.44.35230.0"
        for cards in (c for n in range(4) for c in itertools.product(("OK", "Error"), repeat=n)):
            with self.subTest(cards=cards):
                check = self.run_final_check(cards=cards)
                if not cards:
                    self.assertIn("THROWN=Windows lists no NVIDIA display adapter", check.stdout)
                elif "Error" in cards:
                    self.assertIn("THROWN=The NVIDIA adapter 'NVIDIA GeForce RTX 5080' is Error (problem code 43)", check.stdout)
                else:
                    self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
                    lines = self.render(report["ansible.builtin.debug"]["msg"], {
                        "gpu_check": {"result": json.loads(check.stdout)}, "cpp_tools_check": {"result": cpp_tools}})
                    self.assertEqual(lines, ["NVIDIA GeForce RTX 5080 (OK)"] * len(cards) + [
                        "nvidia-smi: " + " ".join(["NVIDIA GeForce RTX 5080, 570.00"] * len(cards)),
                        "RDP listens on 3389",
                        "UAC is off (EnableLUA=0)",
                        "sudo is on (In a new window)",
                        "WSL answers wsl --status",
                        cpp_tools,
                    ])

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_the_final_check_fails_loudly_without_wsl_and_points_at_the_readme(self):
        result = self.run_final_check(wsl_exit=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("THROWN=WSL is not working (wsl --status exit code 1)", result.stdout)
        self.assertIn("WSL stand-in output", result.stdout)
        self.assertIn("'WSL and Docker Desktop' in resources/windows-dev/README.md", result.stdout)

    def tasks(self):
        return [task for play in self.plays() for entry in play["tasks"] for task in entry.get("block", [entry])]

    def play(self):
        (play,) = self.plays()
        return play

    def plays(self):
        return plays_of(PLAYBOOK)

    # Tools setup/windows.sh installs through winget (plus Volta and Go): the contract the
    # devtools task must verify, taken from the user's intent that devtools ends up installed.
    DEVTOOLS = [
        "git", "rg", "fd", "eza", "fzf", "jq", "yq", "lazygit", "nvim", "uv", "shfmt",
        "shellcheck", "gh", "kubectl", "terraform", "volta", "go", "starship", "wezterm",
    ]

    def run_devtools_task(self, exit_code, missing=(), warnings=(), default_search=0, winget_search=0):
        """Runs the real task script under pwsh against a fake Windows layout and a fake bash."""
        scripts = [
            task["ansible.windows.win_powershell"]["script"]
            for task in self.tasks()
            if task.get("name") == "Install and configure devtools"
        ]
        self.assertEqual(len(scripts), 1)
        include = "{{ lookup('ansible.builtin.file', 'files/winget.ps1') }}"
        self.assertIn(include, scripts[0])
        script = scripts[0].replace(include, (PLAYBOOK.parent / "files" / "winget.ps1").read_text())
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            program_files = root / "pf"
            profile = root / "home"
            repos = root / "repos"
            for d in (program_files / "Git" / "bin", program_files / "Go" / "bin", profile, repos / "devtools", root / "bin"):
                d.mkdir(parents=True)
            log_lines = "\n".join(warnings)
            bash = program_files / "Git" / "bin" / "bash.exe"
            bash.write_text(
                "#!/bin/sh\n"
                f'echo "$2" > "{root}/bash-args"\n'
                'mkdir -p "$HOME/.windows-dev"\n'
                f'printf \'%s\\nsetup output line\\n\' "{log_lines}" > "$HOME/.windows-dev/devtools-setup.log"\n'
                f"exit {exit_code}\n"
            )
            winget = root / "bin" / "winget.exe"
            winget.write_text(
                "#!/bin/sh\n"
                f'echo "$*" >> "{root}/winget-calls"\n'
                'case "$*" in\n'
                f'  "search "*"--source winget"*) exit {winget_search} ;;\n'
                f'  "search "*) exit {default_search} ;;\n'
                "esac\n"
                "exit 0\n"
            )
            for tool in self.DEVTOOLS:
                if tool not in missing:
                    (program_files / "Go" / "bin" / tool).write_text("#!/bin/sh\nexit 0\n")
            for f in [bash, winget, *(program_files / "Go" / "bin").iterdir()]:
                f.chmod(0o755)
            harness = root / "harness.ps1"
            harness.write_text(
                "$ErrorActionPreference = 'Stop'\n"
                "$Ansible = [pscustomobject]@{ Changed = $false; Result = $null }\n"
                f"$sb = [scriptblock]::Create(@'\n{script}\n'@)\n"
                f"& $sb '{repos}' 'personal'\n"
                "$Ansible.Result | ForEach-Object { Write-Output \"RESULT: $_\" }\n"
            )
            env = {
                "PATH": f"{root / 'bin'}:/usr/bin:/bin",
                "HOME": str(profile),
                "USERPROFILE": str(profile),
                "LOCALAPPDATA": str(profile / "local"),
                "ProgramFiles": str(program_files),
            }
            result = subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                capture_output=True,
                text=True,
                env=env, stdin=subprocess.DEVNULL)
            args = (root / "bash-args").read_text() if (root / "bash-args").exists() else ""
            calls = root / "winget-calls"
            self.winget_calls = calls.read_text() if calls.exists() else ""
            return result, args

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_devtools_task_passes_when_setup_succeeds_and_every_tool_is_on_path(self):
        result, args = self.run_devtools_task(0, warnings=["WARNING: Raycast skipped"])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(args.startswith("./setup.sh --profile personal"), args)
        self.assertIn(f"all {len(self.DEVTOOLS)} expected tools are on PATH", result.stdout)
        self.assertIn("RESULT: WARNING: Raycast skipped", result.stdout)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_devtools_task_removes_msstore_only_when_it_alone_breaks_winget(self):
        result, _ = self.run_devtools_task(0, default_search=1, winget_search=0)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("source remove --name msstore", self.winget_calls)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_devtools_task_keeps_msstore_when_the_search_fails_for_an_unrelated_reason(self):
        for default_search, winget_search in ((1, 1), (0, 0)):
            result, _ = self.run_devtools_task(0, default_search=default_search, winget_search=winget_search)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertNotIn("source remove", self.winget_calls)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_devtools_task_fails_when_setup_exits_zero_but_a_tool_is_missing(self):
        result, _ = self.run_devtools_task(0, missing=("volta",), warnings=["WARNING: Volta.Volta failed"])
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("missing from PATH: volta", output)
        self.assertIn("WARNING: Volta.Volta failed", output)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_devtools_task_fails_with_bashs_exit_code_and_the_log_tail(self):
        result, _ = self.run_devtools_task(3)
        self.assertNotEqual(result.returncode, 0)
        output = result.stdout + result.stderr
        self.assertIn("exit code 3", output)
        self.assertIn("setup output line", output)

    def run_hyperv_task(self, name, prelude, params=None):
        """Runs a Hyper-V task script under pwsh with stand-ins for the Windows cmdlets."""
        (task,) = [t for t in self.tasks() if t.get("name") == name]
        script = task["ansible.windows.win_powershell"]["script"]
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            harness = root / "harness.ps1"
            harness.write_text(
                "$ErrorActionPreference = 'Stop'\n"
                "$Ansible = [pscustomobject]@{ Changed = $false; Result = $null }\n"
                "$script:enableCalls = @()\n"
                f"{prelude}\n"
                f"$sb = [scriptblock]::Create(@'\n{script}\n'@)\n"
                "try { & $sb " + (params or "") + " } catch { Write-Output \"THROWN=$($_.Exception.Message)\" }\n"
                "Write-Output \"CHANGED=$($Ansible.Changed)\"\n"
                "$Ansible.Result | ForEach-Object { Write-Output \"RESULT: $_\" }\n"
                "Write-Output \"ENABLE_CALLS=$($script:enableCalls -join '|')\"\n"
            )
            return subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                capture_output=True,
                text=True, stdin=subprocess.DEVNULL).stdout

    ENABLE = "Enable the Hyper-V Windows features"
    FEATURES = "@('Microsoft-Hyper-V','Microsoft-Hyper-V-Hypervisor','Microsoft-Hyper-V-Services')"

    def enable(self, states, enable_body="$null"):
        prelude = (
            f"$states = @{{ {states} }}\n"
            "function Get-WindowsOptionalFeature { param([switch]$Online, $FeatureName) [pscustomobject]@{ State = $states[$FeatureName] } }\n"
            "function Enable-WindowsOptionalFeature { param([switch]$Online, $FeatureName, [switch]$All, [switch]$NoRestart)\n"
            "  $script:enableCalls += \"$FeatureName all=$All norestart=$NoRestart\"\n"
            f"  {enable_body} }}\n"
        )
        return self.run_hyperv_task(self.ENABLE, prelude, f"'Microsoft-Hyper-V-All' {self.FEATURES}")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_enable_installs_the_parent_without_restarting_when_a_feature_is_off(self):
        out = self.enable("'Microsoft-Hyper-V'='Enabled'; 'Microsoft-Hyper-V-Hypervisor'='Disabled'; 'Microsoft-Hyper-V-Services'='Disabled'")
        self.assertIn("CHANGED=True", out)
        self.assertIn("ENABLE_CALLS=Microsoft-Hyper-V-All all=True norestart=True", out)
        self.assertIn("Microsoft-Hyper-V-Hypervisor, Microsoft-Hyper-V-Services", out)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_enable_receives_the_parent_and_every_feature_the_playbook_declares(self):
        (task,) = [t for t in self.tasks() if t.get("name") == self.ENABLE]
        params = self.render(task["ansible.windows.win_powershell"]["parameters"], self.play()["vars"])
        features = params["Features"]
        for feature in ("Microsoft-Hyper-V", "Microsoft-Hyper-V-Hypervisor", "Microsoft-Hyper-V-Services", "Microsoft-Hyper-V-Management-PowerShell"):
            self.assertIn(feature, features)
        quoted = ",".join(f"'{f}'" for f in features)
        states = "; ".join(f"'{f}'='Disabled'" for f in features)
        prelude = (
            f"$states = @{{ {states} }}\n"
            "function Get-WindowsOptionalFeature { param([switch]$Online, $FeatureName) [pscustomobject]@{ State = $states[$FeatureName] } }\n"
            "function Enable-WindowsOptionalFeature { param([switch]$Online, $FeatureName, [switch]$All, [switch]$NoRestart)\n"
            "  $script:enableCalls += \"$FeatureName all=$All norestart=$NoRestart\" }\n"
        )
        out = self.run_hyperv_task(self.ENABLE, prelude, f"'{params['Parent']}' @({quoted})")
        self.assertIn("CHANGED=True", out)
        self.assertIn(f"ENABLE_CALLS={params['Parent']} all=True norestart=True", out)
        self.assertEqual(params["Parent"], "Microsoft-Hyper-V-All")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_enable_changes_nothing_when_every_feature_is_on(self):
        out = self.enable("'Microsoft-Hyper-V'='Enabled'; 'Microsoft-Hyper-V-Hypervisor'='Enabled'; 'Microsoft-Hyper-V-Services'='Enabled'")
        self.assertIn("CHANGED=False", out)
        self.assertIn("ENABLE_CALLS=\n", out)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_enable_failure_points_at_nested_virtualization_in_the_readme(self):
        out = self.enable(
            "'Microsoft-Hyper-V'='Disabled'; 'Microsoft-Hyper-V-Hypervisor'='Disabled'; 'Microsoft-Hyper-V-Services'='Disabled'",
            "throw 'The processor does not support virtualization.'",
        )
        self.assertIn("THROWN=Windows could not enable", out)
        self.assertIn("The processor does not support virtualization.", out)
        self.assertIn("Hyper-V and nested virtualization", out)
        self.assertIn("CHANGED=False", out)

    CHECK = "Check that Hyper-V runs and can manage VMs"

    def check(self, hypervisor=True, vmms="Running", commands=("Get-VM", "New-VM"), get_vm="$null"):
        service = (
            "function Get-Service { param($Name, $ErrorAction) "
            + (f"[pscustomobject]@{{ Status = '{vmms}' }}" if vmms else "$null")
            + " }\n"
        )
        defined = "".join(f"function {c} {{ {get_vm if c == 'Get-VM' else '$null'} }}\n" for c in commands)
        prelude = (
            f"function Get-CimInstance {{ param($ClassName) [pscustomobject]@{{ HypervisorPresent = ${str(hypervisor).lower()} }} }}\n"
            + service
            + defined
        )
        return self.run_hyperv_task(self.CHECK, prelude)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_check_passes_when_the_hypervisor_runs_vmms_is_up_and_the_module_works(self):
        out = self.check()
        self.assertNotIn("THROWN=", out)
        self.assertIn("RESULT: The hypervisor is running", out)
        self.assertIn("RESULT: vmms is Running", out)
        self.assertIn("CHANGED=False", out)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_check_names_nested_virtualization_and_the_readme_when_the_hypervisor_is_not_running(self):
        out = self.check(hypervisor=False, vmms="Stopped")
        self.assertIn("THROWN=Hyper-V is not running here", out)
        self.assertIn("no running hypervisor", out)
        self.assertIn("vmms) is Stopped", out)
        self.assertIn("nested virtualization", out)
        self.assertIn("resources/windows-dev/README.md", out)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_check_fails_when_the_features_or_the_module_are_missing(self):
        out = self.check(vmms=None, commands=("Get-VM",))
        self.assertIn("vmms) is not installed", out)
        self.assertIn("New-VM is not available", out)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_hyperv_check_fails_when_get_vm_fails(self):
        out = self.check(get_vm="throw 'access denied'")
        self.assertIn("Get-VM failed: access denied", out)

    def run_wsl_task(
        self,
        status=0,
        msi_exit=0,
        features=("Disabled", "Disabled"),
        have_wsl=True,
        installed_package=False,
        signature=("Valid", "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond"),
        assets=("wsl.3.0.5.0.arm64.msi", "wsl.3.0.5.0.x64.msi"),
    ):
        """Runs the real WSL task script under pwsh with stand-ins for wsl.exe, DISM, GitHub and msiexec."""
        (task,) = [t for t in self.tasks() if t.get("name") == "Install WSL without a distribution"]
        script = task["ansible.windows.win_powershell"]["script"]
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "bin").mkdir()
            if have_wsl:
                wsl = root / "bin" / "wsl.exe"
                wsl.write_text(
                    "#!/bin/sh\n"
                    f'echo "$*" >> "{root}/wsl-calls"\n'
                    'case "$1" in\n'
                    f"  --status) echo status output; exit {status} ;;\n"
                    "esac\n"
                    "exit 0\n"
                )
                wsl.chmod(0o755)
            states = dict(zip(("Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform"), features))
            state_pairs = "; ".join("'%s' = '%s'" % (k, v) for k, v in states.items())
            asset_list = ", ".join(
                "[pscustomobject]@{ name = '%s'; browser_download_url = 'https://example.test/%s' }" % (a, a)
                for a in assets
            )
            package = (
                "[pscustomobject]@{ DisplayName = 'Windows Subsystem for Linux'; DisplayVersion = '3.0.5' }"
                if installed_package
                else "[pscustomobject]@{ DisplayName = 'Git'; DisplayVersion = '2.50' }"
            )
            harness = root / "harness.ps1"
            harness.write_text(
                "$ErrorActionPreference = 'Stop'\n"
                f"$states = @{{ {state_pairs} }}\n"
                "function Get-WindowsOptionalFeature { param([switch]$Online, $FeatureName) [pscustomobject]@{ State = $states[$FeatureName] } }\n"
                f"function Enable-WindowsOptionalFeature {{ param([switch]$Online, $FeatureName, [switch]$NoRestart) "
                f"Add-Content '{root}/feature-calls' \"$FeatureName NoRestart=$($NoRestart.IsPresent)\" }}\n"
                f"function Get-ItemProperty {{ param($Path) {package} }}\n"
                "function Invoke-RestMethod { param($Uri, [switch]$UseBasicParsing, $Headers) "
                f"Add-Content '{root}/web-calls' \"GET $Uri\"; "
                f"[pscustomobject]@{{ tag_name = '3.0.5'; assets = @({asset_list}) }} }}\n"
                "function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) "
                f"Add-Content '{root}/web-calls' \"GET $Uri\"; Set-Content -Path $OutFile -Value 'msi' }}\n"
                f"function Get-AuthenticodeSignature {{ param($FilePath) [pscustomobject]@{{ Status = '{signature[0]}'; "
                f"SignerCertificate = [pscustomobject]@{{ Subject = '{signature[1]}' }} }} }}\n"
                "function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru) "
                f"Add-Content '{root}/msiexec-calls' \"$FilePath $($ArgumentList -join ' ')\"; "
                f"[pscustomobject]@{{ ExitCode = {msi_exit} }} }}\n"
                "$Ansible = [pscustomobject]@{ Changed = $false; Result = $null }\n"
                f"$sb = [scriptblock]::Create(@'\n{script}\n'@)\n"
                "try { & $sb } catch { Write-Output \"THROWN: $($_.Exception.Message)\" }\n"
                "Write-Output \"CHANGED: $($Ansible.Changed)\"\n"
                "Write-Output \"RESULT: $($Ansible.Result)\"\n"
            )
            result = subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                capture_output=True,
                text=True,
                env={"PATH": f"{root / 'bin'}:/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(root)}, stdin=subprocess.DEVNULL)
            read = lambda name: (root / name).read_text() if (root / name).exists() else ""
            calls = {n: read(n) for n in ("wsl-calls", "feature-calls", "web-calls", "msiexec-calls")}
            return result, calls

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_does_nothing_when_wsl_already_works(self):
        result, calls = self.run_wsl_task(status=0)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("CHANGED: False", result.stdout)
        self.assertEqual(calls["wsl-calls"].strip(), "--status")
        self.assertEqual(calls["feature-calls"], "")
        self.assertEqual(calls["web-calls"], "")
        self.assertEqual(calls["msiexec-calls"], "")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_enables_both_features_without_restart_and_installs_the_signed_x64_msi(self):
        result, calls = self.run_wsl_task(status=1)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("THROWN", result.stdout)
        self.assertIn("CHANGED: True", result.stdout)
        self.assertEqual(
            calls["feature-calls"].splitlines(),
            ["Microsoft-Windows-Subsystem-Linux NoRestart=True", "VirtualMachinePlatform NoRestart=True"],
        )
        self.assertEqual(
            calls["web-calls"].splitlines(),
            [
                "GET https://api.github.com/repos/microsoft/WSL/releases/latest",
                "GET https://example.test/wsl.3.0.5.0.x64.msi",
            ],
        )
        (msiexec,) = calls["msiexec-calls"].splitlines()
        self.assertRegex(msiexec, r'^msiexec\.exe /i "[^"]*wsl\.3\.0\.5\.0\.x64\.msi" /qn /norestart /L\*v ')
        # Only `wsl --status` is ever run: the installer is the MSI, not `wsl --install`.
        self.assertEqual(calls["wsl-calls"].strip(), "--status")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_leaves_features_that_are_already_on_or_pending_alone(self):
        result, calls = self.run_wsl_task(status=1, features=("Enabled", "EnablePending"))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls["feature-calls"], "")
        self.assertIn("msiexec.exe /i", calls["msiexec-calls"])

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_installs_when_wsl_exe_is_only_the_missing_stub(self):
        result, calls = self.run_wsl_task(have_wsl=False)
        self.assertNotIn("THROWN", result.stdout)
        self.assertIn("msiexec.exe /i", calls["msiexec-calls"])

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_does_not_download_again_when_the_package_waits_for_the_reboot(self):
        result, calls = self.run_wsl_task(status=1, features=("Enabled", "Enabled"), installed_package=True)
        self.assertNotIn("THROWN", result.stdout)
        # Changed, so the single reboot step fires and finishes the install.
        self.assertIn("CHANGED: True", result.stdout)
        self.assertIn("waits for the reboot", result.stdout)
        self.assertEqual(calls["web-calls"], "")
        self.assertEqual(calls["msiexec-calls"], "")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_accepts_the_reboot_required_exit_codes(self):
        for code in (3010, 1641):
            with self.subTest(code=code):
                result, _ = self.run_wsl_task(status=1, msi_exit=code)
                self.assertNotIn("THROWN", result.stdout)
                self.assertIn("CHANGED: True", result.stdout)
                self.assertIn(f"msiexec exit code {code}", result.stdout)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_fails_with_the_installer_log_when_msiexec_fails(self):
        result, _ = self.run_wsl_task(status=1, msi_exit=5)
        self.assertIn("THROWN: Installing wsl.3.0.5.0.x64.msi failed (msiexec exit code 5)", result.stdout)

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_refuses_an_installer_not_signed_by_microsoft(self):
        for signature in (("NotSigned", ""), ("Valid", "CN=Someone Else, O=Someone Else")):
            with self.subTest(signature=signature):
                result, calls = self.run_wsl_task(status=1, signature=signature)
                self.assertIn("THROWN: The downloaded WSL installer is not validly signed by Microsoft", result.stdout)
                self.assertEqual(calls["msiexec-calls"], "")

    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_wsl_task_fails_when_the_release_has_no_x64_msi(self):
        result, calls = self.run_wsl_task(status=1, assets=("wsl.3.0.5.0.arm64.msi",))
        self.assertIn("THROWN: The latest WSL release 3.0.5 has no x64 MSI.", result.stdout)
        self.assertEqual(calls["msiexec-calls"], "")

    def test_rdp_requires_network_level_authentication(self):
        regedit = "ansible.windows.win_regedit"
        settings = [
            task[regedit]
            for task in self.tasks()
            if regedit in task and task[regedit].get("name") == "UserAuthentication"
        ]
        self.assertEqual(len(settings), 1)
        self.assertTrue(settings[0]["path"].lower().endswith("\\winstations\\rdp-tcp"))
        self.assertEqual(str(settings[0]["data"]), "1")
        self.assertEqual(settings[0]["type"], "dword")


WINGET_PS1 = APP / "src" / "deployment" / "files" / "winget.ps1"
PWSH = shutil.which("pwsh")

FAKE_WINGET = """#!/bin/sh
# Fake winget: logs each call; `install` pops its exit code from $FAKE_DIR/install_codes.
echo "$*" >> "$FAKE_DIR/calls"
case "$1" in
  source)
    if [ "$2" = update ]; then exit "$(cat "$FAKE_DIR/update_code")"; fi
    exit 0 ;;
  install)
    code=$(head -n 1 "$FAKE_DIR/install_codes")
    sed -i.bak 1d "$FAKE_DIR/install_codes"
    echo "install output $code"
    exit "$code" ;;
esac
exit 0
"""


@unittest.skipUnless(PWSH, "pwsh is not installed")
class InstallWingetPackageTests(unittest.TestCase):
    """Runs files/winget.ps1 under pwsh against a fake winget executable.

    POSIX exit codes are 8 bit, so the fake reports the winget "sources failed"
    condition as 75 and the test points $script:WingetSourcesFailed at it.
    """

    SOURCES_FAILED = 75

    def run_install(self, update_code, install_codes):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            fake = tmp / "winget"
            fake.write_text(FAKE_WINGET)
            fake.chmod(0o755)
            (tmp / "update_code").write_text(str(update_code))
            (tmp / "install_codes").write_text("".join(f"{c}\n" for c in install_codes))
            (tmp / "calls").write_text("")
            script = (
                f". '{WINGET_PS1}'\n"
                f"$script:WingetSourcesFailed = {self.SOURCES_FAILED}\n"
                "$ErrorActionPreference = 'Stop'\n"
                "try {\n"
                f"  $r = Install-WingetPackage -Winget '{fake}' -Id Git.Git -Attempts 3 -DelaySeconds 0\n"
                "  Write-Output \"RESULT=$r\"\n"
                "} catch { Write-Output \"THROWN=$($_.Exception.Message)\" }\n"
            )
            out = subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                text=True,
                env={**os.environ, "FAKE_DIR": str(tmp)}, stdin=subprocess.DEVNULL).stdout
            calls = (tmp / "calls").read_text().splitlines()
            return out, calls

    def installs(self, calls):
        return [c for c in calls if c.startswith("install ")]

    def test_installs_from_the_winget_source_unattended(self):
        out, calls = self.run_install(0, [0])
        self.assertIn("RESULT=True", out)
        (install,) = self.installs(calls)
        for flag in ("--id Git.Git", "--exact", "--silent", "--source winget", "--accept-package-agreements", "--disable-interactivity"):
            self.assertIn(flag, install)

    def test_retries_when_the_sources_fail_to_open_then_succeeds(self):
        out, calls = self.run_install(0, [self.SOURCES_FAILED, 0])
        self.assertIn("RESULT=True", out)
        self.assertEqual(len(self.installs(calls)), 2)

    def test_returns_false_so_the_caller_can_fall_back_when_sources_never_open(self):
        out, calls = self.run_install(0, [self.SOURCES_FAILED] * 3)
        self.assertIn("RESULT=False", out)
        self.assertEqual(len(self.installs(calls)), 3)

    def test_returns_false_without_installing_when_the_source_cannot_be_updated(self):
        out, calls = self.run_install(1, [])
        self.assertIn("RESULT=False", out)
        self.assertEqual(self.installs(calls), [])
        self.assertIn("source reset --force", "\n".join(calls))

    def test_any_other_install_failure_throws_without_retrying(self):
        out, calls = self.run_install(0, [3])
        self.assertIn("THROWN=winget install Git.Git failed (exit code 3)", out)
        self.assertNotIn("RESULT=", out)
        self.assertEqual(len(self.installs(calls)), 1)


NVIDIA_APP_PS1 = APP / "src" / "deployment" / "files" / "nvidia-app.ps1"
# OpenSSH uses Windows PowerShell for deployment. Store PowerShell can start children outside the job.
WINDOWS_POWERSHELL = (
    pathlib.Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    if os.name == "nt" else None
)


@unittest.skipUnless(WINDOWS_POWERSHELL or PWSH, "PowerShell is not installed")
class WaitNvidiaAppInstallTests(unittest.TestCase):
    """Runs files/nvidia-app.ps1 with real stand-in processes."""

    @staticmethod
    def run_windows_wait(command, script, folder, timeout):
        windows = leftovers.windows_processes
        owner = os.environ[leftovers.OWNER]
        ctypes.set_last_error(0)
        job = windows.create_job(None, windows.job_name(folder, owner))
        status = ctypes.get_last_error()
        if not job:
            raise ctypes.WinError(status)
        try:
            if status == 183:  # ERROR_ALREADY_EXISTS
                raise FileExistsError("The NVIDIA wait fixture's Windows job already exists")
            # Do not start either stand-in before PowerShell joins this fixture's job.
            gate = "if ([Console]::In.ReadLine() -eq 'start') { & ([scriptblock]::Create($env:HOME_OPS_NVIDIA_WAIT)) }"
            env = {**os.environ, "HOME_OPS_NVIDIA_WAIT": script}
            # Windows drains captured pipes after a timeout; a surviving stand-in could keep them open.
            with tempfile.TemporaryFile(mode="w+", dir=folder) as output, subprocess.Popen(
                [*command, gate], stdin=subprocess.PIPE, stdout=output, stderr=subprocess.DEVNULL, env=env,
            ) as process:
                if not windows.assign_job(job, int(process._handle)):
                    error = ctypes.WinError(ctypes.get_last_error())
                    process.kill()
                    raise error
                try:
                    process.communicate(b"start\n", timeout=timeout)
                finally:
                    if not windows.stop_run(folder, owner, finishing=False):
                        process.kill()
                        raise TimeoutError("The NVIDIA wait fixture's Windows job did not stop")
                output.seek(0)
                return output.read()
        finally:
            windows.close_handle(job)

    def run_wait(self, installer_seconds, entry=True, exe=True, ui=False, deadline_seconds=30):
        windows = os.name == "nt"
        delay_exe = pathlib.Path(os.environ["SystemRoot"]) / "System32" / "PING.EXE" if windows else shutil.which("sleep")
        # Direct process creation keeps the Windows stand-ins in the test job.
        start = "Start-Process -NoNewWindow" if windows else "Start-Process"

        def delay_args(seconds):
            # The first loopback ping is immediate.
            return f"-n {seconds + 1} 127.0.0.1" if windows else str(seconds)

        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            app_exe = folder / ("nvidia-app.exe" if windows else "nvidia-app")
            if exe:
                shutil.copy(delay_exe.with_name("cmd.exe") if windows and ui else delay_exe, app_exe)
                app_exe.chmod(0o755)
            installer = f"$p = {start} -FilePath '{delay_exe}' -ArgumentList '{delay_args(installer_seconds)}' -PassThru\n"
            if windows and ui:
                # Keep the UI alive on stdin and confirm it is visible before the installer can exit.
                launches = (
                    f"$info = [Diagnostics.ProcessStartInfo]::new('{app_exe}', '/d /c \"echo READY&set /p WAIT=\"')\n"
                    "$info.UseShellExecute = $false\n"
                    "$info.CreateNoWindow = $true\n"
                    "$info.RedirectStandardInput = $true\n"
                    "$info.RedirectStandardOutput = $true\n"
                    "$ui = [Diagnostics.Process]::Start($info)\n"
                    f"if ($ui.StandardOutput.ReadLine() -ne 'READY' -or (Get-Process -Id $ui.Id).Path -ne '{app_exe}') {{\n"
                    "  throw 'The NVIDIA UI stand-in is not ready'\n"
                    "}\n"
                    + installer
                )
            else:
                launches = installer + (
                    f"$ui = {start} -FilePath '{app_exe}' -ArgumentList '{delay_args(60)}' -PassThru\n"
                    if ui else "$ui = $null\n"
                )
            script = (
                "$ErrorActionPreference = 'Stop'\n"
                f"{NVIDIA_APP_PS1.read_text(encoding='utf-8')}\n"
                + launches
                + "try {\n"
                f"  $r = Wait-NvidiaAppInstall -Installer $p -AppExe '{app_exe}' -PollSeconds 1 "
                f"-Deadline (Get-Date).AddSeconds({deadline_seconds}) "
                f"-GetInstalled {{ if ({'$true' if entry else '$false'}) {{ [pscustomobject]@{{ DisplayVersion = '1.2.3' }} }} }}\n"
                "  Write-Output \"RESULT=$($r.DisplayVersion)\"\n"
                "} catch { Write-Output \"THROWN=$($_.Exception.Message)\" }\n"
                "if ($ui) { [void]$ui.WaitForExit(5000) }\n"
                "$p.Refresh()\n"
                "Write-Output \"INSTALLER_EXITED=$($p.HasExited)\"\n"
                "if ($ui) { $ui.Refresh(); Write-Output \"UI_EXITED=$($ui.HasExited)\" }\n"
                "Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue\n"
                "if ($ui) { Stop-Process -Id $ui.Id -Force -ErrorAction SilentlyContinue }\n"
            )
            command = [WINDOWS_POWERSHELL or PWSH, "-NoProfile", "-NonInteractive", "-Command"]
            timeout = deadline_seconds + 10
            if windows:
                return self.run_windows_wait(command, script, folder, timeout)
            return subprocess.run(
                [*command, script], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=timeout,
            ).stdout

    def test_returns_the_entry_once_the_installer_exited_and_the_app_is_in_place(self):
        self.assertIn("RESULT=1.2.3", self.run_wait(1))

    def test_fails_when_the_installer_is_still_running_at_the_limit_and_leaves_it_alone(self):
        out = self.run_wait(60, deadline_seconds=2)
        self.assertIn("THROWN=The NVIDIA app installer", out)
        self.assertIn("still running at the time limit", out)
        self.assertNotIn("RESULT=", out)
        self.assertIn("INSTALLER_EXITED=False", out)

    def test_fails_when_the_installer_exited_without_the_uninstall_entry(self):
        out = self.run_wait(1, entry=False)
        self.assertIn("not registered in Add/Remove Programs", out)
        self.assertNotIn("RESULT=", out)

    def test_fails_when_the_installer_exited_without_the_app_executable(self):
        out = self.run_wait(1, exe=False)
        self.assertIn("is missing", out)
        self.assertNotIn("RESULT=", out)

    def test_stops_the_app_ui_but_not_the_installer(self):
        out = self.run_wait(3, ui=True)
        self.assertIn("UI_EXITED=True", out)
        self.assertIn("RESULT=1.2.3", out)


@unittest.skipUnless(PWSH, "pwsh is not installed")
class SelectNvidiaAppEntryTests(unittest.TestCase):
    """The Uninstall entries below are the real ones from the live guest."""

    GUID = "{B2FE1952-0186-46C3-BAEC-A80AA35AC5B8}"
    ENTRIES = [
        ("_Display.NvApp", "NVIDIA App 11.0.9.585"),
        ("_Display.NvApp.NvBackend", "NVIDIA Backend 11.0.9.585"),
        ("_Display.NvApp.NvCPL", "NVIDIA App driver settings"),
        ("_Display.NvApp.MessageBus", "NVIDIA App MessageBus"),
        ("_installer", "NVIDIA Install Application"),
        ("_Display.Driver", "NVIDIA Graphics Driver 621.47"),
    ]

    def select(self, entries, exe=True):
        with tempfile.TemporaryDirectory() as tmp:
            app_exe = pathlib.Path(tmp) / "NVIDIA App.exe"
            if exe:
                app_exe.write_text("")
            objs = ";".join(
                f"[pscustomobject]@{{ PSChildName = '{self.GUID}{k}'; DisplayName = '{n}'; DisplayVersion = '11.0.9.585' }}"
                for k, n in entries
            )
            script = (
                f". '{NVIDIA_APP_PS1}'\n"
                f"$r = @({objs}) | Select-NvidiaAppEntry -AppExe '{app_exe}'\n"
                "Write-Output \"NAME=$($r.DisplayName)\"\n"
            )
            return subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout

    def test_matches_the_real_entry_by_its_key_and_display_name(self):
        self.assertIn("NAME=NVIDIA App 11.0.9.585", self.select(self.ENTRIES))

    def test_ignores_child_entries(self):
        self.assertIn("NAME=\n", self.select(self.ENTRIES[1:]))

    def test_matches_case_insensitively(self):
        out = self.select([("_display.nvapp", "nvidia app 11.0.9.585")])
        self.assertIn("NAME=nvidia app 11.0.9.585", out)

    def test_not_installed_without_the_app_executable(self):
        self.assertIn("NAME=\n", self.select(self.ENTRIES, exe=False))

    def test_old_lowercase_display_name_alone_does_not_match(self):
        self.assertIn("NAME=\n", self.select([("_Display.NvApp", "NVIDIA app")]))


if __name__ == "__main__":
    unittest.main()
