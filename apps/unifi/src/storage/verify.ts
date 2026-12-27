import type { PortTarget } from "./config"
import { normalizeMac } from "./config"
import type { Check, Observed } from "./plan"
import { currentProfileId } from "./plan"
import { STORAGE } from "./settings"

// Switch models whose captured records (switch-raw-dump.json) lack a field the others send. The model is the
// switch's own; the MAC is not, since a test controller has none of the real ones.
const NO_APPLY_FIELD = new Set(["USMINI"]) // USW Flex Mini
const NO_PORT_PROFILE = new Set(["USL48P"]) // Main Switch

/**
 * Read-only PASS/FAIL checks of what the storage setup looks like on the
 * controller. The link speed of each port is reported, not assumed: it reads
 * 1000 on the current 1G switch and has to read 10000 (or 2500 on the 2.5G
 * pve-next port) before anyone calls the link fast.
 */
const verifyStorage = (
  observed: Observed,
  targets: PortTarget[],
): { checks: Check[]; notes: string[] } => {
  const checks: Check[] = []
  const notes: string[] = []

  const network = observed.networks.find(
    (entry) => entry.name === STORAGE.networkName,
  )
  checks.push({
    name: `network "${STORAGE.networkName}" exists`,
    ok: network !== undefined,
  })
  if (network) {
    checks.push({
      name: `network is vlan-only on VLAN ${STORAGE.vlan} and enabled (found ${network.purpose}, VLAN ${network.vlan}, enabled ${network.enabled})`,
      ok:
        network.purpose === "vlan-only" &&
        Number(network.vlan) === STORAGE.vlan &&
        network.enabled !== false,
    })
    checks.push({
      name: "network has no gateway subnet",
      ok: !network.ip_subnet,
    })
  }

  const profile = observed.profiles.find(
    (entry) => entry.name === STORAGE.profileName,
  )
  checks.push({
    name: `port profile "${STORAGE.profileName}" exists`,
    ok: profile !== undefined,
  })
  if (profile && network) {
    checks.push({
      name: `profile has "${STORAGE.networkName}" as native network and blocks tagged VLANs`,
      ok:
        profile.native_networkconf_id === network._id &&
        profile.tagged_vlan_mgmt === "block_all",
    })
  }

  if (targets.length === 0) {
    notes.push("No ports are listed in ports.json yet, so no port was checked.")
  }

  for (const target of targets) {
    const label = `${target.role} (${target.switchMac} port ${target.port})`
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const state = observed.states.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const port = state?.port_table?.find(
      (entry) => entry.port_idx === target.port,
    )
    checks.push({
      name: `${label}: the port exists on an adopted switch`,
      ok: config?.adopted === true && port !== undefined,
    })
    if (!config || !port) {
      continue
    }
    checks.push({
      name: `${label}: has profile "${STORAGE.profileName}"`,
      ok:
        profile !== undefined &&
        currentProfileId(config, state, target.port) === profile._id,
    })
    // The controller's saved override can be right while the switch has not applied it yet, so verify also reads the
    // switch's own report. The captured records (switch-raw-dump.json) fix which field each switch sends: the USW
    // Flex Mini never sends last_config_applied_successfully, so for it only a false value fails; every other switch
    // must send it as true. The Main Switch never sends portconf_id on its port table, so its profile is read from
    // the controller alone, and a note says so.
    const sendsApplyField = !NO_APPLY_FIELD.has(state?.model ?? "")
    const applyReport = state?.last_config_applied_successfully
    checks.push({
      name: `${label}: the switch reports its last configuration applied`,
      ok:
        state?.state === 1 &&
        (sendsApplyField ? applyReport === true : applyReport !== false),
    })
    if (NO_PORT_PROFILE.has(state?.model ?? "")) {
      checks.push({
        name: `${label}: the switch's port table does not report profiles; the profile is checked from the controller only`,
        ok: true,
      })
    } else {
      checks.push({
        name: `${label}: the switch's own port table has profile "${STORAGE.profileName}"`,
        ok:
          profile !== undefined &&
          state?.port_table?.find((entry) => entry.port_idx === target.port)?.portconf_id === profile._id,
      })
    }
    checks.push({
      name: `${label}: link is up`,
      ok: port.up === true,
    })
    notes.push(`${label}: link speed ${port.speed ?? 0} Mbit/s`)

    const behind = observed.clients.filter(
      (client) =>
        client.sw_mac !== undefined &&
        normalizeMac(client.sw_mac) === target.switchMac &&
        client.sw_port === target.port,
    )
    if (target.expectedMacs) {
      for (const mac of target.expectedMacs) {
        checks.push({
          name: `${label}: ${mac} is seen on the port`,
          ok: behind.some((client) => normalizeMac(client.mac) === mac),
        })
      }
    }
  }

  // A port without expectedMacs has no list of its own hosts, so every host
  // on the Storage network would count as a stranger, including the cluster
  // node's own storage address. The network-wide check runs only when every
  // listed port names its hosts.
  const everyPortListsHosts =
    targets.length > 0 && targets.every((target) => target.expectedMacs)
  const expected = new Set(
    targets.flatMap((target) => target.expectedMacs ?? []),
  )
  if (everyPortListsHosts) {
    const onNetwork = observed.clients.filter(
      (client) => client.network === STORAGE.networkName,
    )
    const strangers = onNetwork.filter(
      (client) => !expected.has(normalizeMac(client.mac)),
    )
    checks.push({
      name: `only the expected hosts are on "${STORAGE.networkName}"${
        strangers.length
          ? ` (also ${strangers.map((c) => c.mac).join(", ")})`
          : ""
      }`,
      ok: strangers.length === 0,
    })
  }
  return { checks, notes }
}

export { verifyStorage }
