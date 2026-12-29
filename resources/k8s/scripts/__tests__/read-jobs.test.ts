import { runPlaybook } from "@ha/ansible"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import type { TerraformPlan } from "@ha/terraform"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { createServer } from "node:tls"
import { trustApiCertificate } from "../api-certificate"
import iscsiThroughput from "../iscsi-throughput"
import iscsiVerify from "../iscsi-verify"
import { plannedChanges } from "../plan-check"
import vmPlanNoChange from "../vm-plan-no-change"

// Intent: HOO-1145, the k8s-main move's checks run as read jobs from a phone.

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({ plan: jest.fn(), statePull: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const values: Record<string, string> = {
  "k8s/ip": "10.2.0.144",
  "k8s/ssh-host-key": standInHostKey("k8s-main"),
  "truenas/ip": "10.5.90.74",
  "unifi/ip": "10.0.0.1",
  "pve-next/host": "pve-next.local",
  "pve-next/password": "pw",
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "pve-node-2.local",
  "proxmox/ssh-key/public": "ssh-ed25519 AAAA proxmox",
  "dev/ssh-key/public": "ssh-ed25519 AAAA dev",
  "proxmox/nameserver": "10.0.0.2",
}
const configurationApi = { get: async (name: string) => values[name] } as any

const VM = "proxmox_vm_qemu.k8s-main-node"
// What `terraform show -json` of Terraform 1.15.3 printed for one plan of each kind of change,
// made with its built-in terraform_data resource and given the VM's address. Only the fields the
// check reads are kept.
const plans: Record<string, TerraformPlan> = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures/terraform-plans.json"), "utf8"),
)

// Whether a test acts as a job is what it sets, never what the shell that runs it has.
const settings = ["API_PORT", "HOME_OPS_IDENTITY", "HOME_OPS_KNOWN_HOSTS"]

beforeEach(() => {
  jest.clearAllMocks()
  for (const name of settings) delete process.env[name]
  // The state holds the VM, as `terraform state pull` prints it.
  ;(terraform.statePull as jest.Mock).mockResolvedValue(
    JSON.stringify({
      version: 4,
      resources: [
        {
          type: "proxmox_vm_qemu",
          name: "k8s-main-node",
          instances: [{ attributes: { id: "pve-next/qemu/120144" } }],
        },
      ],
    }),
  )
})

// Intent: HOO-1145, "vm-plan's job must fail unless the plan shows no change; a PASS line is not
// enough."
describe("plannedChanges", () => {
  // Rule: it is empty only when Terraform says the plan changes nothing and the VM is in it.
  // Every case: each kind of plan, with and without the VM, with and without the verdict.
  const kinds = [
    "unchanged",
    "updated",
    "replaced",
    "deleted",
    "created",
    "forgotten",
    "moved",
    "imported",
    "output-only",
  ]
  const cases = kinds.flatMap((kind) =>
    [true, false].flatMap((hasVm) =>
      [true, false].map((hasVerdict) => ({ kind, hasVm, hasVerdict })),
    ),
  )

  it.each(cases)(
    "judges a plan: $kind, VM in it $hasVm, verdict in it $hasVerdict",
    ({ kind, hasVm, hasVerdict }) => {
      const { applyable, resource_changes = [], ...rest } = plans[kind]
      const planned = plannedChanges({
        ...rest,
        ...(hasVerdict && { applyable }),
        resource_changes: resource_changes.map((one) =>
          hasVm || one.address !== VM
            ? one
            : { ...one, address: "proxmox_vm_qemu.other" },
        ),
      })
      expect(planned.length === 0).toBe(
        kind === "unchanged" && hasVm && hasVerdict,
      )
    },
  )

  it.each([
    ["moved", `${VM}: no-op, moved from proxmox_vm_qemu.k8s-main ()`],
    ["imported", "terraform_data.more: no-op, imported ()"],
    ["output-only", "output id: update"],
    ["updated", `${VM}: update (input, output)`],
  ])("names what a %s plan changes, and no value", (kind, line) => {
    expect(plannedChanges(plans[kind])).toEqual([line])
  })

  it("is not empty for a plan with no resources at all", () => {
    expect(plannedChanges({ applyable: false })).toEqual([
      `${VM} is not in the plan.`,
    ])
  })
})

describe("vm-plan/no-change", () => {
  // A job's checkout is removed with the run, also when the job is killed.
  it("saves the plan, which holds passwords, inside the checkout", async () => {
    const before = process.env.TMPDIR
    let savedIn: string | undefined
    ;(terraform.plan as jest.Mock).mockImplementation(async () => {
      savedIn = process.env.TMPDIR
      return plans.unchanged
    })
    await vmPlanNoChange(configurationApi)
    process.env.TMPDIR = before
    expect(savedIn).toBe(path.resolve(__dirname, "../../.terraform"))
  })

  it("passes on a plan that changes nothing, reading no SSH host of the VM's node", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue(plans.unchanged)
    const read: string[] = []
    await expect(
      vmPlanNoChange({
        get: async (name: string) => {
          read.push(name)
          return values[name]
        },
      } as any),
    ).resolves.toBeUndefined()
    expect(read).not.toContain("pve-node-2/host")
    // A plan for any other name than the node's own would never be empty after the move.
    expect((terraform.plan as jest.Mock).mock.calls[0][0].targetNode).toBe(
      "node-b",
    )
  })

  // `vm-plan` itself passes this plan.
  it("fails on the plan that only adds the storage NIC", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({
      applyable: true,
      resource_changes: [
        {
          address: VM,
          change: {
            actions: ["update"],
            before: { network: [{ id: 0, bridge: "vmbr0" }] },
            after: {
              network: [
                { id: 0, bridge: "vmbr0" },
                { id: 1, bridge: "vmbr1", macaddr: "02:00:00:20:00:02" },
              ],
            },
          },
        },
      ],
    })
    await expect(vmPlanNoChange(configurationApi)).rejects.toThrow(
      "The plan is not empty. Nothing was changed.",
    )
  })

  it("fails on a plan that only moves a resource", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue(plans.moved)
    await expect(vmPlanNoChange(configurationApi)).rejects.toThrow(
      "The plan is not empty. Nothing was changed.",
    )
  })
})

// Intent: the user's answer to the review of HOO-1145, "Keep the phone check and verify the server",
// and HOO-1413, which "covers a node with its own pveproxy-ssl.pem or says why not".
describe("vm-plan/no-change, the Proxmox certificate", () => {
  const address = "192.0.2.10"
  const folder = mkdtempSync(path.join(tmpdir(), "vm-job-"))
  const knownHosts = path.join(folder, "known_hosts")
  const identity = path.join(folder, "identity.pub")
  const asked = path.join(folder, "ssh-asked")
  const answer = path.join(folder, "ssh-answer")
  const before = { ...process.env }
  writeFileSync(
    identity,
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ job\n",
  )
  // Stands in for ssh: records what it was asked, then prints what the node would. With API_PORT
  // it runs the command itself, against a server on that port.
  writeFileSync(
    path.join(folder, "ssh"),
    `#!/bin/sh
printf '%s\\n' "$@" >"${asked}"
[ -n "$API_PORT" ] || exec cat "${answer}"
for command; do :; done
timeout() { shift; "$@"; }
hostname() { [ "$1" = -d ] && echo example.com; }
eval "$(printf '%s' "$command" | sed "s/127.0.0.1:8006/127.0.0.1:$API_PORT/")"
`,
  )
  chmodSync(path.join(folder, "ssh"), 0o755)
  afterAll(() => rmSync(folder, { recursive: true, force: true }))
  beforeEach(() => {
    rmSync(asked, { force: true })
    process.env.PATH = `${folder}:${before.PATH}`
    process.env.HOME_OPS_KNOWN_HOSTS = knownHosts
    process.env.HOME_OPS_IDENTITY = identity
    delete process.env.SSL_CERT_FILE
  })
  afterEach(() => {
    process.env = { ...before }
  })
  const jobConfiguration = {
    get: async (name: string) =>
      name === "pve-next/host" ? address : values[name],
  } as any

  // Made once with openssl, in the forms Proxmox VE 9 gives its own: `authority` signed `node`,
  // `own` and `elsewhere`. `elsewhere` lists another address, `otherDomain` the same short name in
  // another domain. `otherDomain`, `signing` and `versionOne` are self-signed.
  const certificates: Record<string, string> = JSON.parse(
    readFileSync(path.join(__dirname, "fixtures/certificates.json"), "utf8"),
  )
  const nodePrints = (names: string[], domain = "example.com") =>
    writeFileSync(
      answer,
      [`${domain}\n`, ...names.map((name) => certificates[name])].join(""),
    )
  // The name of the certificate Terraform would trust, or why it would not run.
  const trusted = async (): Promise<string> => {
    delete process.env.SSL_CERT_FILE
    try {
      await trustApiCertificate(address, folder)
    } catch (error) {
      return (error as Error).message
    }
    const file = process.env.SSL_CERT_FILE
    if (!file) return "nothing"
    const text = readFileSync(file, "utf8")
    const found = Object.keys(certificates).filter(
      (name) => certificates[name] === text,
    )
    return found.join() || text
  }

  // Rule: a job trusts only the certificate pve-next's API presents, never one that can sign
  // others, and only when every name on it is pve-next's own. Every case: up to two certificates of
  // the ten kinds in the fixture, in either order, as what the node prints. The API presents the
  // first.
  const names = Object.keys(certificates)
  const printed: string[][] = [
    [],
    ...names.map((one) => [one]),
    ...names.flatMap((one) => names.map((two) => [one, two])),
  ]
  const refusal = (why: string) =>
    `Cannot trust the certificate of the Proxmox API at ${address}: ${why}. Nothing was changed.`
  const signs =
    "it can sign other certificates, so trusting it would trust every server it signs"
  const alsoLists = (name: string, node = "pve-next.example.com") =>
    refusal(
      `it lists ${name}, which is not a name of ${node}, so trusting it would trust another server too. Give pve-next a certificate with its own names alone, or run resource-k8s:vm-plan on a computer that already trusts this one`,
    )
  const outcomes: Record<string, string> = {
    node: "node",
    own: "own",
    authority: refusal(signs),
    signing: refusal(signs),
    elsewhere: refusal("it does not list that address"),
    versionOne: refusal("it does not list that address"),
    wildcard: alsoLists("DNS:*.example.com"),
    secondAddress: alsoLists("IP Address:192.0.2.11"),
    shared: alsoLists("DNS:state.example.com"),
    otherDomain: alsoLists("DNS:pve-next.example.net"),
  }
  it("trusts only the server's own certificate, whatever the node prints", async () => {
    for (const prints of printed) {
      nodePrints(prints)
      expect({ prints, outcome: await trusted() }).toEqual({
        prints,
        outcome:
          outcomes[prints[0]] ?? refusal("the node printed no certificate"),
      })
    }
  })

  it.each([
    ["example.net", "otherDomain", "otherDomain"],
    [
      "example.net",
      "node",
      alsoLists("DNS:pve-next.example.com", "pve-next.example.net"),
    ],
    ["", "node", alsoLists("DNS:pve-next.example.com", "pve-next")],
  ])(
    "takes the domain from the node: in '%s', %s",
    async (domain, certificate, outcome) => {
      nodePrints([certificate], domain)
      expect(await trusted()).toBe(outcome)
    },
  )

  it("reads what the running API presents, without the authority it sends along", async () => {
    // The API's own key is needed to serve, so this pair is made for the test and goes with it.
    const key = path.join(folder, "api.key")
    const made = path.join(folder, "api.pem")
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=pve-next.example.com"],
        ...["-config", path.join(__dirname, "fixtures/api-certificate.cnf")],
        ...["-keyout", key, "-out", made],
      ],
      { stdio: "ignore" },
    )
    const presented = readFileSync(made, "utf8")
    const api = createServer({
      key: readFileSync(key),
      cert: presented + certificates.authority,
    })
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve))
    process.env.API_PORT = String((api.address() as AddressInfo).port)
    try {
      expect(await trusted()).toBe(presented)
    } finally {
      await new Promise((resolve) => api.close(resolve))
    }
  })

  it("reads it over the job's login, from the node with the saved host key", async () => {
    nodePrints(["node"])
    await trustApiCertificate(address, folder)
    expect(readFileSync(asked, "utf8").split("\n")).toEqual(
      expect.arrayContaining([
        "StrictHostKeyChecking=yes",
        `UserKnownHostsFile=${knownHosts}`,
        "GlobalKnownHostsFile=/dev/null",
        // No connection another run left open, over which ssh would check no key.
        "ControlPath=none",
        `root@${address}`,
      ]),
    )
  })

  it("plans nothing when the certificate cannot be read", async () => {
    rmSync(answer, { force: true })
    await expect(vmPlanNoChange(jobConfiguration)).rejects.toThrow(
      "Could not read the API's certificate",
    )
    expect(terraform.plan).not.toHaveBeenCalled()
  })

  it("leaves the trust to the computer outside a job", async () => {
    delete process.env.HOME_OPS_KNOWN_HOSTS
    delete process.env.HOME_OPS_IDENTITY
    ;(terraform.plan as jest.Mock).mockResolvedValue(plans.unchanged)
    await vmPlanNoChange(jobConfiguration)
    expect(process.env.SSL_CERT_FILE).toBeUndefined()
    expect(existsSync(asked)).toBe(false)
  })
})

// Intent: HOO-1105, a job logs in with its own key only to the machine's saved host key.
describe.each([
  ["iscsi-verify", iscsiVerify],
  ["iscsi-throughput", iscsiThroughput],
])("%s", (_name, run) => {
  const folder = mkdtempSync(path.join(tmpdir(), "iscsi-job-"))
  const knownHosts = path.join(folder, "known_hosts")
  const identity = path.join(folder, "identity.pub")
  writeFileSync(
    identity,
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ job\n",
  )
  afterAll(() => rmSync(folder, { recursive: true, force: true }))
  afterEach(() => {
    delete process.env.HOME_OPS_KNOWN_HOSTS
    delete process.env.HOME_OPS_IDENTITY
  })
  const hosts = () => (runPlaybook as jest.Mock).mock.calls[0][1]

  it("trusts the host key a job hands it, and reads no other", async () => {
    process.env.HOME_OPS_KNOWN_HOSTS = knownHosts
    process.env.HOME_OPS_IDENTITY = identity
    const handed = standInHostKey("handed to the job")
    writeFileSync(knownHosts, `10.2.0.144 ${handed}\n`)
    const read: string[] = []
    await run({
      get: async (name: string) => {
        read.push(name)
        return values[name]
      },
    } as any)
    expect(hosts()).toEqual([
      { machine: "k8s-main", address: "10.2.0.144", hostKey: handed },
    ])
    expect(read.filter((name) => name.includes("host-key"))).toEqual([])
  })

  it("trusts the host key saved in 1Password outside a job", async () => {
    await run(configurationApi)
    expect(hosts()).toEqual([
      {
        machine: "k8s-main",
        address: "10.2.0.144",
        hostKey: values["k8s/ssh-host-key"],
      },
    ])
  })
})
