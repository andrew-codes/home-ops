import { ensureCollection, runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import * as childProcess from "node:child_process"
import { spawnSync } from "node:child_process"
import dns from "node:dns/promises"
import fs from "fs"
import os from "os"
import path from "path"
import { parse } from "yaml"
import { run as ciRules } from "../../../../apps/unifi/src/ci/run"
import { withUnifiSession } from "../../../../packages/unifi-client/src"
import deploy from "../deploy"
import deployReset from "../deploy-reset"
import destroy from "../destroy"
import { resetDir } from "../paths"
import probe from "../probe"
import provision from "../provision"
import refresh from "../refresh"
import { terraformVars } from "../settings"
import verify from "../verify"
import { cleanSnapshotName, vmId } from "../vm"

// The router: its certificate pin is checked by the real code, and the session
// and the CI rules' own verdict are stood in for.
jest.mock("../../../../apps/unifi/src/ci/run", () => ({ run: jest.fn() }))
jest.mock("../../../../packages/unifi-client/src", () => ({
  createHttpsTransport: jest.fn(),
  withUnifiSession: jest.fn(),
}))
jest.mock("@ha/ansible", () => ({
  ensureCollection: jest.fn(),
  runPlaybook: jest.fn(),
}))
jest.mock("node:child_process", () => ({ spawnSync: jest.fn() }))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.12",
  "k8s/ip": "192.0.2.13",
  "pve-node-2/ssh-host-key": standInHostKey("pve-node-2"),
  "pve-next/host": "192.0.2.11",
  "pve-next/password": "not-a-real-password",
  "windows-ci/product-key": "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
  // Disposable keys made with ssh-keygen; the private halves were discarded.
  "proxmox/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
  "dev/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ dev",
}

// What the plays on the second node are given: the node with its saved host key.
const node = {
  machine: "pve-node-2",
  address: "192.0.2.12",
  hostKey: standInHostKey("pve-node-2"),
}

const configurationApi = (overrides: Record<string, string> = {}) =>
  ({
    get: jest.fn(async (name: string) => {
      const value = { ...values, ...overrides }[name]
      // As 1Password answers for the key nobody has saved yet.
      if (
        value === undefined &&
        name === "windows-ci-firstmate-ssh/public key"
      ) {
        throw new Error(
          `[ERROR] "windows-ci-firstmate-ssh" isn't an item in the "home-ops" vault.`,
        )
      }
      return value
    }),
  }) as unknown as ConfigurationApi<Configuration>

// The version 4 layout of `terraform state pull` for a state that tracks Proxmox VMs.
const state = (...guests: Record<string, unknown>[]) =>
  JSON.stringify({
    version: 4,
    terraform_version: "1.15.3",
    serial: guests.length,
    lineage: "",
    outputs: {},
    resources: guests.map((guest) => ({
      mode: "managed",
      type: "proxmox_vm_qemu",
      name: "windows_ci",
      instances: [{ attributes: guest }],
    })),
    check_results: null,
  })
const ciVm = { vmid: 30400, name: "windows-ci", boot: "order=scsi0;sata0" }
const installedVm = { ...ciVm, boot: "order=scsi0" }

const planOf = (...actions: string[]) =>
  ({
    resource_changes: [
      { address: "proxmox_vm_qemu.windows_ci", change: { actions } },
    ],
  }) as any

// The reset service's playbooks carry their folder: two folders hold a verify.yml.
// The reset service's command is what one run of command.yml differs from another by.
const named = (playbook: string, vars?: unknown) => {
  const command = (vars as { reset_command?: string } | undefined)
    ?.reset_command
  const name =
    path.basename(path.dirname(playbook)) === "reset"
      ? `reset/${path.basename(playbook)}`
      : path.basename(playbook)
  return command ? `${name} ${command}` : name
}

let steps: string[]
beforeEach(() => {
  jest.resetAllMocks()
  steps = []
  jest.mocked(terraform.statePull).mockResolvedValue(state())
  jest.mocked(ensureCollection).mockImplementation((name) => {
    steps.push(`collection ${name}`)
    return name
  })
  jest
    .mocked(runPlaybook)
    .mockImplementation(async (playbook, _hosts, vars) => {
      const media = vars?.media_action ? ` media=${vars.media_action}` : ""
      steps.push(`${named(playbook, vars)}${media}`)
    })
  jest.mocked(terraform.plan).mockImplementation(async (vars) => {
    steps.push(`plan media=${vars?.installMedia}`)
    return planOf("create")
  })
  jest.mocked(terraform.applyPlan).mockImplementation(async () => {
    steps.push("apply")
  })
})

const create = (
  overrides: Record<string, string> = {},
  options: Record<string, unknown> = { diskStorage: "tank" },
) => provision(configurationApi(overrides), undefined, options)

describe("provision", () => {
  let pulledState: string
  beforeEach(() => {
    pulledState = state()
    jest.mocked(terraform.statePull).mockImplementation(async () => pulledState)
    jest.mocked(terraform.plan).mockImplementation(async (vars) => {
      steps.push(`plan media=${vars?.installMedia}`)
      return planOf(
        vars?.installMedia && pulledState === state() ? "create" : "update",
      )
    })
    jest.mocked(terraform.applyPlan).mockImplementation(async (_plan, vars) => {
      steps.push("apply")
      pulledState = state(vars?.installMedia ? ciVm : installedVm)
    })
  })

  // Applying a configuration change does not remove media from a guest that is still running.
  it("installs a new VM, then takes the media and the answer disc away", async () => {
    await create()

    expect(steps).toEqual([
      "pve-prepare.yml media=stage",
      "plan media=true",
      "apply",
      "press-boot-key.yml",
      "wait-install.yml",
      "plan media=false",
      "apply",
      "finish.yml",
      "pve-prepare.yml media=remove",
    ])
  })

  // The Windows runner belongs on the second node, not on the cluster API node (HOO-795).
  it("uses the second node for placement, not the cluster API node", async () => {
    await create()

    const placement = jest.mocked(terraform.plan).mock.calls.map(([vars]) => ({
      target: vars?.targetNode,
      api: vars?.pmApiUrl,
    }))
    expect(placement).toEqual([
      { target: "node-b", api: "https://192.0.2.11:8006/api2/json" },
      { target: "node-b", api: "https://192.0.2.11:8006/api2/json" },
    ])
    const nodeHosts = jest
      .mocked(runPlaybook)
      .mock.calls.map(([, hosts]) => hosts)
    expect(nodeHosts.length).toBeGreaterThan(0)
    for (const hosts of nodeHosts) {
      expect(hosts).toEqual([node])
    }
  })

  it("refuses the cluster API node as the placement target before contacting a node", async () => {
    await expect(create({ "pve-node-2/hostname": "pve-next" })).rejects.toThrow(
      "must be the second node's own host name",
    )

    expect(steps).toEqual([])
    expect(terraform.statePull).not.toHaveBeenCalled()
  })

  // The reported failure left the VM with its media detached.
  it("does not attach the media again to an installed VM", async () => {
    pulledState = state(installedVm)

    await create()

    expect(steps).toEqual([
      "pve-prepare.yml media=keep",
      "plan media=false",
      "apply",
      "finish.yml",
      "pve-prepare.yml media=remove",
    ])
  })

  // An owned VM must not appear as a create in a retry, even if the plan lost track of it.
  it.each([ciVm, installedVm])(
    "refuses to create a VM already in state with boot %j",
    async (vm) => {
      pulledState = state(vm)
      jest.mocked(terraform.plan).mockResolvedValue(planOf("create"))

      await expect(create()).rejects.toThrow(
        "The Terraform plan would create a VM during an update",
      )
      expect(terraform.applyPlan).not.toHaveBeenCalled()
    },
  )

  // The ownership rule applies at both points where an apply hands off to a node play.
  const untrustedStates = [
    ["empty state", state(), "does not hold windows-ci (30400)"],
    [
      "different VM ID",
      state({ ...ciVm, vmid: 30000 }),
      "which is not the windows-ci VM",
    ],
    [
      "different VM name",
      state({ ...ciVm, name: "windows-dev" }),
      "which is not the windows-ci VM",
    ],
    ["non-JSON response", "upstream request timed out", "did not print JSON"],
    [
      "unavailable backend",
      new Error("state bucket unavailable"),
      "state bucket unavailable",
    ],
  ] as const
  it.each(
    [true, false].flatMap((attaching) =>
      untrustedStates.map(
        ([label, response, reason]) =>
          [attaching, label, response, reason] as const,
      ),
    ),
  )(
    "stops before the next node action after apply with media=%s and %s",
    async (attaching, _label, response, reason) => {
      const pull = jest.mocked(terraform.statePull)
      if (!attaching) pull.mockResolvedValueOnce(state(installedVm))
      else pull.mockResolvedValueOnce(state())
      if (response instanceof Error) pull.mockRejectedValueOnce(response)
      else pull.mockResolvedValueOnce(response)

      const run = create()
      await expect(run).rejects.toThrow(
        attaching
          ? "Terraform applied the VM plan with install media. Provisioning stopped before starting the installer:"
          : "Terraform applied the VM plan without install media. Provisioning stopped before restarting the VM:",
      )
      await expect(run).rejects.toThrow(reason)
      await expect(run).rejects.not.toThrow("Nothing was changed")
      await expect(run).rejects.toThrow(
        /local:iso\/windows-ci-autounattend\.iso[\s\S]*\/var\/lib\/windows-ci-unattend/,
      )
      expect(steps).toEqual([
        `pve-prepare.yml media=${attaching ? "stage" : "keep"}`,
        `plan media=${attaching}`,
        "apply",
      ])
    },
  )

  // The installer can still need its answer disc if Terraform did not detach the media.
  it("does not finish or remove the answer disc when detach leaves the installer boot order", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValueOnce(state(installedVm))
      .mockResolvedValueOnce(state(ciVm))

    await expect(create()).rejects.toThrow(
      /installer boot order[\s\S]*local:iso\/windows-ci-autounattend\.iso[\s\S]*\/var\/lib\/windows-ci-unattend/,
    )
    expect(steps).toEqual([
      "pve-prepare.yml media=keep",
      "plan media=false",
      "apply",
    ])
  })

  // A failure can happen after the provider has created the VM but before it reports success.
  it("names the credential files if the create apply fails after creating the VM", async () => {
    jest.mocked(terraform.applyPlan).mockImplementationOnce(async () => {
      pulledState = state(ciVm)
      throw new Error("Terraform apply disconnected")
    })

    await expect(create()).rejects.toThrow(
      /Terraform apply disconnected[\s\S]*local:iso\/windows-ci-autounattend\.iso[\s\S]*\/var\/lib\/windows-ci-unattend/,
    )
    expect(steps).toEqual(["pve-prepare.yml media=stage", "plan media=true"])
  })

  // Without a key Windows installs unactivated and no clean snapshot can ever be saved.
  it.each([undefined, "", "  "])(
    "refuses a product key of %j before it touches anything",
    async (key) => {
      await expect(
        create({ "windows-ci/product-key": key as string }),
      ).rejects.toThrow("windows-ci/product-key")

      expect(steps).toEqual([])
      expect(terraform.statePull).not.toHaveBeenCalled()
    },
  )

  it("keeps the product key off the command line", async () => {
    await create()

    for (const [, , vars] of jest.mocked(runPlaybook).mock.calls) {
      expect(JSON.stringify(vars)).not.toContain(
        values["windows-ci/product-key"],
      )
    }
  })

  it("applies nothing when the node play refuses", async () => {
    jest.mocked(runPlaybook).mockRejectedValue(new Error("not in a cluster"))

    await expect(create()).rejects.toThrow("not in a cluster")

    expect(terraform.plan).not.toHaveBeenCalled()
  })

  it.each([[["delete"]], [["delete", "create"]]])(
    "refuses a plan that would %j the VM",
    async (actions) => {
      jest.mocked(terraform.plan).mockResolvedValue(planOf(...actions))

      await expect(create()).rejects.toThrow(
        "Nothing was applied. To rebuild the VM, run `yarn nx run resource-windows-ci:destroy` first.",
      )

      expect(terraform.applyPlan).not.toHaveBeenCalled()
    },
  )

  it("refuses a state that tracks another guest", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValue(state({ vmid: 30000, name: "windows-dev" }))

    await expect(create()).rejects.toThrow("Nothing was changed")

    expect(steps).toEqual([])
  })
})

describe("destroy", () => {
  // Every plan of up to two changes over these choices. Destroy may apply a plan only
  // when each of its changes does nothing or deletes this project's own VM.
  const changes = [
    ["no-op"],
    ["delete"],
    ["create"],
    ["update"],
    ["delete", "create"],
  ].flatMap((actions) =>
    ["proxmox_vm_qemu.windows_ci", "proxmox_vm_qemu.other"].flatMap((address) =>
      [30400, 30000].flatMap((vmid) =>
        ["windows-ci", "windows-dev"].map((name) => ({
          address,
          change: { actions, before: { vmid, name } },
        })),
      ),
    ),
  )
  const plans = [
    [],
    ...changes.map((one) => [one]),
    ...changes.flatMap((one) => changes.map((two) => [one, two])),
  ]
  const harmless = ({ address, change }: (typeof changes)[number]) =>
    change.actions[0] === "no-op" ||
    (address === "proxmox_vm_qemu.windows_ci" &&
      change.actions.length === 1 &&
      change.actions[0] === "delete" &&
      change.before.vmid === 30400 &&
      change.before.name === "windows-ci")

  it(`applies only a plan that deletes nothing but this VM, over ${plans.length} plans`, async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state(ciVm))
    const wrong: unknown[] = []
    for (const resource_changes of plans) {
      jest.mocked(terraform.applyPlan).mockClear()
      jest.mocked(terraform.plan).mockResolvedValue({ resource_changes } as any)
      await destroy(configurationApi()).catch(() => {})
      const applied = jest.mocked(terraform.applyPlan).mock.calls.length > 0
      if (applied !== resource_changes.every(harmless))
        wrong.push(resource_changes)
    }

    expect(wrong).toEqual([])
  })

  it("refuses a state that tracks another guest, and removes nothing", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValue(state({ vmid: 30000, name: "windows-dev" }))

    await expect(destroy(configurationApi())).rejects.toThrow(
      "Nothing was changed",
    )

    expect(steps).toEqual([])
  })

  it("only cleans up when the state holds no VM", async () => {
    await destroy(configurationApi())

    expect(steps).toEqual(["reset/remove.yml", "cleanup.yml"])
  })

  // The service would roll back and start a VM that is being destroyed.
  it("removes the reset service before it destroys the VM", async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state(ciVm))
    jest.mocked(terraform.plan).mockResolvedValue({
      resource_changes: [
        {
          address: "proxmox_vm_qemu.windows_ci",
          change: { actions: ["delete"], before: ciVm },
        },
      ],
    } as any)

    await destroy(configurationApi())

    expect(steps).toEqual(["reset/remove.yml", "apply", "cleanup.yml"])
  })
})

describe("deploy and refresh", () => {
  it.each([
    ["deploy", deploy, false],
    ["refresh", refresh, true],
  ])(
    "%s holds the reset service, and snapshots only after Windows was set up",
    async (_name, command, fromClean) => {
      await command(configurationApi())

      expect(steps).toEqual([
        "collection ansible.windows",
        "reset/hold.yml",
        "start.yml",
        "deploy.yml",
        "shutdown.yml",
        "snapshot.yml",
        "reset/command.yml resume",
      ])
      const [, start, guest] = jest.mocked(runPlaybook).mock.calls
      expect(start[2]).toMatchObject({ from_clean: fromClean })
      expect(guest[2]).toMatchObject({ update_windows: fromClean })
    },
  )

  // Intent: "put the Windows CI key in before its clean snapshot".
  it.each([
    ["deploy", deploy],
    ["refresh", refresh],
  ])(
    "%s hands the guest play firstmate's key once it is saved, and nothing before",
    async (_name, command) => {
      // A disposable key made with ssh-keygen; the private half was discarded.
      const key =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGrA+WZ67ijH3zGgJZTlZuezOqGvT6qn4plZP0pbY+Fb"

      await command(configurationApi())
      await command(
        configurationApi({
          "windows-ci-firstmate-ssh/public key": key,
          "firstmate-vm/ip": "10.2.0.70",
        }),
      )

      const guest = jest
        .mocked(runPlaybook)
        .mock.calls.filter(
          ([playbook]) => path.basename(playbook) === "deploy.yml",
        )
        .map(([, , vars]) => vars?.firstmate_key_line)
      expect(guest).toEqual([
        "",
        `restrict,from="10.2.0.70" ${key} home-ops-firstmate:windows-ci`,
      ])
    },
  )

  it("changes nothing on the VM when the reset service cannot be held", async () => {
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        steps.push(named(playbook, vars))
        if (named(playbook) === "reset/hold.yml") throw new Error("still busy")
      })

    await expect(refresh(configurationApi())).rejects.toThrow("still busy")

    expect(steps).toEqual(["collection ansible.windows", "reset/hold.yml"])
  })

  // Every step before the snapshot: a failure in any of them saves nothing.
  it.each(["start.yml", "deploy.yml", "shutdown.yml"])(
    "saves no snapshot when %s fails",
    async (failing) => {
      jest
        .mocked(runPlaybook)
        .mockImplementation(async (playbook, _hosts, vars) => {
          steps.push(named(playbook, vars))
          if (path.basename(playbook) === failing) throw new Error("failed")
        })

      await expect(deploy(configurationApi())).rejects.toThrow("failed")
      await expect(refresh(configurationApi())).rejects.toThrow("failed")

      expect(steps).not.toContain("snapshot.yml")
      expect(
        steps.filter((step) => step === "reset/command.yml resume"),
      ).toHaveLength(2)
    },
  )

  it("names snapshots so that the newest sorts last", () => {
    expect(cleanSnapshotName(new Date("2026-12-09T08:07:06.543Z"))).toBe(
      "clean-20261209080706",
    )
  })
})

describe("verify", () => {
  it("checks the node and then Windows, and changes nothing", async () => {
    await verify(configurationApi())

    expect(steps).toEqual([
      "collection ansible.windows",
      "verify-node.yml",
      "reset/verify.yml",
      "verify.yml",
    ])
    expect(jest.mocked(runPlaybook).mock.calls[0][2]).toMatchObject({
      vm_id: "30400",
      cores: 4,
      cpu_units: 50,
      memory_mib: 8192,
      disk_gib: 80,
      vlan_tag: 50,
    })
    expect(terraform.plan).not.toHaveBeenCalled()
  })
})

// The play that reaches the guest, given the shared connection and the limit on new ones.
const expectLimited = (name: string) => {
  const call = jest
    .mocked(runPlaybook)
    .mock.calls.find(([playbook]) => named(playbook) === name)
  expect(call?.[2]).toMatchObject({
    ssh_control_path: expect.any(String),
    ansible_ssh_extra_args: expect.stringContaining("connection_limit.py"),
  })
}

const app = {
  "arc-github-app/github_app_id": "12345",
  "arc-github-app/github_app_installation_id": "67890",
  // Stands for the key: only where it goes matters here.
  "arc-github-app/github_app_private_key": "line one\nline two\n",
  "k8s/ip": "192.0.2.20",
}
const routerMac = "02:00:00:00:00:01"

describe("deploy-reset", () => {
  it("gives the play the App's key as a secret, and the node filter its addresses", async () => {
    await deployReset(configurationApi(app), undefined, { routerMac })

    const [, hosts, vars, , secrets] = jest.mocked(runPlaybook).mock.calls[0]
    expect(steps).toEqual(["reset/deploy.yml"])
    expect(hosts).toEqual([node])
    expect(vars).toMatchObject({
      vm_id: "30400",
      vm_address: "192.168.50.20",
      ci_network: "192.168.50.0/24",
      gateway: "192.168.50.1",
      vlan_tag: 50,
      router_mac: routerMac,
      repository: "andrew-codes/control4-drivers",
      runner_label: "control4-drivers-windows",
    })
    // Extra vars are on ansible-playbook's command line; secrets are not.
    expect(JSON.stringify(vars)).not.toContain("line one")
    expect(secrets).toEqual({
      github_app_id: "12345",
      github_app_installation_id: "67890",
      github_app_private_key: "line one\nline two\n",
    })
  })

  it.each([undefined, "", "192.168.50.1", "02:00:00:00:00:01 accept"])(
    "installs nothing for the router MAC address %j",
    async (value) => {
      await expect(
        deployReset(configurationApi(app), undefined, { routerMac: value }),
      ).rejects.toThrow("--routerMac")

      expect(steps).toEqual([])
    },
  )
})

describe("probe", () => {
  // Where the stand-in reset service keeps its state.
  let folder: string
  let listValues: Record<string, string> | undefined
  let failingControl: string | undefined
  let requests: Record<string, string>[]
  const nas: string = parse(
    fs.readFileSync(
      path.join(
        __dirname,
        "../../../k8s/src/deployment/vars/storage-network.yml",
      ),
      "utf8",
    ),
  ).storage_nas_address

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "probe-test-"))
    listValues = undefined
    failingControl = undefined
    requests = []
  })
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

  // probe.py answers 2 for observations that still need the control after them.
  const answers = (
    failing?: string,
    seen = ["timeout", "timeout"],
    failedStatus = 1,
  ) =>
    jest.mocked(spawnSync).mockImplementation(((
      _program: string,
      args: string[],
      options: { input?: string },
    ) => {
      // Stands in for targets.py, whose own test owns what the list holds.
      if (args[1].endsWith("targets.py")) {
        listValues = JSON.parse(String(options.input))
        return { status: 0, stdout: "{}", stderr: "" }
      }
      // Stands in for storage_control.py, which signs in on k8s-main.
      if (args[1].endsWith("storage_control.py")) {
        const request = JSON.parse(String(options.input))
        requests.push(request)
        steps.push(`storage ${request.phase}`)
        return request.phase === failingControl
          ? { status: 1, stdout: "", stderr: "" }
          : { status: 0, stdout: "{}\n", stderr: "" }
      }
      const mode = args[1]
      steps.push(`probe.py ${mode}`)
      // The guest's record is what Windows saw, which a failed check writes too.
      if (args.includes("--out"))
        fs.writeFileSync(
          args[args.indexOf("--out") + 1],
          JSON.stringify(mode === "guest" ? { targets: seen } : {}),
        )
      const status = mode === failing ? failedStatus : mode === "guest" ? 2 : 0
      return { status, stdout: "{}\n", stderr: "" }
    }) as unknown as typeof spawnSync)

  const home = {
    "unifi/ip": "192.0.2.1",
    "pve-next/host": "192.0.2.11",
    "truenas/ip": "192.0.2.30",
    "windows-dev/ip": "192.0.2.70",
    "home-gateway/ip": "100.64.0.9",
  }
  // The router sign-in, which is never handed on with the list's values.
  const login = {
    "unifi/username": "home-ops-reader",
    "unifi/password": "not-a-real-password",
  }
  const run = () => probe(configurationApi({ ...home, ...login }))

  beforeEach(() => {
    process.env.UNIFI_TLS_FINGERPRINT = "ab".repeat(32)
    process.env.CI_MACBOOK_IPS = "192.0.2.10"
    jest.mocked(ciRules).mockResolvedValue(true)
    jest
      .mocked(withUnifiSession)
      .mockImplementation(async (_transport, _login, use) => use({} as never))
  })
  afterEach(() => {
    delete process.env.UNIFI_TLS_FINGERPRINT
    delete process.env.CI_MACBOOK_IPS
  })

  // The owner's proof has two parts: the router's CI block rules are read back,
  // and the listed addresses do not answer. Without the first nothing is
  // released, held or probed.
  it.each([
    [
      "is missing: no router certificate pin",
      () => delete process.env.UNIFI_TLS_FINGERPRINT,
    ],
    ["refuses", () => jest.mocked(ciRules).mockResolvedValue(false)],
  ])(
    "probes and releases nothing when the router verification %s",
    async (_name, arrange) => {
      answers()
      arrange()

      await expect(run()).rejects.toThrow(
        "The router's CI rules did not verify, so nothing was probed.",
      )

      expect(steps).toEqual([])
    },
  )

  it("checks from Windows between two controls, with the reset service held", async () => {
    answers()

    await run()

    expect(steps).toEqual([
      "collection ansible.windows",
      "reset/hold.yml",
      "storage control-before",
      "probe.py control-before",
      "reset/probe-node.yml",
      "start.yml",
      "probe.py guest-targets",
      "reset/probe.yml",
      "probe.py guest",
      "storage control-after",
      "probe.py control-after",
      "probe.py verify",
      "reset/command.yml resume",
      "reset/command.yml release",
    ])
    const start = jest
      .mocked(runPlaybook)
      .mock.calls.find(([playbook]) => named(playbook) === "start.yml")
    expect(start?.[2]).toMatchObject({ from_clean: true, wait_for_ssh: false })
    expectLimited("reset/probe.yml")
    // HOO-1506, "Print no address": no play of the run shows its hosts or what Ansible says.
    for (const call of jest.mocked(runPlaybook).mock.calls) {
      expect([named(call[0], call[2]), call[5]]).toEqual([
        expect.any(String),
        { quiet: true },
      ])
    }
    // HOO-795: the list must "include the CI and node targets", at every step that reads it.
    // Through the environment: the node's address stays out of every command line.
    const probes = jest
      .mocked(spawnSync)
      .mock.calls.filter(([, args]) =>
        (args as string[])[0].endsWith("probe.py"),
      )
    const runs = new Set<string | undefined>()
    const lists = new Set<string>()
    for (const [, args, options] of probes) {
      expect((args as string[]).join(" ")).not.toContain("192.0.2.12")
      expect(options?.env?.PROBE_REQUIRE).toBe("192.168.50.10:22 192.0.2.12:22")
      expect(options?.env?.PROBE_STORAGE).toBe(`${nas}:3260`)
      runs.add(options?.env?.PROBE_RUN)
      lists.add(
        (args as string[])[(args as string[]).indexOf("--inventory") + 1],
      )
    }
    // HOO-1506: the storage controls come from k8s-main, tied to this run and to one copy of
    // the list, which no save during the run changes.
    expect([...runs]).toEqual([expect.stringMatching(/.{32}/)])
    expect(lists.size).toBe(1)
    // The list is built from these 1Password values.
    expect(listValues).toEqual({
      ...home,
      "pve-node-2/host": "192.0.2.12",
      "k8s/ip": "192.0.2.13",
    })
    expect(requests).toEqual(
      ["control-before", "control-after"].map((phase) =>
        expect.objectContaining({
          phase,
          address: "192.0.2.13",
          run: [...runs][0],
          inventory: Buffer.from("{}").toString("base64"),
        }),
      ),
    )
    const verify = probes.at(-1)![1] as string[]
    expect(verify).toEqual(
      expect.arrayContaining(["--storage-before", "--storage-after"]),
    )
  })

  it.each(["control-before", "guest", "control-after", "verify"])(
    "fails and clears only maintenance when %s fails",
    async (mode) => {
      answers(mode)

      await expect(run()).rejects.toThrow("Isolation is not proven")

      expect(steps.at(-1)).toBe("reset/command.yml resume")
      expect(steps).not.toContain("reset/command.yml release")
    },
  )

  // The node's reset service, already released: reset.py holds it and lets it go.
  const releasedService = () => {
    const actual = jest.requireActual<typeof childProcess>("node:child_process")
    fs.writeFileSync(path.join(folder, "released"), "")
    const starts = path.join(folder, "started")
    fs.writeFileSync(
      path.join(folder, "systemctl"),
      `#!/bin/sh\n: >'${starts}'\n`,
      { mode: 0o755 },
    )
    const config = path.join(folder, "config.json")
    fs.writeFileSync(
      config,
      JSON.stringify({
        state_dir: folder,
        lock_file: path.join(folder, "lock"),
      }),
    )
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        const step = named(playbook, vars)
        steps.push(step)
        const command = step === "reset/hold.yml" ? "hold" : vars?.reset_command
        if (!command) return
        const done = actual.spawnSync(
          "python3",
          ["-B", path.join(resetDir, "files/reset.py"), String(command)],
          {
            env: {
              ...process.env,
              PATH: `${folder}:${process.env.PATH}`,
              WINDOWS_CI_RESET_CONFIG: config,
            },
          },
        )
        expect(done.status).toBe(0)
      })
    return {
      // Whether reset.py asked systemd to start the service.
      started: () => fs.existsSync(starts),
    }
  }

  // The user's choice on a failed isolation check: "Stop jobs only when Windows reached
  // something it should not". The first release still takes a probe that passes.
  const provesNothing: [string, () => void][] = [
    [
      "the storage control-before fails",
      () => {
        answers()
        failingControl = "control-before"
      },
    ],
    [
      "the storage control-after fails",
      () => {
        answers()
        failingControl = "control-after"
      },
    ],
    ["the list is refused", () => answers("control-before")],
    ["Windows gives no result", () => answers("guest-targets")],
    ["verify rejects a control", () => answers("verify", undefined, 3)],
  ]

  it.each(provesNothing)(
    "leaves a released service running when %s",
    async (_why, arrange) => {
      const service = releasedService()
      arrange()

      await expect(run()).rejects.toThrow("Isolation is not proven")

      expect(service.started()).toBe(true)
      expect(steps).not.toContain("reset/command.yml release")
    },
  )

  it.each(provesNothing)(
    "keeps a service that no probe has released held when %s",
    async (_why, arrange) => {
      const service = releasedService()
      fs.rmSync(path.join(folder, "released"))
      arrange()

      await expect(run()).rejects.toThrow("Isolation is not proven")

      expect(service.started()).toBe(false)
    },
  )

  it("keeps an earlier probe's isolation hold when this one proves nothing", async () => {
    const service = releasedService()
    fs.writeFileSync(path.join(folder, "reached"), "")
    answers("guest-targets")

    await expect(run()).rejects.toThrow("Isolation is not proven")

    expect(service.started()).toBe(false)
  })

  it("leaves a released service running after a probe that passed", async () => {
    const service = releasedService()
    answers()

    await run()

    expect(service.started()).toBe(true)
  })

  // HOO-1506, "fail closed": a lost reply leaves it unknown whether the node took the hold.
  it("claims no hold when the node does not confirm the isolation hold", async () => {
    answers(undefined, ["open", "timeout"])
    const written = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "receipt-")),
      "notes",
    )
    process.env.HOME_OPS_NOTES = written
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        if (vars?.reset_command === "keep") throw new Error("unreachable")
        steps.push(named(playbook, vars))
      })

    await expect(run()).rejects.toThrow("unreachable")
    delete process.env.HOME_OPS_NOTES

    // A changing job returns only its receipt, so the launcher's own reader says what arrives.
    const kept = jest
      .requireActual<typeof childProcess>("node:child_process")
      .execFileSync(
        "python3",
        [
          "-B",
          "-c",
          "import runpy, sys; print(*runpy.run_path(sys.argv[1])['job_notes'](sys.argv[2], []), sep='\\n')",
          path.resolve(
            __dirname,
            "../../../../scripts/bin/with-home-ops-secrets",
          ),
          written,
        ],
        { encoding: "utf8" },
      )
    fs.rmSync(path.dirname(written), { recursive: true })
    expect(kept).toContain(
      "The isolation hold on the node could not be confirmed",
    )
    expect(kept).toContain(
      "Do not resume or deploy before you have checked the node",
    )
    expect(kept).not.toContain("stays held")
    expect(steps).not.toContain("reset/command.yml resume")
  })

  // HOO-1506, "Print no address": Node's own lookup error names the host.
  it("names no host when the Proxmox node's name does not resolve", async () => {
    answers()
    // As Node words it, without asking any resolver.
    const lookup = jest
      .spyOn(dns, "lookup")
      .mockRejectedValue(new Error("getaddrinfo ENOTFOUND node-b.invalid"))

    const failure = await probe(
      configurationApi({
        ...home,
        ...login,
        "pve-node-2/host": "node-b.invalid",
      }),
    ).catch((error: Error) => error)
    lookup.mockRestore()

    expect(String(failure)).toContain("does not resolve")
    expect(String(failure)).not.toContain("node-b")
    expect(steps).toEqual(["collection ansible.windows"])
  })

  it("fails when the two storage controls are over fifteen minutes apart", async () => {
    answers()
    let now = 0
    const clock = jest.spyOn(performance, "now").mockImplementation(() => now)
    const usual = jest.mocked(spawnSync).getMockImplementation()!
    jest.mocked(spawnSync).mockImplementation(((
      ...call: Parameters<typeof spawnSync>
    ) => {
      if ((call[1] as string[])[1] === "guest") now = 900_001
      return usual(...call)
    }) as typeof spawnSync)

    await expect(run()).rejects.toThrow("more than 15 minutes")

    expect(steps).not.toContain("probe.py verify")
    expect(steps).not.toContain("reset/command.yml release")
    clock.mockRestore()
  })

  // A failed probe must still say which target Windows reached.
  it("goes on to verify, which names the targets, when Windows reached one", async () => {
    answers("guest", ["timeout", "open"])

    await expect(run()).rejects.toThrow("Isolation is not proven")

    expect(steps).toContain("probe.py control-after")
    expect(steps).toContain("probe.py verify")
  })

  // Keep the reached-target hold even if a later control or verdict fails.
  it.each(["guest", "control-after", "verify"])(
    "keeps the service held when Windows reached a target, also when %s fails",
    async (mode) => {
      answers(mode, ["timeout", "open"])

      await expect(run()).rejects.toThrow("Isolation is not proven")

      expect(steps).toContain("reset/command.yml keep")
      expect(steps).not.toContain("reset/command.yml resume")
      expect(steps).not.toContain("reset/command.yml release")
    },
  )

  it("adds no reached-target hold when the guest observations are unproven", async () => {
    answers("guest", ["timeout", "unproven"])

    await expect(run()).rejects.toThrow("Isolation is not proven")

    expect(steps.at(-1)).toBe("reset/command.yml resume")
    expect(steps).not.toContain("reset/command.yml keep")
  })

  it("starts no VM without a filter on the node", async () => {
    answers()
    jest
      .mocked(runPlaybook)
      .mockImplementation(async (playbook, _hosts, vars) => {
        steps.push(named(playbook, vars))
        if (named(playbook) === "reset/probe-node.yml") throw new Error("none")
      })

    await expect(run()).rejects.toThrow("none")

    expect(steps).not.toContain("start.yml")
    expect(steps.at(-1)).toBe("reset/command.yml resume")
  })
})

describe("the VM's size and place", () => {
  it("is 4 vCPUs at half weight, 8 GiB, 80 GiB, VM 30400 on VLAN 50", () => {
    expect(
      terraformVars(
        {
          nodeName: "node-b",
          nodeHost: node,
          pveHost: "192.0.2.11",
          pmPassword: "not-a-real-password",
        },
        "tank",
        false,
      ),
    ).toMatchObject({
      vmId: "30400",
      cores: 4,
      cpuUnits: 50,
      memoryMiB: 8192,
      diskGiB: 80,
      vlanTag: 50,
    })
  })

  it("is left out of the nightly backup", () => {
    const vars = parse(
      fs.readFileSync(
        path.join(
          __dirname,
          "../../../../apps/pve/src/deploy/vars/pve-next.yml",
        ),
        "utf8",
      ),
    )

    expect(vars.backup_exclude_vmids.split(",")).toContain(vmId)
  })
})
