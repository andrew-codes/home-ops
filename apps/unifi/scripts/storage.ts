import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { createHttpsTransport, withUnifiSession } from "@ha/unifi-client"

import { loadPortTargets } from "../src/storage/config"
import type { Mode } from "../src/storage/run"
import { run as runStorage } from "../src/storage/run"

type StorageOptions = { mode?: string }

const MODES: Mode[] = ["probe", "plan", "apply", "verify"]

const requireValue = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: "unifi/ip" | "unifi/username" | "unifi/password",
): Promise<string> => {
  const value: unknown = await configurationApi.get(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${name}" is empty or not set. Add it to 1Password (vault OP_VAULT) before running this script.`,
    )
  }
  return value
}

/**
 * The storage VLAN on the UDM, run by the captain with his own UniFi login.
 *
 *   nx run unifi:probe           read-only: switches, ports, profiles, networks
 *   nx run unifi:storage-plan    read-only: what would change, and what is held
 *   nx run unifi:storage-apply   writes only with UNIFI_STORAGE=apply (or =remove
 *                                to take it out); the port phase also needs
 *                                STORAGE_LINKS_CABLED=confirmed and a link that is up
 *   nx run unifi:storage-verify  read-only PASS/FAIL
 *
 * UNIFI_PORT (default 443) and UNIFI_TLS_FINGERPRINT (pin) are optional.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: StorageOptions = {},
): Promise<void> => {
  const mode = options.mode as Mode
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown mode "${options.mode}"; use ${MODES.join(", ")}.`)
  }
  const host = await requireValue(configurationApi, "unifi/ip")
  const username = await requireValue(configurationApi, "unifi/username")
  const password = await requireValue(configurationApi, "unifi/password")

  let fingerprint: string | undefined
  const fingerprintPin = process.env.UNIFI_TLS_FINGERPRINT
  if (!fingerprintPin) {
    logger.warn(
      "UNIFI_TLS_FINGERPRINT is not set: the controller certificate is accepted without a pin. Read the controller certificate's SHA-256 fingerprint without logging in (`openssl s_client -connect <controller>:443 </dev/null | openssl x509 -noout -fingerprint -sha256`), compare it with the one the controller's own certificate page shows, then pin it. `yarn nx run unifi:probe` logs in, so it is not for finding the first pin.",
    )
  }
  const transport = createHttpsTransport({
    host,
    port: process.env.UNIFI_PORT ? Number(process.env.UNIFI_PORT) : 443,
    fingerprint: fingerprintPin,
    onCertificate: (seen) => {
      fingerprint = seen
    },
  })

  const ok = await withUnifiSession(
    transport,
    { username, password },
    (session) =>
      runStorage(mode, {
        session,
        targets: loadPortTargets(),
        env: process.env,
        out: (line) => console.log(line),
        fingerprint: () => fingerprint,
      }),
  )
  if (!ok) {
    throw new Error(`unifi storage ${mode} did not pass.`)
  }
}

export default run
