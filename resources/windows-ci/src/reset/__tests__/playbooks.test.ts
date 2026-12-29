import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
  type State,
} from "../../test-support/proxmox"

// The plan the user approved: the node gets "a small service", "a filter on that node",
// the App "key readable by root only on the node", and "no log holds the key, a token or
// a configuration". The plays run here on a folder that stands for the node.

afterAll(cleanUp)

const snapshot = "clean-20261201000000"
const startReset = "systemctl start --no-block windows-ci-reset.service"
const user = os.userInfo().username
const group = spawnSync("id", ["-gn"], { encoding: "utf8" }).stdout.trim()

// Made for this run: what a key looks like, and only ever written to this folder.
const key = spawnSync("openssl", ["genrsa", "2048"], {
  encoding: "utf8",
}).stdout

const vmConfig = {
  "/nodes/node-b/qemu/30400/config": {
    net0: "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,tag=50",
  },
}

const node = () => {
  const root = temporaryDirectory()
  const at = (name: string) => path.join(root, name)
  fs.mkdirSync(at("units"))
  fs.writeFileSync(
    at("interfaces"),
    "auto vmbr0\niface vmbr0 inet manual\n\tbridge-ports nic0 nic1\n\tbridge-stp off\n",
  )
  const vars = {
    install_dir: at("lib"),
    config_dir: at("etc"),
    state_dir: at("state"),
    unit_dir: at("units"),
    lock_file: at("lock"),
    interfaces_file: at("interfaces"),
    file_owner: user,
    file_group: group,
  }
  const run = (playbook: string, state: State, extra = {}) =>
    runOnStandIn(path.join(__dirname, "..", playbook), state, {
      ...vars,
      ...extra,
    })
  const deploy = (state: State, extra = {}) =>
    run(
      "deploy.yml",
      { answers: vmConfig, ...state },
      {
        pve_node: "node-b",
        vm_id: "30400",
        snapshot_prefix: "clean-",
        vm_address: "192.168.50.20",
        ci_network: "192.168.50.0/24",
        gateway: "192.168.50.1",
        vlan_tag: 50,
        router_mac: "02:00:00:00:00:01",
        repository: "andrew-codes/control4-drivers",
        runner_label: "control4-drivers-windows",
        observability_host: "192.0.2.20",
        github_app_id: "4242",
        github_app_installation_id: "77",
        github_app_private_key: key,
        ...extra,
      },
    )
  return { at, run, deploy }
}

const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8)

needsAnsible(describe)("deploy.yml", () => {
  const on = node()
  let result: ReturnType<typeof on.deploy>
  beforeAll(() => {
    result = on.deploy({ snapshots: [snapshot] })
  }, 180_000)

  // HOO-781: the isolation probe must pass before any real job runs.
  it("installs the service and starts only the filter and reporting before the first probe", () => {
    expect(result.output).toContain("failed=0")
    expect(result.writes).not.toContain(startReset)
    expect(result.writes).toEqual(
      expect.arrayContaining([
        `nft --check -f ${on.at("etc/filter.conf")}`,
        "systemctl restart windows-ci-filter.service",
        "systemctl enable windows-ci-reset.service windows-ci-report.timer",
        "systemctl start windows-ci-report.service",
      ]),
    )
  })

  it("reports the installed service as held until its first release", () => {
    const before = on.run("verify.yml", {
      fail: ["systemctl is-active windows-ci-reset.service"],
    })
    expect(before.output).toContain("FAIL - the service is not held")
    expect(before.status).not.toBe(0)

    expect(on.run("command.yml", {}, { reset_command: "release" }).status).toBe(0)
    const after = on.run("verify.yml", {})
    expect(after.output).toContain("PASS - the service is not held")
    expect(after.status).toBe(0)
  }, 120_000)

  // Reinstalling must preserve the outcome of bring-up, not infer it from installed files.
  it("does not start on redeploy until released, and does start on a later redeploy", () => {
    const on = node()
    expect(on.deploy({ snapshots: [snapshot] }).status).toBe(0)
    const before = on.deploy({ snapshots: [snapshot] })
    expect(before.status).toBe(0)
    expect(before.writes).not.toContain(startReset)

    const released = on.run("command.yml", {}, { reset_command: "release" })
    expect(released.status).toBe(0)
    expect(released.writes).toContain(startReset)

    const after = on.deploy({ snapshots: [snapshot] })
    expect(after.status).toBe(0)
    expect(after.writes).toContain(startReset)
  }, 120_000)

  it("gives the key and the settings to the owner alone", () => {
    expect(mode(on.at("etc"))).toBe("700")
    expect(mode(on.at("etc/app-key.pem"))).toBe("600")
    expect(mode(on.at("etc/config.json"))).toBe("600")
    expect(fs.readFileSync(on.at("etc/app-key.pem"), "utf8")).toBe(key)
    expect(result.output).not.toContain(key.split("\n")[1])
  })

  it("writes the settings reset.py reads", () => {
    const config = JSON.parse(fs.readFileSync(on.at("etc/config.json"), "utf8"))

    expect(config).toMatchObject({
      vmid: 30400,
      vm_mac: "bc:24:11:aa:bb:cc",
      repository: "andrew-codes/control4-drivers",
      labels: ["self-hosted", "Windows", "X64", "control4-drivers-windows"],
      runner_user: "c4-runner",
      key_file: on.at("etc/app-key.pem"),
    })
    for (const file of config.guest_scripts)
      expect(fs.existsSync(file)).toBe(true)
  })

  it("names the VM's tap and each port's VLAN interface for the filter", () => {
    const conf = fs.readFileSync(on.at("etc/filter.conf"), "utf8")

    expect(conf).toContain('define vm_tap = "tap30400i0"')
    expect(conf).toContain("define vm_mac = bc:24:11:aa:bb:cc")
    expect(conf).toContain(
      'define uplinks = { "nic0", "nic0.50", "nic1", "nic1.50" }',
    )
  })

  it("sends the readings to the port apps/pve publishes VictoriaMetrics on", () => {
    expect(fs.readFileSync(on.at("etc/report.env"), "utf8")).toBe(
      "REPORT_URL=http://192.0.2.20:30080/api/v1/import/prometheus\n",
    )
  })

  // The user's choice for a failed probe: stop jobs when Windows reached something it
  // should not. Later runs hold and resume the service, and must leave it held.
  it("keeps a probe's hold through later runs, until a release", () => {
    const tell = (command: string) =>
      on.run("command.yml", {}, { reset_command: command })
    expect(tell("release").writes).toContain(startReset)
    expect(tell("keep").status).toBe(0)
    // A later probe that proves nothing, or a refresh.
    expect(on.run("hold.yml", {}).status).toBe(0)
    expect(tell("resume").writes).not.toContain(startReset)
    const redeployed = on.deploy({ snapshots: [snapshot] })
    expect(redeployed.output).toContain("failed=0")
    expect(redeployed.writes).not.toContain(startReset)
    expect(fs.existsSync(on.at("state/reached"))).toBe(true)

    expect(tell("release").writes).toContain(startReset)
    expect(fs.readdirSync(on.at("state"))).not.toContain("reached")
    expect(fs.readdirSync(on.at("state"))).not.toContain("hold")
  }, 300_000)

  it("is removed whole by remove.yml", () => {
    const removed = on.run("remove.yml", {})

    expect(removed.output).toContain("failed=0")
    expect(removed.writes).toEqual(
      expect.arrayContaining([
        "systemctl disable --now windows-ci-reset.service",
        "nft delete table bridge windows_ci",
      ]),
    )
    for (const left of [
      "etc",
      "lib",
      "state",
      "units/windows-ci-reset.service",
    ]) {
      expect(fs.existsSync(on.at(left))).toBe(false)
    }
  }, 120_000)
})

needsAnsible(describe)("a node that is not ready", () => {
  it.each([
    ["has no clean snapshot", { snapshots: ["by-hand"] }, {}],
    [
      "has a VM with no network device",
      {
        snapshots: [snapshot],
        answers: { "/nodes/node-b/qemu/30400/config": {} },
      },
      {},
    ],
    ["is given no MAC address", { snapshots: [snapshot] }, { router_mac: "x" }],
  ])(
    "gets nothing installed when it %s",
    (_name, state, extra) => {
      const on = node()

      const result = on.deploy(state, extra)

      expect(result.output).toContain("PLAY RECAP")
      expect(result.status).not.toBe(0)
      expect(result.writes).toEqual([])
      expect(fs.existsSync(on.at("etc"))).toBe(false)
    },
    120_000,
  )

  it("keeps the service held when nft refuses the filter, and writes no key", () => {
    const on = node()

    const result = on.deploy({ snapshots: [snapshot], fail: ["nft --check"] })

    expect(result.status).not.toBe(0)
    expect(fs.existsSync(on.at("etc/app-key.pem"))).toBe(false)
    expect(result.writes).not.toContain(startReset)
  }, 120_000)
})
