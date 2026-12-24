// Intent (the captain's ask): apply is checked by an in-memory router that
// refuses what the real one refuses. Once every policy apply writes is right,
// no apply test meets a refusal, so a router that took everything would leave
// them all passing.
import { fakeController } from "../../ci/test-support/controller"

const POLICIES = "/proxy/network/v2/api/site/default/firewall-policies"

const ANY = { matching_target: "ANY" }
const UNTYPED = { matching_target: "IP", ips: ["10.9.0.20"] }
const LISTED = { ...UNTYPED, matching_target_type: "SPECIFIC" }

const TAKEN = {
  name: "a policy the router takes",
  action: "ALLOW",
  create_allow_respond: true,
  source: { zone_id: "z-int", ...LISTED },
  destination: { zone_id: "z-dmz", ...LISTED },
}

const SOURCE_TYPE = "api.err.MissingFirewallPolicySourceMatchingTargetType"
const DESTINATION_TYPE = "api.err.MissingFirewallDestinationMatchingTargetType"
const RETURN_RULE = "api.err.FirewallPolicyCreateRespondTrafficPolicyNotAllowed"

/** Sends one policy as a new one and as a change to a stored one. */
const send = async (policy: object) => {
  const { session, state } = fakeController()
  const stored = structuredClone(state.policies)
  const answer = (sent: Promise<unknown>) =>
    sent.then(
      () => "taken",
      (error: Error) => error.message,
    )
  return {
    created: await answer(session.post(POLICIES, policy)),
    changed: await answer(session.put(`${POLICIES}/p-0`, policy)),
    untouched: JSON.stringify(state.policies) === JSON.stringify(stored),
  }
}

test.each([
  [
    "listed source addresses that do not say how they are given",
    { source: { zone_id: "z-int", ...UNTYPED } },
    SOURCE_TYPE,
  ],
  [
    "listed destination addresses that do not say how they are given",
    { destination: { zone_id: "z-dmz", ...UNTYPED } },
    DESTINATION_TYPE,
  ],
  [
    "listed domains that do not say how they are given",
    {
      create_allow_respond: false,
      destination: {
        zone_id: "z-ext",
        matching_target: "WEB",
        web_domains: ["example.com"],
      },
    },
    DESTINATION_TYPE,
  ],
  [
    "a return rule towards External",
    { destination: { zone_id: "z-ext", ...ANY } },
    RETURN_RULE,
  ],
  [
    "a return rule towards Gateway",
    { destination: { zone_id: "z-gw", ...ANY } },
    RETURN_RULE,
  ],
  ["a return rule on a block", { action: "BLOCK" }, RETURN_RULE],
  [
    "a return rule asked by leaving the field out",
    { action: "BLOCK", create_allow_respond: undefined },
    RETURN_RULE,
  ],
])("refuses %s, new or changed", async (_name, change, code) => {
  const { created, changed, untouched } = await send({ ...TAKEN, ...change })

  expect(created).toContain(`UniFi POST ${POLICIES} failed (HTTP 400)`)
  expect(created).toContain(`"code":"${code}"`)
  expect(changed).toContain(`UniFi PUT ${POLICIES}/p-0 failed (HTTP 400)`)
  expect(changed).toContain(`"code":"${code}"`)
  expect(untouched).toBe(true)
})

test("answers a source without its type in the live router's own words", async () => {
  const { created } = await send({
    ...TAKEN,
    source: { zone_id: "z-int", ...UNTYPED },
  })

  expect(created).toBe(
    `UniFi POST ${POLICIES} failed (HTTP 400): {"code":"api.err.MissingFirewallPolicySourceMatchingTargetType","details":{},"errorCode":400,"message":"Missing Firewall policy source matching target type"}`,
  )
})

test.each([
  ["an allow with a return rule into another zone", {}],
  [
    "an allow without a return rule towards External",
    {
      create_allow_respond: false,
      destination: { zone_id: "z-ext", ...LISTED },
    },
  ],
  [
    "a block of everything without a return rule",
    {
      action: "BLOCK",
      create_allow_respond: false,
      source: { zone_id: "z-int", ...ANY },
      destination: { zone_id: "z-dmz", ...ANY },
    },
  ],
])("takes %s, new or changed", async (_name, change) => {
  expect(await send({ ...TAKEN, ...change })).toEqual({
    created: "taken",
    changed: "taken",
    untouched: false,
  })
})
