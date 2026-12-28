import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
  type State,
} from "../../test-support/proxmox"
import { hasPwsh, runOnWindows, windowsGuest } from "../../test-support/windows"

const nodePlay = path.join(__dirname, "..", "verify-node.yml")
const guestPlay = path.join(__dirname, "..", "verify.yml")
const deployPlay = path.join(__dirname, "..", "deploy.yml")

afterAll(cleanUp)

// What `pvesh get .../qemu/30400/config` answers for the VM as provision leaves it.
const config = {
  name: "windows-ci",
  cores: 4,
  sockets: 1,
  cpuunits: 50,
  memory: "8192",
  balloon: 0,
  onboot: 0,
  scsi0: "tank-vm:vm-30400-disk-1,discard=on,iothread=1,size=80G,ssd=1",
  net0: "virtio=BC:24:11:2A:5F:01,bridge=vmbr0,tag=50",
}

const daysAgo = (days: number) => Math.floor(Date.now() / 1000) - days * 86400

const check = (change: Record<string, unknown> = {}, state: State = {}) =>
  runOnStandIn(
    nodePlay,
    {
      snapshots: ["clean-20261201000000"],
      snaptime: daysAgo(1),
      answers: {
        "/nodes/node-b/qemu/30400/config": { ...config, ...change },
      },
      ...state,
    },
    {
      pve_node: "node-b",
      vm_id: "30400",
      vm_name: "windows-ci",
      cores: 4,
      cpu_units: 50,
      memory_mib: 8192,
      disk_gib: 80,
      vlan_tag: 50,
      snapshot_prefix: "clean-",
    },
  )

needsAnsible(describe)("verify-node.yml", () => {
  test("passes the VM as provision leaves it, and writes nothing", () => {
    const result = check()

    expect(result.output).not.toContain("FAIL")
    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
  }, 120_000)

  test.each([
    ["CPU weight 50", { cpuunits: 100 }, {}],
    ["8192 MiB of fixed memory", { balloon: 4096 }, {}],
    ["80 GiB disk", { scsi0: "tank-vm:vm-30400-disk-1,size=800G" }, {}],
    [
      "network card on VLAN 50",
      { net0: "virtio=BC:24:11:2A:5F:01,bridge=vmbr0" },
      {},
    ],
    ["does not start with the node", { onboot: 1 }, {}],
    [
      "no install media attached",
      { sata1: "nas-iso:iso/virtio-win.iso,media=cdrom" },
      {},
    ],
    ["one clean snapshot, under 45 days old", {}, { snapshots: [] }],
    ["one clean snapshot, under 45 days old", {}, { snaptime: daysAgo(46) }],
  ])(
    "fails %s when it is wrong",
    (name, change, state) => {
      const result = check(change, state)

      expect(result.output).toContain(`FAIL - ${name}`)
      expect(result.status).not.toBe(0)
    },
    120_000,
  )
})

const describeWithPwsh = hasPwsh ? needsAnsible(describe) : describe.skip

describeWithPwsh("verify.yml", () => {
  // Stands for the guest's SSH port; the play itself runs on the local connection.
  const server = net.createServer()
  beforeAll((done) => {
    server.listen(0, "127.0.0.1", done)
  })
  afterAll((done) => {
    server.close(done)
  })
  // The limit's log, a new one for each check so earlier tests do not count.
  const limit = () => ({
    connection_limit: path.join(
      __dirname,
      "../../../scripts/connection_limit.py",
    ),
    connection_log: path.join(temporaryDirectory(), "connections"),
    connection_notices: path.join(temporaryDirectory(), "notices"),
  })
  const listening = () => ({
    ...limit(),
    ansible_port: (server.address() as net.AddressInfo).port,
  })

  test("passes a deployed Windows", () => {
    const guest = windowsGuest()
    runOnWindows(deployPlay, guest)

    const { status, output } = runOnWindows(guestPlay, guest, listening())

    expect(output).toContain("PASS - activated")
    expect(status).toBe(0)
  }, 240_000)

  test("fails a Windows nobody deployed, and changes nothing on it", () => {
    const guest = windowsGuest()

    const { status, output } = runOnWindows(guestPlay, guest, listening())

    expect(output).toContain("FAIL - ")
    expect(status).not.toBe(0)
    expect(guest.calls()).toEqual([])
  }, 120_000)

  test("says Windows was not checked when the VM does not answer", () => {
    const { status, output } = runOnWindows(guestPlay, windowsGuest(), {
      ...limit(),
      ansible_port: 1,
    })

    expect(output).toContain("NOT CHECKED")
    expect(status).toBe(0)
  }, 120_000)

  test("fails, rather than calls the VM off, when the limit's log cannot be read", () => {
    const vars = listening()
    fs.writeFileSync(vars.connection_log, "not a time\n")

    const { status, output } = runOnWindows(guestPlay, windowsGuest(), vars)

    expect(output).not.toContain("NOT CHECKED")
    expect(status).not.toBe(0)
  }, 120_000)
})
