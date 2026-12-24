import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  createHttpsTransport,
  listKnownClients,
  trustedFingerprint,
  withUnifiSession,
} from "@ha/unifi-client"

/** The router's TLS fingerprint the run trusts: the saved one, or the one in UNIFI_TLS_FINGERPRINT when it names the same. */
const readRouterPin = async (
  configurationApi: ConfigurationApi<Configuration>,
  env: NodeJS.ProcessEnv,
): Promise<string> =>
  trustedFingerprint(
    await (configurationApi.get as (name: string) => Promise<string>)(
      "unifi/tls-fingerprint",
    ),
    env.UNIFI_TLS_FINGERPRINT,
  )

/**
 * The router's DHCP reservation of each address, read-only, with the captain's UniFi login:
 * for each address that a client holds with use_fixedip, the MAC of every such client. The cluster check
 * compares it with the MAC of the node's bridge.
 */
const readReservations = async (
  configurationApi: ConfigurationApi<Configuration>,
  addresses: string[],
  env: NodeJS.ProcessEnv,
  pin: string,
): Promise<Record<string, { macs: string[] }>> => {
  const get = configurationApi.get as (name: string) => Promise<string>
  const transport = createHttpsTransport({
    host: (await get("unifi/ip")).trim(),
    port: env.UNIFI_PORT ? Number(env.UNIFI_PORT) : 443,
    fingerprint: pin,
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

export { readReservations, readRouterPin }
