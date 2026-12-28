import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
} from "../../test-support/proxmox"

const playbook = path.join(__dirname, "..", "pve-prepare.yml")

afterAll(cleanUp)

// The entries `pvesh get /cluster/status` lists.
const cluster = (quorate: number) => ({
  type: "cluster",
  name: "home",
  nodes: 2,
  quorate,
})
const node = (name: string, local: number, online = 1) => ({
  type: "node",
  name,
  local,
  online,
})
const joined = [cluster(1), node("pve-next", 0), node("node-b", 1)]

const windowsIso = "nas-iso:iso/Win11_25H2_English_x64.iso"
const virtioIso = "nas-iso:iso/virtio-win-0.1.285.iso"
const answerVolume = "local:iso/windows-ci-autounattend.iso"
const ciGuest = {
  type: "qemu",
  vmid: 30400,
  name: "windows-ci",
  node: "node-b",
  status: "running",
  maxmem: 8192 * 1048576,
}

type Setup = {
  clusterStatus?: unknown[]
  storageType?: string
  guests?: unknown[]
  snapshots?: string[]
  driveSettings?: (iso: string) => Record<string, unknown>[]
  seedCredentials?: boolean
  hasCapacity?: boolean
  vars?: Record<string, unknown>
}

const run = ({
  clusterStatus = joined,
  storageType = "lvmthin",
  guests = [],
  snapshots = [],
  driveSettings = () => [],
  seedCredentials = false,
  hasCapacity = true,
  vars = {},
}: Setup = {}) => {
  const dir = temporaryDirectory()
  const storage = path.join(dir, "vz")
  const staging = path.join(dir, "staging")
  const iso = path.join(storage, "template/iso/windows-ci-autounattend.iso")
  if (seedCredentials) {
    fs.mkdirSync(path.dirname(iso), { recursive: true })
    fs.mkdirSync(staging, { mode: 0o700 })
    fs.writeFileSync(iso, "installation answer ISO", { mode: 0o600 })
    fs.writeFileSync(
      path.join(staging, "autounattend.xml"),
      "installer answer file",
      { mode: 0o600 },
    )
  }
  const result = runOnStandIn(
    playbook,
    {
      snapshots,
      answers: {
        "/cluster/status": clusterStatus,
        "/cluster/resources": guests,
        ...(hasCapacity
          ? {
              "/storage/tank": { storage: "tank", type: storageType },
              "/nodes/node-b/storage/tank/status": {
                content: "images,rootdir",
                avail: 900 * 1073741824,
              },
              "/nodes/node-b/status": { memory: { total: 132595118080 } },
            }
          : {}),
        "/nodes/node-b/qemu/30400/pending": [
          { key: "boot", value: "order=scsi0" },
          { key: "scsi0", value: "tank:vm-30400-disk-0,size=80G" },
          ...driveSettings(iso),
        ],
        "/nodes/node-b/storage/nas-iso/content": [
          { volid: windowsIso },
          { volid: virtioIso },
        ],
        "/storage/local": {
          storage: "local",
          type: "dir",
          path: storage,
          content: "iso",
        },
      },
    },
    {
      media_action: "stage",
      pve_node: "node-b",
      cluster_node: "pve-next",
      vm_id: "30400",
      vm_name: "windows-ci",
      vm_in_state: false,
      snapshot_prefix: "clean-",
      disk_storage: "tank",
      disk_gib: 80,
      memory_mib: 8192,
      host_reserve_mib: 8192,
      windows_username: "ciadmin",
      windows_password: "stand-in-Password1",
      windows_product_key: "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
      authorized_ssh_keys: [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
      ],
      guest_address: "192.168.50.20",
      guest_prefix_length: 24,
      guest_gateway: "192.168.50.1",
      guest_nameservers: ["1.1.1.1", "8.8.8.8"],
      unattend_owner: os.userInfo().username,
      unattend_group: String(process.getgid?.() ?? 0),
      unattend_staging_dir: staging,
      tfvars_path: path.join(dir, "windows-ci.auto.tfvars.json"),
      ...vars,
    },
    dir,
  )
  const staged = () =>
    Object.fromEntries(
      fs
        .readdirSync(staging)
        .map((name) => [
          name,
          fs.readFileSync(path.join(staging, name), "utf8"),
        ]),
    )
  return {
    ...result,
    staged,
    artifacts: () =>
      [iso, staging].filter(fs.existsSync).map((file) => path.basename(file)),
  }
}

needsAnsible(describe)("pve-prepare.yml", () => {
  test.each([
    ["a node on its own", [node("node-b", 1)]],
    [
      "a cluster without quorum",
      [cluster(0), node("pve-next", 0), node("node-b", 1)],
    ],
    [
      "a cluster whose other node is offline",
      [cluster(1), node("pve-next", 0, 0), node("node-b", 1)],
    ],
    ["another cluster", [cluster(1), node("other", 0), node("node-b", 1)]],
  ])(
    "refuses %s before any write",
    (_name, clusterStatus) => {
      const { status, output, writes } = run({ clusterStatus })

      expect(status).not.toBe(0)
      expect(output).toContain("not in a quorate Proxmox cluster")
      expect(writes).toEqual([])
    },
    120_000,
  )

  test.each(["dir", "lvm", "nfs", "cifs", "iscsi"])(
    "refuses %s disk storage, which takes no VM snapshot, before any write",
    (storageType) => {
      const { status, output, writes } = run({ storageType })

      expect(status).not.toBe(0)
      expect(output).toContain("cannot take VM snapshots")
      expect(writes).toEqual([])
    },
    120_000,
  )

  // The state is said to hold the VM, so that only the guest itself can refuse.
  test.each([
    ["another guest", { name: "other", node: "node-b" }],
    [
      "a VM of this name on another node",
      { name: "windows-ci", node: "node-a" },
    ],
  ])(
    "refuses a VM id that belongs to %s",
    (_name, guest) => {
      const { status, output, writes } = run({
        guests: [{ vmid: 30400, ...guest }],
        vars: { vm_in_state: true },
      })

      expect(status).not.toBe(0)
      expect(output).toContain("is not the windows-ci VM")
      expect(writes).toEqual([])
    },
    120_000,
  )

  // A matching ID, name and node do not establish Terraform ownership.
  test.each(["stage", "keep", "remove"])(
    "refuses to %s media if Terraform does not track the matching VM",
    (media_action) => {
      const { status, output, writes, artifacts } = run({
        guests: [ciGuest],
        seedCredentials: media_action === "remove",
        vars: { media_action },
      })

      expect(status).not.toBe(0)
      expect(output).toContain("does not hold it")
      expect(writes).toEqual([])
      if (media_action === "remove") {
        expect(artifacts()).toEqual(["windows-ci-autounattend.iso", "staging"])
      }
    },
    120_000,
  )

  // A disk-only boot order does not mean the CD-ROM is detached. Check both configs.
  test.each([
    { current: true, pending: false },
    { current: false, pending: true },
    { current: true, pending: true },
    { current: false, pending: false },
  ])(
    "cleans only if neither current nor pending settings reference the ISO (%j)",
    ({ current, pending }) => {
      const { status, output, artifacts } = run({
        guests: [ciGuest],
        seedCredentials: true,
        hasCapacity: false,
        driveSettings: (iso) => [
          {
            key: "sata2",
            value: `${current ? iso : virtioIso},media=cdrom`,
            ...(pending
              ? { pending: `media=cdrom,file=${answerVolume}` }
              : { pending: "none,media=cdrom" }),
          },
        ],
        vars: { media_action: "remove", vm_in_state: true },
      })

      if (current || pending) {
        expect(status).not.toBe(0)
        expect(output).toContain(`still references ${answerVolume}`)
        expect(artifacts()).toEqual(["windows-ci-autounattend.iso", "staging"])
      } else {
        // Removal allocates nothing and must not depend on disk or memory admission.
        expect(status).toBe(0)
        expect(artifacts()).toEqual([])
      }
    },
    120_000,
  )

  test("refuses to change a VM that has a clean snapshot", () => {
    const { status, output, writes } = run({
      guests: [{ vmid: 30400, name: "windows-ci", node: "node-b" }],
      snapshots: ["clean-20261201000000"],
      vars: { vm_in_state: true },
    })

    expect(status).not.toBe(0)
    expect(output).toContain("already has a clean snapshot")
    expect(writes).toEqual([])
  }, 120_000)

  test("builds an answer disc with a fixed address and nothing of windows-dev's remote access", () => {
    const { status, output, staged } = run()
    expect(output).toContain("failed=0")
    expect(status).toBe(0)

    const files = staged()
    expect(Object.keys(files).sort()).toEqual([
      "autounattend.xml",
      "enable-ssh.ps1",
      "firstlogon.ps1",
      "network.ps1",
    ])
    for (const [name, content] of Object.entries(files)) {
      expect([name, content]).toEqual([
        name,
        expect.not.stringMatching(
          /tailscale|infinitary|fDenyTSConnections|remote ?desktop|3389/i,
        ),
      ])
    }
    const answer = files["autounattend.xml"]
    expect(answer).toContain("<Key>AAAAA-BBBBB-CCCCC-DDDDD-EEEEE</Key>")
    // The address comes first: OpenSSH is downloaded in the next command.
    expect(answer.indexOf("network.ps1")).toBeGreaterThan(-1)
    expect(answer.indexOf("network.ps1")).toBeLessThan(
      answer.indexOf("enable-ssh.ps1"),
    )
    expect(answer.indexOf("enable-ssh.ps1")).toBeLessThan(
      answer.indexOf("firstlogon.ps1"),
    )
    expect(
      [...answer.matchAll(/<Order>(\d+)<\/Order>/g)].length,
    ).toBeGreaterThan(3)
    expect(files["network.ps1"]).toContain("-IPAddress '192.168.50.20'")
    expect(files["network.ps1"]).toContain(
      "-ServerAddresses @('1.1.1.1', '8.8.8.8')",
    )
    expect(output).not.toContain("stand-in-Password1")
  }, 120_000)
})
