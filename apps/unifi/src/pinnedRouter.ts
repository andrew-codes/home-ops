import type { Transport } from "@ha/unifi-client"
import { createHttpsTransport } from "@ha/unifi-client"

interface PinnedRouter {
  transport: Transport
  /** The certificate the router showed, once a request was made. */
  fingerprint: () => string | undefined
}

const READ_IT_ON_THE_ROUTER =
  'Read the expected value on the router over SSH, with a host key you already trust ("The fingerprint is required" in apps/unifi/README.md has the command)'

/**
 * The router, trusted only by the fingerprint in UNIFI_TLS_FINGERPRINT. Without
 * one, a probe shows the certificate and gets undefined, and any other mode
 * throws. Call it before the password is read, so that neither a missing nor a
 * malformed fingerprint gets that far.
 */
const pinnedRouter = async (
  host: string,
  mode: string,
  targets: { command: string; probe: string },
): Promise<PinnedRouter | undefined> => {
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
  if (pin) {
    return { transport: transportFor(pin), fingerprint: () => fingerprint }
  }
  if (mode !== "probe") {
    throw new Error(
      `UNIFI_TLS_FINGERPRINT is not set, and ${targets.command} does not send the login to a router it cannot recognise. ${READ_IT_ON_THE_ROUTER}, compare it with the one yarn nx run ${targets.probe} shows, and set the variable only if the two match.`,
    )
  }
  // Only to see the certificate: the request carries no credential.
  await transportFor(undefined)({ method: "GET", path: "/", headers: {} })
  console.log(
    `Certificate SHA-256 fingerprint: ${fingerprint}\nNo login was sent. This is the certificate of whatever answered, which may not be the router. ${READ_IT_ON_THE_ROUTER} and compare the two. Only if they match, set UNIFI_TLS_FINGERPRINT to the value read on the router and run the probe again.`,
  )
  return undefined
}

export type { PinnedRouter }
export { pinnedRouter }
