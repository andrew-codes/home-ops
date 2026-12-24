import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  createHttpsTransport,
  listKnownClients,
  withUnifiSession,
} from "@ha/unifi-client"

/**
 * The router's DHCP reservation of each address, read-only, with the captain's UniFi login:
 * for each address that a client holds with use_fixedip, the MAC of every such client. The cluster check
 * compares it with the MAC of the node's bridge.
 */
const readReservations = async (
  configurationApi: ConfigurationApi<Configuration>,
  addresses: string[],
  env: NodeJS.ProcessEnv,
): Promise<Record<string, { macs: string[] }>> => {
  const get = configurationApi.get as (name: string) => Promise<string>
  if (!env.UNIFI_TLS_FINGERPRINT) {
    throw new Error(
      "UNIFI_TLS_FINGERPRINT is not set. The router's reservations are read only from a controller whose certificate is pinned: read the controller certificate's SHA-256 fingerprint without logging in (`openssl s_client -connect <controller>:443 </dev/null | openssl x509 -noout -fingerprint -sha256`), compare it with the one the controller's own certificate page shows, then set it. `nx run unifi:probe` logs in, so it is not for finding the first pin.",
    )
  }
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
  // Every holder of an address is kept: two records for one address is an ambiguity the check
  // refuses, never one the last record settles.
  const byAddress: Record<string, { macs: string[] }> = {}
  for (const client of clients) {
    if (
      client.use_fixedip === true &&
      client.fixed_ip !== undefined &&
      addresses.includes(client.fixed_ip)
    ) {
      byAddress[client.fixed_ip] ??= { macs: [] }
      byAddress[client.fixed_ip].macs.push(client.mac)
    }
  }
  return byAddress
}

export { readReservations }
