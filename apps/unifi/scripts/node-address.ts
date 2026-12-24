import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { createHttpsTransport, withUnifiSession } from "@ha/unifi-client"

import { run as runNodeAddress } from "../src/node-address/run"

const requireValue = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: string,
): Promise<string> => {
  const value: unknown = await (
    configurationApi.get as (name: string) => Promise<unknown>
  )(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${name}" is empty or not set. Add it to 1Password (vault OP_VAULT) before running this script.`,
    )
  }
  return value.trim()
}

/**
 * The DHCP reservations of the two Proxmox VE nodes of the cluster, run by the captain with
 * his own UniFi login. The addresses and the second node's name come from 1Password (the
 * pve-next and pve-node-2 items); nothing about them is written down in the repository.
 *
 *   nx run unifi:node-address-apply   reads and prints the plan; writes only with
 *                                     UNIFI_NODE_ADDRESS=apply
 *
 * PVE_NODE names the second node's 1Password item (default pve-node-2). UNIFI_PORT and
 * UNIFI_TLS_FINGERPRINT are optional, as for the other targets.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const item = process.env.PVE_NODE?.trim() || "pve-node-2"
  if (item === "pve-next") {
    throw new Error(
      "PVE_NODE names the second node's 1Password item, not pve-next.",
    )
  }
  const host = await requireValue(configurationApi, "unifi/ip")
  const username = await requireValue(configurationApi, "unifi/username")
  const password = await requireValue(configurationApi, "unifi/password")
  const nodes = [
    {
      hostname: "pve-next",
      address: await requireValue(configurationApi, "pve-next/host"),
    },
    {
      hostname: await requireValue(configurationApi, `${item}/hostname`),
      address: await requireValue(configurationApi, `${item}/host`),
    },
  ]
  if (nodes[0].hostname.toLowerCase() === nodes[1].hostname.toLowerCase()) {
    throw new Error(`The hostname field of ${item} names pve-next.`)
  }
  if (nodes[0].address === nodes[1].address) {
    throw new Error(`The host field of ${item} is the address of pve-next.`)
  }

  const fingerprintPin = process.env.UNIFI_TLS_FINGERPRINT
  if (!fingerprintPin) {
    throw new Error(
      "UNIFI_TLS_FINGERPRINT is not set. A reservation is trusted only from a controller whose certificate is pinned: read the controller certificate's SHA-256 fingerprint without logging in (`openssl s_client -connect <controller>:443 </dev/null | openssl x509 -noout -fingerprint -sha256`), compare it with the one the controller's own certificate page shows, then set it. `nx run unifi:probe` logs in, so it is not for finding the first pin.",
    )
  }
  const transport = createHttpsTransport({
    host,
    port: process.env.UNIFI_PORT ? Number(process.env.UNIFI_PORT) : 443,
    fingerprint: fingerprintPin,
  })
  const ok = await withUnifiSession(
    transport,
    { username, password },
    (session) =>
      runNodeAddress({
        session,
        nodes,
        env: process.env,
        out: (line) => console.log(line),
      }),
  )
  if (!ok) {
    throw new Error("unifi node-address-apply did not pass.")
  }
}

export default run
