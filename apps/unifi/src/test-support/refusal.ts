type Row = Record<string, any>

/**
 * The error the router answers a policy write with, or nothing when it takes
 * it. The source's missing type is what a live Network 11 router answered
 * apply. The destination's code and the return rule's refusal are as public
 * UniFi clients report them from their own routers; the destination's message
 * text is made to match the source's.
 */
const refusal = (policy: Row, zones: Row[]): Row | undefined => {
  for (const side of ["source", "destination"] as const) {
    const end = policy[side]
    if (
      end?.matching_target !== "ANY" &&
      !["SPECIFIC", "OBJECT"].includes(end?.matching_target_type)
    ) {
      return {
        code:
          side === "source"
            ? "api.err.MissingFirewallPolicySourceMatchingTargetType"
            : "api.err.MissingFirewallDestinationMatchingTargetType",
        message: `Missing Firewall policy ${side} matching target type`,
      }
    }
  }
  const to = zones.find(
    (zone) => zone._id === policy.destination?.zone_id,
  )?.zone_key
  // Left out, the router takes it as true.
  if (
    policy.create_allow_respond !== false &&
    (policy.action !== "ALLOW" || to === "external" || to === "gateway")
  ) {
    return {
      code: "api.err.FirewallPolicyCreateRespondTrafficPolicyNotAllowed",
      message: "Firewall policy create respond traffic not allowed",
    }
  }
  return undefined
}

/** Throws what the client throws when the router refuses this policy. */
const refuseAsRouter = (
  method: "POST" | "PUT",
  path: string,
  policy: Row,
  zones: Row[],
): void => {
  const error = refusal(policy, zones)
  if (error) {
    throw new Error(
      `UniFi ${method} ${path} failed (HTTP 400): ${JSON.stringify({ code: error.code, details: {}, errorCode: 400, message: error.message })}`,
    )
  }
}

export { refuseAsRouter }
