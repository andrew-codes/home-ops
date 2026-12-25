import type { UnifiDeviceState, UnifiSession } from "@ha/unifi-client"
import {
  listClients,
  listDeviceConfigs,
  listFirewallPolicies,
  listFirewallZones,
  listNetworks,
  listPortProfiles,
} from "@ha/unifi-client"

import type { RunnerObserved } from "./firewall"

/**
 * One read of the controller. `devices` and `states` come from the same
 * `stat/device` answer, so adoption, link, assignment and the override list
 * a port write replaces all describe one moment, not two.
 */
const observeRunner = async (
  session: UnifiSession,
): Promise<RunnerObserved> => {
  const devices = await listDeviceConfigs(session)
  return {
    networks: await listNetworks(session),
    profiles: await listPortProfiles(session),
    devices,
    states: devices as unknown as UnifiDeviceState[],
    clients: await listClients(session),
    zones: await listFirewallZones(session),
    policies: await listFirewallPolicies(session),
  }
}

/** A run that stopped on purpose, with what the captain needs to read. */
class StopError extends Error {}

export { StopError, observeRunner }
