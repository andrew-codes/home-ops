import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  createHttpsTransport,
  listKnownClients,
  withUnifiSession,
} from "@ha/unifi-client"

/**
 * The router's DHCP reservation of each address, read-only, with the captain's UniFi login:
 * for each address that a client holds with use_fixedip, the client's MAC. The cluster check
 * compares it with the MAC of the node's bridge.
 */
const readReservations = async (
  configurationApi: ConfigurationApi<Configuration>,
  addresses: string[],
  env: NodeJS.ProcessEnv,
): Promise<Record<string, { mac: string }>> => {
  const get = configurationApi.get as (name: string) => Promise<string>
  const transport = createHttpsTransport({
    host: (await get("unifi/ip")).trim(),
    port: env.UNIFI_PORT ? Number(env.UNIFI_PORT) : 443,
    fingerprint: env.UNIFI_TLS_FINGERPRINT,
  })
  const clients = await withUnifiSession(
    transport,
    {
      username: (await get("unifi/username")).trim(),
      password: await get("unifi/password"),
    },
    listKnownClients,
  )
  return Object.fromEntries(
    clients
      .filter(
        (client) =>
          client.use_fixedip === true &&
          client.fixed_ip !== undefined &&
          addresses.includes(client.fixed_ip),
      )
      .map((client) => [client.fixed_ip, { mac: client.mac }]),
  )
}

export { readReservations }
