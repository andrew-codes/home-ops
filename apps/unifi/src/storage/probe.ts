import type { SysInfo } from "@ha/unifi-client"

import { normalizeMac } from "./config"
import type { Observed } from "./plan"
import { STORAGE } from "./settings"

/**
 * Read-only description of the controller for the captain: which switch is
 * which, which ports are free, and how fast each link runs. It answers the
 * questions the plan cannot: the owner of a switch MAC, and the free ports to
 * put in ports.json. Only non-secret fields are printed.
 */
const describeController = (
  info: SysInfo,
  observed: Observed,
  options: { fingerprint?: string | undefined; switchMac?: string | undefined },
): string[] => {
  const lines: string[] = []
  lines.push(`Network application ${info.version} (build ${info.build ?? "?"})`)
  if (options.fingerprint) {
    lines.push(
      `Certificate SHA-256 fingerprint: ${options.fingerprint} (set UNIFI_TLS_FINGERPRINT to this to pin it)`,
    )
  }

  lines.push("", "Networks:")
  for (const network of observed.networks) {
    lines.push(
      `  ${network.name}: purpose ${network.purpose}, VLAN ${network.vlan ?? "untagged"}${network.ip_subnet ? `, ${network.ip_subnet}` : ", no gateway subnet"}`,
    )
  }

  const names = new Map(observed.networks.map((n) => [n._id, n.name]))
  const profileNames = new Map(observed.profiles.map((p) => [p._id, p.name]))
  lines.push("", "Port profiles:")
  for (const profile of observed.profiles) {
    lines.push(
      `  ${profile.name}: forward ${profile.forward ?? "?"}, native ${names.get(profile.native_networkconf_id ?? "") ?? "-"}, tagged_vlan_mgmt ${profile.tagged_vlan_mgmt ?? "-"}`,
    )
  }
  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === STORAGE.defaultProfileName,
  )
  if (!defaultProfile) {
    lines.push(
      `  WARNING: no profile named "${STORAGE.defaultProfileName}" found`,
    )
  }

  const wanted = options.switchMac ? normalizeMac(options.switchMac) : undefined
  for (const state of observed.states) {
    const mac = normalizeMac(state.mac)
    if (state.type !== "usw" || (wanted && mac !== wanted)) {
      continue
    }
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === mac,
    )
    lines.push(
      "",
      `Switch ${state.name ?? "(unnamed)"}: model ${state.model ?? "?"}, mac ${mac}, firmware ${state.version ?? "?"}`,
    )
    for (const port of state.port_table ?? []) {
      const profileId =
        config?.port_overrides?.find(
          (override) => override.port_idx === port.port_idx,
        )?.portconf_id ?? port.portconf_id
      const clients = observed.clients.filter(
        (client) =>
          client.sw_mac !== undefined &&
          normalizeMac(client.sw_mac) === mac &&
          client.sw_port === port.port_idx,
      )
      const free =
        port.up !== true &&
        !port.is_uplink &&
        (profileId === undefined || profileId === defaultProfile?._id)
      lines.push(
        `  port ${port.port_idx}${port.name ? ` "${port.name}"` : ""}: ${port.up ? `up ${port.speed} Mbit/s` : "down"}, media ${port.media ?? "?"}, profile ${profileNames.get(profileId ?? "") ?? "?"}${port.is_uplink ? ", uplink" : ""}${free ? ", FREE" : ""}${clients.length ? `, clients ${clients.map((c) => `${c.name ?? c.hostname ?? "?"} ${c.ip ?? ""} ${c.mac}`.trim()).join("; ")}` : ""}`,
      )
    }
  }
  return lines
}

export { describeController }
