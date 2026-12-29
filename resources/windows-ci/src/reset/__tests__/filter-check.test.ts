import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import fs from "node:fs"
import path from "node:path"
import { cleanUp, runOnStandIn, type State } from "../../test-support/proxmox"

// HOO-1144: "a filter check that works while the service is held". The check is the real play on a
// folder that stands for the node.

afterAll(cleanUp)

// What `nft list table bridge windows_ci` printed for files/windows-ci.nft, loaded in a network
// namespace with the VM, router and addresses below.
const table = fs.readFileSync(path.join(__dirname, "filter-table.txt"), "utf8")
const vmMac = "BC:24:11:AA:BB:CC"
const routerMac = "02:11:22:33:44:55"
const reset = "systemctl is-active windows-ci-reset.service"

const check = (state: State, router = routerMac, mac = vmMac) =>
  runOnStandIn(
    path.join(__dirname, "..", "filter-check.yml"),
    {
      table,
      answers: {
        "/nodes/node-b/qemu/30400/config": {
          net0: `virtio=${mac},bridge=vmbr0,tag=50`,
        },
      },
      ...state,
    },
    { pve_node: "node-b", vm_id: "30400", router_mac: router },
  )

needsAnsible(describe)("filter-check.yml", () => {
  it("passes on the loaded filter while the service is held, and starts nothing", () => {
    const result = check({ fail: [reset] })

    expect(result.output).not.toContain("FAIL -")
    expect(result.output).toContain("so it gives no job")
    expect(result.status).toBe(0)
    expect(
      result.writes.filter((line) => !line.startsWith("systemctl is-active")),
    ).toEqual(["nft list table bridge windows_ci"])
  }, 60_000)

  it.each([
    ["another router's address", {}, "02:11:22:33:44:66", vmMac, "router"],
    ["a VM with another address", {}, routerMac, "BC:24:11:AA:BB:CD", "own"],
    ["no table", { table: "" }, routerMac, vmMac, "port"],
    [
      "a filter without the rule for the node itself",
      { table: table.replace('iifname "tap30400i0" drop', "") },
      routerMac,
      vmMac,
      "port",
    ],
    [
      "a stopped filter unit",
      { fail: ["systemctl is-active windows-ci-filter.service"] },
      routerMac,
      vmMac,
      "windows-ci-filter.service",
    ],
  ])(
    "fails for %s",
    (_name, state, router, mac, failed) => {
      const result = check(state, router, mac)

      expect(result.status).not.toBe(0)
      expect(result.output).toMatch(new RegExp(`FAIL - [^"]*${failed}`))
    },
    60_000,
  )
})
