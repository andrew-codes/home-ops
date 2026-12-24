import { normalizeFingerprint } from "./transport"

/**
 * The controller certificate fingerprint a run may trust: the one saved in 1Password after it
 * was read from the controller's own certificate page, never one read from the network by the
 * same connection that would then be pinned. A value in the environment is only a check
 * against the saved one; it never replaces it.
 */
export const trustedFingerprint = (
  saved: string | undefined,
  fromEnvironment: string | undefined,
): string => {
  const pin = normalizeFingerprint(saved ?? "")
  if (!/^[0-9a-f]{64}$/.test(pin)) {
    throw new Error(
      "The controller certificate fingerprint in 1Password (unifi/tls-fingerprint) is empty or not 64 hex characters. Read the SHA-256 fingerprint on the controller's own certificate page and save it there; a fingerprint read from the network by this tool is not a trusted source.",
    )
  }
  if (
    fromEnvironment !== undefined &&
    fromEnvironment !== "" &&
    normalizeFingerprint(fromEnvironment) !== pin
  ) {
    throw new Error(
      "UNIFI_TLS_FINGERPRINT differs from the fingerprint saved in 1Password (unifi/tls-fingerprint). Nothing was contacted.",
    )
  }
  return pin
}
