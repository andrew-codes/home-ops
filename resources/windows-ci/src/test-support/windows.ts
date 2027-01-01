import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { temporaryDirectory } from "./proxmox"

// ansible.windows.win_powershell, running the task's script in PowerShell on this
// computer with the Windows stand-ins. New-ProtectedFolder calls Windows' security
// classes, so its one definition is cut out and the stand-in takes its place.
const winPowershell = `#!/usr/bin/python
import json, os, re, subprocess, tempfile
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(
    script=dict(type="str", required=True), parameters=dict(type="dict"),
    error_action=dict(type="str")))
script = re.sub(r"(?ms)^function New-ProtectedFolder \\{.*?^\\}\\n", "", module.params["script"])
with tempfile.TemporaryDirectory() as tmp:
    paths = {n: os.path.join(tmp, n) for n in ("script.ps1", "parameters.json", "harness.ps1", "out.json")}
    with open(paths["script.ps1"], "w") as f:
        f.write(script)
    with open(paths["parameters.json"], "w") as f:
        json.dump(module.params["parameters"] or {}, f)
    with open(paths["harness.ps1"], "w") as f:
        f.write('''$Ansible = [pscustomobject]@{ Changed = $true; Result = $null }
. $env:STAND_INS
$parameters = Get-Content -Raw '%(parameters.json)s' | ConvertFrom-Json -AsHashtable
$ErrorActionPreference = 'Stop'
$null = . ([scriptblock]::Create((Get-Content -Raw '%(script.ps1)s'))) @parameters
@{ changed = $Ansible.Changed; result = $Ansible.Result } | ConvertTo-Json -Depth 5 | Set-Content '%(out.json)s'
''' % paths)
    done = subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-File", paths["harness.ps1"]],
                          capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if done.returncode != 0:
        module.fail_json(msg=done.stdout + done.stderr)
    with open(paths["out.json"]) as f:
        module.exit_json(**json.load(f))
`

const standIns = path.join(__dirname, "windows.ps1")

const hasPwsh =
  spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0

// ansible.windows.win_updates, which records that updates were asked for.
const winUpdates = `#!/usr/bin/python
import os
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(
    category_names=dict(type="list"), reboot=dict(type="bool"), reboot_timeout=dict(type="int")))
with open(os.path.join(os.environ["STUB_ROOT"], "calls"), "a") as f:
    f.write("win_updates %s reboot=%s\\n" % (",".join(module.params["category_names"]), module.params["reboot"]))
if os.environ.get("STUB_UPDATES_FAIL"):
    module.fail_json(msg="stand-in: Windows Update failed")
module.exit_json(changed=True)
`

// ansible.windows.win_user_right, which records who was given which right.
const winUserRight = `#!/usr/bin/python
import os
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(
    name=dict(type="str"), users=dict(type="list"), action=dict(type="str")))
with open(os.path.join(os.environ["STUB_ROOT"], "calls"), "a") as f:
    f.write("win_user_right %(name)s %(action)s " % module.params + ",".join(module.params["users"]) + "\\n")
module.exit_json(changed=True)
`

type Guest = {
  /** SoftwareLicensingProduct's LicenseStatus; null for no product key at all. */
  license?: number | null
  licenseAfterActivation?: number
  users?: string[]
  groups?: Record<string, string[]>
  services?: string[]
  rdpDenied?: number
  goVersion?: string | null
  runnerHash?: string
  /** The SHA-256 go.dev lists for its installer. */
  goHash?: string
  /** false when winget cannot open its sources. */
  wingetSources?: boolean
  /** The exit code of `winget upgrade`. */
  wingetUpgradeExit?: number
  updatesFail?: boolean
}

/** The SHA-256 of what the stand-in Invoke-WebRequest downloads. */
const downloadHash = createHash("sha256").update("zip").digest("hex")

const tool = (file: string, script: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
}

/** A folder that stands for the VM's Windows, and the environment that reaches it. */
const windowsGuest = ({
  license = 1,
  licenseAfterActivation,
  users = ["ciadmin"],
  groups = { Users: [], Administrators: ["ciadmin"] },
  services = [],
  rdpDenied = 1,
  goVersion = "1.25.5",
  runnerHash = downloadHash,
  goHash = downloadHash,
  wingetSources = true,
  wingetUpgradeExit = 0,
  updatesFail = false,
}: Guest = {}) => {
  const root = temporaryDirectory()
  const programFiles = path.join(root, "Program Files")
  fs.mkdirSync(path.join(root, "temp"))
  tool(
    path.join(programFiles, "Git/cmd/git.exe"),
    "echo git version 2.52.0.windows.1",
  )
  tool(path.join(programFiles, "Git/bin/bash.exe"), "true")
  if (goVersion) {
    tool(
      path.join(programFiles, "Go/bin/go.exe"),
      `echo go version go${goVersion} windows/amd64`,
    )
  }
  tool(
    path.join(root, "winget"),
    `echo "$@" >> '${root}/calls'
case "$1" in
  source) exit ${wingetSources ? 0 : 1} ;;
  upgrade) exit ${wingetUpgradeExit} ;;
esac`,
  )
  const unattend = path.join(root, "Windows/Panther/unattend.xml")
  fs.mkdirSync(path.dirname(unattend), { recursive: true })
  fs.writeFileSync(unattend, "<Password/>")
  const stateFile = path.join(root, "state.json")
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      license,
      licenseAfterActivation: licenseAfterActivation ?? null,
      users,
      groups,
      services,
      acl: {},
      registry: {
        "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server": {
          fDenyTSConnections: rdpDenied,
        },
        "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon": {
          DefaultPassword: "left by the install",
        },
      },
    }),
  )
  return {
    root,
    unattend,
    runnerRoot: path.join(root, "actions-runner/control4-drivers"),
    env: {
      // PowerShells started together can damage the profile they share, and later starts can then crash.
      // No computer has this many processors, so .NET reads and writes no profile.
      DOTNET_MultiCoreJitMinNumCpus: "7fffffff",
      STUB_ROOT: root,
      STAND_INS: standIns,
      ProgramData: path.join(root, "ProgramData"),
      PUBLIC: path.join(root, "Users/Public"),
      STUB_SHA: runnerHash,
      STUB_GO_SHA: goHash,
      STUB_UPDATES_FAIL: updatesFail ? "yes" : "",
    },
    state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
    calls: () => {
      const file = path.join(root, "calls")
      return fs.existsSync(file)
        ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
        : []
    },
  }
}

type WindowsGuest = ReturnType<typeof windowsGuest>

/** Puts the stand-ins for ansible.windows in the guest's folder and returns where. */
const standInCollection = (guest: WindowsGuest): string => {
  const collections = path.join(guest.root, "collections")
  const modules = path.join(
    collections,
    "ansible_collections/ansible/windows/plugins/modules",
  )
  fs.mkdirSync(modules, { recursive: true })
  fs.writeFileSync(path.join(modules, "win_powershell.py"), winPowershell)
  fs.writeFileSync(path.join(modules, "win_updates.py"), winUpdates)
  fs.writeFileSync(path.join(modules, "win_user_right.py"), winUserRight)
  return collections
}

/** Runs a real playbook against the stand-in Windows. */
const runOnWindows = (
  playbook: string,
  guest: WindowsGuest,
  vars: Record<string, unknown> = {},
) => {
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "127.0.0.1,",
      playbook,
      "-e",
      JSON.stringify({
        ansible_connection: "local",
        ansible_python_interpreter: "auto_silent",
        runner_root: guest.runnerRoot,
        update_windows: false,
        ...vars,
      }),
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...guest.env,
        ANSIBLE_COLLECTIONS_PATH: standInCollection(guest),
        ANSIBLE_HOME: path.join(guest.root, "ansible"),
        ANSIBLE_LOCAL_TEMP: path.join(guest.root, "ansible-tmp"),
        ANSIBLE_REMOTE_TEMP: path.join(guest.root, "ansible-remote"),
        ANSIBLE_NOCOLOR: "1",
      },
    },
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/** Runs PowerShell after files/guest.ps1 has been read in, on the stand-in Windows. */
const runFunctions = (guest: WindowsGuest, script: string) => {
  // deploy.yml sends windows-dev's winget functions ahead of this repository's.
  const source = [
    "../../../windows-dev/src/deployment/files/winget.ps1",
    "../deployment/files/guest.ps1",
  ]
    .map((file) => fs.readFileSync(path.join(__dirname, file), "utf8"))
    .join("\n")
    .replace(/^function New-ProtectedFolder \{[\s\S]*?^\}\n/m, "")
  const file = path.join(guest.root, "harness.ps1")
  fs.writeFileSync(
    file,
    `. $env:STAND_INS\n${source}\n$ErrorActionPreference = 'Stop'\n${script}\n`,
  )
  const result = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-File", file],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...guest.env },
    },
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

export { hasPwsh, runFunctions, runOnWindows, standInCollection, windowsGuest }
