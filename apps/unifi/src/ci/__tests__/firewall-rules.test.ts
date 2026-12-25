// Intent (the review of HOO-989, which asked for these cases when the runner
// network's suites were removed): the CI network's policies are refused when a
// block is missing behind the allow it must precede or sits after it, and
// apply, verify and remove accept a router whether or not it marks the return
// rules it lists beside each allow.
import type { Options, Row, State } from "../test-support/controller"
import { NODE, fakeController } from "../test-support/controller"
import { parseCiSources } from "../config"
import { run } from "../run"

const PREFIX = "CI network - "
const APPLY = { UNIFI_CI: "apply" }
const REMOVE = { UNIFI_CI: "remove" }

const sources = parseCiSources({
  macbookIps: "10.9.0.20",
  k8sIp: "10.9.0.10",
})

type Controller = ReturnType<typeof fakeController>

const go = async (
  controller: Controller,
  mode: Parameters<typeof run>[0],
  env: NodeJS.ProcessEnv = {},
) => {
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    sources,
    node: NODE,
    env,
    out: (line) => lines.push(line),
  })
  return { ok, text: lines.join("\n") }
}

const ours = (state: State): Row[] =>
  state.policies.filter((policy) => policy.name.startsWith(PREFIX))
const policy = (state: State, suffix: string): Row =>
  ours(state).find((entry) => entry.name === `${PREFIX}${suffix}`) as Row

describe("the order the policies are evaluated in", () => {
  test("refuses to add a block that is missing behind an allow it must precede, and writes nothing", async () => {
    const controller = fakeController()
    expect((await go(controller, "apply", APPLY)).ok).toBe(true)
    const { state } = controller
    state.policies = state.policies.filter(
      (entry) => entry.name !== `${PREFIX}block private addresses`,
    )
    state.writes.length = 0

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain(
      `"${PREFIX}block private addresses" is missing but would be added after`,
    )
    expect(state.writes).toEqual([])
  })

  test("refuses a block that is evaluated after an allow it must precede, in apply and in verify", async () => {
    const controller = fakeController()
    expect((await go(controller, "apply", APPLY)).ok).toBe(true)
    const { state } = controller
    policy(state, "block private addresses").index = 20000
    state.writes.length = 0

    const applied = await go(controller, "apply", APPLY)
    const verified = await go(controller, "verify")

    expect(applied.ok).toBe(false)
    expect(applied.text).toContain("is evaluated before")
    expect(state.writes).toEqual([])
    expect(verified.ok).toBe(false)
    expect(verified.text).toContain(
      "FAIL - the policies are evaluated in the planned order",
    )
  })
})

describe("the return rules a router lists beside each allow", () => {
  test.each(["marked", "unmarked"] as const)(
    "apply, a second apply, verify and remove leave them alone (return rules %s)",
    async (returnRules: NonNullable<Options["returnRules"]>) => {
      const controller = fakeController({ returnRules })
      const { state } = controller
      expect((await go(controller, "apply", APPLY)).ok).toBe(true)

      const verified = await go(controller, "verify")
      expect(verified.ok).toBe(true)
      expect(verified.text).not.toContain("FAIL")

      state.writes.length = 0
      const again = await go(controller, "apply", APPLY)
      expect(again.ok).toBe(true)
      expect(state.writes).toEqual([])

      const removed = await go(controller, "apply", REMOVE)
      expect(removed.ok).toBe(true)
      expect(ours(state)).toEqual([])
    },
  )
})
