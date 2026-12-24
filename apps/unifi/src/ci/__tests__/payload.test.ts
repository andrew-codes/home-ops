// Intent (the captain's ask): every policy apply writes is one the live router
// accepts, at both its source and its destination. The router refused a
// specific match that does not name its matching target type, and public UniFi
// clients report it refuses a return rule for anything but an allow to a zone
// other than External and Gateway.
import type { Row } from "../test-support/controller"
import { NODE, fakeController } from "../test-support/controller"
import { run } from "../run"

/** Zones a router may or may not list beside Internal, External and Gateway. */
const OPTIONAL = [
  { _id: "z-vpn", name: "Vpn", zone_key: "vpn", network_ids: [] },
  { _id: "z-hot", name: "Hotspot", zone_key: "hotspot", network_ids: [] },
  { _id: "z-dmz", name: "Dmz", zone_key: "dmz", network_ids: [] },
  { _id: "z-run", name: "Runners", network_ids: [] },
  { _id: "z-cam", name: "Cameras", network_ids: [] },
]
const ALWAYS = ["z-int", "z-ext", "z-gw"]
const NO_RETURN_RULE = ["z-ext", "z-gw"]
const MACBOOKS = [["10.9.0.20"], ["10.9.0.20", "10.9.0.21"]]

const broken = (policy: Row): string[] => {
  const problems = (["source", "destination"] as const)
    .filter(
      (side) =>
        policy[side].matching_target !== "ANY" &&
        policy[side].matching_target_type !== "SPECIFIC",
    )
    .map((side) => `${policy.name}: ${side} has no matching target type`)
  const mayReturn =
    policy.action === "ALLOW" &&
    !NO_RETURN_RULE.includes(policy.destination.zone_id)
  if (policy.create_allow_respond !== mayReturn) {
    problems.push(`${policy.name}: return rule asked wrongly`)
  }
  return problems
}

test("every policy written, new or repaired, is one the router accepts, whatever zones it lists", async () => {
  let cases = 0
  const wrong: string[] = []
  for (let subset = 0; subset < 2 ** OPTIONAL.length; subset++) {
    for (const macbook of MACBOOKS) {
      const controller = fakeController()
      controller.state.zones = [
        ...controller.state.zones.filter((zone) => ALWAYS.includes(zone._id)),
        ...structuredClone(OPTIONAL.filter((_, at) => subset & (1 << at))),
      ]
      const apply = () =>
        run("apply", {
          session: controller.session,
          sources: { macbook, k8sMain: ["10.9.0.10"] },
          node: NODE,
          env: { UNIFI_CI: "apply" },
          out: () => undefined,
        })

      const created = await apply()
      // A rule narrowed in the console is rewritten in place.
      for (const policy of controller.state.policies) {
        if (policy.name.startsWith("CI network - ")) {
          policy.logging = true
        }
      }
      const repaired = await apply()

      cases += 1
      if (!created || !repaired) {
        wrong.push(`zones ${subset}: ${created ? "repair" : "create"} failed`)
      }
      wrong.push(
        ...controller.state.writes
          .filter((write) => write.path.includes("firewall-policies"))
          .flatMap((write) => broken(write.body as Row)),
      )
    }
  }

  expect(cases).toBe(64)
  expect(wrong.slice(0, 5)).toEqual([])
})
