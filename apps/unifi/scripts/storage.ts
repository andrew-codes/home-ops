import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { withUnifiSession } from "@ha/unifi-client"

import { pinnedRouter } from "../src/pinnedRouter"
import { loadPortTargets } from "../src/storage/config"
import { MADE_FILE } from "../src/storage/made"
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
 * UNIFI_TLS_FINGERPRINT is required: without it the probe only shows the
 * router's fingerprint, and nothing logs in. UNIFI_PORT is optional (default 443).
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
  const router = await pinnedRouter(host, mode, {
    command: `unifi:storage-${mode}`,
    probe: "unifi:probe",
  })
  if (!router) {
    return
  }
  const username = await requireValue(configurationApi, "unifi/username")
  const password = await requireValue(configurationApi, "unifi/password")

  const ok = await withUnifiSession(
    router.transport,
    { username, password },
    (session) =>
      runStorage(mode, {
        session,
        targets: loadPortTargets(),
        madeFile: MADE_FILE,
        env: process.env,
        out: (line) => console.log(line),
        fingerprint: router.fingerprint,
      }),
  )
  if (!ok) {
    throw new Error(`unifi storage ${mode} did not pass.`)
  }
}

export default run
