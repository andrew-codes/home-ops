import type { RunnerObserved } from "./plan"
import { shapeEvidence } from "./plan"

const keys = (value: object | undefined): string =>
  Object.keys(value ?? {})
    .sort()
    .join(", ") || "none"

/**
 * Read-only: the objects as the controller names their fields, and which of
 * the fields apply writes it has not shown. Print this, read it, and only then
 * plan and apply.
 */
const describeFirewall = (
  observed: RunnerObserved,
  versionKnown: boolean,
  /** In place of the Mac's runner network's notes, for another network. */
  ownNotes?: string[],
): string[] => {
  const lines: string[] = ["", "Firewall zones (name, key, networks):"]
  for (const zone of observed.zones) {
    lines.push(
      `  ${zone.name}: key ${zone.zone_key ?? "-"}, ${(zone.network_ids ?? []).length} networks`,
    )
  }
  lines.push(`  zone fields: ${keys(observed.zones[0])}`)

  lines.push("", `Firewall policies: ${observed.policies.length}`)
  const sample = observed.policies.find(
    (policy) => policy.source && policy.destination,
  )
  lines.push(`  policy fields: ${keys(sample)}`)
  lines.push(`  source fields: ${keys(sample?.source)}`)
  lines.push(`  destination fields: ${keys(sample?.destination)}`)
  const seen = (pick: (p: (typeof observed.policies)[number]) => unknown) =>
    [...new Set(observed.policies.map(pick))]
      .filter(Boolean)
      .sort()
      .join(", ") || "none"
  lines.push(
    `  matching_target values seen: ${seen((p) => p.source?.matching_target)}, ${seen((p) => p.destination?.matching_target)}`,
  )
  lines.push(`  action values seen: ${seen((p) => p.action)}`)
  lines.push(`  ip_version values seen: ${seen((p) => p.ip_version)}`)
  const web = observed.policies.find(
    (policy) => policy.destination?.matching_target === "WEB",
  )
  lines.push(
    web
      ? `  a domain policy exists ("${web.name}"), its destination fields: ${keys(web.destination)}`
      : "  no policy matches by domain yet, so the domain field name is not seen",
  )
  const network = observed.networks.find((entry) => entry.ip_subnet)
  lines.push(
    "",
    `Network fields (of "${network?.name ?? "none"}"): ${keys(network)}`,
  )

  const profile = observed.profiles.find((entry) => entry.native_networkconf_id)
  lines.push(
    `Port profile fields (of "${profile?.name ?? "none"}"): ${keys(profile)}`,
  )
  const { missing, notes } = shapeEvidence(observed)
  lines.push(
    "",
    versionKnown
      ? "Network application version: known to this."
      : "Network application version: NOT one this was written for, so apply will refuse.",
    missing.length === 0
      ? "Compatibility: every field the preflight lists is seen on an existing object. The notes name what is only confirmed by reading back after a write."
      : `Compatibility: NOT seen on any existing object: ${missing.join(", ")}. The plan and apply will refuse.`,
    ...(ownNotes ?? notes).map((note) => `Note: ${note}`),
  )
  return lines
}

export { describeFirewall }
