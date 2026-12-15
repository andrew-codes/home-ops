import type { RunnerObserved } from "./plan"

/**
 * Read-only: the firewall objects as the controller names their fields, so
 * the captain can compare them with what apply writes before any write.
 */
const describeFirewall = (observed: RunnerObserved): string[] => {
  const lines: string[] = ["", "Firewall zones (name, key, networks):"]
  for (const zone of observed.zones) {
    lines.push(
      `  ${zone.name}: key ${zone.zone_key ?? "-"}, ${(zone.network_ids ?? []).length} networks`,
    )
  }
  lines.push(
    `  zone fields: ${
      Object.keys(observed.zones[0] ?? {})
        .sort()
        .join(", ") || "none"
    }`,
  )

  lines.push("", `Firewall policies: ${observed.policies.length}`)
  const sample = observed.policies.find(
    (policy) => policy.source && policy.destination,
  )
  lines.push(
    `  policy fields: ${
      Object.keys(sample ?? {})
        .sort()
        .join(", ") || "none"
    }`,
  )
  lines.push(
    `  source fields: ${
      Object.keys(sample?.source ?? {})
        .sort()
        .join(", ") || "none"
    }`,
  )
  lines.push(
    `  destination fields: ${
      Object.keys(sample?.destination ?? {})
        .sort()
        .join(", ") || "none"
    }`,
  )
  const targets = new Set(
    observed.policies.flatMap((policy) => [
      policy.source?.matching_target,
      policy.destination?.matching_target,
    ]),
  )
  lines.push(
    `  matching_target values seen: ${[...targets].filter(Boolean).sort().join(", ") || "none"}`,
  )
  const web = observed.policies.find(
    (policy) => policy.destination?.matching_target === "WEB",
  )
  lines.push(
    web
      ? `  a domain policy exists ("${web.name}"), its destination fields: ${Object.keys(
          web.destination ?? {},
        )
          .sort()
          .join(", ")}`
      : "  no policy matches by domain yet, so the domain field name is not seen",
  )
  const actions = new Set(observed.policies.map((policy) => policy.action))
  lines.push(
    `  action values seen: ${[...actions].filter(Boolean).sort().join(", ")}`,
  )
  return lines
}

export { describeFirewall }
