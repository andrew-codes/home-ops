// Intent (the captain's ask): the CI network sits beside the Mac runner's
// network without changing the Mac's rules, and the two cannot reach each
// other.
import { run as runRunner } from "../../runner/run"
import type { RunnerPort, SshSource } from "../../runner/config"
import { SWITCH } from "../../storage/test-support/fixtures"
import type { Row, State } from "../test-support/controller"
import { MAC_PORT, NODE, fakeController } from "../test-support/controller"
import { run as runCi } from "../run"

const sshSources: SshSource[] = [
  { label: "the cluster node", ips: ["10.9.0.10"] },
  { label: "firstmate", ips: ["10.9.0.11"] },
  { label: "the captain's computers", ips: ["10.9.0.20"] },
]

type Controller = ReturnType<typeof fakeController>

const runRunnerWith = async (
  controller: Controller,
  mode: "plan" | "apply" | "verify",
  ports: RunnerPort[] = [],
  env: NodeJS.ProcessEnv = {},
) => {
  const lines: string[] = []
  const ok = await runRunner(mode, {
    session: controller.session,
    ports,
    sources: sshSources,
    env: { UNIFI_RUNNER: "apply", RUNNER_VERIFY: "controller", ...env },
    out: (line) => lines.push(line),
    reach: [],
  })
  return { ok, lines }
}

const runner = async (controller: Controller, mode: "apply" | "verify") =>
  (await runRunnerWith(controller, mode)).lines

const ci = (
  controller: Controller,
  mode: "apply" | "verify" = "apply",
  out: (line: string) => void = () => undefined,
) =>
  runCi(mode, {
    session: controller.session,
    sources: { macbook: ["10.9.0.20"], k8sMain: ["10.9.0.10"] },
    node: NODE,
    env: { UNIFI_CI: "apply" },
    out,
  })

/** The runner network's rules, without what differs between two controllers. */
const runnerRules = (state: State): Row[] => {
  const zones = new Map(state.zones.map((zone) => [zone._id, zone.name]))
  return state.policies
    .filter((policy) => policy.name.startsWith("Runner network - "))
    .map(({ _id, index, source, destination, ...rest }) => ({
      ...rest,
      source: { ...source, zone_id: zones.get(source.zone_id) },
      destination: {
        ...destination,
        zone_id: zones.get(destination.zone_id),
      },
    }))
    .sort((a: Row, b: Row) => a.name.localeCompare(b.name))
}

/** Every FAIL line but the two that stay while the Mac has no port listed. */
const isolationFailures = (lines: string[]): string[] =>
  lines.filter(
    (line) =>
      line.startsWith("FAIL") &&
      !line.includes("ports.json") &&
      !line.includes("tested from the Mac"),
  )

describe("the runner and CI networks together", () => {
  const alone = async () => {
    const controller = fakeController()
    await runner(controller, "apply")
    return runnerRules(controller.state)
  }

  test.each([
    ["the runner network first", ["runner", "ci"]],
    ["the CI network first", ["ci", "runner", "ci"]],
  ])("leaves the Mac's rules as they are, %s", async (_name, order) => {
    const controller = fakeController()

    for (const step of order) {
      await (step === "ci" ? ci(controller) : runner(controller, "apply"))
    }

    expect(runnerRules(controller.state)).toEqual(await alone())
    expect(isolationFailures(await runner(controller, "verify"))).toEqual([])
    expect(await ci(controller)).toBe(true)
  })

  test("blocks a zone named CI that does not hold the CI network", async () => {
    const controller = fakeController()
    controller.state.zones.push({ _id: "z-other", name: "CI", network_ids: [] })

    await runner(controller, "apply")

    expect(
      controller.state.policies
        .filter((policy) => policy.name.startsWith("Runner network - "))
        .map((policy) => policy.name),
    ).toEqual(
      expect.arrayContaining([
        "Runner network - block to CI",
        "Runner network - block from CI",
      ]),
    )
  })

  test("runner verify fails until the CI network blocks the two from each other", async () => {
    const controller = fakeController()
    await ci(controller)

    await runner(controller, "apply")
    const lines = await runner(controller, "verify")

    expect(isolationFailures(lines)).toEqual([
      'FAIL - the CI network blocks "Runners" both ways (run yarn nx run unifi:ci-apply if not)',
    ])
  })
})

describe("the README's order when the CI network is already on the router", () => {
  const MAC: RunnerPort[] = [{ switchMac: SWITCH, port: MAC_PORT }]
  const CABLED = { RUNNER_MAC_CABLED: "confirmed" }
  const CI_VM: Row = {
    mac: "02:00:00:00:00:50",
    ip: "192.168.50.10",
    network: "CI",
  }

  const macProfile = (state: State): string | undefined => {
    const id = (state.device.port_overrides as Row[]).find(
      (override) => override.port_idx === MAC_PORT,
    )?.portconf_id
    return state.profiles.find((profile) => profile._id === id)?.name
  }

  test.each(["marked", "unmarked"] as const)(
    "takes one runner-apply that fails on the CI blocks, then ci-apply, then the cabled runner-apply (return rules %s)",
    async (returnRules) => {
      const controller = fakeController({ returnRules })
      const { state } = controller
      expect(await ci(controller)).toBe(true)

      const planned = await runRunnerWith(controller, "plan", MAC)
      expect(planned.lines.filter((line) => line.includes("FAIL"))).toEqual([])
      expect(planned.ok).toBe(true)

      const first = await runRunnerWith(controller, "apply", MAC)
      expect(first.ok).toBe(false)
      expect(first.lines.slice(-2)).toEqual([
        'FAIL: the CI network blocks "Runners" both ways (run yarn nx run unifi:ci-apply if not)',
        "REFUSED: the isolation is not confirmed, so no port was changed.",
      ])
      expect(
        first.lines.filter((line) => line.startsWith("FAIL")),
      ).toHaveLength(1)
      expect(runnerRules(state)).toHaveLength(16)
      expect(runnerRules(state).every((policy) => policy.enabled)).toBe(true)
      expect(macProfile(state)).toBeUndefined()

      expect(await ci(controller)).toBe(true)

      const cabled = await runRunnerWith(controller, "apply", MAC, CABLED)
      expect(cabled.ok).toBe(true)
      expect(macProfile(state)).toBe("Runner access")

      const writes = state.writes.length
      expect((await runRunnerWith(controller, "apply", MAC, CABLED)).ok).toBe(
        true,
      )
      expect(await ci(controller)).toBe(true)
      expect(state.writes).toHaveLength(writes)

      const verified = await runRunnerWith(controller, "verify", MAC)
      expect(verified.lines.filter((line) => line.startsWith("FAIL"))).toEqual([
        "FAIL - the runner network was tested from the Mac",
      ])
      expect(await ci(controller, "verify")).toBe(true)
    },
  )

  test("ci-apply writes nothing while the CI VM is on, and the Mac's port waits for it", async () => {
    const controller = fakeController()
    const { state } = controller
    await ci(controller)
    await runRunnerWith(controller, "apply", MAC)
    state.clients.push(CI_VM)
    const writes = state.writes.length
    const lines: string[] = []

    expect(await ci(controller, "apply", (line) => lines.push(line))).toBe(
      false,
    )
    expect(lines.join("\n")).toContain("Shut the CI VM down")
    expect((await runRunnerWith(controller, "apply", MAC, CABLED)).ok).toBe(
      false,
    )
    expect(state.writes).toHaveLength(writes)

    state.clients = state.clients.filter((client) => client !== CI_VM)
    expect(await ci(controller)).toBe(true)
    expect((await runRunnerWith(controller, "apply", MAC, CABLED)).ok).toBe(
      true,
    )
  })
})

test("without the CI network, runner-apply passes the first time and the cabled run assigns the port", async () => {
  const controller = fakeController()
  const ports: RunnerPort[] = [{ switchMac: SWITCH, port: MAC_PORT }]

  const first = await runRunnerWith(controller, "apply", ports)
  const cabled = await runRunnerWith(controller, "apply", ports, {
    RUNNER_MAC_CABLED: "confirmed",
  })

  expect(first.ok).toBe(true)
  expect(cabled.ok).toBe(true)
  expect(controller.state.device.port_overrides).toEqual([
    expect.objectContaining({ port_idx: MAC_PORT }),
  ])
})
