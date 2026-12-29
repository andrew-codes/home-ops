import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import fs from "node:fs"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
  type State,
} from "../../test-support/proxmox"

// HOO-1144: "a filter check that works while the service is held". The check is the real play on a
// folder that stands for the node.

afterAll(cleanUp)

// What `nft list table bridge windows_ci` printed for files/windows-ci.nft, loaded in a network
// namespace with the VM, router and addresses below.
const table = fs.readFileSync(path.join(__dirname, "filter-table.txt"), "utf8")
const vmMac = "BC:24:11:AA:BB:CC"
const routerMac = "02:11:22:33:44:55"
const reset = "systemctl is-active windows-ci-reset.service"

const definitionFile = fs.readFileSync(
  path.join(__dirname, "..", "files", "windows-ci.nft"),
  "utf8",
)

type Node = {
  router?: string
  mac?: string
  /** What the node's copy of files/windows-ci.nft holds. */
  installed?: string
  /** The files of the reset service's state folder. */
  holds?: string[]
  requireHold?: boolean
}

const check = (
  state: State,
  {
    router = routerMac,
    mac = vmMac,
    installed = definitionFile,
    holds = [],
    requireHold = true,
  }: Node = {},
) => {
  const node = temporaryDirectory()
  fs.writeFileSync(path.join(node, "windows-ci.nft"), installed)
  holds.forEach((name) => fs.writeFileSync(path.join(node, name), ""))
  return runOnStandIn(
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
    {
      pve_node: "node-b",
      vm_id: "30400",
      router_mac: router,
      require_hold: requireHold,
      config_dir: node,
      state_dir: node,
    },
  )
}

// Each still holds every line the other checks look for.
const ciDeny = `\t\tip daddr 192.168.50.0/24 drop comment "a CI address, through the router"\n`
const hook = "type filter hook input priority filter; policy accept;"
const jumps = `\t\tiifname "tap30400i0" jump from_vm\n\t\toifname "tap30400i0" jump to_vm\n`
const swapped = `\t\toifname "tap30400i0" jump to_vm\n\t\tiifname "tap30400i0" jump from_vm\n`
const without = (text: string) => {
  expect(table).toContain(text)
  return { table: table.replace(text, ""), definition: table }
}

needsAnsible(describe)("filter-check.yml", () => {
  it("passes on the loaded filter while the service is held, and starts nothing", () => {
    const result = check({ fail: [reset] })

    expect(result.output).not.toContain("FAIL -")
    expect(result.output).toContain("so it gives no job")
    expect(result.status).toBe(0)
    expect(
      result.writes.filter((line) => !line.startsWith("systemctl is-active")),
    ).toEqual([
      "nft list table bridge windows_ci",
      expect.stringMatching(/^unshare --net sh -c /),
    ])
  }, 60_000)

  it.each([
    ["another router's address", {}, { router: "02:11:22:33:44:66" }, "router"],
    ["a VM with another address", {}, { mac: "BC:24:11:AA:BB:CD" }, "own"],
    ["no table", { table: "", definition: table }, {}, "port"],
    [
      "a filter without the rule for the node itself",
      without('iifname "tap30400i0" drop'),
      {},
      "port",
    ],
    [
      "a table without the CI network's rule",
      without(ciDeny),
      {},
      "definition",
    ],
    ["a chain that lost its hook", without(hook), {}, "definition"],
    [
      "rules in another order",
      { table: table.replace(jumps, swapped), definition: table },
      {},
      "definition",
    ],
    [
      "an installed filter that is not the repository's",
      {},
      { installed: definitionFile.replace("drop", "accept") },
      "installed",
    ],
    [
      "a stopped filter unit",
      { fail: ["systemctl is-active windows-ci-filter.service"] },
      {},
      "windows-ci-filter.service",
    ],
    [
      "a released service, before the probe",
      {},
      { holds: ["released"] },
      "held",
    ],
  ])(
    "fails for %s",
    (_name, state, node, failed) => {
      const result = check(state, node)

      expect(result.status).not.toBe(0)
      expect(result.output).toMatch(new RegExp(`FAIL - [^"]*${failed}`))
    },
    60_000,
  )

  it.each(["hold", "reached"])(
    "passes a released service that %s holds again",
    (name) => {
      expect(check({}, { holds: ["released", name] }).status).toBe(0)
    },
    60_000,
  )

  it("answers for a released service when no hold is asked for", () => {
    const result = check({}, { holds: ["released"], requireHold: false })

    expect(result.status).toBe(0)
    expect(result.output).toContain("The reset service is not held.")
  }, 60_000)
})
