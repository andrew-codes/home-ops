import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { type MachineHost, saveRebuiltHostKey } from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import fs from "fs"
import os from "os"
import path from "path"
import deploy from "../deploy"
import enableSsh from "../enable-ssh"
import plan from "../plan"
import provision from "../provision"
import { canLogin, waitForPort } from "../ssh-probe"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  saveRebuiltHostKey: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({
  apply: jest.fn(),
  plan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("../ssh-probe", () => ({
  canLogin: jest.fn(),
  waitForPort: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const PASSWORD = "windows pa$$word"
const API_PASSWORD = "root-api-password"
const PRODUCT_KEY = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"
const TAILSCALE_KEY = "tskey-auth-kTestNotReal-abcdef"
// Not a real key: the shape is a private key file's, several lines.
const CREW_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nTESTNOTREALTESTNOTREAL\n-----END OPENSSH PRIVATE KEY-----\n"

// Disposable keys made with ssh-keygen; the private halves were discarded.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto windows-dev"
const SECOND_KEY =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= Andrew's laptop: second"

const NODE = {
  machine: "pve-next",
  address: "pve-next.local",
  hostKey: standInHostKey("pve-next"),
}
const GUEST = {
  machine: "windows-dev",
  address: "10.2.0.181",
  hostKey: standInHostKey("windows-dev"),
}

const values: Record<string, string> = {
  "pve-next/host": NODE.address,
  "pve-next/ssh-host-key": NODE.hostKey,
  "pve-next/password": API_PASSWORD,
  "windows-dev/ip": GUEST.address,
  "windows-dev/ssh-host-key": GUEST.hostKey,
  "windows-dev/username": "dev",
  "windows-dev/password": PASSWORD,
  "windows-dev/product-key": PRODUCT_KEY,
  "windows-dev/public": `${KEY}\n`,
  "dev/ssh-key/public": "ssh-ed25519 BBB other-dev\n",
}

const configurationApi = (overrides: Record<string, string | null> = {}) => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      const value = all[name]
      if (value === null || value === undefined) {
        throw new Error(`item ${name} not found`)
      }
      return value
    }),
    getNames: () => Object.keys(all),
    set: jest.fn(),
  } as unknown as ConfigurationApi<Configuration>
}

// A stand-in ssh for the deploy's own connection: it presents the saved host key to the question
// that offers no key, or another one while the file `refuse` is there, and otherwise plays a control
// master that logged in with the identity file it was given, and keeps running until stopped.
const standInSshDirectory = fs.mkdtempSync(
  path.join(os.tmpdir(), "stand-in-ssh-"),
)
fs.writeFileSync(
  path.join(standInSshDirectory, "ssh"),
  `#!/bin/sh
[ "$1" = "-G" ] && exit 0
for a in "$@"; do
  [ "$previous" = -E ] && log="$a"
  previous="$a"
done
for a in "$@"; do
  case "$a" in
    PubkeyAuthentication=no)
      if [ -e "\${0%/*}/refuse" ]; then
        echo "debug1: Server host key: ssh-ed25519 SHA256:another" >"$log"
        echo "Host key verification failed." >>"$log"
      else
        echo "debug1: Host is known and matches the ED25519 host key." >"$log"
        echo "debug1: SSH2_MSG_SERVICE_ACCEPT received" >>"$log"
      fi
      exit 255 ;;
    ControlPath=*) socket="\${a#ControlPath=}" ;;
    IdentityFile=*) key="\${a#IdentityFile=}" ;;
  esac
done
: > "$socket"
fingerprint=$(ssh-keygen -lf "$key" | cut -d" " -f2)
echo "debug1: Server accepts key: $key ED25519 $fingerprint agent" >&2
echo 'Authenticated to host ([10.2.0.181]:22) using "publickey".' >&2
exec sleep 60
`,
  { mode: 0o755 },
)
const pathBefore = process.env.PATH
beforeAll(() => {
  process.env.PATH = `${standInSshDirectory}:${pathBefore}`
})
afterAll(() => {
  process.env.PATH = pathBefore
  fs.rmSync(standInSshDirectory, { recursive: true, force: true })
})

// What `terraform state pull` printed for a key with no state, on Terraform 1.15.3.
const emptyKeyState = JSON.stringify({
  version: 4,
  terraform_version: "1.15.3",
  serial: 0,
  lineage: "",
  outputs: {},
  resources: [],
  check_results: null,
})

// The state a copied windows-dev key holds.
const vmState = JSON.stringify({
  resources: [
    {
      type: "proxmox_vm_qemu",
      name: "windows_dev",
      instances: [{ attributes: { id: "pve-next/qemu/30000" } }],
    },
  ],
})

const calls: string[] = []

beforeEach(() => {
  calls.length = 0
  fs.rmSync(path.join(standInSshDirectory, "refuse"), { force: true })
  ;(saveRebuiltHostKey as jest.Mock)
    .mockReset()
    .mockImplementation(async (machine: string, holder: MachineHost) => {
      calls.push(`save ${machine} through ${holder.machine}`)
    })
  delete process.env.TAILSCALE_AUTH_KEY
  ;(runPlaybook as jest.Mock).mockReset().mockImplementation(async () => {
    calls.push("playbook")
  })
  ;(canLogin as jest.Mock).mockReset().mockResolvedValue(true)
  ;(waitForPort as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(terraform.apply as jest.Mock).mockReset().mockImplementation(async () => {
    calls.push("terraform")
  })
  // A state pull of a key that holds no state.
  ;(terraform.statePull as jest.Mock)
    .mockReset()
    .mockResolvedValue(emptyKeyState)
})

// Intent: HOO-217, a read-only plan of windows-dev, so a state copied to the shared bucket
// can be checked against the running VM before anything is applied.
describe("plan", () => {
  it("plans the finished VM and changes nothing", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({ resource_changes: [] })

    await plan(configurationApi())

    expect(terraform.plan).toHaveBeenCalledTimes(1)
    const [vars, cwd] = (terraform.plan as jest.Mock).mock.calls[0]
    expect(vars).toMatchObject({ vmId: "30000", installMedia: false })
    expect(cwd).toMatch(/src\/provision$/)
    expect(terraform.apply).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("never reads the Windows credentials", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({ resource_changes: [] })
    const api = configurationApi()

    await plan(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) => name)
    expect(read).toEqual(["pve-next/host", "pve-next/password"])
  })
})

describe("provision", () => {
  it("prepares the host, then lets Terraform create the VM", async () => {
    await provision(configurationApi(), undefined, {})

    expect(calls).toEqual(["playbook", "terraform", "playbook"])
  })

  it("answers the Windows ISO's boot prompt after the VM is created", async () => {
    await provision(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[1]
    expect(playbook).toMatch(/src\/provision\/press-boot-key\.yml$/)
    expect(hosts).toEqual([NODE])
    expect(vars).toEqual({ pve_node: "pve-next", vm_id: "30000" })
  })

  it("runs the prepare playbook against pve-next with the install media on", async () => {
    await provision(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/pve-prepare\.yml$/)
    expect(hosts).toEqual([NODE])
    expect(vars).toEqual({
      install_media: true,
      vm_id: "30000",
      vm_in_state: false,
      pve_node: "pve-next",
      gpu_mapping_id: "rtx5080-gpu",
      gpu_audio_mapping_id: "rtx5080-audio",
      windows_username: "dev",
    })
  })

  // HOO-217: Terraform gives no error for an empty or wrong place for the state, so the
  // prepare play has to know whether the shared state holds the VM before it writes.
  it("tells the prepare playbook when the shared state holds the VM", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(
      JSON.stringify({
        resources: [
          {
            type: "proxmox_vm_qemu",
            name: "windows_dev",
            instances: [{ attributes: { id: "pve-next/qemu/30000" } }],
          },
        ],
      }),
    )

    await provision(configurationApi())

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      vm_in_state: true,
    })
  })

  it("does not take another VM's state for its own", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(
      JSON.stringify({
        resources: [
          {
            type: "proxmox_vm_qemu",
            name: "windows_dev",
            instances: [{ attributes: { id: "pve-next/qemu/120144" } }],
          },
        ],
      }),
    )

    await provision(configurationApi())

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      vm_in_state: false,
    })
  })

  it("hands the Windows password and product key to the playbook only as secret variables", async () => {
    await provision(configurationApi())

    const [, , vars, privateKey, secretVars] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(secretVars).toEqual({
      windows_password: PASSWORD,
      windows_product_key: PRODUCT_KEY,
      authorized_ssh_keys: [{ __ansible_unsafe: KEY }],
    })
    expect(privateKey).toBeUndefined()
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
    expect(JSON.stringify(vars)).not.toContain(PRODUCT_KEY)
  })

  it("never gives Terraform the Windows credentials", async () => {
    await provision(configurationApi())

    const [terraformVars] = (terraform.apply as jest.Mock).mock.calls[0]
    expect(JSON.stringify(terraformVars)).not.toContain(PASSWORD)
    expect(JSON.stringify(terraformVars)).not.toContain(PRODUCT_KEY)
  })

  it("applies the VM definition to pve-next with a fixed guest id", async () => {
    await provision(configurationApi())

    const [vars, cwd] = (terraform.apply as jest.Mock).mock.calls[0]
    expect(vars).toEqual({
      pmApiUrl: "https://pve-next.local:8006/api2/json",
      pmUsername: "root@pam",
      pmPassword: API_PASSWORD,
      targetNode: "pve-next",
      vmId: "30000",
      diskStorage: "local-lvm",
      gpuMappingId: "rtx5080-gpu",
      gpuAudioMappingId: "rtx5080-audio",
      installMedia: true,
    })
    expect(cwd).toMatch(/src\/provision$/)
  })

  it("installs without a product key when 1Password has none", async () => {
    await provision(configurationApi({ "windows-dev/product-key": null }))

    const [, , , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars.windows_product_key).toBe("")
  })

  // HOO-217: the finish-install apply runs before the prepare play, so it stops itself.
  it("finish-install stops before Terraform or the play when the state does not hold the VM", async () => {
    await expect(
      provision(configurationApi(), undefined, { installMedia: "false" }),
    ).rejects.toThrow("does not hold the windows-dev VM")

    expect(terraform.apply).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("detaches the install media before it removes the autounattend ISO", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)
    await provision(configurationApi(), undefined, { installMedia: "false" })

    expect(calls).toEqual([
      "terraform",
      "playbook",
      "save windows-dev through pve-next",
    ])
    expect((runPlaybook as jest.Mock).mock.calls[0][0]).toMatch(
      /pve-prepare\.yml$/,
    )
    expect((terraform.apply as jest.Mock).mock.calls[0][0].installMedia).toBe(
      false,
    )
    expect((runPlaybook as jest.Mock).mock.calls[0][2].install_media).toBe(
      false,
    )
  })

  it("finish-install changes nothing when pve-next presents another host key", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)
    fs.writeFileSync(path.join(standInSshDirectory, "refuse"), "")

    await expect(
      provision(configurationApi(), undefined, { installMedia: "false" }),
    ).rejects.toThrow("pve-next (pve-next.local)")

    expect(calls).toEqual([])
  })

  // The autounattend ISO holds the Windows password, so finish-install has to
  // delete it even when the SSH key field would be rejected: the keys are only
  // written by the install.
  it.each([
    ["empty", ""],
    ["malformed", "not a key"],
  ])(
    "finish-install still detaches and deletes the media when windows-dev/public is %s",
    async (_name, value) => {
      ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)
      await provision(
        configurationApi({ "windows-dev/public": value }),
        undefined,
        { installMedia: "false" },
      )

      expect(calls).toEqual([
        "terraform",
        "playbook",
        "save windows-dev through pve-next",
      ])
    },
  )

  // Terraform never restarts the VM, so the media, with the Windows password on it,
  // stays readable in Windows until the person who ran finish-install does.
  it("finish-install ends by asking for a Reboot in Proxmox", async () => {
    ;(logger.info as jest.Mock).mockClear()
    ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)

    await provision(configurationApi(), undefined, { installMedia: "false" })

    expect((logger.info as jest.Mock).mock.calls.at(-1)?.[0]).toMatch(
      /press Reboot on the VM in Proxmox/,
    )
  })

  it("treats a boolean false option like the string", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)
    await provision(configurationApi(), undefined, { installMedia: false })

    expect(calls).toEqual([
      "terraform",
      "playbook",
      "save windows-dev through pve-next",
    ])
  })

  it.each([
    "pve-next/host",
    "pve-next/password",
    "windows-dev/username",
    "windows-dev/password",
    "windows-dev/public",
  ])("stops, naming %s, when it is missing", async (name) => {
    await expect(
      provision(configurationApi({ [name]: "" }), undefined, {}),
    ).rejects.toThrow(name)
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.apply).not.toHaveBeenCalled()
  })
})

const targetOptions = (name: string): Record<string, unknown> =>
  JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", "project.json"), "utf8"),
  ).targets[name].options

// What nx runs for a target: its module, with the options the command line may have replaced.
const runTarget = (
  name: string,
  api: ConfigurationApi<Configuration>,
  commandLine: Record<string, unknown> = {},
): Promise<void> => {
  const options = { ...targetOptions(name), ...commandLine }
  return require(
    path.join(__dirname, "..", "..", String(options.module)),
  ).default(api, undefined, options)
}

describe("deploy", () => {
  // The CLI-only install request excludes SSH changes and unrelated credentials. The user's
  // ask to stop windows-dev's trims forbids restarting it, so the targets that apply and check
  // that are as narrow.
  it.each(
    [
      ["deploy-op", "op"],
      ["deploy-trim", "trim"],
      ["verify", "verify"],
    ].flatMap(([target, name]) =>
      [true, false].map((sshWorks) => ({ target, name, sshWorks })),
    ),
  )(
    "scopes $target to its own playbook when SSH works: $sshWorks",
    async ({ target, name, sshWorks }) => {
      const api = configurationApi({ "windows-dev/password": null })
      ;(canLogin as jest.Mock).mockResolvedValue(sshWorks)
      const run = runTarget(target, api)

      if (sshWorks) {
        await run
        expect(runPlaybook).toHaveBeenCalledTimes(1)
        const [playbook, , vars, , secrets] = (runPlaybook as jest.Mock).mock
          .calls[0]
        expect(playbook).toMatch(new RegExp(`src/deployment/${name}\\.yml$`))
        expect(vars.ansible_host_key_checking).toBe("true")
        expect(vars.ansible_ssh_common_args).toMatch(
          /^-o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+\/known_hosts .* -o HostName=\S+ /,
        )
        expect(vars.ansible_ssh_common_args).toContain(
          "-o ProxyJump=none -o ProxyCommand=none",
        )
        expect(secrets).toBeUndefined()
      } else {
        await expect(run).rejects.toThrow(
          "This target only uses the SSH server that is there and does not change SSH setup",
        )
        expect(runPlaybook).not.toHaveBeenCalled()
      }
      expect((api.get as jest.Mock).mock.calls.flat()).toEqual([
        "windows-dev/ip",
        "windows-dev/username",
        "windows-dev/public",
        "windows-dev/ip",
        "windows-dev/ssh-host-key",
      ])
    },
  )

  // HOO-1363: a refused key is not a guest without SSH, so no target may repair it through the node.
  it.each(["deploy", "deploy-infinitary", "deploy-tailscale", "deploy-op"])(
    "%s stops at a refused host key, and neither signs in nor repairs",
    async (target) => {
      fs.writeFileSync(path.join(standInSshDirectory, "refuse"), "")

      await expect(runTarget(target, configurationApi())).rejects.toThrow(
        /ssh refused a host key[^]*windows-dev \(10\.2\.0\.181\)[^]*presented SHA256:another/,
      )

      expect(canLogin).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
      expect(saveRebuiltHostKey).not.toHaveBeenCalled()
    },
  )

  // The same ask: --only on a command line cannot turn a narrow target into a write or a full deploy.
  it.each(
    [
      ["deploy-op", "op"],
      ["deploy-trim", "trim"],
      ["verify", "verify"],
    ].flatMap(([target, name]) =>
      ["trim", "infinitary", "nothing", undefined].map((only) => ({
        target,
        name,
        only,
      })),
    ),
  )(
    "runs only its own playbook for $target with --only=$only",
    async ({ target, name, only }) => {
      await runTarget(target, configurationApi(), { only })

      expect(runPlaybook).toHaveBeenCalledTimes(1)
      expect((runPlaybook as jest.Mock).mock.calls[0][0]).toMatch(
        new RegExp(`src/deployment/${name}\\.yml$`),
      )
    },
  )

  it("refuses an unknown step before it reads anything", async () => {
    const api = configurationApi()

    await expect(
      runTarget("deploy-tailscale", api, { only: "nothing" }),
    ).rejects.toThrow("Unknown deploy step: nothing")
    expect(api.get).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("runs the guest playbook over SSH with the PowerShell shell", async () => {
    await deploy(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/deploy\.yml$/)
    expect(hosts).toEqual([GUEST])
    expect(vars).toMatchObject({
      ansible_user: "dev",
      ansible_connection: "ssh",
      ansible_shell_type: "powershell",
      ansible_ssh_executable: "ssh",
      ansible_ssh_private_key_file: "/dev/null",
      ansible_scp_extra_args: "",
    })
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
  })

  // Intent: HOO-33's plan: autologon keeps the password out of logs and command lines.
  it("hands the Windows password to the play only as a secret variable", async () => {
    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({ windows_password: PASSWORD })
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
  })

  // Intent: the user's ask: an Nx target that runs only the Infinitary steps.
  it("runs only the Infinitary playbook for deploy-infinitary", async () => {
    await deploy(
      configurationApi(),
      undefined,
      targetOptions("deploy-infinitary"),
    )

    const [playbook] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/infinitary\.yml$/)
  })

  // Intent: the user's ask: windows-dev is deployed with Tailscale connected, the auth key
  // never on a command line. A killed deploy leaves no copy of the key either, so it is in
  // no file: not among runPlaybook's secret variables, and gone from the environment afterwards.
  it.each(
    ["deploy", "deploy-tailscale"].flatMap((target) => [
      { target, ending: "works", failure: undefined },
      { target, ending: "fails", failure: new Error("the play failed") },
    ]),
  )(
    "$target hands the Tailscale auth key over only in the environment, and clears it when the play $ending",
    async ({ target, failure }) => {
      let given: string | undefined
      ;(runPlaybook as jest.Mock).mockImplementationOnce(async () => {
        given = process.env.TAILSCALE_AUTH_KEY
        if (failure) throw failure
      })

      const error = await deploy(
        configurationApi({ "tailscale/auth-key": `${TAILSCALE_KEY}\n` }),
        undefined,
        targetOptions(target),
      ).catch((e) => e)

      expect(error).toBe(failure)
      expect(given).toBe(TAILSCALE_KEY)
      expect(
        JSON.stringify((runPlaybook as jest.Mock).mock.calls),
      ).not.toContain(TAILSCALE_KEY)
      expect(process.env).not.toHaveProperty("TAILSCALE_AUTH_KEY")
    },
  )

  it.each([
    { target: "deploy", field: "missing", value: null },
    { target: "deploy", field: "empty", value: "  \n" },
    { target: "deploy-infinitary", field: "set", value: TAILSCALE_KEY },
  ])(
    "$target gives the play no auth key when the field is $field, and never the caller's own",
    async ({ target, value }) => {
      process.env.TAILSCALE_AUTH_KEY = "tskey-auth-kFromTheShell-abcdef"
      let given: string | undefined
      ;(runPlaybook as jest.Mock).mockImplementationOnce(async () => {
        given = process.env.TAILSCALE_AUTH_KEY
      })

      await deploy(
        configurationApi({ "tailscale/auth-key": value }),
        undefined,
        targetOptions(target),
      )

      expect(given).toBe("")
      const [, , , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
      expect(secretVars).toEqual({ windows_password: PASSWORD })
    },
  )

  it("keeps the Tailscale auth key from the repair play on pve-next", async () => {
    ;(canLogin as jest.Mock).mockResolvedValueOnce(false)
    const given: Record<string, string | undefined> = {}
    ;(runPlaybook as jest.Mock).mockImplementation(async (playbook: string) => {
      given[path.basename(playbook)] = process.env.TAILSCALE_AUTH_KEY
    })

    await deploy(configurationApi({ "tailscale/auth-key": TAILSCALE_KEY }))

    expect(given).toEqual({
      "enable-ssh.yml": undefined,
      "deploy.yml": TAILSCALE_KEY,
    })
  })

  // Intent: the user's choice to restore the crew's commit-signing key from 1Password,
  // so a rebuilt windows-dev signs again; the key is a secret like the password.
  it.each(["deploy", "deploy-infinitary"])(
    "%s hands the crew signing key to the play only as a secret variable",
    async (target) => {
      await deploy(
        configurationApi({ "windows-dev/crew-signing-key": CREW_KEY }),
        undefined,
        targetOptions(target),
      )

      const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
      expect(secretVars.crew_signing_key).toEqual(CREW_KEY.trim())
      expect(JSON.stringify(vars)).not.toContain("TESTNOTREAL")
    },
  )

  it("does not read the crew signing key for deploy-tailscale", async () => {
    const api = configurationApi({ "windows-dev/crew-signing-key": CREW_KEY })

    await deploy(api, undefined, targetOptions("deploy-tailscale"))

    expect(api.get).not.toHaveBeenCalledWith("windows-dev/crew-signing-key")
  })

  // Intent: this target needs no Terraform state, so it must run Ansible only and
  // never read the shared bucket.
  it("runs only the Tailscale playbook for deploy-tailscale", async () => {
    await deploy(
      configurationApi(),
      undefined,
      targetOptions("deploy-tailscale"),
    )

    const [playbook] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/tailscale\.yml$/)
    expect(terraform.apply).not.toHaveBeenCalled()
  })

  it("does not read the auth key for deploy-infinitary", async () => {
    const api = configurationApi({
      "tailscale/auth-key": TAILSCALE_KEY,
    })

    await deploy(api, undefined, targetOptions("deploy-infinitary"))

    expect(api.get).not.toHaveBeenCalledWith("tailscale/auth-key")
  })

  it("offers only the windows-dev/public key, matched in the SSH agent by its public half", async () => {
    let keyFile = ""
    ;(runPlaybook as jest.Mock).mockImplementation(async (_p, _h, vars) => {
      const args: string = vars.ansible_ssh_common_args
      expect(args).toContain("-o IdentitiesOnly=yes")
      expect(args).toContain("-o PreferredAuthentications=publickey")
      keyFile = args.match(/IdentityFile=(\S+)/)![1]
      expect(fs.readFileSync(keyFile, "utf8")).toBe(`${KEY}\n`)
    })

    await deploy(configurationApi())

    expect(keyFile).not.toBe("")
    expect(fs.existsSync(keyFile)).toBe(false)
  })

  it("leaves a guest whose SSH works alone: no enable-ssh, one playbook", async () => {
    await deploy(configurationApi())

    expect(canLogin).toHaveBeenCalledWith(
      "10.2.0.181",
      "dev",
      expect.stringContaining("IdentitiesOnly=yes"),
    )
    expect(runPlaybook).toHaveBeenCalledTimes(1)
    expect(waitForPort).not.toHaveBeenCalled()
  })

  it("runs enable-ssh on pve-next first, waits for port 22, then deploys when SSH does not work", async () => {
    ;(canLogin as jest.Mock).mockResolvedValue(false)
    ;(waitForPort as jest.Mock).mockImplementation(async () => {
      calls.push("wait")
    })
    // Intent: the review of HOO-5: the Proxmox repair play runs inside the deploy's
    // callback and keeps the operator's own Ansible environment.
    const before = { ...process.env }
    const environments: Array<Record<string, string | undefined>> = []
    ;(runPlaybook as jest.Mock).mockImplementation(async () => {
      calls.push("playbook")
      environments.push({ ...process.env })
    })

    await deploy(configurationApi())

    expect(environments[0]).toEqual(before)
    // The new server's key has to be saved before the second sign-in, which trusts no other.
    expect(calls).toEqual([
      "playbook",
      "save windows-dev through pve-next",
      "wait",
      "playbook",
    ])
    const [first, second] = (runPlaybook as jest.Mock).mock.calls
    expect(first[0]).toMatch(/src\/provision\/enable-ssh\.yml$/)
    expect(first[1]).toEqual([NODE])
    expect(first[2]).toEqual({
      pve_node: "pve-next",
      vm_id: "30000",
      guest_ip: "10.2.0.181",
    })
    expect(first[4]).toEqual({
      authorized_ssh_keys: [{ __ansible_unsafe: KEY }],
    })
    expect(second[0]).toMatch(/src\/deployment\/deploy\.yml$/)
    expect(waitForPort).toHaveBeenCalledWith(
      "10.2.0.181",
      22,
      expect.any(Number),
      expect.stringContaining("windows-dev-enable-ssh.log"),
    )
    // Everything but runPlaybook's secret variables, which carry it for autologon.
    const onCommandLines = (runPlaybook as jest.Mock).mock.calls.map((call) =>
      call.slice(0, 4),
    )
    expect(JSON.stringify(onCommandLines)).not.toContain(PASSWORD)
  })

  it("stops with the wait error, without deploying, when port 22 never opens", async () => {
    ;(canLogin as jest.Mock).mockResolvedValue(false)
    ;(waitForPort as jest.Mock).mockRejectedValue(
      new Error("still does not answer on port 22"),
    )

    await expect(deploy(configurationApi())).rejects.toThrow("port 22")
    expect(runPlaybook).toHaveBeenCalledTimes(1)
  })

  it("tries each key on its own connection and offers only the one that logs in", async () => {
    const identityFiles = (args: string) =>
      [...args.matchAll(/IdentityFile=(\S+)/g)].map((m) =>
        fs.readFileSync(m[1], "utf8"),
      )
    const probed: string[][] = []
    ;(canLogin as jest.Mock).mockImplementation(
      async (_ip: string, _user: string, args: string) => {
        const files = identityFiles(args)
        probed.push(files)
        return files[0] === `${SECOND_KEY}\n`
      },
    )
    let offered: string[] = []
    ;(runPlaybook as jest.Mock).mockImplementation(async (_p, _h, vars) => {
      offered = identityFiles(vars.ansible_ssh_common_args as string)
    })

    await deploy(
      configurationApi({ "windows-dev/public": `${KEY}\r\n${SECOND_KEY}\n` }),
    )

    expect(probed).toEqual([[`${KEY}\n`], [`${SECOND_KEY}\n`]])
    expect(offered).toEqual([`${SECOND_KEY}\n`])
  })

  // HOO-1197: "the Windows target [hardcodes] HOME/.ssh/known_hosts, while the launcher writes a pinned
  // known_hosts ... so the targets must accept that file", without "weakening an SSH check". A target that
  // repairs SSH through the Proxmox node must not do so in a job, which has no key for that node.
  describe("in a reviewed job", () => {
    // Not the key in 1Password, so a target that read that one would show.
    const jobKey = standInHostKey("the key the launcher wrote")
    let directory: string
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "windows-dev-job-"))
      fs.writeFileSync(path.join(directory, "identity.pub"), `${SECOND_KEY}\n`)
      fs.writeFileSync(
        path.join(directory, "known_hosts"),
        `${GUEST.address} ${jobKey}\n`,
      )
      process.env.HOME_OPS_KNOWN_HOSTS = path.join(directory, "known_hosts")
      process.env.HOME_OPS_IDENTITY = path.join(directory, "identity.pub")
    })
    afterEach(() => {
      delete process.env.HOME_OPS_KNOWN_HOSTS
      delete process.env.HOME_OPS_IDENTITY
      fs.rmSync(directory, { recursive: true, force: true })
    })
    const targets = ["verify", "deploy-op", "deploy-trim", "deploy-infinitary"]

    it.each(targets)(
      "%s checks the host key it was given and offers its own key alone",
      async (target) => {
        const connections: string[] = []
        const trusted: string[] = []
        const offered: string[] = []
        const see = (args: string) => {
          connections.push(args)
          trusted.push(
            fs.readFileSync(
              args.match(/UserKnownHostsFile=(\S+)/)?.[1] ?? "",
              "utf8",
            ),
          )
          for (const [, file] of args.matchAll(/IdentityFile=(\S+)/g))
            offered.push(fs.readFileSync(file, "utf8"))
        }
        ;(canLogin as jest.Mock).mockImplementation(
          async (_ip: string, _user: string, args: string) => {
            see(args)
            return true
          },
        )
        ;(runPlaybook as jest.Mock).mockImplementation(async (_p, _h, vars) =>
          see(vars.ansible_ssh_common_args),
        )

        await runTarget(target, configurationApi())

        expect(connections).toHaveLength(2)
        for (const args of connections) {
          expect(args).toContain("-o StrictHostKeyChecking=yes")
          expect(args).toContain("-o GlobalKnownHostsFile=/dev/null")
        }
        expect(new Set(trusted)).toEqual(new Set([`* ${jobKey}\n`]))
        expect(new Set(offered)).toEqual(new Set([`${SECOND_KEY}\n`]))
      },
    )

    it.each(targets)(
      "%s stops when it cannot log in, and repairs nothing",
      async (target) => {
        ;(canLogin as jest.Mock).mockResolvedValue(false)
        await expect(runTarget(target, configurationApi())).rejects.toThrow(
          "only uses the SSH server that is there",
        )
        expect(runPlaybook).not.toHaveBeenCalled()
        expect(waitForPort).not.toHaveBeenCalled()
      },
    )
  })

  it("stops before any login or write when the list holds a malformed line", async () => {
    await expect(
      deploy(configurationApi({ "windows-dev/public": `${KEY}\nnot a key` })),
    ).rejects.toThrow("windows-dev/public, line 2")
    expect(canLogin).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("stops, naming windows-dev/public, when the key is missing", async () => {
    await expect(
      deploy(configurationApi({ "windows-dev/public": "" })),
    ).rejects.toThrow("windows-dev/public")
  })

  it("stops, naming windows-dev/ip, when the address is missing", async () => {
    await expect(
      deploy(configurationApi({ "windows-dev/ip": "" })),
    ).rejects.toThrow("windows-dev/ip")
  })
})

describe("enable-ssh", () => {
  it("runs the recovery playbook on pve-next with the public key only", async () => {
    await enableSsh(configurationApi())

    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/enable-ssh\.yml$/)
    expect(hosts).toEqual([NODE])
    expect(vars).toEqual({
      pve_node: "pve-next",
      vm_id: "30000",
      guest_ip: "10.2.0.181",
    })
    expect(secretVars).toEqual({
      authorized_ssh_keys: [{ __ansible_unsafe: KEY }],
    })
    expect(JSON.stringify((runPlaybook as jest.Mock).mock.calls)).not.toContain(
      PASSWORD,
    )
  })

  it.each(["pve-next/host", "windows-dev/public", "windows-dev/ip"])(
    "stops, naming %s, when it is missing",
    async (name) => {
      await expect(enableSsh(configurationApi({ [name]: "" }))).rejects.toThrow(
        name,
      )
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )
})
