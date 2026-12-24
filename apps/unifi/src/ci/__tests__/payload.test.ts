// Intent (the captain's ask): every policy apply writes, for the CI network
// and for the Mac's runner network, is one the live router accepts, at both
// its source and its destination. The router refused a specific match that does
// not name its matching target type, and public UniFi clients report it refuses
// a return rule for anything but an allow to a zone other than External and
// Gateway.
import { run as runRunner } from "../../runner/run"
import type { Row } from "../test-support/controller"
import { NODE, fakeController } from "../test-support/controller"
import { run as runCi } from "../run"

type Controller = ReturnType<typeof fakeController>

/** Zones a router may or may not list beside Internal, External and Gateway. */
const OPTIONAL = [
  { _id: "z-vpn", name: "Vpn", zone_key: "vpn", network_ids: [] },
  { _id: "z-hot", name: "Hotspot", zone_key: "hotspot", network_ids: [] },
  { _id: "z-dmz", name: "Dmz", zone_key: "dmz", network_ids: [] },
  { _id: "z-cam", name: "Cameras", network_ids: [] },
]
const ALWAYS = ["z-int", "z-ext", "z-gw"]
const NO_RETURN_RULE = ["z-ext", "z-gw"]
const COMPUTERS = [["10.9.0.20"], ["10.9.0.20", "10.9.0.21"]]

const NETWORKS = [
  {
    name: "the CI network",
    prefix: "CI network - ",
    peer: "Runners",
    apply: (controller: Controller, computers: string[]) =>
      runCi("apply", {
        session: controller.session,
        sources: { macbook: computers, k8sMain: ["10.9.0.10"] },
        node: NODE,
        env: { UNIFI_CI: "apply" },
        out: () => undefined,
      }),
  },
  {
    name: "the Mac's runner network",
    prefix: "Runner network - ",
    peer: "CI",
    apply: (controller: Controller, computers: string[]) =>
      runRunner("apply", {
        session: controller.session,
        ports: [],
        sources: [
          { label: "the cluster node", ips: ["10.9.0.10"] },
          { label: "firstmate", ips: ["10.9.0.11"] },
          { label: "the captain's computers", ips: computers },
        ],
        env: { UNIFI_RUNNER: "apply" },
        out: () => undefined,
        reach: [],
      }),
  },
]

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

test.each(NETWORKS)(
  "every policy written for $name, new or repaired, is one the router accepts, whatever zones it lists",
  async ({ prefix, peer, apply }) => {
    const optional = [
      ...OPTIONAL,
      { _id: "z-peer", name: peer, network_ids: [] },
    ]
    let cases = 0
    const wrong: string[] = []
    for (let subset = 0; subset < 2 ** optional.length; subset++) {
      for (const computers of COMPUTERS) {
        const controller = fakeController()
        const { state } = controller
        state.zones = [
          ...state.zones.filter((zone) => ALWAYS.includes(zone._id)),
          ...structuredClone(optional.filter((_, at) => subset & (1 << at))),
        ]

        const created = await apply(controller, computers)
        const ours = state.policies.filter((policy) =>
          policy.name.startsWith(prefix),
        )
        // A rule narrowed in the console is rewritten in place.
        for (const policy of ours) {
          policy.logging = true
        }
        const before = state.writes.length
        const repaired = await apply(controller, computers)

        cases += 1
        if (!created || !repaired) {
          wrong.push(`zones ${subset}: ${created ? "repair" : "create"} failed`)
        }
        const rewritten = new Set(
          state.writes
            .slice(before)
            .filter((write) => write.method === "PUT")
            .map((write) => write.body?.name),
        )
        wrong.push(
          ...ours
            .filter((policy) => !rewritten.has(policy.name))
            .map((policy) => `${policy.name}: not repaired`),
          ...state.writes
            .filter((write) => write.path.includes("firewall-policies"))
            .flatMap((write) => broken(write.body as Row)),
        )
      }
    }

    expect(cases).toBe(64)
    expect(wrong.slice(0, 5)).toEqual([])
  },
)
