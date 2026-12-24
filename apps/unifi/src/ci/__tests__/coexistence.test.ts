// Intent (the captain's ask): the CI network sits beside the Mac runner's
// network without changing the Mac's rules, and the two cannot reach each
// other.
import { run as runRunner } from "../../runner/run"
import type { SshSource } from "../../runner/config"
import type { Row, State } from "../test-support/controller"
import { NODE, fakeController } from "../test-support/controller"
import { run as runCi } from "../run"

const sshSources: SshSource[] = [
  { label: "the cluster node", ips: ["10.9.0.10"] },
  { label: "firstmate", ips: ["10.9.0.11"] },
  { label: "the captain's computers", ips: ["10.9.0.20"] },
]

type Controller = ReturnType<typeof fakeController>

/**
 * The router's refusals are held against CI's writes only: the Mac's policies
 * are refused by the same rules, and apply could not write them here.
 */
const bothController = () =>
  fakeController({
    judged: (policy) => policy.name.startsWith("CI network - "),
  })

const runner = async (controller: Controller, mode: "apply" | "verify") => {
  const lines: string[] = []
  await runRunner(mode, {
    session: controller.session,
    ports: [],
    sources: sshSources,
    env: { UNIFI_RUNNER: "apply", RUNNER_VERIFY: "controller" },
    out: (line) => lines.push(line),
    reach: [],
  })
  return lines
}

const ci = (controller: Controller) =>
  runCi("apply", {
    session: controller.session,
    sources: { macbook: ["10.9.0.20"], k8sMain: ["10.9.0.10"] },
    node: NODE,
    env: { UNIFI_CI: "apply" },
    out: () => undefined,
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
    const controller = bothController()
    await runner(controller, "apply")
    return runnerRules(controller.state)
  }

  test.each([
    ["the runner network first", ["runner", "ci"]],
    ["the CI network first", ["ci", "runner", "ci"]],
  ])("leaves the Mac's rules as they are, %s", async (_name, order) => {
    const controller = bothController()

    for (const step of order) {
      await (step === "ci" ? ci(controller) : runner(controller, "apply"))
    }

    expect(runnerRules(controller.state)).toEqual(await alone())
    expect(isolationFailures(await runner(controller, "verify"))).toEqual([])
    expect(await ci(controller)).toBe(true)
  })

  test("blocks a zone named CI that does not hold the CI network", async () => {
    const controller = bothController()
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
    const controller = bothController()
    await ci(controller)

    await runner(controller, "apply")
    const lines = await runner(controller, "verify")

    expect(isolationFailures(lines)).toEqual([
      'FAIL - the CI network blocks "Runners" both ways (run yarn nx run unifi:ci-apply if not)',
    ])
  })
})
