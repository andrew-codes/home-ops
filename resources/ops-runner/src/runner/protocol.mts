import {
  createHash,
  createPublicKey,
  sign,
  verify,
  KeyObject,
} from "node:crypto"
import { canonical, type Json } from "./canonical.mts"

// A peer that does not send exactly this is older or newer than the runner, and
// is refused: there is no fallback to Infinitary's Secrets approvals.
export const PROTOCOL = "runner-job-approval-v1"
export const RESULT_SCHEMA = "sealed-manifest/1"

// A separate signing domain per message keeps a signature made for one purpose,
// such as an Infinitary Secrets decision, from being accepted for another.
export const JOB_DOMAIN = "infinitary-runner-job/1\n"
export const DECISION_DOMAIN = "infinitary-runner-decision/1\n"
export const GRANT_DOMAIN = "infinitary-runner-grant/1\n"

export const CHALLENGE_LIFETIME_MS = 300_000
export const REQUEST_LIMIT = 8 * 1024

export type RefusalReason =
  | "unsupported"
  | "access-denied"
  | "scope-mismatch"
  | "expired"
  | "policy-unavailable"
  | "invalid-proof"
  | "replayed"
  | "revoked"

export type FailureReason =
  | "resolver-failed"
  | "seal-failed"
  | "revoked"
  | "policy-unavailable"
  | "internal"

export class Refusal extends Error {
  readonly reason: RefusalReason
  constructor(reason: RefusalReason) {
    super(reason)
    this.reason = reason
  }
}

export type JobV1 = {
  protocol: string
  mode: "once" | "standing"
  runner: string
  home: string
  project: string
  requester: string
  recipe: string
  recipeDigest: string
  inputs: { name: string; namespace: string }
  inputDigest: string
  destination: "requester"
  resultSchema: string
  jobId: string
  nonce: string
  expires: number
}

export type Grant = {
  grantId: string
  policyRevision: number
  runner: string
  home: string
  project: string
  requesters: string[]
  recipeDigest: string
  expires: number | null
}

export const digest = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex")

export const ID = /^[a-z0-9][a-z0-9-]{0,63}$/

export const exactKeys = (
  value: unknown,
  keys: string[],
): value is Record<string, Json> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join() === [...keys].sort().join()

export const signMessage = (
  domain: string,
  payload: Json,
  key: KeyObject,
): string =>
  sign("sha256", Buffer.from(domain + canonical(payload)), key).toString(
    "base64",
  )

export const publicKey = (pem: string): KeyObject => {
  const key = createPublicKey(pem)
  if (
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  )
    throw new Error("not a P-256 public key")
  return key
}

export const verifyMessage = (
  domain: string,
  payload: Json,
  signature: unknown,
  pem: string,
): boolean => {
  if (typeof signature !== "string" || signature.length > 200) return false
  const bytes = Buffer.from(signature, "base64")
  // Node's decoder skips what is not base64; only the exact encoding counts.
  if (bytes.toString("base64") !== signature) return false
  try {
    return verify(
      "sha256",
      Buffer.from(domain + canonical(payload)),
      publicKey(pem),
      bytes,
    )
  } catch {
    return false
  }
}
