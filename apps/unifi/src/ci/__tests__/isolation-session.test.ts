import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import { tmpdir } from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import {
  checkSession,
  readRouter,
  refusal,
  report,
} from "../../../../../infrastructure/base/arc/isolation-job/router-session"
import { UnifiSession } from "../../../../../packages/unifi-client/src/session"
import { NODE, fakeController, fakeReach } from "../test-support/controller"
import { SWITCH } from "../../storage/test-support/fixtures"
import { parseCiSources } from "../config"
import { run } from "../run"
import ruleNames from "../rule-names.json"

const config = {
  host: "router.example",
  username: "test",
  password: "test",
  macbook: "10.9.0.20",
  k8s: "10.9.0.10",
  nodeHost: NODE.address,
  nodeName: NODE.hostname,
  pin: "00".repeat(32),
}

const configure = (controller: ReturnType<typeof fakeController>) =>
  run("apply", {
    session: controller.session,
    sources: parseCiSources({
      macbookIps: config.macbook,
      k8sIp: config.k8s,
    }),
    node: NODE,
    env: { UNIFI_CI: "apply" },
    out: () => undefined,
    reach: fakeReach(),
  })

// What router-session.ts hands the job when the check refuses.
const refused = async (
  session: UnifiSession,
  reach = fakeReach(),
): Promise<ReturnType<typeof report>> =>
  checkSession(session, config, reach).then(() => {
    throw new Error("the check passed")
  }, report)

// The owner took the smaller proof: the router's CI block rules are read back.
// That is the plan having nothing to change and the verification passing, in
// one read-only session.
test("reads the CI rules back without changing the controller", async () => {
  const controller = fakeController()
  // A router that lacks the CI setup does not pass.
  await expect(
    checkSession(controller.session, config, fakeReach()),
  ).rejects.toThrow("Router plan did not pass")

  expect(await configure(controller)).toBe(true)
  const writes = controller.state.writes.length
  await expect(
    checkSession(controller.session, config, fakeReach()),
  ).resolves.toEqual({
    verified: true,
  })
  expect(controller.state.writes).toHaveLength(writes)

  // A plan with nothing to change is not the read-back: the verification can
  // still refuse, here because the controller no longer lists the CI node, so
  // its port cannot be judged.
  const clients = controller.state.clients
  controller.state.clients = []
  await expect(
    checkSession(controller.session, config, fakeReach()),
  ).rejects.toThrow("Router verification did not pass")
  controller.state.clients = clients

  // The log names the step that failed, never the address in the transport's
  // error.
  const unanswered = new UnifiSession(async () => {
    throw new Error("connect ETIMEDOUT 192.0.2.1:443")
  })
  expect(
    await checkSession(unanswered, config, fakeReach()).then(
      () => "the check passed",
      refusal,
    ),
  ).toBe("The router plan step did not complete")
})

// Intent (the captain's ask): the job log names each router rule that failed
// or was not checked, so that nobody needs a second read.
describe("the rules a refused check names", () => {
  test("are those the router lacks, under names that hold nothing of the router's", async () => {
    const controller = fakeController()
    // A zone made by hand: its name is the owner's and stays out of the log.
    controller.state.zones.push({
      _id: "z-own",
      name: "Garage lab",
      network_ids: [],
    })

    const said = await refused(controller.session)

    // Without a CI zone each planned policy is still named, as not checked.
    expect(said).toMatchObject({
      unproven: "Router plan did not pass",
      unchecked: expect.arrayContaining([
        "policy ssh from the MacBook Pro",
        "policy internet",
        "policy block from the another zone",
        "policy order",
        "no other allow",
      ]),
    })
    const { failed = [] } = said as { failed?: string[] }
    expect(failed).toEqual(
      expect.arrayContaining([
        "CI network",
        "CI zone",
        "plan with nothing to change",
      ]),
    )
    expect(ruleNames).toEqual(expect.arrayContaining(failed))
    expect(JSON.stringify(said)).not.toContain("Garage")
  })

  test("name each policy by its zone's kind, and every name is one the job repeats", async () => {
    const controller = fakeController()
    controller.state.zones.push({
      _id: "z-own",
      name: "Garage lab",
      network_ids: [],
    })
    await configure(controller)
    for (const policy of controller.state.policies) {
      policy.enabled = false
    }

    const { failed = [] } = (await refused(controller.session)) as {
      failed?: string[]
    }

    expect(failed).toEqual(
      expect.arrayContaining([
        "policy internet",
        "policy block to the dmz zone",
        "policy block from the another zone",
      ]),
    )
    expect(ruleNames).toEqual(expect.arrayContaining(failed))
  })

  test("says an unlisted node's port was not checked, not that it failed", async () => {
    const controller = fakeController()
    await configure(controller)
    controller.state.clients = []
    const reach = fakeReach()

    expect(await refused(controller.session, reach)).toEqual({
      unproven: "Router verification did not pass",
      failed: [],
      unchecked: ["node switch port"],
    })
    expect(reach.connected).toEqual([NODE.address])
  })

  test("keep a blocked port the plan refused on though a later read passes", async () => {
    // Once set up, the port reads as blocked until the plan has judged it.
    let reads: number | undefined
    const controller = fakeController({
      beforeRead: (state, at) => {
        if (reads !== undefined && at.endsWith("/stat/device") && ++reads > 1) {
          state.reported = {}
        }
      },
    })
    await configure(controller)
    controller.state.reported = { tagged_vlan_mgmt: "block_all" }
    reads = 0

    expect(await refused(controller.session)).toEqual({
      unproven: "Router plan did not pass",
      failed: ["node switch port"],
      unchecked: [],
    })
  })

  test("count each of several checks that share a name", async () => {
    const controller = fakeController()
    controller.state.zones.push(
      { _id: "z-one", name: "Garage lab", network_ids: [] },
      { _id: "z-two", name: "Shed lab", network_ids: [] },
    )
    await configure(controller)
    for (const policy of controller.state.policies) {
      policy.enabled = false
    }
    // Two rows for the node, on two ports the switch does not have.
    const [row] = controller.state.clients
    controller.state.clients = [31, 32].map((port) => ({
      ...row,
      sw_mac: SWITCH,
      sw_port: port,
    }))

    const said = (await refused(controller.session)) as {
      failed: string[]
      unchecked: string[]
    }

    expect(
      said.failed.filter((rule) => rule === "policy block to the another zone"),
    ).toHaveLength(2)
    expect(said.unchecked).toEqual(["node switch port", "node switch port"])
  })

  test("list the checks a missing zone leaves unmade as not checked", async () => {
    const controller = fakeController()
    await configure(controller)
    controller.state.zones = controller.state.zones.filter(
      (zone) => zone.zone_key !== "gateway",
    )

    const said = (await refused(controller.session)) as {
      failed: string[]
      unchecked: string[]
    }

    expect(said.failed).toContain("CI, Internal, Gateway and External zones")
    expect(said.unchecked).toEqual([
      "every policy",
      "each policy ours and listed once",
      "policy order",
      "no other allow",
    ])
    expect(ruleNames).toEqual(expect.arrayContaining(said.unchecked))
  })

  // Every mix of these faults, with what the log then has to name.
  test.each(
    Array.from({ length: 24 }, (_, mix) => ({
      zoneLost: [undefined, "CI", "Gateway"][mix % 3],
      policiesOff: Boolean(Math.floor(mix / 3) & 1),
      portBlocked: Boolean(Math.floor(mix / 3) & 2),
      unlisted: Boolean(Math.floor(mix / 3) & 4),
    })),
  )("name every fault of %o and nothing of the router's", async (fault) => {
    const controller = fakeController()
    await configure(controller)
    controller.state.zones.push({
      _id: "z-own",
      name: "Garage lab",
      network_ids: [],
    })
    controller.state.zones = controller.state.zones.filter(
      (zone) => zone.name !== fault.zoneLost,
    )
    if (fault.policiesOff) {
      for (const policy of controller.state.policies) {
        policy.enabled = false
      }
    }
    if (fault.portBlocked) {
      controller.state.reported = { tagged_vlan_mgmt: "block_all" }
    }
    if (fault.unlisted) {
      controller.state.clients = []
    }

    // The zone added by hand has no policies yet, so no mix passes.
    const said = (await refused(controller.session)) as {
      failed: string[]
      unchecked: string[]
    }

    expect(ruleNames).toEqual(
      expect.arrayContaining([...said.failed, ...said.unchecked]),
    )
    expect(JSON.stringify(said)).not.toMatch(/Garage|10\.9\.|192\.168|02:/)
    const has = (list: string[], rule: string) => list.includes(rule)
    const lost = fault.zoneLost !== undefined
    expect({
      ciZone: has(said.failed, "CI zone"),
      zones: has(said.failed, "CI, Internal, Gateway and External zones"),
      everyPolicyUnmade: has(said.unchecked, "every policy"),
      internetUnmade: has(said.unchecked, "policy internet"),
      orderUnmade: has(said.unchecked, "policy order"),
      internetOff: has(said.failed, "policy internet"),
      portFailed: has(said.failed, "node switch port"),
      portUnmade: has(said.unchecked, "node switch port"),
    }).toEqual({
      ciZone: fault.zoneLost === "CI",
      zones: lost,
      everyPolicyUnmade: fault.zoneLost === "Gateway",
      internetUnmade: fault.zoneLost === "CI",
      orderUnmade: lost,
      internetOff: fault.policiesOff && !lost,
      portFailed: fault.portBlocked && !fault.unlisted,
      portUnmade: fault.unlisted,
    })
  })

  test("are none for a node that answers the wake", async () => {
    const controller = fakeController()
    await configure(controller)
    const listed = controller.state.clients
    controller.state.clients = []
    const reach = fakeReach(() => {
      controller.state.clients = listed
    })

    await expect(
      checkSession(controller.session, config, reach),
    ).resolves.toEqual({ verified: true })
    expect(reach.connected).toEqual([NODE.address])
  })
})

// HOO-1045 requires a wrong router pin to stop before credentials are sent.
test("rejects a wrong certificate pin before the router login", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "router-pin-"))
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        path.join(directory, "key.pem"),
        "-out",
        path.join(directory, "cert.pem"),
      ],
      { stdio: "ignore" },
    )
    let requests = 0
    const server = https.createServer(
      {
        key: readFileSync(path.join(directory, "key.pem")),
        cert: readFileSync(path.join(directory, "cert.pem")),
      },
      (_request, response) => {
        requests += 1
        response.end()
      },
    )
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      await expect(
        readRouter(
          {
            host: "127.0.0.1",
            username: "fixture",
            password: "fixture",
            macbook: "10.9.0.20",
            k8s: "10.9.0.10",
            nodeHost: NODE.address,
            nodeName: NODE.hostname,
            pin: "00".repeat(32),
          },
          (server.address() as AddressInfo).port,
        ),
      ).rejects.toThrow(/does not match the pinned/)
      expect(requests).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
