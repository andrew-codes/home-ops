import {
  createFirewallPolicy,
  createFirewallZone,
  deleteFirewallPolicy,
  deleteFirewallZone,
  listFirewallPolicies,
  listFirewallZones,
  updateFirewallPolicy,
  updateFirewallZone,
} from "../firewall"
import type { UnifiSession } from "../session"

// The zone-based firewall is only in the v2 API, which answers plain arrays.
const V2 = "/proxy/network/v2/api/site/default"

const session = () => {
  const calls: Array<[string, string, unknown?]> = []
  const impl = {
    get: jest.fn(async (path: string) => {
      calls.push(["GET", path])
      return [{ _id: "z1", name: "Internal" }]
    }),
    post: jest.fn(async (path: string, body: unknown) => {
      calls.push(["POST", path, body])
      return { _id: "new", ...(body as object) }
    }),
    put: jest.fn(async (path: string, body: unknown) => {
      calls.push(["PUT", path, body])
      return {}
    }),
    delete: jest.fn(async (path: string) => {
      calls.push(["DELETE", path])
      return {}
    }),
  }
  return { calls, session: impl as unknown as UnifiSession }
}

describe("firewall API", () => {
  test("reads zones and policies from the v2 endpoints and returns the plain array", async () => {
    const { calls, session: s } = session()

    const zones = await listFirewallZones(s)
    await listFirewallPolicies(s)

    expect(zones).toEqual([{ _id: "z1", name: "Internal" }])
    expect(calls).toEqual([
      ["GET", `${V2}/firewall/zone`],
      ["GET", `${V2}/firewall-policies`],
    ])
  })

  test("creates a zone and a policy and returns the object the controller made", async () => {
    const { calls, session: s } = session()

    const zone = await createFirewallZone(s, {
      name: "Runners",
      network_ids: ["n1"],
    })
    const policy = await createFirewallPolicy(s, { name: "p", action: "BLOCK" })

    expect(zone._id).toBe("new")
    expect(policy).toMatchObject({ _id: "new", name: "p" })
    expect(calls).toEqual([
      ["POST", `${V2}/firewall/zone`, { name: "Runners", network_ids: ["n1"] }],
      ["POST", `${V2}/firewall-policies`, { name: "p", action: "BLOCK" }],
    ])
  })

  test("updates and deletes a zone and a policy by id", async () => {
    const { calls, session: s } = session()

    await updateFirewallZone(s, "z1", { network_ids: [] })
    await deleteFirewallZone(s, "z1")
    await updateFirewallPolicy(s, "p1", { enabled: false })
    await deleteFirewallPolicy(s, "p1")

    expect(calls).toEqual([
      ["PUT", `${V2}/firewall/zone/z1`, { network_ids: [] }],
      ["DELETE", `${V2}/firewall/zone/z1`],
      ["PUT", `${V2}/firewall-policies/p1`, { enabled: false }],
      ["DELETE", `${V2}/firewall-policies/p1`],
    ])
  })
})
