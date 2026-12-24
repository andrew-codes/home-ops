import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import type { Transport } from "@ha/unifi-client"
import { createHttpsTransport, withUnifiSession } from "@ha/unifi-client"

import { parseCiSources, parseNodePort } from "../src/ci/config"
import type { Mode } from "../src/ci/run"
import { run as runCi } from "../src/ci/run"
import { APPLY_ENV, MACBOOK_ENV, NODE_PORT_ENV } from "../src/ci/settings"

type CiOptions = { mode?: string }

const MODES: Mode[] = ["probe", "plan", "apply", "verify"]

type Name =
  | "unifi/ip"
  | "unifi/username"
  | "unifi/password"
  | "k8s/ip"
  | "pve-node-2/host"
  | "pve-node-2/hostname"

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
 * The CI network on the UDM, run by the captain from Andrew's MacBook Pro with
 * his own UniFi login.
 *
 *   yarn nx run unifi:ci-probe    read-only: whether the VLAN is free, the new node's port
 *   yarn nx run unifi:ci-plan     read-only: what would change
 *   yarn nx run unifi:ci-apply    writes only with UNIFI_CI=apply (or =remove to take it out)
 *   yarn nx run unifi:ci-verify   read-only PASS/FAIL
 *
 * CI_MACBOOK_IPS: the MacBook Pro's address (SSH and the Kubernetes API in).
 * CI_NODE_PORT: <switch mac>/<port> of the new node, only when the controller
 * does not list it. UNIFI_PORT as for storage. UNIFI_TLS_FINGERPRINT is
 * required: without it the probe only shows the router's fingerprint, and
 * nothing logs in.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: CiOptions = {},
): Promise<void> => {
  const mode = options.mode as Mode
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown mode "${options.mode}"; use ${MODES.join(", ")}.`)
  }
  const host = await requireValue(configurationApi, "unifi/ip")
  let fingerprint: string | undefined
  const transportFor = (pin: string | undefined): Transport =>
    createHttpsTransport({
      host,
      port: process.env.UNIFI_PORT ? Number(process.env.UNIFI_PORT) : 443,
      fingerprint: pin,
      onCertificate: (seen) => {
        fingerprint = seen
      },
    })
  const pin = process.env.UNIFI_TLS_FINGERPRINT
  if (!pin) {
    if (mode !== "probe") {
      throw new Error(
        `UNIFI_TLS_FINGERPRINT is not set, and unifi:ci-${mode} does not send the login to a router it cannot recognise. Run yarn nx run unifi:ci-probe to see the router's fingerprint, check it, then set it.`,
      )
    }
    // Only to see the certificate: the request carries no credential.
    await transportFor(undefined)({ method: "GET", path: "/", headers: {} })
    console.log(
      `Certificate SHA-256 fingerprint: ${fingerprint}\nNo login was sent. Check that this is the router's certificate, set UNIFI_TLS_FINGERPRINT to it and run the probe again.`,
    )
    return
  }
  // Built before the password is read, so a malformed pin stops here.
  const transport = transportFor(pin)
  const username = await requireValue(configurationApi, "unifi/username")
  const password = await requireValue(configurationApi, "unifi/password")
  const removing = mode === "apply" && process.env[APPLY_ENV] === "remove"
  // The probe and the rollback only read or remove, so they need no address to
  // build a policy from.
  const sources =
    mode === "probe" || removing
      ? { macbook: [], k8sMain: [] }
      : parseCiSources({
          macbookIps: process.env[MACBOOK_ENV],
          k8sIp: await requireValue(configurationApi, "k8s/ip"),
        })
  const node = removing
    ? { address: "", hostname: "" }
    : {
        address: await requireValue(configurationApi, "pve-node-2/host"),
        hostname: await requireValue(configurationApi, "pve-node-2/hostname"),
        port: parseNodePort(process.env[NODE_PORT_ENV]),
      }

  const ok = await withUnifiSession(
    transport,
    { username, password },
    (session) =>
      runCi(mode, {
        session,
        sources,
        node,
        env: process.env,
        out: (line) => console.log(line),
        fingerprint: () => fingerprint,
      }),
  )
  if (!ok) {
    throw new Error(`unifi ci ${mode} did not pass.`)
  }
}

export default run
