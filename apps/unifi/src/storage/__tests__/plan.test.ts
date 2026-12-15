import { buildPlan, failed } from "../plan"
import {
  SWITCH,
  allProfile,
  observed,
  storageNetwork,
  storageProfile,
  switchConfig,
  switchState,
  targets,
} from "../test-support/fixtures"

describe("network phase", () => {
  test("creates the network and the profile on a clean controller", () => {
    const plan = buildPlan(observed(), [], { cabled: false })

    expect(plan.networkSteps.map((step) => step.kind)).toEqual([
      "create-network",
      "create-profile",
    ])
    expect(failed(plan.networkChecks)).toEqual([])
  })

  test("is empty once the network and the profile are as wanted", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
      }),
      [],
      { cabled: false },
    )

    expect(plan.networkSteps).toEqual([])
  })

  test("refuses a network that has the name but another purpose, and does not touch it", () => {
    const plan = buildPlan(
      observed({ networks: [{ ...storageNetwork, purpose: "corporate" }] }),
      [],
      { cabled: false },
    )

    expect(failed(plan.networkChecks)).toHaveLength(1)
    expect(plan.networkSteps.map((step) => step.kind)).not.toContain(
      "update-network",
    )
  })

  test("refuses when another network already uses VLAN 20", () => {
    const plan = buildPlan(
      observed({
        networks: [{ ...storageNetwork, _id: "x", name: "IoT" }],
      }),
      [],
      { cabled: false },
    )

    expect(failed(plan.networkChecks).map((check) => check.name)).toEqual([
      expect.stringContaining("used by IoT"),
    ])
  })

  test("enables a disabled network and repairs only the drifted profile fields", () => {
    const plan = buildPlan(
      observed({
        networks: [{ ...storageNetwork, enabled: false }],
        profiles: [
          allProfile,
          { ...storageProfile, tagged_vlan_mgmt: "auto", isolation: false },
        ],
      }),
      [],
      { cabled: false },
    )

    expect(plan.networkSteps).toEqual([
      expect.objectContaining({
        kind: "update-network",
        patch: { enabled: true },
      }),
      expect.objectContaining({
        kind: "update-profile",
        patch: { tagged_vlan_mgmt: "block_all" },
      }),
    ])
  })
})

describe("port phase", () => {
  const ready = observed({
    networks: [storageNetwork],
    profiles: [allProfile, storageProfile],
  })

  test("is skipped, and says why, while no ports are listed", () => {
    const plan = buildPlan(ready, [], { cabled: true })

    expect(plan.portSteps).toEqual([])
    expect(plan.portsHeld.join(" ")).toContain("ports.json")
  })

  test("is held until the cables are confirmed", () => {
    const plan = buildPlan(ready, targets, { cabled: false })

    expect(plan.portsHeld.join(" ")).toContain("STORAGE_LINKS_CABLED")
    expect(plan.portSteps).toHaveLength(2)
  })

  test("assigns both ports when they are up and unused", () => {
    const plan = buildPlan(ready, targets, { cabled: true })

    expect(plan.portsHeld).toEqual([])
    expect(failed(plan.portChecks)).toEqual([])
    expect(plan.portSteps.map((step) => step.target.port)).toEqual([6, 7])
  })

  test("fails the precheck for a port whose link is down", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
        states: [
          switchState([
            { idx: 6, up: false, speed: 0 },
            { idx: 7, up: true, speed: 1000 },
          ]),
        ],
      }),
      targets,
      { cabled: true },
    )

    expect(failed(plan.portChecks).map((check) => check.name)).toEqual([
      expect.stringContaining("port 6): link is up"),
    ])
  })

  test("fails for a port that already has some other profile", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
        devices: [switchConfig([{ port_idx: 6, portconf_id: "someone-else" }])],
      }),
      targets,
      { cabled: true },
    )

    expect(failed(plan.portChecks)).toHaveLength(1)
  })

  test("fails for a switch that is not adopted and for a port that does not exist", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
      }),
      [
        { role: "nas-nic2", switchMac: "ac:8b:a9:ff:ff:ff", port: 6 },
        { role: "pve-spare", switchMac: SWITCH, port: 99 },
      ],
      { cabled: true },
    )

    expect(failed(plan.portChecks).map((check) => check.name)).toEqual([
      expect.stringContaining("the switch is adopted"),
      expect.stringContaining("ac:8b:a9:ff:ff:ff port 6): the port exists"),
      expect.stringContaining("port 99): the port exists"),
    ])
  })

  test("fails for a switch the controller lists but has not adopted", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
        devices: [{ ...switchConfig(), adopted: false }],
      }),
      targets,
      { cabled: true },
    )

    expect(failed(plan.portChecks).map((check) => check.name)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("the switch is adopted"),
      ]),
    )
  })

  test("is a no-op for ports that already have the profile", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
        devices: [
          switchConfig([
            { port_idx: 6, portconf_id: "prof-storage" },
            { port_idx: 7, portconf_id: "prof-storage" },
          ]),
        ],
      }),
      targets,
      { cabled: true },
    )

    expect(plan.portSteps).toEqual([])
    expect(failed(plan.portChecks)).toEqual([])
  })

  test("fails when a client that is not expected sits behind the port", () => {
    const plan = buildPlan(
      observed({
        networks: [storageNetwork],
        profiles: [allProfile, storageProfile],
        clients: [
          { mac: "aa:aa:aa:aa:aa:01", sw_mac: SWITCH, sw_port: 6 },
          { mac: "de:ad:be:ef:00:01", sw_mac: SWITCH, sw_port: 6 },
        ],
      }),
      [{ ...targets[0], expectedMacs: ["aa:aa:aa:aa:aa:01"] }, targets[1]],
      { cabled: true },
    )

    expect(failed(plan.portChecks).map((check) => check.name)).toEqual([
      expect.stringContaining("de:ad:be:ef:00:01"),
    ])
  })
})
