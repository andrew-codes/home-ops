import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import net from "node:net"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
  type State,
} from "../../test-support/proxmox"

const snapshotPlay = path.join(__dirname, "..", "snapshot.yml")
const startPlay = path.join(__dirname, "..", "start.yml")

const vars = {
  pve_node: "node-b",
  vm_id: "30400",
  snapshot_prefix: "clean-",
}
const old = "clean-20261101000000"
const fresh = "clean-20261201000000"

afterAll(cleanUp)

const save = (state: State) =>
  runOnStandIn(snapshotPlay, state, {
    ...vars,
    snapshot_name: fresh,
    shutdown_retries: 1,
    shutdown_delay: 0,
  })

needsAnsible(describe)("snapshot.yml", () => {
  // Every status `qm status` prints, and a VM that cannot be asked.
  test.each([
    ["running", { status: "running" }],
    ["paused", { status: "paused" }],
    ["unknown", { status: "unknown" }],
    ["not answering", { fail: ["qm status"] }],
  ])(
    "saves no snapshot of a VM that is %s",
    (_name, state) => {
      const result = save({ ...state, snapshots: [old] })

      expect(result.output).toContain("PLAY RECAP")
      expect(result.status).not.toBe(0)
      expect(result.writes).toEqual([])
      expect(result.snapshots).toEqual([old])
    },
    120_000,
  )

  test("snapshots a stopped VM, then removes only the older clean snapshots", () => {
    const result = save({ snapshots: ["by-hand", old] })

    expect(result.output).toContain("failed=0")
    expect(result.status).toBe(0)
    expect(result.writes).toEqual([
      `qm snapshot 30400 ${fresh}`,
      `qm delsnapshot 30400 ${old}`,
    ])
    expect(result.snapshots).toEqual(["by-hand", fresh])
  }, 120_000)

  // Refresh must never leave the node without a clean snapshot to roll back to.
  test.each([
    ["the snapshot fails", { fail: ["qm snapshot"] }],
    ["the snapshot is not listed afterwards", { snapshotLost: true }],
    ["removing the old one fails", { fail: ["qm delsnapshot"] }],
    ["the snapshots cannot be listed", { fail: ["pvesh get"] }],
  ])(
    "keeps a clean snapshot when %s",
    (_name, state) => {
      const result = save({ ...state, snapshots: [old] })

      expect(result.output).toContain("PLAY RECAP")
      expect(result.status).not.toBe(0)
      expect(result.snapshots).toContain(old)
    },
    120_000,
  )
})

needsAnsible(describe)("start.yml", () => {
  const server = net.createServer()
  beforeAll((done) => {
    server.listen(0, "127.0.0.1", done)
  })
  afterAll((done) => {
    server.close(done)
  })

  const start = (fromClean: boolean, state: State) =>
    runOnStandIn(startPlay, state, {
      ...vars,
      from_clean: fromClean,
      guest_ip: "127.0.0.1",
      guest_port: (server.address() as net.AddressInfo).port,
      known_hosts_file: path.join(temporaryDirectory(), "known_hosts"),
    })

  test("deploy refuses a VM that has a clean snapshot and leaves it off", () => {
    const result = start(false, { snapshots: [old] })

    expect(result.output).toContain("already has the clean snapshot")
    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
  }, 120_000)

  test("refresh refuses a VM with no clean snapshot", () => {
    const result = start(true, { snapshots: ["by-hand"] })

    expect(result.output).toContain("no clean snapshot")
    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
  }, 120_000)

  test("refresh rolls back to the newest clean snapshot before it starts the VM", () => {
    const result = start(true, { snapshots: [fresh, old, "by-hand"] })

    expect(result.output).toContain("failed=0")
    expect(result.writes).toEqual([
      `qm rollback 30400 ${fresh}`,
      "qm start 30400",
    ])
  }, 120_000)

  test("deploy starts a new VM without rolling anything back", () => {
    const result = start(false, {})

    expect(result.output).toContain("failed=0")
    expect(result.writes).toEqual(["qm start 30400"])
  }, 120_000)
})
