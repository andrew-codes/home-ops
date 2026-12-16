import type { PortOverride } from "@ha/unifi-client"

interface Check {
  name: string
  ok: boolean
}

/**
 * The controller replaces `port_overrides` as a whole list, so these return a
 * new list that differs from the one read only in the entries they own.
 */
const assignProfile = (
  overrides: PortOverride[],
  port: number,
  profileId: string,
): PortOverride[] => {
  const next = overrides.map((override) => ({ ...override }))
  const existing = next.find((override) => override.port_idx === port)
  if (existing) {
    existing.portconf_id = profileId
  } else {
    next.push({ port_idx: port, portconf_id: profileId })
  }
  return next
}

/**
 * Puts every port that has the profile back on the default profile, or clears
 * the profile when there is no default to point at. An entry whose keys are all
 * in `droppable` carried nothing but the profile and is dropped; one with any
 * other setting keeps it. With `onlyPort`, other ports that carry the profile
 * are left alone. Each caller names what it may drop, so a port name
 * one task kept stays unless its own rollback has always removed it.
 */
const releaseProfile = (
  overrides: PortOverride[],
  profileId: string,
  defaultProfileId: string | undefined,
  droppable: string[],
  onlyPort?: number,
): PortOverride[] =>
  overrides.flatMap((override): PortOverride[] => {
    if (
      override.portconf_id !== profileId ||
      (onlyPort !== undefined && override.port_idx !== onlyPort)
    ) {
      return [override]
    }
    if (Object.keys(override).every((key) => droppable.includes(key))) {
      return []
    }
    if (defaultProfileId === undefined) {
      const rest: PortOverride = { ...override }
      delete rest.portconf_id
      return [rest]
    }
    return [{ ...override, portconf_id: defaultProfileId }]
  })

/** Whether the port phase may write, and the report of why not. */
const portGate = (
  held: string[],
  checks: Check[],
): { open: boolean; lines: string[] } => {
  if (held.length > 0) {
    return { open: false, lines: held.map((line) => `HELD: ${line}`) }
  }
  const bad = checks.filter((check) => !check.ok)
  const lines = bad.map((check) => `FAIL: ${check.name}`)
  if (bad.length > 0) {
    lines.push("REFUSED: a port check failed, so no port was changed.")
  }
  return { open: bad.length === 0, lines }
}

export type { Check }
export { assignProfile, portGate, releaseProfile }
