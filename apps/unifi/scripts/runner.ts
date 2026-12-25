import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { createHttpsTransport, withUnifiSession } from "@ha/unifi-client"

import { loadRunnerPorts, parseSshSources } from "../src/runner/config"
import { reachTargets } from "../src/runner/reach"
import { parseExtraTargets, sshRemote } from "../src/runner/remote"
import type { Mode } from "../src/runner/run"
import { run as runRunner } from "../src/runner/run"

type RunnerOptions = { mode?: string }

const MODES: Mode[] = ["probe", "plan", "apply", "verify"]

type Name =
  | "unifi/ip"
  | "unifi/username"
  | "unifi/password"
  | "k8s/ip"
  | "firstmate-vm/ip"
  | "truenas/ip"
  | "proxmox/ip"

const requireValue = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: Name,
): Promise<string> => {
  const value: unknown = await configurationApi.get(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${name}" is empty or not set. Add it to 1Password (vault OP_VAULT) before running this script.`,
    )
  }
  return value.trim()
}

/**
 * The runner network on the UDM, run by the captain with his own UniFi login.
 *
 *   nx run unifi:runner-probe    read-only: switches, ports, networks and the firewall's field names
 *   nx run unifi:runner-plan     read-only: what would change, and what is held
 *   nx run unifi:runner-apply    writes only with UNIFI_RUNNER=apply (or =remove to
 *                                take it out); the port also needs RUNNER_MAC_CABLED=confirmed
 *   nx run unifi:runner-verify   read-only PASS/FAIL, and asks the Mac what it can reach
 *
 * RUNNER_MAC_STOPPED=confirmed: with UNIFI_RUNNER=remove, says the Mac's runner is
 * stopped and the Mac is unplugged or off, which the rollback needs before it
 * touches a port that still has the profile.
 * RUNNER_CAPTAIN_IPS: the captain's computers (SSH in). RUNNER_MAC_SSH:
 * user@address of the Mac (its address on the runner network), for verify.
 * RUNNER_PROBE_EXTRA: more host:port pairs that must stay silent. UNIFI_PORT and UNIFI_TLS_FINGERPRINT as for storage.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: RunnerOptions = {},
): Promise<void> => {
  const mode = options.mode as Mode
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown mode "${options.mode}"; use ${MODES.join(", ")}.`)
  }
  const host = await requireValue(configurationApi, "unifi/ip")
  const username = await requireValue(configurationApi, "unifi/username")
  const password = await requireValue(configurationApi, "unifi/password")
  // The probe and the rollback only read or remove, so they need none of the
  // addresses the SSH policies are built from.
  const needsSources =
    mode === "plan" ||
    mode === "verify" ||
    (mode === "apply" && process.env.UNIFI_RUNNER !== "remove")
  const sources = needsSources
    ? parseSshSources({
        clusterIp: await requireValue(configurationApi, "k8s/ip"),
        firstmateIp: await requireValue(configurationApi, "firstmate-vm/ip"),
        captainIps: process.env.RUNNER_CAPTAIN_IPS,
      })
    : []

  const privateTargets =
    mode === "verify"
      ? [
          { label: "the router's home address", host, port: 443 },
          {
            label: "the NAS",
            host: await requireValue(configurationApi, "truenas/ip"),
            port: 443,
          },
          {
            label: "the Kubernetes API",
            host: await requireValue(configurationApi, "k8s/ip"),
            port: 6443,
          },
          {
            label: "Home Assistant",
            host: await requireValue(configurationApi, "k8s/ip"),
            port: 8123,
          },
          {
            label: "the Proxmox API",
            host: await requireValue(configurationApi, "proxmox/ip"),
            port: 8006,
          },
          ...parseExtraTargets(process.env.RUNNER_PROBE_EXTRA),
        ]
      : []

  let fingerprint: string | undefined
  const fingerprintPin = process.env.UNIFI_TLS_FINGERPRINT
  if (!fingerprintPin) {
    logger.warn(
      "UNIFI_TLS_FINGERPRINT is not set: the controller certificate is accepted without a pin. Run `yarn nx run unifi:runner-probe` to see it, then pin it.",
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
      runRunner(mode, {
        session,
        ports: loadRunnerPorts(),
        sources,
        env: process.env,
        out: (line) => console.log(line),
        remote: process.env.RUNNER_MAC_SSH
          ? sshRemote(process.env.RUNNER_MAC_SSH)
          : undefined,
        sshHost: process.env.RUNNER_MAC_SSH?.split("@")[1],
        reach: reachTargets({ private: privateTargets }),
        fingerprint: () => fingerprint,
      }),
  )
  if (!ok) {
    throw new Error(`unifi runner ${mode} did not pass.`)
  }
}

export default run
